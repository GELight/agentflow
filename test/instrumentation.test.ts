import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mergeClaudeHooks,
  removeClaudeHooks,
  claudeHookScript,
  buildMcpServerEntry,
  mergeMcpJson,
  removeMcpServer,
  installClaudeHooks,
  uninstallClaudeHooks,
  installCopilotMcp,
  uninstallCopilotMcp,
  ClaudeSettings,
} from "../src/core/instrumentation";

const HOOK_CMD = 'node "/ws/.agentflow/agentflow-hook.cjs"';

test("mergeClaudeHooks adds the four hook groups", () => {
  const merged = mergeClaudeHooks({}, HOOK_CMD);
  assert.ok(merged.hooks);
  assert.ok(merged.hooks?.UserPromptSubmit);
  assert.equal(merged.hooks?.PreToolUse?.[0].matcher, "Task");
  assert.ok(merged.hooks?.SubagentStop);
  assert.ok(merged.hooks?.Stop);
});

test("mergeClaudeHooks is idempotent and preserves foreign hooks", () => {
  const existing: ClaudeSettings = {
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "echo other" }] }],
    },
    model: "opus",
  };
  const once = mergeClaudeHooks(existing, HOOK_CMD);
  const twice = mergeClaudeHooks(once, HOOK_CMD);
  // Foreign hook + our hook remain; re-merge does not duplicate ours.
  const stopCmds = twice.hooks?.Stop?.flatMap((g) =>
    g.hooks.map((h) => h.command),
  );
  assert.equal(stopCmds?.filter((c) => c.includes("agentflow-hook")).length, 1);
  assert.ok(stopCmds?.includes("echo other"));
  assert.equal(twice.model, "opus");
});

test("removeClaudeHooks strips only AgentFlow entries", () => {
  const merged = mergeClaudeHooks(
    {
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "echo other" }] }],
      },
    },
    HOOK_CMD,
  );
  const cleaned = removeClaudeHooks(merged);
  assert.equal(cleaned.hooks?.UserPromptSubmit, undefined);
  assert.equal(cleaned.hooks?.Stop?.[0].hooks[0].command, "echo other");
});

test("claudeHookScript embeds the port and token", () => {
  const script = claudeHookScript(54321, "secret-token");
  assert.ok(script.includes("const PORT = 54321;"));
  assert.ok(script.includes('"secret-token"'));
  assert.ok(script.includes("agentflow-hook"));
});

test("mcp.json merge/remove round-trips", () => {
  const entry = buildMcpServerEntry(
    "/ws/dist/mcp-server.js",
    1234,
    "tok",
    "copilot",
  );
  assert.equal(entry.env.AGENTFLOW_PORT, "1234");
  const merged = mergeMcpJson({ servers: { other: entry } }, entry);
  assert.ok(merged.servers?.agentflow);
  assert.ok(merged.servers?.other);
  const removed = removeMcpServer(merged);
  assert.equal(removed.servers?.agentflow, undefined);
  assert.ok(removed.servers?.other);
});

test("removeMcpServer drops the servers key when empty", () => {
  const entry = buildMcpServerEntry("/x", 1, "t", "copilot");
  const removed = removeMcpServer(mergeMcpJson({}, entry));
  assert.equal(removed.servers, undefined);
});

test("install/uninstall Claude hooks round-trips and restores backup", async () => {
  const ws = mkdtempSync(join(tmpdir(), "af-claude-"));
  try {
    // Pre-existing settings with a foreign hook → must be backed up + restored.
    mkdirSync(join(ws, ".claude"), { recursive: true });
    const original = {
      hooks: { Stop: [{ hooks: [{ type: "command", command: "echo keep" }] }] },
    };
    writeFileSync(
      join(ws, ".claude", "settings.json"),
      JSON.stringify(original),
      "utf8",
    );

    await installClaudeHooks(ws, 9000, "tok");
    assert.ok(existsSync(join(ws, ".agentflow", "agentflow-hook.cjs")));
    assert.ok(
      existsSync(join(ws, ".claude", "settings.json.agentflow-backup")),
    );
    const installed = JSON.parse(
      readFileSync(join(ws, ".claude", "settings.json"), "utf8"),
    );
    assert.ok(installed.hooks.UserPromptSubmit);

    await uninstallClaudeHooks(ws);
    const restored = JSON.parse(
      readFileSync(join(ws, ".claude", "settings.json"), "utf8"),
    );
    assert.deepEqual(restored, original);
    assert.ok(!existsSync(join(ws, ".agentflow", "agentflow-hook.cjs")));
    assert.ok(
      !existsSync(join(ws, ".claude", "settings.json.agentflow-backup")),
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("install/uninstall Copilot MCP round-trips", async () => {
  const ws = mkdtempSync(join(tmpdir(), "af-copilot-"));
  try {
    await installCopilotMcp(
      ws,
      "/ws/dist/mcp-server.js",
      9001,
      "tok",
      "copilot",
    );
    const mcp = JSON.parse(
      readFileSync(join(ws, ".vscode", "mcp.json"), "utf8"),
    );
    assert.equal(mcp.servers.agentflow.env.AGENTFLOW_PORT, "9001");
    assert.ok(existsSync(join(ws, ".agentflow", "copilot-reporting.md")));

    await uninstallCopilotMcp(ws);
    // Only our server existed → file removed entirely.
    assert.ok(!existsSync(join(ws, ".vscode", "mcp.json")));
    assert.ok(!existsSync(join(ws, ".agentflow", "copilot-reporting.md")));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
