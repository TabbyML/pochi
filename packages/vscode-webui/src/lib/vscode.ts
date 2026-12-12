import {
  type AutoMemoryManager,
  getLogger,
  toErrorMessage,
} from "@getpochi/common";
import { validateTaskFilePath } from "@getpochi/common/pochi-file-system";
import type {
  DeliverExternalMessageParams,
  SendMessageToTaskResult,
  TerminalTextSelection,
} from "@getpochi/common/vscode-webui-bridge";
import {
  type ExecuteCommandResult,
  type VSCodeHostApi,
  type WebviewHostApi,
  resolvePochiUri,
  resolveToolCallArgs,
} from "@getpochi/common/vscode-webui-bridge";
import {
  catalog,
  extractTaskResult,
  getTaskErrorMessage,
  mapTaskStatusToBackgroundStatus,
} from "@getpochi/livekit";
import { ThreadNestedWindow } from "@quilted/threads";
import type { WebviewApi } from "vscode-webview";
import { queryClient } from "./query-client";
import type { useDefaultStore } from "./use-default-store";

const logger = getLogger("vscode");

let globalStore: ReturnType<typeof useDefaultStore> | null = null;
export function setGlobalStore(
  store: ReturnType<typeof useDefaultStore> | null,
) {
  globalStore = store;
}

// `useTerminalContextState` lives in "@/features/chat", which (transitively)
// imports this module. Importing it eagerly here at module scope would
// create an import cycle that can leave other modules partially
// initialized (e.g. the default selected model logic), so instead we keep a
// placeholder that gets resolved once the React tree mounts.
// See `TerminalContextStateInitializer`. Calls made before it's ready are
// queued (via `addTerminalContextReady`) rather than dropped.
type AddTerminalContextFn = (selection: TerminalTextSelection) => void;
let addTerminalContextImpl: AddTerminalContextFn | null = null;
let resolveAddTerminalContextReady:
  | ((impl: AddTerminalContextFn) => void)
  | null = null;
let addTerminalContextReady = new Promise<AddTerminalContextFn>((resolve) => {
  resolveAddTerminalContextReady = resolve;
});

export function setAddTerminalContext(impl: AddTerminalContextFn | null) {
  addTerminalContextImpl = impl;
  if (impl) {
    resolveAddTerminalContextReady?.(impl);
  } else {
    // Reset so future calls wait again until it's resolved.
    addTerminalContextReady = new Promise<AddTerminalContextFn>((resolve) => {
      resolveAddTerminalContextReady = resolve;
    });
  }
}

const DefaultDeliverExternalMessageTimeoutMs = 15_000;

type DeliverExternalMessageFn = (
  params: DeliverExternalMessageParams,
) => Promise<SendMessageToTaskResult>;
let deliverExternalMessageImpl: DeliverExternalMessageFn | null = null;
const deliverExternalMessageWaiters = new Set<
  (impl: DeliverExternalMessageFn) => void
>();

export function setDeliverExternalMessage(
  impl: DeliverExternalMessageFn | null,
): () => void {
  deliverExternalMessageImpl = impl;
  if (!impl) return () => {};
  for (const resolve of [...deliverExternalMessageWaiters]) {
    deliverExternalMessageWaiters.delete(resolve);
    resolve(impl);
  }
  return () => {
    if (deliverExternalMessageImpl === impl) {
      deliverExternalMessageImpl = null;
    }
  };
}

function waitForDeliverExternalMessage(
  timeoutMs: number,
): Promise<DeliverExternalMessageFn> {
  if (deliverExternalMessageImpl) {
    return Promise.resolve(deliverExternalMessageImpl);
  }
  return new Promise<DeliverExternalMessageFn>((resolve, reject) => {
    const onReady = (impl: DeliverExternalMessageFn) => {
      clearTimeout(timer);
      resolve(impl);
    };
    const timer = setTimeout(() => {
      deliverExternalMessageWaiters.delete(onReady);
      reject(
        new Error(
          `Timed out waiting for target task chat to become ready (${timeoutMs}ms).`,
        ),
      );
    }, timeoutMs);
    deliverExternalMessageWaiters.add(onReady);
  });
}

let vscodeApi: WebviewApi<unknown> | undefined | null = undefined;

export function getVSCodeApi() {
  if (vscodeApi) {
    return vscodeApi;
  }

  if (vscodeApi === null) {
    return null;
  }

  try {
    vscodeApi = acquireVsCodeApi();
  } catch (error) {
    logger.warn(
      "Failed to acquire VSCode API. This is likely due to running in a non-VSCode environment.",
      error,
    );
    vscodeApi = null;
  }
  return vscodeApi;
}

export function isVSCodeEnvironment() {
  const vscodeApi = getVSCodeApi();
  return !!vscodeApi?.getState;
}

function createVSCodeHost(): VSCodeHostApi {
  const vscode = getVSCodeApi();

  const thread = new ThreadNestedWindow<VSCodeHostApi, WebviewHostApi>(
    vscode as unknown as Window,
    {
      imports: [
        "readPochiCredentials",
        "getSessionState",
        "setSessionState",
        "getWorkspaceState",
        "setWorkspaceState",
        "getGlobalState",
        "setGlobalState",
        "readEnvironment",
        "readBackgroundJobNotifications",
        "readQueuedUserInputs",
        "saveQueuedUserInputs",
        "executeToolCall",
        "previewEdit",
        "executeBashCommand",
        "listFilesInWorkspace",
        "listAutoCompleteCandidates",
        "readActiveTabs",
        "readActiveSelection",
        "readCurrentWorkspace",
        "openFile",
        "readImagePreview",
        "saveWidget",
        "openWidgetInPanel",
        "readResourceURI",
        "listRuleFiles",
        "capture",
        "readMcpStatus",
        "fetchThirdPartyRules",
        "fetchAvailableThirdPartyMcpConfigs",
        "openExternal",
        "readMinionId",
        "readExtensionVersion",
        "readVSCodeSettings",
        "updateVSCodeSettings",
        "readBrowserAgentSettings",
        "showInformationMessage",
        "showWarningMessage",
        "readVisibleTerminals",
        "readBackgroundCommands",
        "persistPastedTextFiles",
        "readModelList",
        "readUserStorage",
        "readCustomAgents",
        "readSkills",
        "openTaskInPanel",
        "sendMessageToTask",
        "openBrowserAgentSettingsPanel",
        "sendTaskNotification",
        "onTaskUpdated",
        "onTaskRunning",
        "readWorktrees",
        "createWorktree",
        "deleteWorktree",
        "readPochiTabs",
        "closePochiTabs",
        "clearFileStateCache",
        "readSubagentWorktreePath",
        "createSubagentWorktree",
        "finalizeSubagentWorktree",
        "forkFileStateCache",
        "readRecentFilesForCompact",
        "queryGithubIssues",
        "readGitBranches",
        "readReviews",
        "deleteReviews",
        "openReview",
        "readTasks",
        "readBrowserSession",
        "registerBrowserSession",
        "unregisterBrowserSession",
        "readMcpConfigOverride",
        "readContextWindowUsage",
        "readTaskMemoryState",
        "readAutoMemory",
        "listReferenceableTasks",
        "readTaskHistoryContext",
        "writeSubagentTranscript",
        "readAutoMemoryEnabled",
        "readAutoMemoryState",
        "readEffectiveContextWindow",
        "readBackgroundTaskState",
        "readTaskArchived",
        "readTaskPinned",
        "readLang",
        "notifyFocusChanged",
      ],
      exports: {
        async addTerminalContext(selection) {
          const impl =
            addTerminalContextImpl ?? (await addTerminalContextReady);
          impl(selection);
        },

        async deliverExternalMessage(params) {
          try {
            const timeoutMs =
              params.timeoutMs ?? DefaultDeliverExternalMessageTimeoutMs;
            if (timeoutMs <= 0) {
              return {
                error: `Timed out waiting for target task chat to become ready (${timeoutMs}ms).`,
              };
            }
            const startedAt = Date.now();
            const impl = await waitForDeliverExternalMessage(timeoutMs);
            const remainingMs = timeoutMs - (Date.now() - startedAt);
            if (remainingMs <= 0) {
              return {
                error: `Timed out delivering message to target task "${params.taskId}" (${timeoutMs}ms).`,
              };
            }
            return await impl({ ...params, timeoutMs: remainingMs });
          } catch (error) {
            return { error: toErrorMessage(error) };
          }
        },

        openTaskList() {
          window.router.navigate({
            to: "/",
            replace: true,
          });
        },

        openSettings() {
          window.router.navigate({
            to: "/settings",
            replace: true,
          });
        },

        onAuthChanged() {
          queryClient.resetQueries();
        },

        async isFocused() {
          return window.document.hasFocus();
        },

        async writeStoreFile(filePath: string, content: string) {
          if (!globalStore) {
            logger.warn("Global store not set, cannot update file");
            return;
          }

          const validPath = validateTaskFilePath(filePath);
          globalStore.commit(
            catalog.events.writeStoreFile({
              filePath: validPath,
              content,
            }),
          );
        },

        async readTaskOutput(taskId: string): Promise<ExecuteCommandResult> {
          if (!globalStore) {
            logger.warn("Global store not set, cannot query task output");
            return {
              content: "",
              status: "idle",
              isTruncated: false,
              error: "Webview store not ready",
            };
          }

          const task = globalStore.query(catalog.queries.makeTaskQuery(taskId));
          if (!task) {
            return {
              content: "",
              status: "idle",
              isTruncated: false,
              error: `Task with ID "${taskId}" not found.`,
            };
          }

          const status = mapTaskStatusToBackgroundStatus(task.status);
          if (status !== "completed") {
            return {
              content:
                "The task is currently running. Do not wait for or poll it; continue with other work until its completion notification arrives.",
              status,
              isTruncated: false,
            };
          }

          let content: string | undefined;
          let outputError: string | undefined;
          try {
            const taskResult = extractTaskResult(globalStore, taskId);
            content =
              typeof taskResult === "string"
                ? taskResult
                : taskResult === undefined
                  ? undefined
                  : JSON.stringify(taskResult);
          } catch (error) {
            logger.warn("Failed to extract task result", error);
            outputError =
              "The task has completed, but the output is not yet available.";
          }
          const error =
            task.status === "failed"
              ? (getTaskErrorMessage(task.error) ?? "The task failed.")
              : content
                ? undefined
                : (outputError ??
                  "The task completed successfully, but no result was returned via the attemptCompletion tool.");

          return {
            content: content ?? "",
            status,
            isTruncated: false,
            error,
          };
        },

        async readStoreFile(filePath: string) {
          if (!globalStore) {
            logger.warn("Global store not set, cannot read file");
            return null;
          }

          const file = globalStore.query(
            catalog.queries.makeStoreFileQuery(filePath),
          );
          return file?.content ?? null;
        },
      },
    },
  );

  const vscodeHostApi: VSCodeHostApi = thread.imports;

  // Report focus changes so the extension host can tell, in retrospect,
  // which Pochi surface (this webview vs. e.g. a different task tab) the
  // user last focused. Seed the initial state in case this webview is
  // already focused when it finishes loading (window "focus"/"blur" only
  // fire on subsequent transitions).
  void vscodeHostApi.notifyFocusChanged(window.document.hasFocus());
  window.addEventListener("focus", () => {
    void vscodeHostApi.notifyFocusChanged(true);
    void queryClient.refetchQueries({
      queryKey: ["modelAccess"],
      type: "active",
      stale: true,
    });
  });
  window.addEventListener("blur", () => {
    void vscodeHostApi.notifyFocusChanged(false);
  });

  const openFile: VSCodeHostApi["openFile"] = async (filePath, options) => {
    return vscodeHostApi.openFile(
      resolvePochiUri(filePath, globalStore?.storeId ?? ""),
      options,
    );
  };

  const readImagePreview: VSCodeHostApi["readImagePreview"] = async (
    filePath,
    options,
  ) => {
    return vscodeHostApi.readImagePreview(
      resolvePochiUri(filePath, globalStore?.storeId ?? ""),
      options,
    );
  };

  const previewEdit: VSCodeHostApi["previewEdit"] = async (toolName, input) => {
    return vscodeHostApi.previewEdit(
      toolName,
      resolveToolCallArgs(input, globalStore?.storeId ?? ""),
    );
  };

  return {
    ...vscodeHostApi,
    openFile,
    readImagePreview,
    previewEdit,
  };
}

export const vscodeHost = createVSCodeHost();

let autoMemoryManagerPromise: Promise<AutoMemoryManager> | null = null;

function loadAutoMemoryManager() {
  if (!autoMemoryManagerPromise) {
    const pending = vscodeHost.readAutoMemory();
    const cached = pending.catch((error) => {
      if (autoMemoryManagerPromise === cached) {
        autoMemoryManagerPromise = null;
      }
      throw error;
    });
    autoMemoryManagerPromise = cached;
  }
  return autoMemoryManagerPromise;
}

export const vscodeAutoMemoryManager: AutoMemoryManager = {
  readContext: async (cwdOrOptions) =>
    (await loadAutoMemoryManager()).readContext(cwdOrOptions),
  writeTaskTranscript: async (options) =>
    (await loadAutoMemoryManager()).writeTaskTranscript(options),
  beginDreamRun: async (options) =>
    (await loadAutoMemoryManager()).beginDreamRun(options),
  finishDreamRun: async (options) =>
    (await loadAutoMemoryManager()).finishDreamRun(options),
  clearProjectMemory: async (options) =>
    (await loadAutoMemoryManager()).clearProjectMemory(options),
};
