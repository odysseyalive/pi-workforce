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
import { parseGuardShellCommands, resolveBashTarget } from "./guards.ts";
import { shellCommands } from "./shell-words.ts";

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

const MAX_PATTERN_CHARS = 1000;
/** Time all rules may take for one call. */
const RULE_BUDGET_MS = 1000;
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
  if (innerText.length > MAX_PATTERN_CHARS) throw new DenyRuleError(`deny rule for ${toolRaw} is longer than ${MAX_PATTERN_CHARS} characters`);
  try { globMatcher(innerText); }
  catch { throw new DenyRuleError(`deny rule for ${toolRaw} has a character class that cannot be read`); }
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

type GlobStep = { kind: "char"; char: string } | { kind: "any" | "star" | "rest" | "folders" } | { kind: "class"; test: RegExp };

/** Matcher for a glob (with globstar ** and character classes) over a whole text, or with
 * `folders` over a path or any folder it lies in. It keeps the set of places it can be in, so no
 * pattern makes it slow, and `*` also covers line breaks. */
export function globMatcher(pattern: string, pathMode = false): { test(text: string, folders?: boolean): boolean } {
  const steps: GlobStep[] = [];
  for (let index = 0; index < pattern.length; index++) {
    const ch = pattern[index];
    if (ch === "*") {
      if (pattern[index + 1] !== "*") { steps.push({ kind: pathMode ? "star" : "rest" }); continue; }
      while (pattern[index + 1] === "*") index++;
      if (pathMode && pattern[index + 1] === "/") { index++; steps.push({ kind: "folders" }); }
      else steps.push({ kind: "rest" });
    } else if (ch === "?") steps.push({ kind: "any" });
    else if (ch === "[") {
      let end = index + 1;
      if (pattern[end] === "!" || pattern[end] === "^") end++;
      if (pattern[end] === "]") end++;
      while (end < pattern.length && pattern[end] !== "]") end++;
      if (end >= pattern.length) { steps.push({ kind: "char", char: ch }); continue; }
      const body = pattern.slice(index + 1, end).replace(/^!/, "^").replace(/[\\\]]/g, "\\$&");
      steps.push({ kind: "class", test: new RegExp(`^[${body}]$`) });
      index = end;
    } else steps.push({ kind: "char", char: ch });
  }
  const fits = (step: GlobStep, ch: string): boolean =>
    step.kind === "char" ? step.char === ch : step.kind === "any" || (step.kind === "class" && step.test.test(ch));
  // Outside paths every star takes anything, so only the last one ever has to take more.
  if (!pathMode) return { test(text: string): boolean {
    let step = 0;
    let star = -1;
    let resume = 0;
    for (let at = 0; at < text.length;) {
      if (steps[step]?.kind === "rest") { star = step++; resume = at; }
      else if (steps[step] && fits(steps[step], text[at])) { step++; at++; }
      else if (star >= 0) { step = star + 1; at = ++resume; }
      else return false;
    }
    while (steps[step]?.kind === "rest") step++;
    return step === steps.length;
  } };
  return { test(text: string, folders = false): boolean {
    // Place 2i stands before step i, place 2i+1 inside a run of folders that step i consumes.
    const enter = (places: Set<number>, place: number): void => {
      while (!places.has(place)) {
        places.add(place);
        const kind = steps[place >> 1]?.kind;
        if (place & 1 || (kind !== "star" && kind !== "rest" && kind !== "folders")) return;
        if (kind === "folders") places.add(place + 1);
        place += 2;
      }
    };
    let places = new Set<number>();
    enter(places, 0);
    for (const ch of text.split("")) {
      if (folders && ch === "/" && places.has(steps.length * 2)) return true;
      const next = new Set<number>();
      for (const place of places) {
        const step = steps[place >> 1];
        if (!step) continue;
        if (place & 1) {
          next.add(place);
          if (ch === "/") enter(next, place + 1);
        } else if (step.kind === "rest" || (step.kind === "star" && ch !== "/")) enter(next, place);
        else if (fits(step, ch) && (step.kind === "char" || ch !== "/")) {
          enter(next, place + 2);
        }
      }
      if (!next.size) return false;
      places = next;
    }
    return places.has(steps.length * 2);
  } };
}

function patternTokens(pattern: string): string[] {
  try {
    const segments = parseShellCommands(pattern);
    if (segments.length) return segments[0];
  } catch { /* fall through to whitespace split */ }
  return pattern.trim().split(/\s+/).filter(Boolean);
}

function matchesBashWords(words: string[], { raw, parsed }: ValidatedDenyRule): boolean {
  if (!words.length) return false;
  // `git push *` also names the bare `git push`; so does `:*` behind any pattern.
  const open = /^([^*?[]*\S) \*$/.exec(parsed.pattern)?.[1];
  if (parsed.kind === "bash-glob" && open === undefined) {
    const joined = words.join(" ").trim();
    return globMatcher(parsed.pattern).test(joined) ||
      (/:\*\)\s*$/.test(raw) && globMatcher(`${parsed.pattern} *`).test(joined));
  }
  const tokens = patternTokens(open ?? parsed.pattern);
  if (!tokens.length || tokens.some((token, index) => words[index] !== token)) return false;
  return open !== undefined || parsed.match !== "exact" || words.length === tokens.length;
}

function bashCommandMatches(command: string, rule: ValidatedDenyRule): boolean {
  if (shellCommands(command).some((words) => matchesBashWords(words, rule))) return true;
  if (commandInvocations(command).some(({ name, args }) => matchesBashWords([name, ...args], rule))) return true;
  // A pattern can also name what is no word of a command, such as the target of a redirection.
  return rule.parsed.kind === "bash-glob" && [command, ...parseGuardShellCommands(command)
    .map(({ tokens }) => tokens.map(({ value }) => value).join(" "))].some((text) => globMatcher(rule.parsed.pattern).test(text.trim()));
}

function normalizePathPattern(pattern: string): string {
  let text = String(pattern ?? "").replace(/\\/g, "/").trim();
  while (text.startsWith("./")) text = text.slice(2);
  return text;
}

/** Tools a path rule covers besides its own: Claude Code applies an Edit rule to every tool that
 * edits files, and a Read rule also to Edit, Write and Grep. */
const PATH_RULE_ALSO: Record<string, string[]> = { edit: ["write"], read: ["edit", "write", "grep"] };

const ODD_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** One spelling per file name: Pi also opens a file whose name differs only in these. */
function plainName(path: string): string {
  return path.normalize("NFC").replace(ODD_SPACES, " ").replace(/\u2019/g, "'");
}

/** Where a path ends when all symbolic links are followed, for a file that does not exist too. */
export function followLinks(path: string, depth = 0): string {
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
  const glob = globMatcher(pattern, true);
  for (const root of new Set([base, realPath(base)])) {
    for (const place of targetPlaces(cwd, target)) {
      const rel = relative(plainName(root), place);
      if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
      if (glob.test(rel, true)) return true;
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
    return bashCommandMatches(command, rule) ? denied() : undefined;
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
  const started = Date.now();
  for (const rule of rules) {
    if (Date.now() - started > RULE_BUDGET_MS) {
      return { denied: true, failClosed: true, reason: "The Claude deny rules of this project take too long to check." };
    }
    const result = evaluateRule(rule, context);
    if (result?.denied) return result;
  }
  return undefined;
}

/** The result of a grep over a folder without the lines of files that a Read rule denies. */
export function withoutDeniedLines(
  rules: ValidatedDenyRule[], context: DenyEvaluationContext, text: string,
): { text: string; removed: number } {
  const reads = rules.filter((rule) => rule.parsed.kind === "path-glob" && rule.parsed.tool === "read");
  const input = isPlainObject(context.input) ? context.input : {};
  const folder = toolTargetPath(context.cwd, typeof input.path === "string" && input.path ? input.path : ".");
  const known = new Map<string, boolean>();
  const denied = (name: string): boolean => {
    const before = known.get(name);
    if (before !== undefined) return before;
    const result = reads.some((rule) => pathRuleMatches(context.project ?? context.cwd, context.cwd, join(folder, name), rule.parsed));
    known.set(name, result);
    return result;
  };
  const lines = text.split("\n");
  // `name:12: text`, or `name-12- text` for a line of context. The name can hold such a part itself.
  const kept = !reads.length ? lines : lines.filter((line) =>
    ![...line.matchAll(/([:-])\d+\1 /g)].slice(0, 20).some((part) => denied(line.slice(0, part.index))));
  return { text: kept.join("\n"), removed: lines.length - kept.length };
}

export const evaluateDenyRules = evaluateClaudeDenyRules;

/** Resolve a bash target the same way guards.ts does, exposed for deny tests. */
export function resolveDenyBashTarget(target: string, cwd: string): string {
  return resolveBashTarget(target, cwd);
}
