import * as vscode from "vscode";
import { Ecosystem } from "../shared/protocol";

export interface HarnessDef {
  id: Ecosystem;
  name: string;
  /** Settings key holding the CLI command to auto-launch (empty = none). */
  commandSetting: string;
  defaultCommand: string;
}

export const HARNESSES: HarnessDef[] = [
  {
    id: "copilot",
    name: "Copilot CLI",
    commandSetting: "harness.copilotCommand",
    defaultCommand: "copilot",
  },
  {
    id: "claude",
    name: "Claude Code",
    commandSetting: "harness.claudeCommand",
    defaultCommand: "claude",
  },
];

/**
 * Opens a harness CLI as an editor-area terminal in the given column, seeding
 * the loopback connection details into the environment so a launched CLI/MCP
 * can report back. The CLI command is auto-typed unless its setting is blank.
 */
export function openHarnessTerminal(
  def: HarnessDef,
  baseEnv: Record<string, string>,
  viewColumn: vscode.ViewColumn,
): vscode.Terminal {
  const terminal = vscode.window.createTerminal({
    name: def.name,
    location: { viewColumn },
    env: { ...baseEnv, AGENTFLOW_HARNESS: def.id },
  });
  terminal.show(false);

  const command = vscode.workspace
    .getConfiguration("agentflow")
    .get<string>(def.commandSetting, def.defaultCommand)
    .trim();
  if (command) {
    terminal.sendText(command, true);
  }
  return terminal;
}
