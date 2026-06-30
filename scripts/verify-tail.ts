/**
 * Replays a real Claude Code session JSONL file through the passive-tailing
 * interpreter and prints the derived AgentFlow events. Useful to validate the
 * parser against actual runs:
 *
 *   npm run verify:tail -- "C:\\Users\\me\\.claude\\projects\\<enc>\\<sid>.jsonl"
 */
import * as fs from "fs";
import { interpretLines } from "../src/harness/claudeSession";
import { AgentFlowEvent } from "../src/shared/protocol";

const file = process.argv[2];
if (!file) {
  console.error('usage: npm run verify:tail -- "<path-to-session.jsonl>"');
  process.exit(2);
}

const lines = fs
  .readFileSync(file, "utf8")
  .split(/\r?\n/)
  .filter((l) => l.trim().length > 0);

const events = interpretLines(lines);

const counts: Record<string, number> = {};
for (const e of events) {
  counts[e.kind] = (counts[e.kind] ?? 0) + 1;
}

const bySubagent: Record<string, number> = {};
for (const e of events) {
  if (e.kind === "agent.start") {
    const id = (e as Extract<AgentFlowEvent, { kind: "agent.start" }>).agentId;
    bySubagent[id] = (bySubagent[id] ?? 0) + 1;
  }
}

console.log(`Parsed ${lines.length} lines from\n  ${file}\n`);
console.log("Event counts:", counts);
console.log("Subagents spawned:", bySubagent);
console.log("\nFirst events:");
for (const e of events.slice(0, 30)) {
  console.log("  ", e.kind.padEnd(11), JSON.stringify(e));
}
