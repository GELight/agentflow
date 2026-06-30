import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { EventServer } from "../src/core/eventServer";
import { GraphState, createTopologyResolver } from "../src/core/graphState";
import { AgentFlowEvent, GraphNode } from "../src/shared/protocol";

const MCP_SERVER = join(process.cwd(), "dist", "mcp-server.js");

function node(id: string): GraphNode {
  return {
    id,
    label: id,
    kind: "agent",
    ecosystem: "copilot",
    declaredChildren: [],
    skills: [],
    userInvocable: true,
    modes: [],
    filePath: `<virtual>/${id}.md`,
    source: "<virtual>",
  };
}

function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  return { ...env, ...extra };
}

function waitFor(
  state: GraphState,
  predicate: (snap: ReturnType<GraphState["snapshot"]>) => boolean,
  ms = 5000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (predicate(state.snapshot())) return resolve();
    const timer = setTimeout(() => {
      stop();
      reject(new Error("timed out waiting for state"));
    }, ms);
    const stop = state.onDidChange((snap) => {
      if (predicate(snap)) {
        clearTimeout(timer);
        stop();
        resolve();
      }
    });
  });
}

test("bundled MCP server reports report_* tools end-to-end", { timeout: 20000 }, async () => {
  assert.ok(existsSync(MCP_SERVER), `expected ${MCP_SERVER} to be built before tests run`);

  const state = new GraphState();
  state.setNodeResolver(createTopologyResolver([node("alpha")]));
  const server = new EventServer((e: AgentFlowEvent) => state.applyEvent(e));
  const info = await server.start(0);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER],
    env: childEnv({
      AGENTFLOW_PORT: String(info.port),
      AGENTFLOW_TOKEN: info.token,
      AGENTFLOW_HARNESS: "copilot",
    }),
  });
  const client = new Client({ name: "agentflow-test", version: "0.0.1" });

  try {
    await client.connect(transport);

    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "report_agent_start",
      "report_agent_stop",
      "report_run_start",
      "report_run_stop",
      "report_tool_use",
    ]);

    await client.callTool({
      name: "report_run_start",
      arguments: { runId: "e2e", rootAgent: "alpha" },
    });
    await waitFor(state, (s) => s.alpha?.status === "running");
    assert.equal(state.snapshot().alpha.instanceCount, 1);

    await client.callTool({
      name: "report_run_stop",
      arguments: { runId: "e2e", status: "done" },
    });
    await waitFor(state, (s) => s.alpha?.status === "done");
  } finally {
    await client.close().catch(() => undefined);
    await server.dispose();
  }
});
