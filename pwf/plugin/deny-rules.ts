/** Runtime evaluator for carried Claude permission deny rules.
 *
 * Parsing is strict: an unknown, unreadable, or malformed rule in a carried
 * manifest fails closed instead of being skipped. Shell command inspection
 * reuses guards.ts/heavy.ts parsing helpers rather than implementing a second
 * shell parser.
 */
import { existsSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { realPath } from "./dispatch-guard.ts";
import { commandInvocations, parseShellCommands } from "./heavy.ts";
import { parseGuardShellCommands, resolveBashTarget, scanBashRedirections } from "./guards.ts";

export const CLAUDE_TO_PI_TOOL: Record<string, string> = {
  Read: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  Bash: "bash",
  Grep: "grep",
  Glob: "find",
  LS: "ls",
  Task: "subagent",
  Agent: "subagent",
  AskUserQuestion: "question",
  Question: "question",
};

const PI_TOOL_NAMES = new Set([
  "read", "write", "edit", "bash", "powershell", "grep", "find", "ls",
  "subagent", "question", "codemode", "tool_search", "workforce_done", "patch",
]);

const SUPPORTED_RULE_KINDS = new Set(["bash-prefix", "bash-glob", "path-glob", "mcp-exact", "tool"]);
const SUPPORTED_RULE_MATCHES = new Set(["prefix", "glob", "exact"]);

export interface ParsedDenyRule {
  tool: string;
  kind: "bash-prefix" | "bash-glob" | "path-glob" | "mcp-exact" | "tool";
  pattern: string;
  match: "prefix" | "glob" | "exact";
}

export interface DenyRuleEntry {
  id?: string;
  source?: string;
  raw?: unknown;
  parsed?: unknown;
  carried?: boolean;
  notProtectedInPi?: string;
}

export interface ValidatedDenyRule {
  id: string;
  raw: string;
  parsed: ParsedDenyRule;
  source?: string;
}

export interface DenyEvaluationContext {
  toolName: string;
  input?: unknown;
  cwd: string;
  /** The project the rules come from, when the session runs in a folder below it. */
  project?: string;
}

export interface DenyEvaluation {
  denied: boolean;
  reason?: string;
  ruleId?: string;
  raw?: string;
  failClosed?: boolean;
}

export class DenyRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DenyRuleError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizePiToolName(toolName: unknown): string {
  const raw = String(toolName ?? "").trim();
  if (!raw) return "";
  if (Object.prototype.hasOwnProperty.call(CLAUDE_TO_PI_TOOL, raw)) return CLAUDE_TO_PI_TOOL[raw];
  const lower = raw.toLowerCase();
  if (PI_TOOL_NAMES.has(lower)) return lower;
  if (lower.startsWith("mcp__") || lower.startsWith("mcp_")) return raw;
  return lower;
}

function normalizeRuleTool(tool: string): string | undefined {
  const raw = String(tool ?? "").trim();
  if (!raw) return undefined;
  if (Object.prototype.hasOwnProperty.call(CLAUDE_TO_PI_TOOL, raw)) return CLAUDE_TO_PI_TOOL[raw];
  const lower = raw.toLowerCase();
  if (PI_TOOL_NAMES.has(lower)) return lower;
  if (/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(raw)) return raw;
  return undefined;
}

/** Claude/MCP tool aliases used for exact MCP matching. Pi writes every `-` of a server or
 * tool name as `_` (mcp__my_server__x), Claude settings keep it (mcp__my-server__x). */
export function sameMcpToolName(a: string, b: string): boolean {
  const left = String(a ?? "").trim();
  const right = String(b ?? "").trim();
  if (!left || !right) return false;
  if (left === right) return true;
  const canon = (value: string) => value.startsWith("mcp")
    ? value.replace(/-/g, "_").replace(/^mcp__/, "mcp_").replace(/__/g, "_")
    : value;
  return canon(left) === canon(right);
}

/** Parse one Claude permission deny rule strictly. */
export function parseClaudeDenyRule(raw: unknown): ParsedDenyRule {
  if (typeof raw !== "string") throw new DenyRuleError("deny rule value is not a string");
  const text = raw.trim();
  if (!text) throw new DenyRuleError("deny rule is empty");
  if (/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(text)) {
    return { tool: text, kind: "mcp-exact", pattern: text, match: "exact" };
  }
  const match = /^([A-Za-z][A-Za-z0-9_]*)\s*(?:\((.*)\))?$/.exec(text);
  if (!match) throw new DenyRuleError(`deny rule syntax is not recognized: ${text}`);
  const toolRaw = match[1];
  const inner = match[2];
  if (inner === undefined) {
    const mapped = normalizeRuleTool(toolRaw);
    if (!mapped) throw new DenyRuleError(`bare deny tool ${toolRaw} has no Pi equivalent`);
    return { tool: mapped, kind: "tool", pattern: toolRaw, match: "exact" };
  }
  const innerText = inner.trim();
  if (!innerText) throw new DenyRuleError(`deny rule for ${toolRaw} has an empty pattern`);
  if (innerText.includes("\0")) throw new DenyRuleError(`deny rule for ${toolRaw} contains a NUL byte`);
  if (toolRaw.toLowerCase() === "bash") {
    if (innerText.endsWith(":*")) {
      const pattern = innerText.slice(0, -2).trim();
      if (!pattern) throw new DenyRuleError("Bash deny rule has an empty prefix");
      if (/[*?[]/.test(pattern)) return { tool: "bash", kind: "bash-glob", pattern, match: "glob" };
      return { tool: "bash", kind: "bash-prefix", pattern, match: "prefix" };
    }
    if (/[*?[]/.test(innerText)) return { tool: "bash", kind: "bash-glob", pattern: innerText, match: "glob" };
    return { tool: "bash", kind: "bash-prefix", pattern: innerText, match: "exact" };
  }
  if (toolRaw === "Edit" || toolRaw === "MultiEdit" || toolRaw === "Write" || toolRaw === "Read") {
    const mapped = CLAUDE_TO_PI_TOOL[toolRaw];
    const matchKind = /[*?[]/.test(innerText) ? "glob" : "exact";
    return { tool: mapped, kind: "path-glob", pattern: innerText, match: matchKind };
  }
  throw new DenyRuleError(`deny rule for tool ${toolRaw} is not supported in Pi`);
}

function normalizedParsed(parsed: ParsedDenyRule): ParsedDenyRule {
  return {
    tool: parsed.tool,
    kind: parsed.kind,
    pattern: parsed.pattern,
    match: parsed.match,
  };
}

function validateParsedShape(parsed: unknown, id: string): ParsedDenyRule {
  if (!isPlainObject(parsed)) throw new DenyRuleError(`deny rule ${id} has a non-object parsed field`);
  const tool = normalizeRuleTool(String(parsed.tool ?? ""));
  if (!tool) throw new DenyRuleError(`deny rule ${id} has unsupported tool ${String(parsed.tool ?? "")}`);
  const kind = String(parsed.kind ?? "");
  if (!SUPPORTED_RULE_KINDS.has(kind)) {
    throw new DenyRuleError(`deny rule ${id} has unknown kind ${kind || "(missing)"}`);
  }
  const match = String(parsed.match ?? "");
  if (!SUPPORTED_RULE_MATCHES.has(match)) {
    throw new DenyRuleError(`deny rule ${id} has unknown match ${match || "(missing)"}`);
  }
  const pattern = parsed.pattern;
  if (typeof pattern !== "string" || !pattern.trim()) {
    throw new DenyRuleError(`deny rule ${id} has a missing or non-string pattern`);
  }
  if (kind === "mcp-exact" && !/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(tool)) {
    throw new DenyRuleError(`deny rule ${id} mcp-exact tool is malformed`);
  }
  if (kind === "tool" && tool.startsWith("mcp__")) {
    throw new DenyRuleError(`deny rule ${id} tool kind cannot target an MCP tool`);
  }
  if ((kind === "bash-prefix" || kind === "bash-glob") && tool !== "bash") {
    throw new DenyRuleError(`deny rule ${id} bash rule targets non-bash tool ${tool}`);
  }
  if (kind === "path-glob" && !["edit", "write", "read"].includes(tool)) {
    throw new DenyRuleError(`deny rule ${id} path rule targets unsupported tool ${tool}`);
  }
  return {
    tool,
    kind: kind as ParsedDenyRule["kind"],
    pattern,
    match: match as ParsedDenyRule["match"],
  };
}

/** Validate one manifest denyRules entry; returns null for an explicitly non-carried rule. */
export function validateClaudeDenyRuleEntry(entry: unknown, index = 0): ValidatedDenyRule | null {
  if (!isPlainObject(entry)) throw new DenyRuleError(`denyRules[${index}] is not an object`);
  const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `denyRules[${index}]`;
  if (typeof entry.raw !== "string") throw new DenyRuleError(`deny rule ${id} raw value is not a string`);
  const carried = entry.carried !== false;
  if (!carried) {
    if (typeof entry.notProtectedInPi === "string" && entry.notProtectedInPi.trim()) return null;
    throw new DenyRuleError(`deny rule ${id} is not carried and has no NOT PROTECTED reason`);
  }
  let parsed: ParsedDenyRule;
  try {
    parsed = parseClaudeDenyRule(entry.raw);
  } catch (error) {
    throw new DenyRuleError(`deny rule ${id} is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (entry.parsed !== undefined && entry.parsed !== null) {
    const explicit = validateParsedShape(entry.parsed, id);
    const expected = normalizedParsed(parsed);
    if (JSON.stringify(explicit) !== JSON.stringify(expected)) {
      throw new DenyRuleError(`deny rule ${id} parsed fields do not match raw rule ${entry.raw}`);
    }
    parsed = explicit;
  }
  return {
    id,
    raw: entry.raw,
    parsed,
    ...(typeof entry.source === "string" ? { source: entry.source } : {}),
  };
}

/** Validate every rule in a manifest. Throws DenyRuleError naming the offending rule. */
export function validateManifestDenyRules(manifestOrRules: unknown): ValidatedDenyRule[] {
  let rules: unknown;
  if (Array.isArray(manifestOrRules)) rules = manifestOrRules;
  else if (isPlainObject(manifestOrRules)) {
    if (manifestOrRules.denyRules === undefined) rules = [];
    else rules = manifestOrRules.denyRules;
  } else {
    throw new DenyRuleError("manifest is not an object");
  }
  if (!Array.isArray(rules)) throw new DenyRuleError("manifest denyRules is not a list");
  const out: ValidatedDenyRule[] = [];
  for (let index = 0; index < rules.length; index++) {
    const validated = validateClaudeDenyRuleEntry(rules[index], index);
    if (validated) out.push(validated);
  }
  return out;
}

function escapeRegExp(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

/** Translate a glob (including globstar ** and character classes) to an anchored RegExp. */
export function globToRegExp(pattern: string, pathMode = false): RegExp {
  const text = String(pattern ?? "");
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (ch === "*") {
      if (text[index + 1] === "*") {
        index++;
        if (pathMode && text[index + 1] === "/") {
          index++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += pathMode ? "[^/]*" : ".*";
      }
      continue;
    }
    if (ch === "?") {
      out += pathMode ? "[^/]" : ".";
      continue;
    }
    if (ch === "[") {
      let end = index + 1;
      if (text[end] === "!" || text[end] === "^") end++;
      if (text[end] === "]") end++;
      while (end < text.length && text[end] !== "]") end++;
      if (end >= text.length) {
        out += "\\[";
        continue;
      }
      let cls = text.slice(index + 1, end);
      if (cls.startsWith("!")) cls = "^" + cls.slice(1);
      out += `[${cls.replace(/\\/g, "\\\\")}]`;
      index = end;
      continue;
    }
    out += escapeRegExp(ch);
  }
  return new RegExp("^" + out + "$");
}

function patternTokens(pattern: string): string[] {
  try {
    const segments = parseShellCommands(pattern);
    if (segments.length) return segments[0];
  } catch { /* fall through to whitespace split */ }
  return pattern.trim().split(/\s+/).filter(Boolean);
}

function matchesBashWords(words: string[], parsed: ParsedDenyRule): boolean {
  if (!words.length) return false;
  if (parsed.kind === "bash-glob") {
    const pattern = parsed.pattern;
    const joined = words.join(" ").trim();
    return globToRegExp(pattern, false).test(joined);
  }
  const tokens = patternTokens(parsed.pattern);
  if (!tokens.length || words.length < tokens.length) return false;
  for (let index = 0; index < tokens.length; index++) {
    if (words[index] !== tokens[index]) return false;
  }
  if (parsed.match === "exact") return words.length === tokens.length;
  return true;
}

const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);

function bashCommandMatches(command: string, parsed: ParsedDenyRule, depth = 0): boolean {
  const text = String(command ?? "");
  if (!text.trim()) return false;
  for (const segment of parseGuardShellCommands(text)) {
    const scan = scanBashRedirections(segment.tokens);
    const words = segment.tokens
      .filter((_token, index) => !scan.consumed.has(index))
      .map((token) => token.value);
    if (matchesBashWords(words, parsed)) return true;
  }
  for (const invocation of commandInvocations(text)) {
    const words = [invocation.name, ...invocation.args];
    if (matchesBashWords(words, parsed)) return true;
    if (parsed.kind === "bash-glob") {
      const rawJoined = [invocation.raw, ...invocation.args].join(" ");
      if (globToRegExp(parsed.pattern, false).test(rawJoined)) return true;
    }
    if (depth < 3 && SHELL_WRAPPERS.has(invocation.name)) {
      const codeIndex = invocation.args.findIndex((arg) => arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
      if (codeIndex >= 0 && codeIndex + 1 < invocation.args.length) {
        if (bashCommandMatches(invocation.args[codeIndex + 1], parsed, depth + 1)) return true;
      }
    }
  }
  return false;
}

function normalizePathPattern(pattern: string): string {
  let text = String(pattern ?? "").replace(/\\/g, "/").trim();
  while (text.startsWith("./")) text = text.slice(2);
  return text;
}

/** Tools a path rule covers besides its own: Claude Code applies an Edit rule to every tool that
 * edits files, and a Read rule also to Edit and Write. */
const PATH_RULE_ALSO: Record<string, string[]> = { edit: ["write"], read: ["edit", "write"] };

const ODD_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** One spelling per file name: Pi also opens a file whose name differs only in these. */
function plainName(path: string): string {
  return path.normalize("NFC").replace(ODD_SPACES, " ").replace(/\u2019/g, "'");
}

/** Where a path ends when all symbolic links are followed, for a file that does not exist too. */
function followLinks(path: string, depth = 0): string {
  const real = realPath(path);
  if (depth >= 8) return real;
  let link: string;
  try { link = readlinkSync(real); }
  catch { return real; }
  return followLinks(resolve(dirname(real), link), depth + 1);
}

/** The absolute path a file tool of Pi opens for this target. Pi also tries a few other
 * spellings of a name that does not exist. */
export function toolTargetPath(cwd: string, target: string): string {
  let path = target;
  if (/^file:\/\//.test(path)) {
    try { path = fileURLToPath(path); }
    catch { /* Pi cannot open it either */ }
  } else if (path === "~" || path.startsWith("~/")) path = join(homeDir(), path.slice(1));
  const spaced = path.replace(ODD_SPACES, " ");
  const written = resolve(cwd, path);
  return [path, spaced].flatMap((name) => {
    const decomposed = name.normalize("NFD");
    return [name, name.replace(/ (AM|PM)\./gi, "\u202F$1."), decomposed,
      name.replace(/'/g, "\u2019"), decomposed.replace(/'/g, "\u2019")];
  }).map((name) => resolve(cwd, name)).find((name) => existsSync(name)) ?? written;
}

/** The absolute paths a tool target stands for: as written, and where it really ends. */
function targetPlaces(cwd: string, target: string): string[] {
  const written = toolTargetPath(cwd, target);
  return [...new Set([written, followLinks(written)])].map(plainName);
}

function homeDir(): string {
  return process.env.HOME || homedir();
}

/** The folder a path rule starts from, and its pattern below that folder. */
function pathRuleAnchor(project: string, rulePattern: string): { base: string; pattern: string } {
  let pattern = normalizePathPattern(rulePattern);
  let base = resolve(project);
  if (pattern.startsWith("//")) { base = "/"; pattern = pattern.slice(2); }
  else if (pattern.startsWith("~/")) { base = homeDir(); pattern = pattern.slice(2); }
  else if (pattern.startsWith("/")) pattern = pattern.slice(1);
  // A bare name, and one folder before `/**`, count at any depth, as in Claude Code.
  else if (/^(?!\.\.?(?:\/|$))[^/]+(?:\/(?:\*\*)?)?$/.test(pattern)) pattern = `**/${pattern}`;
  pattern = posix.normalize(pattern).replace(/\/$/, "");
  while (pattern.startsWith("../")) { base = dirname(base); pattern = pattern.slice(3); }
  return { base, pattern: plainName(pattern) };
}

/** A path rule names files below its own folder only; a folder it names covers what is in it. */
function pathRuleMatches(project: string, cwd: string, target: string, parsed: ParsedDenyRule): boolean {
  const { base, pattern } = pathRuleAnchor(project, parsed.pattern);
  const regexp = globToRegExp(pattern, true);
  for (const root of new Set([base, realPath(base)])) {
    for (const place of targetPlaces(cwd, target)) {
      const rel = relative(plainName(root), place);
      if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
      const parts = rel.split("/");
      if (parts.some((_part, index) => regexp.test(parts.slice(0, index + 1).join("/")))) return true;
    }
  }
  return false;
}

function targetPaths(input: unknown): string[] {
  const data = isPlainObject(input) ? input : {};
  const targets: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim() && !targets.includes(value)) targets.push(value);
  };
  add(data.path);
  add(data.file_path);
  add(data.filePath);
  if (Array.isArray(data.edits)) {
    for (const edit of data.edits) {
      if (isPlainObject(edit)) {
        add(edit.path);
        add(edit.file_path);
        add(edit.filePath);
      }
    }
  }
  return targets;
}

function evaluateRule(rule: ValidatedDenyRule, context: DenyEvaluationContext): DenyEvaluation | undefined {
  const { parsed } = rule;
  const rawTool = String(context.toolName ?? "");
  const piTool = normalizePiToolName(rawTool);
  const input = isPlainObject(context.input) ? context.input : {};
  const denied = (): DenyEvaluation => ({
    denied: true,
    reason: `Claude deny rule ${rule.id} (${rule.raw}) blocks ${rawTool || "this tool"}`,
    ruleId: rule.id,
    raw: rule.raw,
  });
  const failClosed = (message: string): DenyEvaluation => ({
    denied: true,
    reason: `Claude deny rule ${rule.id} (${rule.raw}) fail-closed: ${message}`,
    ruleId: rule.id,
    raw: rule.raw,
    failClosed: true,
  });
  if (parsed.kind === "mcp-exact") {
    return sameMcpToolName(parsed.pattern, rawTool) || sameMcpToolName(parsed.tool, rawTool)
      ? denied() : undefined;
  }
  if (parsed.kind === "tool") {
    return piTool === parsed.tool ? denied() : undefined;
  }
  if (parsed.kind === "bash-prefix" || parsed.kind === "bash-glob") {
    if (!["bash", "shell", "powershell"].includes(piTool)) return undefined;
    const command = typeof input.command === "string" ? input.command
      : typeof input.cmd === "string" ? input.cmd : undefined;
    if (command === undefined) return failClosed("bash tool input has no command string");
    return bashCommandMatches(command, parsed) ? denied() : undefined;
  }
  if (parsed.kind === "path-glob") {
    if (piTool !== parsed.tool && !PATH_RULE_ALSO[parsed.tool]?.includes(piTool)) return undefined;
    return targetPaths(input).some((target) => pathRuleMatches(context.project ?? context.cwd, context.cwd, target, parsed)) ? denied() : undefined;
  }
  return failClosed(`unsupported deny rule kind ${String((parsed as any).kind)}`);
}

/** Evaluate all carried deny rules; malformed manifests/rules fail closed. */
export function evaluateClaudeDenyRules(
  manifestOrRules: unknown,
  context: DenyEvaluationContext,
): DenyEvaluation | undefined {
  let rules: ValidatedDenyRule[];
  try {
    rules = validateManifestDenyRules(manifestOrRules);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      denied: true,
      failClosed: true,
      reason: `Claude deny rules fail-closed: ${message}; run pwf convert again to repair the manifest.`,
    };
  }
  for (const rule of rules) {
    const result = evaluateRule(rule, context);
    if (result?.denied) return result;
  }
  return undefined;
}

export const evaluateDenyRules = evaluateClaudeDenyRules;

/** Resolve a bash target the same way guards.ts does, exposed for deny tests. */
export function resolveDenyBashTarget(target: string, cwd: string): string {
  return resolveBashTarget(target, cwd);
}
