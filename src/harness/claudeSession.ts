/**
 * Pure, dependency-free interpreter that turns Claude Code session JSONL lines
 * into {@link AgentFlowEvent}s. This is the "passive tailing" adapter: Claude
 * Code writes one JSON object per line to
 * `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`, recording every
 * subagent spawn and tool call. We derive live status from that stream with
 * **zero cooperation** from the model — no hooks, no MCP reporting.
 *
 * Mapping (verified against real session files):
 *  - assistant message → `tool_use` block named `Agent`/`Task` ⇒ `agent.start`
 *    (`agentId` = `input.subagent_type`, `instanceId` = the unique tool_use id).
 *  - user message → `tool_result` block whose `tool_use_id` matches an earlier
 *    subagent spawn ⇒ `agent.stop` (status from `is_error`).
 *  - first time we see a `sessionId` ⇒ `run.start` (harness `claude`).
 *  - idle/end-of-stream ⇒ `run.stop` (+ `agent.stop` for anything still open).
 *
 * Because the `tool_use` id is globally unique and reused as `tool_use_id` in
 * the result, instances correlate exactly — including nested subagents that run
 * on a `isSidechain` branch. No model API is ever touched.
 *
 * Keep this file free of `vscode`/`fs` imports so it stays unit-testable.
 */
import { AgentFlowEvent, RunStatus } from "../shared/protocol";

/** Tool names Claude Code uses to spawn a subagent. */
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);

interface RawBlock {
  type?: string;
  name?: string;
  id?: string;
  input?: { subagent_type?: string; description?: string; prompt?: string };
  tool_use_id?: string;
  is_error?: boolean;
}

/** A subagent spawn, indexed so its dedicated transcript file can be matched. */
export interface SpawnRef {
  agentId: string;
  instanceId: string;
}

/**
 * Normalize a prompt to a stable correlation key. The subagent transcript file's
 * first user message is a verbatim copy of the parent `Task` prompt, so a
 * whitespace-collapsed prefix uniquely (enough) identifies the spawn.
 */
export function normalizePrompt(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 200);
}

interface RawLine {
  type?: string;
  sessionId?: string;
  timestamp?: string;
  message?: { role?: string; content?: RawBlock[] | string };
}

interface OpenAgent {
  runId: string;
  agentId: string;
}

function parseTs(value: string | undefined): number {
  if (value) {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) {
      return t;
    }
  }
  return Date.now();
}

/**
 * Stateful, single-workspace interpreter. Feed it raw JSONL lines in order via
 * {@link ingestLine}; call {@link flushIdle} periodically to settle runs that
 * have gone quiet. The instance is cheap and dependency-free.
 */
export class ClaudeSessionInterpreter {
  private readonly seenRuns = new Set<string>();
  /** tool_use id → the subagent it spawned, so the matching result settles it. */
  private readonly openAgents = new Map<string, OpenAgent>();
  /** runId → last activity timestamp (ms), used for idle settling. */
  private readonly runActivity = new Map<string, number>();
  /**
   * Normalized prompt → the subagent spawn it belongs to. Lets the tailer map a
   * `subagents/agent-*.jsonl` transcript file back to its node/instance.
   */
  readonly spawnsByPrompt = new Map<string, SpawnRef>();

  /**
   * Parse one JSONL line and return any events it produced (possibly empty).
   * `now` is the wall-clock ingest time used for idle settling; it is kept
   * separate from each event's own `ts` (which comes from the line timestamp)
   * so that replaying a file with old timestamps does not settle instantly.
   */
  ingestLine(raw: string, now: number = Date.now()): AgentFlowEvent[] {
    const line = raw.trim();
    if (!line) {
      return [];
    }
    let obj: RawLine;
    try {
      obj = JSON.parse(line) as RawLine;
    } catch {
      return [];
    }
    const runId = obj.sessionId;
    if (!runId) {
      return [];
    }

    const ts = parseTs(obj.timestamp);
    const events: AgentFlowEvent[] = [];

    if (!this.seenRuns.has(runId)) {
      this.seenRuns.add(runId);
      events.push({ kind: "run.start", runId, harness: "claude", ts });
    }
    this.runActivity.set(runId, now);

    const content = obj.message?.content;
    if (!Array.isArray(content)) {
      return events;
    }

    if (obj.type === "assistant") {
      for (const block of content) {
        if (block?.type !== "tool_use" || !block.id) {
          continue;
        }
        if (!SUBAGENT_TOOLS.has(block.name ?? "")) {
          continue;
        }
        const agentId = (block.input?.subagent_type ?? "").trim() || "subagent";
        this.openAgents.set(block.id, { runId, agentId });
        const prompt = block.input?.prompt ?? block.input?.description ?? "";
        if (prompt) {
          this.spawnsByPrompt.set(normalizePrompt(prompt), {
            agentId,
            instanceId: block.id,
          });
        }
        events.push({
          kind: "agent.start",
          runId,
          agentId,
          instanceId: block.id,
          ts,
        });
      }
    } else if (obj.type === "user") {
      for (const block of content) {
        if (block?.type !== "tool_result" || !block.tool_use_id) {
          continue;
        }
        const open = this.openAgents.get(block.tool_use_id);
        if (!open) {
          continue; // a regular tool result, not a subagent completion
        }
        this.openAgents.delete(block.tool_use_id);
        events.push({
          kind: "agent.stop",
          runId: open.runId,
          agentId: open.agentId,
          instanceId: block.tool_use_id,
          status: block.is_error ? "error" : "done",
          ts,
        });
      }
    }

    return events;
  }

  /**
   * Settle any run whose last activity is older than `idleMs`, emitting
   * `agent.stop` for still-open subagents followed by `run.stop`. Pass
   * `idleMs = 0` to settle everything (end-of-stream).
   */
  flushIdle(now: number, idleMs: number): AgentFlowEvent[] {
    const events: AgentFlowEvent[] = [];
    for (const [runId, last] of [...this.runActivity]) {
      if (now - last < idleMs) {
        continue;
      }
      for (const [instanceId, open] of [...this.openAgents]) {
        if (open.runId !== runId) {
          continue;
        }
        this.openAgents.delete(instanceId);
        events.push({
          kind: "agent.stop",
          runId,
          agentId: open.agentId,
          instanceId,
          status: "done" as RunStatus,
          ts: now,
        });
      }
      this.runActivity.delete(runId);
      events.push({ kind: "run.stop", runId, status: "done", ts: now });
    }
    return events;
  }
}

/**
 * Convenience for tests / one-shot parsing: run a whole list of JSONL lines
 * through a fresh interpreter and settle at the end.
 */
export function interpretLines(
  lines: string[],
  now = Date.now(),
): AgentFlowEvent[] {
  const interpreter = new ClaudeSessionInterpreter();
  const events: AgentFlowEvent[] = [];
  for (const line of lines) {
    events.push(...interpreter.ingestLine(line, now));
  }
  events.push(...interpreter.flushIdle(now, 0));
  return events;
}
