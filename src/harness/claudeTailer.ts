/**
 * Filesystem layer for the Claude Code "passive tailing" adapter. Polls the
 * per-workspace session directory
 * (`~/.claude/projects/<encoded-cwd>/*.jsonl`), reads only newly-appended
 * bytes, and feeds complete lines to a {@link ClaudeSessionInterpreter}. On
 * startup it seeks to the end of existing files so historical runs are not
 * replayed — only live activity lights up the graph.
 *
 * Polling (rather than `fs.watch`) keeps this reliable across platforms and
 * editors; the cost is negligible for a handful of small JSONL files.
 */
import * as fsp from "fs/promises";
import * as path from "path";
import * as os from "os";
import { AgentFlowEvent } from "../shared/protocol";
import { ClaudeSessionInterpreter, normalizePrompt } from "./claudeSession";

export interface ClaudeTailerOptions {
  /** Absolute workspace root; maps to the encoded Claude project directory. */
  workspaceRoot: string;
  /** Called whenever new events are derived from the session stream. */
  onEvents: (events: AgentFlowEvent[]) => void;
  /**
   * Called when a subagent's dedicated transcript file is correlated to its
   * spawning agent (`agentId` = the `subagent_type`, to be resolved to a node).
   */
  onSource?: (agentId: string, file: string) => void;
  /** Called with the active main session file (fallback log source). */
  onSessionFile?: (file: string) => void;
  /** Override the Claude projects root (defaults to `~/.claude/projects`). */
  projectsDir?: string;
  /** Poll interval in ms (default 700). */
  intervalMs?: number;
  /** Settle a run after this many ms without new lines (default 20000). */
  idleMs?: number;
  /** Optional log sink. */
  log?: (message: string) => void;
}

interface RawFirstLine {
  type?: string;
  message?: { content?: unknown };
}

/** Read the first user-message text of a (possibly partially-written) file. */
async function readFirstUserPrompt(file: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await fsp.readFile(file, "utf8");
  } catch {
    return undefined;
  }
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    let obj: RawFirstLine;
    try {
      obj = JSON.parse(line) as RawFirstLine;
    } catch {
      // First line may be mid-write; signal "retry later".
      return undefined;
    }
    if (obj.type !== "user") {
      continue;
    }
    const content = obj.message?.content;
    if (typeof content === "string") {
      return content;
    }
    if (Array.isArray(content)) {
      for (const b of content) {
        if (
          b &&
          typeof b === "object" &&
          typeof (b as { text?: unknown }).text === "string"
        ) {
          return (b as { text: string }).text;
        }
      }
    }
  }
  return undefined;
}

/**
 * Claude Code encodes the workspace path into a directory name by replacing
 * every non-alphanumeric character with `-` (e.g.
 * `C:\Users\me\proj` → `C--Users-me-proj`). Verified against real directories.
 */
export function encodeProjectDir(root: string): string {
  return root.replace(/[^a-zA-Z0-9]/g, "-");
}

export function defaultProjectsDir(): string {
  return path.join(os.homedir(), ".claude", "projects");
}

async function readSlice(
  file: string,
  start: number,
  end: number,
): Promise<Buffer> {
  const len = end - start;
  if (len <= 0) {
    return Buffer.alloc(0);
  }
  const fd = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(len);
    await fd.read(buf, 0, len, start);
    return buf;
  } finally {
    await fd.close();
  }
}

export class ClaudeSessionTailer {
  private readonly interpreter = new ClaudeSessionInterpreter();
  private readonly offsets = new Map<string, number>();
  private readonly partials = new Map<string, Buffer>();
  /** Subagent transcript files already correlated to a node. */
  private readonly matchedSubagents = new Set<string>();
  /** Remaining correlation attempts for not-yet-matched subagent files. */
  private readonly subagentAttempts = new Map<string, number>();
  private readonly targetDir: string;
  private readonly intervalMs: number;
  private readonly idleMs: number;
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  private disposed = false;

  constructor(private readonly opts: ClaudeTailerOptions) {
    const projects = opts.projectsDir ?? defaultProjectsDir();
    this.targetDir = path.join(projects, encodeProjectDir(opts.workspaceRoot));
    this.intervalMs = opts.intervalMs ?? 700;
    this.idleMs = opts.idleMs ?? 20000;
  }

  /** The session directory this tailer watches. */
  get directory(): string {
    return this.targetDir;
  }

  /** Seek to end of existing files (skip history), then start polling. */
  async start(): Promise<void> {
    await this.seekToEnd();
    this.opts.log?.(`Tailing Claude Code sessions in ${this.targetDir}`);
    this.timer = setInterval(() => void this.pollOnce(), this.intervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  private async seekToEnd(): Promise<void> {
    for (const full of await this.listSessionFiles()) {
      try {
        this.offsets.set(full, (await fsp.stat(full)).size);
      } catch {
        // ignore unreadable file
      }
    }
  }

  private async listSessionFiles(): Promise<string[]> {
    try {
      const names = await fsp.readdir(this.targetDir);
      return names
        .filter((n) => n.endsWith(".jsonl"))
        .map((n) => path.join(this.targetDir, n));
    } catch {
      return [];
    }
  }

  /** List all `<sessionId>/subagents/agent-*.jsonl` transcript files. */
  private async listSubagentFiles(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await fsp.readdir(this.targetDir);
    } catch {
      return [];
    }
    const files: string[] = [];
    for (const name of entries) {
      const subDir = path.join(this.targetDir, name, "subagents");
      let subNames: string[];
      try {
        subNames = await fsp.readdir(subDir);
      } catch {
        continue;
      }
      for (const sn of subNames) {
        if (sn.endsWith(".jsonl")) {
          files.push(path.join(subDir, sn));
        }
      }
    }
    return files;
  }

  /**
   * Correlate newly-seen subagent transcript files to the spawn that created
   * them (via the verbatim prompt), then publish them as per-node log sources.
   */
  private async scanSubagentFiles(): Promise<void> {
    if (!this.opts.onSource) {
      return;
    }
    for (const file of await this.listSubagentFiles()) {
      if (this.matchedSubagents.has(file)) {
        continue;
      }
      const attempts = this.subagentAttempts.get(file) ?? 0;
      if (attempts > 15) {
        continue; // give up; never matched a spawn (e.g. pre-activation history)
      }
      this.subagentAttempts.set(file, attempts + 1);
      const prompt = await readFirstUserPrompt(file);
      if (!prompt) {
        continue; // file still mid-write; retry next poll
      }
      const match = this.interpreter.spawnsByPrompt.get(
        normalizePrompt(prompt),
      );
      if (match) {
        this.matchedSubagents.add(file);
        this.subagentAttempts.delete(file);
        this.opts.onSource(match.agentId, file);
      }
    }
  }

  /** One poll cycle: read appended bytes, emit derived events, settle idle runs. */
  async pollOnce(): Promise<void> {
    if (this.polling || this.disposed) {
      return;
    }
    this.polling = true;
    try {
      const all: AgentFlowEvent[] = [];
      for (const full of await this.listSessionFiles()) {
        let size = 0;
        try {
          size = (await fsp.stat(full)).size;
        } catch {
          continue;
        }
        const offset = this.offsets.get(full) ?? 0;
        if (size <= offset) {
          if (!this.offsets.has(full)) {
            this.offsets.set(full, size);
          }
          continue;
        }
        // This file has fresh activity → it is the active session log.
        this.opts.onSessionFile?.(full);
        const slice = await readSlice(full, offset, size);
        this.offsets.set(full, size);

        const leftover = this.partials.get(full) ?? Buffer.alloc(0);
        const combined = Buffer.concat([leftover, slice]);
        const nl = combined.lastIndexOf(0x0a);
        if (nl < 0) {
          this.partials.set(full, combined);
          continue;
        }
        this.partials.set(full, combined.subarray(nl + 1));
        const complete = combined.subarray(0, nl).toString("utf8");
        for (const line of complete.split("\n")) {
          const events = this.interpreter.ingestLine(line);
          if (events.length > 0) {
            all.push(...events);
          }
        }
      }

      const idle = this.interpreter.flushIdle(Date.now(), this.idleMs);
      if (idle.length > 0) {
        all.push(...idle);
      }
      if (all.length > 0) {
        this.opts.onEvents(all);
      }
      await this.scanSubagentFiles();
    } finally {
      this.polling = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
