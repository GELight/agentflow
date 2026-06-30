import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { MouseEvent } from "react";
import type { GraphNode, RuntimeState } from "../../src/shared/protocol";

export type AgentNodeData = {
  node: GraphNode;
  runtime?: RuntimeState;
  onOpenLog?: (id: string) => void;
  onOpenSource?: (id: string) => void;
  [key: string]: unknown;
};

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function AgentNode({ data }: NodeProps): JSX.Element {
  const { node, runtime, onOpenLog, onOpenSource } = data as AgentNodeData;
  const status = runtime?.status ?? "idle";
  const instances = runtime?.instanceCount ?? 0;

  const stop = (fn?: (id: string) => void) => (e: MouseEvent) => {
    e.stopPropagation();
    fn?.(node.id);
  };

  return (
    <div className={`af-node af-kind-${node.kind} af-status-${status}`}>
      <Handle type="target" position={Position.Top} />
      <div className="af-node-head">
        <span className={`af-dot af-dot-${status}`} />
        <span className="af-node-title" title={node.label}>
          {node.label}
        </span>
        {instances >= 1 && (
          <span className="af-badge" title={`${instances} running instance(s)`}>
            ×{instances}
          </span>
        )}
        <span className="af-node-actions">
          <button
            type="button"
            className="af-icon-btn"
            title="Open harness log"
            onClick={stop(onOpenLog)}
          >
            {/* output / log icon */}
            <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
              <path
                fill="currentColor"
                d="M2 3h12v1.5H2V3zm0 3.5h12V8H2V6.5zM2 10h8v1.5H2V10zM2 13h8v1.5H2V13z"
              />
            </svg>
          </button>
          <button
            type="button"
            className="af-icon-btn"
            title="Open agent source file"
            onClick={stop(onOpenSource)}
          >
            {/* go-to-file / external icon */}
            <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
              <path
                fill="currentColor"
                d="M9 1H3.5L3 1.5v13l.5.5h9l.5-.5V5L9 1zm0 1.4L11.6 5H9V2.4zM4 14V2h4v4h4v8H4z"
              />
            </svg>
          </button>
        </span>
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
