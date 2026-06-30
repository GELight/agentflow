import * as vscode from "vscode";
import { RuntimeState, Topology } from "../shared/protocol";

export class StatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      100,
    );
    this.item.command = "agentflow.openGraph";
    this.item.tooltip = "AgentFlow — open graph";
    this.item.show();
  }

  update(runtime: Record<string, RuntimeState>, topology: Topology): void {
    const states = Object.values(runtime);
    const running = states.filter((s) => s.status === "running").length;
    const waiting = states.filter((s) => s.status === "waiting").length;
    const error = states.filter((s) => s.status === "error").length;

    if (running === 0 && waiting === 0 && error === 0) {
      const count = topology.nodes.length;
      this.item.text = `$(circuit-board) AgentFlow: ${count}`;
      return;
    }

    const segments: string[] = [];
    if (running > 0) {
      segments.push(`$(sync~spin) ${running}`);
    }
    if (waiting > 0) {
      segments.push(`$(watch) ${waiting}`);
    }
    if (error > 0) {
      segments.push(`$(error) ${error}`);
    }
    this.item.text = `$(circuit-board) ${segments.join(" · ")}`;
  }

  dispose(): void {
    this.item.dispose();
  }
}
