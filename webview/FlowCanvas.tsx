import { useEffect, useMemo, useState } from "react";
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  type Edge,
  type Node,
  type NodeMouseHandler,
  type NodeTypes,
} from "@xyflow/react";
import ELK from "elkjs/lib/elk.bundled.js";
import type {
  LayerSelection,
  RuntimeState,
  Topology,
} from "../src/shared/protocol";
import { AgentNode, type AgentNodeData } from "./nodes/AgentNode";

const elk = new ELK();
const NODE_W = 210;
const NODE_H = 96;
const nodeTypes: NodeTypes = { agent: AgentNode };

interface Props {
  topology: Topology;
  runtime: Record<string, RuntimeState>;
  activeMode: string | null;
  activeLayer: LayerSelection;
  /** Open the agent's source file. */
  onOpenNode: (id: string) => void;
  /** Open the agent's harness log in the sidebar. */
  onOpenLog: (id: string) => void;
}

export function FlowCanvas(props: Props): JSX.Element {
  const { topology, runtime, activeMode, activeLayer, onOpenNode, onOpenLog } =
    props;

  const visibleNodes = useMemo(
    () =>
      topology.nodes.filter((n) => {
        const modeOk = activeMode == null || n.modes.includes(activeMode);
        const layerOk =
          activeLayer === "all" ||
          n.ecosystem === activeLayer ||
          n.kind === "skill";
        return modeOk && layerOk;
      }),
    [topology, activeMode, activeLayer],
  );

  const visibleEdges = useMemo(() => {
    const ids = new Set(visibleNodes.map((n) => n.id));
    return topology.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
  }, [topology, visibleNodes]);

  const structuralKey = useMemo(
    () =>
      JSON.stringify({
        m: activeMode,
        l: activeLayer,
        n: visibleNodes.map((n) => n.id),
        e: visibleEdges.map((e) => e.id),
      }),
    [activeMode, activeLayer, visibleNodes, visibleEdges],
  );

  const [positions, setPositions] = useState<
    Record<string, { x: number; y: number }>
  >({});

  useEffect(() => {
    let cancelled = false;
    if (visibleNodes.length === 0) {
      setPositions({});
      return;
    }
    const graph = {
      id: "root",
      layoutOptions: {
        "elk.algorithm": "layered",
        "elk.direction": "DOWN",
        "elk.layered.spacing.nodeNodeBetweenLayers": "80",
        "elk.spacing.nodeNode": "50",
      },
      children: visibleNodes.map((n) => ({
        id: n.id,
        width: NODE_W,
        height: NODE_H,
      })),
      edges: visibleEdges.map((e) => ({
        id: e.id,
        sources: [e.source],
        targets: [e.target],
      })),
    };
    elk
      .layout(graph)
      .then((res) => {
        if (cancelled) {
          return;
        }
        const next: Record<string, { x: number; y: number }> = {};
        for (const child of res.children ?? []) {
          next[child.id] = { x: child.x ?? 0, y: child.y ?? 0 };
        }
        setPositions(next);
      })
      .catch((err) => console.error("[AgentFlow] layout failed", err));
    return () => {
      cancelled = true;
    };
    // structuralKey captures the relevant inputs; relayout only on structure change.
  }, [structuralKey]);

  const rfNodes: Node<AgentNodeData>[] = useMemo(
    () =>
      visibleNodes.map((n) => ({
        id: n.id,
        type: "agent",
        position: positions[n.id] ?? { x: 0, y: 0 },
        data: {
          node: n,
          runtime: runtime[n.id],
          onOpenLog,
          onOpenSource: onOpenNode,
        },
      })),
    [visibleNodes, positions, runtime, onOpenLog, onOpenNode],
  );

  const rfEdges: Edge[] = useMemo(
    () =>
      visibleEdges.map((e) => {
        // Highlight an edge while either endpoint is running — in passive tailing
        // the active subagent lights up as the edge *target*, not the source.
        const active =
          runtime[e.source]?.status === "running" ||
          runtime[e.target]?.status === "running";
        const base = e.kind === "skill" ? "af-edge-skill" : "af-edge-agent";
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          animated: active,
          className: active ? `${base} af-edge-active` : base,
        };
      }),
    [visibleEdges, runtime],
  );

  // Selecting a node re-targets the harness log sidebar.
  const onNodeClick: NodeMouseHandler = (_evt, node) => onOpenLog(node.id);

  if (visibleNodes.length === 0) {
    return (
      <div className="af-empty">
        <p>No agents or skills match the current mode/layer.</p>
        <p className="af-empty-hint">
          Discovery scans <code>.github/agents</code>,{" "}
          <code>.claude/agents</code> and the configured skill roots.
        </p>
      </div>
    );
  }

  return (
    <div className="af-canvas">
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        onNodeClick={onNodeClick}
        fitView
        fitViewOptions={{ padding: 0.2 }}
        proOptions={{ hideAttribution: true }}
        minZoom={0.2}
        nodesDraggable={false}
        nodesConnectable={false}
      >
        <Background />
        <Controls showInteractive={false} />
        <MiniMap pannable zoomable />
      </ReactFlow>
    </div>
  );
}
