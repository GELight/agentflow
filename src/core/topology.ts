import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import matter from "gray-matter";
import {
  Ecosystem,
  GraphEdge,
  GraphNode,
  ModeConfig,
  Topology,
} from "../shared/protocol";
import { assignNodeModes, deriveModes } from "./modeDerivation";

export interface DiscoverOptions {
  workspaceRoot: string;
  /** Extra skill roots (absolute or workspace-relative) from settings. */
  extraSkillRoots?: string[];
}

interface AgentSourceDef {
  dir: string;
  ecosystem: Ecosystem;
  source: string;
  suffix: string;
}

const SKILL_ROOT_NAMES = [
  ".claude/skills",
  ".copilot/skills",
  ".agents/skills",
];

function toStringArray(value: unknown): string[] | undefined {
  if (value == null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    const arr = value.map((v) => String(v).trim()).filter(Boolean);
    return arr.length > 0 ? arr : undefined;
  }
  if (typeof value === "string") {
    const arr = value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return arr.length > 0 ? arr : undefined;
  }
  return undefined;
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function listDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function readFileSafe(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

function parseFrontmatter(raw: string): {
  data: Record<string, unknown>;
  body: string;
} {
  try {
    const parsed = matter(raw);
    return {
      data: (parsed.data ?? {}) as Record<string, unknown>,
      body: parsed.content ?? "",
    };
  } catch {
    return { data: {}, body: "" };
  }
}

async function discoverAgents(
  ws: string,
): Promise<{ nodes: GraphNode[]; bodies: Map<string, string> }> {
  const sources: AgentSourceDef[] = [
    {
      dir: path.join(ws, ".github", "agents"),
      ecosystem: "copilot",
      source: ".github/agents",
      suffix: ".agent.md",
    },
    {
      dir: path.join(ws, ".claude", "agents"),
      ecosystem: "claude",
      source: ".claude/agents",
      suffix: ".md",
    },
  ];

  const nodes: GraphNode[] = [];
  const bodies = new Map<string, string>();
  // Node ids are bare slugs and must be globally unique so edge/runtime mapping
  // stays simple. If both ecosystems define the same slug, the first one wins.
  const seen = new Set<string>();

  for (const src of sources) {
    const files = await listFiles(src.dir);
    for (const file of files) {
      if (!file.endsWith(src.suffix)) {
        continue;
      }
      const full = path.join(src.dir, file);
      const raw = await readFileSafe(full);
      if (raw == null) {
        continue;
      }
      const { data, body } = parseFrontmatter(raw);
      const id = file.slice(0, -src.suffix.length);
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);

      const declaredChildren = toStringArray(data.agents) ?? [];
      const name = typeof data.name === "string" ? data.name.trim() : "";
      nodes.push({
        id,
        label: name || id,
        kind: declaredChildren.length > 0 ? "orchestrator" : "agent",
        ecosystem: src.ecosystem,
        description:
          typeof data.description === "string" ? data.description : undefined,
        model: toStringArray(data.model),
        tools: toStringArray(data.tools),
        declaredChildren,
        skills: [],
        userInvocable: data["user-invocable"] !== false,
        modes: [],
        filePath: full,
        source: src.source,
      });
      bodies.set(`${src.ecosystem}:${id}`, body);
    }
  }

  return { nodes, bodies };
}

async function discoverSkills(
  ws: string,
  extraRoots: string[],
): Promise<GraphNode[]> {
  const home = os.homedir();
  const roots: { dir: string; source: string }[] = [];

  for (const name of SKILL_ROOT_NAMES) {
    roots.push({ dir: path.join(ws, ...name.split("/")), source: name });
  }
  for (const name of SKILL_ROOT_NAMES) {
    roots.push({
      dir: path.join(home, ...name.split("/")),
      source: `~/${name}`,
    });
  }
  for (const extra of extraRoots) {
    const dir = path.isAbsolute(extra) ? extra : path.join(ws, extra);
    roots.push({ dir, source: extra });
  }

  const nodes: GraphNode[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    const dirs = await listDirs(root.dir);
    for (const folder of dirs) {
      const skillFile = path.join(root.dir, folder, "SKILL.md");
      const raw = await readFileSafe(skillFile);
      if (raw == null) {
        continue;
      }
      const { data } = parseFrontmatter(raw);
      const name = typeof data.name === "string" ? data.name.trim() : "";
      const id = name || folder;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);

      nodes.push({
        id,
        label: id,
        kind: "skill",
        ecosystem: "global",
        description:
          typeof data.description === "string" ? data.description : undefined,
        declaredChildren: [],
        skills: [],
        userInvocable: false,
        modes: [],
        filePath: skillFile,
        source: root.source,
      });
    }
  }

  return nodes;
}

function referencesSkill(body: string, skillId: string): boolean {
  if (!skillId || !body) {
    return false;
  }
  const escaped = skillId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w-])${escaped}([^\\w-]|$)`).test(body);
}

function buildEdges(
  agents: GraphNode[],
  skills: GraphNode[],
  bodies: Map<string, string>,
): GraphEdge[] {
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();

  const addEdge = (
    source: string,
    target: string,
    kind: GraphEdge["kind"],
  ): void => {
    const id = `${kind}:${source}->${target}`;
    if (seen.has(id)) {
      return;
    }
    seen.add(id);
    edges.push({ id, source, target, kind });
  };

  for (const agent of agents) {
    for (const childId of agent.declaredChildren) {
      if (agentById.has(childId)) {
        addEdge(agent.id, childId, "agent");
      }
    }
  }

  for (const agent of agents) {
    const body = bodies.get(`${agent.ecosystem}:${agent.id}`) ?? "";
    for (const skill of skills) {
      if (referencesSkill(body, skill.id)) {
        addEdge(agent.id, skill.id, "skill");
        if (!agent.skills.includes(skill.id)) {
          agent.skills.push(skill.id);
        }
      }
    }
  }

  return edges;
}

async function loadModeOverrides(
  ws: string,
): Promise<ModeConfig[] | undefined> {
  const file = path.join(ws, ".agentflow", "modes.json");
  const raw = await readFileSafe(file);
  if (raw == null) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.modes)) {
      return parsed.modes as ModeConfig[];
    }
  } catch {
    // Malformed override is ignored in favour of auto-derivation.
  }
  return undefined;
}

export async function discoverTopology(
  opts: DiscoverOptions,
): Promise<Topology> {
  const ws = opts.workspaceRoot;
  const { nodes: agents, bodies } = await discoverAgents(ws);
  const skills = await discoverSkills(ws, opts.extraSkillRoots ?? []);
  const allNodes = [...agents, ...skills];
  const edges = buildEdges(agents, skills, bodies);

  const overrides = await loadModeOverrides(ws);
  const modes = deriveModes(allNodes, edges, overrides);
  assignNodeModes(allNodes, edges, modes);

  return { nodes: allNodes, edges, modes };
}
