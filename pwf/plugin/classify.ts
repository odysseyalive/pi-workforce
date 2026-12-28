/** Deterministic task and tool-channel classification, ported from opencode-workforce. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./config.ts";
import { commandInvocations, type ShellInvocation } from "./heavy.ts";
import { currentReportContext, reportDegrade } from "./report.ts";

export const SENSES = ["sight", "hearing", "taste", "touch"] as const;
export type Sense = typeof SENSES[number];
export type TaskKind = string;

export interface KindHit {
  kind: string;
  sense: Sense;
  why: string;
  juryOnly: boolean;
}
export interface Classification {
  injected: boolean;
  kinds: KindHit[];
  senses: Sense[];
}

export interface CompiledKind {
  name: string;
  sense: Sense;
  why: string;
  juryOnly: boolean;
  headOnly: boolean;
  re: RegExp;
}
export interface CompiledTable {
  head: number;
  kinds: CompiledKind[];
  filters: Record<string, RegExp>;
}

function flagsOf(letters: string): string {
  return Array.from(String(letters || "")).filter((c) => "ism".includes(c)).join("");
}

export function compileTable(table: any): CompiledTable {
  if (!table || !Array.isArray(table.kinds)) throw new Error("classify: task-kind table has no kinds");
  const compiled = table.kinds.map((kind: any) => ({
    name: String(kind.name),
    sense: String(kind.sense) as Sense,
    why: String(kind.why ?? ""),
    juryOnly: (table.jury_only ?? []).includes(kind.name),
    headOnly: (table.head_only ?? []).includes(kind.name),
    re: new RegExp(kind.pattern, flagsOf(kind.flags)),
  }));
  const filters: Record<string, RegExp> = {};
  for (const [name, block] of Object.entries(table.filters ?? {})) {
    const b = block as any;
    filters[name] = new RegExp(b.pattern, flagsOf(b.flags));
  }
  return { head: typeof table.head === "number" ? table.head : 400, kinds: compiled, filters };
}

let defaultTable: CompiledTable | undefined;

export function loadTable(): CompiledTable {
  if (defaultTable) return defaultTable;
  const candidates: string[] = [];
  if (process.env.PI_WORKFORCE_TASK_KINDS) candidates.push(process.env.PI_WORKFORCE_TASK_KINDS);
  candidates.push(fileURLToPath(new URL("../data/task-kinds.json", import.meta.url)));
  candidates.push(fileURLToPath(new URL("../../workforce/data/task-kinds.json", import.meta.url)));
  if (process.cwd()) candidates.push(join(process.cwd(), ".pi", "workforce", "data", "task-kinds.json"));
  candidates.push(join(agentDir(), "workforce", "data", "task-kinds.json"));
  for (const path of candidates) {
    try {
      if (existsSync(path)) {
        defaultTable = compileTable(JSON.parse(readFileSync(path, "utf8")));
        return defaultTable;
      }
    } catch (error) {
      reportDegrade({ ctx: currentReportContext(), where: "classify",
        message: `classify: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  throw new Error(`classify: task-kinds.json not found (tried ${candidates.join(", ")})`);
}

export function classifyPrompt(prompt: string, table: CompiledTable = loadTable()): Classification {
  const text = typeof prompt === "string" ? prompt : "";
  if (table.filters.injected && table.filters.injected.test(text)) {
    return { injected: true, kinds: [], senses: [] };
  }
  const asking = table.filters.asking ? table.filters.asking.test(text) : false;
  const head = Array.from(text).slice(0, table.head).join("");
  const hits: KindHit[] = [];
  for (const kind of table.kinds) {
    const subject = kind.headOnly ? head : text;
    if (!kind.re.test(subject)) continue;
    if (kind.name === "world" && !asking) continue;
    hits.push({ kind: kind.name, sense: kind.sense, why: kind.why, juryOnly: kind.juryOnly });
  }
  const senses: Sense[] = [];
  for (const hit of hits) {
    if (hit.sense && !senses.includes(hit.sense)) senses.push(hit.sense);
  }
  return { injected: false, kinds: hits, senses };
}

export function kindsOf(classification: Classification): string[] {
  return classification.kinds.map((hit) => hit.kind);
}

export function hitForKind(kind: string, table: CompiledTable = loadTable()): KindHit | undefined {
  const found = table.kinds.find((item) => item.name === kind);
  if (!found) return undefined;
  return { kind: found.name, sense: found.sense, why: found.why, juryOnly: found.juryOnly };
}

// Tool and shell-source accounting shared by channels, grounding, and later source audits.
const RECORD_PATH = /(?:^|[\/=:])(?:changelog|changes|decisions?|adr)(?:\/|\.|$)/i;
const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const SETUP_COMMANDS = new Set([
  "cd", "echo", "printf", "export", "unset", "true", "false", "pwd", ":", "read",
  "date", "sleep", "mkdir", "touch", "cp", "mv", "rm", "kill", "wait", "agent-say",
  "[", "[[", "test",
]);
const GIT_NO_CHANNEL = new Set(["commit", "add", "push", "checkout", "switch", "stash", "merge"]);
const READ_COMMANDS = new Set([
  "cat", "head", "tail", "less", "more", "awk", "gawk", "mawk", "cut", "sort", "uniq",
  "tac", "nl", "strings", "od", "xxd", "hexdump", "stat", "file", "jq",
]);
const SEARCH_COMMANDS = new Set([
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "find", "ls", "tree", "comm", "diff",
  "which", "type", "ps", "pgrep",
]);
const CODEMODE_TOOL_NAMES = new Set(["codemode", "code_mode"]);
const AGENT_HEARING = new Map<string, string>([
  ["researcher", "researcher"],
  ["advisor", "advisor"],
  ["code-design-advisor", "code-design-advisor"],
]);

export interface ToolSource {
  source: string;
  sense: Sense | null;
  name: string;
  target?: string;
  nested?: boolean;
}

export function isCodemodeToolName(toolName: string): boolean {
  return CODEMODE_TOOL_NAMES.has(String(toolName || "").toLowerCase().replace(/-/g, "_"));
}

function normalizeToken(value: string): string {
  return String(value || "").toLowerCase().replace(/-/g, "_");
}

function stringLeaves(value: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof value === "string") {
    if (value) out.push(value);
    return out;
  }
  if (!value || typeof value !== "object") return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) stringLeaves(item, out, seen);
    return out;
  }
  for (const item of Object.values(value)) stringLeaves(item, out, seen);
  return out;
}

function extractUrl(value: string): string | undefined {
  const match = value.match(/https?:\\?\/\\?\/[^\s"'`<>\])},]+/i);
  if (!match) return undefined;
  return match[0].replace(/\\\//g, "/").replace(/[.;,]+$/, "");
}

function extractUrlProperty(value: string): string | undefined {
  const match = value.match(/\b(?:url|uri|href)\s*[:=]\s*["'`]([^"'`\r\n]+)["'`]/i);
  return match ? match[1] : undefined;
}

function firstStringField(a: any, keys: string[]): string | undefined {
  if (!a || typeof a !== "object") return undefined;
  for (const key of keys) {
    if (typeof a[key] === "string" && a[key]) return a[key];
  }
  return undefined;
}

function firstStringLeaf(a: unknown): string | undefined {
  const leaves = stringLeaves(a);
  return leaves.length ? leaves[0] : undefined;
}

function webToolKind(raw: string, mcp = false, directSearchAllowed = false): "web_fetch" | "web_search" | undefined {
  const token = normalizeToken(raw);
  const isSearch = token === "web_search" || token === "websearch" ||
    token === "search_web" || token === "web_query" ||
    (mcp && token === "search") || (directSearchAllowed && token === "search");
  if (isSearch) return "web_search";
  const isFetch = token === "web_fetch" || token === "webfetch" || token === "fetch" ||
    token === "read_page" || token === "page_read" || token === "page_fetch" ||
    token === "fetch_page" || token === "read_url" || token === "get_page" ||
    token === "get_url" || token === "browser_read" || token === "page_content" ||
    token.startsWith("web_fetch_");
  if (isFetch) return "web_fetch";
  if (mcp && /(?:^|_)(?:web_fetch|web_search)(?:$|_)/.test(token)) {
    return normalizeToken(raw).includes("search") ? "web_search" : "web_fetch";
  }
  return undefined;
}

function mcpToolPart(token: string): string | undefined {
  const lower = String(token || "").toLowerCase();
  if (lower.startsWith("mcp__")) {
    const rest = lower.slice(5);
    const index = rest.lastIndexOf("__");
    return index >= 0 ? rest.slice(index + 2) : rest;
  }
  const index = lower.lastIndexOf("__");
  return index >= 0 ? lower.slice(index + 2) : undefined;
}

function classifyMcpTool(token: string): ToolSource | undefined {
  const part = mcpToolPart(token);
  if (!part) return undefined;
  const kind = webToolKind(part, true);
  if (!kind) return undefined;
  return { source: kind, sense: "hearing", name: token };
}

const NESTED_TOOL_RE = new RegExp([
  String.raw`mcp__[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+`,
  String.raw`[A-Za-z0-9][A-Za-z0-9_.-]*__(?:web[_-]?(?:search|fetch)|fetch|read[_-]?page|page[_-]?(?:read|fetch)|read[_-]?url|get[_-]?page)`,
  String.raw`(?<![A-Za-z0-9_])(?:web[_-]?search|web[_-]?fetch|webfetch|read[_-]?page|page[_-]?read|fetch)(?![A-Za-z0-9_])`,
].join("|"), "gi");

function classifyNestedToken(token: string): ToolSource | undefined {
  const lower = token.toLowerCase();
  if (lower.startsWith("mcp__") || lower.includes("__")) {
    return classifyMcpTool(lower);
  }
  const kind = webToolKind(lower, false, false);
  return kind ? { source: kind, sense: "hearing", name: token } : undefined;
}

function codemodeSources(value: unknown): ToolSource[] {
  const out: ToolSource[] = [];
  for (const text of stringLeaves(value)) {
    NESTED_TOOL_RE.lastIndex = 0;
    const matches = [...text.matchAll(NESTED_TOOL_RE)];
    for (let index = 0; index < matches.length; index += 1) {
      const match = matches[index];
      const classified = classifyNestedToken(match[0]);
      if (!classified) continue;
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const nextStart = index + 1 < matches.length ? (matches[index + 1].index ?? text.length) : text.length;
      const previousEnd = index > 0
        ? (matches[index - 1].index ?? 0) + matches[index - 1][0].length
        : Math.max(0, start - 200);
      const after = text.slice(end, Math.min(nextStart, end + 500));
      const before = text.slice(previousEnd, start);
      const target = extractUrl(after) ?? extractUrlProperty(after)
        ?? extractUrl(before) ?? extractUrlProperty(before)
        ?? match[0].toLowerCase();
      out.push({ ...classified, name: match[0], target, nested: true });
    }
  }
  return out;
}

function shellCodeArgument(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return undefined;
    if (arg === "-o" || arg === "+o" || arg === "--rcfile") { i++; continue; }
    if (arg.startsWith("-") || arg.startsWith("+")) {
      if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return args[i + 1];
      continue;
    }
    return undefined;
  }
  return undefined;
}

function firstArgTarget(args: string[]): string | undefined {
  for (const arg of args) {
    if (!arg) continue;
    if (arg.startsWith("-") && arg !== "-") continue;
    if (/^\d*(?:>>?|<<?|<>|>&|<&)/.test(arg)) continue;
    return arg;
  }
  return undefined;
}

function recordArg(args: string[]): string | undefined {
  return args.find((arg) => RECORD_PATH.test(arg));
}

function hasRecordArg(args: string[]): boolean {
  return recordArg(args) !== undefined;
}

function sedInPlace(args: string[]): boolean {
  for (const arg of args) {
    if (arg === "--in-place" || arg.startsWith("--in-place=")) return true;
    if (arg.startsWith("-") && !arg.startsWith("--") && /^-[A-Za-z0-9]*i/.test(arg)) return true;
  }
  return false;
}

function wcLineFlag(args: string[]): boolean {
  return args.some((arg) => arg === "--lines" || arg.startsWith("--lines=") ||
    (arg.startsWith("-") && !arg.startsWith("--") && /^-[A-Za-z0-9]*l/.test(arg)));
}

function gitSubcommand(args: string[]): { sub: string; rest: string[] } {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") { i++; break; }
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"].includes(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) { i++; continue; }
    break;
  }
  const sub = (args[i] ?? "").toLowerCase();
  return { sub, rest: args.slice(i + 1) };
}

function hostOfAddress(raw: string): string | undefined {
  let value = String(raw || "").trim();
  if (!value) return undefined;
  if (/^file:\/\//i.test(value)) return "";
  const scheme = value.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#\s]+)/i);
  if (scheme) value = scheme[1];
  else if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^\d/.test(value)) return undefined;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end > 0) return value.slice(1, end).toLowerCase();
  }
  const at = value.lastIndexOf("@");
  if (at >= 0) value = value.slice(at + 1);
  const colon = value.indexOf(":");
  if (colon >= 0 && value.indexOf(":", colon + 1) === -1) value = value.slice(0, colon);
  return value.replace(/^\/+/, "").toLowerCase();
}

function localHost(host: string): boolean {
  if (host === "") return true; // file:// address
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0.0.0.0" || host === "host.docker.internal") return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (/^10(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (/^192\.168(?:\.\d{1,3}){2}$/.test(host)) return true;
  if (/^169\.254(?:\.\d{1,3}){2}$/.test(host)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/.test(host)) return true;
  if (/^f[cd][0-9a-f]{0,2}:/.test(host)) return true;
  if (!host.includes(".") && !host.includes(":")) return true; // single-label host name
  return false;
}

function networkCommandSources(name: string, args: string[]): ToolSource[] {
  const candidates: string[] = [];
  const URL_RE = /(?:https?|wss?|ftp):\/\/[^\s"'`<>]+/gi;
  for (const arg of args) {
    if (!arg) continue;
    for (const match of arg.matchAll(URL_RE)) candidates.push(match[0]);
    if (!arg.startsWith("-") && /^(?:localhost|127\.|\[::1\]|[A-Za-z0-9.-]+\.[A-Za-z0-9-]+)(?::\d+)?(?:\/|$)/.test(arg)) {
      candidates.push(arg);
    }
  }
  if (!candidates.length) return [{ source: "command", sense: "touch", name, target: firstArgTarget(args) }];
  const out: ToolSource[] = [];
  let hearing = false;
  let touch = false;
  let target: string | undefined;
  for (const candidate of candidates) {
    const host = hostOfAddress(candidate);
    if (host === undefined) continue;
    target ??= candidate;
    if (localHost(host)) touch = true;
    else hearing = true;
  }
  if (hearing) out.push({ source: "web_fetch", sense: "hearing", name, target });
  if (touch) out.push({ source: "command", sense: "touch", name, target });
  if (!out.length) out.push({ source: "command", sense: "touch", name, target: target ?? firstArgTarget(args) });
  return out;
}

function invocationSources(invocation: ShellInvocation, depth: number): ToolSource[] {
  const name = invocation.name;
  const args = invocation.args;
  if (SETUP_COMMANDS.has(name)) return [];
  if (name === "curl" || name === "wget") return networkCommandSources(name, args);
  if (SHELL_INTERPRETERS.has(name)) {
    const code = shellCodeArgument(args);
    if (code !== undefined && depth < 3) return commandSources(code, depth + 1);
    return [{ source: "command", sense: "touch", name: invocation.raw, target: firstArgTarget(args) }];
  }
  if (name === "sed") {
    if (sedInPlace(args)) return [];
    const out: ToolSource[] = [{ source: "read", sense: "sight", name, target: firstArgTarget(args) }];
    if (hasRecordArg(args)) out.push({ source: "record", sense: "hearing", name, target: recordArg(args) });
    return out;
  }
  if (READ_COMMANDS.has(name)) {
    const out: ToolSource[] = [{ source: "read", sense: "sight", name, target: firstArgTarget(args) }];
    if (hasRecordArg(args)) out.push({ source: "record", sense: "hearing", name, target: recordArg(args) });
    return out;
  }
  if (SEARCH_COMMANDS.has(name)) {
    const out: ToolSource[] = [{ source: "search", sense: "taste", name, target: firstArgTarget(args) }];
    if (hasRecordArg(args)) out.push({ source: "record", sense: "hearing", name, target: recordArg(args) });
    return out;
  }
  if (name === "wc") {
    const taste = wcLineFlag(args);
    const out: ToolSource[] = [{ source: taste ? "search" : "read", sense: taste ? "taste" : "sight",
      name, target: firstArgTarget(args) }];
    if (hasRecordArg(args)) out.push({ source: "record", sense: "hearing", name, target: recordArg(args) });
    return out;
  }
  if (name === "git") {
    const { sub, rest } = gitSubcommand(args);
    if (sub === "status" || sub === "diff") {
      const out: ToolSource[] = [{ source: "read", sense: "sight", name: `git ${sub}`, target: firstArgTarget(rest) }];
      if (hasRecordArg(rest)) out.push({ source: "record", sense: "hearing", name: `git ${sub}`, target: recordArg(rest) });
      return out;
    }
    if (["log", "show", "blame"].includes(sub)) {
      return [{ source: "git_log", sense: "hearing", name: `git ${sub}`, target: firstArgTarget(rest) }];
    }
    if (sub === "ls-files" || sub === "grep") {
      const out: ToolSource[] = [{ source: "search", sense: "taste", name: `git ${sub}`, target: firstArgTarget(rest) }];
      if (hasRecordArg(rest)) out.push({ source: "record", sense: "hearing", name: `git ${sub}`, target: recordArg(rest) });
      return out;
    }
    if (GIT_NO_CHANNEL.has(sub)) return [];
    return [{ source: "command", sense: "touch", name: "git", target: sub || firstArgTarget(args) }];
  }
  return [{ source: "command", sense: "touch", name: invocation.raw, target: firstArgTarget(args) }];
}

function commandSources(command: string, depth = 0): ToolSource[] {
  const out: ToolSource[] = [];
  for (const invocation of commandInvocations(command)) {
    out.push(...invocationSources(invocation, depth));
  }
  return out;
}

/** Shell-aware command senses, unioned across compound segments and recursive bash -c. */
export function commandSenses(command: string): Sense[] {
  const senses: Sense[] = [];
  for (const source of commandSources(String(command ?? ""))) {
    if (source.sense && !senses.includes(source.sense)) senses.push(source.sense);
  }
  return SENSES.filter((sense) => senses.includes(sense));
}

function agentNameOf(a: any): string {
  const raw = a?.agent ?? a?.input?.agent ?? a?.params?.agent ?? "";
  return String(raw ?? "").trim().toLowerCase().replace(/_/g, "-");
}

function directReadTarget(a: any, raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  return firstStringField(a, ["path", "file_path", "pattern", "command"]) ?? firstStringLeaf(a);
}

function directFetchTarget(a: any): string | undefined {
  if (typeof a === "string") return extractUrl(a) ?? a;
  return firstStringField(a, ["url", "uri", "href", "page_url", "query", "q", "path", "file_path"]);
}

/** Shared tool/source recognition for channel counts, grounding, and source audits. */
export function toolSources(toolName: string, args: unknown): ToolSource[] {
  const rawName = String(toolName || "").toLowerCase();
  const name = normalizeToken(rawName);
  const a = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as any;
  if (name === "read") {
    const path = firstStringField(a, ["path", "file_path"]);
    const out: ToolSource[] = [{ source: "read", sense: "sight", name: rawName, target: path ?? directReadTarget(a, args) }];
    if (path && RECORD_PATH.test(path)) out.push({ source: "record", sense: "hearing", name: rawName, target: path });
    return out;
  }
  if (["grep", "find", "glob", "list", "ls"].includes(name)) {
    const path = firstStringField(a, ["path", "file_path"]);
    const target = directReadTarget(a, args);
    const out: ToolSource[] = [{ source: "search", sense: "taste", name: rawName, target }];
    if (path && RECORD_PATH.test(path)) out.push({ source: "record", sense: "hearing", name: rawName, target: path });
    return out;
  }
  if (["webfetch", "web_fetch", "fetch"].includes(name)) {
    return [{ source: "web_fetch", sense: "hearing", name: rawName, target: directFetchTarget(a) }];
  }
  if (["websearch", "web_search", "search"].includes(name)) {
    return [{ source: "web_search", sense: "hearing", name: rawName, target: directFetchTarget(a) }];
  }
  if (["task", "subagent", "agent"].includes(name)) {
    const agent = agentNameOf(a);
    const source = AGENT_HEARING.get(agent);
    if (!source) return [];
    return [{ source, sense: "hearing", name: rawName, target: agent }];
  }
  if (["shell", "bash", "powershell"].includes(name)) {
    const command = typeof a.command === "string" ? a.command
      : (typeof a.cmd === "string" ? a.cmd : (typeof args === "string" ? args : ""));
    return command ? commandSources(command) : [];
  }
  if (isCodemodeToolName(rawName)) return codemodeSources(args);
  if (name === "edit" || name === "write" || name === "patch") return [];
  if (rawName.startsWith("mcp__") || rawName.includes("__")) {
    const mcp = classifyMcpTool(rawName);
    if (mcp) {
      mcp.target = directFetchTarget(a);
      return [mcp];
    }
  }
  return [];
}

export function channelsForTool(toolName: string, args: unknown): Sense[] {
  const senses: Sense[] = [];
  for (const source of toolSources(toolName, args)) {
    if (source.sense && !senses.includes(source.sense)) senses.push(source.sense);
  }
  return SENSES.filter((sense) => senses.includes(sense));
}

export function isWriteTool(toolName: string): boolean {
  const name = String(toolName || "").toLowerCase();
  if (name === "edit" || name === "write" || name === "patch") return true;
  if (name === "shell" || name === "bash" || name === "powershell") return true;
  return false;
}
