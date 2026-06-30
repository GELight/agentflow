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
import { ClaudeSessionInterpreter } from "./claudeSession";

export interface ClaudeTailerOptions {
  /** Absolute workspace root; maps to the encoded Claude project directory. */
  workspaceRoot: string;
  /** Called whenever new events are derived from the session stream. */
  onEvents: (events: AgentFlowEvent[]) => void;
  /** Override the Claude projects root (defaults to `~/.claude/projects`). */
  projectsDir?: string;
  /** Poll interval in ms (default 700). */
  intervalMs?: number;
  /** Settle a run after this many ms without new lines (default 20000). */
  idleMs?: number;
  /** Optional log sink. */
  log?: (message: string) => void;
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
