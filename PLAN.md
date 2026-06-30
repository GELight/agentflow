# AgentFlow — VS Code Extension: Implementierungsplan

> Portabler Handoff-Plan. Im neuen Projektfenster genügt: **„Lies PLAN.md und starte mit P0 + P1".**

## Implementierungsstatus

- **P0–P4 erledigt.** Scaffold, Topologie+Graph, harness-agnostischer Event-Core (P2), Copilot-MCP-Adapter (P4) und Claude-Hooks-Adapter (P3) inkl. Harness-Terminals + `setupLayout`. Build/Check/Lint grün; `npm test` = 41 Tests PASS (inkl. MCP-End-to-End + Claude-JSONL-Tailer).
- **Verifiziert:** `npm run verify -- "<dsa-pfad>"` baut die echte Topologie → 15 Nodes (10 Agents + 5 Skills), `mlinz-review` = 7 Subagents (PASS), Modes auto-abgeleitet, Skills aus Projekt- + globalen Wurzeln.
- **P2 verifiziert:** `npm run verify:events` bootet den echten `EventServer` + `GraphState` und prüft 15 Checks (Loopback+Token-Security, run/agent/tool/stop-Lifecycle, Instanz-Zähler ×2, WS-Ingest) → PASS.
- **Tests (`npm test`, node:test):** `graphState`, `eventServer` (HTTP+WS, Security), `instrumentation` (Hook-/MCP-Builder + Temp-Dir Install/Uninstall mit Backup-Restore), `mcpEvents` (Tool→Event-Mapping), `mcpServer.e2e` (spawnt `dist/mcp-server.js`, ruft `report_*` via MCP-SDK-Client, prüft Graph-Update), `claudeSession` (JSONL→Event-Mapping inkl. GraphState-Integration), `claudeTailer` (Temp-Dir-Tailing, History-Skip, Partial-Line-Buffering).
- **Packaging:** `npm run package` → `agentflow-0.0.1.vsix` (~1 MB; nur `dist/` + `media/` + `package.json` + README via `.vscodeignore`). Install via „Install from VSIX…" oder `code --install-extension`.
- **Umgesetzte Abweichungen ggü. Original:** zwei Ökosystem-Layer + multi-root Skills (s. Entscheidungen); reine vscode-freie Mode-Ableitung in `src/core/modeDerivation.ts` (testbar); Node-`id` = Dateiname-Slug, `label` = Frontmatter-`name`; `model` optional. Pure, testbare Instrumentierungs-Builder + dünne fs-Apply-Schicht.
- **P5 (teilweise erledigt):** **passives Claude-Code-JSONL-Tailing implementiert** (`src/harness/claudeSession.ts` Interpreter + `src/harness/claudeTailer.ts` fs-Polling, Setting `agentflow.tail.claudeCode`, Default an) — beleuchtet Nodes in echten `claude`-Läufen **ohne Modell-Kooperation** (kein Hook/MCP nötig). **Live verifiziert:** realer `claude -p` Subagent-Lauf → `agent.start/stop` für den echten Node abgeleitet (`mlinz-review-text` → Node leuchtet). **Offen:** Copilot-CLI liefert nur Infra-Logs (keine Subagent-Spur) → Tailing CC-spezifisch; Run-History/Timeline, Theming-/Error-State-Polish, optionale `repository`/`LICENSE`-Felder fürs Marketplace-Packaging.
- **Entschieden (Vorsession):** (1) Claude-Layer bleibt **topologie-ehrlich** — kein synthetisches Spiegeln; das agentflow-Projekt selbst hat keine Agents (echte liegen in `…/dsa`, plus evtl. globale). Runtime wird per id-Slug gemappt, ein Claude-Run beleuchtet also den vorhandenen Node. (2) Adapter-Reihenfolge: **P4 (Copilot-MCP) zuerst**, dann P3 (Claude-Hooks).
- **Hook-Limitierung (dokumentiert):** CC liefert keine stabile Instanz-Korrelation für `SubagentStop`; Subagents werden per `subagent_type` als 1 Instanz geführt und spätestens durch `run.stop` (Stop) settled. Präzise Pro-Instanz-Zählung kommt über den MCP-Pfad (Agent ruft `report_agent_start/stop` mit expliziten ids).

## TL;DR

Eigenständige VS Code Extension **„AgentFlow"**. Zeigt im Editor-Bereich einen **Node-Flow-Graphen**
der Agents/Subagents inkl. Abhängigkeiten. Nodes zeigen **Live-Status** (idle/running/done/error)
und einen **Instanz-Zähler** für den aktuellen Prompt. **Modes** (Development/Housekeeping/Review/…)
filtern den Graphen. Rechts: **zwei Terminal-Editor-Tabs** (Copilot-CLI + Claude-Code-CLI), beide
voll steuerbar und instrumentierbar. Observability rein **kooperativ** (Claude-Code-Hooks zuerst,
Copilot via gebündeltem MCP-Server) — **kein Eingriff in Modell-APIs**.

## Entscheidungen (abgestimmt)

1. **Zwei umschaltbare Harness-Layer:** Copilot **und** Claude Code als gleichwertige, per Layer-Switch umschaltbare Ökosysteme auf einem harness-agnostischen Event-Core (Copilot via MCP, Claude via Hooks). _(ersetzt „Claude zuerst")_
2. **Instrumentierung:** Auto-Instrumentierung erlaubt (verwaltete CC-Hooks + opt-in MCP-Report-Injektion), mit Uninstall/Backup.
3. **Right-Panel:** Beide Harnesses als CLI-Terminal-Editor-Tabs (volle Kontrolle + Events für beide) statt Copilot-Chat einzubetten (technisch nicht möglich, Extension-Isolation).
4. **Topologie:** Auto-Discovery aus **beiden** Agent-Quellen (`.github/agents` = Copilot, `.claude/agents` = Claude) + Skills aus mehreren Wurzeln (`.claude/skills`, `.copilot/skills`, `.agents/skills` je Workspace **und** Home, plus `agentflow.skillRoots`). Jeder Node trägt `ecosystem`. Modes **auto-abgeleitet** aus `user-invocable` Agents; `.agentflow/modes.json` nur als Override.
5. **MCP-Registrierung:** offizielle `lm.registerMcpServerDefinitionProvider`-API (zukunftssicher) + committete `.vscode/mcp.json` als Fallback.
6. **Korrektur:** `mlinz-housekeeping` ist ein **Skill** (`.claude/skills/`), **kein** Agent — nie Mode-Root.

## Annahmen

- Neues Projekt im Sibling-Ordner: `c:\Users\A1CDFAC\WebstormProjects\agentflow`.
- Beobachtet wird ein Workspace mit Agent-Dateien (Test-Quelle: `c:\Users\A1CDFAC\WebstormProjects\dsa\.github\agents`).
- Copilot-CLI verfügbar; sonst Fallback = best-effort In-Editor-Chat-Layout.

## Tech-Stack

- Extension-Host: **TypeScript**, VS Code Extension API.
- Bundler: **esbuild** (Extension + Webview + MCP-Server).
- Webview-UI: **React 18 + @xyflow/react** (React Flow); Auto-Layout via **elkjs**; VS-Code-Theme-Variablen.
- Event-Server: Node **http + ws** (WebSocket), nur `127.0.0.1`, random Port, Shared-Secret-Token.
- Bundled MCP-Server: Node stdio, **@modelcontextprotocol/sdk**, `report_*`-Tools.
- Frontmatter-Parsing: **gray-matter**.
- State: in-memory `GraphState` + VS Code **Memento** für Mode-Configs.

## Repo-Struktur

```
agentflow/
  package.json            # Manifest: contributes (viewContainer, view, commands, menus), activationEvents
  tsconfig.json, esbuild.mjs, .vscode/launch.json
  src/
    extension.ts          # activate(): verdrahtet alles
    core/eventServer.ts   # HTTP+WS, empfängt Events (Token-gesichert)
    core/graphState.ts    # Runtime-State (status, instanceCount, runIds)
    core/topology.ts      # Parser .agent.md/SKILL.md -> nodes+edges; FileSystemWatcher
    core/modeManager.ts   # .agentflow/modes.json laden, aktiver Mode, Auto-Fallback
    core/instrumentation.ts # CC-Hooks install/uninstall (+settings.json Backup); MCP-Report-Snippet-Injektion
    harness/terminalManager.ts # Copilot-CLI + Claude-Code-CLI als Terminal-Editoren
    harness/layout.ts     # Editor-Gruppen anordnen (Graph links, Harnesses rechts)
    views/graphPanel.ts   # WebviewPanel (Editor-Area)
    views/agentTreeView.ts# Sidebar-TreeView (Modes->Agents, Status-Icons)
    views/statusBar.ts    # Ampel-Summary
    mcp/server.ts         # gebündelter MCP stdio-Server -> POST an eventServer
    shared/protocol.ts    # Event-/Node-Typen (Extension<->Webview<->MCP)
  webview/
    index.tsx, FlowCanvas.tsx, nodes/AgentNode.tsx, ModeSwitcher.tsx, styles.css
  media/ , README.md
```

## Datenmodell (`src/shared/protocol.ts`)

- **Node:** `id`, `label`, `kind` (`orchestrator|agent|skill|tool|harness`), `modes[]`, `model[]`, `tools[]`, `declaredChildren[]`.
- **Runtime:** `status` (`idle|running|done|error|waiting`), `instanceCount`, `currentTool?`, `runIds[]`, `lastEventAt`.
- **Events:**
  - `run.start { runId, harness, mode, rootAgent, ts }`
  - `agent.start { runId, agentId, parentId?, instanceId, ts }`
  - `agent.stop { runId, agentId, instanceId, status, ts }`
  - `tool.use { runId, agentId, instanceId, tool, phase, ts }`
  - `run.stop { runId, status, ts }`
- **Run** = ein Top-Level-User-Prompt. **instanceCount** = aktive Instanzen je Node im Run.

## Event-Quellen

**1) Claude Code Hooks (Phase 2, primär)** — install in `.claude/settings.json`:

- `SessionStart` / `UserPromptSubmit` → `run.start`
- `PreToolUse` (matcher `tool_name == Task`) → `agent.start` (Subagent-Spawn; `instanceCount++`)
- `SubagentStop` → `agent.stop`
- `PreToolUse` / `PostToolUse` (sonst) → `tool.use` des aktiven Agents
- `Stop` → `run.stop`
- Hook-Command: kleines Cross-Platform-Script (Node-Oneliner / PowerShell) liest Hook-JSON von stdin und macht `POST http://127.0.0.1:<port>/event` mit Token.
- Hinweis: **kein separates `SubagentStart`-Event** → Spawn aus `PreToolUse(Task)` ableiten.

**2) Bundled MCP `report_*`-Tools (Phase 4, Copilot + Fallback):**

- `report_run_start` / `report_agent_start` / `report_agent_stop` / `report_tool_use` / `report_run_stop` → POST an Event-Server.
- Registrierung via `.vscode/mcp.json` + `lm.registerMcpServerDefinitionProvider`.
- Agents per injiziertem Snippet angewiesen, `report_agent_start/stop` zu rufen.

**3) Passives Tailing (Phase 5 — CC-JSONL umgesetzt):**

- **Umgesetzt:** CC Session-JSONL (`~/.claude/projects/<encoded-cwd>/*.jsonl`) wird getailt (`ClaudeSessionTailer`, Polling + Byte-Offsets, History wird beim Start übersprungen). `Agent`/`Task`-`tool_use` → `agent.start` (instanceId = `tool_use`-id ⇒ exakte Pro-Instanz- und Nesting-Zählung), passendes `tool_result` → `agent.stop`. Zero-instrumentation, keine Modell-Kooperation; Idle-Settle via Wall-Clock.
- **Copilot:** CLI schreibt nur Infra-Logs (kein Subagent-Trace) → Tailing bleibt CC-spezifisch; Copilot nutzt den MCP-Pfad.

## Topology Auto-Discovery (`src/core/topology.ts`)

- Scan `.github/agents/*.agent.md`: Frontmatter (gray-matter) `name`(=Dateiname), `description`, `model[]`, `tools[]`, `agents[]`(Kinder), `user-invocable`.
- Scan `.claude/skills/*/SKILL.md` + globale Skills: `name`, `description`.
- Gerichteter Graph: orchestrator→Kinder aus `agents:`-Feld. Skills an referenzierende Agents hängen.
- `FileSystemWatcher` → Live-Topologie-Updates.
- **Test-Referenz:** `mlinz-review.agent.md` deklariert 7 Subagents (`mlinz-review-code/-tests/-git/-text/-integration/-cws-mcp/-consolidate`) → idealer Graph-Test.

## Modes (`src/core/modeManager.ts` + `.agentflow/modes.json`)

```json
{
  "modes": [
    { "id": "review", "label": "Review", "roots": ["mlinz-review"] },
    {
      "id": "housekeeping",
      "label": "Housekeeping",
      "roots": ["mlinz-housekeeping", "mlinz-npm-v12-major-update"]
    },
    {
      "id": "development",
      "label": "Development",
      "roots": ["mlinz-showcase"],
      "skills": ["dsa-components", "dsa-design", "dsa-build-your-own"]
    }
  ]
}
```

Ohne Config: Auto-Ableitung (user-invocable Orchestratoren gruppieren). Aktiver Mode filtert Subtree.

> **Hinweis (Realität):** Das obige JSON ist nur ein Beispiel. `mlinz-housekeeping` ist ein **Skill**, kein Agent, und taugt nicht als Root. Default ist die Auto-Ableitung; `.agentflow/modes.json` ist optionaler Override.

## UI / Layout

- **Editor-Hauptgruppe:** WebviewPanel mit React-Flow-Graph. `AgentNode` = Karte mit farbigem Status-Ring (grau idle / blau pulsierend running / grün done / rot error / amber waiting), Instanz-Badge („×3"), Model-Chip, aktuelles Tool. Kanten animiert bei aktivem parent→child. Top-Toolbar: ModeSwitcher, Run-Selector, Legende. Auto-Layout top-down (elkjs).
- **Sidebar (Activity-Bar View-Container „AgentFlow"):** TreeView Modes → Agents → Subagents mit Status-Icon + Instanz. Commands: Setup Layout, Switch Mode, Open Graph, Install/Uninstall Instrumentation.
- **Editor-Gruppe rechts:** zwei Terminal-Editor-Tabs (`TerminalLocation.Editor`): „Copilot" (`copilot` CLI), „Claude Code" (`claude` CLI).
- **Status-Bar:** `🟢2 running · 🟡1 waiting · ⚪4 idle`.

## Layout-Orchestrierung (`src/harness/layout.ts`)

Command `agentflow.setupLayout`: 1) Graph-Webview `ViewColumn.One` 2) rechte Gruppe splitten 3) Copilot-CLI-Terminal als Editor in Gruppe 2 4) Claude-Code-CLI-Terminal als 2. Tab. Geometrie best-effort (VS Code steuert Docking final).

## Phasen

- **P0 — Scaffold:** `yo code` / manuell, esbuild, `package.json` contributes, F5-Debug.
- **P1 — Topology + Graph (statisch):** `topology.ts`, WebviewPanel + React Flow + `AgentNode` + Auto-Layout, ModeSwitcher, TreeView, StatusBar. _Verify: mlinz-review-Graph (7 Subagents)._
- **P2 — Event-Core: ✅ erledigt.** `eventServer.ts` (HTTP+WS, nur `127.0.0.1`, random/Setting-Port, Shared-Secret-Token, Non-Loopback abgewiesen, `POST /event` + WS-Ingest), `graphState.ts` (per-Node `RuntimeState`, Instanz-Zähler je Run, `onDidChange`), Verdrahtung in `extension.ts` (Runtime → GraphPanel `runtime`-Message / TreeView / StatusBar; `agentId`→Node per id-Slug). _Verify: `npm run verify:events` (simulierter POST + WS)._ Die CC-Hooks-Instrumentierung (`instrumentation.ts`) folgt im Claude-Adapter (P3).
- **P3 — Harness-Terminals + Layout:** `terminalManager.ts`, `layout.ts` `setupLayout`.
- **P4 — Copilot via MCP:** `mcp/server.ts` `report_*`, `.vscode/mcp.json` + Provider-Registrierung, Snippet-Injektion (opt-in). _Verify: Copilot-Agent-Run._
- **P5 — Polish:** passives Tailing ✅ (Claude-Code-JSONL umgesetzt), Run-History/Timeline, Settings, Theming, Error-States, `vsce`-Packaging.

## Verifikation

1. F5 → Extension Development Host.
2. P1: Graph baut mlinz-review-Topologie automatisch aus `.agent.md`; Mode-Switch funktioniert.
3. P2: `claude`-Run → Nodes idle→running→done; Instanz-Badge zählt parallele Subagents hoch; WS-Reconnect ok.
4. P3: `setupLayout` öffnet Graph + 2 Harness-Terminal-Tabs.
5. P4: Copilot-Agent-Run → `report_*` → Node-Updates.
6. Build/Lint: `npm run build` (esbuild), `npm run lint` (eslint), `vsce package`.

## Sicherheit

- Event-Server nur `127.0.0.1`, random Port, Token-Header; Non-Loopback abweisen.
- Webview: strikte CSP + nonce, kein Remote-Content.
- `settings.json`-Backup vor Hook-Install; Uninstall-Command stellt Original wieder her.

## Scope

- **Inklusive:** Visualisierung, Live-Status (CC zuerst), Modes, Harness-Terminal-Tabs, Layout-Command, Copilot-MCP-Reporting.
- **Exklusive (v1):** echtes Einbetten der Copilot-Chat-View (technisch unmöglich), API-Interception, Remote/Multi-User, Cloud-Sync, Ändern der Agent-Logik.

## Weitere Überlegungen

1. **Copilot-CLI nicht agentisch genug?** Dann rechte Spalte = best-effort In-Editor-Copilot-Chat statt Terminal-Tab.
2. **CC kennt kein `SubagentStart`** → Spawn aus `PreToolUse(Task)` abgeleitet (minimale Timing-Ungenauigkeit). **Umgesetzt:** zusätzlich passives Session-JSONL-Tailing (`claudeTailer.ts`) für exakte Pro-Instanz-Korrelation ohne Hook/MCP.
3. **Instanz-Semantik:** „Instanzen für aktuellen Prompt" = aktive Instanzen je Node innerhalb eines Runs.

---

## Kickoff-Prompt (zum direkten Start im neuen Fenster)

```text
Baue eine eigenständige VS Code Extension „AgentFlow" (TypeScript + esbuild).
Zweck: Visualisiere AI-Agent/Subagent-Orchestrierung als Node-Flow-Graph in einem
Editor-Tab; Nodes zeigen Live-Status (idle/running/done/error) + Instanz-Zähler je
aktuellem Prompt. Modes (Development/Housekeeping/Review) filtern den Graphen.
Rechts zwei Terminal-Editor-Tabs: Copilot-CLI + Claude-Code-CLI. Observability rein
kooperativ (Claude-Code-Hooks + gebündelter MCP-Server) – KEIN Eingriff in Modell-APIs.

Tech: TS Extension-Host, Webview = React 18 + @xyflow/react (React Flow) + elkjs
Auto-Layout, Event-Server = Node http+ws (nur 127.0.0.1, random Port, Shared-Secret-
Token), Bundled MCP-Server (@modelcontextprotocol/sdk, report_*-Tools), gray-matter.

Topologie automatisch aus *.agent.md-Frontmatter ableiten (Feld agents:=Kinder) und
SKILL.md. Test-Quelle: c:\Users\A1CDFAC\WebstormProjects\dsa\.github\agents
(mlinz-review deklariert 7 Subagents).

Phasen: P0 Scaffold+F5 · P1 Topology+React-Flow-Graph (statisch) · P2 eventServer+
graphState+CC-Hooks (PreToolUse(Task)->agent.start, SubagentStop->agent.stop, WS) ·
P3 Terminal-Tabs (Copilot+Claude-Code als TerminalLocation.Editor)+setupLayout ·
P4 MCP report_*-Tools für Copilot · P5 Polish+vsce.

Sicherheit: Event-Server nur Loopback+Token; Webview CSP+nonce; settings.json-Backup
vor Hook-Install + Uninstall-Command. Starte mit P0 + P1 und verifiziere den Graphen
an den echten mlinz-* Agent-Dateien.
```
