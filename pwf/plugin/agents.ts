/** Host-package-free agent handbook parsing/discovery and step-cap helpers. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "./config.ts";
import { readBytesNoFollow } from "./state.ts";

/** The kinds of work the user picks a model for in multi mode. */
export const WORK_KINDS = ["coding", "design", "general"] as const;
export type WorkKind = typeof WORK_KINDS[number];

export interface AgentDefinition {
  name: string;
  description: string;
  /** Which of the user's three picks the agent runs on in multi mode; general work when not set. */
  work?: WorkKind;
  tools: string[];
  steps?: number;
  spawn: boolean;
  readonly: boolean;
  systemPrompt: string;
  filePath: string;
}

function parseList(value: string): string[] {
  return value.replace(/[\[\]]/g, "").split(",").map((item) => item.trim()).filter(Boolean);
}

export function parseAgent(filePath: string): AgentDefinition {
  const text = readBytesNoFollow(filePath).toString("utf8");
  const match = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(text);
  if (!match) throw new Error(`agent frontmatter missing: ${filePath}`);
  const fields: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const row = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*?)\s*$/.exec(line);
    if (row) fields[row[1]] = row[2];
  }
  if (fields.model || fields.thinking || fields.effort) throw new Error("agent handbooks must inherit model/thinking");
  if (!fields.name || !fields.description) throw new Error("agent requires name and description");
  const steps = fields.steps === undefined ? undefined : Number(fields.steps);
  if (steps !== undefined && (!Number.isInteger(steps) || steps < 1 || steps > 100)) throw new Error("agent steps must be 1..100");
  return {
    name: fields.name,
    description: fields.description,
    work: WORK_KINDS.find((kind) => kind === fields.work),
    tools: fields.tools ? parseList(fields.tools) : ["read"],
    steps,
    spawn: fields.spawn === "true",
    readonly: fields.readonly === "true",
    systemPrompt: text.slice(match[0].length),
    filePath,
  };
}

function agentsIn(dir: string): AgentDefinition[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".md")).map((name) => parseAgent(join(dir, name)));
}

export function discoverAgents(cwd: string): AgentDefinition[] {
  const user = join(agentDir(), "workforce", "agents");
  const found = [...agentsIn(user), ...agentsIn(join(cwd, ".pi", "agents"))];
  const unique = new Map<string, AgentDefinition>();
  for (const agent of found) unique.set(agent.name, agent);
  return [...unique.values()];
}

export function stepCapReached(turns: number, cap: number): boolean {
  return Number.isInteger(cap) && cap > 0 && turns >= cap;
}

export function canSpawn(depth: number, currentAgent: AgentDefinition | undefined): boolean {
  if (depth >= 2) return false;
  if (depth <= 0) return true;
  return currentAgent?.spawn === true;
}
