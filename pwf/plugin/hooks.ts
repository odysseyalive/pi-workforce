/** Runtime runner for carried Claude hooks and deny rules. The events that are not a tool call
 * are in session-hooks.ts.
 *
 * Registered before registerGuards in index.ts so PreToolUse/PostToolUse rules
 * apply to main sessions, children, print/json/rpc modes, and codemode nested
 * tool calls. Hooks run asynchronously (never spawnSync); all matching hooks of
 * a call run concurrently and the call waits for all blocking hooks.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRefusedResult } from "./bash-refusal.ts";
import { agentDir } from "./config.ts";
import { approveCommand, forgetProject, hookDecision, recordedGuards, storeGuards, type GuardRecord } from "./hook-approval.ts";
import { guardsLostReason, isConversionGone, isWayBack, settingsNotice } from "./hook-list.ts";
import { evaluateClaudeDenyRules, normalizePiToolName, sameMcpToolName, toolTargetPath, validateManifestDenyRules, withoutDeniedLines, type ValidatedDenyRule } from "./deny-rules.ts";
import { MAX_REGEX_TEXT, regexRefusal } from "./regex-cost.ts";
import { reportDegrade, reportNotice } from "./report.ts";
import { readBytesNoFollow, sha256 } from "./state.ts";

export const CLAUDE_HOOKS_MANIFEST_REL = ".pi/workforce/claude-hooks.json";
export const CLAUDE_HOOKS_LAST_GOOD_RELS = [
  ".pi/workforce/claude-hooks.last-good.json",
  ".pi/workforce/last-good/claude-hooks.json",
];
const MANIFEST_REPORT_REL = ".pi/workforce/convert-report.json";
const MAX_HOOK_OUTPUT_BYTES = 1024 * 1024;
/** A bigger list, a longer matcher or more hooks are no list a person made. */
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_MATCHER_CHARS = 1000;
const MAX_HOOKS = 1000;
const MAX_COMMAND_CHARS = 2000;
/** Hooks that do not run are named one by one at the start of a session, up to this many. */
const MAX_FAULT_LINES = 5;
/** Time all matchers of one call may take together. */
const MATCH_BUDGET_MS = 1000;
const HOOK_TIMEOUT_DEFAULTS: Record<string, number> = {
  UserPromptSubmit: 30,
  SessionEnd: 1.5,
};
const DEFAULT_HOOK_TIMEOUT_SEC = 600;
const SESSION_END_MAX_SEC = 60;
/** A timer beyond 24 days would go off at once. */
const MAX_TIMER_SEC = 2_000_000;
/** How long output is still read after a hook has ended, as in Claude Code. */
const HOOK_DRAIN_MS = 10_000;
/** Longest text of one hook that is handed to the model, as in Claude Code. */
const MAX_HOOK_CONTEXT_CHARS = 10_000;
/** Set in the environment of a session whose project the user did not trust, so its agents know. */
const HOOKS_UNTRUSTED_ENV = "PI_WORKFORCE_HOOKS_UNTRUSTED";

export interface HookEntry {
  id: string;
  dedupeKey?: string;
  event: string;
  matcher: string;
  matcherKind?: string;
  matcherField?: string | null;
  matcherValues?: unknown;
  matcherSemantics?: unknown;
  piEvent?: string | null;
  piEvents?: string[];
  command: string;
  /** The script as the settings write it; absent for an inline command. */
  script?: string;
  args: string[];
  env: Record<string, string>;
  timeoutSec: number | null;
  statusMessage?: string;
  async: boolean;
  onFailure: "block" | "report";
  origin?: Record<string, unknown>;
  scope?: { kind: string; name?: string };
  sources?: string[];
  carried: boolean;
  notProtectedInPi?: string;
}

export interface HooksManifest {
  version: 1;
  project?: string;
  convertedAt?: string;
  sourceFiles?: string[];
  hooks: HookEntry[];
  denyRules: unknown[];
  unavailable?: unknown[];
  [key: string]: unknown;
}

export type ManifestLoadResult =
  | { state: "absent"; manifest: undefined; hooks: HookEntry[]; denyRules: unknown[]; validDenyRules: ValidatedDenyRule[] }
  | { state: "ok"; sha256: string; /** Hooks that cannot run here, with the reason. */ faults: string[]; manifest: HooksManifest; hooks: HookEntry[]; denyRules: unknown[]; validDenyRules: ValidatedDenyRule[] }
  | { state: "error"; reason: string; repair: string; manifest?: undefined; hooks: []; denyRules: []; validDenyRules: [] };

export interface ClaudeHooksOptions {
  activeAgent?: string;
  activeSkills?: string[] | (() => string[]);
}

interface ClaudeToolInvocation {
  claudeToolName: string;
  toolInput: unknown;
  canonical: boolean;
  aliasGroup?: string;
}

export interface HookProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface ParsedHookOutput {
  json?: Record<string, any>;
  plain: string;
}

export interface InterpretedHookOutput {
  decision: "none" | "allow" | "ask" | "deny";
  reason?: string;
  additionalContext: string[];
  failureNotice?: string;
  failClosed: boolean;
  plainToModel: string;
  /** `continue: false`: the hook wants the turn to end. */
  endTurn: boolean;
  /** Text for the user (`systemMessage`). */
  systemMessage?: string;
  suppressOriginalPrompt: boolean;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const asCode = (ch: string): string => `\\u{${ch.codePointAt(0)!.toString(16)}}`;

/** Text for the user with every control character and direction mark written out: with them a hook
 * could draw over its own command or turn it around. Line breaks, tabs and other text stay. */
export function showHidden(text: string): string {
  return text.replace(/\r\n/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, asCode);
}

function oneLine(value: unknown): string {
  return showHidden(String(value ?? "")).replace(/\s+/g, " ").trim();
}

function clip(value: string, max = 4000): string {
  return value.length > max ? value.slice(0, max - 3) + "..." : value;
}

function oneLineOf(value: unknown, max = 300): string {
  return clip(oneLine(value), max);
}

/** The script a message about this hook names, with the hook id behind it. An inline command is
 * not repeated: it can hold a secret. */
function hookLabel(hook: HookEntry): string {
  const script = hook.script?.replace(/^\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})\//, "")
    ?? (hook.args.length ? hook.command : "inline command");
  return `${script} (${hook.id})`;
}

export function resolveHookTimeoutSec(hook: { event?: string; timeoutSec?: unknown }): number {
  const configured = hook?.timeoutSec;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    // Leaving a session never waits longer than this, whatever the hook asks for.
    return Math.min(configured, hook.event === "SessionEnd" ? SESSION_END_MAX_SEC : MAX_TIMER_SEC);
  }
  return HOOK_TIMEOUT_DEFAULTS[String(hook?.event ?? "")] ?? DEFAULT_HOOK_TIMEOUT_SEC;
}

export function plainStdoutVisibleToModel(eventName: string): boolean {
  return eventName === "SessionStart" || eventName === "UserPromptSubmit";
}

export function parseHookOutput(stdout: string): ParsedHookOutput {
  const text = String(stdout ?? "");
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) return { json: parsed, plain: "" };
    } catch { /* broken JSON is plain output, not failure */ }
  }
  return { plain: text };
}

/** Exact tokens of a matcher, or undefined when Claude Code reads it as a regular expression.
 * A `*` that stands alone between separators is a token, as the converter reads it. */
function matcherTokens(matcher: string): string[] | undefined {
  return /^(?:[A-Za-z0-9_\-\s,|]|(?<![^\s,|])\*(?![^\s,|]))+$/.test(matcher)
    ? matcher.split(/[|,]/).map((token) => token.trim()).filter(Boolean) : undefined;
}

/** Read every `-` outside a character class as `[-_]`: Pi's MCP tool names have no `-`. */
function relaxHyphens(pattern: string): string {
  let out = "";
  let inClass = false;
  for (let index = 0; index < pattern.length; index++) {
    const ch = pattern[index];
    if (ch === "\\") {
      const next = pattern[++index] ?? "";
      out += next === "-" && !inClass ? "[-_]" : ch + next;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    out += ch === "-" && !inClass ? "[-_]" : ch;
  }
  return out;
}

/** The tool name a hook script receives when its matcher matches, else undefined. Scripts look
 * for the spelling of the settings: that is the matching token, or for a regular expression or
 * a wildcard the name with the configured server name (`configuredName`). */
export function matchedClaudeToolName(
  matcher: unknown, claudeToolName: string, configuredName = claudeToolName,
): string | undefined {
  const text = String(matcher ?? "");
  const trimmed = text.trim();
  if (trimmed === "" || trimmed === "*") return configuredName;
  const mcp = claudeToolName.startsWith("mcp");
  const tokens = matcherTokens(text);
  if (tokens) {
    if (!tokens.length || tokens.includes("*")) return configuredName;
    return tokens.find((token) => token === claudeToolName ||
      (mcp && token.startsWith("mcp") && sameMcpToolName(token, claudeToolName)));
  }
  // A regular expression is not tried on a very long name: then the hook runs, to be safe.
  if (Math.max(configuredName.length, claudeToolName.length) > MAX_REGEX_TEXT) return configuredName;
  const matches = new RegExp(text).test(configuredName) ||
    (mcp && new RegExp(relaxHyphens(text)).test(claudeToolName));
  return matches ? configuredName : undefined;
}

export function matchClaudeHookMatcher(matcher: unknown, claudeToolName: string): boolean {
  return matchedClaudeToolName(matcher, claudeToolName) !== undefined;
}

/** Pi's MCP tool name with the server name as the MCP configuration writes it, when known. */
function configuredMcpToolName(cwd: string, toolName: string): string {
  if (!toolName.startsWith("mcp__")) return toolName;
  let server = "";
  for (const path of [join(cwd, ".mcp.json"), join(cwd, ".pi", "mcp.json"), join(agentDir(), "mcp.json")]) {
    let servers: unknown;
    try { servers = JSON.parse(readBytesNoFollow(path).toString("utf8"))?.mcpServers; }
    catch { continue; }
    if (!isPlainObject(servers)) continue;
    for (const name of Object.keys(servers)) {
      const piPrefix = `mcp__${name.replace(/[^A-Za-z0-9_]/g, "_")}__`;
      if (name.length > server.length && toolName.startsWith(piPrefix)) server = name;
    }
  }
  return server ? `mcp__${server}__${toolName.slice(`mcp__${server}__`.length)}` : toolName;
}

function matcherFault(matcher: unknown): string | undefined {
  if (typeof matcher !== "string") return "its matcher is not a text";
  if (matcher.length > MAX_MATCHER_CHARS) return `its matcher is longer than ${MAX_MATCHER_CHARS} characters`;
  if (["", "*"].includes(matcher.trim()) || matcherTokens(matcher)) return undefined;
  const refusal = regexRefusal(matcher);
  if (refusal) return refusal;
  try { new RegExp(matcher); }
  catch { return "its matcher is no regular expression of JavaScript"; }
  return undefined;
}

const isTextList = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === "string");
const isTextTable = (value: unknown): boolean => isPlainObject(value) && Object.values(value).every((item) => typeof item === "string");

/** Why this hook cannot run in Pi, or undefined. The other hooks of the list are not touched by
 * it. `pwf convert` says the same beforehand (hook_fault in pwf/bin/hook_limits.py). */
export function hookFault(entry: unknown): string | undefined {
  if (!isPlainObject(entry)) return "it is no hook entry";
  if (typeof entry.event !== "string" || !entry.event.trim()) return "it names no event";
  const matcher = matcherFault(entry.matcher ?? "");
  if (matcher) return matcher;
  if (typeof entry.command !== "string" || !entry.command.trim()) return "it has no command";
  if ((entry.args ?? null) !== null && !isTextList(entry.args)) return "its args are no list of texts";
  if ((entry.env ?? null) !== null && !isTextTable(entry.env)) return "its env is no table of texts";
  const length = (entry.args ?? []).reduce((sum: number, arg: string) => sum + arg.length + 1, entry.command.length) +
    Object.entries(entry.env ?? {}).reduce((sum, [key, value]) => sum + key.length + String(value).length + 2, 0);
  if (length > MAX_COMMAND_CHARS) return `its command is longer than ${MAX_COMMAND_CHARS} characters: put it into a script`;
  const timeout = entry.timeoutSec ?? null;
  if (timeout !== null && !(typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0)) return "its timeout is no positive number";
  if (entry.async !== undefined && typeof entry.async !== "boolean") return "its async is not true or false";
  if (![undefined, null, "block", "report"].includes(entry.onFailure)) return "its onFailure is not block or report";
  const scope = entry.scope ?? null;
  if (scope !== null && (!isPlainObject(scope) || !["project", "skill", "agent"].includes(scope.kind) || (scope.kind !== "project" && !scope.name))) {
    return "its scope cannot be read";
  }
  return undefined;
}

function hookIdOf(entry: any, index: number): string {
  return typeof entry?.id === "string" && entry.id.trim() ? entry.id.trim() : `hooks[${index}]`;
}

/** A hook of the list that hookFault has nothing against. */
function normalizeHookEntry(entry: Record<string, any>, id: string): HookEntry {
  const scope = isPlainObject(entry.scope)
    ? { kind: String(entry.scope.kind), ...(entry.scope.name ? { name: String(entry.scope.name) } : {}) } : undefined;
  return {
    id,
    dedupeKey: typeof entry.dedupeKey === "string" ? entry.dedupeKey : undefined,
    event: entry.event,
    matcher: entry.matcher ?? "",
    matcherKind: typeof entry.matcherKind === "string" ? entry.matcherKind : undefined,
    matcherField: typeof entry.matcherField === "string" ? entry.matcherField : null,
    matcherValues: entry.matcherValues,
    matcherSemantics: entry.matcherSemantics,
    piEvent: typeof entry.piEvent === "string" ? entry.piEvent : null,
    piEvents: Array.isArray(entry.piEvents) ? entry.piEvents.map(String) : undefined,
    command: entry.command,
    script: typeof entry.script === "string" && entry.script.trim() ? entry.script : undefined,
    args: [...(entry.args ?? [])],
    env: { ...entry.env },
    timeoutSec: entry.timeoutSec ?? null,
    statusMessage: typeof entry.statusMessage === "string" ? entry.statusMessage : undefined,
    async: entry.async === true,
    onFailure: entry.onFailure ?? "report",
    origin: isPlainObject(entry.origin) ? entry.origin : undefined,
    scope,
    sources: isTextList(entry.sources) ? [...entry.sources] : undefined,
    carried: true,
    ...(typeof entry.notProtectedInPi === "string" ? { notProtectedInPi: entry.notProtectedInPi } : {}),
  };
}

function validateManifestShape(value: unknown): {
  manifest: HooksManifest; hooks: HookEntry[]; faults: string[]; denyRules: unknown[]; validDenyRules: ValidatedDenyRule[];
} {
  if (!isPlainObject(value)) throw new Error("manifest root is not a JSON object");
  if (value.version !== 1) throw new Error(`manifest version is not 1 (got ${String(value.version ?? "missing")})`);
  if (value.project !== undefined && typeof value.project !== "string") throw new Error("manifest project is not a string");
  const hooksRaw = value.hooks === undefined ? [] : value.hooks;
  if (!Array.isArray(hooksRaw)) throw new Error("manifest hooks is not a list");
  const denyRaw = value.denyRules === undefined ? [] : value.denyRules;
  if (!Array.isArray(denyRaw)) throw new Error("manifest denyRules is not a list");
  if (value.unavailable !== undefined && !Array.isArray(value.unavailable)) {
    throw new Error("manifest unavailable is not a list");
  }
  const hooks: HookEntry[] = [];
  const faults: string[] = [];
  hooksRaw.forEach((entry, index) => {
    if (isPlainObject(entry) && entry.carried === false) return;
    const id = hookIdOf(entry, index);
    const fault = index >= MAX_HOOKS ? `it is beyond the first ${MAX_HOOKS} hooks` : hookFault(entry);
    if (fault) faults.push(`${id} (${oneLine(isPlainObject(entry) ? `${entry.event ?? ""} ${entry.matcher ?? ""}` : "").slice(0, 80)}): ${fault}`);
    else hooks.push(normalizeHookEntry(entry, id));
  });
  let validDenyRules: ValidatedDenyRule[];
  try {
    validDenyRules = validateManifestDenyRules(denyRaw);
  } catch (error) {
    throw new Error(`deny rule validation failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const manifest: HooksManifest = {
    ...(value as Record<string, any>),
    version: 1,
    hooks: hooksRaw as any,
    denyRules: denyRaw,
  };
  return { manifest, hooks, faults, denyRules: denyRaw, validDenyRules };
}

function lastGoodPresent(cwd: string): boolean {
  return CLAUDE_HOOKS_LAST_GOOD_RELS.some((rel) => {
    try { lstatSync(join(cwd, rel)); return true; } catch { return false; }
  });
}

function reportMentionsManifest(cwd: string): boolean {
  const reportPath = join(cwd, MANIFEST_REPORT_REL);
  try {
    lstatSync(reportPath);
  } catch {
    return false;
  }
  try {
    const report = JSON.parse(readBytesNoFollow(reportPath).toString("utf8"));
    if (!isPlainObject(report)) return false;
    if (report.manifestTarget === CLAUDE_HOOKS_MANIFEST_REL) return true;
    if (isPlainObject(report.manifest)) {
      const target = report.manifest.target ?? report.manifest.targetRelative ?? report.manifest.path;
      if (target === CLAUDE_HOOKS_MANIFEST_REL) return true;
    }
    if (Array.isArray(report.created) && report.created.some((item: any) =>
      isPlainObject(item) && (item.target === CLAUDE_HOOKS_MANIFEST_REL || item.targetRelative === CLAUDE_HOOKS_MANIFEST_REL))) {
      return true;
    }
    if (Array.isArray(report.hooks) && report.hooks.length > 0) return true;
    return false;
  } catch {
    return false;
  }
}

export function claudeHooksManifestExpected(cwd: string): boolean {
  if (lastGoodPresent(cwd)) return true;
  return reportMentionsManifest(cwd);
}

export function manifestRepairSentence(reason: string): string {
  const detail = oneLineOf(reason, 400) || "missing";
  return `The carried Claude hooks manifest .pi/workforce/claude-hooks.json is unusable (${detail}). ` +
    "To repair it, delete that file if it is there, then run pwf convert again with --apply --accept-hooks.";
}

export function loadClaudeHooksManifest(cwd: string): ManifestLoadResult {
  const path = join(cwd, CLAUDE_HOOKS_MANIFEST_REL);
  let exists = false;
  try {
    const stat = lstatSync(path);
    exists = true;
    if (stat.isSymbolicLink()) {
      const reason = "manifest is a symlink, not a regular file";
      return { state: "error", reason, repair: manifestRepairSentence(reason), hooks: [], denyRules: [], validDenyRules: [] };
    }
    if (!stat.isFile()) {
      const reason = "manifest is not a regular file";
      return { state: "error", reason, repair: manifestRepairSentence(reason), hooks: [], denyRules: [], validDenyRules: [] };
    }
    if (stat.size > MAX_MANIFEST_BYTES) {
      const reason = "manifest is larger than 1 MiB";
      return { state: "error", reason, repair: manifestRepairSentence(reason), hooks: [], denyRules: [], validDenyRules: [] };
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      const reason = `manifest is unreadable: ${error?.code ?? String(error)}`;
      return { state: "error", reason, repair: manifestRepairSentence(reason), hooks: [], denyRules: [], validDenyRules: [] };
    }
  }
  if (!exists) {
    if (claudeHooksManifestExpected(cwd)) {
      const reason = "manifest is missing but conversion recorded hooks/deny rules";
      return { state: "error", reason, repair: manifestRepairSentence(reason), hooks: [], denyRules: [], validDenyRules: [] };
    }
    return { state: "absent", manifest: undefined, hooks: [], denyRules: [], validDenyRules: [] };
  }
  try {
    const bytes = readBytesNoFollow(path);
    const raw = bytes.toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const reason = `manifest JSON is invalid: ${error instanceof Error ? error.message : String(error)}`;
      return { state: "error", reason, repair: manifestRepairSentence(reason), hooks: [], denyRules: [], validDenyRules: [] };
    }
    const validated = validateManifestShape(parsed);
    return { state: "ok", sha256: sha256(bytes), manifest: validated.manifest, hooks: validated.hooks, faults: validated.faults, denyRules: validated.denyRules, validDenyRules: validated.validDenyRules };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { state: "error", reason, repair: manifestRepairSentence(reason), hooks: [], denyRules: [], validDenyRules: [] };
  }
}

export function hookScopeActive(
  scope: HookEntry["scope"],
  options: ClaudeHooksOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!scope || scope.kind === "project") return true;
  if (scope.kind === "agent") {
    const active = options.activeAgent ?? env.PI_WORKFORCE_CHILD ?? (env.PI_WORKFORCE_JUROR && env.PI_WORKFORCE_JUROR !== "0" ? "juror" : "");
    return Boolean(scope.name) && String(active) === scope.name;
  }
  if (scope.kind === "skill") {
    if (!scope.name) return false;
    const configured = typeof options.activeSkills === "function" ? options.activeSkills() : options.activeSkills;
    const names = new Set<string>();
    for (const item of configured ?? []) names.add(String(item));
    for (const key of ["PI_WORKFORCE_ACTIVE_SKILL", "PI_WORKFORCE_ACTIVE_SKILLS"]) {
      for (const item of String(env[key] ?? "").split(/[,\s]+/)) if (item) names.add(item);
    }
    return names.has(scope.name);
  }
  return false;
}

function mapBashInput(input: any): Record<string, any> {
  const data = isPlainObject(input) ? { ...input } : {};
  const out: Record<string, any> = {};
  if (typeof data.command === "string") out.command = data.command;
  else if (typeof data.cmd === "string") out.command = data.cmd;
  if (typeof data.description === "string") out.description = data.description;
  if (data.timeout !== undefined) out.timeout = data.timeout;
  for (const [key, value] of Object.entries(data)) {
    if (!(key in out) && !["cmd", "path", "file_path"].includes(key)) out[key] = value;
  }
  return out;
}

function editItem(edit: any): { oldText?: string; newText?: string; replaceAll?: boolean; path?: string } {
  const data = isPlainObject(edit) ? edit : {};
  return {
    oldText: typeof data.oldText === "string" ? data.oldText : typeof data.old_string === "string" ? data.old_string : undefined,
    newText: typeof data.newText === "string" ? data.newText : typeof data.new_string === "string" ? data.new_string : undefined,
    replaceAll: typeof data.replaceAll === "boolean" ? data.replaceAll : typeof data.replace_all === "boolean" ? data.replace_all : undefined,
    path: typeof data.path === "string" ? data.path : typeof data.file_path === "string" ? data.file_path : undefined,
  };
}

function mapEditSingleInput(input: any, edit: { oldText?: string; newText?: string; replaceAll?: boolean; path?: string }): Record<string, any> {
  const data = isPlainObject(input) ? input : {};
  const path = edit.path ?? data.path ?? data.file_path ?? data.filePath ?? "";
  const out: Record<string, any> = {
    file_path: path,
    old_string: edit.oldText ?? (typeof data.oldText === "string" ? data.oldText : typeof data.old_string === "string" ? data.old_string : ""),
    new_string: edit.newText ?? (typeof data.newText === "string" ? data.newText : typeof data.new_string === "string" ? data.new_string : ""),
  };
  const replaceAll = edit.replaceAll ?? (typeof data.replaceAll === "boolean" ? data.replaceAll : typeof data.replace_all === "boolean" ? data.replace_all : undefined);
  if (replaceAll !== undefined) out.replace_all = replaceAll;
  for (const [key, value] of Object.entries(data)) {
    if (["path", "file_path", "filePath", "oldText", "newText", "old_string", "new_string", "replaceAll", "replace_all", "edits"].includes(key)) continue;
    if (!(key in out)) out[key] = value;
  }
  return out;
}

function mapMultiEditInput(input: any, edits: any[]): Record<string, any> {
  const data = isPlainObject(input) ? input : {};
  const path = data.path ?? data.file_path ?? data.filePath ?? edits.map(editItem).find((item) => item.path)?.path ?? "";
  const out: Record<string, any> = {
    file_path: path,
    edits: edits.map((edit) => {
      const item = editItem(edit);
      const mapped: Record<string, any> = {
        old_string: item.oldText ?? "",
        new_string: item.newText ?? "",
      };
      if (item.replaceAll !== undefined) mapped.replace_all = item.replaceAll;
      return mapped;
    }),
  };
  for (const [key, value] of Object.entries(data)) {
    if (["path", "file_path", "filePath", "oldText", "newText", "old_string", "new_string", "replaceAll", "replace_all", "edits"].includes(key)) continue;
    if (!(key in out)) out[key] = value;
  }
  return out;
}

function mapWriteInput(input: any): Record<string, any> {
  const data = isPlainObject(input) ? input : {};
  const out: Record<string, any> = {
    file_path: data.path ?? data.file_path ?? data.filePath ?? "",
  };
  if (typeof data.content === "string") out.content = data.content;
  for (const [key, value] of Object.entries(data)) {
    if (["path", "file_path", "filePath", "content"].includes(key)) continue;
    if (!(key in out)) out[key] = value;
  }
  return out;
}

function mapReadInput(input: any): Record<string, any> {
  const data = isPlainObject(input) ? input : {};
  const out: Record<string, any> = {
    file_path: data.path ?? data.file_path ?? data.filePath ?? "",
  };
  for (const [key, value] of Object.entries(data)) {
    if (["path", "file_path", "filePath"].includes(key)) continue;
    if (!(key in out)) out[key] = value;
  }
  return out;
}

function mapSubagentInput(input: any): Record<string, any> {
  const data = isPlainObject(input) ? input : {};
  const out: Record<string, any> = {};
  if (typeof data.description === "string") out.description = data.description;
  if (typeof data.prompt === "string") out.prompt = data.prompt;
  if (typeof data.subagent_type === "string") out.subagent_type = data.subagent_type;
  else if (typeof data.agent === "string") out.subagent_type = data.agent;
  for (const [key, value] of Object.entries(data)) {
    if (["agent", "model", "canary"].includes(key)) continue;
    if (!(key in out)) out[key] = value;
  }
  return out;
}

function mapQuestionInput(input: any): Record<string, any> {
  const data = isPlainObject(input) ? { ...input } : {};
  return data;
}

/** Tool input with absolute paths: Claude Code sends them so, and guards compare them with
 * "$CLAUDE_PROJECT_DIR"/... */
function withAbsolutePaths(cwd: string, input: Record<string, any>): Record<string, any> {
  const out = { ...input };
  for (const key of ["path", "file_path", "filePath"]) {
    if (typeof out[key] === "string" && out[key]) out[key] = toolTargetPath(cwd, out[key]);
  }
  if (Array.isArray(out.edits)) out.edits = out.edits.map((edit: any) => isPlainObject(edit) ? withAbsolutePaths(cwd, edit) : edit);
  return out;
}

const PATH_TOOLS = new Set(["edit", "write", "read", "grep", "find", "ls"]);

/** Build the Claude tool invocation(s) represented by one Pi tool call. */
export function claudeToolInvocationsForCall(toolName: string, given: unknown, cwd = process.cwd()): ClaudeToolInvocation[] {
  const rawTool = String(toolName ?? "");
  const tool = normalizePiToolName(rawTool);
  const input = isPlainObject(given) && PATH_TOOLS.has(tool) ? withAbsolutePaths(cwd, given) : given;
  const data = isPlainObject(input) ? input : {};
  const path = data.path ?? data.file_path ?? data.filePath ?? "";
  if (tool === "bash" || tool === "powershell") {
    return [{ claudeToolName: "Bash", toolInput: mapBashInput(input), canonical: true }];
  }
  if (tool === "edit") {
    const edits = Array.isArray(data.edits) ? data.edits : [];
    if (edits.length > 1) {
      const singles: ClaudeToolInvocation[] = edits.map((edit) => ({
        claudeToolName: "Edit",
        toolInput: mapEditSingleInput(input, editItem(edit)),
        canonical: true,
      }));
      return [
        ...singles,
        { claudeToolName: "MultiEdit", toolInput: mapMultiEditInput(input, edits), canonical: true },
      ];
    }
    if (edits.length === 1) {
      return [{ claudeToolName: "Edit", toolInput: mapEditSingleInput(input, editItem(edits[0])), canonical: true }];
    }
    return [{ claudeToolName: "Edit", toolInput: mapEditSingleInput(input, editItem(data)), canonical: true }];
  }
  if (tool === "write") {
    return [{ claudeToolName: "Write", toolInput: mapWriteInput(input), canonical: true }];
  }
  if (tool === "read") {
    return [{ claudeToolName: "Read", toolInput: mapReadInput(input), canonical: true }];
  }
  if (tool === "subagent") {
    return [
      { claudeToolName: "Agent", toolInput: mapSubagentInput(input), canonical: true, aliasGroup: "subagent" },
      { claudeToolName: "Task", toolInput: mapSubagentInput(input), canonical: false, aliasGroup: "subagent" },
    ];
  }
  if (tool === "question") {
    return [
      { claudeToolName: "AskUserQuestion", toolInput: mapQuestionInput(input), canonical: true, aliasGroup: "question" },
      { claudeToolName: "Question", toolInput: mapQuestionInput(input), canonical: false, aliasGroup: "question" },
    ];
  }
  if (tool === "grep") return [{ claudeToolName: "Grep", toolInput: { ...data }, canonical: true }];
  if (tool === "find") return [{ claudeToolName: "Glob", toolInput: { ...data }, canonical: true }];
  if (tool === "ls") return [{ claudeToolName: "LS", toolInput: { ...data }, canonical: true }];
  if (/^mcp__/.test(rawTool) || /^mcp_/.test(rawTool)) {
    return [{ claudeToolName: rawTool, toolInput: { ...data }, canonical: true }];
  }
  if (rawTool === "bash" || rawTool === "edit" || rawTool === "write" || rawTool === "read") {
    return [{ claudeToolName: rawTool, toolInput: { ...data }, canonical: true }];
  }
  return [{ claudeToolName: rawTool || path || "Tool", toolInput: { ...data }, canonical: true }];
}

function matchedInvocationsForHook(
  invocations: ClaudeToolInvocation[], hook: HookEntry, cwd: string,
): ClaudeToolInvocation[] {
  const matches = invocations.flatMap((invocation) => {
    const claudeToolName = matchedClaudeToolName(hook.matcher, invocation.claudeToolName,
      configuredMcpToolName(cwd, invocation.claudeToolName));
    return claudeToolName === undefined ? [] : [{ ...invocation, claudeToolName }];
  });
  if (matches.length <= 1) return matches;
  const grouped = new Map<string, ClaudeToolInvocation[]>();
  const out: ClaudeToolInvocation[] = [];
  for (const match of matches) {
    if (!match.aliasGroup) { out.push(match); continue; }
    const list = grouped.get(match.aliasGroup) ?? [];
    list.push(match);
    grouped.set(match.aliasGroup, list);
  }
  for (const list of grouped.values()) {
    out.push(list.find((item) => item.canonical) ?? list[0]);
  }
  return out;
}

function sessionInfo(ctx: any): { sessionId: string; transcriptPath: string } {
  const manager = ctx?.sessionManager;
  let sessionId = "";
  let transcriptPath = "";
  try {
    if (manager && typeof manager.getSessionId === "function") sessionId = String(manager.getSessionId() ?? "");
    else if (manager && manager.id !== undefined) sessionId = String(manager.id);
  } catch { /* optional */ }
  try {
    if (manager && typeof manager.getSessionFile === "function") transcriptPath = String(manager.getSessionFile() ?? "");
  } catch { /* optional */ }
  if (!sessionId) sessionId = String(process.env.PI_SESSION_ID ?? process.env.PI_WORKFORCE_SESSION_ID ?? "");
  if (!transcriptPath) transcriptPath = String(process.env.PI_SESSION_FILE ?? "");
  return { sessionId, transcriptPath };
}

export function runHookProcess(
  hook: HookEntry,
  cwd: string,
  env: NodeJS.ProcessEnv,
  stdinText: string,
  timeoutSec = resolveHookTimeoutSec(hook),
  signal?: AbortSignal,
): Promise<HookProcessResult> {
  return new Promise((resolveResult) => {
    const useArgs = hook.args.length > 0;
    const command = useArgs ? hook.command : "sh";
    const args = useArgs ? hook.args : ["-c", hook.command];
    let settled = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let spawnError: string | undefined;
    const timeoutMs = Math.max(1, Math.ceil(timeoutSec * 1000));
    let child: ReturnType<typeof spawn>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const kill = () => {
      const pid = child?.pid;
      try {
        if (pid && process.platform !== "win32") process.kill(-pid, "SIGKILL");
        else child?.kill("SIGKILL");
      } catch {
        try { child?.kill("SIGKILL"); } catch { /* already gone */ }
      }
      const killFallback = setTimeout(() => {
        settle({ exitCode: null, signal: null, stdout, stderr, timedOut, stdoutTruncated, stderrTruncated });
      }, Math.min(500, Math.max(50, timeoutMs)));
      if (typeof (killFallback as any).unref === "function") (killFallback as any).unref();
    };
    const settle = (result: HookProcessResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (drain !== undefined) clearTimeout(drain);
      signal?.removeEventListener("abort", kill);
      resolveResult(result);
    };
    const append = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const used = stream === "stdout" ? stdoutBytes : stderrBytes;
      const remaining = MAX_HOOK_OUTPUT_BYTES - used;
      if (remaining <= 0) {
        if (stream === "stdout") stdoutTruncated = true; else stderrTruncated = true;
        return;
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      const text = slice.toString("utf8");
      if (stream === "stdout") { stdout += text; stdoutBytes += slice.length; if (slice.length < chunk.length) stdoutTruncated = true; }
      else { stderr += text; stderrBytes += slice.length; if (slice.length < chunk.length) stderrTruncated = true; }
    };
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error: any) {
      settle({ exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false,
        spawnError: error?.code ? String(error.code) : String(error), stdoutTruncated: false, stderrTruncated: false });
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => append("stdout", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
    child.stderr?.on("data", (chunk: Buffer) => append("stderr", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
    child.stdin?.on("error", () => { /* hook may not read stdin */ });
    try {
      child.stdin?.end(Buffer.from(stdinText, "utf8"));
    } catch { /* child exited before stdin write */ }
    timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    if (signal?.aborted) kill();
    else signal?.addEventListener("abort", kill, { once: true });
    child.once("error", (error: any) => {
      spawnError = error?.code ? String(error.code) : String(error);
      settle({ exitCode: null, signal: null, stdout, stderr, timedOut, spawnError, stdoutTruncated, stderrTruncated });
    });
    // A program the hook left running can keep its output open; the hook itself has ended.
    child.once("exit", (code, signal) => {
      if (timedOut || settled) return;
      if (timer !== undefined) clearTimeout(timer);
      drain = setTimeout(() => {
        settle({ exitCode: code, signal: signal ?? null, stdout, stderr, timedOut, stdoutTruncated, stderrTruncated });
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, Math.min(HOOK_DRAIN_MS, timeoutMs));
    });
    child.once("close", (code, signal) => {
      settle({ exitCode: code, signal: signal ?? null, stdout, stderr, timedOut,
        ...(spawnError ? { spawnError } : {}), stdoutTruncated, stderrTruncated });
    });
  });
}

function parseUnifiedPatch(patch: string): any[] | undefined {
  const lines = String(patch).split(/\r?\n/);
  const hunks: any[] = [];
  let current: any;
  for (const line of lines) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match) {
      current = {
        oldStart: Number(match[1]),
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newLines: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (current && (/^[ +-]/.test(line) || line === "")) current.lines.push(line);
  }
  return hunks.length ? hunks : undefined;
}

function eventTextContent(event: any): string {
  if (!Array.isArray(event?.content)) return "";
  return event.content.filter((part: any) => part && part.type === "text").map((part: any) => String(part.text ?? "")).join("\n");
}

function mapPostToolResponse(candidate: ClaudeToolInvocation, event: any): Record<string, any> {
  const details = isPlainObject(event?.details) ? event.details
    : isPlainObject(event?.structuredContent) ? event.structuredContent
      : isPlainObject(event?.result) ? event.result : {};
  const input = isPlainObject(candidate.toolInput) ? candidate.toolInput : {};
  const response: Record<string, any> = {};
  const filePath = input.file_path ?? details.filePath ?? details.file_path ?? details.path ?? input.path;
  if (typeof filePath === "string" && filePath) response.filePath = filePath;
  const oldString = details.oldString ?? details.old_string ?? input.old_string;
  if (typeof oldString === "string") response.oldString = oldString;
  const newString = details.newString ?? details.new_string ?? input.new_string;
  if (typeof newString === "string") response.newString = newString;
  const content = typeof details.content === "string" ? details.content
    : typeof input.content === "string" ? input.content : undefined;
  if (content !== undefined) response.content = content;
  let structuredPatch: any;
  if (Array.isArray(details.structuredPatch)) structuredPatch = details.structuredPatch;
  else if (Array.isArray(details.structured_patch)) structuredPatch = details.structured_patch;
  else if (Array.isArray(details.hunks)) structuredPatch = details.hunks;
  else if (typeof details.patch === "string") structuredPatch = parseUnifiedPatch(details.patch);
  if (structuredPatch) response.structuredPatch = structuredPatch;
  if (candidate.claudeToolName === "Bash") {
    const text = eventTextContent(event);
    if (text) response.stdout = text;
    if (typeof details.stderr === "string") response.stderr = details.stderr;
    response.isError = Boolean(event?.isError);
  }
  for (const [key, value] of Object.entries(details)) {
    if (!(key in response)) response[key] = value;
  }
  if (Object.keys(response).length === 0 && event?.isError !== undefined) response.isError = Boolean(event.isError);
  return response;
}

function isStopEvent(eventName: string): boolean {
  return eventName === "Stop" || eventName === "SubagentStop";
}

export function interpretHookResult(hook: HookEntry, result: HookProcessResult, eventName: string): InterpretedHookOutput {
  const label = hookLabel(hook);
  const parsed = parseHookOutput(result.stdout);
  const out: InterpretedHookOutput = {
    decision: "none",
    additionalContext: [],
    failClosed: false,
    plainToModel: "",
    endTurn: false,
    suppressOriginalPrompt: false,
  };
  // A guard before a tool call that cannot do its work stops the call. Any other event goes on,
  // unless the hook itself says that its failure blocks.
  const cannotRun = (message: string): InterpretedHookOutput => {
    if (eventName === "PreToolUse" || hook.onFailure === "block") {
      return { ...out, decision: "deny", failClosed: true, reason: message };
    }
    return { ...out, failureNotice: message };
  };
  if (result.timedOut) {
    return cannotRun(`Claude hook ${label} timed out after ${resolveHookTimeoutSec(hook)}s`);
  }
  if (result.spawnError) {
    return cannotRun(`Claude hook ${label} could not start (${result.spawnError})`);
  }
  const code = result.exitCode;
  // 128+n is how a shell reports a signal; 141 (a closed pipe) is common in healthy scripts.
  if (code === null || (code > 128 && code <= 128 + 31 && code !== 141)) {
    return cannotRun(`Claude hook ${label} was killed (${result.signal ?? `exit ${String(code)}`})`);
  }
  if (result.stdoutTruncated && code !== 2) {
    return cannotRun(`Claude hook ${label} wrote more than 1 MiB; its answer cannot be read`);
  }
  if (code === 126 || code === 127) {
    const detail = oneLineOf(result.stderr);
    return cannotRun(`Claude hook ${label} did not start: the script, or a command in it, is missing or not ` +
      `executable (exit ${code})${detail ? `: ${detail}` : ""}`);
  }
  const json = parsed.json;
  if (code !== 0 && code !== 2 && (!json || hook.onFailure === "block")) {
    const message = oneLineOf(result.stderr || result.stdout || `exit code ${String(code ?? "signal")}`);
    if (hook.onFailure === "block") {
      out.decision = "deny";
      out.reason = `Claude hook ${label} failed and onFailure is block: ${message}`;
      return out;
    }
    out.failureNotice = `Claude hook ${label} failed (exit ${String(code ?? "signal")}): ${message}`;
    return out;
  }
  if (code === 2) {
    // An interpreter that does not find its script also exits 2; that is no reason to go on.
    if (isStopEvent(eventName) && !result.stdout.trim() && /no such file|can't open/i.test(result.stderr)) {
      return cannotRun(`Claude hook ${label} did not start (exit 2): ${oneLineOf(result.stderr)}`);
    }
    const said = result.stderr.trim() || (json?.decision === "block" ? oneLine(json.reason) : "");
    out.decision = "deny";
    out.reason = `Claude hook ${label} blocked: ${clip(said || "it exited 2", 4000)}`;
  }
  if (parsed.plain && code === 0 && plainStdoutVisibleToModel(eventName)) {
    out.plainToModel = clip(parsed.plain.trim(), MAX_HOOK_CONTEXT_CHARS);
  }
  if (!json) return out;
  if (typeof json.systemMessage === "string" && json.systemMessage.trim()) {
    out.systemMessage = `Claude hook ${label}: ${clip(json.systemMessage.trim())}`;
  }
  if (json.continue === false) {
    out.endTurn = true;
    if (eventName === "UserPromptSubmit" && out.decision !== "deny") {
      out.decision = "deny";
      out.reason = `Claude hook ${label} blocked: ${oneLine(json.stopReason ?? "it ended the turn")}`;
    }
  }
  const hso = isPlainObject(json.hookSpecificOutput) ? json.hookSpecificOutput : undefined;
  if (hso) {
    const matchingEvent = hso.hookEventName === eventName;
    out.suppressOriginalPrompt = hso.suppressOriginalPrompt === true;
    const decision = out.decision === "deny" ? undefined : hso.permissionDecision;
    if (decision === "deny") {
      out.decision = "deny";
      out.reason = `Claude hook ${label} denied: ${oneLine(hso.permissionDecisionReason ?? "permission denied")}`;
    } else if (decision === "ask") {
      out.decision = "ask";
      out.reason = `Claude hook ${label} needs approval: ${oneLine(hso.permissionDecisionReason ?? "approval required")}`;
    } else if (decision === "allow") {
      out.decision = "allow";
    }
    if (matchingEvent && typeof hso.additionalContext === "string" && hso.additionalContext.trim()) {
      out.additionalContext.push(clip(hso.additionalContext, MAX_HOOK_CONTEXT_CHARS));
    }
  }
  if (json.decision === "block" && out.decision !== "deny") {
    out.decision = "deny";
    out.reason = `Claude hook ${label} blocked: ${oneLine(json.reason ?? "blocked by hook")}`;
  }
  return out;
}

function dedupeHooks(hooks: HookEntry[]): HookEntry[] {
  const seen = new Set<string>();
  const out: HookEntry[] = [];
  for (const hook of hooks) {
    const key = hook.dedupeKey
      ?? JSON.stringify([hook.event, hook.matcher, hook.command, hook.args, hook.env]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hook);
  }
  return out;
}

function hookEnv(hook: HookEntry, project: string, payload: Record<string, any>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...hook.env };
  env.CLAUDE_PROJECT_DIR = project;
  env.CLAUDE_SESSION_ID = payload.session_id;
  env.CLAUDE_TRANSCRIPT_PATH = payload.transcript_path;
  env.CLAUDE_TOOL_NAME = payload.tool_name ?? "";
  env.CLAUDE_HOOK_EVENT = payload.hook_event_name;
  return env;
}

/** The input fields every event has. In an agent, session_id is the session that started it and
 * agent_id and agent_type name the agent, as in Claude Code. */
function commonPayload(eventName: string, ctx: any): Record<string, any> {
  const { sessionId, transcriptPath } = sessionInfo(ctx);
  const agent = process.env.PI_WORKFORCE_CHILD;
  return {
    hook_event_name: eventName,
    session_id: (agent && process.env.PI_WORKFORCE_PARENT) || sessionId,
    transcript_path: transcriptPath,
    cwd: sessionDir(ctx),
    permission_mode: typeof ctx?.permissionMode === "string" && ctx.permissionMode ? ctx.permissionMode : "default",
    ...(agent ? { agent_id: sessionId, agent_type: agent } : {}),
  };
}

function payloadFor(candidate: ClaudeToolInvocation, eventName: string, ctx: any, event: any): Record<string, any> {
  const payload: Record<string, any> = {
    ...commonPayload(eventName, ctx),
    tool_use_id: String(event?.toolCallId ?? ""),
    tool_name: candidate.claudeToolName,
    tool_input: candidate.toolInput,
  };
  if (eventName === "PostToolUse") payload.tool_response = mapPostToolResponse(candidate, event);
  return payload;
}

/** What this session may do with the project's hook commands. `run`: the user approved exactly
 * this manifest. `off`: the user said no, or does not trust the project. `open`: no answer yet,
 * then nothing runs and the calls the hooks check are stopped. Deny rules start nothing and
 * always hold. */
function hookAccess(ctx: any, loaded: ManifestLoadResult): "run" | "off" | "open" {
  if (loaded.state !== "ok" || !loaded.hooks.length) return "off";
  if (ctx?.mode === "tui" && typeof ctx.isProjectTrusted === "function") {
    if (ctx.isProjectTrusted()) delete process.env[HOOKS_UNTRUSTED_ENV];
    else {
      process.env[HOOKS_UNTRUSTED_ENV] = "1";
      reportHookFault(ctx, "This project is not trusted, so its Claude hooks do not run. Trust it with /trust and start Pi again.");
    }
  }
  if (process.env[HOOKS_UNTRUSTED_ENV]) return "off";
  const project = projectDir(ctx);
  const decision = hookDecision(project, loaded.sha256);
  if (decision === "yes") {
    if (recordedGuards(project) === undefined) {
      try { storeGuards(project, guardsOf(loaded)); }
      catch { /* the approval still holds */ }
    }
    return "run";
  }
  if (decision === undefined) return "open";
  reportHookFault(ctx, "Hooks of this project are switched off by you: NOT PROTECTED");
  return "off";
}

function sessionDir(ctx: any): string {
  return resolve(String(ctx?.cwd ?? process.cwd()));
}

/** The project whose hooks and deny rules hold in this folder: the nearest folder upwards that has
 * a list, not beyond the git root or the home folder. Without one, the folder itself. */
export function findHookProject(cwd: string): string {
  const start = resolve(cwd);
  const home = process.env.HOME ? resolve(process.env.HOME) : "";
  for (let dir = start; ; dir = dirname(dir)) {
    if (present(join(dir, CLAUDE_HOOKS_MANIFEST_REL)) || claudeHooksManifestExpected(dir) || seenGuards.has(dir)) return dir;
    const recorded = recordedGuards(dir);
    if (recorded && recorded !== "given up") return dir;
    if (dir === home || present(join(dir, ".git")) || dirname(dir) === dir) return start;
  }
}

function present(path: string): boolean {
  try { lstatSync(path); return true; }
  catch { return false; }
}

/** The guards a list has: its deny rules as written and a key for each hook. `pwf convert`
 * computes the same keys (guards_of in pwf/bin/hook_approvals.py). */
export function guardsOf(loaded: ManifestLoadResult): GuardRecord {
  const hooks = loaded.hooks.map((hook) => sha256([
    hook.event, hook.matcher, hook.command, ...hook.args, "env",
    ...Object.entries(hook.env).sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => `${key}=${value}`),
    hook.timeoutSec === null ? "null" : String(Math.floor(hook.timeoutSec * 1000 + 0.5)), JSON.stringify(hook.async), hook.onFailure, hook.scope?.kind ?? "", hook.scope?.name ?? "",
  ].join("\0")));
  return { deny: [...new Set(loaded.validDenyRules.map(({ raw }) => raw))].sort(), hooks: [...new Set(hooks)].sort() };
}

/** Guards this process has seen, for a project nobody has answered for yet. */
const seenGuards = new Map<string, GuardRecord>();

/** The project of this session with its list, and what is known to be missing from that list. */
function loadProject(ctx: any): { project: string; loaded: ManifestLoadResult; lost?: { deny: string[]; hooks: number } } {
  const project = projectDir(ctx);
  const loaded = loadClaudeHooksManifest(project);
  const recorded = recordedGuards(project);
  if (recorded === "given up") seenGuards.delete(project);
  const known = recorded === undefined || recorded === "given up" ? seenGuards.get(project) : recorded;
  const now = guardsOf(loaded);
  if (!known) {
    if (loaded.state === "ok") seenGuards.set(project, now);
    return { project, loaded };
  }
  const deny = known.deny.filter((raw) => !now.deny.includes(raw));
  const hooks = known.hooks.filter((key) => !now.hooks.includes(key)).length;
  return deny.length || hooks ? { project, loaded, lost: { deny, hooks } } : { project, loaded };
}

/** Tools that change and start nothing; they go on when guards are missing, as far as the deny
 * rules that are known allow. */
const READING_TOOLS = new Set(["read", "grep", "find", "ls", "question", "tool_search", "workforce_done"]);

function lostReason(project: string, loaded: ManifestLoadResult): string {
  return guardsLostReason(project, loaded.state === "ok" ? "shorter"
    : loaded.state === "error" && present(join(project, CLAUDE_HOOKS_MANIFEST_REL)) ? oneLineOf(loaded.reason) : "gone");
}

/** What the user should know about the list when a session starts. `fresh`: a new session in a
 * window, so it cannot have taken the list away itself. */
export function reportListState(ctx: any, fresh: boolean): void {
  const { project, loaded } = loadProject(ctx);
  const recorded = recordedGuards(project);
  if (fresh && loaded.state === "absent" && recorded && recorded !== "given up" && isConversionGone(project)) {
    forgetProject(project);
    reportNotice({ ctx, message: "An earlier project in this folder had Claude hooks or deny rules. Nothing of them is left here, so Pi no longer looks for them.", kind: "info" });
    return;
  }
  if (loaded.state === "ok") {
    const shown = loaded.faults.slice(0, MAX_FAULT_LINES);
    for (const fault of shown) reportHookFault(ctx, `NOT PROTECTED: a hook of this project does not run in Pi, ${oneLineOf(fault)}`);
    if (loaded.faults.length > shown.length) reportHookFault(ctx, `NOT PROTECTED: ${loaded.faults.length - shown.length} more hooks of this project do not run in Pi`);
  }
  if (loaded.state === "error" || (recorded && recorded !== "given up" && loaded.state === "absent")) return;
  const notice = settingsNotice(project, loaded.manifest);
  if (notice) reportNotice({ ctx, message: showHidden(notice), kind: "warning" });
}

function projectDir(ctx: any): string {
  return findHookProject(sessionDir(ctx));
}

function notApproved(ctx: any): string {
  return "The user has not approved the Claude hooks of this project yet; they can do so in a terminal with: " +
    approveCommand(projectDir(ctx));
}

export const MAX_LIST_ROWS = 300;

/** Text as it is: line breaks, long gaps and every character that is not plain ASCII show. */
export function visible(text: string): string {
  return text.replace(/ {5,}/g, (gap) => ` [${gap.length} spaces] `)
    .replace(/[^ -~]/gu, (ch) => ch === "\n" ? "\n      \\n " : asCode(ch));
}

function quoted(word: string): string {
  return /^[\w./:=@%+,$-]+$/.test(word) ? word : JSON.stringify(word);
}

/** The manifest the user still has to answer for: every command in full with the events it runs
 * on, or why it cannot be shown in full and so cannot be approved. It shows the command, never
 * the manifest's own `script` label for it. The terminal shows the same list (hook_approvals.py). */
export function hooksToApprove(ctx: any):
  { project: string; sha256: string; guards: GuardRecord; lines: string[]; runs: boolean; cannotShow?: string } | undefined {
  const { project, loaded, lost } = loadProject(ctx);
  // A list with less in it needs an answer too, also when no hook is left to run.
  if (loaded.state !== "ok" || (hookAccess(ctx, loaded) !== "open" && !lost) || process.env[HOOKS_UNTRUSTED_ENV]) return undefined;
  const open = { project, sha256: loaded.sha256, guards: guardsOf(loaded), lines: [] as string[], runs: loaded.hooks.length > 0 };
  const commands = new Map<string, { text: string; events: Set<string> }>();
  for (const hook of loaded.hooks) {
    const env = Object.entries(hook.env).sort(([a], [b]) => a < b ? -1 : 1)
      .map(([key, value]) => `${quoted(key)}=${quoted(value)} `).join("");
    const whole = env + [hook.command, ...hook.args.map(quoted)].join(" ");
    const script = /^"?\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})"?\/([\w./-]+)"?$/.exec(whole)?.[1];
    const event = visible(`${hook.event} ${hook.matcher}`.trim());
    // Two commands that differ anywhere are two entries, also when they look alike.
    const entry = commands.get(whole) ?? { text: script ?? visible(whole), events: new Set<string>() };
    entry.events.add(event.length > 120 ? `${event.slice(0, 120)} ... (${event.length - 120} more characters)` : event);
    commands.set(whole, entry);
  }
  open.lines = [...commands.values()].map(({ text, events }, index) => `${index + 1}. ${text} (${[...events].join(", ")})`);
  open.lines.push(...loaded.faults.map((fault) => `NOT PROTECTED IN PI, does not run: ${visible(fault)}`));
  open.lines.push(...(lost?.deny ?? []).map((raw) => `GONE: deny rule ${visible(raw)}`));
  if (lost?.hooks) open.lines.push(`GONE or changed: ${lost.hooks} hook${lost.hooks === 1 ? "" : "s"} that the earlier list had`);
  return listRows(open.lines) > MAX_LIST_ROWS ? { ...open, cannotShow: `the list is longer than ${MAX_LIST_ROWS} lines` } : open;
}

const QUESTION_ROWS = 12;

/** Ask the user about a list, in the window. Undefined: no answer. */
export async function askAboutList(ctx: any, { intro, lines, noun, question, answers }:
  { intro: string; lines: string[]; noun: string; question: string; answers: string[] }): Promise<string | undefined> {
  let list = lines.map((line) => `  ${line}`).join("\n");
  if (listRows(lines) > QUESTION_ROWS) {
    // Pi cuts a question that is higher than the window: the list then goes above it.
    try { reportNotice({ ctx, message: `${intro}\n${list}`, kind: "info" }); }
    catch { return undefined; }
    list = `  ${lines.length} ${noun}${lines.length === 1 ? "" : "s"}, all listed above. Page Up shows them; read them before you answer.`;
  }
  return ctx.ui.select(`${intro}\n${list}\n${question}`, answers);
}

/** Rows a list takes in a window that is not very wide. */
export function listRows(lines: string[]): number {
  return lines.reduce((rows, line) => rows + Math.floor(line.length / 70) + 1 + line.split("\n").length - 1, 0);
}

interface HookTask {
  hook: HookEntry;
  payload: Record<string, any>;
}

/** Hooks of the event that are active now; the same command in two settings files counts once. */
function activeHooks(hooks: HookEntry[], eventName: string, options: ClaudeHooksOptions): HookEntry[] {
  return dedupeHooks(hooks.filter((hook) => hookScopeActive(hook.scope, options) && (hook.event === eventName ||
    // Claude Code runs a Stop hook of an agent's own file when that agent stops.
    (eventName === "SubagentStop" && hook.event === "Stop" && hook.scope?.kind === "agent"))));
}

/** Start all tasks at the same time and wait for all but the async ones. */
async function runHookTasks(
  ctx: any, eventName: string, tasks: HookTask[], signal?: AbortSignal,
): Promise<InterpretedHookOutput[]> {
  const blocking: Array<Promise<InterpretedHookOutput>> = [];
  const project = projectDir(ctx);
  for (const { hook, payload } of tasks) {
    const pending = runHookProcess(hook, project, hookEnv(hook, project, payload), JSON.stringify(payload),
      resolveHookTimeoutSec(hook), hook.async ? undefined : signal)
      .then((result) => interpretHookResult(hook, result, eventName));
    // Async hooks run beside the session and can never block or modify anything.
    if (hook.async) void pending.then((output) => reportOutputs(ctx, [output])).catch(() => undefined);
    else blocking.push(pending);
  }
  const outputs = await Promise.all(blocking);
  if (!signal?.aborted) reportOutputs(ctx, outputs);
  return outputs;
}

function toolHookTasks(
  eventName: string, event: any, ctx: any, hooks: HookEntry[], options: ClaudeHooksOptions,
): HookTask[] {
  const invocations = claudeToolInvocationsForCall(String(event?.toolName ?? ""), event?.input ?? {}, sessionDir(ctx));
  const project = projectDir(ctx);
  const started = Date.now();
  return activeHooks(hooks, eventName, options).flatMap((hook) => {
    if (Date.now() - started > MATCH_BUDGET_MS) throw new Error("the matchers of this project take too long");
    return matchedInvocationsForHook(invocations, hook, project).map((candidate) => ({
      hook, payload: payloadFor(candidate, eventName, ctx, event),
    }));
  });
}

/** Run the hooks of an event that is not a tool call. `matchOn` is the value their matcher is
 * compared with; an event without one ignores matchers, as Claude Code does. */
export async function runEventHooks(eventName: string, ctx: any, input: {
  matchOn?: string; fields: Record<string, any>; options: ClaudeHooksOptions; signal?: AbortSignal;
}): Promise<InterpretedHookOutput[]> {
  const { project, loaded, lost } = loadProject(ctx);
  if (lost) reportHookFault(ctx, lostReason(project, loaded));
  else if (loaded.state === "error") reportHookFault(ctx, loaded.repair);
  const hooks = activeHooks(loaded.hooks, eventName, input.options).filter((hook) =>
    input.matchOn === undefined || matchClaudeHookMatcher(hook.matcher, input.matchOn));
  if (!hooks.length) return [];
  const access = hookAccess(ctx, loaded);
  if (access === "open") reportHookFault(ctx, `No hook of this project runs. ${notApproved(ctx)}`);
  if (access !== "run") return [];
  const payload = { ...commonPayload(eventName, ctx), ...input.fields };
  return runHookTasks(ctx, eventName, hooks.map((hook) => ({ hook, payload })), input.signal);
}

/** A fault the user has to repair: shown once in a session and kept in the ledger. */
function reportHookFault(ctx: any, text: string): void {
  const message = showHidden(text);
  try { reportDegrade({ ctx, where: "claude_hook", message, short: message, stderrLine: message }); }
  catch { /* reporting must never block the session */ }
}

function reportOutputs(ctx: any, outputs: InterpretedHookOutput[]): void {
  for (const output of outputs) {
    if (output.failClosed && output.reason) reportHookFault(ctx, output.reason);
    for (const message of [output.failureNotice, output.systemMessage]) {
      if (!message) continue;
      try { reportNotice({ ctx, message: showHidden(message), kind: "warning" }); }
      catch { /* reporting must never block the session */ }
    }
  }
}

function deliverPreContext(pi: any, eventName: string, outputs: InterpretedHookOutput[]): void {
  const contexts = outputs.flatMap((output) => output.additionalContext);
  if (!contexts.length) return;
  const sendMessage = pi?.sendMessage;
  if (typeof sendMessage !== "function") return;
  for (const content of contexts) {
    try {
      const pending = sendMessage.call(pi, {
        customType: "claude-hook-context",
        content,
        display: false,
        details: { event: eventName, hook: "claude-hooks" },
      }, { deliverAs: "steer" });
      if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
    } catch { /* context delivery is advisory */ }
  }
}

async function handlePreToolUse(pi: any, event: any, ctx: any, options: ClaudeHooksOptions): Promise<any> {
  const cwd = sessionDir(ctx);
  const toolName = String(event?.toolName ?? "");
  const input = event?.input ?? {};
  const { project, loaded, lost } = loadProject(ctx);
  const wayBack = (lost || loaded.state === "error") && normalizePiToolName(toolName) === "bash" &&
    isWayBack(String(input.command ?? ""), project, cwd);
  if (lost) {
    if (!wayBack && !READING_TOOLS.has(normalizePiToolName(toolName))) return { block: true, reason: lostReason(project, loaded) };
    const known = evaluateClaudeDenyRules(lost.deny.map((raw, index) => ({ id: `earlier-${index + 1}`, raw })), { toolName, input, cwd, project });
    if (known?.denied && !known.failClosed) return { block: true, reason: known.reason };
    if (loaded.state !== "ok") return undefined;
  }
  if (loaded.state === "error") {
    if (wayBack || isAllowedManifestRead(project, cwd, toolName, input)) return undefined;
    return { block: true, reason: loaded.repair };
  }
  if (loaded.state === "absent") return undefined;
  const deny = evaluateClaudeDenyRules(loaded.manifest, { toolName, input, cwd, project });
  if (deny?.denied) {
    return { block: true, reason: deny.reason ?? `Claude deny rule blocked ${toolName}` };
  }
  const tasks = toolHookTasks("PreToolUse", event, ctx, loaded.hooks, options);
  if (!tasks.length && !toolHookTasks("PostToolUse", event, ctx, loaded.hooks, options).length) return undefined;
  const access = hookAccess(ctx, loaded);
  if (access === "open") return lost && wayBack ? undefined : { block: true, reason: notApproved(ctx) };
  if (access !== "run") return undefined;
  const outputs = await runHookTasks(ctx, "PreToolUse", tasks, ctx?.signal);
  if (ctx?.signal?.aborted) return { block: true, reason: "Stopped while the Claude hooks of this call ran" };
  const denied = outputs.find((output) => output.decision === "deny");
  if (denied) return { block: true, reason: denied.reason ?? "Claude hook blocked this call" };
  const ask = outputs.find((output) => output.decision === "ask");
  if (ask) {
    const askReason = ask.reason ?? "Claude hook needs approval";
    const approved = await askUserForHook(pi, ctx, askReason, toolName);
    if (!approved) return { block: true, reason: askReason };
  }
  deliverPreContext(pi, "PreToolUse", outputs);
  return undefined;
}

function isAllowedManifestRead(project: string, cwd: string, toolName: string, input: any): boolean {
  if (normalizePiToolName(toolName) !== "read") return false;
  const target = input?.path ?? input?.file_path ?? input?.filePath;
  if (typeof target !== "string" || !target.trim()) return false;
  const path = toolTargetPath(cwd, target);
  return [CLAUDE_HOOKS_MANIFEST_REL, ...CLAUDE_HOOKS_LAST_GOOD_RELS].some((rel) => join(project, rel) === path);
}

async function askUserForHook(pi: any, ctx: any, question: string, toolName: string): Promise<boolean> {
  if (!ctx || ctx.hasUI !== true) return false;
  const ui = ctx.ui;
  if (!ui) return false;
  const title = "Claude hook approval";
  const detail = showHidden(`${question} (${toolName})`);
  try {
    if (typeof ui.confirm === "function") {
      return Boolean(await ui.confirm(title, detail));
    }
    if (typeof ui.select === "function") {
      const answer = await ui.select(title, ["Allow", "Deny"]);
      return answer === "Allow";
    }
  } catch {
    return false;
  }
  return false;
}

async function handlePostToolUse(pi: any, event: any, ctx: any, options: ClaudeHooksOptions): Promise<any> {
  const { loaded, lost } = loadProject(ctx);
  const readable = withoutDenied(event, ctx, [...loaded.validDenyRules, ...validateManifestDenyRules((lost?.deny ?? []).map((raw) => ({ raw })))]);
  if (loaded.state !== "ok") return readable;
  const outputs = await postToolOutputs(readable ? { ...event, ...readable } : event, ctx, loaded, options);
  const toolName = String(event?.toolName ?? "");
  const additions: Array<{ type: "text"; text: string }> = [];
  for (const output of outputs) {
    if (output.failClosed) continue;
    if (output.decision === "deny") {
      additions.push({ type: "text", text: `[claude-hook] ${output.reason ?? "PostToolUse hook blocked"}` });
    } else if (output.decision === "ask") {
      const approved = await askUserForHook(pi, ctx, output.reason ?? "Claude hook needs approval", toolName);
      if (!approved) additions.push({ type: "text", text: `[claude-hook] ${output.reason ?? "PostToolUse hook needs approval"}` });
    }
    for (const context of output.additionalContext) additions.push({ type: "text", text: context });
  }
  if (!additions.length) return readable;
  const current = readable?.content ?? (Array.isArray(event?.content) ? event.content : []);
  return { content: [...current, ...additions] };
}

async function postToolOutputs(
  event: any, ctx: any, loaded: ManifestLoadResult, options: ClaudeHooksOptions,
): Promise<InterpretedHookOutput[]> {
  const tasks = toolHookTasks("PostToolUse", event, ctx, loaded.hooks, options);
  if (!tasks.length || hookAccess(ctx, loaded) !== "run") return [];
  return runHookTasks(ctx, "PostToolUse", tasks, ctx?.signal);
}

/** A grep result without what a Read deny rule keeps from the model, when there is such a part. */
function withoutDenied(event: any, ctx: any, rules: ValidatedDenyRule[]): { content: any[] } | undefined {
  if (normalizePiToolName(event?.toolName) !== "grep" || !Array.isArray(event.content)) return undefined;
  const context = { toolName: "grep", input: event.input, cwd: sessionDir(ctx), project: projectDir(ctx) };
  let removed = 0;
  const content = event.content.map((part: any) => {
    if (part?.type !== "text") return part;
    const result = withoutDeniedLines(rules, context, String(part.text ?? ""));
    removed += result.removed;
    return { ...part, text: result.text };
  });
  return removed ? { content: [...content, { type: "text",
    text: `[${removed} line${removed === 1 ? "" : "s"} left out: a Claude deny rule covers the file]` }] } : undefined;
}

/** The skill a prompt starts or a tool call reads, if any: from then on its own hooks are active. */
function skillNamed(text: unknown): string | undefined {
  const value = String(text ?? "");
  return /^\s*\/skill:([^\s/]+)/.exec(value)?.[1] ?? /(?:^|[\\/])([^\\/]+)[\\/]SKILL\.md$/.exec(value)?.[1];
}

/** Register the tool hooks. Returns the options with the skills that are active in this session,
 * for the events of session-hooks.ts. */
export function registerClaudeHooks(pi: ExtensionAPI, given: ClaudeHooksOptions = {}): ClaudeHooksOptions {
  const api: any = pi;
  const started = new Set<string>();
  const start = (text: unknown) => {
    const skill = skillNamed(text);
    if (skill) started.add(skill);
  };
  const options: ClaudeHooksOptions = { ...given, activeSkills: () => [
    ...(typeof given.activeSkills === "function" ? given.activeSkills() : given.activeSkills ?? []), ...started] };
  api.on("input", async (event: any) => { start(event?.text); });
  api.on("tool_call", async (event: any, ctx: any) => {
    let result: any;
    try { result = await handlePreToolUse(api, event, ctx, options); }
    catch (error) {
      return { block: true, reason: `The Claude hooks of this call could not run: ${oneLineOf(error instanceof Error ? error.message : error)}` };
    }
    if (!result && normalizePiToolName(event?.toolName) === "read") start(event.input?.path ?? event.input?.file_path);
    return result;
  });
  api.on("tool_result", async (event: any, ctx: any) => {
    if (isRefusedResult(event)) return undefined;
    try { return await handlePostToolUse(api, event, ctx, options); }
    catch (error) {
      reportHookFault(ctx, `The Claude hooks and rules for a result could not run: ${oneLineOf(error instanceof Error ? error.message : error)}`);
      return normalizePiToolName(event?.toolName) === "grep"
        ? { content: [{ type: "text", text: "[left out: the deny rules for this result could not be checked]" }] } : undefined;
    }
  });
  return options;
}
