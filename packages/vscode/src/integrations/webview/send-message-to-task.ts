import { toErrorMessage } from "@getpochi/common";
import type {
  DeliverExternalMessageParams,
  PochiTaskParams,
  SendMessageToTaskParams,
  SendMessageToTaskResult,
  SpawnedTaskMetadata,
  VSCodeHostApi,
  WebviewHostApi,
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
  if (timeoutMs <= 0) {
    throw new Error(
      `Timed out delivering message to target task "${targetTaskId}" (${timeoutMs}ms).`,
    );
  }
  const deadline = Date.now() + timeoutMs;

  if (!deps.hasPanel(targetTaskId)) {
    const reopening = deps.reopeningPanels;
    let openPromise = reopening?.get(targetTaskId);
    let clearOwnedEntry: (() => void) | undefined;
    if (!openPromise) {
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      const clearEntry = () => {
        if (expiryTimer !== undefined) {
          clearTimeout(expiryTimer);
          expiryTimer = undefined;
        }
        if (reopening && reopening.get(targetTaskId) === openPromise) {
          reopening.delete(targetTaskId);
        }
      };
      clearOwnedEntry = clearEntry;
      let rawOpen: Promise<void>;
      try {
        rawOpen = deps.reopenPanel(targetTaskId, spawnedBy.cwd);
      } catch (error) {
        rawOpen = Promise.reject(error);
      }
      openPromise = rawOpen.finally(clearEntry);
      // Avoid unhandled rejection if a caller times out before rawOpen fails.
      openPromise.catch(() => undefined);
      if (reopening) {
        reopening.set(targetTaskId, openPromise);
        expiryTimer = setTimeout(clearEntry, timeoutMs);
      }
    }
    const openBudgetMs = deadline - Date.now();
    if (openBudgetMs <= 0) {
      clearOwnedEntry?.();
      throw new Error(
        `Timed out reopening target task "${targetTaskId}" (${timeoutMs}ms).`,
      );
    }
    try {
      await raceWithTimeout(
        openPromise,
        openBudgetMs,
        `Timed out reopening target task "${targetTaskId}" (${timeoutMs}ms).`,
      );
    } catch (error) {
      clearOwnedEntry?.();
      throw new Error(
        `Failed to reopen target task "${targetTaskId}": ${toErrorMessage(error)}`,
      );
    }
  }

  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new Error(
      `Timed out delivering message to target task "${targetTaskId}" (${timeoutMs}ms).`,
    );
  }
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

/**
 * Binds `openTaskInPanel` (`spawnedByTaskId`) and `sendMessageToTask`
 * (`senderTaskId`) to the host-authoritative task UID of the calling panel,
 * rejecting spoofed IDs and calls from non-task webviews (e.g. sidebar).
 */
export function bindPanelOwnershipHostApi(
  getPanelTaskId: () => string | undefined,
  host: Pick<VSCodeHostApi, "openTaskInPanel" | "sendMessageToTask">,
): Pick<VSCodeHostApi, "openTaskInPanel" | "sendMessageToTask"> {
  return {
    openTaskInPanel: async (params, options) => {
      if (params.type === "new-task" && params.spawnedByTaskId !== undefined) {
        const panelTaskId = getPanelTaskId();
        if (!panelTaskId) {
          throw new Error(
            "Only a task panel can spawn a task with parent ownership.",
          );
        }
        if (params.spawnedByTaskId !== panelTaskId) {
          throw new Error(
            `spawnedByTaskId "${params.spawnedByTaskId}" does not match the calling task panel.`,
          );
        }
        return host.openTaskInPanel(
          { ...params, spawnedByTaskId: panelTaskId },
          options,
        );
      }
      return host.openTaskInPanel(params, options);
    },
    sendMessageToTask: async (params) => {
      const panelTaskId = getPanelTaskId();
      if (!panelTaskId) {
        return {
          error: "Only a task panel can send messages to a spawned task.",
        };
      }
      if (params.senderTaskId && params.senderTaskId !== panelTaskId) {
        return {
          error: `Sender taskId "${params.senderTaskId}" does not match the calling task panel.`,
        };
      }
      return host.sendMessageToTask({
        ...params,
        senderTaskId: panelTaskId,
      });
    },
  };
}

/**
 * Persists `spawnedBy` ownership before opening the child editor so a storage
 * failure aborts before the child starts (making caller worktree cleanup safe),
 * and rolls back the recorded owner only if opening the editor fails.
 */
export async function openTaskWithOwnership(
  params: PochiTaskParams,
  deps: {
    /** Returns `true` when ownership was newly created by this call. */
    setSpawnedBy(
      taskId: string,
      metadata: SpawnedTaskMetadata,
    ): Promise<boolean>;
    clearSpawnedBy(
      taskId: string,
      expected: SpawnedTaskMetadata,
    ): Promise<void>;
    openEditor(): Promise<void>;
    onRollbackError?(taskId: string, error: unknown): void;
  },
): Promise<void> {
  const spawnedBy =
    params.type === "new-task" && params.uid && params.spawnedByTaskId
      ? {
          taskId: params.uid,
          metadata: {
            parentTaskId: params.spawnedByTaskId,
            cwd: params.cwd,
          },
        }
      : undefined;
  let createdOwnership = false;
  if (spawnedBy) {
    createdOwnership = await deps.setSpawnedBy(
      spawnedBy.taskId,
      spawnedBy.metadata,
    );
  }
  try {
    await deps.openEditor();
  } catch (error) {
    if (spawnedBy && createdOwnership) {
      await deps
        .clearSpawnedBy(spawnedBy.taskId, spawnedBy.metadata)
        .catch((rollbackError) => {
          deps.onRollbackError?.(spawnedBy.taskId, rollbackError);
        });
    }
    throw error;
  }
}

/**
 * Waits for a panel's webview host and forwards `deliverExternalMessage`,
 * enforcing the total deadline budget and safely handling synchronous
 * `onDisposed` notifications without touching uninitialized cleanup handles.
 */
export async function deliverExternalMessageToPanel(
  uid: string,
  params: DeliverExternalMessageParams,
  timeoutMs: number,
  waitForPanel: (
    uid: string,
    ms: number,
  ) => Promise<{
    waitForWebviewHost(
      ms: number,
    ): Promise<Pick<WebviewHostApi, "deliverExternalMessage">>;
    onDisposed(callback: () => void): () => void;
  }>,
): Promise<SendMessageToTaskResult> {
  const deadline = Date.now() + timeoutMs;
  const requireRemaining = (phase: string): number => {
    const ms = deadline - Date.now();
    if (ms <= 0) {
      throw new Error(
        `Timed out ${phase} for target task "${uid}" (${timeoutMs}ms).`,
      );
    }
    return ms;
  };

  const panel = await waitForPanel(uid, requireRemaining("waiting for panel"));
  const webviewHost = await panel.waitForWebviewHost(
    requireRemaining("waiting for webview host"),
  );
  const deliveryBudgetMs = requireRemaining("delivering message");

  return new Promise<SendMessageToTaskResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribeDispose: (() => void) | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      unsubscribeDispose?.();
      unsubscribeDispose = undefined;
    };
    unsubscribeDispose = panel.onDisposed(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `Target task panel "${uid}" was closed while delivering the message.`,
        ),
      );
    });
    if (settled) {
      unsubscribeDispose?.();
      unsubscribeDispose = undefined;
      return;
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `Timed out delivering message to target task "${uid}" (${timeoutMs}ms).`,
        ),
      );
    }, deliveryBudgetMs);

    webviewHost
      .deliverExternalMessage({
        ...params,
        timeoutMs: deliveryBudgetMs,
      })
      .then(
        (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
  });
}

export function createPanelWaiterRegistry<T>() {
  const waiters = new Map<
    string,
    Set<{
      resolve: (panel: T) => void;
      reject: (error: Error) => void;
    }>
  >();
  const recentOpenErrors = new Map<string, Error>();

  return {
    clearError(uid: string): void {
      recentOpenErrors.delete(uid);
    },
    resolve(uid: string, panel: T): void {
      recentOpenErrors.delete(uid);
      const pending = waiters.get(uid);
      if (!pending) return;
      waiters.delete(uid);
      for (const waiter of pending) {
        waiter.resolve(panel);
      }
    },
    reject(uid: string, error: Error): void {
      recentOpenErrors.set(uid, error);
      const cleanupTimer = setTimeout(() => {
        if (recentOpenErrors.get(uid) === error) {
          recentOpenErrors.delete(uid);
        }
      }, 30_000);
      cleanupTimer.unref?.();

      const pending = waiters.get(uid);
      if (!pending) return;
      waiters.delete(uid);
      for (const waiter of pending) {
        waiter.reject(error);
      }
    },
    waitFor(
      uid: string,
      getExisting: () => T | undefined,
      timeoutMs = DefaultExternalMessageTimeoutMs,
    ): Promise<T> {
      const existing = getExisting();
      if (existing) {
        return Promise.resolve(existing);
      }
      const recentError = recentOpenErrors.get(uid);
      if (recentError) {
        return Promise.reject(recentError);
      }
      if (timeoutMs <= 0) {
        return Promise.reject(
          new Error(
            `Timed out waiting for target task panel "${uid}" to open (${timeoutMs}ms).`,
          ),
        );
      }
      return new Promise<T>((resolve, reject) => {
        let pending = waiters.get(uid);
        if (!pending) {
          pending = new Set();
          waiters.set(uid, pending);
        }
        const waiter = {
          resolve: (panel: T) => {
            clearTimeout(timer);
            resolve(panel);
          },
          reject: (error: Error) => {
            clearTimeout(timer);
            reject(error);
          },
        };
        const timer = setTimeout(() => {
          const current = waiters.get(uid);
          current?.delete(waiter);
          if (current?.size === 0) {
            waiters.delete(uid);
          }
          reject(
            new Error(
              `Timed out waiting for target task panel "${uid}" to open (${timeoutMs}ms).`,
            ),
          );
        }, timeoutMs);
        pending.add(waiter);
      });
    },
  };
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
