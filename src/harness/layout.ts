import * as vscode from "vscode";
import { GraphPanel, GraphPanelDeps } from "../views/graphPanel";
import { HARNESSES, openHarnessTerminal } from "./terminalManager";

/**
 * Arranges the AgentFlow workspace: the graph webview on the left (column one)
 * and the two harness CLI terminals as tabs in the group on the right (column
 * two). Final docking is up to VS Code; this is a best-effort layout.
 */
export async function setupLayout(
  extensionUri: vscode.Uri,
  deps: GraphPanelDeps,
  baseEnv: Record<string, string>,
): Promise<void> {
  // Graph webview in column one (createOrShow reveals it there).
  GraphPanel.createOrShow(extensionUri, deps);

  for (const def of HARNESSES) {
    openHarnessTerminal(def, baseEnv, vscode.ViewColumn.Two);
  }
}
