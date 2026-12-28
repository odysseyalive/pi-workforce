/**
 * What this machine had available at the Stop, and what the turn did not spend.
 * Ported from opencode-workforce/owf/plugin/instruments.js and the source wf-widen
 * registry, with Pi's loaded skills list preferred over filesystem discovery.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { agentDir } from "./config.ts";
import { discoverAgents, parseAgent } from "./agents.ts";
import { isCodemodeToolName, toolSources } from "./classify.ts";

export const NAME_LIMIT = 8;

export const SOURCE_LABELS: Record<string, string> = {
  web_search: "web search",
  web_fetch: "web page reader",
  researcher: "researcher",
  "code-design-advisor": "code-design-advisor",
  advisor: "advisor",
  git_log: "git log",
};

export const KNOWN_SOURCES = Object.keys(SOURCE_LABELS);

export interface SkillEntry {
  name: string;
  description: string;
  path?: string;
}

export interface InstrumentList {
  agents: string[];
  skills: string[];
  skillEntries: SkillEntry[];
  webAgents?: string[];
}

export interface ListInstrumentsOptions {
  cwd?: string;
  agentDir?: string;
  roots?: string[];
  loadedSkills?: unknown[];
  agents?: string[];
  readdir?: (dir: string) => string[];
}

export interface UsedSourceSet {
  sources: string[];
  agents: string[];
  skills: string[];
}

export interface UnusedInstruments {
  agents: string[];
  skills: string[];
  sources: string[];
  skillsInstalled?: number;
  skillsFitting?: number;
  webAgents?: string[];
  failedSearchError?: string;
}

export interface UnusedNoteOptions {
  includeSkills?: boolean;
}

export interface UnusedOptions {
  ask?: string;
  cwd?: string;
  activeTools?: string[];
  gitRepo?: boolean;
  failedSearchError?: string;
}

const FM_RX = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
const FM_FIELD_RX = /^(name|description):\s*(.*)$/gm;
const TOKEN_RX = /[a-z0-9]+/g;
const NAME_WEIGHT = 3;
const DESC_WEIGHT = 1;
const MIN_TOKEN = 2;
const STEM_MIN = 4;
const STOP = new Set(`
a an and are as at be by for from has have in into is it its of on or that the
their them then there these this to use used uses using with when what which who
you your skill skills claude agent agents run runs opencode
`.split(/\s+/).filter(Boolean));

function uniquePush(list: string[], value: string): void {
  if (value && list.indexOf(value) === -1) list.push(value);
}

export function skillTokens(text: string): string[] {
  const out: string[] = [];
  for (const token of String(text || "").toLowerCase().replace(/-/g, " ").match(TOKEN_RX) || []) {
    if (token.length >= MIN_TOKEN && !STOP.has(token)) out.push(token);
  }
  return out;
}

function overlap(query: string[], field: string[]): string[] {
  const set = new Set(field);
  const hits: string[] = [];
  for (const q of query) {
    for (const t of set) {
      if (q === t || (Math.min(q.length, t.length) >= STEM_MIN &&
        (t.startsWith(q) || q.startsWith(t)))) {
        hits.push(q);
        break;
      }
    }
  }
  return hits;
}

/** Port of pwf/audit/skill_match.py parse_skill: name and description from a SKILL.md. */
export function parseSkill(text: string, fallbackName = ""): SkillEntry | undefined {
  const source = String(text || "");
  let name: string | undefined;
  let desc: string | undefined;
  const front = FM_RX.exec(source);
  if (front) {
    FM_FIELD_RX.lastIndex = 0;
    let match = FM_FIELD_RX.exec(front[1]);
    while (match) {
      const key = match[1];
      const value = match[2].trim().replace(/^['"]|['"]$/g, "").trim();
      if (value) {
        if (key === "name") name = value;
        else desc = value;
      }
      match = FM_FIELD_RX.exec(front[1]);
    }
  }
  const body = front ? source.slice(front[0].length) : source;
  let heading: string | undefined;
  let prose: string | undefined;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("```") || line.startsWith("<!--") ||
        line.startsWith("---") || line.startsWith("===")) continue;
    if (line.startsWith("#")) {
      if (heading === undefined) heading = line.replace(/^#+\s*/, "").trim();
    } else if (prose === undefined) {
      prose = line;
    }
    if (heading !== undefined && prose !== undefined) break;
  }
  name = name || heading || fallbackName;
  desc = desc || prose || "";
  if (!name && !desc) return undefined;
  return { name: String(name || ""), description: String(desc || "") };
}

function skillNameFromEntry(value: any): string {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return "";
  const direct = value.name ?? value.id ?? value.skill ?? value.skillName;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const path = value.filePath ?? value.file_path ?? value.path;
  if (typeof path === "string" && path) {
    if (basename(path) === "SKILL.md") return basename(dirname(path));
    return basename(path).replace(/\.md$/i, "");
  }
  return "";
}

function skillDescriptionFromEntry(value: any): string {
  if (!value || typeof value !== "object") return "";
  const direct = value.description ?? value.data?.description ?? value.desc;
  return typeof direct === "string" ? direct.trim() : "";
}

function normalizeLoadedSkills(list: unknown[]): SkillEntry[] {
  const out: SkillEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const name = skillNameFromEntry(item);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const path = item && typeof item === "object"
      ? (item.filePath ?? item.file_path ?? item.path) : undefined;
    out.push({ name, description: skillDescriptionFromEntry(item), ...(typeof path === "string" ? { path } : {}) });
  }
  return out;
}

function skillEntriesFromRoot(root: string, read: (dir: string) => string[]): SkillEntry[] {
  const base = join(root, "skills");
  const out: SkillEntry[] = [];
  const seen = new Set<string>();
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let names: string[];
    try { names = read(dir).slice().sort(); } catch { return; }
    for (const name of names) {
      if (!name || name.startsWith(".")) continue;
      const child = join(dir, name);
      let isDir = false;
      try { isDir = statSync(child).isDirectory(); } catch { isDir = false; }
      if (!isDir) continue;
      const skillFile = join(child, "SKILL.md");
      if (existsSync(skillFile)) {
        let text = "";
        try { text = readFileSync(skillFile, "utf8"); } catch { text = ""; }
        const parsed = parseSkill(text, name);
        const skillName = parsed?.name || name;
        if (!skillName || seen.has(skillName)) continue;
        seen.add(skillName);
        out.push({ name: skillName, description: parsed?.description || "", path: skillFile });
        continue;
      }
      walk(child, depth + 1);
    }
  };
  walk(base, 0);
  return out;
}

function agentNamesFromRoot(root: string, read: (dir: string) => string[]): string[] {
  const out: string[] = [];
  for (const dir of [join(root, "agents"), join(root, "workforce", "agents")]) {
    let names: string[];
    try { names = read(dir).slice().sort(); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".md") || name.startsWith(".")) continue;
      const clean = name.slice(0, -3);
      if (clean) uniquePush(out, clean);
    }
  }
  return out;
}

/** Live registry: agents via discoverAgents, skills from Pi's loaded list or skill roots. */
export function listInstruments(options?: ListInstrumentsOptions | string[],
  injectedReaddir?: (dir: string) => string[]): InstrumentList {
  const read = typeof injectedReaddir === "function" ? injectedReaddir
    : typeof (options as any)?.readdir === "function" ? (options as any).readdir
    : (dir: string) => readdirSync(dir);
  if (Array.isArray(options)) {
    const agents: string[] = [];
    const skills: SkillEntry[] = [];
    const seenSkills = new Set<string>();
    for (const root of options) {
      if (!root) continue;
      for (const name of agentNamesFromRoot(root, read)) uniquePush(agents, name);
      for (const entry of skillEntriesFromRoot(root, read)) {
        if (seenSkills.has(entry.name)) continue;
        seenSkills.add(entry.name);
        skills.push(entry);
      }
    }
    return { agents: agents.sort(), skills: skills.map((entry) => entry.name),
      skillEntries: skills, webAgents: [] };
  }
  const opts = (options || {}) as ListInstrumentsOptions;
  const cwd = opts.cwd || process.cwd();
  const configRoot = opts.agentDir || agentDir();
  const roots = opts.roots || [
    join(cwd, ".pi"),
    join(cwd, ".agents"),
    configRoot,
    join(homedir(), ".agents"),
  ];
  const agents: string[] = [];
  const webAgents: string[] = [];
  const markWebAgent = (name: unknown, tools: unknown) => {
    const clean = String(name ?? "").trim();
    if (!clean) return;
    const list = Array.isArray(tools) ? tools : [];
    if (toolsIncludeWeb(list)) uniquePush(webAgents, clean);
  };
  if (Array.isArray(opts.agents)) {
    for (const name of opts.agents) uniquePush(agents, String(name));
  } else {
    try {
      for (const agent of discoverAgents(cwd)) {
        uniquePush(agents, agent.name);
        markWebAgent(agent.name, agent.tools);
      }
    } catch { /* missing handbook roots are not a missing instrument */ }
  }
  for (const root of roots) {
    if (!root) continue;
    if (!Array.isArray(opts.agents)) {
      for (const name of agentNamesFromRoot(root, read)) uniquePush(agents, name);
      for (const dir of [join(root, "agents"), join(root, "workforce", "agents")]) {
        let names: string[];
        try { names = read(dir).slice().sort(); } catch { continue; }
        for (const file of names) {
          if (!file.endsWith(".md") || file.startsWith(".")) continue;
          try {
            const agent = parseAgent(join(dir, file));
            markWebAgent(agent.name, agent.tools);
          } catch { /* malformed or unreadable handbooks are not instruments */ }
        }
      }
    }
  }
  let skillEntries: SkillEntry[];
  if (Array.isArray(opts.loadedSkills)) {
    skillEntries = normalizeLoadedSkills(opts.loadedSkills);
  } else {
    skillEntries = [];
    const seen = new Set<string>();
    for (const root of roots) {
      if (!root) continue;
      for (const entry of skillEntriesFromRoot(root, read)) {
        if (seen.has(entry.name)) continue;
        seen.add(entry.name);
        skillEntries.push(entry);
      }
    }
  }
  agents.sort();
  webAgents.sort();
  return {
    agents,
    skills: skillEntries.map((entry) => entry.name),
    skillEntries,
    webAgents,
  };
}

/** Port of pwf/audit/skill_match.py rank: fit installed skills to the ask by name/description. */
export function fittingSkills(instruments: InstrumentList | SkillEntry[], ask: string): string[] {
  const query = skillTokens(String(ask || ""));
  if (!query.length) return [];
  const entries: SkillEntry[] = Array.isArray(instruments)
    ? instruments
    : (instruments.skillEntries || instruments.skills.map((name) => ({ name, description: "" })));
  const matches: Array<{ score: number; name: string }> = [];
  for (const entry of entries) {
    const nameHits = overlap(query, skillTokens(entry.name));
    const descHits = overlap(query, skillTokens(entry.description));
    const score = NAME_WEIGHT * nameHits.length + DESC_WEIGHT * descHits.length;
    if (!score) continue;
    matches.push({ score, name: entry.name });
  }
  matches.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of matches) {
    if (seen.has(match.name)) continue;
    seen.add(match.name);
    out.push(match.name);
  }
  return out;
}

function isInsideGitRepo(dir: string | undefined): boolean {
  if (!dir) return false;
  let current = String(dir);
  for (;;) {
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (!parent || parent === current) return false;
    current = parent;
  }
}

function toolsIncludeWeb(tools: unknown[]): boolean {
  return tools.some((tool) => toolSources(String(tool ?? ""), {}).some((source) =>
    source.source === "web_search" || source.source === "web_fetch"));
}

function hasWebToolSource(activeTools: string[], kind: "web_search" | "web_fetch"): boolean {
  for (const tool of activeTools) {
    for (const source of toolSources(tool, {})) {
      if (source.source === kind) return true;
    }
  }
  return false;
}

/** Sources this session and working tree really have right now. */
export function availableSources(instruments: InstrumentList | null | undefined,
  options: UnusedOptions = {}): string[] {
  const agents = new Set(instruments?.agents || []);
  const activeTools = Array.isArray(options.activeTools) ? options.activeTools : [];
  const out: string[] = [];
  for (const source of KNOWN_SOURCES) {
    if (source === "web_search" || source === "web_fetch") {
      if (hasWebToolSource(activeTools, source)) out.push(source);
      continue;
    }
    if (source === "git_log") {
      const inRepo = options.gitRepo === true ||
        (options.gitRepo === undefined && isInsideGitRepo(options.cwd));
      if (inRepo) out.push(source);
      continue;
    }
    if (agents.has(source)) out.push(source);
  }
  return out;
}

function skillNameFromSkillPath(target: unknown): string {
  if (typeof target !== "string") return "";
  const cleaned = target.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!/(?:^|\/)skill\.md$/i.test(cleaned)) return "";
  const dir = cleaned.slice(0, cleaned.length - "SKILL.md".length).replace(/\/+$/, "");
  if (!dir) return "";
  return dir.split("/").pop() || "";
}

function skillNamesInMessage(message: any): string[] {
  const out: string[] = [];
  if (!message || typeof message !== "object") return out;
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) uniquePush(out, value.trim());
  };
  add(message.skill);
  add(message.skillName);
  add(message.skill_name);
  if (typeof message.customType === "string" && message.customType.startsWith("skill:")) {
    add(message.customType.slice(6));
  }
  if (String(message.type || "") === "skill" || String(message.role || "") === "skill") {
    add(message.name ?? message.id);
  }
  const content = message.content;
  const strings: string[] = [];
  if (typeof content === "string") strings.push(content);
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (String(part.type || "") === "tool") continue;
      if (String(part.type || "") === "skill") add((part as any).name ?? (part as any).id ?? (part as any).skill);
      if (typeof part.text === "string") strings.push(part.text);
    }
  }
  if (typeof message.text === "string") strings.push(message.text);
  for (const text of strings) {
    for (const match of text.matchAll(/<skill\s+name="([^"]+)"/gi)) add(match[1]);
    for (const match of text.matchAll(/\/skill:([A-Za-z0-9][A-Za-z0-9_-]*)/g)) add(match[1]);
  }
  return out;
}

function agentNameFromInput(input: any): string {
  const raw = input?.agent ?? input?.input?.agent ?? input?.params?.agent ?? "";
  return String(raw ?? "").trim().toLowerCase().replace(/_/g, "-");
}

/**
 * What the turn spent, read from evidence rows with the shared toolSources mapping and
 * from skill expansion messages/blocks (not tool rows named "skill").
 */
export function usedSources(evidence: any[] | any, messages?: any[]): UsedSourceSet {
  const out: UsedSourceSet = { sources: [], agents: [], skills: [] };
  const rows = Array.isArray(evidence) ? evidence : (evidence ? [evidence] : []);
  const messageRows: any[] = Array.isArray(messages) ? messages.slice() : [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (!row.name && row.role && (row.content !== undefined || row.message)) {
      messageRows.push(row);
      continue;
    }
    const name = String(row.name ?? row.toolName ?? "");
    if (!name) continue;
    const input = row.input ?? row.args ?? row.arguments ?? {};
    let found = toolSources(name, input);
    if (!found.length && isCodemodeToolName(name)) {
      found = toolSources(name, { output: row.output });
    }
    for (const source of found) {
      if (source.source) uniquePush(out.sources, source.source);
      if (SOURCE_LABELS[source.source]) uniquePush(out.sources, source.source);
      if (source.source === "record") uniquePush(out.sources, "record");
      if (source.source === "read" && (name.toLowerCase() === "read" ||
          String(source.name || "").toLowerCase() === "cat")) {
        const skill = skillNameFromSkillPath(source.target);
        if (skill) uniquePush(out.skills, skill);
      }
    }
    const lower = name.toLowerCase();
    if (["task", "subagent", "agent"].includes(lower)) {
      const agent = agentNameFromInput(input);
      if (agent) uniquePush(out.agents, agent);
    }
  }
  for (const message of messageRows) {
    const wrapped = message && message.message && typeof message.message === "object" && !message.content
      ? message.message : message;
    for (const skill of skillNamesInMessage(wrapped)) uniquePush(out.skills, skill);
  }
  return out;
}

export function unusedInstruments(instruments: InstrumentList, used: UsedSourceSet | string[] | null | undefined,
  options: UnusedOptions = {}): UnusedInstruments {
  const found = instruments || { agents: [], skills: [], skillEntries: [] };
  const spent = Array.isArray(used) ? used : (used || { sources: [], agents: [], skills: [] });
  const spentAgents = Array.isArray(spent) ? spent : (spent.agents || []);
  const spentSkills = Array.isArray(spent) ? spent : (spent.skills || []);
  const spentSources = Array.isArray(spent) ? [] : (spent.sources || []);
  const agents = (found.agents || []).filter((name) => spentAgents.indexOf(name) === -1);
  const sources = availableSources(found, options)
    .filter((source) => spentSources.indexOf(source) === -1);
  const hasAsk = options && Object.prototype.hasOwnProperty.call(options, "ask");
  const extra: { webAgents?: string[]; failedSearchError?: string } = {};
  const webAgents = Array.isArray(found.webAgents) ? found.webAgents : [];
  if (webAgents.length) extra.webAgents = webAgents.slice();
  const failedSearchError = typeof options.failedSearchError === "string" && options.failedSearchError.trim()
    ? options.failedSearchError : "";
  if (failedSearchError) extra.failedSearchError = failedSearchError;
  if (hasAsk) {
    const fitting = fittingSkills(found, String(options.ask || ""));
    const skills = fitting.filter((name) => spentSkills.indexOf(name) === -1);
    return {
      agents,
      skills,
      sources,
      skillsInstalled: (found.skills || []).length,
      skillsFitting: fitting.length,
      ...extra,
    };
  }
  const skills = (found.skills || []).filter((name) => spentSkills.indexOf(name) === -1);
  return { agents, skills, sources, skillsInstalled: (found.skills || []).length, ...extra };
}

function countValue(counts: any, sense: string): number {
  if (!counts) return 0;
  const value = counts[sense];
  if (typeof value === "number") return value;
  if (value && typeof value === "object") {
    return Number(value.successes ?? value.attempts ?? 0) || 0;
  }
  return 0;
}

function childWithoutSkills(): boolean {
  return Boolean(process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR);
}

/** Source-shaped registry lines; empty when there is nothing to name. */
export function unusedNote(unused: UnusedInstruments | null | undefined, counts: any,
  options: UnusedNoteOptions = {}): string[] {
  const lines: string[] = [];
  if (countValue(counts, "hearing") <= 0) {
    lines.push("hearing — no web search, no web fetch, no spawned reader");
  }
  if (countValue(counts, "taste") <= 0) {
    lines.push("taste — nothing enumerated a set: no Glob, find, ls, grep -l");
  }
  const agents = (unused?.agents ?? []).filter(Boolean);
  const skills = (unused?.skills ?? []).filter(Boolean);
  if (agents.length) {
    lines.push(agents.length + " agent(s) available: " + agents.slice(0, NAME_LIMIT).join(", "));
  }
  const includeSkills = options.includeSkills !== false && !childWithoutSkills();
  if (includeSkills) {
    const installed = Number(unused?.skillsInstalled ?? skills.length);
    if (unused && unused.skillsFitting !== undefined) {
      if (skills.length) {
        lines.push(installed + " skill(s) installed · " + skills.length + " fitting: " +
          skills.slice(0, NAME_LIMIT).join(", "));
      } else if (installed > 0) {
        lines.push(installed + " skill(s) installed · " +
          (unused.skillsFitting > 0 ? "none fitting unused" : "none fitting this ask"));
      }
    } else if (skills.length) {
      lines.push(skills.length + " skill(s) installed: " + skills.slice(0, NAME_LIMIT).join(", "));
    }
  }
  for (const source of unused?.sources ?? []) {
    const label = SOURCE_LABELS[source];
    if (label) lines.push(label + " — unused");
  }
  return lines;
}

export function appendUnused(text: string, unused: UnusedInstruments | { agents?: string[]; skills?: string[]; sources?: string[] } | null | undefined,
  counts: any, options?: UnusedNoteOptions): string {
  const lines = unusedNote(unused as UnusedInstruments, counts, options);
  if (!lines.length) return text;
  return text + "\n\nOn this machine, unused:\n  · " + lines.join("\n  · ");
}
