/**
 * Bundled MCP stdio server. VS Code (or any MCP client) spawns this process and
 * the model calls the `report_*` tools, which POST AgentFlowEvents to the local
 * event server. Connection details arrive via environment variables set during
 * registration:
 *
 *   AGENTFLOW_PORT     loopback event-server port
 *   AGENTFLOW_TOKEN    shared secret
 *   AGENTFLOW_HARNESS  ecosystem label (defaults to "copilot")
 *
 * This file is bundled separately (dist/mcp-server.js) and never imports vscode.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Ecosystem } from "../shared/protocol";
import { ReportTool, postEvent, toEvent } from "./events";

const PORT = Number(process.env.AGENTFLOW_PORT ?? "0");
const TOKEN = process.env.AGENTFLOW_TOKEN ?? "";
const HARNESS: Ecosystem =
  process.env.AGENTFLOW_HARNESS === "claude" ? "claude" : "copilot";

const ok = { content: [{ type: "text" as const, text: "ok" }] };

async function report(
  tool: ReportTool,
  args: Record<string, unknown>,
): Promise<typeof ok> {
  try {
    await postEvent(PORT, TOKEN, toEvent(tool, args, HARNESS, Date.now()));
  } catch {
    // Telemetry is best-effort; never fail the agent's turn on a report error.
  }
  return ok;
}

const server = new McpServer({ name: "agentflow-reporter", version: "0.0.1" });

server.registerTool(
  "report_run_start",
  {
    title: "Report run start",
    description:
      "Signal the start of a top-level run (one user prompt). Call once at the very beginning of orchestration.",
    inputSchema: {
      runId: z.string().describe("Stable id for this run/prompt."),
      rootAgent: z.string().optional().describe("Id of the root/orchestrator agent."),
      mode: z.string().optional().describe("Active mode id, if any."),
    },
  },
  (args) => report("report_run_start", args),
);

server.registerTool(
  "report_agent_start",
  {
    title: "Report agent start",
    description:
      "Signal that a (sub)agent instance started. Call when you spawn or begin an agent.",
    inputSchema: {
      runId: z.string(),
      agentId: z.string().describe("Agent id (file slug / name)."),
      instanceId: z.string().describe("Unique id for this instance within the run."),
      parentId: z.string().optional().describe("Id of the spawning agent."),
    },
  },
  (args) => report("report_agent_start", args),
);

server.registerTool(
  "report_agent_stop",
  {
    title: "Report agent stop",
    description: "Signal that a (sub)agent instance finished.",
    inputSchema: {
      runId: z.string(),
      agentId: z.string(),
      instanceId: z.string(),
      status: z.enum(["done", "error"]).optional(),
    },
  },
  (args) => report("report_agent_stop", args),
);

server.registerTool(
  "report_tool_use",
  {
    title: "Report tool use",
    description:
      "Signal that an agent instance is about to use (phase=pre) or finished using (phase=post) a tool.",
    inputSchema: {
      runId: z.string(),
      agentId: z.string(),
      instanceId: z.string(),
      tool: z.string(),
      phase: z.enum(["pre", "post"]),
    },
  },
  (args) => report("report_tool_use", args),
);

server.registerTool(
  "report_run_stop",
  {
    title: "Report run stop",
    description: "Signal that the top-level run finished.",
    inputSchema: {
      runId: z.string(),
      status: z.enum(["done", "error"]).optional(),
    },
  },
  (args) => report("report_run_stop", args),
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[agentflow-mcp] fatal", err);
  process.exit(1);
});
