import {
  AgentFlowEvent,
  GraphNode,
  RunStatus,
  RuntimeState,
} from "../shared/protocol";

export type RuntimeSnapshot = Record<string, RuntimeState>;
export type GraphStateListener = (snapshot: RuntimeSnapshot) => void;

/** Maps an event `agentId` to a topology node id. */
export type NodeResolver = (agentId: string) => string;

/** Reserved instanceId for the implicit root instance created by `run.start`. */
const ROOT_INSTANCE = "__root__";

/** Default resolver: slugify the agentId and hope it matches a node id. The
 * extension injects a topology-aware resolver via {@link GraphState.setNodeResolver}. */
function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function instanceKey(
  runId: string,
  agentId: string,
  instanceId: string,
): string {
  return `${runId}\u0000${agentId}\u0000${instanceId}`;
}

/**
 * Builds a resolver that maps an event `agentId` onto a topology node id by
 * exact id, slugified id, or slugified label, falling back to the slug so an
 * unknown agent still gets a stable key (and lines up if the topology updates).
 */
export function createTopologyResolver(nodes: GraphNode[]): NodeResolver {
  const byKey = new Map<string, string>();
  for (const node of nodes) {
    byKey.set(node.id, node.id);
    byKey.set(slugify(node.id), node.id);
    if (node.label) {
      byKey.set(slugify(node.label), node.id);
    }
  }
  return (agentId: string): string =>
    byKey.get(agentId) ?? byKey.get(slugify(agentId)) ?? slugify(agentId);
}

interface ActiveInstance {
  nodeId: string;
  runId: string;
  status: RunStatus;
  currentTool?: string;
}

interface NodeRest {
  /** Status shown when the node has no active instances (idle | done | error). */
  status: RunStatus;
  lastEventAt?: number;
}

/**
 * Harness-agnostic runtime model. Applies {@link AgentFlowEvent}s into per-node
 * {@link RuntimeState} (status, instanceCount, currentTool, runIds, lastEventAt)
 * and notifies listeners. `instanceCount` is the number of active instances of a
 * node within the currently running prompt(s). This module is dependency-free
 * (no `vscode`) so it stays unit-testable.
 */
export class GraphState {
  private readonly instances = new Map<string, ActiveInstance>();
  private readonly rest = new Map<string, NodeRest>();
  private readonly listeners = new Set<GraphStateListener>();
  private resolver: NodeResolver = slugify;

  setNodeResolver(resolver: NodeResolver): void {
    this.resolver = resolver;
  }

  onDidChange(listener: GraphStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  applyEvent(event: AgentFlowEvent): void {
    switch (event.kind) {
      case "run.start":
        if (event.rootAgent) {
          // The root orchestrator never spawns via a Task/agent.start, so we
          // light it up here. Subagents arrive as their own agent.start events.
          const nodeId = this.resolver(event.rootAgent);
          this.instances.set(
            instanceKey(event.runId, event.rootAgent, ROOT_INSTANCE),
            { nodeId, runId: event.runId, status: "running" },
          );
          this.touch(nodeId, event.ts);
        }
        break;

      case "agent.start": {
        const nodeId = this.resolver(event.agentId);
        this.instances.set(
          instanceKey(event.runId, event.agentId, event.instanceId),
          { nodeId, runId: event.runId, status: "running" },
        );
        this.touch(nodeId, event.ts);
        break;
      }

      case "tool.use": {
        const key = instanceKey(event.runId, event.agentId, event.instanceId);
        const instance = this.instances.get(key);
        if (instance) {
          instance.currentTool = event.phase === "pre" ? event.tool : undefined;
          this.touch(instance.nodeId, event.ts);
        } else {
          this.touch(this.resolver(event.agentId), event.ts);
        }
        break;
      }

      case "agent.stop": {
        const key = instanceKey(event.runId, event.agentId, event.instanceId);
        const instance = this.instances.get(key);
        const nodeId = instance?.nodeId ?? this.resolver(event.agentId);
        this.instances.delete(key);
        this.settle(nodeId, event.status, event.ts);
        break;
      }

      case "run.stop": {
        // Finalise any instances still active in this run (incl. the root).
        for (const [key, instance] of [...this.instances]) {
          if (instance.runId === event.runId) {
            this.instances.delete(key);
            this.settle(instance.nodeId, event.status, event.ts);
          }
        }
        break;
      }
    }
    this.emitChange();
  }

  snapshot(): RuntimeSnapshot {
    const active = new Map<string, ActiveInstance[]>();
    for (const instance of this.instances.values()) {
      const list = active.get(instance.nodeId);
      if (list) {
        list.push(instance);
      } else {
        active.set(instance.nodeId, [instance]);
      }
    }

    const result: RuntimeSnapshot = {};
    const nodeIds = new Set<string>([...this.rest.keys(), ...active.keys()]);
    for (const nodeId of nodeIds) {
      const list = active.get(nodeId) ?? [];
      const rest = this.rest.get(nodeId);

      if (list.length === 0 && (!rest || rest.status === "idle")) {
        // Nothing meaningful to report; the webview treats absence as idle.
        continue;
      }

      let status: RunStatus;
      let currentTool: string | undefined;
      let runIds: string[];
      if (list.length > 0) {
        status = list.some((i) => i.status === "running")
          ? "running"
          : list.some((i) => i.status === "waiting")
            ? "waiting"
            : "running";
        currentTool = list.find((i) => i.currentTool)?.currentTool;
        runIds = [...new Set(list.map((i) => i.runId))];
      } else {
        status = rest?.status ?? "idle";
        runIds = [];
      }

      result[nodeId] = {
        status,
        instanceCount: list.length,
        currentTool,
        runIds,
        lastEventAt: rest?.lastEventAt,
      };
    }
    return result;
  }

  private settle(nodeId: string, status: RunStatus, ts: number): void {
    const rest = this.restFor(nodeId);
    rest.status = status === "error" ? "error" : "done";
    rest.lastEventAt = ts;
  }

  private touch(nodeId: string, ts: number): void {
    this.restFor(nodeId).lastEventAt = ts;
  }

  private restFor(nodeId: string): NodeRest {
    let rest = this.rest.get(nodeId);
    if (!rest) {
      rest = { status: "idle" };
      this.rest.set(nodeId, rest);
    }
    return rest;
  }

  private emitChange(): void {
    if (this.listeners.size === 0) {
      return;
    }
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
