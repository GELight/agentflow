/**
 * Maps topology node ids to the harness log **file** that backs them and parses
 * a file into a readable {@link NodeLog} for the "Harness Log" sidebar.
 *
 * Sources are registered by the Claude session tailer:
 *  - `setSource(nodeId, file)` — a subagent's dedicated transcript
 *    (`<sessionId>/subagents/agent-*.jsonl`), correlated by prompt match.
 *  - `setSessionLog(file)` — the active main session file, used as a fallback
 *    for nodes without a dedicated transcript (e.g. the root orchestrator).
 *
 * The only IO is reading the (small) JSONL file on demand; everything else is
 * in-memory, so this stays cheap to poll.
 */
import * as fsp from "fs/promises";
import {
  AgentFlowEvent,
  LogLine,
  NodeEcosystem,
  NodeLog,
  RuntimeState,
} from "../shared/protocol";

export type LogStoreListener = (nodeId: string) => void;

/** Resolves an event `agentId` to a topology node id. */
export type NodeIdResolver = (agentId: string) => string;

/** Max rendered lines kept for a node (newest kept). */
const MAX_LINES = 250;
/** Max bytes read from the tail of a log file. */
const MAX_BYTES = 512 * 1024;

interface RawBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  content?: unknown;
  is_error?: boolean;
}

interface RawLine {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  timestamp?: string;
  message?: { role?: string; content?: RawBlock[] | string };
}

function truncate(text: string, max: number): string {
  const t = text.replace(/\s+$/g, "");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function resultText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content) {
      if (
        b &&
        typeof b === "object" &&
        typeof (b as RawBlock).text === "string"
      ) {
        parts.push((b as RawBlock).text as string);
      }
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  return "";
}

function briefInput(input: Record<string, unknown> | undefined): string {
  if (!input) {
    return "";
  }
  for (const key of [
    "description",
    "command",
    "prompt",
    "query",
    "pattern",
    "path",
    "file_path",
  ]) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) {
      return v;
    }
  }
  try {
    return JSON.stringify(input);
  } catch {
    return "";
  }
}

/** Map one parsed JSONL object to zero or more rendered log lines. */
function lineToLogLines(obj: RawLine): LogLine[] {
  if (obj.isMeta) {
    return [];
  }
  const type = obj.type;
  if (type !== "user" && type !== "assistant") {
    return [];
  }
  const ts = obj.timestamp ? Date.parse(obj.timestamp) || undefined : undefined;
  const content = obj.message?.content;
  const out: LogLine[] = [];

  if (typeof content === "string") {
    if (content.trim()) {
      out.push({ role: type, kind: "text", text: content, ts });
    }
    return out;
  }
  if (!Array.isArray(content)) {
    return out;
  }

  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    if (block.type === "text" && block.text?.trim()) {
      out.push({ role: type, kind: "text", text: block.text, ts });
    } else if (block.type === "tool_use") {
      out.push({
        role: "tool",
        kind: "tool_use",
        tool: block.name ?? "tool",
        text: truncate(briefInput(block.input), 400),
        ts,
      });
    } else if (block.type === "tool_result") {
      const text = truncate(resultText(block.content), 600);
      if (text || block.is_error) {
        out.push({
          role: "tool",
          kind: "tool_result",
          text: text || "(no output)",
          isError: !!block.is_error,
          ts,
        });
      }
    }
  }
  return out;
}

async function parseLogFile(file: string): Promise<LogLine[]> {
  let text: string;
  try {
    const stat = await fsp.stat(file);
    if (stat.size > MAX_BYTES) {
      const fd = await fsp.open(file, "r");
      try {
        const start = stat.size - MAX_BYTES;
        const buf = Buffer.alloc(MAX_BYTES);
        await fd.read(buf, 0, MAX_BYTES, start);
        // Drop a leading partial line.
        const str = buf.toString("utf8");
        text = str.slice(str.indexOf("\n") + 1);
      } finally {
        await fd.close();
      }
    } else {
      text = await fsp.readFile(file, "utf8");
    }
  } catch {
    return [];
  }

  const lines: LogLine[] = [];
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    let obj: RawLine;
    try {
      obj = JSON.parse(trimmed) as RawLine;
    } catch {
      continue;
    }
    lines.push(...lineToLogLines(obj));
  }
  return lines.length > MAX_LINES
    ? lines.slice(lines.length - MAX_LINES)
    : lines;
}

export class LogStore {
  private readonly sources = new Map<string, string>();
  private sessionFile: string | undefined;
  /** Per-node synthetic timeline built from runtime events (harness-agnostic). */
  private readonly timelines = new Map<string, LogLine[]>();
  private readonly listeners = new Set<LogStoreListener>();

  onDidChange(listener: LogStoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Record a runtime event into the affected node's timeline. This is the only
   * log source available for Copilot (whose CLI writes no transcript files) and
   * a node-specific fallback for Claude before a transcript is correlated.
   */
  recordEvent(event: AgentFlowEvent, resolve: NodeIdResolver): void {
    let nodeId: string | undefined;
    let line: LogLine | undefined;
    switch (event.kind) {
      case "run.start":
        if (event.rootAgent) {
          nodeId = resolve(event.rootAgent);
          line = {
            role: "system",
            kind: "meta",
            text: "▶ run started",
            ts: event.ts,
          };
        }
        break;
      case "agent.start":
        nodeId = resolve(event.agentId);
        line = {
          role: "system",
          kind: "meta",
          text: "▶ agent started",
          ts: event.ts,
        };
        break;
      case "tool.use":
        if (event.phase === "pre") {
          nodeId = resolve(event.agentId);
          line = {
            role: "tool",
            kind: "tool_use",
            tool: event.tool,
            text: "",
            ts: event.ts,
          };
        }
        break;
      case "agent.stop":
        nodeId = resolve(event.agentId);
        line = {
          role: "system",
          kind: "meta",
          text: `■ finished — ${event.status}`,
          isError: event.status === "error",
          ts: event.ts,
        };
        break;
      case "run.stop":
        break;
    }
    if (!nodeId || !line) {
      return;
    }
    const list = this.timelines.get(nodeId) ?? [];
    list.push(line);
    if (list.length > MAX_LINES) {
      list.splice(0, list.length - MAX_LINES);
    }
    this.timelines.set(nodeId, list);
    this.emit(nodeId);
  }

  /** Register a node's dedicated transcript file. */
  setSource(nodeId: string, file: string): void {
    if (this.sources.get(nodeId) === file) {
      return;
    }
    this.sources.set(nodeId, file);
    this.emit(nodeId);
  }

  /** Register the active session file (fallback for nodes without a transcript). */
  setSessionLog(file: string): void {
    if (this.sessionFile === file) {
      return;
    }
    this.sessionFile = file;
    // Affects every node that falls back to the session log.
    this.emit("*");
  }

  /** The file currently backing a node (its transcript, else the session log). */
  sourceFor(nodeId: string): string | undefined {
    return this.sources.get(nodeId) ?? this.sessionFile;
  }

  hasDedicatedSource(nodeId: string): boolean {
    return this.sources.has(nodeId);
  }

  async buildLog(
    nodeId: string,
    label: string,
    runtime: RuntimeState | undefined,
    ecosystem?: NodeEcosystem,
  ): Promise<NodeLog> {
    const status = runtime?.status ?? "idle";
    const instanceCount = runtime?.instanceCount ?? 0;
    const base = { nodeId, label, status, instanceCount };

    // 1) Claude subagent transcript — richest, node-specific.
    const dedicated = this.sources.get(nodeId);
    if (dedicated) {
      const lines = await parseLogFile(dedicated);
      return {
        ...base,
        source: dedicated,
        sourceLabel: "subagent transcript",
        lines,
        note:
          lines.length === 0
            ? "The transcript is empty or has no readable messages yet."
            : undefined,
      };
    }

    // 2) Event timeline — node-specific; the only source for Copilot.
    const timeline = this.timelines.get(nodeId);
    if (timeline && timeline.length > 0) {
      return {
        ...base,
        sourceLabel: "event timeline",
        lines: [...timeline],
      };
    }

    // 3) Claude session log — whole conversation; never for Copilot nodes
    //    (the tailed session file belongs to Claude Code).
    if (this.sessionFile && ecosystem !== "copilot") {
      const lines = await parseLogFile(this.sessionFile);
      return {
        ...base,
        source: this.sessionFile,
        sourceLabel: "session log",
        lines,
        note:
          lines.length === 0
            ? "The log file is empty or has no readable messages yet."
            : undefined,
      };
    }

    // 4) Nothing yet.
    return {
      ...base,
      lines: [],
      note:
        ecosystem === "copilot"
          ? "No Copilot activity captured for this agent yet. Install Copilot MCP instrumentation and run an agent."
          : "No session log captured yet. Run `claude` in this workspace and trigger this agent.",
    };
  }

  private emit(nodeId: string): void {
    for (const listener of this.listeners) {
      listener(nodeId);
    }
  }
}
