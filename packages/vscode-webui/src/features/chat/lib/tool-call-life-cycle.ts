import { resolveRequestedModel } from "@/lib/available-models";
import { prepareBrowserSession } from "@/lib/prepare-browser-session";
import { blobStore } from "@/lib/remote-blob-store";
import { vscodeHost } from "@/lib/vscode";
import {
  constants,
  createBackgroundSubAgentStartedResult,
  createTopLevelTaskStartedResult,
  formatSubagentWorktreeNote,
  getLogger,
  getSubAgentBackgroundJobId,
  getSubagentTranscriptPath,
  isTopLevelTaskSpawn,
  parseBackgroundJobId,
  shouldRunSubAgentInBackground,
  toErrorMessage,
} from "@getpochi/common";
import type {
  BuiltinSubAgentInfo,
  ExecuteCommandResult,
} from "@getpochi/common/vscode-webui-bridge";
import { BackgroundJobManager } from "@getpochi/livekit";
import {
  type LiveKitStore,
  type Task,
  catalog,
  extractTaskResult,
  processContentOutput,
} from "@getpochi/livekit";

import {
  type ClientTools,
  type CompiledToolPolicies,
  type Todo,
  resolveAttemptTodoCompletionResult,
  validateAgentTypePatternPolicy,
} from "@getpochi/tools";
import { ThreadAbortSignal } from "@quilted/threads";
import {
  type ThreadSignalSerialization,
  threadSignal,
} from "@quilted/threads/signals";
import type { InferToolInput } from "ai";
import Emittery from "emittery";
import type { ToolCallLifeCycleKey } from "./chat-state/types";

type ExecuteCommandReturnType = {
  streamingOutput: ThreadSignalSerialization<ExecuteCommandResult>;
};
type NewTaskParameterType = InferToolInput<ClientTools["newTask"]>;
type NewTaskReturnType = {
  result: string;
  agentType?: string;
  todos?: readonly Todo[];
  /** The subtask was converted to a background subagent task. */
  background?: boolean;
};
/** newTask started a top-level task, which never reports back to this call. */
type SpawnedTaskReturnType = {
  spawned: true;
  taskId: string;
  result: string;
};
type SubagentWorktree = { path: string; branch: string };

function isSpawnedTaskResult(result: unknown): result is SpawnedTaskReturnType {
  return (
    typeof result === "object" &&
    result !== null &&
    "spawned" in result &&
    result.spawned === true
  );
}
type ExecuteReturnType = ExecuteCommandReturnType | NewTaskReturnType | unknown;

export type StreamingResult =
  | {
      toolName: "executeCommand";
      output: ExecuteCommandResult;
    }
  | {
      // Not actually a task streaming result, but we provide context here for the live-sub-task.
      toolName: "newTask";
      abortSignal: AbortSignal;
      throws: (error: string) => void;
    };

export type CompleteReason =
  | "execute-finish"
  | "user-reject"
  | "user-abort"
  | "previous-tool-call-failed"
  | "steered";

type AbortReason = Extract<
  CompleteReason,
  "user-abort" | "previous-tool-call-failed" | "steered"
>;

type AbortFunctionType = AbortController["abort"];

type ToolCallState =
  | {
      // Represent a fresh state that hasn't been used.
      type: "init";
    }
  | {
      type: "execute";
      executeJob: Promise<ExecuteReturnType>;
      abort: AbortFunctionType;
      abortSignal: AbortSignal;
    }
  | {
      type: "execute:streaming";
      streamingResult: StreamingResult;
      abort: AbortFunctionType;
      abortSignal: AbortSignal;
    }
  | {
      type: "complete";
      result: unknown;
      reason: CompleteReason;
    }
  | {
      type: "dispose";
    };

export type ToolCallLifeCycleEvents = {
  [K in ToolCallState["type"]]: Extract<ToolCallState, { type: K }>;
};

export interface ToolCallLifeCycle {
  readonly toolName: string;
  readonly toolCallId: string;

  readonly status: ToolCallState["type"];

  /**
   * Streaming result data if available.
   * Returns undefined if not in streaming state.
   */
  readonly streamingResult: StreamingResult | undefined;

  /**
   * Completion result and reason.
   * Should only be accessed when the lifecycle is in complete state.
   */
  readonly complete: {
    result: unknown;
    reason: CompleteReason;
  };

  dispose(): void;

  /**
   * Execute the tool call with given arguments and options.
   * @param args - Tool call arguments
   * @param options - Execution options including model selection and taskId
   */
  execute(
    args: unknown,
    options?: {
      contentType?: string[];
      builtinSubAgentInfo?: BuiltinSubAgentInfo;
      toolPolicies?: CompiledToolPolicies;
      taskId?: string;
    },
  ): void;

  /**
   * Abort the currently executing tool call.
   */
  abort(reason?: AbortReason, result?: unknown): void;

  /**
   * Settle the tool call as finished with the given result while aborting
   * the in-flight execution — used when the work is handed off elsewhere
   * (e.g. a foreground subtask moved to the background).
   */
  detach(result: unknown): void;
  moveToBackground(
    taskId: string,
    agentType: string | undefined,
    stopForeground: () => Promise<void>,
    model?: string,
  ): Promise<void>;

  /**
   * Reject the tool call, preventing execution.
   */
  reject(): void;

  /**
   * Subscribe to lifecycle state transition events.
   * Returns an unsubscribe function.
   */
  on<K extends keyof ToolCallLifeCycleEvents>(
    eventName: K,
    listener: (eventData: ToolCallLifeCycleEvents[K]) => void,
  ): () => void;

  addResult(result: unknown): void;
}

const logger = getLogger("ToolCallLifeCycle");

export class ManagedToolCallLifeCycle
  extends Emittery<ToolCallLifeCycleEvents>
  implements ToolCallLifeCycle
{
  private state: ToolCallState;
  readonly toolName: string;
  readonly toolCallId: string;

  constructor(
    private readonly store: LiveKitStore,
    key: ToolCallLifeCycleKey,
    private readonly outerAbortSignal: AbortSignal,
  ) {
    super();
    this.toolName = key.toolName;
    this.toolCallId = key.toolCallId;
    this.state = { type: "init" };
  }

  get status() {
    return this.state.type;
  }

  get streamingResult() {
    return this.state.type === "execute:streaming"
      ? this.state.streamingResult
      : undefined;
  }

  get complete() {
    const complete = this.checkState("Result", "complete");
    return {
      result: complete.result,
      reason: complete.reason,
    };
  }

  dispose() {
    this.transitTo("complete", { type: "dispose" });
  }

  execute(
    args: unknown,
    options?: {
      contentType?: string[];
      builtinSubAgentInfo?: BuiltinSubAgentInfo;
      toolPolicies?: CompiledToolPolicies;
      taskId?: string;
    },
  ) {
    const abortController = new AbortController();
    const abortSignal = AbortSignal.any([
      abortController.signal,
      this.outerAbortSignal,
    ]);
    let executePromise: Promise<unknown>;

    const execute = () =>
      vscodeHost.executeToolCall(this.toolName, args, {
        toolCallId: this.toolCallId,
        abortSignal: ThreadAbortSignal.serialize(abortSignal),
        contentType: options?.contentType,
        builtinSubAgentInfo: options?.builtinSubAgentInfo,
        toolPolicies: options?.toolPolicies,
        storeId: this.store.storeId,
        taskId: options?.taskId ?? "",
      });
    if (this.toolName === "newTask") {
      executePromise = this.runNewTask(args as NewTaskParameterType, {
        toolPolicies: options?.toolPolicies,
        taskId: options?.taskId,
        abortSignal,
      });
    } else if (this.toolName === "killBackgroundJob") {
      executePromise = BackgroundJobManager.forStore(this.store).kill(
        (args as { backgroundJobId: string }).backgroundJobId,
        options?.taskId ?? "",
        { notify: false },
      );
    } else if (this.toolName === "sendMessage") {
      const { taskId, message, interrupt } = args as {
        taskId: string;
        message: string;
        interrupt?: boolean;
      };
      executePromise = this.sendMessageToTarget({
        taskId,
        senderTaskId: options?.taskId ?? "",
        message,
        interrupt,
        abortSignal,
      });
    } else if (
      this.toolName === "executeCommand" &&
      options?.builtinSubAgentInfo?.type === "browser"
    ) {
      executePromise = prepareBrowserSession(
        options.builtinSubAgentInfo.sessionId,
        this.store.storeId,
        () => abortSignal.aborted,
      ).then(() => {
        abortSignal.throwIfAborted();
        return execute();
      });
    } else {
      executePromise = execute();
    }

    // Media upload failures (e.g. HTTP 429) must also become a tool error,
    // otherwise the lifecycle never leaves the execute state.
    const executeJob = executePromise
      .then((result) => processContentOutput(blobStore, result, abortSignal))
      .catch((err) => ({
        error: `Failed to execute tool: ${err.message}`,
      }))
      .then((result) => this.onExecuteDone(result));

    this.transitTo("init", {
      type: "execute",
      executeJob,
      abort: (reason) => abortController.abort(reason),
      abortSignal,
    });
  }

  private async runNewTask(
    rawArgs: NewTaskParameterType,
    options: {
      toolPolicies?: CompiledToolPolicies;
      taskId?: string;
      abortSignal: AbortSignal;
    },
  ): Promise<NewTaskReturnType | SpawnedTaskReturnType> {
    options.abortSignal.throwIfAborted();
    // Validate the agent type pattern policy, throw if failed
    validateAgentTypePatternPolicy(
      rawArgs.agentType,
      options?.toolPolicies?.newTask,
    );

    const uid = rawArgs._meta?.uid;
    if (!uid) {
      throw new Error("Missing uid in newTask arguments");
    }

    // Reject unknown models up front instead of silently falling back, and
    // pass on the canonical ID so every consumer resolves the same model.
    const model = rawArgs.model
      ? (await resolveRequestedModel(rawArgs.model)).id
      : undefined;
    options.abortSignal.throwIfAborted();
    const args = model ? { ...rawArgs, model } : rawArgs;

    if (isTopLevelTaskSpawn(args)) {
      return this.spawnTopLevelTask(args, uid, options);
    }

    try {
      if (args.isolation === "worktree") {
        this.subagentWorktree = await vscodeHost.createSubagentWorktree(
          uid,
          options.taskId,
        );
        options.abortSignal.throwIfAborted();
      }

      if (shouldRunSubAgentInBackground(args)) {
        await BackgroundJobManager.forStore(this.store).backgroundSubTask(
          {
            taskId: uid,
            parentTaskId: options.taskId ?? "",
            agentType: args.agentType,
            model: args.model,
            title: args.description,
          },
          options.abortSignal,
        );
        return {
          result: uid,
          agentType: args.agentType,
          background: true,
        };
      }

      return {
        result: uid,
        agentType: args.agentType,
        todos: args._meta?.todos,
      };
    } catch (error) {
      // Neither the foreground listener nor the background executor owns the
      // worktree yet, so failed or cancelled preparation must clean it up.
      await this.finalizeSubagentWorktree(uid);
      throw error;
    }
  }

  /**
   * Starts an independent top-level task in its own tab. The tab creates the
   * task in its own store, so the call completes as soon as the tab opens.
   */
  private async spawnTopLevelTask(
    args: NewTaskParameterType,
    uid: string,
    options: { taskId?: string; abortSignal: AbortSignal },
  ): Promise<SpawnedTaskReturnType> {
    const parentCwd = options.taskId
      ? this.store.query(catalog.queries.makeTaskQuery(options.taskId))?.cwd
      : undefined;
    let cwd = parentCwd;
    let worktree: { path: string; branch?: string } | undefined;
    if (args.isolation === "worktree") {
      const created = await vscodeHost.createWorktree({
        // Branch off what the parent task is working on, which may be a
        // worktree rather than the main workspace.
        baseCwd: parentCwd ?? undefined,
        generateBranchName: { prompt: args.description || args.prompt },
      });
      if (!created) {
        throw new Error("Failed to create a worktree for the task.");
      }
      worktree = { path: created.path, branch: created.branch };
      cwd = created.path;
    }

    try {
      if (!cwd) {
        throw new Error("Cannot start a task without a working directory.");
      }
      options.abortSignal.throwIfAborted();
      await vscodeHost.openTaskInPanel(
        {
          type: "new-task",
          uid,
          cwd,
          prompt: args.prompt,
          ...(args.model ? { modelId: args.model } : {}),
          ...(options.taskId ? { spawnedByTaskId: options.taskId } : {}),
        },
        { preview: false, background: true },
      );
    } catch (error) {
      // The task never started, so the worktree made for it has no owner.
      if (worktree) {
        await vscodeHost
          .deleteWorktree(worktree.path, { deleteBranch: true })
          .catch(() => undefined);
      }
      throw error;
    }
    return {
      spawned: true,
      taskId: uid,
      result: createTopLevelTaskStartedResult(uid, worktree),
    };
  }

  private sendMessageToTarget({
    taskId,
    senderTaskId,
    message,
    interrupt,
    abortSignal,
  }: {
    taskId: string;
    senderTaskId: string;
    message: string;
    interrupt?: boolean;
    abortSignal?: AbortSignal;
  }) {
    if (abortSignal?.aborted) {
      return Promise.reject(new Error("Tool call aborted."));
    }
    const parsedKind = parseBackgroundJobId(taskId);
    if (taskId && senderTaskId && taskId === senderTaskId) {
      return Promise.reject(
        new Error("A task cannot send a message to itself."),
      );
    }
    // Preserve BackgroundJobManager validation & execution for prefixed job IDs
    // (bgjob-task-*, bgjob-cmd-*, bgjob-monitor-*, terminal) and tasks living in
    // this store (background subagents, fork agents, foreground subtasks).
    if (
      parsedKind !== undefined ||
      this.store.query(catalog.queries.makeTaskQuery(taskId))
    ) {
      return BackgroundJobManager.forStore(this.store).sendMessage(
        taskId,
        senderTaskId,
        {
          message,
          interrupt,
        },
      );
    }
    if (!message.trim()) {
      return Promise.reject(new Error("The message is empty."));
    }
    return vscodeHost
      .sendMessageToTask({
        targetTaskId: taskId,
        senderTaskId,
        message,
        interrupt,
      })
      .then((result) => {
        if ("error" in result) {
          throw new Error(result.error);
        }
        return result;
      });
  }

  addResult(result: unknown): void {
    this.transitTo("init", {
      type: "complete",
      result,
      reason: "execute-finish",
    });
  }

  abort(reason: AbortReason = "user-abort", result: unknown = {}) {
    if (
      this.state.type === "execute" ||
      this.state.type === "execute:streaming"
    ) {
      this.state.abort(reason);
    }

    this.settleAbort(reason, result);
  }

  private backgroundHandoff: Promise<void> | undefined;

  private subagentWorktree: SubagentWorktree | undefined;

  private backgroundStartedResult(taskId: string) {
    const parentTaskId = this.store.query(
      catalog.queries.makeTaskQuery(taskId),
    )?.parentId;
    const homeDir = globalThis.POCHI_HOME_DIR;
    const transcriptPath =
      parentTaskId && homeDir
        ? getSubagentTranscriptPath(homeDir, parentTaskId, taskId)
        : undefined;
    return {
      result: this.withWorktreeNote(
        createBackgroundSubAgentStartedResult(taskId, transcriptPath),
      ),
      taskId,
      backgroundJobId: getSubAgentBackgroundJobId(taskId),
    };
  }

  private withWorktreeNote(result: unknown, removed?: boolean): unknown {
    if (!this.subagentWorktree) return result;
    const text = typeof result === "string" ? result : JSON.stringify(result);
    return `${text}\n\n${formatSubagentWorktreeNote(this.subagentWorktree, removed)}`;
  }

  private finalizeSubagentWorktree(taskId: string) {
    if (!this.subagentWorktree) return Promise.resolve(undefined);
    return vscodeHost.finalizeSubagentWorktree(taskId).catch((error) => {
      logger.warn("Failed to finalize the subagent worktree", error);
      return undefined;
    });
  }

  moveToBackground(
    taskId: string,
    agentType: string | undefined,
    stopForeground: () => Promise<void>,
    model?: string,
  ): Promise<void> {
    if (this.backgroundHandoff) return this.backgroundHandoff;
    const run = async () => {
      const streaming = this.streamingResult;
      if (streaming?.toolName !== "newTask") {
        throw new Error("Only a running subtask can move to the background.");
      }
      const uid = taskId;
      const task = this.store.query(catalog.queries.makeTaskQuery(uid));
      if (!task?.parentId) throw new Error("Subtask parent is missing.");
      await BackgroundJobManager.forStore(this.store).backgroundSubTask(
        {
          taskId: uid,
          parentTaskId: task.parentId,
          agentType,
          model,
          stopForeground: async () => {
            await stopForeground();
            if (this.status !== "execute:streaming")
              throw new Error(
                "Subtask execution was cancelled during handoff.",
              );
          },
        },
        streaming.abortSignal,
      );
      this.detach(this.backgroundStartedResult(uid));
    };
    this.backgroundHandoff = run().catch((error) => {
      this.detach({ error: toErrorMessage(error) });
      throw error;
    });
    return this.backgroundHandoff;
  }

  detach(result: unknown) {
    if (
      this.state.type !== "execute" &&
      this.state.type !== "execute:streaming"
    ) {
      return;
    }
    const { abort } = this.state;
    // Settle as execute-finish first: the abort listeners' settleAbort then
    // no-ops instead of overwriting the result with an abort error.
    this.transitTo(this.state.type, {
      type: "complete",
      result,
      reason: "execute-finish",
    });
    abort("detached");
  }

  reject() {
    this.transitTo("init", {
      type: "complete",
      result: {},
      reason: "user-reject",
    });
  }

  private async onExecuteDone(result: ExecuteReturnType) {
    // Cancellation may have settled the lifecycle while host preparation
    // was still running. Its late result must not transition it again.
    if (this.state.type !== "execute" || this.state.abortSignal.aborted) {
      if (this.toolName === "newTask" && !isSpawnedTaskResult(result)) {
        const prepared = result as NewTaskReturnType;
        // Background worktrees belong to the executor after handoff. A
        // foreground result still needs its streaming listener to take over.
        if (prepared.result && !prepared.background) {
          await this.finalizeSubagentWorktree(prepared.result);
        }
      }
      if (this.state.type === "execute") {
        this.settleAbort("user-abort", {
          error: this.state.abortSignal.reason,
        });
      }
      return;
    }
    const { abortSignal } = this.checkState("onExecuteDone", "execute");
    if (
      this.toolName === "executeCommand" &&
      typeof result === "object" &&
      result !== null &&
      "streamingOutput" in result
    ) {
      this.onExecuteCommand(result as ExecuteCommandReturnType);
    } else if (this.toolName === "newTask" && isSpawnedTaskResult(result)) {
      this.transitTo("execute", {
        type: "complete",
        result: { result: result.result, taskId: result.taskId },
        reason: "execute-finish",
      });
    } else if (
      this.toolName === "newTask" &&
      !(typeof result === "object" && result !== null && "error" in result)
    ) {
      this.onExecuteNewTask(result as NewTaskReturnType);
    } else {
      this.transitTo("execute", {
        type: "complete",
        result,
        reason: abortSignal.aborted ? "user-abort" : "execute-finish",
      });
    }
  }

  private onExecuteCommand(result: ExecuteCommandReturnType) {
    const signal = threadSignal(result.streamingOutput);
    const { abort, abortSignal } = this.checkState("Streaming", "execute");

    this.transitTo("execute", {
      type: "execute:streaming",
      streamingResult: {
        toolName: "executeCommand",
        output: signal.value,
      },
      abort,
      abortSignal,
    });

    const unsubscribe = signal.subscribe((output) => {
      if (output.status === "completed") {
        const result: Record<string, unknown> = {
          output: output.content,
          isTruncated: output.isTruncated ?? false,
        };
        // do not set error property if it is undefined
        if (output.error) {
          result.error = output.error;
        }
        if (output._meta) {
          result._meta = output._meta;
        }
        this.transitTo("execute:streaming", {
          type: "complete",
          result,
          reason: abortSignal.aborted ? "user-abort" : "execute-finish",
        });
        unsubscribe();
      } else {
        this.transitTo("execute:streaming", {
          type: "execute:streaming",
          streamingResult: {
            toolName: "executeCommand",
            output,
          },
          abort,
          abortSignal,
        });
      }
    });
  }

  private onExecuteNewTask({
    result: uid,
    agentType,
    todos,
    background,
  }: NewTaskReturnType) {
    if (!uid) {
      throw new Error("Missing uid in newTask result");
    }

    if (background) {
      // The TaskExecutor picks the backgrounded task up reactively; the tool
      // call completes immediately and the result arrives later as a
      // subagent-results notification.
      this.transitTo("execute", {
        type: "complete",
        result: this.backgroundStartedResult(uid),
        reason: "execute-finish",
      });
      return;
    }

    const cleanupFns: (() => void)[] = [];
    const cleanup = () => {
      for (const fn of cleanupFns) {
        fn();
      }
    };

    const { abort, abortSignal } = this.checkState(
      "onExecuteNewTask",
      "execute",
    );
    this.transitTo("execute", {
      type: "execute:streaming",
      streamingResult: {
        toolName: this.toolName as "newTask",
        abortSignal,
        throws: (error: string) => {
          this.transitTo("execute:streaming", {
            type: "complete",
            result: {
              error,
            },
            reason: "execute-finish",
          });
          cleanup();
          void this.finalizeSubagentWorktree(uid);
        },
      },
      abort,
      abortSignal,
    });

    const onAbort = () => {
      this.settleAbort("user-abort", {
        error: abortSignal.reason,
      });
      cleanup();
      if (abortSignal.reason !== "detached") {
        void this.finalizeSubagentWorktree(uid);
      }
    };
    if (abortSignal.aborted) {
      onAbort();
    } else {
      abortSignal.addEventListener("abort", onAbort, { once: true });
      cleanupFns.push(() => {
        abortSignal.removeEventListener("abort", onAbort);
      });
    }

    const onTaskUpdate = (task: Task | undefined) => {
      if (
        !this.backgroundHandoff &&
        task?.status === "completed" &&
        this.state.type === "execute:streaming"
      ) {
        if (agentType === constants.AttemptTodoCompletionAgentName && todos) {
          const result = (() => {
            try {
              const rawResult = extractTaskResult(this.store, uid);
              return {
                result: resolveAttemptTodoCompletionResult(rawResult, todos),
              };
            } catch (error) {
              return {
                error: toErrorMessage(error),
              };
            }
          })();
          this.transitTo("execute:streaming", {
            type: "complete",
            result,
            reason: "execute-finish",
          });

          cleanup();
          return;
        }

        const rawResult = extractTaskResult(this.store, uid);
        if (this.subagentWorktree) {
          cleanup();
          void this.finalizeSubagentWorktree(uid).then((finalized) => {
            if (this.state.type !== "execute:streaming") return;
            this.transitTo("execute:streaming", {
              type: "complete",
              result: {
                result: this.withWorktreeNote(
                  rawResult,
                  finalized?.removed ?? false,
                ),
              },
              reason: "execute-finish",
            });
          });
          return;
        }
        const result = {
          result: rawResult,
        };
        this.transitTo("execute:streaming", {
          type: "complete",
          result,
          reason: "execute-finish",
        });

        cleanup();
      }
    };

    const unsubscribe = this.store.subscribe(
      catalog.queries.makeTaskQuery(uid),
      (task) => onTaskUpdate(task),
    );
    cleanupFns.push(unsubscribe);
  }

  private settleAbort(reason: AbortReason, result: unknown) {
    if (
      this.state.type === "init" ||
      this.state.type === "execute" ||
      this.state.type === "execute:streaming"
    ) {
      this.transitTo(this.state.type, {
        type: "complete",
        result,
        reason,
      });
    }
  }

  private checkState<T extends ToolCallState["type"]>(
    op: string,
    expectedState: T,
  ): Extract<ToolCallState, { type: T }> {
    if (this.state.type !== expectedState) {
      throw new Error(
        `[${this.toolName}:${this.toolCallId}] ${op} is not allowed in ${this.state.type}, expects ${expectedState}`,
      );
    }

    return this.state as Extract<ToolCallState, { type: T }>;
  }

  private transitTo(
    expectedState: ToolCallState["type"] | ToolCallState["type"][],
    newState: ToolCallState,
  ): void {
    const expectedStates = Array.isArray(expectedState)
      ? expectedState
      : [expectedState];

    if (!expectedStates.includes(this.state.type)) {
      throw new Error(
        `[${this.toolName}:${this.toolCallId}] failed to transit to ${newState.type}, expects ${expectedState}, but in ${this.state.type}`,
      );
    }

    this.state = newState;

    logger.debug(
      `${this.toolName}:${this.toolCallId} transitioned to ${newState.type}`,
    );
    this.emit(this.state.type, this.state);
  }
}
