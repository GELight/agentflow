/**
 * The "Harness Log" sidebar — a {@link vscode.WebviewViewProvider} that renders
 * the harness transcript for the currently-selected node. Selecting another node
 * in the graph re-targets it; while visible it polls so a running subagent's
 * progress streams in (graph events don't fire for a subagent's internal tools).
 *
 * The view uses inline HTML (no separate webview bundle): a small nonce'd script
 * renders incoming `ToLogViewMessage`s and preserves scroll-to-bottom.
 */
import * as vscode from "vscode";
import { LogStore } from "../core/logStore";
import { RuntimeState, Topology, ToLogViewMessage } from "../shared/protocol";

export interface LogViewDeps {
  getTopology: () => Topology;
  getRuntime: () => Record<string, RuntimeState>;
  logStore: LogStore;
}

const REFRESH_MS = 1200;

function getNonce(): string {
  let text = "";
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

export class LogViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "agentflow.logView";

  private view: vscode.WebviewView | undefined;
  private selected: string | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: LogViewDeps) {
    this.deps.logStore.onDidChange((nodeId) => {
      if (this.selected && (nodeId === "*" || nodeId === this.selected)) {
        void this.refresh();
      }
    });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.getHtml(view.webview);
    view.onDidDispose(() => {
      this.view = undefined;
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        void this.refresh();
      }
    });
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (this.view?.visible && this.selected) {
          void this.refresh();
        }
      }, REFRESH_MS);
      if (typeof this.timer.unref === "function") {
        this.timer.unref();
      }
    }
    void this.refresh();
  }

  /** Re-target the log to a node and reveal the view. */
  show(nodeId: string): void {
    this.selected = nodeId;
    // Reveals + resolves the view if it is not visible yet.
    void vscode.commands.executeCommand(`${LogViewProvider.viewType}.focus`);
    void this.refresh();
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async refresh(): Promise<void> {
    if (!this.view) {
      return;
    }
    const nodeId = this.selected;
    if (!nodeId) {
      this.post({
        type: "empty",
        note: "Select a node in the graph to view its harness log.",
      });
      return;
    }
    const node = this.deps.getTopology().nodes.find((n) => n.id === nodeId);
    const log = await this.deps.logStore.buildLog(
      nodeId,
      node?.label ?? nodeId,
      this.deps.getRuntime()[nodeId],
      node?.ecosystem,
    );
    this.post({ type: "log", log });
  }

  private post(message: ToLogViewMessage): void {
    void this.view?.webview.postMessage(message);
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const csp = [
      `default-src 'none'`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  body { margin: 0; padding: 0; font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); }
  #head { position: sticky; top: 0; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); padding: 8px 10px; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35)); z-index: 1; }
  #title { font-weight: 600; display: flex; align-items: center; gap: 6px; }
  #sub { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 2px; word-break: break-all; }
  .pill { font-size: 10px; padding: 0 6px; border-radius: 9px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .pill.running { background: var(--vscode-charts-blue, #3794ff); color: #fff; }
  .pill.error { background: var(--vscode-charts-red, #f14c4c); color: #fff; }
  .pill.done { background: var(--vscode-charts-green, #2ea043); color: #fff; }
  #log { padding: 6px 10px 16px; }
  .ln { padding: 4px 0; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.12)); white-space: pre-wrap; word-break: break-word; line-height: 1.4; }
  .role { font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-descriptionForeground); margin-right: 6px; }
  .ln.assistant .role { color: var(--vscode-charts-purple, #b180d7); }
  .ln.user .role { color: var(--vscode-charts-blue, #3794ff); }
  .ln.tool .body { font-family: var(--vscode-editor-font-family, monospace); }
  .tool-name { color: var(--vscode-charts-orange, #d18616); font-weight: 600; margin-right: 6px; }
  .ln.err .body { color: var(--vscode-charts-red, #f14c4c); }
  #empty { padding: 16px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div id="head"><div id="title">Harness Log</div><div id="sub"></div></div>
  <div id="log"></div>
  <div id="empty"></div>
  <script nonce="${nonce}">
    const logEl = document.getElementById('log');
    const emptyEl = document.getElementById('empty');
    const titleEl = document.getElementById('title');
    const subEl = document.getElementById('sub');
    let lastNode = null;

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    }

    function render(log) {
      emptyEl.textContent = '';
      const statusCls = ['running','error','done'].includes(log.status) ? log.status : '';
      const count = log.instanceCount > 0 ? ' ×' + log.instanceCount : '';
      titleEl.innerHTML = esc(log.label) +
        ' <span class="pill ' + statusCls + '">' + esc(log.status) + count + '</span>';
      subEl.textContent = log.note
        ? log.note
        : (log.sourceLabel || '') + (log.source ? '  ·  ' + log.source : '');

      const atBottom = (window.innerHeight + window.scrollY) >= (document.body.scrollHeight - 40);
      const lines = log.lines || [];
      let html = '';
      for (const l of lines) {
        const cls = 'ln ' + esc(l.role) + (l.isError ? ' err' : '');
        let body;
        if (l.kind === 'tool_use') {
          body = '<span class="tool-name">' + esc(l.tool) + '</span>' + esc(l.text);
        } else if (l.kind === 'tool_result') {
          body = '<span class="tool-name">↳ result</span>' + esc(l.text);
        } else {
          body = esc(l.text);
        }
        html += '<div class="' + cls + '"><span class="role">' + esc(l.role) +
          '</span><span class="body">' + body + '</span></div>';
      }
      logEl.innerHTML = html || '';
      if (log.note && lines.length === 0) {
        emptyEl.textContent = log.note;
      }
      // Keep pinned to the newest output when the node is unchanged.
      if (lastNode === log.nodeId && atBottom || lastNode !== log.nodeId) {
        window.scrollTo(0, document.body.scrollHeight);
      }
      lastNode = log.nodeId;
    }

    window.addEventListener('message', (e) => {
      const msg = e.data;
      if (msg.type === 'log') {
        render(msg.log);
      } else if (msg.type === 'empty') {
        titleEl.textContent = 'Harness Log';
        subEl.textContent = '';
        logEl.innerHTML = '';
        emptyEl.textContent = msg.note;
        lastNode = null;
      }
    });
  </script>
</body>
</html>`;
  }
}
