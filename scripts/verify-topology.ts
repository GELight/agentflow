import { discoverTopology } from "../src/core/topology";

async function main(): Promise<void> {
  const ws = process.argv[2];
  if (!ws) {
    console.error("Usage: node verify.cjs <workspaceRoot>");
    process.exit(1);
  }

  const topo = await discoverTopology({ workspaceRoot: ws });
  const agents = topo.nodes.filter((n) => n.kind !== "skill");
  const skills = topo.nodes.filter((n) => n.kind === "skill");

  console.log(
    `Nodes: ${topo.nodes.length} (agents: ${agents.length}, skills: ${skills.length})`,
  );
  console.log(`Edges: ${topo.edges.length}`);
  console.log(`Modes: ${topo.modes.map((m) => m.id).join(", ")}`);
  console.log("");

  for (const n of agents) {
    const children = topo.edges
      .filter((e) => e.kind === "agent" && e.source === n.id)
      .map((e) => e.target);
    console.log(
      `- [${n.ecosystem}] ${n.id} (${n.kind}) label="${n.label}" ` +
        `children=[${children.join(", ")}] modes=[${n.modes.join(", ")}] ` +
        `model=${n.model?.[0] ?? "-"} userInvocable=${n.userInvocable}`,
    );
  }

  const reviewChildren = topo.edges.filter(
    (e) => e.kind === "agent" && e.source === "mlinz-review",
  );
  console.log("");
  console.log(
    `ASSERT mlinz-review children = ${reviewChildren.length} (expected 7)`,
  );
  console.log(`Skills discovered: ${skills.map((s) => s.id).join(", ")}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
