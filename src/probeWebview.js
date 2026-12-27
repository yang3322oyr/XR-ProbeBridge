"use strict";

const crypto = require("node:crypto");
const vscode = require("vscode");
const { buildViewModel } = require("./core/viewModel");

const ALLOWED_COMMANDS = new Set([
  "xrProbeBridge.scanProbes",
  "xrProbeBridge.addProbe",
  "xrProbeBridge.selectProbe",
  "xrProbeBridge.prepareOfficial",
  "xrProbeBridge.restoreOfficial",
  "xrProbeBridge.wifiStatus",
  "xrProbeBridge.wifiConfigure",
  "xrProbeBridge.wifiClear",
  "xrProbeBridge.flashTarget",
  "xrProbeBridge.flashProbeFirmware"
]);

class ProbeWebviewProvider {
  /**
   * @param {{getState: () => object, extensionUri: import('vscode').Uri, executeCommand: (id: string, args?: any[]) => Thenable<any>, resetActivity?: () => void}} options
   */
  constructor({ getState, extensionUri, executeCommand, resetActivity }) {
    this._getState = getState;
    this._extensionUri = extensionUri;
    this._executeCommand = executeCommand;
    this._resetActivity = resetActivity;
    this._view = undefined;
    this._viewDisposables = [];
  }

  resolveWebviewView(webviewView) {
    this._disposeViewListeners();
    this._view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "media")]
    };
    webviewView.webview.html = this._html(webviewView.webview);
    this._viewDisposables.push(
      webviewView.webview.onDidReceiveMessage((message) => {
        void this._onMessage(message);
      }),
      webviewView.onDidChangeVisibility(() => {
        if (webviewView.visible) this.refresh();
      }),
      webviewView.onDidDispose(() => {
        if (this._view === webviewView) {
          this._view = undefined;
          this._viewDisposables = [];
        }
      })
    );
    this.refresh();
  }

  async _onMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.type === "ready") {
      this.refresh();
      return;
    }
    if (message.type === "reset-activity") {
      this._resetActivity?.();
      return;
    }
    if (message.type !== "command" || !ALLOWED_COMMANDS.has(message.command)) return;
    try {
      if (message.command === "xrProbeBridge.selectProbe") {
        if (typeof message.endpoint !== "string") return;
        const probe = this._getState().probes.find(
          (candidate) => candidate.online === true && candidate.endpoint === message.endpoint
        );
        if (!probe) return;
        await this._executeCommand(message.command, [probe]);
        return;
      }
      await this._executeCommand(message.command, []);
    } catch (error) {
      // Commands already report their own errors. Never expose an exception
      // back into the webview HTML.
      console.error("XR ProbeBridge webview command failed:", error);
    }
  }

  _viewModel() {
    const extension = vscode.extensions?.getExtension("local-dev.xr-probe-bridge");
    const version = extension?.packageJSON?.version || "";
    return buildViewModel(this._getState(), version);
  }

  refresh() {
    if (!this._view) return;
    void Promise.resolve(
      this._view.webview.postMessage({ type: "state", viewModel: this._viewModel() })
    ).catch(() => {
      /* the webview may be in the middle of disposal */
    });
  }

  _html(webview) {
    const nonce = crypto.randomBytes(16).toString("base64");
    const media = (name) => webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, "media", name));
    const styleUri = media("probeView.css");
    const scriptUri = media("probeView.js");
    const logoUri = media("icon.png");
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`
    ].join("; ");
    return [
      "<!DOCTYPE html>",
      '<html lang="zh-CN">',
      "<head>",
      '<meta charset="UTF-8">',
      `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
      '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
      `<link rel="stylesheet" href="${styleUri}">`,
      "<title>XR ProbeBridge</title>",
      "</head>",
      '<body data-logo="' + logoUri + '">',
      '<main id="app" class="app">',
      '<div class="loading">正在加载 XR ProbeBridge…</div>',
      "</main>",
      `<script nonce="${nonce}" src="${scriptUri}"></script>`,
      "</body>",
      "</html>"
    ].join("\n");
  }

  _disposeViewListeners() {
    for (const disposable of this._viewDisposables) disposable?.dispose?.();
    this._viewDisposables = [];
  }

  dispose() {
    this._disposeViewListeners();
    this._view = undefined;
  }
}

module.exports = { ALLOWED_COMMANDS, ProbeWebviewProvider };
