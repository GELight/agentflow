import { GraphEdge, GraphNode, ModeConfig } from "../shared/protocol";

/**
 * Pure (vscode-free) mode derivation helpers. Kept separate from `modeManager`
 * so they can run in plain Node (tests / verification) and in the extension host.
 */

/**
 * Derive the list of modes for a topology.
 *
 * If overrides are provided (from `.agentflow/modes.json`), those modes are used
 * with non-existent roots filtered out. Otherwise modes are auto-derived: one
 * mode per user-invocable agent/orchestrator. Skills are never roots.
 */
export function deriveModes(
  nodes: GraphNode[],
  _edges: GraphEdge[],
  overrides?: ModeConfig[],
): ModeConfig[] {
  const nodeIds = new Set(nodes.map((n) => n.id));

  if (overrides && overrides.length > 0) {
    return overrides
      .map((m) => ({
        ...m,
        roots: (m.roots ?? []).filter((r) => nodeIds.has(r)),
      }))
      .filter((m) => m.roots.length > 0);
  }

  return nodes
    .filter(
      (n) =>
        (n.kind === "orchestrator" || n.kind === "agent") && n.userInvocable,
    )
    .map<ModeConfig>((n) => ({
      id: n.id,
      label: n.label,
      roots: [n.id],
      ecosystem: n.ecosystem === "global" ? undefined : n.ecosystem,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function pushUnique<K>(map: Map<K, string[]>, key: K, value: string): void {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
}

/**
 * Populate `node.modes` for every node by walking each mode's subtree over the
 * agent edges and attaching referenced skills. Mutates the nodes in place.
 */
export function assignNodeModes(
  nodes: GraphNode[],
  edges: GraphEdge[],
  modes: ModeConfig[],
): void {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const childAdj = new Map<string, string[]>();
  const skillAdj = new Map<string, string[]>();

  for (const e of edges) {
    if (e.kind === "agent") {
      pushUnique(childAdj, e.source, e.target);
    } else {
      pushUnique(skillAdj, e.source, e.target);
    }
  }

  for (const mode of modes) {
    const visited = new Set<string>();
    const queue = [...mode.roots];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) {
        continue;
      }
      visited.add(id);
      for (const child of childAdj.get(id) ?? []) {
        queue.push(child);
      }
    }

    const skillIds = new Set<string>(mode.skills ?? []);
    for (const id of visited) {
      for (const s of skillAdj.get(id) ?? []) {
        skillIds.add(s);
      }
    }

    for (const id of visited) {
      const node = byId.get(id);
      if (node && !node.modes.includes(mode.id)) {
        node.modes.push(mode.id);
      }
    }
    for (const s of skillIds) {
      const node = byId.get(s);
      if (node && !node.modes.includes(mode.id)) {
        node.modes.push(mode.id);
      }
    }
  }
}
