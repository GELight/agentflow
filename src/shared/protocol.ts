/**
 * Shared types used across the extension host, the webview, and (later) the
 * bundled MCP server. Keep this file dependency-free so it can be imported from
 * any bundle.
 */

export type Ecosystem = "copilot" | "claude";

/** Skills are ecosystem-agnostic; agents belong to a concrete ecosystem. */
export type NodeEcosystem = Ecosystem | "global";

export type NodeKind = "orchestrator" | "agent" | "skill" | "tool" | "harness";

export type RunStatus = "idle" | "running" | "done" | "error" | "waiting";

export interface GraphNode {
  /** Stable id = file/folder slug (NOT the frontmatter `name`). */
  id: string;
  /** Display label = frontmatter `name` if present, else the id. */
  label: string;
  kind: NodeKind;
  ecosystem: NodeEcosystem;
  description?: string;
  /** Optional — some agents (e.g. npm-update) declare no model. */
  model?: string[];
  /** Declared tool names (display only; may differ from runtime tool names). */
  tools?: string[];
  /** Child agent ids from the `agents:` frontmatter field. */
  declaredChildren: string[];
  /** Skill ids referenced/attached to this agent. */
  skills: string[];
  /** Defaults to true unless frontmatter sets `user-invocable: false`. */
  userInvocable: boolean;
  /** Mode ids this node participates in (computed during discovery). */
  modes: string[];
  /** Absolute path to the source file. */
  filePath: string;
  /** Human-readable discovery root (e.g. ".github/agents"). */
  source: string;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: "agent" | "skill";
}

export interface ModeConfig {
  id: string;
  label: string;
  /** Root node ids whose subtree defines the mode. */
  roots: string[];
  /** Explicitly attached skill ids. */
  skills?: string[];
  /** Restrict the mode to a single ecosystem (optional). */
  ecosystem?: Ecosystem;
}

export interface Topology {
  nodes: GraphNode[];
  edges: GraphEdge[];
  modes: ModeConfig[];
}

/** Per-node runtime state, keyed by node id. Populated from P2 onwards. */
export interface RuntimeState {
  status: RunStatus;
  instanceCount: number;
  currentTool?: string;
  runIds: string[];
  lastEventAt?: number;
}

export type LayerSelection = Ecosystem | "all";

/* ------------------------------------------------------------------ */
/* Runtime events (used from P2 onwards by the event server + adapters) */
/* ------------------------------------------------------------------ */

export interface RunStartEvent {
  kind: "run.start";
  runId: string;
  harness: Ecosystem;
  mode?: string;
  rootAgent?: string;
  ts: number;
}

export interface AgentStartEvent {
  kind: "agent.start";
  runId: string;
  agentId: string;
  parentId?: string;
  instanceId: string;
  ts: number;
}

export interface AgentStopEvent {
  kind: "agent.stop";
  runId: string;
  agentId: string;
  instanceId: string;
  status: RunStatus;
  ts: number;
}

export interface ToolUseEvent {
  kind: "tool.use";
  runId: string;
  agentId: string;
  instanceId: string;
  tool: string;
  phase: "pre" | "post";
  ts: number;
}

export interface RunStopEvent {
  kind: "run.stop";
  runId: string;
  status: RunStatus;
  ts: number;
}

export type AgentFlowEvent =
  | RunStartEvent
  | AgentStartEvent
  | AgentStopEvent
  | ToolUseEvent
  | RunStopEvent;

/* ------------------------------------------------------------------ */
/* Messages between the extension host and the webview                  */
/* ------------------------------------------------------------------ */

export type ToWebviewMessage =
  | { type: "topology"; topology: Topology }
  | { type: "runtime"; runtime: Record<string, RuntimeState> }
  | { type: "activeMode"; modeId: string | null }
  | { type: "activeLayer"; layer: LayerSelection };

export type FromWebviewMessage =
  | { type: "ready" }
  | { type: "selectMode"; modeId: string | null }
  | { type: "selectLayer"; layer: LayerSelection }
  | { type: "openNode"; nodeId: string };
