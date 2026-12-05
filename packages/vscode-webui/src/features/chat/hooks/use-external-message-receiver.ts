import type { PendingApproval } from "@/features/approval";
import { useLatest } from "@/lib/hooks/use-latest";
import { setDeliverExternalMessage } from "@/lib/vscode";
import { getLogger } from "@getpochi/common";
import type {
  DeliverExternalMessageParams,
  SendMessageToTaskResult,
} from "@getpochi/common/vscode-webui-bridge";
import type { Message, PendingInput, Task } from "@getpochi/livekit";
import { useEffect, useRef } from "react";
import {
  useAutoApproveGuard,
  useBatchExecuteManager,
  useToolCallLifeCycle,
} from "../lib/chat-state";
import type { PendingInputController } from "./use-chat-submit";

const logger = getLogger("UseExternalMessageReceiver");
const DefaultDeliveryTimeoutMs = 15_000;

export interface UseExternalMessageReceiverProps {
  taskId: string;
  isSubTask: boolean;
  isLoading: boolean;
  isAboutToExecuteWithAutoApprove: boolean;
  allowSendMessage: boolean;
  isBlockingBusy: boolean;
  /** True while a newly opened task is still waiting to commit its initial seed prompt. */
  isSeedInitializing?: boolean;
  isModelsLoading: boolean;
  isModelValid: boolean;
  taskStatus: Task["status"] | undefined;
  pendingApproval: PendingApproval | undefined;
  messages: Message[];
  pendingInput: PendingInput;
  pendingInputController: PendingInputController;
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
  isAboutToExecuteWithAutoApprove,
  allowSendMessage,
  isBlockingBusy,
  isSeedInitializing = false,
  isModelsLoading,
  isModelValid,
  taskStatus,
  pendingApproval,
  messages,
  pendingInput,
  pendingInputController,
  stopChat,
  sendPendingInput,
}: UseExternalMessageReceiverProps) {
  const autoApproveGuard = useAutoApproveGuard();
  const { isExecuting } = useToolCallLifeCycle();
  const batchExecuteManager = useBatchExecuteManager();

  const latest = useLatest({
    taskId,
    isLoading,
    isExecuting,
    isAboutToExecuteWithAutoApprove,
    allowSendMessage,
    isBlockingBusy,
    isSeedInitializing,
    isModelsLoading,
    isModelValid,
    taskStatus,
    pendingApproval,
    messages,
    pendingInput,
    pendingInputController,
    stopChat,
    sendPendingInput,
    autoApproveGuard,
    batchExecuteManager,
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
    taskStatus,
    pendingApproval,
    messages.length,
    pendingInput,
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

    const isStillQueued = (queuedId: string) =>
      latest.current.pendingInputController.pendingInput.userInputs.some(
        (item) => item.id === queuedId,
      );

    /**
     * Attempts to flush the queued message immediately; if `LiveChatKit` is
     * still finishing its async `loadQueuedUserInputs()` on a freshly reopened
     * tab, retries when `pendingInput` publishes the loaded snapshot.
     */
    const flushQueuedMessage = async (
      queuedId: string,
      interrupted: boolean,
      deadline: number,
    ): Promise<"flushed" | "queued"> => {
      let lastQueuedMessageCount = latest.current.messages.length;
      const assertDeliveredOrThrowRemoved = (): "flushed" => {
        const current = latest.current;
        if (
          current.isLoading ||
          isBatchRunning() ||
          current.messages.length > lastQueuedMessageCount
        ) {
          return "flushed";
        }
        throw new Error(
          `Queued message for target task "${current.taskId}" was removed before delivery.`,
        );
      };
      const tryFlush = () =>
        latest.current.sendPendingInput(
          interrupted
            ? { automatic: false, interrupted: true }
            : { automatic: false },
        );

      if (isBatchRunning()) {
        return "queued";
      }
      if (tryFlush()) {
        return "flushed";
      }
      if (!isStillQueued(queuedId)) {
        return assertDeliveredOrThrowRemoved();
      }

      while (!isStale() && Date.now() < deadline) {
        if (!isStillQueued(queuedId)) {
          return assertDeliveredOrThrowRemoved();
        }
        const current = latest.current;
        if (current.isLoading || isBatchRunning()) {
          return "queued";
        }
        const prevPending = current.pendingInput;
        const prevMessageCount = current.messages.length;
        // The entry is still queued after these messages appeared (e.g.
        // reopened-tab history hydration), so advance the baseline per turn to
        // avoid spinning and to keep removal detection accurate.
        lastQueuedMessageCount = prevMessageCount;
        try {
          await waitUntil(
            () =>
              !isStillQueued(queuedId) ||
              latest.current.isLoading ||
              isBatchRunning() ||
              latest.current.messages.length !== prevMessageCount ||
              latest.current.pendingInput !== prevPending,
            deadline,
            "Timed out waiting for queued input storage to load.",
          );
        } catch {
          return isStillQueued(queuedId)
            ? "queued"
            : assertDeliveredOrThrowRemoved();
        }
        if (!isStillQueued(queuedId)) {
          return assertDeliveredOrThrowRemoved();
        }
        if (latest.current.isLoading || isBatchRunning()) {
          return "queued";
        }
        if (tryFlush()) {
          return "flushed";
        }
        if (!isStillQueued(queuedId)) {
          return assertDeliveredOrThrowRemoved();
        }
      }

      return isStillQueued(queuedId)
        ? "queued"
        : assertDeliveredOrThrowRemoved();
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

      if (latest.current.isModelsLoading) {
        await waitUntil(
          () => !latest.current.isModelsLoading,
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

      const interrupt = params.interrupt === true;
      const state = latest.current;
      const queuedId = state.pendingInputController.queueUserInput({
        parts: [{ type: "text", text: params.message }],
        display: { raw: { text: params.message } },
      });

      // Do not interrupt compaction or mermaid repair; the idle effect delivers
      // the queued input once the blocking operation completes.
      if (state.isBlockingBusy) {
        return { success: true, status: "queued", taskId: targetId };
      }

      // Actively executing tool batch (including the window immediately after
      // clicking Approve before React commits `isExecuting = true`): running
      // calls finish; `interrupt: true` skips unstarted calls so the queued
      // message rides the next turn right away.
      if (isBatchRunning()) {
        if (!interrupt) {
          return { success: true, status: "queued", taskId: targetId };
        }
        const skipped = state.batchExecuteManager.interrupt(
          targetId,
          "steered",
        );
        return {
          success: true,
          status: skipped ? "interrupted" : "queued",
          taskId: targetId,
        };
      }

      // Active model request or auto-approved tool call about to start.
      if (state.isLoading || state.isAboutToExecuteWithAutoApprove) {
        if (!interrupt) {
          return { success: true, status: "queued", taskId: targetId };
        }
        const messageCountBeforeStop = state.messages.length;
        state.autoApproveGuard.current = "stop";
        if (state.isLoading) {
          try {
            await state.stopChat();
          } catch (error) {
            logger.warn("Failed to stop target task stream for steering", {
              taskId: targetId,
              error,
            });
          }
        }
        try {
          await waitUntil(
            () => latest.current.allowSendMessage || isBatchRunning(),
            deadline,
            `Timed out waiting for target task "${targetId}" to stop before delivering steering message.`,
          );
        } catch (error) {
          // Retract the queued entry if still unconsumed so a caller retry
          // cannot duplicate the instruction; acknowledge acceptance only if
          // the conversation actually grew while stopping (not if removed).
          const removed =
            latest.current.pendingInputController.removeUserInput(queuedId);
          if (
            !removed &&
            !isStillQueued(queuedId) &&
            latest.current.messages.length > messageCountBeforeStop
          ) {
            return { success: true, status: "queued", taskId: targetId };
          }
          throw error;
        }
        if (isBatchRunning()) {
          const skipped = latest.current.batchExecuteManager.interrupt(
            targetId,
            "steered",
          );
          return {
            success: true,
            status: skipped ? "interrupted" : "queued",
            taskId: targetId,
          };
        }
        await flushQueuedMessage(queuedId, true, deadline);
        return { success: true, status: "interrupted", taskId: targetId };
      }

      // Waiting for manual tool approval: never auto-approve.
      // `interrupt: false` keeps the message queued for the user;
      // `interrupt: true` cancels pending unapproved tool calls and flushes immediately.
      const hasManualToolApproval =
        state.pendingApproval !== undefined &&
        state.pendingApproval.name !== "retry";
      if (hasManualToolApproval) {
        if (!interrupt) {
          return { success: true, status: "queued", taskId: targetId };
        }
        const outcome = await flushQueuedMessage(queuedId, true, deadline);
        return {
          success: true,
          status: outcome === "flushed" ? "interrupted" : "queued",
          taskId: targetId,
        };
      }

      // Freshly spawned task whose initial prompt is about to be started by
      // `usePendingModelAutoStart`: let `attachPendingInput` carry the message
      // into that initial request instead of racing a second turn.
      if (
        state.taskStatus === "pending-model" &&
        state.messages.length === 1 &&
        state.messages[0]?.role === "user"
      ) {
        return { success: true, status: "queued", taskId: targetId };
      }

      // Idle / completed / failed / pending-input / awaiting follow-up answer / retry countdown.
      const outcome = await flushQueuedMessage(queuedId, false, deadline);
      return {
        success: true,
        status: outcome === "flushed" ? "resumed" : "queued",
        taskId: targetId,
      };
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

    setDeliverExternalMessage(enqueueDelivery);

    return () => {
      unmountedRef.current = true;
      generationRef.current += 1;
      setDeliverExternalMessage(null);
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
