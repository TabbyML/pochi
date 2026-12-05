import * as path from "node:path";
import { PochiFileSystemProvider } from "@/integrations/editor/pochi-file-system-provider";
import { AuthEvents } from "@/lib/auth-events";
import { WorkspaceScope, workspaceScoped } from "@/lib/workspace-scoped";
import { getLogger, toErrorMessage } from "@getpochi/common";
import { BrowserSessionStore } from "@getpochi/common/browser";
import { decodeStoreId } from "@getpochi/common/store-id-utils";
import {
  type DeliverExternalMessageParams,
  type PochiTaskInfo,
  type PochiTaskParams,
  type ResourceURI,
  type SendMessageToTaskResult,
  type TerminalTextSelection,
  type VSCodeHostApi,
  getTaskDisplayTitle,
} from "@getpochi/common/vscode-webui-bridge";
import { container } from "tsyringe";
import * as vscode from "vscode";
import { z } from "zod";
import { PochiConfiguration } from "../configuration";
import { WorktreeManager } from "../git/worktree";
import { getViewColumnForPochiPanel } from "../layout";
import { WebviewBase } from "./base";
import { VSCodeHostImpl } from "./vscode-host-impl";

const logger = getLogger("PochiWebviewPanel");

/**
 * EDITOR TAB WEBVIEW PANEL
 *
 * This class manages Pochi webviews that open as editor tabs/panels.
 * It uses vscode.window.createWebviewPanel to create independent tabs
 * that can be opened, closed, and moved by users.
 *
 * Key characteristics:
 * - Opens as editor tabs (like file editors)
 * - Uses session ID: "editor-{timestamp}-{counter}"
 * - Managed by VS Code's WebviewPanel system
 * - Multiple instances allowed per VS Code window
 * - Can be opened via "Open in Editor" command from sidebar
 * - Each panel has independent state and lifecycle
 */
export class PochiWebviewPanel
  extends WebviewBase
  implements vscode.Disposable
{
  // Map of active panels, key is the task UID
  private static panels = new Map<string, PochiWebviewPanel>();
  private static panelWaiters = new Map<
    string,
    Set<(panel: PochiWebviewPanel) => void>
  >();
  private readonly panel: vscode.WebviewPanel;

  constructor(
    panel: vscode.WebviewPanel,
    sessionId: string,
    context: vscode.ExtensionContext,
    events: AuthEvents,
    pochiConfiguration: PochiConfiguration,
    vscodeHost: VSCodeHostImpl,
    info: PochiTaskInfo,
    readonly browserSessionStore: BrowserSessionStore,
  ) {
    super(sessionId, context, events, pochiConfiguration, vscodeHost);
    this.panel = panel;

    // Push to static map and wake any waiters awaiting this panel
    PochiWebviewPanel.panels.set(info.uid, this);
    const waiters = PochiWebviewPanel.panelWaiters.get(info.uid);
    if (waiters) {
      PochiWebviewPanel.panelWaiters.delete(info.uid);
      for (const resolve of waiters) {
        resolve(this);
      }
    }

    // Set webview options
    this.panel.webview.options = {
      enableScripts: true,
      enableCommandUris: true,
      localResourceRoots: [this.context.extensionUri],
    };

    // Use base class methods
    this.panel.webview.html = this.getHtmlForWebview(
      this.panel.webview,
      "pane",
      {
        type: "task",
        payload: { task: info },
      },
    );
    this.setupAuthEventListeners();

    // Listen to panel events
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    // Create webview thread
    this.createWebviewThread(this.panel.webview);
  }

  protected getReadResourceURI(): VSCodeHostApi["readResourceURI"] {
    return async (): Promise<ResourceURI> => {
      return this.buildResourceURI(this.panel.webview);
    };
  }

  static readStoreFile(storeId: string, filePath: string) {
    const { taskId } = decodeStoreId(storeId);
    if (!taskId) {
      throw new Error("Invalid storeId");
    }

    return PochiWebviewPanel.panels
      .get(taskId)
      ?.webviewHost?.readStoreFile(filePath);
  }

  static writeStoreFile(storeId: string, filePath: string, content: string) {
    const { taskId } = decodeStoreId(storeId);
    if (!taskId) {
      throw new Error("Invalid storeId");
    }

    return PochiWebviewPanel.panels
      .get(taskId)
      ?.webviewHost?.writeStoreFile(filePath, content);
  }

  static readTaskOutput(taskId: string) {
    return PochiWebviewPanel.panels
      .get(taskId)
      ?.webviewHost?.readTaskOutput(taskId);
  }

  static hasPanel(uid: string): boolean {
    return PochiWebviewPanel.panels.has(uid);
  }

  static waitForPanel(
    uid: string,
    timeoutMs = 15_000,
  ): Promise<PochiWebviewPanel> {
    const existing = PochiWebviewPanel.panels.get(uid);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise<PochiWebviewPanel>((resolve, reject) => {
      let waiters = PochiWebviewPanel.panelWaiters.get(uid);
      if (!waiters) {
        waiters = new Set();
        PochiWebviewPanel.panelWaiters.set(uid, waiters);
      }
      const onReady = (panel: PochiWebviewPanel) => {
        clearTimeout(timer);
        resolve(panel);
      };
      const timer = setTimeout(() => {
        const current = PochiWebviewPanel.panelWaiters.get(uid);
        current?.delete(onReady);
        if (current?.size === 0) {
          PochiWebviewPanel.panelWaiters.delete(uid);
        }
        reject(
          new Error(
            `Timed out waiting for target task panel "${uid}" to open (${timeoutMs}ms).`,
          ),
        );
      }, timeoutMs);
      waiters.add(onReady);
    });
  }

  static async deliverExternalMessage(
    uid: string,
    params: DeliverExternalMessageParams,
    timeoutMs = 15_000,
  ): Promise<SendMessageToTaskResult> {
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());

    const panel = await PochiWebviewPanel.waitForPanel(uid, remaining());
    const webviewHost = await panel.waitForWebviewHost(remaining());

    return new Promise<SendMessageToTaskResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        unsubscribeDispose();
      };
      const unsubscribeDispose = panel.onDisposed(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(
            `Target task panel "${uid}" was closed while delivering the message.`,
          ),
        );
      });
      const deliveryBudgetMs = remaining();
      const timer = setTimeout(() => {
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

  /**
   * Pushes a terminal text selection into the panel identified by `uid`'s
   * webview and brings the panel to the foreground. Returns `false` if no
   * panel is currently open for that task (in which case callers should
   * fall back to the sidebar).
   */
  static addTerminalContext(
    uid: string,
    selection: TerminalTextSelection,
  ): boolean {
    const panelInstance = PochiWebviewPanel.panels.get(uid);
    if (!panelInstance) return false;

    panelInstance.webviewHost?.addTerminalContext(selection);
    panelInstance.reveal();
    return true;
  }

  reveal(): void {
    this.panel.reveal();
  }

  dispose(): void {
    super.dispose();
    this.panel.dispose();
    // Remove from static map when disposed
    for (const [uid, panel] of PochiWebviewPanel.panels) {
      if (panel === this) {
        PochiWebviewPanel.panels.delete(uid);
        this.vscodeHost.deleteFileStateCache(uid);
        // When the webview panel is disposed (e.g. task is closed),
        // we must also close any open editor tabs (pochi:// scheme) associated with this task.
        PochiFileSystemProvider.closePochiTabs(uid);
        this.browserSessionStore.unregisterSubtaskBrowserSessions(uid);
        break;
      }
    }
  }
}

export class PochiTaskDocument implements vscode.CustomDocument {
  constructor(
    public uri: vscode.Uri,
    public params?: PochiTaskInfo,
  ) {}

  dispose(): void {
    // No cleanup needed for the document itself.
  }
}

export class PochiTaskEditorProvider
  implements vscode.CustomReadonlyEditorProvider<PochiTaskDocument>
{
  static readonly viewType = "pochi.taskEditor";
  static readonly scheme = "pochi-task";

  // only use for task params caching during opening
  private static readonly taskInfo = new Map<string, PochiTaskInfo>();

  public static register(context: vscode.ExtensionContext): vscode.Disposable {
    const provider = new PochiTaskEditorProvider(context);
    const disposables: vscode.Disposable[] = [];

    disposables.push(
      vscode.window.registerCustomEditorProvider(
        PochiTaskEditorProvider.viewType,
        provider,
        {
          webviewOptions: {
            retainContextWhenHidden: true,
          },
          supportsMultipleEditorsPerDocument: false,
        },
      ),
    );

    return vscode.Disposable.from(...disposables);
  }

  public static createTaskUri(params: TaskUri): vscode.Uri {
    const worktreeName = container
      .resolve(WorktreeManager)
      .getWorktreeDisplayName(params.cwd);
    const displayName = getTaskDisplayTitle({
      worktreeName: worktreeName ?? path.basename(params.cwd),
      uid: params.uid,
    });
    return vscode.Uri.from({
      scheme: PochiTaskEditorProvider.scheme,
      path: `/pochi/task/${displayName}`,
      query: JSON.stringify({
        uid: params.uid,
        cwd: params.cwd,
      } satisfies TaskUri), // keep query string stable for identification
    });
  }

  public static parseTaskUri(uri: vscode.Uri): TaskUri | null {
    try {
      const query = JSON.parse(decodeURIComponent(uri.query));
      return TaskUri.parse(query);
    } catch {
      return null;
    }
  }

  public static async openTaskEditor(
    params: PochiTaskParams,
    options?: {
      keepEditor?: boolean;
      viewColumn?: vscode.ViewColumn;
      preserveFocus?: boolean;
      preview?: boolean;
      background?: boolean;
    },
  ) {
    try {
      const uid =
        ((params.type === "new-task" ||
          params.type === "open-task" ||
          params.type === "fork-task") &&
          params.uid) ||
        crypto.randomUUID();
      const taskInfo: PochiTaskInfo = {
        ...params,
        uid,
      };
      const uri = PochiTaskEditorProvider.createTaskUri(taskInfo);
      PochiTaskEditorProvider.taskInfo.set(uri.toString(), taskInfo);
      await openTaskInColumn(uri, options);
    } catch (error) {
      const errorMessage = toErrorMessage(error);
      if (options?.background) {
        // Background opens are started by an agent, which reports the
        // failure itself instead of the user seeing a popup.
        logger.error(`Failed to open Pochi task: ${errorMessage}`, error);
        throw error;
      }
      vscode.window.showErrorMessage(
        `Failed to open Pochi task: ${errorMessage}`,
      );
      logger.error(`Failed to open Pochi task: ${errorMessage}`, error);
    }
  }

  public static async closeTaskEditor(uri: vscode.Uri) {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (
          tab.input instanceof vscode.TabInputCustom &&
          tab.input.viewType === PochiTaskEditorProvider.viewType &&
          tab.input.uri.toString() === uri.toString()
        ) {
          await vscode.window.tabGroups.close(tab);
          logger.debug(`Closed Pochi task editor: ${uri.toString()}`);
          return;
        }
      }
    }
  }

  public static async createNewTask(uri: vscode.Uri) {
    try {
      const query = PochiTaskEditorProvider.parseTaskUri(uri);

      if (!query) {
        vscode.window.showErrorMessage(
          "Failed to create new Pochi task: missing parameters",
        );
        return;
      }

      // open a new panel
      await PochiTaskEditorProvider.openTaskEditor({
        type: "new-task",
        cwd: query.cwd,
      });
    } catch (error) {
      const errorMessage = toErrorMessage(error);
      vscode.window.showErrorMessage(
        `Failed to create new Pochi task: ${errorMessage}`,
      );
      logger.error(`Failed to create new Pochi task: ${errorMessage}`, error);
    }
  }

  constructor(private readonly context: vscode.ExtensionContext) {}

  openCustomDocument(
    uri: vscode.Uri,
    _openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken,
  ): PochiTaskDocument | Thenable<PochiTaskDocument> {
    const params = PochiTaskEditorProvider.taskInfo.get(uri.toString());
    return new PochiTaskDocument(uri, params);
  }

  async resolveCustomEditor(
    document: PochiTaskDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    try {
      const uri = PochiTaskEditorProvider.parseTaskUri(document.uri);
      if (!uri) {
        throw new Error(
          `Failed to open Pochi task: invalid parameters for ${document.uri.toString()}`,
        );
      }

      const params = document.params;
      if (params) {
        await this.setupWebview(webviewPanel, params);
      } else {
        await this.setupWebview(webviewPanel, {
          type: "open-task",
          ...uri,
        });
      }
    } catch (error) {
      const errorMessage = toErrorMessage(error);
      vscode.window.showErrorMessage(
        `Failed to open Pochi task: ${errorMessage}`,
      );
      logger.error(`Failed to open Pochi task: ${errorMessage}`, error);
    }
  }

  private async setupWebview(
    webviewPanel: vscode.WebviewPanel,
    info: PochiTaskInfo,
  ): Promise<PochiWebviewPanel> {
    const { cwd, uid } = info;
    const mainWorkspaceScope = container.resolve(WorkspaceScope);
    const isMainWorkspace = cwd === mainWorkspaceScope.cwd;
    // reuse container for workspace root as siderbar has create VSCodeHostImpl for workspace root
    const workspaceContainer = isMainWorkspace
      ? container
      : workspaceScoped(cwd);

    const events = workspaceContainer.resolve(AuthEvents);
    const pochiConfiguration = workspaceContainer.resolve(PochiConfiguration);
    const vscodeHost = workspaceContainer.resolve(VSCodeHostImpl);
    const browserSessionStore = container.resolve(BrowserSessionStore);

    webviewPanel.webview.options = {
      enableScripts: true,
      enableCommandUris: true,
      localResourceRoots: [this.context.extensionUri],
    };

    webviewPanel.iconPath = WebviewBase.getLogoIconPath(
      this.context.extensionUri,
    );

    const sessionId = `editor-${cwd}-${uid}`;

    const pochiPanel = new PochiWebviewPanel(
      webviewPanel,
      sessionId,
      this.context,
      events,
      pochiConfiguration,
      vscodeHost,
      info,
      browserSessionStore,
    );

    logger.debug(`Opened Pochi task editor: cwd=${cwd}, uid=${uid}`);
    return pochiPanel;
  }
}

async function openTaskInColumn(
  uri: vscode.Uri,
  options?: {
    keepEditor?: boolean;
    viewColumn?: vscode.ViewColumn;
    preserveFocus?: boolean;
    preview?: boolean;
    background?: boolean;
  },
) {
  const params = PochiTaskEditorProvider.parseTaskUri(uri);
  if (!params) {
    throw new Error(`Failed to parse task URI: ${uri.toString()}`);
  }

  if (options?.keepEditor === true) {
    vscode.commands.executeCommand("workbench.action.keepEditor", uri, {
      preserveFocus: true,
    });
    return;
  }

  const viewColumn = options?.viewColumn ?? getViewColumnForPochiPanel();
  const open = () =>
    vscode.commands.executeCommand(
      "vscode.openWith",
      uri,
      PochiTaskEditorProvider.viewType,
      {
        viewColumn,
        preserveFocus: options?.background ? true : options?.preserveFocus,
        preview: options?.preview ?? true,
      },
    );

  if (options?.background) {
    await openTaskInBackground(uri, open);
    return;
  }
  await open();
}

// Background opens run one at a time: each restores the tab that was active
// before it, which must not be a task tab that another open just showed.
let backgroundOpenQueue: Promise<void> = Promise.resolve();

/**
 * Opens a task tab without leaving it in front. VS Code only resolves a custom
 * editor once it is shown, so the tab is shown first and then the previously
 * active tab of its group is restored; the task keeps running while hidden
 * because the webview retains its context.
 */
function openTaskInBackground(uri: vscode.Uri, open: () => Thenable<unknown>) {
  const run = async () => {
    const previousTabs = new Map<vscode.ViewColumn, vscode.Tab | undefined>(
      vscode.window.tabGroups.all.map((group) => [
        group.viewColumn,
        group.activeTab,
      ]),
    );
    const activeColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;

    await open();

    const group = vscode.window.tabGroups.all.find((group) =>
      group.tabs.some((tab) => isTaskTab(tab, uri)),
    );
    if (!group?.activeTab || !isTaskTab(group.activeTab, uri)) return;
    const previous = previousTabs.get(group.viewColumn);
    if (!previous || isTaskTab(previous, uri)) return;
    // Hand the focus back only if it was in this group before.
    const preserveFocus = group.viewColumn !== activeColumn;
    await reopenTab(previous, group.viewColumn, preserveFocus).catch(
      (error) => {
        logger.warn(
          `Failed to restore the previous tab: ${toErrorMessage(error)}`,
        );
      },
    );
  };
  const result = backgroundOpenQueue.then(run, run);
  backgroundOpenQueue = result.catch(() => undefined);
  return result;
}

function isTaskTab(tab: vscode.Tab, uri: vscode.Uri) {
  return (
    tab.input instanceof vscode.TabInputCustom &&
    tab.input.viewType === PochiTaskEditorProvider.viewType &&
    tab.input.uri.toString() === uri.toString()
  );
}

/** Shows an existing tab again. Tabs that cannot be reopened are left as is. */
async function reopenTab(
  tab: vscode.Tab,
  viewColumn: vscode.ViewColumn,
  preserveFocus: boolean,
) {
  const options = { viewColumn, preserveFocus, preview: tab.isPreview };
  const input = tab.input;
  if (input instanceof vscode.TabInputCustom) {
    await vscode.commands.executeCommand(
      "vscode.openWith",
      input.uri,
      input.viewType,
      options,
    );
  } else if (input instanceof vscode.TabInputNotebook) {
    await vscode.commands.executeCommand(
      "vscode.openWith",
      input.uri,
      input.notebookType,
      options,
    );
  } else if (input instanceof vscode.TabInputText) {
    await vscode.commands.executeCommand("vscode.open", input.uri, options);
  } else if (
    input instanceof vscode.TabInputTextDiff ||
    input instanceof vscode.TabInputNotebookDiff
  ) {
    await vscode.commands.executeCommand(
      "vscode.diff",
      input.original,
      input.modified,
      tab.label,
      options,
    );
  }
}

const TaskUri = z.object({
  cwd: z.string(),
  uid: z.string(),
});

type TaskUri = z.infer<typeof TaskUri>;
