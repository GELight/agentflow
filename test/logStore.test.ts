import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaudeSessionInterpreter,
  normalizePrompt,
} from "../src/harness/claudeSession";
import { LogStore } from "../src/core/logStore";

function jline(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

test("normalizePrompt collapses whitespace and clips to a stable key", () => {
  const a = normalizePrompt("  List   the\n files \t now  ");
  const b = normalizePrompt("List the files now");
  assert.equal(a, b);
  assert.ok(normalizePrompt("x".repeat(500)).length <= 200);
});

test("interpreter indexes subagent spawns by their prompt", () => {
  const interp = new ClaudeSessionInterpreter();
  interp.ingestLine(
    jline({
      type: "assistant",
      sessionId: "s1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_42",
            name: "Task",
            input: {
              subagent_type: "mlinz-review-text",
              prompt: "Review the text for typos",
            },
          },
        ],
      },
    }),
  );
  const ref = interp.spawnsByPrompt.get(
    normalizePrompt("Review the text for typos"),
  );
  assert.deepEqual(ref, {
    agentId: "mlinz-review-text",
    instanceId: "toolu_42",
  });
});

test("LogStore.buildLog parses a transcript into readable lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "af-log-"));
  const file = join(dir, "agent-abc.jsonl");
  try {
    writeFileSync(
      file,
      [
        jline({
          type: "user",
          timestamp: "2026-01-01T00:00:00.000Z",
          message: { content: "Do the thing" },
        }),
        jline({
          type: "assistant",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: {
            content: [
              { type: "text", text: "On it." },
              { type: "tool_use", name: "Glob", input: { pattern: "**/*.ts" } },
            ],
          },
        }),
        jline({
          type: "user",
          timestamp: "2026-01-01T00:00:02.000Z",
          message: {
            content: [
              { type: "tool_result", content: "a.ts\nb.ts", is_error: false },
            ],
          },
        }),
        jline({ type: "file-history-snapshot", isMeta: true }),
      ].join("\n") + "\n",
    );

    const store = new LogStore();
    store.setSource("review-text", file);
    const log = await store.buildLog("review-text", "Review Text", {
      status: "running",
      instanceCount: 2,
      runIds: ["r1"],
    });

    assert.equal(log.sourceLabel, "subagent transcript");
    assert.equal(log.instanceCount, 2);
    assert.equal(log.status, "running");
    // user text, assistant text, tool_use, tool_result — meta line skipped.
    assert.equal(log.lines.length, 4);
    assert.deepEqual(
      log.lines.map((l) => l.kind),
      ["text", "text", "tool_use", "tool_result"],
    );
    const toolUse = log.lines.find((l) => l.kind === "tool_use");
    assert.equal(toolUse?.tool, "Glob");
    assert.match(toolUse?.text ?? "", /\*\*\/\*\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LogStore builds an event timeline (Copilot has no transcript files)", async () => {
  const store = new LogStore();
  const id = (a: string): string => a; // identity resolver
  store.recordEvent(
    {
      kind: "agent.start",
      runId: "r1",
      agentId: "cp-agent",
      instanceId: "i1",
      ts: 1,
    },
    id,
  );
  store.recordEvent(
    {
      kind: "tool.use",
      runId: "r1",
      agentId: "cp-agent",
      instanceId: "i1",
      tool: "read_file",
      phase: "pre",
      ts: 2,
    },
    id,
  );
  store.recordEvent(
    {
      kind: "agent.stop",
      runId: "r1",
      agentId: "cp-agent",
      instanceId: "i1",
      status: "done",
      ts: 3,
    },
    id,
  );

  const log = await store.buildLog(
    "cp-agent",
    "Copilot Agent",
    { status: "done", instanceCount: 0, runIds: [] },
    "copilot",
  );
  assert.equal(log.sourceLabel, "event timeline");
  assert.equal(log.lines.length, 3);
  assert.equal(log.lines[1].kind, "tool_use");
  assert.equal(log.lines[1].tool, "read_file");
});

test("Copilot nodes never fall back to the Claude session log", async () => {
  const store = new LogStore();
  store.setSessionLog("/some/claude/session.jsonl");
  const log = await store.buildLog("cp", "CP", undefined, "copilot");
  assert.equal(log.source, undefined);
  assert.match(log.note ?? "", /Copilot/);
});

test("LogStore falls back to the session log and notes missing sources", async () => {
  const store = new LogStore();
  const empty = await store.buildLog("x", "X", undefined);
  assert.equal(empty.lines.length, 0);
  assert.ok(empty.note && empty.note.length > 0);

  const dir = mkdtempSync(join(tmpdir(), "af-log-"));
  const session = join(dir, "session.jsonl");
  try {
    writeFileSync(
      session,
      jline({ type: "user", message: { content: "hi" } }) + "\n",
    );
    store.setSessionLog(session);
    const log = await store.buildLog("x", "X", undefined);
    assert.equal(log.sourceLabel, "session log");
    assert.equal(log.source, session);
    assert.equal(log.lines.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
