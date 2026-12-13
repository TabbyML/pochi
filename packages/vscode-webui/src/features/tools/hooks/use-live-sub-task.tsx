import type { TaskThreadSource } from "@/components/task-thread";
import {
  type ToolCallLifeCycle,
  type ToolCallStatusRegistry,
  useBatchExecuteManager,
  useLiveChatKitGetters,
  useToolCallLifeCycle,
} from "@/features/chat";
import {
  ReadyForRetryError,
  isRetryableError,
  useMixinReadyForRetryError,
  useRetry,
} from "@/features/retry";
import { useCustomAgent } from "@/lib/hooks/use-custom-agents";
import { useDebounceState } from "@/lib/hooks/use-debounce-state";
import { useTaskMcpConfigOverride } from "@/lib/hooks/use-task-mcp-config-override";
import { blobStore } from "@/lib/remote-blob-store";
import { useDefaultStore } from "@/lib/use-default-store";

import { vscodeHost } from "@/lib/vscode";
import { useChat } from "@ai-sdk/react";
import { constants, shouldRunSubAgentInBackground } from "@getpochi/common";
import type { BuiltinSubAgentInfo } from "@getpochi/common/vscode-webui-bridge";
import { catalog } from "@getpochi/livekit";
import { useLiveChatKit } from "@getpochi/livekit/react";
import {
  type Todo,
  compileToolPolicies,
  isUserInputToolName,
  parseOutputSchema,
} from "@getpochi/tools";
import {
  getStaticToolName,
  lastAssistantMessageIsCompleteWithToolCalls,
} from "ai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createSubtaskBatchedToolCall } from "../../chat/lib/batched-tool-call-adapters";
import type { ToolProps } from "../components/types";

export function useLiveSubTask(
  { tool, isExecuting }: Pick<ToolProps<"newTask">, "tool" | "isExecuting">,
  toolCallStatusRegistry: ToolCallStatusRegistry,
):
  | (TaskThreadSource & {
      parentId: string;
      moveToBackground: () => Promise<void>;
    })
  | undefined {
  const lifecycle = useToolCallLifeCycle().getToolCallLifeCycle({
    toolName: getStaticToolName(tool),
    toolCallId: tool.toolCallId,
  });
  const batchExecuteManager = useBatchExecuteManager();

  const agentType =
    tool.state !== "input-streaming" ? tool.input?.agentType : undefined;
  const model =
    tool.state !== "input-streaming" ? tool.input?.model : undefined;
  // Background subtasks are driven by the TaskExecutor, not by this hook.
  // Decided from the tool input alone, like the lifecycle does, so both sides
  // agree without racing on task state.
  const background =
    tool.state !== "input-streaming" &&
    shouldRunSubAgentInBackground(tool.input);
  const {
    customAgent,
    customAgentModel,
    isLoading: isCustomAgentLoading,
  } = useCustomAgent(agentType, model);
  const attemptCompletionSchema = useMemo(() => {
    const resultSchema = customAgent?.isBuiltIn
      ? customAgent._internal?.resultSchema
      : undefined;
    return resultSchema ? parseOutputSchema(resultSchema) : undefined;
  }, [customAgent?.isBuiltIn, customAgent?._internal?.resultSchema]);
  // biome-ignore lint/style/noNonNullAssertion: uid must have been set.
  const uid = tool.input?._meta?.uid!;
  const abortController = useRef(new AbortController());
  const streamStopped = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    const streamingResult = ensureNewTaskStreamingResult(
      lifecycle.streamingResult,
    );
    if (!isExecuting || !streamingResult) {
      return;
    }

    const { abortSignal } = streamingResult;
    const onAbort = () => {
      abortController.current.abort(abortSignal.reason);
      batchExecuteManager.abort(uid, abortSignal.reason);
    };
    abortSignal.addEventListener("abort", onAbort);
    return () => {
      abortSignal.removeEventListener("abort", onAbort);
    };
  }, [batchExecuteManager, isExecuting, lifecycle.streamingResult, uid]);

  const store = useDefaultStore();
  const task = store.useQuery(catalog.queries.makeTaskQuery(uid));
  const { mcpConfigOverride, isLoading: isMcpConfigLoading } =
    useTaskMcpConfigOverride(task?.parentId);
  const todosRef = useRef<Todo[] | undefined>(undefined);
  todosRef.current =
    tool.state !== "input-streaming" &&
    agentType === constants.AttemptTodoCompletionAgentName
      ? tool.input?._meta?.todos
      : undefined;
  const getters = useLiveChatKitGetters({
    todos: todosRef,
    isSubTask: true,
    omitCustomRules: customAgent?.omitAgentsMd === true,
    modelOverride: customAgentModel,
    mcpConfigOverride,
    taskId: uid,
    cwd: task?.cwd,
  });

  // FIXME: handle auto retry for output without task.
  const chatKit = useLiveChatKit({
    store,
    blobStore,
    taskId: uid,
    abortSignal: abortController.current.signal,

    getters,
    isSubTask: true,
    customAgent,
    attemptCompletionSchema,
    sendAutomaticallyWhen: (x) => {
      const streamingResult = ensureNewTaskStreamingResult(
        lifecycle.streamingResult,
      );
      if (!streamingResult || abortController.current.signal.aborted) {
        return false;
      }
      // AI SDK v5 will retry regardless of the status if sendAutomaticallyWhen is set.
      if (chatKit.chat.status === "error") {
        return false;
      }
      return lastAssistantMessageIsCompleteWithToolCalls(x);
    },
    onToolCall: async ({ toolCall }) => {
      const streamingResult = ensureNewTaskStreamingResult(
        lifecycle.streamingResult,
      );
      if (!streamingResult) {
        throw new Error("Unexpected parent toolCall state");
      }

      // completion tools
      if (isUserInputToolName(toolCall.toolName)) {
        // no-op
        return;
      }

      // Must be sub-task
      if (!task?.parentId) {
        return;
      }

      const builtinSubAgentInfo: BuiltinSubAgentInfo | undefined =
        tool.input?.agentType === "browser"
          ? {
              type: tool.input.agentType,
              sessionId: uid,
            }
          : tool.input?.agentType === "explore"
            ? { type: "explore" }
            : undefined;
      const toolPolicies = compileToolPolicies(customAgent?.tools);

      if (abortController.current.signal.aborted) {
        return;
      }

      batchExecuteManager.enqueue(
        uid,
        createSubtaskBatchedToolCall({
          store,
          toolCall,
          uid,
          storeId: store.storeId,
          cwd: task.cwd ?? undefined,
          abortSignal: abortController.current.signal,
          contentType: customAgentModel?.contentType,
          builtinSubAgentInfo,
          toolPolicies,
          addToolOutput,
          toolCallStatusRegistry,
        }),
      );
    },
    onStreamFinish: () => {
      streamStopped.current?.();
      streamStopped.current = undefined;
      if (!abortController.current.signal.aborted) {
        batchExecuteManager.processQueue(uid);
      }
    },
  });

  const {
    messages,
    status,
    error,
    setMessages,
    sendMessage,
    addToolOutput,
    regenerate,
  } = useChat({
    chat: chatKit.chat,
    experimental_throttle: constants.StreamingUpdateThrottleMs,
  });

  const [retryCount, setRetryCount] = useState(0);
  const retryImpl = useRetry({
    messages,
    setMessages,
    sendMessage,
    regenerate,
    clearFileStateCache: () => vscodeHost.clearFileStateCache(uid),
  });
  // Guards against two retry triggers firing in the same commit (e.g. the init
  // autostart and a pending retry), which would otherwise both pass the status
  // check and start two concurrent requests on the same chat.
  const retryInFlight = useRef(false);
  const retry = useCallback(
    (error?: Error) => {
      // Read the live chat status rather than the render snapshot: once the
      // first trigger has called sendMessage, the snapshot still says "ready".
      const liveStatus = chatKit.chat.status;
      if (
        retryInFlight.current ||
        abortController.current.signal.aborted ||
        !isExecuting ||
        (liveStatus !== "ready" && liveStatus !== "error")
      ) {
        return;
      }
      retryInFlight.current = true;
      Promise.resolve(retryImpl(error ?? new ReadyForRetryError()))
        .catch(() => {
          // errors are surfaced through the chat status
        })
        .finally(() => {
          retryInFlight.current = false;
        });
    },
    [retryImpl, isExecuting, chatKit.chat],
  );
  const retryWithCount = useCallback(
    (error?: Error) => {
      const streamingResult = ensureNewTaskStreamingResult(
        lifecycle.streamingResult,
      );
      if (!isExecuting || !streamingResult) {
        return;
      }
      setRetryCount((count) => count + 1);
      if (retryCount > SubtaskMaxRetry) {
        const lastError =
          error && !(error instanceof ReadyForRetryError)
            ? ` Last error: ${error.message}`
            : "";
        streamingResult.throws(
          `The sub-task failed to complete, max retry count reached.${lastError}`,
        );
        return;
      }
      retry(error);
    },
    [retry, retryCount, lifecycle.streamingResult, isExecuting],
  );

  const errorForRetry = useMixinReadyForRetryError(messages, error);
  const [
    pendingErrorForRetry,
    setPendingErrorForRetry,
    setDebouncedPendingErrorForRetry,
  ] = useDebounceState<Error | undefined>(undefined, 1000);
  useEffect(() => {
    const streamingResult = ensureNewTaskStreamingResult(
      lifecycle.streamingResult,
    );
    if (
      isExecuting &&
      // Don't arm a retry while the lifecycle is still preparing the task
      // (e.g. creating its isolated worktree) or parent MCP config is loading;
      // the init autostart sends the first request once it's ready.
      streamingResult &&
      !!task?.parentId &&
      !isMcpConfigLoading &&
      errorForRetry &&
      (status === "ready" || status === "error")
    ) {
      setPendingErrorForRetry(errorForRetry);
    } else {
      // Cancel any pending retry armed under conditions that no longer hold,
      // so a stale retry can't fire after a request has started.
      setPendingErrorForRetry(undefined);
    }
  }, [
    errorForRetry,
    setPendingErrorForRetry,
    status,
    isExecuting,
    lifecycle.streamingResult,
    task?.parentId,
    isMcpConfigLoading,
  ]);
  useEffect(() => {
    const streamingResult = ensureNewTaskStreamingResult(
      lifecycle.streamingResult,
    );
    if (!isExecuting || !streamingResult) {
      return;
    }
    if (!pendingErrorForRetry) {
      return;
    }

    setDebouncedPendingErrorForRetry(undefined);
    if (isRetryableError(pendingErrorForRetry)) {
      retryWithCount(pendingErrorForRetry);
    } else {
      // The sub-task can't recover on its own: end the parent's newTask call
      // with the error so the parent agent knows it stopped and why.
      streamingResult.throws(
        `The sub-task stopped with an error: ${describeSubtaskError(pendingErrorForRetry)}`,
      );
    }
  }, [
    retryWithCount,
    pendingErrorForRetry,
    setDebouncedPendingErrorForRetry,
    lifecycle.streamingResult,
    isExecuting,
  ]);

  useEffect(() => {
    if (isExecuting && status === "ready" && errorForRetry === undefined) {
      // Reset retry count when status is ok and no error
      setRetryCount(0);
    }
  }, [isExecuting, status, errorForRetry]);

  const stepCount = useMemo(() => {
    return messages
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "step-start").length;
  }, [messages]);
  const [currentStepCount, setCurrentStepCount] = useState(0);
  useEffect(() => {
    if (isExecuting && stepCount > currentStepCount) {
      setCurrentStepCount(stepCount);
    }
  }, [stepCount, currentStepCount, isExecuting]);

  useEffect(() => {
    const streamingResult = ensureNewTaskStreamingResult(
      lifecycle.streamingResult,
    );
    if (!isExecuting || !streamingResult) {
      return;
    }
    if (currentStepCount > SubtaskMaxStep) {
      streamingResult.throws(
        "The sub-task failed to complete, max step count reached.",
      );
    }
  }, [currentStepCount, lifecycle.streamingResult, isExecuting]);

  useInitAutoStart({
    start: retry,
    enabled:
      !background &&
      tool.state === "input-available" &&
      isExecuting &&
      // Wait for the lifecycle to finish preparing the task (e.g. creating
      // its isolated worktree) so the first request sees the final cwd.
      !!ensureNewTaskStreamingResult(lifecycle.streamingResult) &&
      !!task?.parentId &&
      !isCustomAgentLoading &&
      !isMcpConfigLoading &&
      currentStepCount <= SubtaskMaxStep &&
      !abortController.current.signal.aborted &&
      // task is not completed or aborted
      !(
        (task?.status === "failed" && task.error?.kind === "AbortError") ||
        task?.status === "completed"
      ),
  });

  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    const updateIsLoading = () => {
      setIsLoading(
        !!(
          ensureNewTaskStreamingResult(lifecycle.streamingResult) &&
          !abortController.current.signal.aborted &&
          (status === "submitted" || status === "streaming") &&
          [...toolCallStatusRegistry.entries()].every(
            ([_, value]) => !value.isExecuting,
          )
        ),
      );
    };
    updateIsLoading();

    const unsubscribe = toolCallStatusRegistry.on("updated", updateIsLoading);
    return () => unsubscribe();
  }, [toolCallStatusRegistry, lifecycle.streamingResult, status]);

  if (!task) {
    // The task is not found in store, useLiveSubTask is not available
    return undefined;
  }

  if (!task.parentId) {
    throw new Error("Sub task must have parentId");
  }

  return {
    parentId: task.parentId,
    moveToBackground: () =>
      lifecycle.moveToBackground(
        uid,
        agentType,
        async () => {
          const finished = new Promise<void>((resolve) => {
            if (
              chatKit.chat.status === "streaming" ||
              chatKit.chat.status === "submitted"
            ) {
              streamStopped.current = resolve;
            } else resolve();
          });
          abortController.current.abort("detached");
          await chatKit.chat.stop();
          await batchExecuteManager.stop(uid, "user-abort");
          await finished;
        },
        model,
      ),
    messages,
    todos: [],
    isLoading,
  };
}

const SubtaskMaxStep = 65535;
const SubtaskMaxRetry = 8;

const useInitAutoStart = ({
  start,
  enabled,
}: {
  start: () => void;
  enabled: boolean;
}) => {
  const initStarted = useRef(false);
  useEffect(() => {
    if (enabled && !initStarted.current) {
      initStarted.current = true;
      start();
    }
  }, [start, enabled]);
};

const describeSubtaskError = (error: Error) => {
  if (error instanceof ReadyForRetryError && error.kind === "content-filter") {
    return "the model's response was blocked by the content filter.";
  }
  return error.message || "unknown error.";
};

const ensureNewTaskStreamingResult = (
  streamingResult: ToolCallLifeCycle["streamingResult"],
) => {
  if (streamingResult?.toolName !== "newTask") {
    return undefined;
  }
  return streamingResult;
};
