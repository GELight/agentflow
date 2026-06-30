import { test } from "node:test";
import assert from "node:assert/strict";
import { GraphState, createTopologyResolver } from "../src/core/graphState";
import { AgentFlowEvent, GraphNode } from "../src/shared/protocol";

function node(id: string, label = id): GraphNode {
  return {
    id,
    label,
    kind: "agent",
    ecosystem: "copilot",
    declaredChildren: [],
    skills: [],
    userInvocable: true,
    modes: [],
    filePath: `<virtual>/${id}.agent.md`,
    source: "<virtual>",
  };
}

function ev(e: AgentFlowEvent): AgentFlowEvent {
  return e;
}

test("run.start with rootAgent lights up the root once", () => {
  const s = new GraphState();
  s.applyEvent(
    ev({
      kind: "run.start",
      runId: "r",
      rootAgent: "root",
      harness: "copilot",
      ts: 1,
    }),
  );
  const snap = s.snapshot();
  assert.equal(snap.root.status, "running");
  assert.equal(snap.root.instanceCount, 1);
  assert.deepEqual(snap.root.runIds, ["r"]);
});

test("parallel instances of one node are counted", () => {
  const s = new GraphState();
  s.applyEvent(
    ev({
      kind: "agent.start",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      ts: 1,
    }),
  );
  s.applyEvent(
    ev({
      kind: "agent.start",
      runId: "r",
      agentId: "a",
      instanceId: "i2",
      ts: 2,
    }),
  );
  assert.equal(s.snapshot().a.instanceCount, 2);
  s.applyEvent(
    ev({
      kind: "agent.stop",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      status: "done",
      ts: 3,
    }),
  );
  assert.equal(s.snapshot().a.instanceCount, 1);
  assert.equal(s.snapshot().a.status, "running");
  s.applyEvent(
    ev({
      kind: "agent.stop",
      runId: "r",
      agentId: "a",
      instanceId: "i2",
      status: "done",
      ts: 4,
    }),
  );
  assert.equal(s.snapshot().a.instanceCount, 0);
  assert.equal(s.snapshot().a.status, "done");
});

test("tool.use sets and clears currentTool", () => {
  const s = new GraphState();
  s.applyEvent(
    ev({
      kind: "agent.start",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      ts: 1,
    }),
  );
  s.applyEvent(
    ev({
      kind: "tool.use",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      tool: "grep",
      phase: "pre",
      ts: 2,
    }),
  );
  assert.equal(s.snapshot().a.currentTool, "grep");
  s.applyEvent(
    ev({
      kind: "tool.use",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      tool: "grep",
      phase: "post",
      ts: 3,
    }),
  );
  assert.equal(s.snapshot().a.currentTool, undefined);
});

test("error status propagates to the resting node", () => {
  const s = new GraphState();
  s.applyEvent(
    ev({
      kind: "agent.start",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      ts: 1,
    }),
  );
  s.applyEvent(
    ev({
      kind: "agent.stop",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      status: "error",
      ts: 2,
    }),
  );
  assert.equal(s.snapshot().a.status, "error");
});

test("run.stop settles all remaining instances of the run", () => {
  const s = new GraphState();
  s.applyEvent(
    ev({
      kind: "run.start",
      runId: "r",
      rootAgent: "root",
      harness: "copilot",
      ts: 1,
    }),
  );
  s.applyEvent(
    ev({
      kind: "agent.start",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      ts: 2,
    }),
  );
  s.applyEvent(ev({ kind: "run.stop", runId: "r", status: "done", ts: 3 }));
  const snap = s.snapshot();
  assert.equal(snap.root.status, "done");
  assert.equal(snap.a.status, "done");
  assert.equal(snap.a.instanceCount, 0);
});

test("onDidChange fires with a fresh snapshot and unsubscribes", () => {
  const s = new GraphState();
  let calls = 0;
  const dispose = s.onDidChange((snap) => {
    calls++;
    assert.ok(typeof snap === "object");
  });
  s.applyEvent(
    ev({
      kind: "agent.start",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      ts: 1,
    }),
  );
  assert.equal(calls, 1);
  dispose();
  s.applyEvent(
    ev({
      kind: "agent.stop",
      runId: "r",
      agentId: "a",
      instanceId: "i1",
      status: "done",
      ts: 2,
    }),
  );
  assert.equal(calls, 1);
});

test("resolver maps agentId by id, slug, and label", () => {
  const resolve = createTopologyResolver([
    node("mlinz-review", "Mlinz Review"),
  ]);
  assert.equal(resolve("mlinz-review"), "mlinz-review");
  assert.equal(resolve("Mlinz Review"), "mlinz-review");
  assert.equal(resolve("MLINZ_REVIEW"), "mlinz-review");
  // Unknown agent falls back to its own slug.
  assert.equal(resolve("Some Other"), "some-other");
});

test("events use the injected resolver to pick the node id", () => {
  const s = new GraphState();
  s.setNodeResolver(
    createTopologyResolver([node("mlinz-review", "Mlinz Review")]),
  );
  s.applyEvent(
    ev({
      kind: "agent.start",
      runId: "r",
      agentId: "Mlinz Review",
      instanceId: "i1",
      ts: 1,
    }),
  );
  assert.equal(s.snapshot()["mlinz-review"].status, "running");
});

test("idle nodes are omitted from the snapshot", () => {
  const s = new GraphState();
  assert.deepEqual(s.snapshot(), {});
});
