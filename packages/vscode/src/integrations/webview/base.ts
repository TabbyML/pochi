import { readFileSync } from "node:fs";
import os from "node:os";
import type { AuthEvents } from "@/lib/auth-events";
import { getNonce } from "@/lib/get-nonce";
import { getUri } from "@/lib/get-uri";
import { getLogger } from "@getpochi/common";
import { getCorsProxyUrlPrefix } from "@getpochi/common/cors-proxy";
import type {
  ResourceURI,
  SessionState,
  VSCodeHostApi,
  WebviewHostApi,
  WebviewPanelInfo,
} from "@getpochi/common/vscode-webui-bridge";
import {
  getServerBaseUrl,
  getSyncBaseUrl,
  isProdDebug,
  isTest,
} from "@getpochi/common/vscode-webui-bridge";
import { Thread } from "@quilted/threads";
import * as vscode from "vscode";
import type { PochiConfiguration } from "../configuration";
import { bindPanelOwnershipHostApi } from "./send-message-to-task";
import type { VSCodeHostImpl } from "./vscode-host-impl";

const logger = getLogger("WebviewBase");
let liveStoreSharedWorkerDataUrl: string | undefined;
let sqliteWasmDataUrl: string | undefined;

function getLiveStoreSharedWorkerDataUrl(extensionUri: vscode.Uri): string {
  if (liveStoreSharedWorkerDataUrl) {
    return liveStoreSharedWorkerDataUrl;
  }

  const sharedWorkerScriptPath = vscode.Uri.joinPath(
    extensionUri,
    "assets",
    "webview-ui",
    "dist",
    "make-shared-worker.js",
  );

  // SharedWorkers are keyed by script URL, so this data URL must stay stable
  // across webviews to preserve reuse across tabs/panels.
  liveStoreSharedWorkerDataUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(
    readFileSync(sharedWorkerScriptPath.fsPath, "utf8"),
  )}`;

  return liveStoreSharedWorkerDataUrl;
}

function getSqliteWasmDataUrl(extensionUri: vscode.Uri): string {
  if (sqliteWasmDataUrl) {
    return sqliteWasmDataUrl;
  }

  const sqliteWasmPath = vscode.Uri.joinPath(
    extensionUri,
    "assets",
    "webview-ui",
    "dist",
    "wa-sqlite.wasm",
  );

  sqliteWasmDataUrl = `data:application/wasm;base64,${readFileSync(
    sqliteWasmPath.fsPath,
  ).toString("base64")}`;

  return sqliteWasmDataUrl;
}

/**
 * Path segments for the logo resource
 */
const LogoPathSegments = ["assets", "icons", "logo128.png"];

/**
 * BASE WEBVIEW CLASS
 *
 * Abstract base class that provides common functionality for both:
 * - Sidebar webviews (RagdollWebviewProvider)
 * - Editor tab webviews (PochiWebviewPanel)
 *
 * Handles:
 * - HTML content generation
 * - Webview thread creation and management
 * - Auth event handling
 * - Session management integration
 */
export abstract class WebviewBase implements vscode.Disposable {
  webviewHost?: WebviewHostApi;
  protected disposables: vscode.Disposable[] = [];
  protected webviewReadyCallbacks: (() => void)[] = [];
  private disposeCallbacks = new Set<() => void>();
  private isDisposed = false;
  protected sessionState: SessionState = {};

  constructor(
    protected readonly sessionId: string,
    protected readonly context: vscode.ExtensionContext,
    protected readonly events: AuthEvents,
    protected readonly pochiConfiguration: PochiConfiguration,
    protected readonly vscodeHost: VSCodeHostImpl,
  ) {}

  /**
   * Build resource URIs for the webview
   */
  protected buildResourceURI(webview: vscode.Webview): ResourceURI {
    return {
      logo128: getUri(
        webview,
        this.context.extensionUri,
        LogoPathSegments,
      ).toString(),
    };
  }

  /**
   * Get the logo icon path for VS Code UI
   */
  static getLogoIconPath(extensionUri: vscode.Uri): vscode.Uri {
    return vscode.Uri.joinPath(extensionUri, ...LogoPathSegments);
  }

  protected getHtmlForWebview(
    webview: vscode.Webview,
    kind: "sidebar" | "pane",
    panelInfo?: WebviewPanelInfo,
  ): string {
    const isProd =
      this.context.extensionMode === vscode.ExtensionMode.Production ||
      isTest ||
      isProdDebug;

    const setiFontUri = getUri(webview, this.context.extensionUri, [
      "assets",
      "fonts",
      "seti.woff",
    ]);
    const setiFontStyle = `<style type="text/css">
      @font-face {
        font-family: "seti";
        src: url("${setiFontUri}") format("woff");
      }
    </style>`;

    const nonce = getNonce();
    const panelInfoGlobal = panelInfo
      ? `window.POCHI_PANEL_INFO = ${JSON.stringify(panelInfo)};`
      : "";
    const injectGlobalVars = `<script type="module" nonce="${nonce}">
      window.POCHI_CLIENT = "Pochi/${this.context.extension.packageJSON.version}"
      window.POCHI_CORS_PROXY_URL_PREFIX = "${getCorsProxyUrlPrefix()}";
      window.POCHI_LOG = "${this.pochiConfiguration.advancedSettings.value.webviewLogLevel || ""}";
      window.POCHI_WEBVIEW_KIND = "${kind}";
      window.POCHI_HOME_DIR = ${JSON.stringify(os.homedir())};
      ${panelInfoGlobal}
    </script>`;

    if (isProd) {
      const sharedWorkerDataUrl = getLiveStoreSharedWorkerDataUrl(
        this.context.extensionUri,
      );
      const sqliteWasmUri = getUri(webview, this.context.extensionUri, [
        "assets",
        "webview-ui",
        "dist",
        "wa-sqlite.wasm",
      ]);
      const sqliteWasmWorkerDataUrl = getSqliteWasmDataUrl(
        this.context.extensionUri,
      );
      const webviewDistBaseUri = getUri(webview, this.context.extensionUri, [
        "assets",
        "webview-ui",
        "dist",
      ]).toString();
      const workerAssetsPathScript = `self.__assetsPath = (path) => {
        if (path === "wa-sqlite.wasm") {
          return ${JSON.stringify(sqliteWasmWorkerDataUrl)};
        }
        return path;
      };`;

      const assetLoaderScript = `<script nonce="${nonce}" type="module">
      window.__assetsPath = (path) => {
        if (path === "wa-sqlite.wasm") {
          return "${sqliteWasmUri}";
        }
        return "${webviewDistBaseUri}/" + path;
      }
      window.__liveStoreSharedWorkerUrl = ${JSON.stringify(sharedWorkerDataUrl)};
      window.__workerAssetsPathScript = ${JSON.stringify(workerAssetsPathScript)};
      </script>`;

      const scriptUri = getUri(webview, this.context.extensionUri, [
        "assets",
        "webview-ui",
        "dist",
        "index.js",
      ]);
      const script = `<script nonce="${nonce}" type="module" src="${scriptUri}"></script>`;

      const styleUri = getUri(webview, this.context.extensionUri, [
        "assets",
        "webview-ui",
        "dist",
        "index.css",
      ]);
      const style = `<link rel="stylesheet" href="${styleUri}">`;
      const chartJsCdnOrigin = "https://cdn.jsdelivr.net";

      const csp = [
        `default-src 'none';`,
        `img-src ${webview.cspSource} https://* blob: data:`,
        `media-src ${webview.cspSource} https://* blob: data:`,
        `script-src 'nonce-${nonce}' ${webview.cspSource} ${chartJsCdnOrigin} 'unsafe-eval'`,
        `style-src ${webview.cspSource} 'unsafe-inline'`,
        `font-src ${webview.cspSource} data:`,
        `connect-src ${getServerBaseUrl()} ${getSyncBaseUrl()} ${getSyncBaseUrl().replace("http", "ws")} https://*.vscode-cdn.net https://* http://*:* ws://localhost:* data: blob:`,
        `frame-src 'self' data: blob:`,
        `worker-src ${webview.cspSource} data: blob:`,
      ];
      const cspHeader = `<meta http-equiv="Content-Security-Policy" content="${csp.join("; ")}">`;

      const fixKatexFontsScript = `<script nonce="${nonce}" type="module">
        const katexBase = "${webviewDistBaseUri}";
        const rewriteFonts = () => {
          for (const sheet of Array.from(document.styleSheets)) {
            let rules;
            try {
              rules = sheet.cssRules;
            } catch {
              continue;
            }
            for (const rule of Array.from(rules)) {
              if (!(rule instanceof CSSFontFaceRule)) continue;
              if (!rule.style.fontFamily || !rule.style.fontFamily.includes("KaTeX")) continue;

              const match = rule.style.src && rule.style.src.match(/KaTeX_[^"')]+/);
              if (!match) continue;

              rule.style.src = 'url("' + katexBase + "/" + match[0] + '") format("woff2")';
            }
          }
        };

        if (document.readyState === "complete") {
          rewriteFonts();
        } else {
          window.addEventListener("load", rewriteFonts, { once: true });
        }
      </script>`;

      return this.buildHtml(
        [cspHeader, style, setiFontStyle],
        [assetLoaderScript, fixKatexFontsScript, injectGlobalVars, script],
      );
    }

    const devWebUIPort = "4112";
    const devWebUIHttpBaseUrl = `http://localhost:${devWebUIPort}`;
    // `localhost.` is the fully-qualified localhost name. We use it only for
    // blob-worker imports so VS Code's webview service worker does not trap
    // localhost requests that cannot be associated with a webview `id`.
    const devWebUIHttpBaseUrlLocalhostDot = `http://localhost.:${devWebUIPort}`;
    const devWebUIHttpBaseUrlIp = `http://0.0.0.0:${devWebUIPort}`;
    const devWebUIWsBaseUrl = `ws://localhost:${devWebUIPort}`;
    const devWebUIWsBaseUrlLocalhostDot = `ws://localhost.:${devWebUIPort}`;
    const devWebUIWsBaseUrlIp = `ws://0.0.0.0:${devWebUIPort}`;

    const scriptUri = vscode.Uri.parse(`${devWebUIHttpBaseUrl}/src/main.tsx`);
    const script = `<script type="module" src="${scriptUri}"></script>`;

    // inject a <base> tag pointing at the dev server so every /@fs/... (and other relative asset URL) resolves to http://localhost:4112/
    const devBaseTag = `<base href="${devWebUIHttpBaseUrl}/">`;

    const reactRefresh = /*html*/ `
      <script type="module">
        import RefreshRuntime from "${devWebUIHttpBaseUrl}/@react-refresh"
        RefreshRuntime.injectIntoGlobalHook(window)
        window.$RefreshReg$ = () => {}
        window.$RefreshSig$ = () => (type) => type
        window.__vite_plugin_react_preamble_installed__ = true
      </script>`;

    const reactRefreshHash =
      "sha256-yL+3q2cca0YKq6RvbZxpS67pnyG8uCKFMrhN3CvGX8A=";
    const chartJsCdnOrigin = "https://cdn.jsdelivr.net";

    const csp = [
      `default-src 'none';`,
      `img-src ${devWebUIHttpBaseUrl} ${devWebUIHttpBaseUrlIp} https://* blob: data:`,
      `media-src ${devWebUIHttpBaseUrl} ${devWebUIHttpBaseUrlIp} https://* blob: data:`,
      `script-src 'nonce-${nonce}' ${devWebUIHttpBaseUrl} ${devWebUIHttpBaseUrlLocalhostDot} ${devWebUIHttpBaseUrlIp} ${chartJsCdnOrigin} '${reactRefreshHash}' 'unsafe-eval'`,
      `style-src ${webview.cspSource} 'self' 'unsafe-inline'`,
      `font-src ${devWebUIHttpBaseUrl} ${devWebUIHttpBaseUrlIp} ${webview.cspSource} data:`,
      `connect-src ${devWebUIHttpBaseUrl} ${devWebUIHttpBaseUrlLocalhostDot} ${devWebUIHttpBaseUrlIp} ${devWebUIWsBaseUrl} ${devWebUIWsBaseUrlLocalhostDot} ${devWebUIWsBaseUrlIp} ${getServerBaseUrl()} ${getSyncBaseUrl()} ${getSyncBaseUrl().replace("http", "ws")} https://* http://*:* ws://localhost:* data: blob:`,
      `frame-src 'self' data: blob:`,
      `worker-src ${webview.cspSource} ${devWebUIHttpBaseUrl} ${devWebUIHttpBaseUrlLocalhostDot} ${devWebUIHttpBaseUrlIp} data: blob:`,
    ];
    const cspHeader = `<meta http-equiv="Content-Security-Policy" content="${csp.join("; ")}">`;

    return this.buildHtml(
      [cspHeader, devBaseTag, setiFontStyle],
      [injectGlobalVars, reactRefresh, script],
    );
  }

  private buildHtml(headElements: string[], bodyElements: string[]): string {
    return /*html*/ `<!DOCTYPE html>
    <html lang="en">
      <head>
        <!-- ${new Date()} -->
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>Pochi</title>
        <style>body { padding: 0; margin: 0; }</style>
        ${headElements.join("\n")}
      </head>
      <body>
        <div id="app"></div>
        ${bodyElements.join("\n")}
      </body>
    </html>`;
  }

  protected setupAuthEventListeners(): void {
    this.disposables.push(
      this.events.loginEvent.event(() => {
        this.webviewHost?.onAuthChanged();
      }),
      this.events.logoutEvent.event(() => {
        this.webviewHost?.onAuthChanged();
      }),
    );
  }

  protected async createWebviewThread(
    webview: vscode.Webview,
  ): Promise<Thread<WebviewHostApi, VSCodeHostApi>> {
    const vscodeHostApi = this.createVSCodeHostApi();

    // See "tabby-threads/source/targets/iframe/shared.ts"
    const checkMessage = "quilt.threads.ping";
    const responseMessage = "quilt.threads.pong";
    let connected = false;

    const connectedPromise = new Promise<void>((resolve) => {
      webview.onDidReceiveMessage((message) => {
        if (message === responseMessage) {
          logger.info(`Webview ${this.sessionId} ready`);
          connected = true;
          resolve();
        }
      }, this.disposables);

      // Send ping to check if webview is ready
      webview.postMessage(checkMessage);
    });

    const thread = new Thread<WebviewHostApi, VSCodeHostApi>(
      {
        async send(message) {
          if (!connected) {
            await connectedPromise;
          }
          return webview.postMessage(message);
        },
        listen(listen, { signal }) {
          const { dispose } = webview.onDidReceiveMessage((message) => {
            // Ignore connection check messages
            if (message === responseMessage) return;
            listen(message);
          });
          signal?.addEventListener(
            "abort",
            () => {
              dispose();
            },
            { once: true },
          );
        },
      },
      {
        exports: vscodeHostApi,
        imports: [
          "openTaskList",
          "openSettings",
          "onAuthChanged",
          "isFocused",
          "writeStoreFile",
          "readStoreFile",
          "readTaskOutput",
          "addTerminalContext",
          "deliverExternalMessage",
        ],
      },
    );

    // Wait for connection to be established before returning
    await connectedPromise;
    if (this.isDisposed) {
      return thread;
    }

    // Detach callbacks before invoking so listeners that remove themselves
    // cannot skip subsequent callbacks during iteration.
    this.webviewHost = thread.imports;
    const readyCallbacks = this.webviewReadyCallbacks;
    this.webviewReadyCallbacks = [];
    for (const callback of readyCallbacks) {
      callback();
    }

    return thread;
  }

  public onWebviewReady(callback: () => void): void {
    if (this.webviewHost) {
      // Already ready, execute immediately
      callback();
    } else {
      // Add to pending callbacks
      this.webviewReadyCallbacks.push(callback);
    }
  }

  public waitForWebviewHost(timeoutMs = 15_000): Promise<WebviewHostApi> {
    if (this.isDisposed) {
      return Promise.reject(
        new Error("Target task panel was closed before becoming ready."),
      );
    }
    if (this.webviewHost) {
      return Promise.resolve(this.webviewHost);
    }
    if (timeoutMs <= 0) {
      return Promise.reject(
        new Error(
          `Timed out waiting for target task panel to initialize (${timeoutMs}ms).`,
        ),
      );
    }
    return new Promise<WebviewHostApi>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.disposeCallbacks.delete(onDispose);
        const idx = this.webviewReadyCallbacks.indexOf(onReady);
        if (idx >= 0) this.webviewReadyCallbacks.splice(idx, 1);
      };
      const onReady = () => {
        if (settled || !this.webviewHost) return;
        settled = true;
        cleanup();
        resolve(this.webviewHost);
      };
      const onDispose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error("Target task panel was closed before becoming ready."),
        );
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(
            `Timed out waiting for target task panel to initialize (${timeoutMs}ms).`,
          ),
        );
      }, timeoutMs);
      this.disposeCallbacks.add(onDispose);
      this.webviewReadyCallbacks.push(onReady);
    });
  }

  public onDisposed(callback: () => void): () => void {
    if (this.isDisposed) {
      callback();
      return () => {};
    }
    this.disposeCallbacks.add(callback);
    return () => {
      this.disposeCallbacks.delete(callback);
    };
  }

  private createVSCodeHostApi(): VSCodeHostApi {
    const vscodeHost = this.vscodeHost;

    const wrapper: VSCodeHostApi = {
      ...vscodeHost,
      getSessionState: async (keys) => {
        const currentState = this.sessionState;
        if (!keys || keys.length === 0) {
          return { ...currentState };
        }
        return keys.reduce(
          (filtered, key) => {
            if (Object.prototype.hasOwnProperty.call(currentState, key)) {
              filtered[key] = currentState[key];
            }
            return filtered;
          },
          {} as Pick<SessionState, keyof SessionState>,
        );
      },
      setSessionState: async (state) => {
        this.sessionState = { ...this.sessionState, ...state };
      },
      readResourceURI: this.getReadResourceURI(),
      ...bindPanelOwnershipHostApi(() => this.getPanelTaskId(), vscodeHost),
      notifyFocusChanged: async (focused) => {
        this.onFocusChanged(focused);
      },
    };

    return wrapper;
  }

  /**
   * Host-authoritative root task UID for task editor panels; undefined for
   * sidebar and standalone webviews.
   */
  protected getPanelTaskId(): string | undefined {
    return undefined;
  }

  /**
   * Called whenever this webview's window focus state changes (see
   * `notifyFocusChanged` on `VSCodeHostApi`). No-op by default; subclasses
   * that need to react to focus changes (e.g. the sidebar, for
   * `PochiFocusTracker`) should override this.
   */
  protected onFocusChanged(_focused: boolean): void {}

  // Abstract methods to be implemented by subclasses
  protected abstract getReadResourceURI(): VSCodeHostApi["readResourceURI"];

  public dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    for (const callback of [...this.disposeCallbacks]) {
      callback();
    }
    this.disposeCallbacks.clear();
    this.webviewReadyCallbacks.length = 0;
    // Clean up disposables
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}
