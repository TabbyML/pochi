import { toErrorMessage } from "@getpochi/common";
import type {
  DeliverExternalMessageParams,
  SendMessageToTaskParams,
  SendMessageToTaskResult,
  SpawnedTaskMetadata,
} from "@getpochi/common/vscode-webui-bridge";

export const DefaultExternalMessageTimeoutMs = 15_000;

export interface SendMessageToTaskDeps {
  getSpawnedBy(taskId: string): SpawnedTaskMetadata | undefined;
  hasPanel(taskId: string): boolean;
  reopenPanel(taskId: string, cwd: string): Promise<void>;
  deliverToPanel(
    taskId: string,
    params: DeliverExternalMessageParams,
    timeoutMs: number,
  ): Promise<SendMessageToTaskResult>;
  /** Shared across container-scoped hosts to dedupe concurrent reopens of the same closed task. */
  reopeningPanels?: Map<string, Promise<void>>;
  timeoutMs?: number;
}

/**
 * Validates ownership, reopens closed spawned task tabs in the background when
 * needed, and forwards a follow-up/steering message to the target webview.
 */
export async function routeSendMessageToTask(
  params: SendMessageToTaskParams,
  deps: SendMessageToTaskDeps,
): Promise<SendMessageToTaskResult> {
  const { targetTaskId, senderTaskId, message, interrupt = false } = params;
  if (!message.trim()) {
    throw new Error("The message is empty.");
  }
  if (!targetTaskId) {
    throw new Error("Target taskId is required.");
  }
  if (!senderTaskId) {
    throw new Error("Sender taskId is required.");
  }
  if (targetTaskId === senderTaskId) {
    throw new Error("A task cannot send a message to itself.");
  }

  const spawnedBy = deps.getSpawnedBy(targetTaskId);
  if (!spawnedBy || spawnedBy.parentTaskId !== senderTaskId) {
    throw new Error(
      `Task with taskId "${targetTaskId}" not found or was not spawned by this task.`,
    );
  }

  const timeoutMs = deps.timeoutMs ?? DefaultExternalMessageTimeoutMs;
  const deadline = Date.now() + timeoutMs;

  if (!deps.hasPanel(targetTaskId)) {
    const reopening = deps.reopeningPanels;
    let openPromise = reopening?.get(targetTaskId);
    if (!openPromise) {
      openPromise = deps
        .reopenPanel(targetTaskId, spawnedBy.cwd)
        .finally(() => {
          if (reopening && reopening.get(targetTaskId) === openPromise) {
            reopening.delete(targetTaskId);
          }
        });
      reopening?.set(targetTaskId, openPromise);
    }
    try {
      await openPromise;
    } catch (error) {
      throw new Error(
        `Failed to reopen target task "${targetTaskId}": ${toErrorMessage(error)}`,
      );
    }
  }

  const remainingMs = Math.max(1, deadline - Date.now());
  return deps.deliverToPanel(
    targetTaskId,
    {
      taskId: targetTaskId,
      message,
      interrupt,
    },
    remainingMs,
  );
}
