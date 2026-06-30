import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { GraphNode, RuntimeState } from "../../src/shared/protocol";

export type AgentNodeData = {
  node: GraphNode;
  runtime?: RuntimeState;
  [key: string]: unknown;
};

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function AgentNode({ data }: NodeProps): JSX.Element {
  const { node, runtime } = data as AgentNodeData;
  const status = runtime?.status ?? "idle";
  const instances = runtime?.instanceCount ?? 0;

  return (
    <div className={`af-node af-kind-${node.kind} af-status-${status}`}>
      <Handle type="target" position={Position.Top} />
      <div className="af-node-head">
        <span className={`af-dot af-dot-${status}`} />
        <span className="af-node-title" title={node.label}>
          {node.label}
        </span>
        {instances > 1 && <span className="af-badge">×{instances}</span>}
      </div>
      {node.description && (
        <div className="af-node-desc">{truncate(node.description, 96)}</div>
      )}
      <div className="af-node-meta">
        <span className={`af-chip af-eco-${node.ecosystem}`}>
          {node.kind === "skill" ? "skill" : node.ecosystem}
        </span>
        {node.model?.[0] && <span className="af-chip">{node.model[0]}</span>}
        {runtime?.currentTool && (
          <span className="af-chip af-chip-tool">{runtime.currentTool}</span>
        )}
      </div>
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}
