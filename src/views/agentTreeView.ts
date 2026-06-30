import * as vscode from "vscode";
import {
  GraphNode,
  RunStatus,
  RuntimeState,
  Topology,
} from "../shared/protocol";

type TreeElement =
  | { kind: "mode"; modeId: string; label: string }
  | { kind: "node"; nodeId: string; parentPath: string };

function statusColor(
  status: RunStatus | undefined,
): vscode.ThemeColor | undefined {
  switch (status) {
    case "running":
      return new vscode.ThemeColor("charts.blue");
    case "done":
      return new vscode.ThemeColor("charts.green");
    case "error":
      return new vscode.ThemeColor("charts.red");
    case "waiting":
      return new vscode.ThemeColor("charts.yellow");
    default:
      return undefined;
  }
}

export class AgentTreeProvider implements vscode.TreeDataProvider<TreeElement> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(
    private readonly getTopology: () => Topology,
    private readonly getRuntime: () => Record<string, RuntimeState>,
  ) {}

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: TreeElement): vscode.TreeItem {
    if (element.kind === "mode") {
      const item = new vscode.TreeItem(
        element.label,
        vscode.TreeItemCollapsibleState.Expanded,
      );
      item.iconPath = new vscode.ThemeIcon("layers");
      item.contextValue = "agentflow.mode";
      return item;
    }

    const node = this.getTopology().nodes.find((n) => n.id === element.nodeId);
    const hasChildren =
      !!node && (node.declaredChildren.length > 0 || node.skills.length > 0);
    const item = new vscode.TreeItem(
      node?.label ?? element.nodeId,
      hasChildren
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.description = node ? this.describe(node) : undefined;
    item.tooltip = node?.description;
    item.iconPath = this.iconFor(node);
    item.contextValue = `agentflow.node.${node?.kind ?? "agent"}`;
    if (node) {
      item.command = {
        command: "vscode.open",
        title: "Open",
        arguments: [vscode.Uri.file(node.filePath)],
      };
    }
    return item;
  }

  getChildren(element?: TreeElement): TreeElement[] {
    const topo = this.getTopology();
    if (!element) {
      return topo.modes.map((m) => ({
        kind: "mode",
        modeId: m.id,
        label: m.label,
      }));
    }

    if (element.kind === "mode") {
      const mode = topo.modes.find((m) => m.id === element.modeId);
      if (!mode) {
        return [];
      }
      return mode.roots.map((r) => ({
        kind: "node",
        nodeId: r,
        parentPath: element.modeId,
      }));
    }

    const node = topo.nodes.find((n) => n.id === element.nodeId);
    if (!node) {
      return [];
    }
    const ancestors = element.parentPath.split("/");
    return [...node.declaredChildren, ...node.skills]
      .filter((id) => !ancestors.includes(id))
      .map((id) => ({
        kind: "node",
        nodeId: id,
        parentPath: `${element.parentPath}/${element.nodeId}`,
      }));
  }

  private describe(node: GraphNode): string {
    const parts: string[] = [node.kind === "skill" ? "skill" : node.ecosystem];
    const runtime = this.getRuntime()[node.id];
    if (runtime && runtime.status !== "idle") {
      parts.push(runtime.status);
      if (runtime.instanceCount > 1) {
        parts.push(`×${runtime.instanceCount}`);
      }
    } else if (node.model?.length) {
      parts.push(node.model[0]);
    }
    return parts.join(" · ");
  }

  private iconFor(node: GraphNode | undefined): vscode.ThemeIcon {
    const color = statusColor(
      node ? this.getRuntime()[node.id]?.status : undefined,
    );
    if (node?.kind === "skill") {
      return new vscode.ThemeIcon("book", color);
    }
    if (node?.kind === "orchestrator") {
      return new vscode.ThemeIcon("type-hierarchy", color);
    }
    return new vscode.ThemeIcon("robot", color);
  }
}
