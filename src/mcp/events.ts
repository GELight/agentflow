/**
 * Pure event mapping + a tiny HTTP poster shared by the bundled MCP server.
 * Kept dependency-free (besides node:http) so the mapping is unit-testable.
 */
import * as http from "http";
import { AgentFlowEvent, Ecosystem, RunStatus } from "../shared/protocol";

export type ReportTool =
  | "report_run_start"
  | "report_agent_start"
  | "report_agent_stop"
  | "report_tool_use"
  | "report_run_stop";

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function optStr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Coerce an arbitrary status into a terminal RunStatus (defaults to done). */
function terminalStatus(value: unknown): RunStatus {
  return value === "error" ? "error" : value === "waiting" ? "waiting" : "done";
}

/**
 * Maps an MCP `report_*` tool call onto an {@link AgentFlowEvent}. Pure: the
 * caller supplies the clock so tests are deterministic.
 */
export function toEvent(
  tool: ReportTool,
  args: Record<string, unknown>,
  harness: Ecosystem,
  now: number,
): AgentFlowEvent {
  const runId = str(args.runId);
  switch (tool) {
    case "report_run_start":
      return {
        kind: "run.start",
        runId,
        harness,
        mode: optStr(args.mode),
        rootAgent: optStr(args.rootAgent),
        ts: now,
      };
    case "report_agent_start":
      return {
        kind: "agent.start",
        runId,
        agentId: str(args.agentId),
        instanceId: str(args.instanceId),
        parentId: optStr(args.parentId),
        ts: now,
      };
    case "report_agent_stop":
      return {
        kind: "agent.stop",
        runId,
        agentId: str(args.agentId),
        instanceId: str(args.instanceId),
        status: terminalStatus(args.status),
        ts: now,
      };
    case "report_tool_use":
      return {
        kind: "tool.use",
        runId,
        agentId: str(args.agentId),
        instanceId: str(args.instanceId),
        tool: str(args.tool),
        phase: args.phase === "post" ? "post" : "pre",
        ts: now,
      };
    case "report_run_stop":
      return {
        kind: "run.stop",
        runId,
        status: terminalStatus(args.status),
        ts: now,
      };
  }
}

/** Fire-and-forget POST to the loopback event server. */
export function postEvent(
  port: number,
  token: string,
  event: AgentFlowEvent,
): Promise<void> {
  const body = JSON.stringify(event);
  return new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/event",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-agentflow-token": token,
        },
      },
      (res) => {
        res.resume();
        res.on("end", resolve);
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
