# AgentFlow — Development & Implementation Notes

> Internal working document (kept by the AI assistant). Captures **what the
> extension is, what it must do, and how the moving parts fit together** so any
> future session can pick up work without re-reading the whole tree. For the
> phased build history see `PLAN.md`; for end-user docs see `README.md`.

## 1. What this project is

**AgentFlow** is a standalone VS Code extension that visualizes AI
agent/subagent orchestration as a **live node-flow graph** inside the editor.
It observes two harness ecosystems — **GitHub Copilot CLI** and **Claude Code** —
and lights up nodes as agents actually run.

The hard rule: **observability is non-invasive**. AgentFlow never proxies or
intercepts model APIs. Live status comes from two cooperative/passive channels
only:

- **Passive session tailing** (zero-config, Claude Code): tail the JSONL the
  harness already writes and derive events from it.
- **Cooperative instrumentation**: Claude Code hooks + a bundled MCP server that
  POST events to a loopback event server.

## 2. What it should do (capability checklist)

- **Auto-discover topology** from agent/skill files:
  - Copilot agents: `.github/agents/*.agent.md`
  - Claude subagents: `.claude/agents/*.md`
  - Skills: `*/SKILL.md` under `.claude/skills`, `.copilot/skills`,
    `.agents/skills` (workspace + home) plus `agentflow.skillRoots`.
- **Render a directed graph** (React Flow + elkjs auto-layout) in a webview
  editor panel, with a **mode** filter and a **layer** (Copilot/Claude) switch.
- **Show live per-node status**: `idle | running | done | error | waiting`.
- **Mark in-progress agents and their connector lines** clearly while running.
- **Show how many instances** of an agent are currently running (`×N`).
- **Open a node's live harness log** from a button on the node, into a sidebar
  view that re-targets when another node is selected.
- **Harness terminals + layout**: open Copilot/Claude CLIs as editor terminals
  (`Setup Layout`).
- **Install/uninstall instrumentation** (Claude hooks, Copilot MCP) safely with
  settings backup/restore.
- Stay **secure**: loopback-only event server, random port, shared-secret token,
  strict webview CSP + nonce.

## 3. Architecture map

```
Harnesses ──▶ event sources ──▶ GraphState ──▶ views
              (1) Claude JSONL tailer (passive)        ├─ GraphPanel (webview graph)
              (2) Claude hooks ─┐                       ├─ AgentTreeView (sidebar tree)
              (3) Copilot MCP  ─┴▶ EventServer (loopback)├─ StatusBar
                                                         └─ LogView (sidebar webview)
```

- `src/shared/protocol.ts` — dependency-free shared types: `GraphNode`,
  `GraphEdge`, `RuntimeState`, the `AgentFlowEvent` union, and the
  webview/log-view message unions. Imported by extension host, webview, and MCP.
- `src/core/topology.ts` — parse agent/skill frontmatter → nodes + edges +
  derived modes. Backed by a `FileSystemWatcher`.
- `src/core/graphState.ts` — applies `AgentFlowEvent`s into per-node
  `RuntimeState` (`status`, `instanceCount`, `currentTool`, `runIds`). Pure,
  no `vscode`. `instanceCount` = active instances of a node within running runs.
- `src/core/eventServer.ts` — loopback HTTP+WS ingress for cooperative events.
- `src/core/logStore.ts` — maps node id → the harness log **file** that backs it
  (subagent transcript, or the session file as fallback) and parses a file into
  a readable `NodeLog`. Pure-ish (fs read only).
- `src/harness/claudeSession.ts` — pure JSONL→event interpreter. Also records a
  `prompt → {agentId,instanceId}` index so subagent transcript files can be
  correlated back to a node.
- `src/harness/claudeTailer.ts` — fs polling layer: tails main session files and
  the `<sessionId>/subagents/*.jsonl` files; feeds events to `GraphState` and log
  sources to `LogStore`.
- `src/views/graphPanel.ts` — the graph webview panel (editor area).
- `src/views/logView.ts` — the **Harness Log** sidebar webview view.
- `src/views/agentTreeView.ts`, `src/views/statusBar.ts` — sidebar tree + ampel.
- `webview/` — React app: `FlowCanvas.tsx`, `nodes/AgentNode.tsx`,
  `ModeSwitcher.tsx`, `styles.css`.

## 4. Claude Code session log layout (verified)

`~/.claude/projects/<encoded-workspace>/`

- `<sessionId>.jsonl` — the main conversation. One JSON object per line.
  - assistant line → `tool_use` block named `Agent`/`Task` ⇒ subagent spawn.
    `input.subagent_type` = the node; `input.prompt` = the subagent prompt; the
    block `id` (a `toolu_…` id) is the unique instance id.
  - user line → `tool_result` with matching `tool_use_id` ⇒ subagent finished
    (`is_error` → error).
- `<sessionId>/subagents/agent-<hex>.jsonl` — **per-subagent transcript**
  (this CC version). Its first `user` message is the **verbatim** parent prompt,
  which is how we map a transcript file back to a node (prompt-prefix match).

Instance correlation is exact because the `tool_use` id is reused as the
`tool_use_id` of the result; parallel/nested subagents count correctly.

## 5. Feature: in-progress highlighting (nodes + edges)

- Running node: full-card treatment (glow box-shadow + border + tinted bg) on
  top of the existing pulsing status dot and colored left rail — so activity
  reads at a glance, not just from a 4px rail.
- Edges: an edge is **active** when _either_ endpoint is `running` (not only the
  source — in passive tailing the subagent lights as the edge **target**). Active
  edges animate and switch to the running color.

## 6. Feature: instance counter

`RuntimeState.instanceCount` is already maintained by `GraphState`. The node now
renders the `×N` badge whenever there is ≥1 active instance (previously only >1),
so a single running instance is also visible.

## 7. Feature: per-node harness log sidebar

- A second view in the AgentFlow activity-bar container: **Harness Log**
  (`agentflow.logView`, a `WebviewView`).
- Each node header has a **log button**; clicking the node body (or the button)
  posts `openLog {nodeId}` → the extension reveals the log view and renders that
  node's transcript. Selecting another node re-targets it.
- `LogStore` resolves the node's source file: its subagent transcript if known,
  else the active session file. The view parses the JSONL into readable lines
  (user/assistant text, tool calls, tool results) and shows the latest ~250.
- **Live updates**: graph events don't fire for a subagent's _internal_ tool
  calls, so the view also polls (~1.2s) while visible to stream progress.
- **Limitation**: precise per-instance slicing of the main session for an
  orchestrator is not attempted; orchestrator/unmatched nodes fall back to the
  whole session log. Subagent nodes get their dedicated transcript.

## 8. Build / verify

```bash
npm run check   # tsc --noEmit
npm run lint    # eslint src webview test
npm run build   # esbuild: extension + webview + mcp-server
npm test        # node:test suite
npm run package # vsce → agentflow-0.0.1.vsix
```

esbuild entry points (`esbuild.mjs`): `dist/extension.js`, `dist/webview.js`,
`dist/mcp-server.js`. The log sidebar uses inline webview HTML (no extra bundle).

## 9. Known limitations / non-goals

- Copilot CLI writes only infra logs (no subagent trace) → tailing is
  Claude-Code-specific; Copilot relies on the MCP path.
- No embedding of the Copilot chat view (extension isolation makes it
  impossible), no API interception, no remote/multi-user, no cloud sync.
- Live subagent-internal progress in the log is poll-driven, not event-driven.
