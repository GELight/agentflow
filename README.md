# AgentFlow

A standalone VS Code extension that visualizes AI agent / subagent orchestration as a
live **node-flow graph** in the editor area. Nodes show live status (idle / running /
done / error / waiting) and an instance counter for the current prompt. **Modes** filter
the graph; a **layer switch** toggles between the Copilot and Claude Code ecosystems.

Observability never intercepts model APIs. Two complementary paths feed live status:
**passive session tailing** (zero-config, Claude Code) and **cooperative instrumentation**
(Claude Code hooks + a bundled MCP server).

## Topology sources

Agents and skills are auto-discovered from:

- **Copilot agents:** `.github/agents/*.agent.md` (workspace)
- **Claude subagents:** `.claude/agents/*.md` (workspace)
- **Skills:** `*/SKILL.md` under `.claude/skills`, `.copilot/skills`, `.agents/skills`
  in both the workspace and the user home directory, plus any extra roots configured via
  `agentflow.skillRoots`.

## Development

```bash
npm install
npm run build      # bundle extension + webview + MCP server with esbuild
npm run watch      # incremental rebuilds
npm run check      # type-check (tsc --noEmit)
npm run lint       # eslint
npm test           # node:test suite (core, event server, instrumentation, MCP e2e)
```

Press <kbd>F5</kbd> to launch the Extension Development Host (configured to open the
sibling `../dsa` workspace as the observed project).

## Using AgentFlow

### Build & install in your VS Code

1. **Build the bundles:**

   ```bash
   npm install
   npm run build
   ```

2. **Package a `.vsix`:**

   ```bash
   npm run package        # → agentflow-0.0.1.vsix
   ```

3. **Install the `.vsix` into VS Code** — either:
   - **UI:** open the **Extensions** view → `···` (top-right) → **Install from VSIX…** →
     pick `agentflow-0.0.1.vsix`, then **Reload Window**; or
   - **CLI:**

     ```bash
     code --install-extension agentflow-0.0.1.vsix
     ```

4. Open the workspace you want to observe (the one containing `.github/agents` /
   `.claude/agents`). AgentFlow activates automatically and adds the **AgentFlow**
   container to the Activity Bar.

> Prefer to iterate without packaging? Just press <kbd>F5</kbd> from this repo to run the
> extension in a development host.

### First run

- Open the graph with **AgentFlow: Open Graph** (or the icon on the **Agents & Skills**
  view title). The graph builds automatically from your agent files.
- Use the **Mode** and **Layer** switchers in the graph toolbar (or the
  `AgentFlow: Switch Mode` / `Switch Layer` commands) to filter the topology.
- **AgentFlow: Setup Layout** opens the graph on the left and the **Copilot CLI** /
  **Claude Code** harness terminals as editor tabs on the right.

### Live status (zero-config: Claude Code session tailing)

The quickest way to see nodes light up in a **real run** — no hooks, no MCP, no agent
cooperation. Claude Code writes one JSON object per line to
`~/.claude/projects/<encoded-workspace>/<sessionId>.jsonl`, recording every subagent
spawn and tool call. AgentFlow passively tails that file and derives events:

- a `tool_use` block named `Agent`/`Task` ⇒ the subagent node goes **running**
  (the unique `tool_use` id is used as the instance id, so parallel and nested
  subagents are counted correctly);
- the matching `tool_result` ⇒ the node settles **done** / **error**;
- the subagent's `subagent_type` is matched to the topology node by id / slug / label,
  so a `mlinz-review-text` subagent lights the `mlinz-review-text` node.

Enabled by default (`agentflow.tail.claudeCode`). Only activity **after** the extension
activates is shown — historical sessions are skipped. Run any `claude` command (or a
headless `claude -p "…"`) in the workspace and the nodes light up. Use **AgentFlow: Open
Claude Session Folder** to reveal the directory being tailed.

> Copilot CLI keeps only infra logs (no subagent trace), so tailing is Claude-Code
> specific. For Copilot runs, use the cooperative MCP reporting below.

### Live status (cooperative instrumentation)

Nodes only light up once a harness reports events to the local event server. Run
**AgentFlow: Install Instrumentation** and pick one or both:

- **Claude Code hooks** — backs up `.claude/settings.json`, then registers hooks
  (`UserPromptSubmit → run.start`, `PreToolUse(Task) → agent.start`,
  `SubagentStop → agent.stop`, `Stop → run.stop`) that POST to the event server. A
  generated `node` script under `.agentflow/` carries the loopback port + token.
- **Copilot MCP reporting** — registers the bundled `agentflow` MCP server exposing
  `report_run_start` / `report_agent_start` / `report_agent_stop` / `report_tool_use` /
  `report_run_stop`. On modern VS Code the server is registered automatically; the
  install command additionally writes a `.vscode/mcp.json` fallback and a reporting
  snippet under `.agentflow/`.

Generated instrumentation is refreshed on every activation so the (possibly random) port
and the session token stay valid across restarts. **AgentFlow: Uninstall Instrumentation**
removes the hooks (restoring the settings backup) and the MCP config.

### Commands

| Command                                               | Description                                         |
| ----------------------------------------------------- | --------------------------------------------------- |
| `AgentFlow: Open Graph`                               | Open the node-flow graph in the editor area.        |
| `AgentFlow: Refresh Topology`                         | Re-scan agent/skill files.                          |
| `AgentFlow: Switch Mode`                              | Filter the graph to a mode's subtree.               |
| `AgentFlow: Switch Layer (Copilot/Claude)`            | Toggle the ecosystem layer.                         |
| `AgentFlow: Setup Layout (Graph + Harness Terminals)` | Graph left, CLI terminals right.                    |
| `AgentFlow: Install Instrumentation`                  | Install Claude hooks and/or Copilot MCP reporting.  |
| `AgentFlow: Uninstall Instrumentation`                | Remove the instrumentation.                         |
| `AgentFlow: Open Claude Session Folder`               | Reveal the tailed `~/.claude/projects/<ws>` folder. |
| `AgentFlow: Simulate Run (demo)`                      | Drive a demo event sequence through the graph.      |

### Settings

| Setting                            | Default   | Description                                                                             |
| ---------------------------------- | --------- | --------------------------------------------------------------------------------------- |
| `agentflow.skillRoots`             | `[]`      | Extra directories to scan for `SKILL.md`.                                               |
| `agentflow.tail.claudeCode`        | `true`    | Passively tail Claude Code session logs to light up nodes during real runs (no hooks).  |
| `agentflow.eventServer.port`       | `0`       | Loopback event-server port (`0` = random). Set a fixed port for stable instrumentation. |
| `agentflow.harness.copilotCommand` | `copilot` | Command auto-typed into the Copilot harness terminal (empty = none).                    |
| `agentflow.harness.claudeCommand`  | `claude`  | Command auto-typed into the Claude Code harness terminal (empty = none).                |

## Security

- The event server binds **`127.0.0.1` only**, uses a **random port** and a per-session
  **shared-secret token**; non-loopback requests are rejected.
- The webview uses a strict CSP + nonce and loads no remote content.
- Installing Claude hooks backs up `.claude/settings.json` first; uninstall restores it.
- Generated instrumentation (`.agentflow/`, `.vscode/mcp.json`) embeds the session token
  and is git-ignored by default — do not commit it.

## Status

Implements **P0–P4**: scaffold, topology + graph, the harness-agnostic event core
(loopback HTTP+WS server + runtime graph state), the Copilot MCP adapter (bundled
`report_*` server + registration), and the Claude Code hooks adapter, plus harness
terminals and the layout command. **P5 (in progress):** zero-config Claude Code session
tailing is implemented; run history and theming polish remain. See `PLAN.md` in the
repository for details.
