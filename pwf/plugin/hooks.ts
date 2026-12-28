/** Runtime runner for carried Claude hooks and deny rules.
 *
 * Registered before registerGuards in index.ts so PreToolUse/PostToolUse rules
 * apply to main sessions, children, print/json/rpc modes, and codemode nested
 * tool calls. Hooks run asynchronously (never spawnSync); all matching hooks of
 * a call run concurrently and the call waits for all blocking hooks.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentDir } from "./config.ts";
import { evaluateClaudeDenyRules, normalizePiToolName, sameMcpToolName, validateManifestDenyRules, type ValidatedDenyRule } from "./deny-rules.ts";
import { reportNotice } from "./report.ts";
import { readBytesNoFollow } from "./state.ts";

export const CLAUDE_HOOKS_MANIFEST_REL = ".pi/workforce/claude-hooks.json";
export const CLAUDE_HOOKS_LAST_GOOD_RELS = [
  ".pi/workforce/claude-hooks.last-good.json",
  ".pi/workforce/last-good/claude-hooks.json",
];
const MANIFEST_REPORT_REL = ".pi/workforce/convert-report.json";
const MAX_HOOK_OUTPUT_BYTES = 1024 * 1024;
const HOOK_TIMEOUT_DEFAULTS: Record<string, number> = {
  UserPromptSubmit: 30,
  SessionEnd: 1.5,
};
const DEFAULT_HOOK_TIMEOUT_SEC = 600;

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
  | { state: "ok"; manifest: HooksManifest; hooks: HookEntry[]; denyRules: unknown[]; validDenyRules: ValidatedDenyRule[] }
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
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function oneLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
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
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) return configured;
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

/** Exact tokens of a matcher, or undefined when Claude Code reads it as a regular expression. */
function matcherTokens(matcher: string): string[] | undefined {
  return /^[A-Za-z0-9_\-\s,|]+$/.test(matcher)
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
    if (!tokens.length) return configuredName;
    return tokens.find((token) => token === claudeToolName ||
      (mcp && token.startsWith("mcp") && sameMcpToolName(token, claudeToolName)));
  }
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

function validateMatcher(matcher: string, hookId: string): void {
  const trimmed = matcher.trim();
  if (trimmed === "" || trimmed === "*") return;
  if (matcherTokens(matcher)) return;
  try {
    new RegExp(matcher);
  } catch (error) {
    throw new Error(`hook ${hookId} matcher regex is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function normalizeMaskedArgs(value: unknown, hookId: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`hook ${hookId} args must be a list of strings`);
  }
  return [...value];
}

function normalizeMaskedEnv(value: unknown, hookId: string): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw new Error(`hook ${hookId} env must be an object`);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") throw new Error(`hook ${hookId} env.${key} must be a string`);
    out[key] = item;
  }
  return out;
}

function normalizeScope(value: unknown, hookId: string): HookEntry["scope"] {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) throw new Error(`hook ${hookId} scope must be an object`);
  const kind = String(value.kind ?? "");
  if (!["project", "skill", "agent"].includes(kind)) {
    throw new Error(`hook ${hookId} scope kind is unsupported: ${kind || "(missing)"}`);
  }
  const name = value.name === undefined || value.name === null ? undefined : String(value.name);
  if ((kind === "skill" || kind === "agent") && !name) {
    throw new Error(`hook ${hookId} ${kind} scope needs a name`);
  }
  return name === undefined ? { kind } : { kind, name };
}

function normalizeHookEntry(entry: unknown, index: number): HookEntry | null {
  if (!isPlainObject(entry)) throw new Error(`hooks[${index}] is not an object`);
  const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `hooks[${index}]`;
  if (entry.carried === false) {
    if (typeof entry.notProtectedInPi === "string" && entry.notProtectedInPi.trim()) return null;
    throw new Error(`hook ${id} is not carried and has no NOT PROTECTED reason`);
  }
  if (typeof entry.event !== "string" || !entry.event.trim()) throw new Error(`hook ${id} event is missing`);
  const matcherRaw = entry.matcher === undefined || entry.matcher === null ? "" : entry.matcher;
  if (typeof matcherRaw !== "string") throw new Error(`hook ${id} matcher must be a string`);
  validateMatcher(matcherRaw, id);
  if (typeof entry.command !== "string" || !entry.command.trim()) throw new Error(`hook ${id} command is missing`);
  const args = normalizeMaskedArgs(entry.args, id);
  const env = normalizeMaskedEnv(entry.env, id);
  const timeout = entry.timeoutSec === undefined || entry.timeoutSec === null ? null : entry.timeoutSec;
  if (timeout !== null && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)) {
    throw new Error(`hook ${id} timeoutSec must be a positive number or null`);
  }
  if (entry.async !== undefined && typeof entry.async !== "boolean") {
    throw new Error(`hook ${id} async must be a boolean`);
  }
  const onFailure = entry.onFailure === undefined || entry.onFailure === null ? "report" : entry.onFailure;
  if (onFailure !== "block" && onFailure !== "report") {
    throw new Error(`hook ${id} onFailure must be block or report`);
  }
  if (entry.dedupeKey !== undefined && typeof entry.dedupeKey !== "string") {
    throw new Error(`hook ${id} dedupeKey must be a string`);
  }
  if (entry.sources !== undefined && (!Array.isArray(entry.sources) || entry.sources.some((item) => typeof item !== "string"))) {
    throw new Error(`hook ${id} sources must be a list of strings`);
  }
  const scope = normalizeScope(entry.scope, id);
  return {
    id,
    dedupeKey: typeof entry.dedupeKey === "string" ? entry.dedupeKey : undefined,
    event: entry.event,
    matcher: matcherRaw,
    matcherKind: typeof entry.matcherKind === "string" ? entry.matcherKind : undefined,
    matcherField: typeof entry.matcherField === "string" ? entry.matcherField : null,
    matcherValues: entry.matcherValues,
    matcherSemantics: entry.matcherSemantics,
    piEvent: typeof entry.piEvent === "string" ? entry.piEvent : null,
    piEvents: Array.isArray(entry.piEvents) ? entry.piEvents.map(String) : undefined,
    command: entry.command,
    script: typeof entry.script === "string" && entry.script.trim() ? entry.script : undefined,
    args,
    env,
    timeoutSec: timeout,
    statusMessage: typeof entry.statusMessage === "string" ? entry.statusMessage : undefined,
    async: entry.async === true,
    onFailure,
    origin: isPlainObject(entry.origin) ? entry.origin : undefined,
    scope,
    sources: Array.isArray(entry.sources) ? [...entry.sources] : undefined,
    carried: true,
    ...(typeof entry.notProtectedInPi === "string" ? { notProtectedInPi: entry.notProtectedInPi } : {}),
  };
}

function validateManifestShape(value: unknown): { manifest: HooksManifest; hooks: HookEntry[]; denyRules: unknown[]; validDenyRules: ValidatedDenyRule[] } {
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
  for (let index = 0; index < hooksRaw.length; index++) {
    const hook = normalizeHookEntry(hooksRaw[index], index);
    if (hook) hooks.push(hook);
  }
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
  return { manifest, hooks, denyRules: denyRaw, validDenyRules };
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
  return `The carried Claude hooks manifest .pi/workforce/claude-hooks.json is unusable (${detail}); run pwf convert again to repair it.`;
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
    const raw = readBytesNoFollow(path).toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const reason = `manifest JSON is invalid: ${error instanceof Error ? error.message : String(error)}`;
      return { state: "error", reason, repair: manifestRepairSentence(reason), hooks: [], denyRules: [], validDenyRules: [] };
    }
    const validated = validateManifestShape(parsed);
    return { state: "ok", manifest: validated.manifest, hooks: validated.hooks, denyRules: validated.denyRules, validDenyRules: validated.validDenyRules };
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

/** Build the Claude tool invocation(s) represented by one Pi tool call. */
export function claudeToolInvocationsForCall(toolName: string, input: unknown): ClaudeToolInvocation[] {
  const rawTool = String(toolName ?? "");
  const tool = normalizePiToolName(rawTool);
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

function envValue(ctx: any, key: string): string {
  const value = ctx?.[key];
  return value === undefined || value === null ? "" : String(value);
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
    const started = Date.now();
    const timeoutMs = Math.max(1, Math.ceil(timeoutSec * 1000));
    let child: ReturnType<typeof spawn>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (result: HookProcessResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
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
      const pid = child?.pid;
      try {
        if (pid && process.platform !== "win32") process.kill(-pid, "SIGKILL");
        else child?.kill("SIGKILL");
      } catch {
        try { child?.kill("SIGKILL"); } catch { /* already gone */ }
      }
      const killFallback = setTimeout(() => {
        settle({ exitCode: null, signal: null, stdout, stderr, timedOut: true, stdoutTruncated, stderrTruncated });
      }, Math.min(500, Math.max(50, timeoutMs)));
      if (typeof (killFallback as any).unref === "function") (killFallback as any).unref();
    }, timeoutMs);
    child.once("error", (error: any) => {
      spawnError = error?.code ? String(error.code) : String(error);
      settle({ exitCode: null, signal: null, stdout, stderr, timedOut, spawnError, stdoutTruncated, stderrTruncated });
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
  const filePath = details.filePath ?? details.file_path ?? details.path ?? input.file_path ?? input.path;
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

export function interpretHookResult(hook: HookEntry, result: HookProcessResult, eventName: string): InterpretedHookOutput {
  const label = hookLabel(hook);
  const parsed = parseHookOutput(result.stdout);
  const out: InterpretedHookOutput = {
    decision: "none",
    additionalContext: [],
    failClosed: false,
    plainToModel: "",
  };
  if (result.timedOut) {
    out.decision = "deny";
    out.failClosed = true;
    out.reason = `Claude hook ${label} timed out after ${resolveHookTimeoutSec(hook)}s`;
    return out;
  }
  if (result.spawnError) {
    out.decision = "deny";
    out.failClosed = true;
    out.reason = `Claude hook ${label} could not start (${result.spawnError})`;
    return out;
  }
  const code = result.exitCode;
  if (code === 126 || code === 127) {
    out.decision = "deny";
    out.failClosed = true;
    const detail = oneLineOf(result.stderr);
    out.reason = `Claude hook ${label} did not start: the script, or a command in it, is missing or not ` +
      `executable (exit ${code})${detail ? `: ${detail}` : ""}`;
    return out;
  }
  if (code === 2) {
    out.decision = "deny";
    out.reason = clip(result.stderr.trim() || "it exited 2", 4000);
    out.reason = `Claude hook ${label} blocked: ${out.reason}`;
    return out;
  }
  if (code !== 0) {
    const message = oneLineOf(result.stderr || result.stdout || `exit code ${String(code ?? "signal")}`);
    if (hook.onFailure === "block") {
      out.decision = "deny";
      out.reason = `Claude hook ${label} failed and onFailure is block: ${message}`;
      return out;
    }
    out.failureNotice = `Claude hook ${label} failed (exit ${String(code ?? "signal")}): ${message}`;
    return out;
  }
  if (parsed.plain && plainStdoutVisibleToModel(eventName)) out.plainToModel = parsed.plain.trim();
  const json = parsed.json;
  if (!json) return out;
  const hso = isPlainObject(json.hookSpecificOutput) ? json.hookSpecificOutput : undefined;
  if (hso) {
    const matchingEvent = hso.hookEventName === eventName;
    const decision = hso.permissionDecision;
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
      out.additionalContext.push(hso.additionalContext);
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

function hookEnv(hook: HookEntry, baseEnv: NodeJS.ProcessEnv, vars: {
  cwd: string;
  sessionId: string;
  transcriptPath: string;
  claudeToolName: string;
  eventName: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...hook.env };
  env.CLAUDE_PROJECT_DIR = vars.cwd;
  env.CLAUDE_SESSION_ID = vars.sessionId;
  env.CLAUDE_TRANSCRIPT_PATH = vars.transcriptPath;
  env.CLAUDE_TOOL_NAME = vars.claudeToolName;
  env.CLAUDE_HOOK_EVENT = vars.eventName;
  return env;
}

function payloadFor(candidate: ClaudeToolInvocation, eventName: string, ctx: any, event: any): Record<string, any> {
  const { sessionId, transcriptPath } = sessionInfo(ctx);
  const cwd = resolve(String(ctx?.cwd ?? process.cwd()));
  const payload: Record<string, any> = {
    hook_event_name: eventName,
    session_id: sessionId,
    transcript_path: transcriptPath,
    cwd,
    permission_mode: typeof ctx?.permissionMode === "string" && ctx.permissionMode ? ctx.permissionMode : "default",
    tool_use_id: String(event?.toolCallId ?? ""),
    tool_name: candidate.claudeToolName,
    tool_input: candidate.toolInput,
  };
  if (eventName === "PostToolUse") payload.tool_response = mapPostToolResponse(candidate, event);
  return payload;
}

interface HookRunContext {
  eventName: string;
  ctx: any;
  event: any;
  hooks: HookEntry[];
  invocations: ClaudeToolInvocation[];
  options: ClaudeHooksOptions;
  pi: any;
}

interface HookExecution {
  hook: HookEntry;
  candidate: ClaudeToolInvocation;
  output?: InterpretedHookOutput;
}

async function runMatchingForCall(input: HookRunContext): Promise<{ outputs: HookExecution[]; failures: string[] }> {
  const selected = dedupeHooks(input.hooks).filter((hook) =>
    hook.event === input.eventName && hookScopeActive(hook.scope, input.options));
  const cwd = resolve(String(input.ctx?.cwd ?? process.cwd()));
  const tasks: Array<{ hook: HookEntry; candidate: ClaudeToolInvocation }> = [];
  for (const hook of selected) {
    for (const candidate of matchedInvocationsForHook(input.invocations, hook, cwd)) {
      tasks.push({ hook, candidate });
    }
  }
  const { sessionId, transcriptPath } = sessionInfo(input.ctx);
  const blocking: Array<Promise<HookExecution>> = [];
  for (const task of tasks) {
    const { hook, candidate } = task;
    const payload = payloadFor(candidate, input.eventName, input.ctx, input.event);
    const stdinText = JSON.stringify(payload);
    const env = hookEnv(hook, process.env, {
      cwd,
      sessionId,
      transcriptPath,
      claudeToolName: candidate.claudeToolName,
      eventName: input.eventName,
    });
    const pending = runHookProcess(hook, cwd, env, stdinText).then((result) => {
      const output = interpretHookResult(hook, result, input.eventName);
      return { hook, candidate, output } satisfies HookExecution;
    });
    if (hook.async) {
      // Async hooks run beside the call and can never block or modify it.
      void pending.catch(() => undefined);
    } else {
      blocking.push(pending);
    }
  }
  const outputs = await Promise.all(blocking);
  const failures: string[] = [];
  for (const item of outputs) {
    const notice = item.output?.failureNotice;
    if (notice) failures.push(notice);
  }
  return { outputs, failures };
}

function reportFailures(ctx: any, failures: string[]): void {
  for (const line of failures) {
    try { reportNotice({ ctx, message: line, kind: "warning" }); }
    catch { /* reporting must never block a tool call */ }
  }
}

function deliverPreContext(pi: any, ctx: any, eventName: string, outputs: HookExecution[]): void {
  const contexts = outputs.flatMap((item) => item.output?.additionalContext ?? []).filter(Boolean);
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
  const cwd = resolve(String(ctx?.cwd ?? process.cwd()));
  const toolName = String(event?.toolName ?? "");
  const input = event?.input ?? {};
  const loaded = loadClaudeHooksManifest(cwd);
  if (loaded.state === "error") {
    if (isAllowedManifestRead(cwd, toolName, input)) return undefined;
    return { block: true, reason: loaded.repair };
  }
  if (loaded.state === "absent") return undefined;
  const deny = evaluateClaudeDenyRules(loaded.manifest, { toolName, input, cwd });
  if (deny?.denied) {
    return { block: true, reason: deny.reason ?? `Claude deny rule blocked ${toolName}` };
  }
  const invocations = claudeToolInvocationsForCall(toolName, input);
  const { outputs, failures } = await runMatchingForCall({
    eventName: "PreToolUse",
    ctx,
    event,
    hooks: loaded.hooks,
    invocations,
    options,
    pi,
  });
  reportFailures(ctx, failures);
  const decisions = outputs.map((item) => ({ item, output: item.output! })).filter((item) => item.output);
  const denies = decisions.filter((item) => item.output.decision === "deny");
  if (denies.length) return { block: true, reason: denies[0].output.reason ?? "Claude hook blocked this call" };
  const asks = decisions.filter((item) => item.output.decision === "ask");
  if (asks.length) {
    const askReason = asks[0].output.reason ?? "Claude hook needs approval";
    const approved = await askUserForHook(pi, ctx, askReason, toolName);
    if (!approved) return { block: true, reason: askReason };
  }
  deliverPreContext(pi, ctx, "PreToolUse", outputs);
  return undefined;
}

function isAllowedManifestRead(cwd: string, toolName: string, input: any): boolean {
  if (normalizePiToolName(toolName) !== "read") return false;
  const target = input && typeof input === "object" ? (input.path ?? input.file_path ?? input.filePath) : undefined;
  if (typeof target !== "string" || !target.trim()) return false;
  const raw = target.replace(/\\/g, "/");
  if (raw.startsWith("~") || raw.split("/").includes("..")) return false;
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
  const rel = relative(resolve(cwd), abs).replace(/\\/g, "/");
  return rel === CLAUDE_HOOKS_MANIFEST_REL || CLAUDE_HOOKS_LAST_GOOD_RELS.includes(rel);
}

async function askUserForHook(pi: any, ctx: any, question: string, toolName: string): Promise<boolean> {
  if (!ctx || ctx.hasUI !== true) return false;
  const ui = ctx.ui;
  if (!ui) return false;
  const title = "Claude hook approval";
  const detail = `${question} (${toolName})`;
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
  const cwd = resolve(String(ctx?.cwd ?? process.cwd()));
  const loaded = loadClaudeHooksManifest(cwd);
  if (loaded.state !== "ok") return undefined;
  const toolName = String(event?.toolName ?? "");
  const input = event?.input ?? {};
  const invocations = claudeToolInvocationsForCall(toolName, input);
  const { outputs, failures } = await runMatchingForCall({
    eventName: "PostToolUse",
    ctx,
    event,
    hooks: loaded.hooks,
    invocations,
    options,
    pi,
  });
  const postFailures = [...failures];
  for (const item of outputs) {
    if (item.output?.failClosed && item.output.reason) postFailures.push(item.output.reason);
  }
  reportFailures(ctx, postFailures);
  const additions: Array<{ type: "text"; text: string }> = [];
  for (const item of outputs) {
    const output = item.output;
    if (!output) continue;
    if (output.failClosed) continue;
    if (output.decision === "deny") {
      additions.push({ type: "text", text: `[claude-hook] ${output.reason ?? "PostToolUse hook blocked"}` });
    } else if (output.decision === "ask") {
      const approved = await askUserForHook(pi, ctx, output.reason ?? "Claude hook needs approval", toolName);
      if (!approved) additions.push({ type: "text", text: `[claude-hook] ${output.reason ?? "PostToolUse hook needs approval"}` });
    }
    for (const context of output.additionalContext) additions.push({ type: "text", text: context });
  }
  if (!additions.length) return undefined;
  const current = Array.isArray(event?.content) ? event.content : [];
  return { content: [...current, ...additions] };
}

export function registerClaudeHooks(pi: ExtensionAPI, options: ClaudeHooksOptions = {}): void {
  const api: any = pi;
  api.on("tool_call", async (event: any, ctx: any) => handlePreToolUse(api, event, ctx, options));
  api.on("tool_result", async (event: any, ctx: any) => handlePostToolUse(api, event, ctx, options));
}
