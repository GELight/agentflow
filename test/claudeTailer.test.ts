import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import {
  ClaudeSessionTailer,
  encodeProjectDir,
} from "../src/harness/claudeTailer";
import { AgentFlowEvent } from "../src/shared/protocol";

const SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const WS = "C:\\fake\\workspace";

function jl(obj: Record<string, unknown>): string {
  return JSON.stringify(obj) + "\n";
}

function prompt(): string {
  return jl({
    type: "user",
    sessionId: SID,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: "go" },
  });
}

function spawn(id: string, subagentType: string): string {
  return jl({
    type: "assistant",
    sessionId: SID,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          name: "Agent",
          id,
          input: { subagent_type: subagentType },
        },
      ],
    },
  });
}

function result(id: string): string {
  return jl({
    type: "user",
    sessionId: SID,
    timestamp: "2026-01-01T00:00:05.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, is_error: false }],
    },
  });
}

async function withTailer(
  fn: (ctx: {
    file: string;
    events: AgentFlowEvent[];
    tailer: ClaudeSessionTailer;
  }) => Promise<void>,
): Promise<void> {
  const projectsDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "agentflow-tail-"),
  );
  const targetDir = path.join(projectsDir, encodeProjectDir(WS));
  await fs.mkdir(targetDir, { recursive: true });
  const file = path.join(targetDir, `${SID}.jsonl`);
  const events: AgentFlowEvent[] = [];
  const tailer = new ClaudeSessionTailer({
    workspaceRoot: WS,
    projectsDir,
    onEvents: (evs) => events.push(...evs),
  });
  try {
    await fn({ file, events, tailer });
  } finally {
    tailer.dispose();
    await fs.rm(projectsDir, { recursive: true, force: true });
  }
}

test("tailer skips historical lines and only reports new activity", async () => {
  await withTailer(async ({ file, events, tailer }) => {
    // Historical content that predates start() must be ignored.
    await fs.writeFile(file, prompt() + spawn("toolu_old", "old-agent"));
    await tailer.start();

    // New activity after start() is what should surface.
    await fs.appendFile(file, prompt());
    await fs.appendFile(file, spawn("toolu_new", "mlinz-review-text"));
    await fs.appendFile(file, result("toolu_new"));
    await tailer.pollOnce();

    const kinds = events.map((e) => e.kind);
    assert.deepEqual(kinds, ["run.start", "agent.start", "agent.stop"]);
    const start = events.find((e) => e.kind === "agent.start");
    assert.equal((start as { agentId: string }).agentId, "mlinz-review-text");
  });
});

test("tailer buffers a partial line until its newline arrives", async () => {
  await withTailer(async ({ file, events, tailer }) => {
    await fs.writeFile(file, "");
    await tailer.start();

    const half = prompt().replace(/\n$/, ""); // no trailing newline yet
    await fs.appendFile(file, half);
    await tailer.pollOnce();
    assert.equal(events.length, 0, "incomplete line must not be parsed yet");

    await fs.appendFile(file, "\n"); // complete the line
    await tailer.pollOnce();
    assert.deepEqual(
      events.map((e) => e.kind),
      ["run.start"],
    );
  });
});
