import {
  type BackgroundTaskState,
  type MaybePromise,
  getLogger,
  isForkAgentUseCase,
  prompts,
  toErrorMessage,
} from "@getpochi/common";
import {
  isAssistantMessageWithEmptyParts,
  isAssistantMessageWithNoToolCalls,
  isAssistantMessageWithPartialToolCalls,
  isAssistantMessageWithStreamingParts,
  prepareLastMessageForRetry,
} from "@getpochi/common/message-utils";
import {
  type BatchedToolCallResult,
  type CompiledToolPolicies,
  ToolCallQueue,
  compileToolPolicies,
  getAllowedToolNames,
  getToolCallCancelErrorMessage,
  isUserInputToolPart,
  validateToolPolicy,
} from "@getpochi/tools";
import {
  type AbstractChat,
  type ToolUIPart,
  getStaticToolName,
  isStaticToolUIPart,
  lastAssistantMessageIsCompleteWithToolCalls,
} from "ai";

import type { BlobStore } from "../../blob-store";
import type { PrepareRequestGetters } from "../../chat/flexible-chat-transport";
import type { TaskTranscriptSink } from "../../chat/task-transcript";
import { defaultCatalog as catalog } from "../../livestore";
import {
  getTaskErrorMessage,
  isAwaitingFollowupAnswer,
  isResultMessage,
} from "../../task-utils";
import type { LiveKitStore, Message, RequestData, Task } from "../../types";

const logger = getLogger("TaskExecutor");

const TaskExecutorMaxStep = 50;
/** Generic subagents run arbitrary work, so they get a higher step budget than memory extraction. */
const TaskExecutorSubagentMaxStep = 256;
const TaskExecutorMaxRetry = 8;
const TaskExecutorMaxToolRejections = 5;
const TaskExecutorMaxConcurrency = 10;
/**
 * Remaining assistant turns at which a step-bounded task starts being warned.
 * The budget is invisible to the model otherwise, so bounded fork agents used
 * to spend their last turn starting an edit they could not finish.
 */
const TaskExecutorStepBudgetReminderThreshold = 2;

interface TaskExecutorToolCallExecution {
  taskId: string;
  storeId: string;
  toolName: string;
  toolCallId: string;
  input: unknown;
  abortSignal: AbortSignal;
  allowBackground?: boolean;
  toolPolicies: CompiledToolPolicies | undefined;
  cwd?: string;
  agentType?: string;
}

export interface RunningTaskAdaptor {
  /** Expands `~` in tool path rules. */
  readonly homeDir?: string;
  waitUntilReady?(): Promise<void>;
  getRequestGetters(context: {
    taskId: string;
    parentTaskId?: string;
    cwd: string | undefined;
    omitCustomRules?: boolean;
  }): PrepareRequestGetters;
  /**
   * Resolves a per-task model override (e.g. a subagent's `model` field).
   * Returning undefined keeps the adaptor's default model.
   */
  resolveTaskLLM?(context: {
    taskId: string;
    cwd: string | undefined;
    taskState: BackgroundTaskState;
  }): Promise<RequestData["llm"] | undefined>;
  executeToolCall(args: TaskExecutorToolCallExecution): Promise<unknown>;
  onTaskError?(taskId: string, error: Error): MaybePromise<void>;
  /**
   * Runs once a task completes or fails, before its result is delivered. It
   * may return a note to append to that result, e.g. the fate of the task's
   * isolated worktree.
   */
  onTaskFinished?(taskId: string): MaybePromise<string | undefined>;
  /** Writes a subagent's transcript at `getSubagentTranscriptPath`. */
  writeSubagentTranscript?(
    request: Parameters<TaskTranscriptSink["writeTaskTranscript"]>[0] & {
      parentTaskId: string;
    },
  ): Promise<void>;
}

type TaskToolOutput = {
  tool: string;
  toolCallId: string;
  output: unknown;
};

type CreateTaskExecutorOptions = {
  store: LiveKitStore;
  blobStore: BlobStore;
  readTaskState: (
    taskId: string,
  ) => MaybePromise<BackgroundTaskState | undefined>;
  /** Fork agents from a previous Webview/run should be left interrupted. */
  shouldRunForkTask?: (taskId: string) => boolean;
  /** Waits for in-flight restoration if the task's persistence policy is unknown. */
  isLocalTask?: (taskId: string) => MaybePromise<boolean>;
  adaptor: RunningTaskAdaptor;
  clearFileStateCache?: (taskId: string) => MaybePromise<void>;
  createChatKit: CreateRunningTaskChatKit;
  waitForBackgroundJobs?: (
    taskId: string,
    abortSignal: AbortSignal,
  ) => Promise<void>;
  onTaskSettled?: (taskId: string) => void;
  /** Called when a task takes an execution slot, e.g. after waiting in the queue. */
  onTaskStarted?: (taskId: string) => void;
};

type RunningTaskChat = {
  messages: Message[];
  /** The AI SDK request status; a request is in flight while it is "submitted" or "streaming". */
  status?: string;
  stop: () => Promise<void>;
  sendMessage: () => Promise<void>;
  addToolOutput: AbstractChat<Message>["addToolOutput"];
  appendOrReplaceMessage: (message: Message) => void;
};

type RunningTaskChatKit = {
  chat: RunningTaskChat;
  markStartToolsExecution: () => void;
  markEndToolsExecution: () => void;
  persistToolOutput: () => void;
  markAsFailed: (error: Error) => MaybePromise<void>;
  subscribeBackgroundJobs: () => () => void;
  flushPendingInput: (options?: { interrupted?: boolean }) => boolean;
  queueUserInput?: (input: {
    parts: Array<{ type: "text"; text: string }>;
  }) => string;
};

type CreateRunningTaskChatKit = (options: {
  taskId: string;
  store: LiveKitStore;
  blobStore: BlobStore;
  abortSignal: AbortSignal;
  taskState: BackgroundTaskState;
  getters: PrepareRequestGetters;
  appendMessage: (message: Message) => void;
}) => MaybePromise<RunningTaskChatKit>;

export class TaskExecutor {
  private readonly runningTasks = new Map<
    string,
    { task: RunningTask; done: Promise<void> }
  >();
  private readonly taskDoneWaiters = new Map<string, Set<() => void>>();
  private unsubscribe: (() => void) | undefined;
  private started = false;
  private disposed = false;

  constructor(private readonly options: CreateTaskExecutorOptions) {}

  start() {
    if (this.disposed) return;
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.options.store.subscribe(
      catalog.queries.runnableTasks$,
      () => this.reconcileRunnableTasks(),
    );
    this.reconcileRunnableTasks();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.started = false;
    await Promise.all(
      [
        ...new Set([
          ...this.readRunnableTasks().map((task) => task.id),
          ...this.runningTasks.keys(),
        ]),
      ].map((taskId) => this.stopTask(taskId)),
    );
    this.runningTasks.clear();
    this.resolveAllTaskDoneWaiters();
  }

  /** Resolves once no task is runnable or running. */
  async drain() {
    this.start();

    while (!this.disposed) {
      const runnableTasks = this.readRunnableTasks();
      this.reconcile(runnableTasks);

      if (runnableTasks.length === 0 && this.runningTasks.size === 0) {
        return;
      }

      const activeTasks = [...this.runningTasks.values()];
      await Promise.race([
        ...activeTasks.map((runningTask) =>
          runningTask.done.catch(() => undefined),
        ),
        sleep(100),
      ]);
    }
  }

  /**
   * Stops one background task: aborts its running loop and marks it failed
   * with an AbortError so `runnableTasks$` stops matching it. Without the
   * failed status, the next reconcile would pick the task up again.
   */
  async stopTask(taskId: string) {
    const task = this.options.store.query(
      catalog.queries.makeTaskQuery(taskId),
    );
    if (
      task &&
      (isRunnableTaskStatus(task.status) || this.runningTasks.has(taskId))
    ) {
      const policy = this.options.isLocalTask?.(taskId) ?? false;
      const local = typeof policy === "boolean" ? policy : await policy;
      this.options.store.commit(
        ...catalog.taskEvents(local, [
          catalog.events.taskFailed({
            id: taskId,
            error: {
              kind: "AbortError",
              message: "Stopped by user.",
            },
            updatedAt: new Date(),
          }),
        ]),
      );
    }
    const runningTask = this.runningTasks.get(taskId);
    if (runningTask) {
      await runningTask.task.dispose();
      await runningTask.done.catch(() => undefined);
    }
  }

  waitForTaskDone(taskId: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.start();

    if (this.isTaskDone(taskId)) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let waiters = this.taskDoneWaiters.get(taskId);
      if (!waiters) {
        waiters = new Set();
        this.taskDoneWaiters.set(taskId, waiters);
      }
      waiters.add(resolve);
    });
  }

  isTaskRunning(taskId: string) {
    return this.runningTasks.has(taskId);
  }

  /**
   * Delivers a message to a task this executor is running.
   *
   * @returns undefined when the task is not running or its loop has already
   * ended, so the caller has to resume it instead.
   */
  async sendMessage(
    taskId: string,
    message: string,
    options?: { interrupt?: boolean },
  ): Promise<"queued" | "interrupted" | undefined> {
    const runningTask = this.runningTasks.get(taskId);
    if (!runningTask) return undefined;
    return runningTask.task.sendMessage(message, options);
  }

  /** Whether a runnable task is waiting for a free execution slot. */
  isTaskQueued(taskId: string) {
    if (!this.started || this.disposed || this.runningTasks.has(taskId)) {
      return false;
    }
    if (this.runningTasks.size < TaskExecutorMaxConcurrency) return false;
    const task = this.options.store.query(
      catalog.queries.makeTaskQuery(taskId),
    );
    return !!task?.background && isRunnableTaskStatus(task.status);
  }

  private readRunnableTasks() {
    return this.options.store.query(catalog.queries.runnableTasks$);
  }

  private isTaskDone(taskId: string) {
    if (this.runningTasks.has(taskId)) return false;
    const task = this.options.store.query(
      catalog.queries.makeTaskQuery(taskId),
    );
    return !!task && !isRunnableTaskStatus(task.status);
  }

  private reconcileRunnableTasks() {
    this.reconcile(this.readRunnableTasks());
  }

  private reconcile(tasks: readonly Task[]) {
    // Queued tasks may finish or be cancelled before a RunningTask is created.
    for (const taskId of this.taskDoneWaiters.keys()) {
      if (this.isTaskDone(taskId)) this.resolveTaskDoneWaiters(taskId);
    }
    // Tool-triggered cancellation is persisted by the host that owns the store.
    // Abort the active loop as well, so an in-flight request cannot keep running.
    for (const [taskId, runningTask] of this.runningTasks) {
      const task = this.options.store.query(
        catalog.queries.makeTaskQuery(taskId),
      );
      runningTask.task.observeTaskStatus(task?.status);
      if (
        task?.status === "failed" &&
        task.error?.kind === "AbortError" &&
        // Stopping the response to deliver a steering message leaves the same
        // failure behind; the task restarts from it on its own.
        !runningTask.task.isSteering
      ) {
        void runningTask.task
          .dispose()
          .catch((error) =>
            logger.warn({ taskId, error }, "Failed to stop cancelled task"),
          );
      }
    }
    for (const task of tasks) {
      if (this.runningTasks.size >= TaskExecutorMaxConcurrency) {
        return;
      }
      if (!this.runningTasks.has(task.id)) {
        this.startRunningTask(task.id);
      }
    }
  }

  private startRunningTask(taskId: string) {
    if (this.disposed) return;
    const task = new RunningTask({
      ...this.options,
      taskId,
    });
    // Keep the task active until its asynchronous finalization has finished.
    // drain() must not poll the already-resolved execution promise meanwhile.
    const runningTask = {
      task,
      done: task.done
        .catch(async (error) => {
          const normalizedError = toError(error);
          logger.warn(
            { taskId, error: normalizedError },
            "Task execution failed",
          );
          await this.options.adaptor.onTaskError?.(taskId, normalizedError);
        })
        .then(() => this.finishTask(taskId))
        .finally(() => {
          if (this.runningTasks.get(taskId) === runningTask) {
            this.runningTasks.delete(taskId);
          }
          if (!this.disposed) this.options.onTaskSettled?.(taskId);
          this.resolveTaskDoneWaiters(taskId);
          if (!this.disposed && this.started) {
            this.reconcileRunnableTasks();
          }
        }),
    };
    this.runningTasks.set(taskId, runningTask);
    this.options.onTaskStarted?.(taskId);
  }

  private async finishTask(taskId: string) {
    if (this.disposed || !this.options.adaptor.onTaskFinished) return;
    const status = this.options.store.query(
      catalog.queries.makeTaskQuery(taskId),
    )?.status;
    if (status !== "completed" && status !== "failed") return;
    try {
      await this.options.adaptor.onTaskFinished(taskId);
    } catch (error) {
      logger.warn({ taskId, error }, "Failed to finish task");
    }
  }

  private resolveTaskDoneWaiters(taskId: string) {
    const waiters = this.taskDoneWaiters.get(taskId);
    if (!waiters) return;
    this.taskDoneWaiters.delete(taskId);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private resolveAllTaskDoneWaiters() {
    for (const taskId of this.taskDoneWaiters.keys()) {
      this.resolveTaskDoneWaiters(taskId);
    }
  }
}

class RunningTask {
  private readonly abortController = new AbortController();
  private readonly toolCallQueue = new ToolCallQueue();
  private taskState: BackgroundTaskState = {};
  private chatKit: RunningTaskChatKit | undefined;
  private retryCount = 0;
  private toolRejectionCount = 0;
  private lastStepBudgetReminderStep: number | undefined;
  private disposed = false;
  /** The loop has ended; messages sent now must resume the task instead. */
  private closed = false;
  private executingTools = false;
  /**
   * A steering message arrived while tools ran: `skipped` when it cut tool
   * calls of the step, `boundary` when there was nothing left to skip.
   */
  private steeredTools: "skipped" | "boundary" | undefined;
  /**
   * A steering message stopped the in-flight response. `stopping` until the
   * loop sees the abort failure that the stop leaves behind, `restarting`
   * until the next request moves the task out of that failed state.
   */
  private steer: "none" | "stopping" | "restarting" = "none";
  /** Settles once the chat kit exists, or with undefined if it never will. */
  private resolveChatKitReady: (chatKit?: RunningTaskChatKit) => void =
    () => {};
  private readonly chatKitReady = new Promise<RunningTaskChatKit | undefined>(
    (resolve) => {
      this.resolveChatKitReady = resolve;
    },
  );
  /** Wakes the wait for background jobs when a message arrives. */
  private messageWake: AbortController | undefined;

  get isSteering(): boolean {
    return this.steer !== "none";
  }

  /** The restart after a steer is underway once the task is no longer failed. */
  observeTaskStatus(status: string | undefined) {
    if (this.steer === "restarting" && status !== "failed") {
      this.steer = "none";
    }
  }

  readonly done: Promise<void>;

  constructor(
    private readonly options: Omit<
      CreateTaskExecutorOptions,
      "onTaskSettled" | "onTaskStarted"
    > & { taskId: string },
  ) {
    this.done = this.run();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.abortController.abort("user-abort");
    await this.toolCallQueue.abort("user-abort");
    await this.chatKit?.chat.stop();
  }

  async sendMessage(
    message: string,
    options?: { interrupt?: boolean },
  ): Promise<"queued" | "interrupted" | undefined> {
    const chatKit = this.chatKit ?? (await this.chatKitReady);
    if (!chatKit || this.closed || this.disposed) return undefined;
    this.queueMessage(chatKit, message);
    this.messageWake?.abort();
    if (options?.interrupt !== true) return "queued";

    const isRequesting =
      chatKit.chat.status === "submitted" ||
      chatKit.chat.status === "streaming";
    if (!isRequesting && !this.executingTools) return "queued";
    if (this.executingTools) {
      // Running tool calls finish; the ones that have not started are
      // skipped. Either way the message goes out right after them.
      const skipped = this.toolCallQueue.interrupt("steered");
      this.steeredTools = skipped ? "skipped" : "boundary";
      return skipped ? "interrupted" : "queued";
    }
    if (isRequesting) {
      this.steer = "stopping";
      void chatKit.chat
        .stop()
        .catch((error) =>
          logger.warn(
            { taskId: this.options.taskId, error },
            "Failed to stop the response for a steering message",
          ),
        );
    }
    return "interrupted";
  }

  private queueMessage(chatKit: RunningTaskChatKit, message: string) {
    if (chatKit.queueUserInput) {
      chatKit.queueUserInput({ parts: [{ type: "text", text: message }] });
    } else {
      chatKit.chat.appendOrReplaceMessage(createUserMessage(message));
    }
  }

  private async waitForBackgroundJobs() {
    const wait = this.options.waitForBackgroundJobs;
    if (!wait) return;
    const wake = new AbortController();
    this.messageWake = wake;
    try {
      await wait(
        this.options.taskId,
        AbortSignal.any([this.abortController.signal, wake.signal]),
      );
    } finally {
      this.messageWake = undefined;
    }
  }

  private async run() {
    let unsubscribeBackgroundJobs: (() => void) | undefined;
    try {
      await this.options.adaptor.waitUntilReady?.();
      this.abortController.signal.throwIfAborted();
      this.taskState =
        (await this.options.readTaskState(this.options.taskId)) ?? {};
      this.abortController.signal.throwIfAborted();
      if (
        this.taskState.useCase !== undefined &&
        this.options.shouldRunForkTask?.(this.options.taskId) === false
      ) {
        const policy = this.options.isLocalTask?.(this.options.taskId) ?? false;
        const local = typeof policy === "boolean" ? policy : await policy;
        this.abortController.signal.throwIfAborted();
        this.options.store.commit(
          ...catalog.taskEvents(local, [
            catalog.events.taskFailed({
              id: this.options.taskId,
              error: {
                kind: "AbortError",
                message: "Interrupted fork agent is not resumed.",
              },
              updatedAt: new Date(),
            }),
          ]),
        );
        return;
      }
      this.chatKit = await this.createChatKit();
      this.abortController.signal.throwIfAborted();
      this.resolveChatKitReady(this.chatKit);
      unsubscribeBackgroundJobs = this.chatKit.subscribeBackgroundJobs();

      while (!this.abortController.signal.aborted) {
        const stepResult = await this.step();
        this.abortController.signal.throwIfAborted();
        if (stepResult === "finished") {
          // Return an unanswered question without waiting or sending notices.
          // A queued message answers it, so it still goes out.
          if (isAwaitingFollowupAnswer(this.chat.messages.at(-1))) {
            if (this.chatKit.flushPendingInput()) {
              await this.sendNextMessage();
              continue;
            }
            return;
          }
          await this.waitForBackgroundJobs();
          this.abortController.signal.throwIfAborted();
          if (!this.chatKit.flushPendingInput()) return;
          await this.sendNextMessage();
          continue;
        }

        if (stepResult === "steered") {
          // A steer is not a failed attempt, so the retry budget is untouched.
        } else if (stepResult === "retry") {
          this.retryCount += 1;
          if (this.retryCount > TaskExecutorMaxRetry) {
            const task = this.task;
            const lastError =
              task?.status === "failed"
                ? getTaskErrorMessage(task.error)
                : undefined;
            throw new Error(
              `The task failed to complete, max retry count reached.${lastError ? ` Last error: ${lastError}` : ""}`,
            );
          }
        } else {
          this.retryCount = 0;
        }

        await this.sendNextMessage();
      }
    } catch (error) {
      if (this.abortController.signal.aborted) {
        return;
      }
      const normalizedError = toError(error);
      if (this.chatKit) {
        await this.chatKit.markAsFailed(normalizedError);
      } else {
        const policy = this.options.isLocalTask?.(this.options.taskId) ?? false;
        const local = typeof policy === "boolean" ? policy : await policy;
        if (this.abortController.signal.aborted) return;
        this.options.store.commit(
          ...catalog.taskEvents(local, [
            catalog.events.taskFailed({
              id: this.options.taskId,
              error: {
                kind: "InternalError",
                message: normalizedError.message,
              },
              updatedAt: new Date(),
            }),
          ]),
        );
      }
      throw normalizedError;
    } finally {
      // Set before anything is awaited: from here on, a message must resume
      // the task rather than wait in a queue nobody reads.
      this.closed = true;
      this.resolveChatKitReady(undefined);
      await this.toolCallQueue.abort("user-abort");
      unsubscribeBackgroundJobs?.();
    }
  }

  private get task() {
    return (
      this.options.store.query(
        catalog.queries.makeTaskQuery(this.options.taskId),
      ) ?? undefined
    );
  }

  private get chat() {
    if (!this.chatKit) {
      throw new Error("Task chat is not initialized.");
    }
    return this.chatKit.chat;
  }

  private async createChatKit() {
    const parentTaskId =
      this.taskState.parentTaskId ?? this.task?.parentId ?? undefined;
    const context = {
      taskId: this.options.taskId,
      ...(parentTaskId ? { parentTaskId } : {}),
      cwd: normalizeCwd(this.task?.cwd),
    };
    let getters = this.options.adaptor.getRequestGetters(context);

    const llmOverride = await this.options.adaptor.resolveTaskLLM?.({
      taskId: context.taskId,
      cwd: context.cwd,
      taskState: this.taskState,
    });
    if (llmOverride) {
      getters = { ...getters, getLLM: () => llmOverride };
    }

    const customAgent = getters
      .getCustomAgents?.()
      ?.find((agent) => agent.name === this.taskState.agentType);
    const environmentGetters = this.options.adaptor.getRequestGetters({
      ...context,
      omitCustomRules: customAgent?.omitAgentsMd === true,
    });
    getters = { ...getters, getEnvironment: environmentGetters.getEnvironment };

    // Subagent tasks store only the agent name; the tool whitelist is
    // resolved here so both the request-side tool selection and the
    // execution-side validation derive from the same agent definition.
    if (this.taskState.agentType && !this.taskState.tools) {
      if (!customAgent) {
        throw new Error(
          `Custom agent "${this.taskState.agentType}" not found for background subagent task.`,
        );
      }
      if (customAgent.tools) {
        this.taskState = { ...this.taskState, tools: customAgent.tools };
      }
    }

    this.abortController.signal.throwIfAborted();
    return this.options.createChatKit({
      taskId: this.options.taskId,
      store: this.options.store,
      blobStore: this.options.blobStore,
      abortSignal: this.abortController.signal,
      taskState: this.taskState,
      getters,
      appendMessage: (message) => this.chat.appendOrReplaceMessage(message),
    });
  }

  private async step(): Promise<"finished" | "next" | "retry" | "steered"> {
    const lastMessage = this.chat.messages.at(-1);
    if (!lastMessage) {
      throw new Error("No messages in the task chat.");
    }

    const messageResult = await this.processMessage(lastMessage);
    if (messageResult) return messageResult;

    this.throwIfMaxStepExceeded();
    return this.processToolCalls(lastMessage);
  }

  private async processMessage(
    message: Message,
  ): Promise<"finished" | "retry" | "steered" | undefined> {
    const task = this.task;
    if (!task) {
      throw new Error("Task is not loaded.");
    }
    if (task.status !== "failed") {
      // The response finished before the steer could stop it, or the restart
      // after it is underway. The message rides along with the next request.
      this.steer = "none";
    }

    // A result or a request for user input ends every background task.
    if (
      (task.status === "completed" || task.status === "pending-input") &&
      isResultMessage(message)
    ) {
      return "finished";
    }

    if (task.status === "failed") {
      if (isAbortTaskError(task.error)) {
        if (this.steer === "stopping") {
          // Stays marked until the next request leaves the failed state, so
          // the executor does not take this failure for a cancellation.
          this.steer = "restarting";
          const processed = await this.prepareRetryMessage(message);
          if (processed) {
            this.chat.appendOrReplaceMessage(processed);
          }
          // Delivers the queued message as the continuation of the cut-off
          // response. If it cannot go out on its own, the next request
          // carries it.
          this.chatKit?.flushPendingInput({ interrupted: true });
          return "steered";
        }
        throw toError(task.error);
      }
      // Retrying the same request fails the same way; fail now with the real
      // reason so the parent learns why instead of a generic retry-limit error.
      if (isNonRetryableTaskError(task.error)) {
        throw new Error(task.error.message);
      }
      const processed = await this.prepareRetryMessage(message);
      if (processed) {
        this.replaceLastMessageForRetry(processed);
      }
      return "retry";
    }

    if (message.role !== "assistant") {
      return "retry";
    }

    if (
      isAssistantMessageWithEmptyParts(message) ||
      isAssistantMessageWithPartialToolCalls(message) ||
      lastAssistantMessageIsCompleteWithToolCalls({
        messages: this.chat.messages,
      })
    ) {
      const processed = await this.prepareRetryMessage(message);
      if (processed) {
        this.replaceLastMessageForRetry(processed);
      }
      return "retry";
    }

    if (isAssistantMessageWithNoToolCalls(message)) {
      this.chat.appendOrReplaceMessage(
        createUserMessage(
          prompts.createSystemReminder(
            isAssistantMessageWithStreamingParts(message)
              ? prompts.incompleteResponseReminder
              : prompts.toolCallsReminder,
          ),
        ),
      );
      return "retry";
    }
  }

  private async processToolCalls(
    message: Message,
  ): Promise<"finished" | "next"> {
    const toolCalls = message.parts
      .filter(isStaticToolUIPart)
      .filter((toolCall) => toolCall.state === "input-available");

    if (toolCalls.length === 0) {
      return "next";
    }

    const executableToolCalls = toolCalls.filter(
      (toolCall) => !isUserInputToolPart(toolCall),
    );

    if (executableToolCalls.length === 0) {
      return "finished";
    }

    for (const toolCall of executableToolCalls) {
      this.toolCallQueue.enqueue({
        toolCallId: toolCall.toolCallId,
        toolName: getStaticToolName(toolCall),
        input: toolCall.input,
        run: () => this.runToolCall(toolCall as ToolUIPart),
        cancel: (reason) =>
          this.addToolOutput({
            tool: getStaticToolName(toolCall),
            toolCallId: toolCall.toolCallId,
            output: { error: getToolCallCancelErrorMessage(reason) },
          }),
      });
    }

    const chatKit = this.chatKit;
    if (!chatKit) {
      throw new Error("Task chat is not initialized.");
    }

    chatKit.markStartToolsExecution();
    this.executingTools = true;
    try {
      await this.toolCallQueue.start();
    } finally {
      this.executingTools = false;
      chatKit.markEndToolsExecution();
    }
    if (this.steeredTools) {
      // The message changes the plan, so it goes out as its own turn rather
      // than as a note to fold into the work in progress.
      chatKit.flushPendingInput({
        interrupted: this.steeredTools === "skipped",
      });
      this.steeredTools = undefined;
    }
    return "next";
  }

  private async runToolCall(
    toolCall: ToolUIPart,
  ): Promise<BatchedToolCallResult> {
    const toolName = getStaticToolName(toolCall);
    const toolPolicies = this.taskState.tools
      ? compileToolPolicies([...this.taskState.tools])
      : undefined;

    try {
      this.validateToolCall(toolName, toolCall.input, toolPolicies);
      this.toolRejectionCount = 0;
    } catch (error) {
      const normalizedError = toError(error);
      await this.addToolOutput({
        tool: toolName,
        toolCallId: toolCall.toolCallId,
        output: { error: normalizedError.message },
      });
      if (
        normalizedError.message.startsWith(
          "The task kept calling disallowed tools",
        )
      ) {
        throw normalizedError;
      }
      return {
        kind: "error",
        error: normalizedError.message,
      };
    }

    try {
      const result = await this.options.adaptor.executeToolCall({
        taskId: this.options.taskId,

        storeId: this.options.store.storeId,
        toolName,
        toolCallId: toolCall.toolCallId,
        input: toolCall.input,
        abortSignal: this.abortController.signal,
        allowBackground: !isForkAgentUseCase(this.taskState.useCase),
        toolPolicies,
        cwd: normalizeCwd(this.task?.cwd),
        agentType: this.taskState.agentType,
      });

      await this.addToolOutput({
        tool: toolName,
        toolCallId: toolCall.toolCallId,
        output: result,
      });

      const toolError = getToolExecutionError(result);
      if (toolError) {
        return {
          kind: "error",
          error: toolError,
        };
      }

      return { kind: "success" };
    } catch (error) {
      const message = toErrorMessage(error);
      await this.addToolOutput({
        tool: toolName,
        toolCallId: toolCall.toolCallId,
        output: { error: message },
      });
      throw toError(error);
    }
  }

  private validateToolCall(
    toolName: string,
    input: unknown,
    toolPolicies: CompiledToolPolicies | undefined,
  ) {
    const allowedToolsSet = this.taskState.tools
      ? getAllowedToolNames([...this.taskState.tools])
      : undefined;

    if (allowedToolsSet && !allowedToolsSet.has(toolName)) {
      this.toolRejectionCount += 1;
      if (this.toolRejectionCount >= TaskExecutorMaxToolRejections) {
        throw new Error(
          `The task kept calling disallowed tools (${this.toolRejectionCount}). Stopping.`,
        );
      }
      throw new Error(`Tool ${toolName} is not allowed for this task.`);
    }

    validateToolPolicy(toolName, input, toolPolicies, {
      cwd: normalizeCwd(this.task?.cwd) ?? "",
      homeDir: this.options.adaptor.homeDir,
    });
  }

  private async addToolOutput(output: TaskToolOutput) {
    await this.chat.addToolOutput(output as never);
    this.chatKit?.persistToolOutput();
  }

  private replaceLastMessageForRetry(message: Message): void {
    this.chat.appendOrReplaceMessage(message);
    if (isAssistantMessageWithStreamingParts(message)) {
      this.chat.appendOrReplaceMessage(
        createUserMessage(
          prompts.createSystemReminder(prompts.incompleteResponseReminder),
        ),
      );
    }
  }

  private async prepareRetryMessage(
    message: Message,
  ): Promise<Message | undefined> {
    const retryMessage = await prepareLastMessageForRetry(message, () =>
      this.options.clearFileStateCache?.(this.options.taskId),
    );
    return retryMessage ? (retryMessage as Message) : undefined;
  }

  /** Guards the step budget, warns the model when it is nearly out, then sends. */
  private async sendNextMessage() {
    this.throwIfMaxStepReached();
    this.maybeAppendStepBudgetReminder();
    await this.chat.sendMessage();
  }

  private throwIfMaxStepReached() {
    const { effectiveStepCount, maxSteps } = this.getStepLimitState();

    if (effectiveStepCount >= maxSteps) {
      this.throwMaxStepError(effectiveStepCount, maxSteps);
    }
  }

  private throwIfMaxStepExceeded() {
    const { effectiveStepCount, maxSteps } = this.getStepLimitState();

    if (effectiveStepCount > maxSteps) {
      this.throwMaxStepError(effectiveStepCount, maxSteps);
    }
  }

  /**
   * Reports the used/allowed steps so a step-limit death is distinguishable
   * from other failures in the reported error.
   */
  private throwMaxStepError(
    effectiveStepCount: number,
    maxSteps: number,
  ): never {
    throw new Error(
      `The task failed to complete, max step count reached (used ${effectiveStepCount} of ${maxSteps} steps).`,
    );
  }

  /**
   * Tells a step-bounded task how little budget is left, so it can batch its
   * remaining writes and still reach attemptCompletion. Only tasks with an
   * explicit budget (fork agents) are warned; the generic limits are high
   * enough that the warning would only be noise.
   */
  private maybeAppendStepBudgetReminder() {
    if (this.taskState.maxSteps === undefined) return;

    const { effectiveStepCount, maxSteps } = this.getStepLimitState();
    const remainingSteps = maxSteps - effectiveStepCount;
    if (remainingSteps > TaskExecutorStepBudgetReminderThreshold) return;
    // One reminder per step, otherwise retries would stack duplicates.
    if (this.lastStepBudgetReminderStep === effectiveStepCount) return;
    this.lastStepBudgetReminderStep = effectiveStepCount;

    const reminder = prompts.createSystemReminder(
      prompts.stepBudgetReminder({ remainingSteps, maxSteps }),
    );
    const lastMessage = this.chat.messages.at(-1);
    if (lastMessage?.role === "user") {
      // Fold into the pending reminder turn (e.g. the tool-calls reminder)
      // rather than emitting two consecutive user messages.
      this.chat.appendOrReplaceMessage({
        ...lastMessage,
        parts: [...lastMessage.parts, { type: "text", text: reminder }],
      } as Message);
      return;
    }
    this.chat.appendOrReplaceMessage(createUserMessage(reminder));
  }

  private getStepLimitState() {
    const stepCount = countStepStarts(this.chat.messages);
    const effectiveStepCount = Math.max(
      0,
      stepCount - (this.taskState.baselineStepCount ?? 0),
    );
    const maxSteps =
      this.taskState.maxSteps ??
      (this.taskState.useCase === undefined
        ? TaskExecutorSubagentMaxStep
        : TaskExecutorMaxStep);

    return { effectiveStepCount, maxSteps };
  }
}

function createUserMessage(prompt: string): Message {
  return {
    id: crypto.randomUUID(),
    role: "user",
    parts: [
      {
        type: "text",
        text: prompt,
      },
    ],
  } as Message;
}

function getToolExecutionError(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("error" in result)) {
    return undefined;
  }

  const { error } = result;
  if (error == null) {
    return undefined;
  }

  return toErrorMessage(error);
}

function countStepStarts(messages: ReadonlyArray<Pick<Message, "parts">>) {
  return messages
    .flatMap((message) => message.parts)
    .filter((part) => part.type === "step-start").length;
}

function isAbortTaskError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "kind" in error &&
    error.kind === "AbortError"
  );
}

function isNonRetryableTaskError(
  error: Task["error"] | undefined,
): error is Extract<Task["error"], { kind: "APICallError" }> {
  return error?.kind === "APICallError" && error.isRetryable === false;
}

function normalizeCwd(cwd: string | null | undefined) {
  return cwd ?? undefined;
}

export function isRunnableTaskStatus(status: string) {
  return status === "pending-model" || status === "pending-tool";
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === "string") return new Error(error);
  return new Error(JSON.stringify(error));
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
