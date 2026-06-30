import * as vscode from "vscode";
import { ModeManager } from "../core/modeManager";
import {
  FromWebviewMessage,
  RuntimeState,
  ToWebviewMessage,
  Topology,
} from "../shared/protocol";

export interface GraphPanelDeps {
  getTopology: () => Topology;
  getRuntime: () => Record<string, RuntimeState>;
  modeManager: ModeManager;
  /** Open the harness log sidebar for a node. */
  onOpenLog: (nodeId: string) => void;
}

function getNonce(): string {
  let text = "";
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

export class GraphPanel {
  static current: GraphPanel | undefined;
  private static readonly viewType = "agentflow.graph";

  private readonly disposables: vscode.Disposable[] = [];

  static createOrShow(
    extensionUri: vscode.Uri,
    deps: GraphPanelDeps,
  ): GraphPanel {
    const column = vscode.ViewColumn.One;
    if (GraphPanel.current) {
      GraphPanel.current.panel.reveal(column);
      return GraphPanel.current;
    }

    const panel = vscode.window.createWebviewPanel(
      GraphPanel.viewType,
      "AgentFlow Graph",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, "dist"),
          vscode.Uri.joinPath(extensionUri, "media"),
        ],
      },
    );

    GraphPanel.current = new GraphPanel(panel, extensionUri, deps);
    return GraphPanel.current;
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly deps: GraphPanelDeps,
  ) {
    this.panel.webview.html = this.getHtml(this.panel.webview);

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    this.panel.webview.onDidReceiveMessage(
      (message: FromWebviewMessage) => this.handleMessage(message),
      null,
      this.disposables,
    );
  }

  private async handleMessage(message: FromWebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        this.sendTopology();
        this.sendSelections();
        this.sendRuntime();
        break;
      case "selectMode":
        await this.deps.modeManager.setActiveMode(message.modeId);
        break;
      case "selectLayer":
        await this.deps.modeManager.setActiveLayer(message.layer);
        break;
      case "openNode":
        this.openNode(message.nodeId);
        break;
      case "openLog":
        this.deps.onOpenLog(message.nodeId);
        break;
    }
  }

  private openNode(nodeId: string): void {
    const node = this.deps.getTopology().nodes.find((n) => n.id === nodeId);
    if (!node) {
      return;
    }
    vscode.window.showTextDocument(vscode.Uri.file(node.filePath), {
      preview: true,
      viewColumn: vscode.ViewColumn.Beside,
    });
  }

  private post(message: ToWebviewMessage): void {
    void this.panel.webview.postMessage(message);
  }

  sendTopology(): void {
    this.post({ type: "topology", topology: this.deps.getTopology() });
  }

  sendRuntime(): void {
    this.post({ type: "runtime", runtime: this.deps.getRuntime() });
  }

  sendSelections(): void {
    this.post({ type: "activeMode", modeId: this.deps.modeManager.activeMode });
    this.post({
      type: "activeLayer",
      layer: this.deps.modeManager.activeLayer,
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js"),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "webview.css"),
    );

    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>AgentFlow Graph</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    GraphPanel.current = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }
}
