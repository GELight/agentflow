import { test } from "node:test";
import assert from "node:assert/strict";
import { toEvent } from "../src/mcp/events";

test("report_run_start maps to run.start with harness", () => {
  const e = toEvent(
    "report_run_start",
    { runId: "r", rootAgent: "root", mode: "review" },
    "copilot",
    5,
  );
  assert.deepEqual(e, {
    kind: "run.start",
    runId: "r",
    harness: "copilot",
    mode: "review",
    rootAgent: "root",
    ts: 5,
  });
});

test("report_agent_start maps to agent.start with optional parent", () => {
  const e = toEvent(
    "report_agent_start",
    { runId: "r", agentId: "a", instanceId: "i1", parentId: "root" },
    "copilot",
    7,
  );
  assert.deepEqual(e, {
    kind: "agent.start",
    runId: "r",
    agentId: "a",
    instanceId: "i1",
    parentId: "root",
    ts: 7,
  });
});

test("report_agent_stop defaults status to done, keeps error", () => {
  assert.equal(
    toEvent(
      "report_agent_stop",
      { runId: "r", agentId: "a", instanceId: "i1" },
      "copilot",
      1,
    ).kind,
    "agent.stop",
  );
  const stop = toEvent(
    "report_agent_stop",
    { runId: "r", agentId: "a", instanceId: "i1" },
    "copilot",
    1,
  );
  assert.equal(stop.kind === "agent.stop" && stop.status, "done");
  const err = toEvent(
    "report_agent_stop",
    { runId: "r", agentId: "a", instanceId: "i1", status: "error" },
    "copilot",
    1,
  );
  assert.equal(err.kind === "agent.stop" && err.status, "error");
});

test("report_tool_use defaults phase to pre", () => {
  const pre = toEvent(
    "report_tool_use",
    { runId: "r", agentId: "a", instanceId: "i1", tool: "t" },
    "copilot",
    1,
  );
  assert.equal(pre.kind === "tool.use" && pre.phase, "pre");
  const post = toEvent(
    "report_tool_use",
    { runId: "r", agentId: "a", instanceId: "i1", tool: "t", phase: "post" },
    "copilot",
    1,
  );
  assert.equal(post.kind === "tool.use" && post.phase, "post");
});

test("report_run_stop maps to run.stop", () => {
  const e = toEvent(
    "report_run_stop",
    { runId: "r", status: "error" },
    "claude",
    9,
  );
  assert.deepEqual(e, { kind: "run.stop", runId: "r", status: "error", ts: 9 });
});

test("missing string fields fall back to empty strings", () => {
  const e = toEvent("report_agent_start", {}, "copilot", 1);
  assert.equal(e.kind === "agent.start" && e.agentId, "");
  assert.equal(e.kind === "agent.start" && e.runId, "");
});
