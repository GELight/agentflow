import * as vscode from "vscode";
import { discoverTopology } from "./core/topology";
import { ModeManager } from "./core/modeManager";
import { EventServer } from "./core/eventServer";
import {
  GraphState,
  NodeResolver,
  createTopologyResolver,
} from "./core/graphState";
import { LogStore } from "./core/logStore";
import { AgentTreeProvider } from "./views/agentTreeView";
import { GraphPanel } from "./views/graphPanel";
import { LogViewProvider } from "./views/logView";
import { StatusBar } from "./views/statusBar";
import {
  installClaudeHooks,
  installCopilotMcp,
  uninstallClaudeHooks,
  uninstallCopilotMcp,
} from "./core/instrumentation";
import { setupLayout } from "./harness/layout";
import { ClaudeSessionTailer } from "./harness/claudeTailer";
import {
  AgentFlowEvent,
  LayerSelection,
  RuntimeState,
  Topology,
} from "./shared/protocol";

const EMPTY_TOPOLOGY: Topology = { nodes: [], edges: [], modes: [] };

let currentTopology: Topology = EMPTY_TOPOLOGY;
// Populated by the event server (P2 onwards); empty for the static graph.
const runtime: Record<string, RuntimeState> = {};
// Loopback event ingress; held at module scope so deactivate() can close it.
let eventServer: EventServer | undefined;
// Passive Claude Code session tailer; held at module scope for deactivate().
let claudeTailer: ClaudeSessionTailer | undefined;

function debounce<T extends (...args: never[]) => void>(
  fn: T,
  delay: number,
): T {
  let timer: NodeJS.Timeout | undefined;
  return ((...args: never[]) => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => fn(...args), delay);
  }) as T;
}

async function pickMode(
  topology: Topology,
  modeManager: ModeManager,
): Promise<void> {
  const items: (vscode.QuickPickItem & { modeId: string | null })[] = [
    {
      label: "All modes",
      description: "Show the entire topology",
      modeId: null,
    },
    ...topology.modes.map((m) => ({
      label: m.label,
      description: m.ecosystem ?? "mixed",
      modeId: m.id,
    })),
  ];
  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: "Select an AgentFlow mode",
  });
  if (pick) {
    await modeManager.setActiveMode(pick.modeId);
  }
}

async function pickLayer(modeManager: ModeManager): Promise<void> {
  const items: (vscode.QuickPickItem & { layer: LayerSelection })[] = [
    { label: "All layers", layer: "all" },
    { label: "Copilot", layer: "copilot" },
    { label: "Claude Code", layer: "claude" },
  ];
  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: "Select an ecosystem layer",
  });
  if (pick) {
    await modeManager.setActiveLayer(pick.layer);
  }
}

/**
 * Registers the bundled MCP server with VS Code via the modern
 * `lm.registerMcpServerDefinitionProvider` API. Feature-detected and cast
 * loosely so it compiles against older `@types/vscode` and no-ops where the API
 * is missing (the `.vscode/mcp.json` fallback covers that case).
 */
function registerMcpProvider(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  mcpServerPath: () => string,
  getInfo: () => { port: number; token: string } | undefined,
): void {
  const lm = vscode.lm as unknown as {
    registerMcpServerDefinitionProvider?: (
      id: string,
      provider: unknown,
    ) => vscode.Disposable;
  };
  if (typeof lm?.registerMcpServerDefinitionProvider !== "function") {
    output.appendLine(
      "MCP provider API unavailable; use 'Install Instrumentation' for the .vscode/mcp.json fallback.",
    );
    return;
  }
  const McpStdio = (
    vscode as unknown as {
      McpStdioServerDefinition?: new (
        label: string,
        command: string,
        args: string[],
        env?: Record<string, string>,
        version?: string,
      ) => unknown;
    }
  ).McpStdioServerDefinition;

  const provider = {
    provideMcpServerDefinitions: (): unknown[] => {
      const info = getInfo();
      if (!info || !info.port) {
        return [];
      }
      const env = {
        AGENTFLOW_PORT: String(info.port),
        AGENTFLOW_TOKEN: info.token,
        AGENTFLOW_HARNESS: "copilot",
      };
      if (McpStdio) {
        return [
          new McpStdio(
            "AgentFlow Reporter",
            "node",
            [mcpServerPath()],
            env,
            "0.0.1",
          ),
        ];
      }
      return [
        {
          label: "AgentFlow Reporter",
          command: "node",
          args: [mcpServerPath()],
          env,
        },
      ];
    },
  };
  try {
    context.subscriptions.push(
      lm.registerMcpServerDefinitionProvider("agentflow.copilot", provider),
    );
    output.appendLine("Registered AgentFlow MCP provider (agentflow.copilot).");
  } catch (err) {
    output.appendLine(`MCP provider registration failed: ${String(err)}`);
  }
}

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  const modeManager = new ModeManager(context.workspaceState);
  context.subscriptions.push(modeManager);

  const getTopology = (): Topology => currentTopology;
  const getRuntime = (): Record<string, RuntimeState> => runtime;

  // Maps an event/spawn `agentId` to a topology node id; rebuilt on every
  // topology change and shared by the graph state and the log source mapping.
  let resolveNode: NodeResolver = (id) => id;

  const treeProvider = new AgentTreeProvider(getTopology, getRuntime);
  context.subscriptions.push(
    vscode.window.createTreeView("agentflow.agentTree", {
      treeDataProvider: treeProvider,
    }),
  );

  const statusBar = new StatusBar();
  context.subscriptions.push(statusBar);

  const output = vscode.window.createOutputChannel("AgentFlow");
  context.subscriptions.push(output);

  // Per-node harness log: maps nodes to their backing log files and renders the
  // "Harness Log" sidebar.
  const logStore = new LogStore();
  const logView = new LogViewProvider({ getTopology, getRuntime, logStore });
  context.subscriptions.push(logView);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      LogViewProvider.viewType,
      logView,
    ),
  );

  // Harness-agnostic runtime model fed by the event server. On every change we
  // refresh the shared `runtime` record in place so the tree/status bar/graph
  // (which all close over it) observe the update.
  const graphState = new GraphState();
  // Single ingress for every runtime event: updates the live graph state and
  // records a per-node event timeline (the log source for Copilot, a fallback
  // for Claude). Both the event server and the Claude tailer route through here.
  const ingest = (event: AgentFlowEvent): void => {
    graphState.applyEvent(event);
    logStore.recordEvent(event, resolveNode);
  };
  const pushRuntime = (snapshot: Record<string, RuntimeState>): void => {
    for (const key of Object.keys(runtime)) {
      delete runtime[key];
    }
    Object.assign(runtime, snapshot);
    GraphPanel.current?.sendRuntime();
    treeProvider.refresh();
    statusBar.update(runtime, currentTopology);
  };
  context.subscriptions.push({ dispose: graphState.onDidChange(pushRuntime) });

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  const rebuild = async (): Promise<void> => {
    if (!workspaceRoot) {
      currentTopology = EMPTY_TOPOLOGY;
    } else {
      const extraSkillRoots = vscode.workspace
        .getConfiguration("agentflow")
        .get<string[]>("skillRoots", []);
      try {
        currentTopology = await discoverTopology({
          workspaceRoot,
          extraSkillRoots,
        });
      } catch (err) {
        console.error("[AgentFlow] topology discovery failed", err);
        currentTopology = EMPTY_TOPOLOGY;
      }
    }
    // Re-map event agentIds onto the current node set after every rebuild.
    resolveNode = createTopologyResolver(currentTopology.nodes);
    graphState.setNodeResolver(resolveNode);
    modeManager.reconcile(currentTopology.modes);
    treeProvider.refresh();
    GraphPanel.current?.sendTopology();
    GraphPanel.current?.sendSelections();
    statusBar.update(runtime, currentTopology);
  };

  // Passive tailing: derive live status from Claude Code's session JSONL with no
  // model cooperation (no hooks, no MCP). Events flow through the same
  // graphState.applyEvent path as the event server.
  const startClaudeTailer = async (): Promise<void> => {
    claudeTailer?.dispose();
    claudeTailer = undefined;
    if (!workspaceRoot) {
      return;
    }
    const enabled = vscode.workspace
      .getConfiguration("agentflow")
      .get<boolean>("tail.claudeCode", true);
    if (!enabled) {
      return;
    }
    claudeTailer = new ClaudeSessionTailer({
      workspaceRoot,
      onEvents: (events) => {
        for (const event of events) {
          ingest(event);
        }
      },
      onSource: (agentId, file) =>
        logStore.setSource(resolveNode(agentId), file),
      onSessionFile: (file) => logStore.setSessionLog(file),
      log: (message) => output.appendLine(message),
    });
    try {
      await claudeTailer.start();
    } catch (err) {
      output.appendLine(
        `Claude session tailer failed to start: ${String(err)}`,
      );
    }
  };

  context.subscriptions.push(
    modeManager.onDidChange(() => {
      GraphPanel.current?.sendSelections();
      treeProvider.refresh();
      statusBar.update(runtime, currentTopology);
    }),
  );

  const deps = {
    getTopology,
    getRuntime,
    modeManager,
    onOpenLog: (nodeId: string) => logView.show(nodeId),
  };
  const mcpServerPath = (): string =>
    vscode.Uri.joinPath(context.extensionUri, "dist", "mcp-server.js").fsPath;
  const baseEnv = (): Record<string, string> | undefined => {
    const info = eventServer?.info;
    if (!info || !info.port) {
      return undefined;
    }
    return { AGENTFLOW_PORT: String(info.port), AGENTFLOW_TOKEN: info.token };
  };

  type InstrState = { claude: boolean; copilot: boolean };
  const getInstr = (): InstrState =>
    context.workspaceState.get<InstrState>("agentflow.instrumentation", {
      claude: false,
      copilot: false,
    });
  const setInstr = (state: InstrState): Thenable<void> =>
    context.workspaceState.update("agentflow.instrumentation", state);
  const instrumentationItems = [
    { label: "Claude Code hooks", id: "claude" as const, picked: true },
    { label: "Copilot MCP reporting", id: "copilot" as const, picked: true },
  ];

  const runSetupLayout = async (): Promise<void> => {
    const env = baseEnv();
    if (!env) {
      void vscode.window.showWarningMessage(
        "AgentFlow: event server is not running; cannot set up the layout.",
      );
      return;
    }
    await setupLayout(context.extensionUri, deps, env);
  };

  const runInstall = async (): Promise<void> => {
    if (!workspaceRoot) {
      void vscode.window.showWarningMessage(
        "AgentFlow: open a workspace folder first.",
      );
      return;
    }
    const env = baseEnv();
    if (!env) {
      void vscode.window.showWarningMessage(
        "AgentFlow: event server is not running.",
      );
      return;
    }
    const picks = await vscode.window.showQuickPick(instrumentationItems, {
      canPickMany: true,
      placeHolder: "Select instrumentation to install",
    });
    if (!picks || picks.length === 0) {
      return;
    }
    const state = getInstr();
    const port = Number(env.AGENTFLOW_PORT);
    const token = env.AGENTFLOW_TOKEN;
    const done: string[] = [];
    for (const pick of picks) {
      try {
        if (pick.id === "claude") {
          await installClaudeHooks(workspaceRoot, port, token);
          state.claude = true;
          done.push("Claude hooks");
        } else {
          await installCopilotMcp(
            workspaceRoot,
            mcpServerPath(),
            port,
            token,
            "copilot",
          );
          state.copilot = true;
          done.push("Copilot MCP");
        }
      } catch (err) {
        output.appendLine(`Instrumentation install failed: ${String(err)}`);
        void vscode.window.showErrorMessage(
          `AgentFlow: install failed — ${String(err)}`,
        );
      }
    }
    await setInstr(state);
    if (done.length > 0) {
      void vscode.window.showInformationMessage(
        `AgentFlow instrumentation installed: ${done.join(", ")}.`,
      );
    }
  };

  const runUninstall = async (): Promise<void> => {
    if (!workspaceRoot) {
      return;
    }
    const picks = await vscode.window.showQuickPick(instrumentationItems, {
      canPickMany: true,
      placeHolder: "Select instrumentation to remove",
    });
    if (!picks || picks.length === 0) {
      return;
    }
    const state = getInstr();
    for (const pick of picks) {
      try {
        if (pick.id === "claude") {
          await uninstallClaudeHooks(workspaceRoot);
          state.claude = false;
        } else {
          await uninstallCopilotMcp(workspaceRoot);
          state.copilot = false;
        }
      } catch (err) {
        output.appendLine(`Instrumentation uninstall failed: ${String(err)}`);
      }
    }
    await setInstr(state);
    void vscode.window.showInformationMessage(
      "AgentFlow: instrumentation removed.",
    );
  };

  // Demo: drive a realistic event sequence through the graph state so the user
  // can see live status without a fully instrumented harness run.
  const runSimulate = async (): Promise<void> => {
    const topo = currentTopology;
    const root =
      topo.nodes.find(
        (n) => n.kind === "orchestrator" && n.declaredChildren.length > 0,
      ) ??
      topo.nodes.find((n) => n.kind === "agent") ??
      topo.nodes[0];
    if (!root) {
      void vscode.window.showWarningMessage(
        "AgentFlow: nothing to simulate — open a workspace that has agents or skills.",
      );
      return;
    }
    const childIds = (
      root.declaredChildren.length > 0
        ? root.declaredChildren
        : topo.nodes
            .filter((n) => n.id !== root.id)
            .slice(0, 3)
            .map((n) => n.id)
    ).filter((id) => topo.nodes.some((n) => n.id === id));

    GraphPanel.createOrShow(context.extensionUri, deps);

    const runId = `sim-${Date.now()}`;
    const apply = (event: AgentFlowEvent): void => ingest(event);
    const wait = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms));

    apply({
      kind: "run.start",
      runId,
      harness: "copilot",
      rootAgent: root.id,
      ts: Date.now(),
    });
    await wait(500);
    for (const childId of childIds) {
      apply({
        kind: "agent.start",
        runId,
        agentId: childId,
        instanceId: `${childId}#1`,
        parentId: root.id,
        ts: Date.now(),
      });
      apply({
        kind: "tool.use",
        runId,
        agentId: childId,
        instanceId: `${childId}#1`,
        tool: "read_file",
        phase: "pre",
        ts: Date.now(),
      });
      await wait(650);
    }
    await wait(700);
    for (const childId of childIds) {
      apply({
        kind: "tool.use",
        runId,
        agentId: childId,
        instanceId: `${childId}#1`,
        tool: "read_file",
        phase: "post",
        ts: Date.now(),
      });
      apply({
        kind: "agent.stop",
        runId,
        agentId: childId,
        instanceId: `${childId}#1`,
        status: "done",
        ts: Date.now(),
      });
      await wait(450);
    }
    apply({ kind: "run.stop", runId, status: "done", ts: Date.now() });
    void vscode.window.showInformationMessage(
      `AgentFlow: simulated a run of "${root.label}" with ${childIds.length} subagent(s).`,
    );
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("agentflow.openGraph", () => {
      GraphPanel.createOrShow(context.extensionUri, deps);
    }),
    vscode.commands.registerCommand("agentflow.refreshTopology", () =>
      rebuild(),
    ),
    vscode.commands.registerCommand("agentflow.switchMode", () =>
      pickMode(currentTopology, modeManager),
    ),
    vscode.commands.registerCommand("agentflow.switchLayer", () =>
      pickLayer(modeManager),
    ),
    vscode.commands.registerCommand("agentflow.setupLayout", () =>
      runSetupLayout(),
    ),
    vscode.commands.registerCommand("agentflow.installInstrumentation", () =>
      runInstall(),
    ),
    vscode.commands.registerCommand("agentflow.uninstallInstrumentation", () =>
      runUninstall(),
    ),
    vscode.commands.registerCommand("agentflow.simulateRun", () =>
      runSimulate(),
    ),
    vscode.commands.registerCommand("agentflow.openClaudeSession", () => {
      const dir = claudeTailer?.directory;
      if (!dir) {
        void vscode.window.showInformationMessage(
          "AgentFlow: Claude session tailing is disabled or no workspace is open.",
        );
        return;
      }
      void vscode.commands.executeCommand(
        "revealFileInOS",
        vscode.Uri.file(dir),
      );
    }),
  );
  context.subscriptions.push({ dispose: () => claudeTailer?.dispose() });

  if (workspaceRoot) {
    const watcher = vscode.workspace.createFileSystemWatcher(
      "**/{.github/agents,.claude/agents,.claude/skills,.copilot/skills,.agents/skills}/**/*.md",
    );
    const debounced = debounce(() => void rebuild(), 300);
    watcher.onDidCreate(debounced);
    watcher.onDidChange(debounced);
    watcher.onDidDelete(debounced);
    context.subscriptions.push(watcher);
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("agentflow.skillRoots")) {
        void rebuild();
      }
      if (e.affectsConfiguration("agentflow.tail.claudeCode")) {
        void startClaudeTailer();
      }
    }),
  );

  // Start the loopback event server. Cooperating adapters (P3 Claude hooks, P4
  // Copilot MCP) POST AgentFlowEvents here; we never touch model APIs.
  eventServer = new EventServer((event) => ingest(event));
  try {
    const preferredPort = vscode.workspace
      .getConfiguration("agentflow")
      .get<number>("eventServer.port", 0);
    const info = await eventServer.start(preferredPort);
    output.appendLine(
      `Event server listening on http://127.0.0.1:${info.port} (loopback, token-protected).`,
    );
  } catch (err) {
    output.appendLine(`Event server failed to start: ${String(err)}`);
    console.error("[AgentFlow] event server failed to start", err);
  }

  // Register the bundled MCP server (modern API; feature-detected) so Copilot
  // can pick up the report_* tools without any committed config.
  registerMcpProvider(context, output, mcpServerPath, () => eventServer?.info);

  // Refresh previously-installed instrumentation with the current port + token
  // so the generated hook script / mcp.json stay valid across restarts.
  const startupEnv = baseEnv();
  if (workspaceRoot && startupEnv) {
    const state = getInstr();
    try {
      if (state.claude) {
        await installClaudeHooks(
          workspaceRoot,
          Number(startupEnv.AGENTFLOW_PORT),
          startupEnv.AGENTFLOW_TOKEN,
        );
      }
      if (state.copilot) {
        await installCopilotMcp(
          workspaceRoot,
          mcpServerPath(),
          Number(startupEnv.AGENTFLOW_PORT),
          startupEnv.AGENTFLOW_TOKEN,
          "copilot",
        );
      }
    } catch (err) {
      output.appendLine(`Instrumentation refresh failed: ${String(err)}`);
    }
  }

  await rebuild();
  await startClaudeTailer();
}

export async function deactivate(): Promise<void> {
  claudeTailer?.dispose();
  claudeTailer = undefined;
  await eventServer?.dispose();
  eventServer = undefined;
}
