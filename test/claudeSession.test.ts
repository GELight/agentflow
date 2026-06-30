import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ClaudeSessionInterpreter,
  interpretLines,
} from "../src/harness/claudeSession";
import { encodeProjectDir } from "../src/harness/claudeTailer";
import { GraphState, createTopologyResolver } from "../src/core/graphState";
import { AgentFlowEvent, GraphNode } from "../src/shared/protocol";

const SID = "11111111-2222-3333-4444-555555555555";

function line(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

function userPrompt(text: string, ts = "2026-01-01T00:00:00.000Z"): string {
  return line({
    type: "user",
    sessionId: SID,
    timestamp: ts,
    message: { role: "user", content: text },
  });
}

function spawn(
  id: string,
  subagentType: string,
  ts = "2026-01-01T00:00:01.000Z",
): string {
  return line({
    type: "assistant",
    sessionId: SID,
    timestamp: ts,
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "spawning" },
        {
          type: "tool_use",
          name: "Agent",
          id,
          input: { subagent_type: subagentType, description: "do work" },
        },
      ],
    },
  });
}

function result(
  toolUseId: string,
  isError = false,
  ts = "2026-01-01T00:00:05.000Z",
): string {
  return line({
    type: "user",
    sessionId: SID,
    timestamp: ts,
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: toolUseId, is_error: isError },
      ],
    },
  });
}

function node(id: string): GraphNode {
  return {
    id,
    label: id,
    kind: "agent",
    ecosystem: "claude",
    declaredChildren: [],
    skills: [],
    userInvocable: true,
    modes: [],
    filePath: `<virtual>/${id}.md`,
    source: "<virtual>",
  };
}

test("first line of a session emits run.start exactly once", () => {
  const it = new ClaudeSessionInterpreter();
  const first = it.ingestLine(userPrompt("hello"));
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, "run.start");
  assert.equal(first[0].runId, SID);
  assert.equal((first[0] as { harness: string }).harness, "claude");
  // A second line in the same session must NOT re-emit run.start.
  const second = it.ingestLine(userPrompt("again"));
  assert.equal(second.length, 0);
});

test("Agent tool_use maps to agent.start with the tool_use id as instanceId", () => {
  const it = new ClaudeSessionInterpreter();
  it.ingestLine(userPrompt("go"));
  const events = it.ingestLine(spawn("toolu_A", "mlinz-review-text"));
  assert.equal(events.length, 1);
  const ev = events[0];
  assert.equal(ev.kind, "agent.start");
  assert.equal((ev as { agentId: string }).agentId, "mlinz-review-text");
  assert.equal((ev as { instanceId: string }).instanceId, "toolu_A");
});

test("matching tool_result settles the subagent (done / error)", () => {
  const it = new ClaudeSessionInterpreter();
  it.ingestLine(userPrompt("go"));
  it.ingestLine(spawn("toolu_A", "mlinz-review-text"));
  const ok = it.ingestLine(result("toolu_A", false));
  assert.equal(ok.length, 1);
  assert.equal(ok[0].kind, "agent.stop");
  assert.equal((ok[0] as { status: string }).status, "done");

  it.ingestLine(spawn("toolu_B", "mlinz-review-tests"));
  const bad = it.ingestLine(result("toolu_B", true));
  assert.equal((bad[0] as { status: string }).status, "error");
});

test("tool_result for an unknown id (regular tool) emits nothing", () => {
  const it = new ClaudeSessionInterpreter();
  it.ingestLine(userPrompt("go"));
  const events = it.ingestLine(result("toolu_unknown", false));
  assert.equal(events.length, 0);
});

test("flushIdle settles still-open subagents then the run", () => {
  const it = new ClaudeSessionInterpreter();
  it.ingestLine(userPrompt("go"));
  it.ingestLine(spawn("toolu_A", "mlinz-review-text"));
  const flushed = it.flushIdle(Date.now(), 0);
  const kinds = flushed.map((e) => e.kind);
  assert.deepEqual(kinds, ["agent.stop", "run.stop"]);
});

test("malformed / non-JSON lines are ignored", () => {
  const it = new ClaudeSessionInterpreter();
  assert.deepEqual(it.ingestLine("not json"), []);
  assert.deepEqual(it.ingestLine(""), []);
  assert.deepEqual(it.ingestLine("   "), []);
  assert.deepEqual(it.ingestLine(line({ type: "summary" })), []);
});

test("parallel subagents of the same type produce instanceCount 2 in GraphState", () => {
  const events = interpretLines([
    userPrompt("review"),
    spawn("toolu_1", "mlinz-review-code", "2026-01-01T00:00:01.000Z"),
    spawn("toolu_2", "mlinz-review-code", "2026-01-01T00:00:02.000Z"),
  ]);
  // Build a GraphState wired to a topology that has the node, like the
  // extension does, and replay the (pre-flush) start events.
  const state = new GraphState();
  state.setNodeResolver(createTopologyResolver([node("mlinz-review-code")]));
  const startsOnly = events.filter(
    (e): e is AgentFlowEvent =>
      e.kind !== "run.stop" && e.kind !== "agent.stop",
  );
  for (const ev of startsOnly) {
    state.applyEvent(ev);
  }
  const snap = state.snapshot();
  assert.equal(snap["mlinz-review-code"].status, "running");
  assert.equal(snap["mlinz-review-code"].instanceCount, 2);
});

test("end-to-end: a subagent node goes running then done in GraphState", () => {
  const state = new GraphState();
  state.setNodeResolver(createTopologyResolver([node("mlinz-review-text")]));
  const it = new ClaudeSessionInterpreter();
  const feed = (raw: string): void => {
    for (const ev of it.ingestLine(raw)) {
      state.applyEvent(ev);
    }
  };
  feed(userPrompt("review"));
  feed(spawn("toolu_A", "mlinz-review-text"));
  assert.equal(state.snapshot()["mlinz-review-text"].status, "running");
  feed(result("toolu_A", false));
  assert.equal(state.snapshot()["mlinz-review-text"].status, "done");
});

test("encodeProjectDir matches Claude Code's directory encoding", () => {
  assert.equal(
    encodeProjectDir("C:\\Users\\A1CDFAC\\WebstormProjects\\dsa"),
    "C--Users-A1CDFAC-WebstormProjects-dsa",
  );
  // Dots in a folder name are also replaced with dashes.
  assert.equal(
    encodeProjectDir("C:\\x\\dsa-test-28.1.0"),
    "C--x-dsa-test-28-1-0",
  );
});
