import type { PendingApproval } from "@/features/approval";
import { useLatest } from "@/lib/hooks/use-latest";
import { setDeliverExternalMessage } from "@/lib/vscode";
import { getLogger } from "@getpochi/common";
import type {
  DeliverExternalMessageParams,
  SendMessageToTaskResult,
} from "@getpochi/common/vscode-webui-bridge";
import type { Message, PendingInput, Task } from "@getpochi/livekit";
import { isUserInputToolPart } from "@getpochi/tools";
import { isStaticToolUIPart } from "ai";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import {
  useAutoApproveGuard,
  useBatchExecuteManager,
  useToolCallLifeCycle,
} from "../lib/chat-state";
import type { PendingInputController } from "./use-chat-submit";

const logger = getLogger("UseExternalMessageReceiver");
const DefaultDeliveryTimeoutMs = 15_000;

export type SteeredBatchState = {
  skipped: boolean;
};

export interface UseExternalMessageReceiverProps {
  taskId: string;
  isSubTask: boolean;
  isLoading: boolean;
  /** Synchronous check for an in-flight AI SDK request (avoids React render lag). */
  isChatBusy?: () => boolean;
  isAboutToExecuteWithAutoApprove: boolean;
  allowSendMessage: boolean;
  isBlockingBusy: boolean;
  /** True while a newly opened task is still waiting to commit its initial seed prompt. */
  isSeedInitializing?: boolean;
  /** True while model list, settings hydration, initial model selection, or task model restore are settling. */
  isModelsLoading: boolean;
  isModelValid: boolean;
  /** True while per-task MCP config override is still loading on a reopened task. */
  isMcpConfigLoading?: boolean;
  taskStatus: Task["status"] | undefined;
  pendingApproval: PendingApproval | undefined;
  messages: Message[];
  pendingInput: PendingInput;
  pendingInputController: PendingInputController;
  /** Shared with `sendAutomaticallyWhen` so a steered tool batch flushes as its own turn. */
  steeredBatchRef?: React.RefObject<SteeredBatchState | undefined>;
  stopChat: () => Promise<void>;
  sendPendingInput: (options?: {
    automatic?: boolean;
    interrupted?: boolean;
  }) => boolean;
}

type Waiter = {
  check: () => boolean;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function hasPendingExecutableToolCalls(messages: Message[]): boolean {
  const lastMessage = messages.at(-1);
  if (lastMessage?.role !== "assistant") return false;
  return lastMessage.parts.some(
    (part) =>
      isStaticToolUIPart(part) &&
      part.state === "input-available" &&
      !isUserInputToolPart(part),
  );
}

/**
 * Registers the `WebviewHostApi.deliverExternalMessage` handler for a top-level
 * task tab so its spawning parent task can send queued, steering, or resume
 * messages via `sendMessage`.
 *
 * Messages are injected directly into `LiveChatKit`'s pending-input queue
 * rather than the composer draft box, leaving any active user typing intact.
 * Deliveries are serialized per tab so concurrent steering calls cannot race
 * each other's `stop()` / flush sequence.
 */
export function useExternalMessageReceiver({
  taskId,
  isSubTask,
  isLoading,
  isChatBusy,
  isAboutToExecuteWithAutoApprove,
  allowSendMessage,
  isBlockingBusy,
  isSeedInitializing = false,
  isModelsLoading,
  isModelValid,
  isMcpConfigLoading = false,
  taskStatus,
  pendingApproval,
  messages,
  pendingInput,
  pendingInputController,
  steeredBatchRef,
  stopChat,
  sendPendingInput,
}: UseExternalMessageReceiverProps) {
  const autoApproveGuard = useAutoApproveGuard();
  const { isExecuting, completeToolCalls } = useToolCallLifeCycle();
  const batchExecuteManager = useBatchExecuteManager();
  const fallbackSteeredBatchRef = useRef<SteeredBatchState | undefined>(
    undefined,
  );
  const activeSteeredBatchRef = steeredBatchRef ?? fallbackSteeredBatchRef;
  const [batchSettledTick, setBatchSettledTick] = useState(0);

  const latest = useLatest({
    taskId,
    isLoading,
    isChatBusy,
    isExecuting,
    isAboutToExecuteWithAutoApprove,
    allowSendMessage,
    isBlockingBusy,
    isSeedInitializing,
    isModelsLoading,
    isModelValid,
    isMcpConfigLoading,
    taskStatus,
    pendingApproval,
    messages,
    pendingInput,
    pendingInputController,
    stopChat,
    sendPendingInput,
    autoApproveGuard,
    batchExecuteManager,
    activeSteeredBatchRef,
  });

  const waitersRef = useRef(new Set<Waiter>());
  const deliveryQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const unmountedRef = useRef(false);
  const generationRef = useRef(0);

  // Re-evaluate all active state waiters whenever relevant reactive state updates.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dependencies are the exact reactive signals polled by waiter predicates.
  useEffect(() => {
    for (const waiter of [...waitersRef.current]) {
      if (waiter.check()) {
        clearTimeout(waiter.timer);
        waitersRef.current.delete(waiter);
        waiter.resolve();
      }
    }
  }, [
    isLoading,
    isExecuting,
    isAboutToExecuteWithAutoApprove,
    allowSendMessage,
    isBlockingBusy,
    isSeedInitializing,
    isModelsLoading,
    isModelValid,
    isMcpConfigLoading,
    taskStatus,
    pendingApproval,
    messages.length,
    pendingInput,
  ]);

  // After a running tool batch was steered with `interrupt: true`,
  // `sendAutomaticallyWhen` yields so the steering message goes out as its own
  // turn with after-interruption framing once running tool calls settle.
  // biome-ignore lint/correctness/useExhaustiveDependencies: batchSettledTick wakes this effect when the non-reactive batchExecuteManager queue becomes idle.
  useEffect(() => {
    if (isSubTask) return;
    const steered = activeSteeredBatchRef.current;
    if (!steered) return;
    if (isExecuting) return;
    if (batchExecuteManager.isActive(taskId)) {
      let cancelled = false;
      void batchExecuteManager.whenIdle?.(taskId).then(() => {
        if (!cancelled && !batchExecuteManager.isActive(taskId)) {
          setBatchSettledTick((tick) => tick + 1);
        }
      });
      return () => {
        cancelled = true;
      };
    }
    if (isLoading || isChatBusy?.()) {
      activeSteeredBatchRef.current = undefined;
      return;
    }
    if (isBlockingBusy || completeToolCalls.length > 0) return;
    if (hasPendingExecutableToolCalls(messages)) return;

    activeSteeredBatchRef.current = undefined;
    // Respect an explicit user Stop/Abort while the steered batch was finishing.
    if (autoApproveGuard.current === "stop") return;
    if (pendingInputController.pendingInput.userInputs.length === 0) return;

    sendPendingInput({
      automatic: false,
      interrupted: steered.skipped,
    });
  }, [
    isSubTask,
    taskId,
    isExecuting,
    batchExecuteManager,
    batchSettledTick,
    isLoading,
    isChatBusy,
    isBlockingBusy,
    completeToolCalls.length,
    messages,
    pendingInputController,
    sendPendingInput,
    autoApproveGuard,
    activeSteeredBatchRef,
  ]);

  useEffect(() => {
    if (isSubTask) {
      return;
    }
    unmountedRef.current = false;
    const generation = ++generationRef.current;
    const isStale = () =>
      unmountedRef.current || generationRef.current !== generation;
    const assertActiveAndWithinBudget = (
      deadline: number,
      targetId: string,
      timeoutMs: number,
    ) => {
      if (isStale()) {
        throw new Error(
          "Target task view unmounted before delivery completed.",
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out delivering message to target task "${targetId}" (${timeoutMs}ms).`,
        );
      }
    };

    const isBatchRunning = () => {
      const current = latest.current;
      return (
        current.isExecuting ||
        current.batchExecuteManager.isActive(current.taskId)
      );
    };

    const isChatStreaming = () => {
      const current = latest.current;
      return current.isLoading || current.isChatBusy?.() === true;
    };

    const waitUntil = (
      predicate: () => boolean,
      deadline: number,
      timeoutMessage: string,
    ): Promise<void> => {
      if (isStale()) {
        return Promise.reject(
          new Error("Target task view unmounted before delivery completed."),
        );
      }
      if (predicate()) return Promise.resolve();
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return Promise.reject(new Error(timeoutMessage));
      }
      return new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          check: predicate,
          resolve,
          reject,
          timer: setTimeout(() => {
            waitersRef.current.delete(waiter);
            reject(new Error(timeoutMessage));
          }, remainingMs),
        };
        waitersRef.current.add(waiter);
      });
    };

    const awaitWithDeadline = (
      promise: Promise<unknown>,
      deadline: number,
      timeoutMessage: string,
    ): Promise<void> => {
      if (isStale()) {
        return Promise.reject(
          new Error("Target task view unmounted before delivery completed."),
        );
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return Promise.reject(new Error(timeoutMessage));
      }
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (cb: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(waiter.timer);
          waitersRef.current.delete(waiter);
          cb();
        };
        const waiter: Waiter = {
          check: () => false,
          resolve: () => finish(resolve),
          reject: (error) => finish(() => reject(error)),
          timer: setTimeout(() => {
            finish(() => reject(new Error(timeoutMessage)));
          }, remainingMs),
        };
        waitersRef.current.add(waiter);
        promise.then(
          () => finish(resolve),
          (error) =>
            finish(() =>
              reject(error instanceof Error ? error : new Error(String(error))),
            ),
        );
      });
    };

    const queueMessage = (message: string) =>
      latest.current.pendingInputController.queueUserInput({
        parts: [{ type: "text", text: message }],
        display: { raw: { text: message } },
      });

    const steerRunningBatch = (
      message: string,
      targetId: string,
    ): SendMessageToTaskResult => {
      const current = latest.current;
      // Explicit steering should continue the agent once the running tool ends.
      current.autoApproveGuard.current = "auto";
      queueMessage(message);
      const skipped = current.batchExecuteManager.interrupt(
        targetId,
        "steered",
      );
      current.activeSteeredBatchRef.current = {
        skipped:
          (current.activeSteeredBatchRef.current?.skipped ?? false) || skipped,
      };
      // Ensure the steered-batch flush effect wakes when the non-reactive
      // batch queue finishes, even if React props do not change afterward.
      void current.batchExecuteManager.whenIdle?.(targetId).then(() => {
        if (!isStale() && !current.batchExecuteManager.isActive(targetId)) {
          setBatchSettledTick((tick) => tick + 1);
        }
      });
      return {
        success: true,
        status: skipped ? "interrupted" : "queued",
        taskId: targetId,
      };
    };

    /**
     * Enqueues and flushes synchronously with zero `await` in between so
     * `ChatToolbar`'s idle effect cannot race and steal the queued message.
     */
    const enqueueAndFlush = (
      message: string,
      interrupted: boolean,
      flushedStatus: "resumed" | "interrupted",
    ): SendMessageToTaskResult => {
      const current = latest.current;
      const queuedId = queueMessage(message);
      const flushed = current.sendPendingInput(
        interrupted
          ? { automatic: false, interrupted: true }
          : { automatic: false },
      );
      if (flushed) {
        return { success: true, status: flushedStatus, taskId: current.taskId };
      }
      if (isChatStreaming() || isBatchRunning()) {
        return { success: true, status: "queued", taskId: current.taskId };
      }
      current.pendingInputController.removeUserInput(queuedId);
      throw new Error(
        `Failed to deliver message to target task "${current.taskId}".`,
      );
    };

    const deliverOne = async (
      params: DeliverExternalMessageParams,
      deadline: number,
      timeoutMs: number,
    ): Promise<SendMessageToTaskResult> => {
      assertActiveAndWithinBudget(deadline, params.taskId, timeoutMs);
      const targetId = latest.current.taskId;
      if (params.taskId !== targetId) {
        throw new Error(
          `Target task mismatch: panel is displaying "${targetId}", expected "${params.taskId}".`,
        );
      }
      if (!params.message.trim()) {
        throw new Error("The message is empty.");
      }

      if (latest.current.isModelsLoading || latest.current.isMcpConfigLoading) {
        await waitUntil(
          () =>
            !latest.current.isModelsLoading &&
            !latest.current.isMcpConfigLoading,
          deadline,
          `Timed out waiting for model configuration on target task "${targetId}".`,
        );
        assertActiveAndWithinBudget(deadline, targetId, timeoutMs);
      }
      if (!latest.current.isModelValid) {
        throw new Error(
          `Target task "${targetId}" has no available model selected.`,
        );
      }

      // Defer queueing until a freshly spawned task has committed its initial
      // seed prompt so an early follow-up cannot initialize an empty task and
      // cause `useChatInitialization` to skip the original prompt.
      if (latest.current.isSeedInitializing) {
        await waitUntil(
          () => !latest.current.isSeedInitializing,
          deadline,
          `Timed out waiting for target task "${targetId}" to finish initializing.`,
        );
        assertActiveAndWithinBudget(deadline, targetId, timeoutMs);
      }

      // Wait for persisted queued inputs to load on a reopened tab so
      // `flushPendingInput` succeeds synchronously without polling heuristics.
      const queuedInputsReady =
        latest.current.pendingInputController.whenQueuedUserInputsLoaded?.();
      if (queuedInputsReady) {
        await awaitWithDeadline(
          queuedInputsReady,
          deadline,
          `Timed out waiting for queued input storage on target task "${targetId}".`,
        );
        assertActiveAndWithinBudget(deadline, targetId, timeoutMs);
      }

      const interrupt = params.interrupt === true;
      const state = latest.current;

      // Do not interrupt compaction or mermaid repair; the idle effect delivers
      // the queued input once the blocking operation completes.
      if (state.isBlockingBusy) {
        queueMessage(params.message);
        return { success: true, status: "queued", taskId: targetId };
      }

      // Actively executing tool batch (including the window immediately after
      // clicking Approve before React commits `isExecuting = true`): running
      // calls finish; `interrupt: true` skips unstarted calls and flushes the
      // steering message as its own turn once running calls settle.
      if (isBatchRunning()) {
        if (!interrupt) {
          queueMessage(params.message);
          return { success: true, status: "queued", taskId: targetId };
        }
        return steerRunningBatch(params.message, targetId);
      }

      // Active model request.
      if (isChatStreaming()) {
        if (!interrupt) {
          queueMessage(params.message);
          return { success: true, status: "queued", taskId: targetId };
        }
        const prevAutoApproveGuard = state.autoApproveGuard.current;
        state.autoApproveGuard.current = "stop";
        try {
          await state.stopChat();
        } catch (error) {
          logger.warn("Failed to stop target task stream for steering", {
            taskId: targetId,
            error,
          });
        }
        try {
          await waitUntil(
            () => latest.current.allowSendMessage || isBatchRunning(),
            deadline,
            `Timed out waiting for target task "${targetId}" to stop before delivering steering message.`,
          );
          assertActiveAndWithinBudget(deadline, targetId, timeoutMs);
        } catch (error) {
          latest.current.autoApproveGuard.current = prevAutoApproveGuard;
          throw error;
        }
        if (isBatchRunning()) {
          return steerRunningBatch(params.message, targetId);
        }
        try {
          const result = enqueueAndFlush(params.message, true, "interrupted");
          if ("success" in result && result.status === "queued") {
            latest.current.autoApproveGuard.current = "auto";
          }
          return result;
        } catch (error) {
          latest.current.autoApproveGuard.current = prevAutoApproveGuard;
          throw error;
        }
      }

      // Auto-approved tool call about to start (no request or batch active yet).
      if (state.isAboutToExecuteWithAutoApprove) {
        if (!interrupt) {
          queueMessage(params.message);
          return { success: true, status: "queued", taskId: targetId };
        }
        return enqueueAndFlush(params.message, true, "interrupted");
      }

      // Waiting for manual tool approval: never auto-approve.
      // `interrupt: false` keeps the message queued for the user;
      // `interrupt: true` cancels pending unapproved tool calls and flushes immediately.
      const hasManualToolApproval =
        state.pendingApproval !== undefined &&
        state.pendingApproval.name !== "retry";
      if (hasManualToolApproval) {
        if (!interrupt) {
          queueMessage(params.message);
          return { success: true, status: "queued", taskId: targetId };
        }
        return enqueueAndFlush(params.message, true, "interrupted");
      }

      // Freshly spawned task whose initial prompt is about to be started by
      // `usePendingModelAutoStart`: let `attachPendingInput` carry the message
      // into that initial request instead of racing a second turn.
      if (
        state.taskStatus === "pending-model" &&
        state.messages.length === 1 &&
        state.messages[0]?.role === "user"
      ) {
        queueMessage(params.message);
        return { success: true, status: "queued", taskId: targetId };
      }

      // Idle / completed / failed / pending-input / awaiting follow-up answer / retry countdown.
      return enqueueAndFlush(params.message, false, "resumed");
    };

    const enqueueDelivery = (
      params: DeliverExternalMessageParams,
    ): Promise<SendMessageToTaskResult> => {
      const timeoutMs = params.timeoutMs ?? DefaultDeliveryTimeoutMs;
      const deadline = Date.now() + timeoutMs;
      if (isStale()) {
        return Promise.reject(
          new Error("Target task view unmounted before delivery completed."),
        );
      }
      if (timeoutMs <= 0) {
        return Promise.reject(
          new Error(
            `Timed out delivering message to target task "${params.taskId}" (${timeoutMs}ms).`,
          ),
        );
      }
      const run = () => {
        if (isStale()) {
          return Promise.reject(
            new Error("Target task view unmounted before delivery completed."),
          );
        }
        if (Date.now() >= deadline) {
          return Promise.reject(
            new Error(
              `Timed out delivering message to target task "${params.taskId}" (${timeoutMs}ms).`,
            ),
          );
        }
        return deliverOne(params, deadline, timeoutMs);
      };
      const next = deliveryQueueRef.current.then(run, run);
      deliveryQueueRef.current = next.catch(() => undefined);
      return next;
    };

    const clearDeliverHandler = setDeliverExternalMessage(enqueueDelivery);

    return () => {
      unmountedRef.current = true;
      generationRef.current += 1;
      clearDeliverHandler();
      const unmountError = new Error(
        "Target task view unmounted before delivery completed.",
      );
      for (const waiter of [...waitersRef.current]) {
        clearTimeout(waiter.timer);
        waiter.reject(unmountError);
      }
      waitersRef.current.clear();
    };
  }, [isSubTask, latest]);
}
