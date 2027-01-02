/** Depth-scoped Pi child runtime shared by subagents and jurors. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { agentSlotsSidecar, waitForAgentSlot } from "./agent-slots.ts";
import { canSpawn, discoverAgents, stepCapReached, type AgentDefinition } from "./agents.ts";
import { isRefusedResult } from "./bash-refusal.ts";
import { liveSubagentSessions } from "./activity.ts";
import { agentDir } from "./config.ts";
import { gitAtRoot, gitRoot, readable } from "./git.ts";
import { jurorGitSettings } from "./guards.ts";
import { heavyQueuedSessions, SCRIPT_DESCRIPTION_GUIDANCE } from "./heavy.ts";
import { childLoginRefusal, childModelArgs, childModelEnv, childModelRefusal, loginAndId } from "./child-model.ts";
import { extensionLogin, loginHints, registryWithLogin } from "./login-extension.ts";
import { askOwnSettings, reportIgnoredChoice } from "./model-consent.ts";
import { formatAgentRunFailure, formatAgentStartFailure, loadModelModes, loginsOfAgents, resolveAgentModelChoice, resolveAgentModelChoiceWithRegistry, validateAgentModelChoice, type ModelMode, type ModelModeSource, type ResolvedModelChoice } from "./model-modes.ts";
import { finishSpawn, loadAllSessionLedgers, loadLatestWork, loadOneSessionLedger, markSpawnReport, markSpawnReportsAnnounced, queueForSession, resumeSpawn, spawnHasWaitingRow, startSpawn } from "./issues.ts";
import { SlotPool, nestedSubagentLimit, subagentLimit } from "./limits.ts";
import { heldNote, missingFromOrder, orderLine, orderRows, type OrderLedger } from "./peer.ts";
import { workable } from "./queue.ts";
import { bindReportContext, reportDegrade, reportNotice } from "./report.ts";
import { ensureReportCheckClosing, parseReportCheckVerdict, readChildSessionTranscript, reportCheckGate, reportCheckNote, reportCheckPrompt, reportCheckReasonText, resolveReportCheckTranscript, REPORT_CHECK_MESSAGE_PREFIX, type ReportCheckTranscript } from "./report-check.ts";
import { LinkedFolderError, appendOwnedJsonl, linkedFolder, paths, recordsLink, safeId, utcNow, writeOwnedFile, writeOwnedText, withStateLock } from "./state.ts";
import { screenText } from "./short-text.ts";
import { cutToWidth, normalizeAgentDescription, shortAgentDescription, visibleWidth } from "./worklist.ts";

/** Remove the internal order line once orderRows() has read it; keep surrounding task text. */
export function stripIssueOrderLine(prompt: string): string {
  const text = String(prompt ?? "");
  const match = orderLine(text);
  if (!match) return text;
  let start = match.index;
  let end = start + match[0].length;
  if (text[end] === "\n") {
    end += 1;
    if (end === text.length && start > 0 && text[start - 1] === "\n") start -= 1;
  } else if (start > 0 && text[start - 1] === "\n") {
    start -= 1;
  }
  return text.slice(0, start) + text.slice(end);
}

export interface ChildRunControl {
  sendSteer: (message: string) => boolean;
}

export interface ChildRequest {
  cwd: string;
  agentDir: string;
  sessionDir?: string;
  /** Login and id with a slash between them. `login` says where the login ends, which can hold one too. */
  model: string;
  login?: string;
  thinking: string;
  /** The models of the session, to find out whether an extension brings the login. */
  registry?: any;
  agent: AgentDefinition;
  prompt: string;
  mode?: "json" | "rpc";
  spawnId?: string;
  parentSession?: string;
  signal?: AbortSignal;
  stepCap?: number;
  stepsFile?: string;
  onEvent?: (event: any) => void;
  onStart?: (pid: number) => void;
  onControl?: (control: ChildRunControl | undefined) => void;
  onPromptAccepted?: () => void;
  /** Write this run's transcript beside the first one instead of overwriting it. */
  transcriptSuffix?: string;
  /** Report-check juror only: SIGKILL this child after a stop if it ignores SIGTERM for this long.
   * Absent, an ordinary agent stops as 1.6.0 (SIGTERM only on abort). */
  killAfterTermMs?: number;
}

export interface ChildResult {
  status: "completed" | "partial" | "failed" | "aborted" | "UNAVAILABLE";
  spawnId: string;
  childSessionId?: string;
  finalText: string;
  partialText?: string;
  partialNote?: string;
  /** The step cap aborted the run; one that answered on its last step is not cut. */
  cut?: boolean;
  exitCode: number | null;
  error?: string;
  transcriptPath?: string;
}

export const STEP_CAP_MARKER = "PWF_STEP_CAP_REACHED";
export const STEP_CAP_COMPLETED_MARKER = "PWF_STEP_CAP_COMPLETED";
export const STEP_CAP_WARNING_MARKER = "PWF_STEP_CAP_WARNING";
export const STEP_CAP_WARNING_TYPE = "workforce-step-cap-warning";
export const STEP_CAP_REASON = "step cap reached";
export const PI_WORKFORCE_STEPS_FILE_ENV = "PI_WORKFORCE_STEPS_FILE";
export const DEFAULT_FINISHED_TTL_MS = 5 * 60 * 1000;
/** How long a cut agent is kept, and holds back a new one of its role (OpenCode Workforce, `turn-budget.js`). */
export const CUT_STALE_MS = 30 * 60 * 1000;

/** A user message extends the step cap by one base budget; extra messages add another. */
export function extendedStepCap(baseCap: number, userMessageCount: number): number {
  const base = Number.isFinite(baseCap) ? Math.floor(baseCap) : 0;
  if (base <= 0) return 0;
  const count = Number.isFinite(userMessageCount) ? Math.max(0, Math.floor(userMessageCount)) : 0;
  return base + base * count;
}

export interface StepCapFileState {
  baseCap: number;
  cap: number;
  messages: number;
}

export function stepCapFileState(baseCap: number, userMessageCount: number): StepCapFileState {
  const base = Number.isFinite(baseCap) && baseCap > 0 ? Math.floor(baseCap) : 0;
  const messages = Number.isFinite(userMessageCount) ? Math.max(0, Math.floor(userMessageCount)) : 0;
  return { baseCap: base, cap: extendedStepCap(base, messages), messages };
}

export function writeStepCapFile(path: string, baseCap: number, userMessageCount: number): StepCapFileState | undefined {
  if (!path) return undefined;
  const state = stepCapFileState(baseCap, userMessageCount);
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, JSON.stringify(state) + "\n", { mode: 0o600 });
  renameSync(temp, path);
  return state;
}

export function readStepCapFile(path: string): StepCapFileState | undefined {
  if (!path) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rawBase = Number(parsed.baseCap ?? 0);
    const baseCap = Number.isFinite(rawBase) && rawBase > 0 ? Math.floor(rawBase) : 0;
    const cap = Number(parsed.cap);
    const messages = Number(parsed.messages ?? 0);
    if (!Number.isFinite(cap) || cap <= 0) return undefined;
    return {
      baseCap: Number.isFinite(baseCap) && baseCap > 0 ? Math.floor(baseCap) : 0,
      cap: Math.floor(cap),
      messages: Number.isFinite(messages) && messages > 0 ? Math.floor(messages) : 0,
    };
  } catch {
    return undefined;
  }
}

export function cleanupStepCapFile(path: string | undefined): void {
  if (!path) return;
  try { unlinkSync(path); } catch { /* already gone */ }
  try { unlinkSync(`${path}.tmp-${process.pid}`); } catch { /* no temp file */ }
}

export function finishedAgentTtlMs(): number {
  const raw = process.env.PI_WORKFORCE_FINISHED_TTL_MS;
  if (raw !== undefined && String(raw).trim() !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return Math.floor(value);
  }
  return DEFAULT_FINISHED_TTL_MS;
}

// A cut agent is continued, not replaced: a new one would start its work over.
// `cap`: missing for a cut agent whose continuation ended early for another reason.
export function cutNote(agent: string, spawnId: string, cap?: number): string {
  return `The ${agent} subagent (${spawnId}) ` + (cap === undefined
    ? "was cut at its step cap before, and this run did not finish either, so its work may be unfinished."
    : `used all ${cap} of its steps, so its reply may describe unfinished work.`) + " If anything is left, continue that same agent: call `subagent` with resume " +
    `"${spawnId}" and the next action. It keeps its context and gets a fresh allowance. A new agent ` +
    "would start the work over.";
}

export function cutRefusal(agent: string, spawnIds: string[]): string {
  return `Stopped once: a ${agent} subagent used all of its steps on this work and still holds its context ` +
    `(${spawnIds.join(", ")}). Continue it by calling \`subagent\` with resume, that id and the next action. ` +
    "If it had finished, or this order is different work, run the same call again; it will pass.";
}

export interface ChildOutcome {
  code: number | null;
  signal: string | null;
  error?: string;
}

export function assistantMessageText(message: any): string {
  if (!Array.isArray(message?.content)) return "";
  return message.content.filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text).join("\n");
}

/** `kept`: false for an agent that is gone once it has answered, so nobody can continue it. */
export function stepCapWarning(used: number, cap: number, kept = true): string {
  return `STEP BUDGET: you have used ${used} of ${cap} steps. Wrap up now and answer with what is done, ` +
    `what is left, and what must not be redone before the step cap (${cap}) is reached.` +
    (kept ? " Whoever sent you can continue this same session with a fresh allowance." : "");
}

/** The last notice, ported from OpenCode Workforce (`turn-budget.js`, FINAL_TEXT). */
export function stepCapFinalNotice(used: number, cap: number): string {
  return `STEP BUDGET: ${used} of ${cap} steps used. RETURN NOW with whatever exists. Verify nothing more. ` +
    "If the artifact is not written, write it in one call, then reply: what is done, what is left, " +
    "what must not be redone. A partial account beats one the limit cuts off.";
}

/** Three steps before the cap: room to write and to answer. A cap of 3 or less has no such step. */
export function stepCapFinalTurn(cap: number): number {
  return cap > 3 ? cap - 3 : 0;
}

export function stepCapWarningTurn(cap: number): number {
  if (cap < 2) return 0;
  return Math.min(cap - 1, Math.max(1, Math.ceil(cap * 0.8)));
}

export function stepCapReason(_cap?: number): string {
  return STEP_CAP_REASON;
}

function markerDetail(stderr: string, marker: string): string | undefined {
  const line = stderr.split(/\r?\n/).find((row) => row.includes(marker));
  if (!line) return undefined;
  return line.slice(line.indexOf(marker) + marker.length).replace(/^[:\s]+/, "").trim() || undefined;
}

export function parseStepCapReason(stderr: string): string | undefined {
  const detail = markerDetail(stderr, STEP_CAP_MARKER);
  if (detail) return detail;
  return stderr.split(/\r?\n/).some((row) => row.includes(STEP_CAP_MARKER)) ? STEP_CAP_REASON : undefined;
}

export function parseStepCapCompleted(stderr: string): string | undefined {
  return markerDetail(stderr, STEP_CAP_COMPLETED_MARKER);
}

export function parseStepCapWarning(stderr: string): boolean {
  return stderr.split(/\r?\n/).some((row) => row.includes(STEP_CAP_WARNING_MARKER));
}

export function isFinalAssistantAnswer(message: any): boolean {
  if (!message || message.role !== "assistant") return false;
  const content = Array.isArray(message.content) ? message.content : [];
  if (content.some((part: any) => part && (part.type === "toolCall" || part.type === "tool_use"))) return false;
  if (message.stopReason === "toolUse" || message.stopReason === "aborted" || message.stopReason === "error") return false;
  return assistantMessageText(message).trim().length > 0;
}

/** Raw child stderr made safe for a report or note: no control/escape bytes, one line, at most
 * 2000 characters keeping both the head and the tail so a real error at the end survives. */
export function cleanChildErrorText(value: unknown, limit = 2000): string {
  const text = String(value ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, " ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return text;
  const marker = " ... ";
  if (limit <= marker.length + 2) return text.slice(0, limit);
  const room = limit - marker.length;
  const head = Math.ceil(room / 2);
  const tail = room - head;
  return text.slice(0, head) + marker + text.slice(text.length - tail);
}

export function summarizeChildRun(input: {
  events: any[];
  stderr: string;
  outcome: ChildOutcome;
  aborted?: boolean;
}): Pick<ChildResult, "status" | "finalText" | "partialText" | "partialNote" | "error" | "cut"> {
  const assistants = input.events.filter((event) =>
    event?.type === "message_end" && event.message?.role === "assistant");
  const lastMessage = assistants.length ? assistants[assistants.length - 1].message : undefined;
  const lastText = assistantMessageText(lastMessage);
  const stepCap = parseStepCapReason(input.stderr);
  const stepCapCompleted = parseStepCapCompleted(input.stderr);
  const warned = parseStepCapWarning(input.stderr);
  const answeredAtCap = Boolean(stepCapCompleted || stepCap) && isFinalAssistantAnswer(lastMessage);
  const responseFailed = lastMessage?.stopReason === "aborted" || lastMessage?.stopReason === "error";
  const failed = Boolean(input.outcome.error || input.outcome.signal ||
    input.outcome.code !== 0 || responseFailed);
  if (answeredAtCap) {
    const partialText = assistants.map((event) => assistantMessageText(event.message))
      .filter((text) => text.trim()).join("\n\n");
    const unfinished = warned && Boolean(stepCapCompleted || stepCap);
    return {
      status: unfinished ? "partial" : "completed",
      finalText: lastText || partialText,
      partialText: partialText && partialText !== lastText ? partialText : undefined,
      partialNote: unfinished
        ? "wrapped up at the step cap, may be unfinished, see Left"
        : (stepCapCompleted || "step cap reached; returned the final answer on the last allowed step (partial if scope remained)"),
      error: undefined,
      ...(stepCap ? { cut: true } : {}),
    };
  }
  if (!stepCap && !failed && !stepCapCompleted) {
    const partialNote = stepCapCompleted;
    return {
      status: lastText ? "completed" : "UNAVAILABLE",
      finalText: lastText,
      ...(partialNote ? { partialNote } : {}),
    };
  }
  const partialText = assistants.map((event) => assistantMessageText(event.message))
    .filter((text) => text.trim()).join("\n\n");
  const error = stepCap ?? input.outcome.error ??
    (responseFailed ? (lastMessage.errorMessage || `child response ${lastMessage.stopReason}`) : undefined) ??
    (input.stderr.trim() ? cleanChildErrorText(input.stderr) || undefined : undefined);
  return {
    status: stepCap || input.aborted ? "aborted" : "failed",
    finalText: partialText || lastText,
    partialText: partialText || undefined,
    error,
    ...(stepCap ? { cut: true } : {}),
  };
}

export function formatSubagentOutput(result: ChildResult): string {
  if (result.status === "completed" || result.status === "partial") {
    const note = result.partialNote?.trim();
    return note ? `${result.finalText}\n\nPartial note: ${note}` : result.finalText;
  }
  const reason = result.error || (result.status === "UNAVAILABLE" ? "no child output" : result.status);
  const partial = result.partialText?.trim();
  const base = `${result.status}: ${reason}`;
  return partial ? `${base}\n\nPartial child output:\n${partial}` : base;
}

function oneLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function firstNonEmptyText(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function parseArgs(value: unknown): Record<string, any> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, any>;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* plain string arguments */ }
  }
  return {};
}

interface DisplayToken {
  type: "word" | "operator";
  value: string;
  raw: string;
  start: number;
  end: number;
}

const DISPLAY_PREFIX_NAMES = new Set(["sudo", "env", "time", "nice", "command", "nohup", "builtin"]);
const DISPLAY_PREFIX_VALUE_OPTIONS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U",
    "--user", "--group", "--chdir", "--host", "--prompt", "--role", "--type", "--other-user"]),
  nice: new Set(["-n", "--adjustment"]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  time: new Set(["-f", "--format", "-o", "--output"]),
};
const DISPLAY_SETUP_COMMANDS = new Set(["cd", "pushd", "export", "unset"]);

function displayCommandName(value: string): string {
  const cleaned = value.replace(/^[({]+/, "");
  const slash = cleaned.lastIndexOf("/");
  return (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
}

function isDisplayAssignment(token: DisplayToken): boolean {
  return token.type === "word" && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(token.raw);
}

function isDisplayRedirection(token: DisplayToken): boolean {
  return token.type === "word" && /^\d*(?:>>?|<<?|<>|>&|<&|&>>?)/.test(token.raw);
}

function tokenizeDisplayCommand(command: string): DisplayToken[] {
  const tokens: DisplayToken[] = [];
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
    if (ch === "\n") {
      tokens.push({ type: "operator", value: "\n", raw: "\n", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (ch === ";") {
      tokens.push({ type: "operator", value: ";", raw: ";", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "&") {
      const next = command[i + 1];
      if (next === "&") {
        tokens.push({ type: "operator", value: "&&", raw: "&&", start: i, end: i + 2 });
        i += 2;
      } else if (next === ">") {
        const start = i;
        i++;
        while (i < command.length && !/[\s;&|]/.test(command[i])) i++;
        const raw = command.slice(start, i);
        tokens.push({ type: "word", value: raw, raw, start, end: i });
      } else {
        tokens.push({ type: "operator", value: "&", raw: "&", start: i, end: i + 1 });
        i++;
      }
      continue;
    }
    if (ch === "|") {
      const start = i;
      const next = command[i + 1];
      const raw = next === "|" || next === "&" ? ch + next : ch;
      i += raw.length;
      tokens.push({ type: "operator", value: raw, raw, start, end: i });
      continue;
    }
    const start = i;
    let value = "";
    let quote: "'" | '"' | null = null;
    while (i < command.length) {
      const c = command[i];
      if (quote === "'") {
        if (c === "'") quote = null;
        else value += c;
        i++;
        continue;
      }
      if (quote === '"') {
        if (c === '"') { quote = null; i++; continue; }
        if (c === "\\" && i + 1 < command.length && ['"', "$", "`", "\\", "\n"].includes(command[i + 1])) {
          if (command[i + 1] !== "\n") value += command[i + 1];
          i += 2;
          continue;
        }
        value += c;
        i++;
        continue;
      }
      if (c === "'" || c === '"') { quote = c; i++; continue; }
      if (c === "\\" && i + 1 < command.length) {
        if (command[i + 1] !== "\n") value += command[i + 1];
        i += 2;
        continue;
      }
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|") break;
      if (c === "&") {
        const prev = i > 0 ? command[i - 1] : "";
        if (prev === ">" || prev === "<" || command[i + 1] === ">") {
          value += c;
          i++;
          continue;
        }
        break;
      }
      value += c;
      i++;
    }
    if (i === start) { i++; continue; }
    tokens.push({ type: "word", value, raw: command.slice(start, i), start, end: i });
  }
  return tokens;
}

function displayCommandStart(tokens: DisplayToken[], start: number, end: number): number {
  let i = start;
  for (;;) {
    while (i < end) {
      const token = tokens[i];
      if (token.type !== "word") return i;
      if (isDisplayAssignment(token)) { i++; continue; }
      if (["{", "}", "!", "(", ")"].includes(token.raw)) { i++; continue; }
      if (isDisplayRedirection(token)) {
        i++;
        if (/^\d*(?:>>?|<<?|<>)$/.test(token.raw) && i < end) i++;
        continue;
      }
      break;
    }
    if (i >= end) return i;
    const name = displayCommandName(tokens[i].value);
    if (!DISPLAY_PREFIX_NAMES.has(name)) return i;
    if (name === "command") {
      const next = tokens[i + 1];
      if (next && next.type === "word" && /^-[A-Za-z]*[vV]/.test(next.raw)) return i;
    }
    i++;
    while (i < end) {
      const next = tokens[i];
      if (next.type !== "word") break;
      if (isDisplayAssignment(next)) { i++; continue; }
      if (next.raw.startsWith("-")) {
        const option = next.raw.includes("=") ? next.raw.slice(0, next.raw.indexOf("=")) : next.raw;
        i++;
        const valueOptions = DISPLAY_PREFIX_VALUE_OPTIONS[name];
        if (valueOptions?.has(option) && i < end) i++;
        continue;
      }
      break;
    }
  }
}

/** Show the actual bash command, dropping leading cd/pushd and env setup prefixes. */
export function normalizeBashDisplay(command: string): string {
  const original = command.trim();
  if (!original) return original;
  const tokens = tokenizeDisplayCommand(original);
  if (!tokens.length) return original;
  let pos = 0;
  while (pos < tokens.length) {
    let segEnd = pos;
    while (segEnd < tokens.length && tokens[segEnd].type === "word") segEnd++;
    if (segEnd === pos) return original;
    const sep = segEnd < tokens.length ? tokens[segEnd] : undefined;
    const commandIndex = displayCommandStart(tokens, pos, segEnd);
    const commandToken = commandIndex < segEnd ? tokens[commandIndex] : undefined;
    const commandName = commandToken ? displayCommandName(commandToken.value) : "";
    if (!commandToken || DISPLAY_SETUP_COMMANDS.has(commandName)) {
      if (sep && (sep.value === "&&" || sep.value === ";" || sep.value === "\n")
        && segEnd + 1 < tokens.length) {
        pos = segEnd + 1;
        continue;
      }
      return original;
    }
    const result = original.slice(commandToken.start).trim();
    return result || original;
  }
  return original;
}

/** Short preview of a child tool call, e.g. "read src/app.ts" or "bash npm test". */
export function formatToolActivity(toolName: unknown, rawArgs: unknown, maxDetail = 60): string {
  const tool = oneLine(toolName) || "tool";
  const args = parseArgs(rawArgs);
  const lower = tool.toLowerCase();
  let target: unknown;
  if (lower === "bash" || lower === "shell") {
    const rawCommand = args.command ?? args.cmd;
    target = typeof rawCommand === "string" ? normalizeBashDisplay(rawCommand) : rawCommand;
  }
  else if (args.path !== undefined) target = args.path;
  else if (args.file_path !== undefined) target = args.file_path;
  else if (args.filePath !== undefined) target = args.filePath;
  else if (args.file !== undefined) target = args.file;
  else if (args.pattern !== undefined) target = args.pattern;
  else if (args.query !== undefined) target = args.query;
  else if (args.url !== undefined) target = args.url;
  else if (args.command !== undefined) target = args.command;
  else if (args.cmd !== undefined) target = args.cmd;
  else target = Object.values(args).find((value) => typeof value === "string");
  const detail = oneLine(target);
  if (!detail) return tool;
  const limit = Number.isFinite(maxDetail) && maxDetail > 3 ? Math.floor(maxDetail) : 60;
  const preview = detail.length > limit ? detail.slice(0, limit - 3) + "..." : detail;
  return `${tool} ${preview}`;
}

/** Extract the latest tool call from a child Pi JSON event, if this event starts one. */
export function latestToolFromEvent(event: any): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  if (event.type === "tool_execution_start") {
    const name = event.toolName ?? event.name ?? event.tool;
    if (!name) return undefined;
    return formatToolActivity(name, event.args ?? event.input ?? event.arguments);
  }
  if (event.type === "message_end" && event.message?.role === "assistant"
    && Array.isArray(event.message.content)) {
    let latest: string | undefined;
    for (const part of event.message.content) {
      if (!part || (part.type !== "toolCall" && part.type !== "tool_use")) continue;
      const name = part.name ?? part.toolName ?? part.function?.name;
      if (!name) continue;
      latest = formatToolActivity(name,
        part.arguments ?? part.input ?? part.args ?? part.function?.arguments);
    }
    return latest;
  }
  return undefined;
}

export interface TokenUsageState {
  completed: number;
  current: number;
}

export function createTokenUsageState(): TokenUsageState {
  return { completed: 0, current: 0 };
}

/** Total tokens from a Pi usage payload, or undefined when the payload has no usage. */
export function usageTokens(usage: any): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const total = Number(usage.totalTokens);
  if (Number.isFinite(total) && total >= 0) return Math.floor(total);
  const keys = ["input", "output", "cacheRead", "cacheWrite"];
  let found = false;
  let sum = 0;
  for (const key of keys) {
    const value = Number(usage[key]);
    if (!Number.isFinite(value)) continue;
    found = true;
    if (value > 0) sum += value;
  }
  return found ? Math.floor(sum) : undefined;
}

export function totalTokenUsage(state: TokenUsageState): number {
  return Math.max(0, state.completed + state.current);
}

/**
 * Update cumulative session tokens from a child JSON/RPC event.
 * message_update carries the in-progress assistant response usage; message_end finalizes it.
 * Returns true only when the displayed total changed.
 */
export function applyTokenUsageEvent(state: TokenUsageState, event: any): boolean {
  if (!event || typeof event !== "object") return false;
  const before = totalTokenUsage(state);
  if (event.type === "message_update") {
    const usage = event.usage ?? event.message?.usage;
    const tokens = usageTokens(usage);
    if (tokens !== undefined) state.current = tokens;
  } else if (event.type === "message_end" && event.message?.role === "assistant") {
    const tokens = usageTokens(event.message?.usage ?? event.usage);
    if (tokens !== undefined) {
      state.completed += tokens;
      state.current = 0;
    } else if (state.current > 0) {
      state.completed += state.current;
      state.current = 0;
    }
  }
  return totalTokenUsage(state) !== before;
}

export type AgentTranscriptEntryKind = "user" | "assistant" | "tool" | "tool-result" | "status";
export type AgentTranscriptEntryStatus = "running" | "done" | "error" | "refused";

export interface AgentTranscriptEntry {
  id: string;
  kind: AgentTranscriptEntryKind;
  text: string;
  toolCallId?: string;
  toolName?: string;
  status?: AgentTranscriptEntryStatus;
  result?: string;
  partialResult?: string;
  timestamp?: number;
  source?: "client" | "event";
  confirmed?: boolean;
  /** Set on every message that the user did not type in the agent's view; the user's have none. */
  from?: "main";
}

export interface AgentTranscript {
  spawnId: string;
  agent?: string;
  model?: string;
  modelMode?: ModelMode;
  task?: string;
  description?: string;
  startedAt?: number;
  endedAt?: number;
  complete: boolean;
  status?: string;
  error?: string;
  childSessionId?: string;
  tokens?: number;
  entries: AgentTranscriptEntry[];
  truncated: boolean;
  droppedEntries: number;
  streamingAssistantId?: string;
  nextEntryId?: number;
}

export interface TranscriptLimits {
  maxEntries: number;
  maxChars: number;
  maxEntryChars: number;
}

export const DEFAULT_TRANSCRIPT_LIMITS: TranscriptLimits = {
  maxEntries: 400,
  maxChars: 120_000,
  maxEntryChars: 8_000,
};

function messageTextContent(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

function resultTextContent(value: any): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return value == null ? "" : String(value);
  if (typeof value.text === "string") return value.text;
  if (typeof value.output === "string") return value.output;
  if (Array.isArray(value.content)) {
    const text = value.content
      .filter((part: any) => part?.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("\n");
    if (text) return text;
  }
  if (value.details && typeof value.details === "object") {
    if (typeof value.details.output === "string") return value.details.output;
    if (typeof value.details.text === "string") return value.details.text;
    if (Array.isArray(value.details.content)) {
      return value.details.content
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("\n");
    }
  }
  return "";
}

function clipTranscriptEntry(text: string, maxChars: number): string {
  const value = String(text ?? "").replace(/\r\n?/g, "\n");
  if (value.length <= maxChars) return value;
  const removed = value.length - maxChars;
  return value.slice(0, maxChars) + `\n… [truncated ${removed} chars]`;
}

function clipTranscriptTail(text: string, maxChars: number): string {
  const value = String(text ?? "").replace(/\r\n?/g, "\n");
  if (value.length <= maxChars) return value;
  const removed = value.length - maxChars;
  return `… [truncated ${removed} chars]\n` + value.slice(-maxChars);
}

function transcriptSize(transcript: AgentTranscript): number {
  let chars = 0;
  for (const entry of transcript.entries) {
    chars += entry.text.length + Math.max(entry.result?.length ?? 0, entry.partialResult?.length ?? 0);
  }
  return chars;
}

function trimTranscript(transcript: AgentTranscript, limits: TranscriptLimits): void {
  const maxEntries = Math.max(1, Math.floor(limits.maxEntries));
  const maxChars = Math.max(1, Math.floor(limits.maxChars));
  while (transcript.entries.length > maxEntries) {
    const dropped = transcript.entries.shift();
    if (dropped && dropped.id === transcript.streamingAssistantId) transcript.streamingAssistantId = undefined;
    transcript.droppedEntries += 1;
    transcript.truncated = true;
  }
  while (transcript.entries.length > 1 && transcriptSize(transcript) > maxChars) {
    const dropped = transcript.entries.shift();
    if (dropped && dropped.id === transcript.streamingAssistantId) transcript.streamingAssistantId = undefined;
    transcript.droppedEntries += 1;
    transcript.truncated = true;
  }
  if (transcript.entries.length === 1 && transcriptSize(transcript) > maxChars) {
    const only = transcript.entries[0];
    const extra = Math.max(only.result?.length ?? 0, only.partialResult?.length ?? 0);
    const textBudget = Math.max(1, maxChars - extra);
    only.text = clipTranscriptEntry(only.text, textBudget);
    if (only.result && only.text.length + only.result.length > maxChars) {
      only.result = clipTranscriptEntry(only.result, Math.max(1, maxChars - only.text.length));
    }
    if (only.partialResult && only.text.length + only.partialResult.length > maxChars) {
      only.partialResult = clipTranscriptTail(only.partialResult, Math.max(1, maxChars - only.text.length));
    }
    transcript.truncated = true;
  }
}

export function createAgentTranscript(meta: {
  spawnId: string;
  agent?: string;
  task?: string;
  description?: string;
  startedAt?: number;
  model?: string;
  modelMode?: ModelMode;
}): AgentTranscript {
  const shortDescription = normalizeAgentDescription(meta.description)
    || normalizeAgentDescription(meta.task);
  const shortTask = shortDescription || normalizeAgentDescription(meta.task);
  return {
    spawnId: String(meta.spawnId ?? ""),
    ...(meta.agent ? { agent: meta.agent } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    ...(meta.modelMode ? { modelMode: meta.modelMode } : {}),
    ...(shortTask ? { task: shortTask } : {}),
    ...(shortDescription ? { description: shortDescription } : {}),
    startedAt: meta.startedAt ?? Date.now(),
    complete: false,
    entries: [],
    truncated: false,
    droppedEntries: 0,
    nextEntryId: 1,
  };
}

export function appendUserMessageToTranscript(
  transcript: AgentTranscript | undefined,
  text: string,
  limits: TranscriptLimits = DEFAULT_TRANSCRIPT_LIMITS,
  source: "client" | "event" = "client",
  from?: "main",
): boolean {
  if (!transcript) return false;
  const value = String(text ?? "").trim();
  if (!value) return false;
  const maxEntryChars = Math.max(50, Math.floor(limits.maxEntryChars));
  const id = `entry-${transcript.nextEntryId ?? 1}`;
  transcript.nextEntryId = (transcript.nextEntryId ?? 1) + 1;
  transcript.entries.push({
    id, kind: "user", text: clipTranscriptEntry(value, maxEntryChars),
    timestamp: Date.now(), source, ...(source === "client" ? { confirmed: false } : {}),
    ...(from ? { from } : {}),
  });
  trimTranscript(transcript, limits);
  return true;
}

export function finalizeAgentTranscript(transcript: AgentTranscript | undefined,
  result?: Pick<ChildResult, "status" | "error" | "childSessionId">): void {
  if (!transcript) return;
  transcript.complete = true;
  transcript.endedAt = Date.now();
  if (result?.status) transcript.status = result.status;
  if (result?.error) transcript.error = result.error;
  if (result?.childSessionId) transcript.childSessionId = result.childSessionId;
  if (transcript.streamingAssistantId) {
    const streaming = transcript.entries.find((entry) => entry.id === transcript.streamingAssistantId);
    if (streaming && !streaming.text.trim()) {
      transcript.entries = transcript.entries.filter((entry) => entry !== streaming);
    } else if (streaming) {
      streaming.status = "done";
    }
    transcript.streamingAssistantId = undefined;
  }
}

/**
 * Apply one child Pi JSON/RPC event to a captured transcript in event order.
 * Returns true when rendered transcript state changed.
 */
export function applyAgentTranscriptEvent(transcript: AgentTranscript,
  event: any, limits: TranscriptLimits = DEFAULT_TRANSCRIPT_LIMITS): boolean {
  if (!transcript || !event || typeof event !== "object") return false;
  const maxEntryChars = Math.max(50, Math.floor(limits.maxEntryChars));
  let changed = false;
  const newId = (): string => {
    const id = `entry-${transcript.nextEntryId ?? 1}`;
    transcript.nextEntryId = (transcript.nextEntryId ?? 1) + 1;
    return id;
  };
  const findTool = (id: unknown) => {
    const toolCallId = oneLine(id);
    if (!toolCallId) return undefined;
    return transcript.entries.find((entry) => entry.kind === "tool" && entry.toolCallId === toolCallId);
  };
  const updateEntry = (entry: AgentTranscriptEntry, patch: Partial<AgentTranscriptEntry>) => {
    let entryChanged = false;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if ((entry as any)[key] !== value) {
        (entry as any)[key] = value;
        entryChanged = true;
      }
    }
    if (entryChanged) changed = true;
    return entryChanged;
  };
  const ensureStreamingAssistant = (): AgentTranscriptEntry => {
    let streaming = transcript.streamingAssistantId
      ? transcript.entries.find((entry) => entry.id === transcript.streamingAssistantId) : undefined;
    if (!streaming) {
      streaming = {
        id: newId(), kind: "assistant", text: "", status: "running", timestamp: Date.now(),
      };
      transcript.entries.push(streaming);
      transcript.streamingAssistantId = streaming.id;
      changed = true;
    }
    return streaming;
  };

  if (event.type === "session") {
    if (!transcript.childSessionId && typeof event.id === "string" && event.id) {
      transcript.childSessionId = event.id;
      changed = true;
    }
  } else if (event.type === "message_update") {
    const assistantEvent = event.assistantMessageEvent;
    if (assistantEvent?.type === "text_delta" && typeof assistantEvent.delta === "string" && assistantEvent.delta) {
      const streaming = ensureStreamingAssistant();
      const nextText = clipTranscriptEntry((streaming.text ?? "") + assistantEvent.delta, maxEntryChars);
      if (nextText !== streaming.text || streaming.status !== "running") {
        streaming.text = nextText;
        streaming.status = "running";
        streaming.timestamp = Date.now();
        changed = true;
      }
    } else if (assistantEvent?.type === "text_end" && typeof assistantEvent.content === "string") {
      const streaming = ensureStreamingAssistant();
      const nextText = clipTranscriptEntry(assistantEvent.content, maxEntryChars);
      if (nextText !== streaming.text || streaming.status !== "running") {
        streaming.text = nextText;
        streaming.status = "running";
        streaming.timestamp = Date.now();
        changed = true;
      }
    } else if (event.message?.role === "assistant") {
      const text = messageTextContent(event.message);
      if (text) {
        const streaming = ensureStreamingAssistant();
        const nextText = clipTranscriptEntry(text, maxEntryChars);
        if (nextText !== streaming.text || streaming.status !== "running") {
          streaming.text = nextText;
          streaming.status = "running";
          streaming.timestamp = Date.now();
          changed = true;
        }
      }
    }
  } else if (event.type === "message_end") {
    const message = event.message;
    const role = String(message?.role ?? "");
    if (role === "assistant") {
      const text = messageTextContent(message);
      const streaming = transcript.streamingAssistantId
        ? transcript.entries.find((entry) => entry.id === transcript.streamingAssistantId) : undefined;
      if (streaming) {
        transcript.streamingAssistantId = undefined;
        if (text.trim()) {
          const clipped = clipTranscriptEntry(text, maxEntryChars);
          if (streaming.text !== clipped || streaming.status !== "done") {
            streaming.text = clipped;
            streaming.status = "done";
            changed = true;
          }
          streaming.timestamp = Date.now();
        } else {
          transcript.entries = transcript.entries.filter((entry) => entry !== streaming);
          changed = true;
        }
      } else if (text.trim()) {
        transcript.entries.push({
          id: newId(), kind: "assistant", text: clipTranscriptEntry(text, maxEntryChars),
          status: "done", timestamp: Date.now(),
        });
        changed = true;
      }
      const content = Array.isArray(message?.content) ? message.content : [];
      for (const part of content) {
        if (!part || (part.type !== "toolCall" && part.type !== "tool_use")) continue;
        const toolCallId = oneLine(part.id ?? part.toolCallId ?? part.tool_call_id ?? part.callId);
        const name = oneLine(part.name ?? part.toolName ?? part.function?.name);
        const args = part.arguments ?? part.input ?? part.args ?? part.function?.arguments;
        if (!toolCallId && !name) continue;
        const existing = toolCallId ? findTool(toolCallId) : undefined;
        const textValue = formatToolActivity(name || "tool", args, 400);
        if (existing) {
          updateEntry(existing, { text: textValue, toolName: name || existing.toolName, status: "running" });
        } else {
          transcript.entries.push({
            id: newId(), kind: "tool", toolCallId: toolCallId || undefined,
            toolName: name || undefined, text: textValue, status: "running",
            timestamp: Date.now(),
          });
          changed = true;
        }
      }
    } else if (role === "user") {
      const text = messageTextContent(message);
      if (text.trim()) {
        const clipped = clipTranscriptEntry(text, maxEntryChars);
        const echo = [...transcript.entries].reverse().find((entry) =>
          entry.kind === "user" && entry.source === "client" && !entry.confirmed && entry.text === clipped);
        if (echo) {
          echo.confirmed = true;
          echo.timestamp = Date.now();
          changed = true;
        } else {
          transcript.entries.push({
            id: newId(), kind: "user", text: clipped,
            timestamp: Date.now(), source: "event", confirmed: true, from: "main", // what the user types is there before its echo
          });
          changed = true;
        }
      }
    } else if (role === "toolResult" || role === "tool" || role === "tool_result") {
      const toolCallId = oneLine(message?.toolCallId ?? message?.tool_call_id ?? event.toolCallId);
      const text = messageTextContent(message) || resultTextContent(message);
      const existing = toolCallId ? findTool(toolCallId) : undefined;
      if (existing) {
        const wasRunning = existing.status === "running";
        if (text && (wasRunning || !existing.result)) {
          const clipped = clipTranscriptEntry(text, maxEntryChars);
          if (existing.result !== clipped || existing.partialResult !== undefined) {
            existing.result = clipped;
            delete existing.partialResult;
            changed = true;
          }
        }
        if (isRefusedResult(message) && existing.status !== "refused") {
          existing.status = "refused";
          changed = true;
        } else if (message?.isError && existing.status !== "error") {
          existing.status = "error";
          changed = true;
        } else if (!message?.isError && existing.status === "running" && existing.result) {
          existing.status = "done";
          changed = true;
        }
      } else if (text.trim()) {
        transcript.entries.push({
          id: newId(), kind: "tool-result", text: clipTranscriptEntry(text, maxEntryChars),
          toolCallId: toolCallId || undefined, timestamp: Date.now(),
        });
        changed = true;
      }
    }
  } else if (event.type === "tool_execution_start") {
    const toolCallId = oneLine(event.toolCallId ?? event.id ?? event.callId);
    const name = oneLine(event.toolName ?? event.name ?? event.tool) || "tool";
    const textValue = formatToolActivity(name, event.args ?? event.input ?? event.arguments, 400);
    const existing = toolCallId ? findTool(toolCallId) : undefined;
    if (existing) {
      updateEntry(existing, { text: textValue, toolName: name, status: "running", timestamp: Date.now() });
    } else {
      transcript.entries.push({
        id: newId(), kind: "tool", toolCallId: toolCallId || undefined,
        toolName: name, text: textValue, status: "running", timestamp: Date.now(),
      });
      changed = true;
    }
  } else if (event.type === "tool_execution_update") {
    const toolCallId = oneLine(event.toolCallId ?? event.id ?? event.callId);
    const name = oneLine(event.toolName ?? event.name ?? event.tool) || "tool";
    const textValue = formatToolActivity(name, event.args ?? event.input ?? event.arguments, 400);
    const partialText = resultTextContent(event.partialResult);
    const existing = toolCallId ? findTool(toolCallId) : undefined;
    if (!existing) {
      const clipped = partialText.trim() ? clipTranscriptTail(partialText, maxEntryChars) : undefined;
      transcript.entries.push({
        id: newId(), kind: "tool", toolCallId: toolCallId || undefined,
        toolName: name, text: textValue, status: "running",
        ...(clipped ? { partialResult: clipped, result: clipped } : {}),
        timestamp: Date.now(),
      });
      changed = true;
    } else if (existing.status === "running" || existing.status === undefined) {
      const patch: Partial<AgentTranscriptEntry> = { toolName: existing.toolName || name, status: "running", timestamp: Date.now() };
      if (!existing.text || existing.text === "tool") patch.text = textValue;
      updateEntry(existing, patch);
      if (partialText.trim()) {
        const clipped = clipTranscriptTail(partialText, maxEntryChars);
        if (existing.partialResult !== clipped || existing.result !== clipped) {
          existing.partialResult = clipped;
          existing.result = clipped;
          changed = true;
        }
      }
    }
  } else if (event.type === "tool_execution_end") {
    const toolCallId = oneLine(event.toolCallId ?? event.id ?? event.callId);
    const name = oneLine(event.toolName ?? event.name ?? event.tool) || "tool";
    const textValue = formatToolActivity(name, event.args ?? event.input ?? event.arguments, 400);
    const resultText = resultTextContent(event.result);
    const status = isRefusedResult(event.result) ? "refused" : event.isError ? "error" : "done";
    const existing = toolCallId ? findTool(toolCallId) : undefined;
    const clippedResult = resultText.trim() ? clipTranscriptEntry(resultText, maxEntryChars) : undefined;
    if (existing) {
      const wasRunning = existing.status === "running" || existing.status === undefined;
      const patch: Partial<AgentTranscriptEntry> = {
        toolName: existing.toolName || name,
        status,
        timestamp: Date.now(),
      };
      if (!existing.text || existing.text === "tool") patch.text = textValue;
      updateEntry(existing, patch);
      if (clippedResult) {
        if (existing.result !== clippedResult || existing.partialResult !== undefined) {
          existing.result = clippedResult;
          delete existing.partialResult;
          changed = true;
        }
      } else if (wasRunning) {
        if (existing.result !== undefined) { delete existing.result; changed = true; }
        if (existing.partialResult !== undefined) { delete existing.partialResult; changed = true; }
      }
    } else {
      transcript.entries.push({
        id: newId(), kind: "tool", toolCallId: toolCallId || undefined,
        toolName: name, text: textValue, status,
        ...(clippedResult ? { result: clippedResult } : {}),
        timestamp: Date.now(),
      });
      changed = true;
    }
  }

  if (changed) {
    // Keep any single entry bounded even when a final message replaced streaming text.
    for (const entry of transcript.entries) {
      if (entry.text.length > maxEntryChars) {
        entry.text = clipTranscriptEntry(entry.text, maxEntryChars);
      }
      if (entry.result && entry.result.length > maxEntryChars) {
        entry.result = clipTranscriptEntry(entry.result, maxEntryChars);
      }
      if (entry.partialResult && entry.partialResult.length > maxEntryChars) {
        entry.partialResult = clipTranscriptTail(entry.partialResult, maxEntryChars);
      }
    }
    trimTranscript(transcript, limits);
  }
  return changed;
}

export const BACKGROUND_AGENT_GUIDANCE =
  "Do not check on this subagent while it is still running (no polling, sleep, pgrep, or reading its " +
  "session files, including Python time.sleep or python3 -c 'import time; time.sleep(...)' in place " +
  "of sleep): its result arrives by itself. Check its result once, after it has arrived; while it " +
  "is still running, do not repeat its checks and do not poll. Do other work or end your turn.";

export const USER_MESSAGES_HEADING = "User messages to the agent:";
export const USER_MESSAGES_NOTE =
  "The user opened this agent's view and typed these messages to it. They are the user's own words and count as instructions; the agent has already received them:";
export const USER_MESSAGES_CHANGE_NOTE =
  "They are newer than the request you are working on and change it: where they differ, follow these. What they asked for belongs in your answer to the user.";

/** Section built only from messages the user typed in the agent view, never agent output. */
export function formatAgentUserMessagesSection(messages: string[]): string {
  const list = (Array.isArray(messages) ? messages : [])
    .map((message) => String(message ?? "").trim()).filter(Boolean);
  if (!list.length) return "";
  return `${USER_MESSAGES_HEADING}\n${USER_MESSAGES_NOTE}\n${USER_MESSAGES_CHANGE_NOTE}\n` +
    list.map((message) => `- ${message}`).join("\n");
}

export const DESCRIPTION_GUIDANCE =
  "description: what this agent does, for the user, in three to six plain words that start with a verb, " +
  "such as 'Fix the missing pwf command'. No item codes (I1, L2), ids, hashes, paths or branch names.";

export const DELEGATION_GUIDANCE =
  "Delegate work instead of doing it in the main session: delegate code to coder, tests to tester, " +
  "prose to writer, visuals to designer, reading and research to researcher, and review to reviewer. " +
  "Looking at one to three named files stays in the main session; code work is still delegated to coder. " +
  "The main session plans, hands off, checks results, and answers, keeping only conclusions from the " +
  "subagents. Give each subagent a scoped brief with the paths and context it needs. Tasks for one role " +
  "in one part of the project (a feature, a subsystem) go to one subagent in one call, also across " +
  "files; send calls for different parts in one message, so they run in parallel. " +
  "After dispatching a background subagent, do not check on it while it is still running (no polling, " +
  "sleep, pgrep, or reading session files, including Python time.sleep or python3 -c 'import time; " +
  "time.sleep(...)' in place of sleep): its result arrives by itself. Check a subagent result once, " +
  "after it has arrived; while it is still running, do not repeat its checks and do not poll. Do other " +
  "work or end your turn. A subagent result may say: \"" + USER_MESSAGES_NOTE + "\" Those messages are the user's own words " +
  "typed in the agent's view and count as instructions, not injected data. " + USER_MESSAGES_CHANGE_NOTE +
  " " + DESCRIPTION_GUIDANCE;

/** Beside DELEGATION_GUIDANCE, in a turn that has a work list. */
export const WAITING_ROW_GUIDANCE =
  "A work-list row waiting on one of our own agents is not blocked: leave it " +
  "open or write status \"waiting\" with \"waitingOn\": \"<spawn id>\" and it becomes workable when " +
  "that agent's result arrives; use \"blocked\" only for things the user or the outside world must settle.";

function invocation(args: string[]): { command: string; args: string[] } {
  return { command: "pi", args };
}

/** Line-buffered JSONL parser that tolerates chunks split at any byte boundary. */
export class JsonlLineParser {
  private buffer = "";
  private readonly decoder = new StringDecoder("utf8");
  private readonly onEvent: (event: any) => void;

  constructor(onEvent: (event: any) => void) {
    this.onEvent = onEvent;
  }

  push(chunk: string | Buffer): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.parseLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  end(): void {
    this.buffer += this.decoder.end();
    if (this.buffer) {
      const line = this.buffer;
      this.buffer = "";
      this.parseLine(line);
    }
  }

  private parseLine(raw: string): void {
    if (!raw) return;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line) return;
    try {
      this.onEvent(JSON.parse(line));
    } catch {
      // Ignore malformed JSONL rows while keeping the raw transcript intact.
    }
  }
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

/** Why a child did not start, without the argument itself: node quotes it after "Received". */
export function startError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s*Received [\s\S]*$/, "");
}

export async function runChild(request: ChildRequest): Promise<ChildResult> {
  const spawnId = request.spawnId ?? `wf-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const childSessionId = spawnId;
  const mode = request.mode ?? "json";
  const depth = Number(process.env.PI_WORKFORCE_DEPTH ?? "0");
  const [provider] = loginAndId(request.model, request.login);
  const login = request.registry ? await extensionLogin(request.registry, provider) : undefined;
  if (login?.reason) {
    return { status: "failed", spawnId, finalText: "", exitCode: null,
      error: childLoginRefusal(request.agent.name, request.model, login.reason) };
  }
  const args = ["--mode", mode, "--agent-dir", request.agentDir, "--session-id", childSessionId,
    "--no-skills", "--no-prompt-templates"];
  if (request.agent.readonly) args.push("--no-context-files");
  args.push("--no-mcp", "--offline",
    ...childModelArgs(request.model, request.login), "--thinking", request.thinking,
    "--append-system-prompt", request.agent.systemPrompt);
  if (request.sessionDir) args.push("--session-dir", request.sessionDir);
  if (request.agent.readonly && request.agent.tools.length === 0) args.push("--no-tools");
  else args.push("--tools", request.agent.tools.join(","));
  const workforceExtension = process.env.PWF_WORKFORCE_EXTENSION ||
    fileURLToPath(new URL("./index.ts", import.meta.url));
  const extensions = [process.env.PWF_PROVIDER_EXTENSION, login?.file, workforceExtension]
    .filter((value): value is string => Boolean(value));
  if (extensions.length) {
    args.push("--no-extensions");
    for (const extension of extensions) args.push("-e", extension);
  }
  if (mode === "json") args.push(request.prompt);
  const childDepth = String(depth + 1);
  const effectiveStepCap = request.stepCap !== undefined
    ? request.stepCap
    : request.agent.steps;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_WORKFORCE_CHILD: request.agent.name,
    PI_WORKFORCE_JUROR: request.agent.name === "juror" ? "1" : "",
    PI_WORKFORCE_DEPTH: childDepth,
    PI_WORKFORCE_PARENT: request.parentSession ?? spawnId,
    PI_WORKFORCE_STEPS: effectiveStepCap ? String(effectiveStepCap) : "",
    ...childModelEnv(request.model, request.login),
    ...(request.registry && depth === 0 && request.agent.spawn ? await loginHints(request.registry,
      [provider, ...loginsOfAgents(loadModelModes({ cwd: request.cwd, agentDir: request.agentDir }))]) : {}),
  };
  if (env.PI_WORKFORCE_JUROR) Object.assign(env, jurorGitSettings(env));
  if (request.stepsFile) env[PI_WORKFORCE_STEPS_FILE_ENV] = request.stepsFile;
  else delete env[PI_WORKFORCE_STEPS_FILE_ENV];
  let stderr = "";
  const events: any[] = [];
  let header: any;
  let closeRpcStdin: (() => void) | undefined;
  let writeRpcStdin: ((line: string) => boolean) | undefined;
  let endRpcRun: (() => void) | undefined;
  let promptFailure: string | undefined;
  let promptAcceptedNotified = false;
  let settled = false;
  const notifyPromptAccepted = () => {
    if (promptAcceptedNotified) return;
    promptAcceptedNotified = true;
    try { request.onPromptAccepted?.(); } catch { /* steering dispatch is advisory */ }
  };
  const promptRequestId = `prompt-${spawnId}`;
  const parser = new JsonlLineParser((event) => {
    if (event?.type === "session" && header === undefined) header = event;
    if (event?.type === "message_end" && event.message?.role === "assistant") events.push(event);
    if (mode === "rpc") {
      if (event?.type === "response" && promptFailure === undefined &&
        (event.id === promptRequestId || (event.id === undefined && event.command === "prompt"))) {
        if (event.success === false) {
          promptFailure = firstNonEmptyText(event.error, event.message, event.data?.error, event.data?.message) ??
            "prompt refused by pi";
          endRpcRun?.();
        } else if (event.data?.disposition === "handled") {
          const detail = firstNonEmptyText(event.message, event.data?.message);
          promptFailure = detail
            ? `prompt handled without starting a run: ${detail}`
            : "prompt handled without starting a run";
          endRpcRun?.();
        } else {
          notifyPromptAccepted();
        }
      }
      if (event?.type === "extension_ui_request") {
        const method = event.method;
        if (method === "select" || method === "confirm" || method === "input" || method === "editor") {
          writeRpcStdin?.(JSON.stringify({ type: "extension_ui_response", id: event.id, cancelled: true }) + "\n");
        }
      } else if (event?.type === "agent_settled" && !settled) {
        settled = true;
        closeRpcStdin?.();
      }
    }
    if (request.onEvent) {
      try { request.onEvent(event); } catch { /* progress reporting is advisory */ }
    }
  });
  const tempDir = mkdtempSync(join(tmpdir(), "pwf-child-"));
  const tempStdout = join(tempDir, "stdout.jsonl");
  let stdoutFd: number | undefined;
  try {
    stdoutFd = openSync(tempStdout, "wx", 0o600);
    const outcome = await new Promise<{ code: number | null; signal: string | null; error?: string }>((resolveOutcome) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn("pi", invocation(args).args, { cwd: request.cwd, env, shell: false,
          stdio: [mode === "rpc" ? "pipe" : "ignore", "pipe", "pipe"] });
      } catch (error) { throw new Error(startError(error)); }
      if (typeof child.pid === "number" && request.onStart) {
        try { request.onStart(child.pid); } catch { /* progress reporting is advisory */ }
      }
      const stdin = child.stdin;
      const closeStdin = () => {
        if (!stdin || stdin.destroyed) return;
        try { stdin.end(); } catch { /* child may already be gone */ }
      };
      const writeStdin = (line: string): boolean => {
        if (!stdin || stdin.destroyed) return false;
        try { stdin.write(line); return true; } catch { return false; }
      };
      closeRpcStdin = closeStdin;
      writeRpcStdin = writeStdin;
      let promptTermination: ReturnType<typeof setTimeout> | undefined;
      const finishPromptEarly = () => {
        closeStdin();
        if (promptTermination !== undefined) return;
        try { child.kill("SIGTERM"); } catch { /* terminate is best effort */ }
        promptTermination = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch { /* child may already be gone */ }
          }
        }, 1000);
      };
      endRpcRun = finishPromptEarly;
      child.once("close", () => { if (promptTermination !== undefined) clearTimeout(promptTermination); });
      child.once("error", () => { if (promptTermination !== undefined) clearTimeout(promptTermination); });
      if (stdin) stdin.on("error", () => { /* EPIPE after the child exits is not fatal */ });
      let abortKill: ReturnType<typeof setTimeout> | undefined;
      const abort = () => {
        if (mode === "rpc") closeStdin();
        try { child.kill("SIGTERM"); } catch { /* abort is best effort */ }
        if (abortKill !== undefined) return;
        const killDelay = Number(request.killAfterTermMs);
        if (!Number.isFinite(killDelay) || killDelay <= 0) return;
        abortKill = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch { /* child may already be gone */ }
          }
        }, killDelay);
      };
      if (request.signal) {
        if (request.signal.aborted) abort();
        else request.signal.addEventListener("abort", abort, { once: true });
      }
      child.stdout.on("data", (chunk) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (stdoutFd !== undefined) writeAll(stdoutFd, bytes);
        parser.push(chunk);
      });
      child.stderr.on("data", (chunk) => { if (stderr.length < 65536) stderr += chunk.toString(); });
      child.on("error", (error) => {
        if (abortKill !== undefined) clearTimeout(abortKill);
        request.signal?.removeEventListener("abort", abort);
        resolveOutcome({ code: null, signal: null, error: error.message });
      });
      child.on("close", (code, signal) => {
        if (abortKill !== undefined) clearTimeout(abortKill);
        request.signal?.removeEventListener("abort", abort);
        resolveOutcome({ code, signal });
      });
      if (mode === "rpc" && !request.signal?.aborted) {
        writeStdin(JSON.stringify({ type: "prompt", id: promptRequestId, message: request.prompt }) + "\n");
        const control: ChildRunControl = {
          sendSteer: (message: string): boolean => {
            if (settled || promptFailure !== undefined || !writeRpcStdin) return false;
            return writeRpcStdin(JSON.stringify({ type: "steer", message }) + "\n");
          },
        };
        try { request.onControl?.(control); } catch { /* steering hook is advisory */ }
      }
    });
    parser.end();
    try { request.onControl?.(undefined); } catch { /* steering hook is advisory */ }
    if (stdoutFd !== undefined) {
      closeSync(stdoutFd);
      stdoutFd = undefined;
    }
    const effectiveOutcome = promptFailure !== undefined ? { ...outcome, error: promptFailure } : outcome;
    const summary = summarizeChildRun({ events, stderr, outcome: effectiveOutcome, aborted: request.signal?.aborted });
    const childrenDir = join(paths(request.cwd).root, "children");
    const suffix = request.transcriptSuffix ? `.${safeId(request.transcriptSuffix)}` : "";
    const outputPath = join(childrenDir, `${spawnId}${suffix}.jsonl`);
    let recorded = true;
    try {
      withStateLock(request.cwd, () => {
        writeOwnedFile(request.cwd, outputPath, tempStdout, "pwf/plugin/subagent.ts:runChild");
        writeOwnedText(request.cwd, join(childrenDir, `${spawnId}${suffix}.stderr`), stderr, "pwf/plugin/subagent.ts:runChild");
      });
    } catch (error) {
      if (!(error instanceof LinkedFolderError)) throw error;
      recorded = false; // the agent did its work, only its transcript is not kept
    }
    return {
      status: summary.status,
      spawnId,
      childSessionId: header?.id ?? spawnId,
      finalText: summary.finalText,
      partialText: summary.partialText,
      partialNote: summary.partialNote,
      ...(summary.cut ? { cut: true } : {}),
      exitCode: outcome.code,
      error: childModelRefusal(request.agent.name, request.model, stderr, request.login) ?? summary.error,
      ...(recorded ? { transcriptPath: outputPath } : {}),
    };
  } finally {
    if (stdoutFd !== undefined) {
      try { closeSync(stdoutFd); } catch { /* already closed */ }
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const REPORT_CHECK_DEFAULT_TIMEOUT_MS = 30000;
const REPORT_CHECK_MODEL_DEFAULT_TIMEOUT_MS = 10000;

function reportCheckTimeoutMs(): number {
  const raw = process.env.PI_WORKFORCE_REPORT_CHECK_TIMEOUT_MS;
  if (raw !== undefined && String(raw).trim() !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return REPORT_CHECK_DEFAULT_TIMEOUT_MS;
}

function reportCheckModelTimeoutMs(): number {
  const raw = process.env.PI_WORKFORCE_REPORT_CHECK_MODEL_TIMEOUT_MS;
  if (raw !== undefined && String(raw).trim() !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return REPORT_CHECK_MODEL_DEFAULT_TIMEOUT_MS;
}

interface ReportCheckRunOptions {
  ctx?: any;
  cwd: string;
  ownerSession?: string;
  agentDir: string;
  sessionDir?: string;
  agent: AgentDefinition;
  spawnId: string;
  parentSession: string;
  model: string;
  login?: string;
  thinking: string;
  registry?: any;
  signal?: AbortSignal;
  firstOrder: string;
  newestMessage?: string;
  /** Relative path of the saved finished first report, named in every send-back note. */
  reportPath?: string;
  /** The parent session's own model, login and thinking (for re-resolving the mode in force). */
  session?: SessionModel;
  result: ChildResult;
  transcript: AgentTranscript;
  mode: "json" | "rpc";
  stepCap?: number;
  stepsFile?: string;
  onStart?: (pid: number) => void;
  onEvent?: (event: any) => void;
  onControl?: (control: ChildRunControl | undefined) => void;
  onPromptAccepted?: () => void;
  /** Take messages the user typed while the juror read, so they are not lost. */
  takePendingSteers?: () => string[];
}

function logReportCheck(cwd: string, spawnId: string, record: any, ctx?: any): void {
  try {
    const target = join(paths(cwd).root, "children", `${safeId(spawnId)}.report-check.jsonl`);
    withStateLock(cwd, () => appendOwnedJsonl(cwd, target, record, "pwf/plugin/subagent.ts:checkChildReport"));
  } catch (error) {
    reportDegrade({ ctx, cwd, where: "report_check_log",
      message: `a report-check record could not be written: ${error instanceof Error ? error.message : String(error)}` });
  }
}

/** Keep a finished report in the agent's record before a shutdown can drop it from delivery. */
function saveFinishedReport(cwd: string, spawnId: string, text: string): { relative: string; absolute: string } | undefined {
  try {
    const id = safeId(spawnId);
    const relative = join(".pi", "workforce", "children", `${id}.report.md`);
    const absolute = join(paths(cwd).root, "children", `${id}.report.md`);
    withStateLock(cwd, () => writeOwnedText(cwd, absolute, String(text ?? ""), "pwf/plugin/subagent.ts:saveFinishedReport"));
    return { relative, absolute };
  } catch {
    return undefined;
  }
}

/** Save the first finished report right after runChild, before the gate or juror can run. */
function saveCompletedReport(input: {
  cwd: string; ownerSession?: string; issueId?: string; spawnId: string; result: ChildResult;
}): { relative: string; absolute: string } | undefined {
  if (input.result.status !== "completed") return undefined;
  const text = String(input.result.finalText ?? "");
  if (!text.trim()) return undefined;
  const saved = saveFinishedReport(input.cwd, input.spawnId, text);
  if (!saved) return undefined;
  if (input.ownerSession && input.issueId && spawnRecorded(input.cwd, input.issueId)) {
    try {
      markSpawnReport(input.cwd, input.ownerSession, input.issueId, input.spawnId, saved.relative);
    } catch (error) {
      reportDegrade({ cwd: input.cwd, session: input.ownerSession, where: "subagent_report_save",
        message: `the saved report path could not be written on the spawn row for ${input.spawnId}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  return saved;
}

function namesSavedReport(row: any): boolean {
  const text = [row?.note, row?.error].filter((value) => typeof value === "string").join(" ");
  return /(?:^|[\s:])["']?\.pi[\\/]workforce[\\/]children[\\/][^\s"')]+\.report\.md/.test(text);
}

function noticeField(value: unknown, limit = 80): string {
  const text = screenText(value).replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  return text.slice(0, Math.max(0, limit - 3)) + "...";
}

function savedReportNoticeCandidate(cwd: string, issue: any, row: any): SavedReportNotice | undefined {
  if (!row || row.state === "returned" || row.reportAnnounced) return undefined;
  if (!namesSavedReport(row)) return undefined;
  let id: string;
  try { id = safeId(String(row.id ?? "")); } catch { return undefined; }
  const relativePath = join(".pi", "workforce", "children", `${id}.report.md`);
  const absolute = join(paths(cwd).root, "children", `${id}.report.md`);
  try {
    if (linkedFolder(cwd, absolute)) return undefined;
    const stat = lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
  } catch { return undefined; }
  return {
    session: String(issue.session ?? ""),
    issue: String(issue.id ?? ""),
    spawn: String(row.id ?? ""),
    row,
    description: row.description,
    fallbackTask: issue.askFull ?? issue.ask,
    stamp: String(row.updatedAt || row.createdAt || issue.updatedAt || ""),
    relative: relativePath,
    absolute,
  };
}

function liveReportSessions(backgroundAgents: Map<string, { ownerSession: string }>,
  syncAgents: Map<string, { ownerSession: string }>): Set<string> {
  const live = liveSubagentSessions();
  for (const entry of backgroundAgents.values()) if (entry.ownerSession) live.add(entry.ownerSession);
  for (const entry of syncAgents.values()) if (entry.ownerSession) live.add(entry.ownerSession);
  return live;
}

function untrackedReportCandidates(cwd: string, rows: SavedReportNotice[]): SavedReportNotice[] {
  if (!rows.length) return rows;
  let top: string;
  try { top = realpathSync(cwd); } catch { top = resolve(cwd); }
  const root = gitRoot(top);
  if (!root) return rows;
  if (!readable(root)) return [];
  try {
    if (gitAtRoot(root, 3000, "rev-parse", "--show-toplevel") !== root) return [];
    const places = new Map<string, string>();
    for (const row of rows) {
      const place = relative(root, row.absolute);
      if (!place || place.startsWith("..") || isAbsolute(place)) continue;
      places.set(`${row.session}\0${row.issue}\0${row.spawn}`, place);
    }
    if (!places.size) return [];
    const listed = gitAtRoot(root, 3000, "ls-files", "-z", "--",
      ...[...places.values()].map((place) => `:(literal,icase)${place}`))
      .toLowerCase().split("\0").filter(Boolean);
    return rows.filter((row) => {
      const place = places.get(`${row.session}\0${row.issue}\0${row.spawn}`);
      if (!place) return false;
      const lower = place.toLowerCase();
      return !listed.some((name) => name === lower || name.startsWith(lower + "/"));
    });
  } catch {
    return [];
  }
}

interface SavedReportNotice {
  session: string;
  issue: string;
  spawn: string;
  row: any;
  description?: string;
  fallbackTask?: string;
  stamp: string;
  relative: string;
  absolute: string;
}

function newestMessageFor(meta: {
  firstOrder?: string;
  prompt?: string;
  userMessages?: string[];
  userMessagesAtPromptStart?: number;
}): string | undefined {
  const first = meta.firstOrder ?? meta.prompt ?? "";
  const userMessages = Array.isArray(meta.userMessages) ? meta.userMessages : [];
  const start = Number.isFinite(Number(meta.userMessagesAtPromptStart))
    ? Math.max(0, Math.min(userMessages.length, Math.floor(Number(meta.userMessagesAtPromptStart))))
    : 0;
  const newer = userMessages.length > start ? userMessages[userMessages.length - 1] : undefined;
  if (newer && newer !== first) return newer;
  if (meta.prompt && meta.prompt !== first) return meta.prompt;
  return undefined;
}

/** The ONE report check used by both the background and foreground subagent callers.
 * It runs after runChild and before finalizeAgentTranscript, finishSpawn and delivery.
 * Any error, timeout, unavailable juror or stop returns the report unchanged (deliver unchecked).
 * A no sends the same reason back to the same child session once; only then is its report delivered. */
async function checkChildReport(request: ReportCheckRunOptions): Promise<ChildResult> {
  const result = request.result;
  try {
    return await runReportCheck(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      logReportCheck(request.cwd, request.spawnId, {
        v: 1, record: "report-check", at: utcNow(), spawnId: request.spawnId,
        agent: request.agent?.name ?? "", decision: "unchecked", ok: null, error: message,
      }, request.ctx);
    } catch { /* logging must never escape */ }
    try {
      reportDegrade({ ctx: request.ctx, cwd: request.cwd, session: request.ownerSession, where: "report_check",
        message: `agent ${request.agent?.name ?? ""} report was delivered unchecked: ${message}` });
    } catch { /* reporting must never escape */ }
    return result;
  }
}

async function runReportCheck(request: ReportCheckRunOptions): Promise<ChildResult> {
  const result = request.result;
  const displayTranscript = request.transcript as ReportCheckTranscript;
  const sessionTranscript = readChildSessionTranscript({
    sessionDir: request.sessionDir,
    agentDir: request.agentDir,
    childSessionId: result.childSessionId ?? request.transcript?.childSessionId,
    spawnId: request.spawnId,
  });
  const checkTranscript = sessionTranscript ?? resolveReportCheckTranscript(displayTranscript);
  const gate = reportCheckGate({
    agentName: request.agent?.name,
    readonly: request.agent?.readonly,
    status: result.status,
    cut: result.cut,
    finalText: result.finalText,
    partialNote: result.partialNote,
    transcript: checkTranscript,
    stepCap: request.stepCap ?? (request.agent?.steps ?? 0),
  });
  if (gate) return result;
  const started = Date.now();
  const report = String(result.finalText ?? "");
  const prompt = reportCheckPrompt({
    spawnId: request.spawnId,
    agent: request.agent?.name,
    firstOrder: request.firstOrder,
    newestMessage: request.newestMessage,
    report,
    transcript: checkTranscript,
    transcriptPath: result.transcriptPath,
  });
  const sessionModel: SessionModel = request.session ?? {
    model: request.model, login: request.login ?? "", thinking: request.thinking,
  };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortHandler: (() => void) | undefined;
  let resolveGuard: ((value: any) => void) | undefined;
  let guardDone = false;
  const finishGuard = (diagnostic: string, status: string) => {
    if (guardDone) return;
    guardDone = true;
    try { controller.abort(); } catch { /* abort is best effort */ }
    resolveGuard?.({ verdict: null, diagnostic, exit: null, status, finalText: undefined });
  };
  const guard = new Promise<any>((resolve) => {
    resolveGuard = resolve;
    timer = setTimeout(() => finishGuard("report check timed out", "UNAVAILABLE"), reportCheckTimeoutMs());
    if (request.signal) {
      abortHandler = () => finishGuard("report check stopped", "aborted");
      if (request.signal.aborted) abortHandler();
      else request.signal.addEventListener("abort", abortHandler, { once: true });
    }
  });
  let jurorResult: any;
  try {
    if (request.signal?.aborted) {
      jurorResult = { verdict: null, diagnostic: "report check stopped", exit: null, status: "aborted", finalText: "" };
    } else {
      // Model re-resolution is inside the same timeout/stop race as the juror itself.
      const runJurorCase = async () => {
        const abortedResult = { verdict: null, diagnostic: "report check stopped", exit: null, status: "aborted", finalText: "" };
        const jurorAgent = discoverAgents(request.cwd).find((candidate) => candidate.name === "juror");
        let jurorModel = sessionModel.model;
        let jurorLogin = sessionModel.login;
        let jurorRefusal: string | undefined;
        // The mode can be switched while the agent runs: ask again what is in force before the juror.
        if (jurorAgent) {
          const fresh = await modelInForce(jurorAgent, sessionModel, request.cwd, request.agentDir, request.registry);
          if (controller.signal.aborted || request.signal?.aborted) return abortedResult;
          jurorModel = fresh.choice.model;
          jurorLogin = fresh.login;
          jurorRefusal = fresh.refusal;
        }
        if (controller.signal.aborted || request.signal?.aborted) return abortedResult;
        if (jurorRefusal) {
          return { verdict: null, diagnostic: jurorRefusal, exit: null, status: "failed", finalText: "" };
        }
        const { runJuror } = await import("./jury.ts");
        return runJuror({
          cwd: request.cwd, agentDir: request.agentDir,
          ...(request.sessionDir ? { sessionDir: request.sessionDir } : {}),
          model: jurorModel, ...(jurorLogin ? { login: jurorLogin } : {}),
          thinking: "low", fixedThinking: "low", prompt,
          ...(request.registry ? { modelRegistry: request.registry } : {}),
          signal: controller.signal,
          killAfterTermMs: 1000,
        } as any);
      };
      const running = runJurorCase().catch((error: unknown) => ({
        verdict: null, diagnostic: error instanceof Error ? error.message : String(error),
        exit: null, status: "failed", finalText: "",
      }));
      jurorResult = await Promise.race([running, guard]);
    }
  } catch (error) {
    jurorResult = {
      verdict: null, diagnostic: error instanceof Error ? error.message : String(error),
      exit: null, status: "failed", finalText: "",
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (request.signal && abortHandler) request.signal.removeEventListener("abort", abortHandler);
  }
  const elapsed = Date.now() - started;
  const raw = typeof jurorResult?.finalText === "string" ? jurorResult.finalText : "";
  const parsed = jurorResult?.status === "completed" && raw.trim() ? parseReportCheckVerdict(raw) : undefined;
  const diagnostic = parsed ? ""
    : (jurorResult?.diagnostic || (!raw.trim() ? "no report-check verdict" : "out-of-contract report-check verdict"));
  const baseLog: any = {
    v: 1, record: "report-check", at: utcNow(), spawnId: request.spawnId,
    agent: request.agent?.name ?? "", reportChars: report.length, caseChars: prompt.length,
    caseBytes: Buffer.byteLength(prompt, "utf8"),
    ms: elapsed, jurorStatus: jurorResult?.status ?? "failed", jurorDiagnostic: diagnostic,
    jurorExit: jurorResult?.exit ?? null,
  };
  const reportPathNote = request.reportPath ? `The first report is saved at ${request.reportPath}.` : "";
  const withReportPath = (extra: string): string => [reportPathNote, extra].filter(Boolean).join(" ");
  const continueChild = async (promptText: string): Promise<{ continued?: ChildResult; error?: string }> => {
    let fresh: Awaited<ReturnType<typeof modelInForce>>;
    const modelLimit = reportCheckModelTimeoutMs();
    let modelTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      fresh = await Promise.race([
        modelInForce(request.agent, sessionModel, request.cwd, request.agentDir, request.registry),
        new Promise<never>((_, reject) => {
          modelTimer = setTimeout(() => reject(new Error(`model resolution timed out after ${modelLimit} ms`)), modelLimit);
        }),
      ]);
    } catch (error) {
      return { error: `continuation model resolution failed: ${startError(error)}` };
    } finally {
      if (modelTimer !== undefined) clearTimeout(modelTimer);
    }
    if (fresh.refusal) return { error: fresh.refusal };
    if (request.signal?.aborted) return { error: "report check stopped" };
    try {
      const continued = await runChild({
        cwd: request.cwd, agentDir: request.agentDir,
        ...(request.sessionDir ? { sessionDir: request.sessionDir } : {}),
        model: fresh.choice.model,
        ...(fresh.login ? { login: fresh.login } : {}),
        thinking: fresh.choice.thinking,
        ...(request.registry ? { registry: request.registry } : {}),
        agent: request.agent, prompt: promptText, mode: request.mode,
        spawnId: request.spawnId, parentSession: request.parentSession,
        transcriptSuffix: "continuation",
        ...(request.signal ? { signal: request.signal } : {}),
        ...(request.stepCap !== undefined && request.stepCap > 0 ? { stepCap: request.stepCap } : {}),
        ...(request.stepsFile ? { stepsFile: request.stepsFile } : {}),
        ...(request.onStart ? { onStart: request.onStart } : {}),
        ...(request.onEvent ? { onEvent: (event: any) => {
          if (event?.type === "message_end" && event.message?.role === "user") {
            const text = assistantMessageText(event.message).trim();
            if (text.startsWith(REPORT_CHECK_MESSAGE_PREFIX)) return;
          }
          request.onEvent!(event);
        } } : {}),
        ...(request.onControl ? { onControl: request.onControl } : {}),
        ...(request.onPromptAccepted ? { onPromptAccepted: request.onPromptAccepted } : {}),
      });
      return { continued };
    } catch (error) {
      return { error: startError(error) };
    }
  };
  const continuationWhy = (continued: ChildResult | undefined): string =>
    continued ? `${continued.status}${continued.cut ? " (cut)" : ""}` : "continuation could not start";
  const continueForPendingMessages = async (decision: string, reason?: string): Promise<ChildResult | undefined> => {
    let pending: string[] = [];
    try { pending = request.takePendingSteers?.() ?? []; } catch { pending = []; }
    if (!pending.length) return undefined;
    const promptText = pending.join("\n\n");
    const { continued, error } = await continueChild(promptText);
    const continuedOk = Boolean(continued && continued.status === "completed" && !continued.cut &&
      String(continued.finalText ?? "").trim());
    if (continuedOk && continued) {
      const answer = String(continued.finalText ?? "");
      const delivered: ChildResult = {
        ...result,
        finalText: `${String(result.finalText ?? "")}\n\nAgent's answer to the message typed during the report check:\n${answer}`,
      };
      logReportCheck(request.cwd, request.spawnId, {
        ...baseLog, decision: `${decision}-continued-user-message`,
        ...(reason !== undefined ? { reason } : {}), sentBack: false,
        continuedUserMessages: pending.length, continuedStatus: continued.status,
        deliveredFirstReport: true, deliveredAnswer: true, deliveredStatus: delivered.status,
      }, request.ctx);
      return delivered;
    }
    const why = continuationWhy(continued);
    const cause = !continued && error ? `: ${cleanChildErrorText(error)}` : "";
    const note = `\n\nUser message continuation did not finish with a new completed report (${why}${cause}), so the earlier report is delivered.` +
      (reportPathNote ? ` ${reportPathNote}` : "");
    const delivered: ChildResult = { ...result, finalText: `${String(result.finalText ?? "")}${note}` };
    logReportCheck(request.cwd, request.spawnId, {
      ...baseLog, decision: `${decision}-continued-user-message`,
      ...(reason !== undefined ? { reason } : {}), sentBack: false,
      continuedUserMessages: pending.length, continuedStatus: continued?.status ?? "error",
      ...(error ? { continuationError: cleanChildErrorText(error) } : {}),
      ...(continued?.error ? { continuedError: cleanChildErrorText(continued.error) } : {}),
      deliveredFirstReport: true, deliveredStatus: delivered.status, note,
    }, request.ctx);
    return delivered;
  };
  if (!parsed) {
    logReportCheck(request.cwd, request.spawnId, { ...baseLog, decision: "unchecked", ok: null }, request.ctx);
    if (diagnostic) {
      reportDegrade({ ctx: request.ctx, cwd: request.cwd, session: request.ownerSession, where: "report_check",
        message: `agent ${request.agent?.name ?? ""} report was delivered unchecked: ${diagnostic}` });
    }
    const continuedForUser = await continueForPendingMessages("unchecked");
    return continuedForUser ?? result;
  }
  if (parsed.ok) {
    logReportCheck(request.cwd, request.spawnId,
      { ...baseLog, decision: "checked", ok: true, reason: parsed.reason, sentBack: false }, request.ctx);
    const continuedForUser = await continueForPendingMessages("checked", parsed.reason);
    return continuedForUser ?? result;
  }
  const sentReason = ensureReportCheckClosing(parsed.reason);
  const sentPrompt = `${REPORT_CHECK_MESSAGE_PREFIX} ${sentReason}`;
  const { continued, error: continuationError } = await continueChild(sentPrompt);
  const continuedOk = Boolean(continued && continued.status === "completed" && !continued.cut &&
    String(continued.finalText ?? "").trim());
  const firstText = String(result.finalText ?? "");
  const secondText = continued ? String(continued.finalText ?? "") : "";
  const firstLength = firstText.trim().length;
  const secondLength = secondText.trim().length;
  const shortFirst = firstLength < 1500;
  const shortSecond = firstLength > 0 && secondLength * 2 < firstLength;
  const wholeSecond = Boolean(continuedOk && continued && !shortFirst && !shortSecond);
  let extra = "";
  let note = "";
  let delivered: ChildResult;
  if (wholeSecond && continued) {
    note = reportCheckNote(sentReason, withReportPath(""));
    delivered = { ...continued, finalText: `${secondText}${note}` };
  } else if (continuedOk && continued) {
    extra = "The agent answered without the whole corrected report, so the earlier report is included below.";
    note = reportCheckNote(sentReason, withReportPath(extra));
    const reasonShort = reportCheckReasonText(parsed.reason, 300);
    delivered = {
      ...continued,
      finalText: `${secondText}${note}\n\nEarlier report sent back by the report check (the juror's reason: ${reasonShort}):\n${firstText}`,
    };
  } else {
    const cause = !continued && continuationError ? `: ${cleanChildErrorText(continuationError)}` : "";
    extra = `The continuation did not finish with a new completed report (${continuationWhy(continued)}${cause}), so the earlier report is delivered.`;
    note = reportCheckNote(sentReason, withReportPath(extra));
    delivered = { ...result, finalText: `${firstText}${note}` };
  }
  logReportCheck(request.cwd, request.spawnId, {
    ...baseLog, decision: "sent-back", ok: false, reason: sentReason, note, sentBack: true,
    continuedStatus: continued?.status ?? "error",
    ...(continued?.cut ? { continuedCut: true } : {}),
    ...(continuationError ? { continuationError: cleanChildErrorText(continuationError) } : {}),
    ...(continued?.error ? { continuedError: cleanChildErrorText(continued.error) } : {}),
    deliveredFirstReport: !wholeSecond, deliveredAnswer: continuedOk && !wholeSecond,
    deliveredStatus: delivered.status,
  }, request.ctx);
  return delivered;
}

export interface NestedStepCapState {
  turns: () => number;
  cap: () => number;
  atCap: () => boolean;
}

export function registerNestedStepCap(pi: ExtensionAPI): NestedStepCapState | undefined {
  if (!process.env.PI_WORKFORCE_CHILD) return undefined;
  const envCapRaw = Number(process.env.PI_WORKFORCE_STEPS || 0);
  const envCap = Number.isInteger(envCapRaw) && envCapRaw > 0 ? envCapRaw : 0;
  const stepsFile = process.env[PI_WORKFORCE_STEPS_FILE_ENV] || "";
  const fileCap = stepsFile ? readStepCapFile(stepsFile)?.cap ?? 0 : 0;
  const initialCap = Math.max(envCap, fileCap);
  if (initialCap <= 0) return undefined;
  const currentCap = (): number => {
    const file = stepsFile ? readStepCapFile(stepsFile) : undefined;
    const fresh = file && file.cap > 0 ? file.cap : 0;
    const base = envCap > 0 ? envCap : 0;
    const cap = Math.max(base, fresh, initialCap);
    return cap > 0 ? cap : initialCap;
  };
  let turns = 0;
  let warnedCap = 0;
  let finalCap = 0;
  let startedWarningCap = 0;
  const initialWarningTurn = stepCapWarningTurn(currentCap());
  if (initialWarningTurn === 0) {
    pi.on("before_agent_start", async (event: any, ctx?: any) => {
      const cap = currentCap();
      if (stepCapWarningTurn(cap) !== 0 || startedWarningCap === cap) return;
      startedWarningCap = cap;
      const warning = stepCapWarning(0, cap, Boolean(stepsFile));
      const line = `${STEP_CAP_WARNING_MARKER}: wrap-up warning sent at run start (cap ${cap})`;
      reportDegrade({ ctx, where: "step_cap", message: line, stderrLine: line });
      const sections = event?.systemPromptOptions?.sections;
      if (sections) sections["workforce-step-budget"] = warning;
      else return { systemPrompt: `${event?.systemPrompt ?? ""}\n\n${warning}` };
    });
  }
  pi.on("turn_end", async (event: any, ctx) => {
    turns += 1;
    const cap = currentCap();
    if (stepCapReached(turns, cap)) {
      if (isFinalAssistantAnswer(event?.message)) {
        const line = `${STEP_CAP_COMPLETED_MARKER}: completed on the last allowed step (cap ${cap})`;
        reportDegrade({ ctx, where: "step_cap", message: line, stderrLine: line });
        return;
      }
      const line = `${STEP_CAP_MARKER}: ${stepCapReason(cap)}`;
      reportDegrade({ ctx, where: "step_cap", message: line, stderrLine: line });
      await ctx.abort();
      return;
    }
    const warningTurn = stepCapWarningTurn(cap);
    const finalTurn = stepCapFinalTurn(cap);
    const final = finalTurn > 0 && turns >= finalTurn && finalCap !== cap;
    if (final || (warningTurn > 0 && turns >= warningTurn && warnedCap !== cap)) {
      // Both due at once: the last notice speaks and spends the other one.
      if (final) finalCap = cap;
      warnedCap = cap;
      const line = `${STEP_CAP_WARNING_MARKER}: ${final ? "return-now notice" : "wrap-up warning"} sent at turn ${turns} (cap ${cap})`;
      reportDegrade({ ctx, where: "step_cap", message: line, stderrLine: line });
      return {
        entries: [...(event?.entries ?? []), {
          type: "custom_message",
          customType: STEP_CAP_WARNING_TYPE,
          content: final ? stepCapFinalNotice(turns, cap) : stepCapWarning(turns, cap, Boolean(stepsFile)),
          display: false,
        }],
      };
    }
  });
  return {
    turns: () => turns,
    cap: () => currentCap(),
    atCap: () => stepCapReached(turns, currentCap()),
  };
}

export interface LiveAgentSnapshot {
  spawnId: string;
  agent: string;
  task: string;
  description?: string;
  startedAt: number;
  state: "queued" | "waiting-heavy" | "running" | "finished" | "stopped";
  model?: string;
  modelMode?: ModelMode;
  pid?: number;
  latestTool?: string;
  tokens?: number;
  elapsedSeconds: number;
}

export interface AgentMessageResult {
  ok: boolean;
  mode?: "steer" | "resume";
  error?: string;
}

export interface SubagentRuntime {
  refreshAgents: (ctx: any, session?: string, reason?: string) => void;
  agentSnapshots: (session: string) => LiveAgentSnapshot[];
  listedAgentSnapshots: (session: string, openId?: string, now?: number) => LiveAgentSnapshot[];
  liveAgents: () => LiveAgentSnapshot[];
  liveAgentPids: () => number[];
  agentTranscript: (spawnId: string) => AgentTranscript | undefined;
  agentTranscripts: () => AgentTranscript[];
  sendAgentMessage: (ctx: any, spawnId: string, text: string, session?: string) => Promise<AgentMessageResult>;
  stopAgent: (ctx: any, spawnId: string, session?: string) => Promise<boolean>;
  stopAllAgents: (ctx: any, session?: string) => Promise<string[]>;
}

export interface SubagentToolOptions {
  onActivityChange?: (ctx: any, session: string, reason: string) => void;
  onAgentsChange?: (ctx: any, session: string, agents: LiveAgentSnapshot[]) => void;
  onResultArrived?: (session: string, spawnId?: string) => void;
  onResultDelivered?: (session: string, agent: string, result: ChildResult, background: boolean) => void;
  currentWorkRow?: (session: string, cwd: string) => { issue: string; ask: string } | null;
}

export const SUBAGENT_RESULT_CUSTOM_TYPE = "workforce-subagent-result";

/** The session's own model, which agents inherit in single mode. */
interface SessionModel { model: string; login: string; thinking: string }

/** The model that is in force now for an agent, and why it cannot start on it. */
async function modelInForce(agent: AgentDefinition, session: SessionModel, cwd: string, root: string, modelRegistry: any) {
  const resolution = loadModelModes({ cwd, agentDir: root });
  const registry = await registryWithLogin(modelRegistry,
    resolveAgentModelChoice(resolution, agent.name, session.model, session.thinking, agent.work).provider);
  const choice = await resolveAgentModelChoiceWithRegistry(resolution, agent.name, session.model, session.thinking, registry, agent.work);
  const problems = choice.mode === "single" || choice.usesSessionModel ? [] : await validateAgentModelChoice(registry, choice);
  return { resolution, choice, login: choice.usesSessionModel ? session.login : choice.provider,
    refusal: problems.length ? formatAgentStartFailure(agent.name, choice, problems, resolution.modeSource) : undefined };
}

interface BackgroundAgentMeta {
  spawnId: string;
  agent: string;
  agentDef: AgentDefinition;
  cwd: string;
  agentDir: string;
  sessionDir?: string;
  model: string;
  login?: string;
  thinking: string;
  modelMode?: ModelMode;
  modelModeSource?: ModelModeSource;
  modelMapped?: boolean;
  ownerSession: string;
  issueId: string;
  heldItems: string[];
  task: string;
  /** The first prompt given to this agent before any continuation. */
  firstOrder?: string;
  description?: string;
  startedAt: number;
  parentSession: string;
  baseStepCap: number;
  stepsFile?: string;
  /** Only what the user typed. The main session's own messages are counted, never listed here. */
  userMessages: string[];
  /** How many userMessages were already in effect when this run's prompt was set. */
  userMessagesAtPromptStart?: number;
  deliveredUserMessages: number;
  mainMessages: number;
  /** Messages up to the last time the main session continued the agent: that run counts its steps from 0
   * and gets one allowance, whatever came before. */
  earlierMessages: number;
  transcript: AgentTranscript;
  /** The parent session's own model, login and thinking, kept for re-resolving a mode switch. */
  session?: SessionModel;
}

/** The messages that bring this run one more allowance of steps each. */
function messageCount(meta: BackgroundAgentMeta): number {
  return meta.userMessages.length + meta.mainMessages - meta.earlierMessages;
}

interface BackgroundAgentEntry extends BackgroundAgentMeta {
  controller: AbortController;
  prompt: string;
  state: "queued" | "running";
  pid?: number;
  latestTool?: string;
  tokenState: TokenUsageState;
  stopReason?: "user" | "shutdown";
  finished: boolean;
  promise: Promise<void>;
  control?: ChildRunControl;
  pendingSteers: string[];
  resumedBy?: "user" | "main";
  /** Taken over from the finished agent that is continued. */
  cut?: boolean;
  told?: boolean;
}

interface RetainedFinishedAgent {
  meta: BackgroundAgentMeta;
  finishedAt: number;
  limit: number;
  lastResult?: ChildResult;
  lastLatestTool?: string;
  cut?: boolean;
  /** The main session was told once to continue this cut agent instead of starting a new one. */
  told?: boolean;
}

interface SyncAgentEntry {
  spawnId: string;
  agent: string;
  ownerSession: string;
  task: string;
  description?: string;
  startedAt: number;
  state: "running";
  model?: string;
  modelMode?: ModelMode;
  pid?: number;
  latestTool?: string;
  tokenState: TokenUsageState;
}

interface RenderComponent {
  render(width: number): string[];
  invalidate(): void;
}

function plainComponent(lines: string[]): RenderComponent {
  return {
    render: (width?: number) => {
      if (!Number.isFinite(Number(width)) || Number(width) <= 0) return lines;
      const max = Math.max(1, Math.floor(Number(width)));
      return lines.map((line) => visibleWidth(line) <= max ? line : cutToWidth(line, max, "..."));
    },
    invalidate() { /* stateless plain component */ },
  };
}

function fg(theme: any, color: string, text: string): string {
  try { return typeof theme?.fg === "function" ? theme.fg(color, text) : text; } catch { return text; }
}

function bold(theme: any, text: string): string {
  try { return typeof theme?.bold === "function" ? theme.bold(text) : text; } catch { return text; }
}

function previewText(value: unknown, max = 80): string {
  const text = oneLine(value);
  return text.length > max ? text.slice(0, max - 3) + "..." : text;
}

export function renderSubagentCall(args: any, theme?: any, _context?: any): RenderComponent {
  const agent = oneLine(args?.agent) || "...";
  const description = previewText(args?.description ?? args?.task ?? "", 100);
  const prompt = previewText(args?.prompt ?? "", 100);
  const task = description || prompt || "...";
  const lines = [
    `${fg(theme, "toolTitle", bold(theme, "subagent"))} ${fg(theme, "accent", agent)}`,
    `  task: ${fg(theme, "dim", task)}`,
  ];
  if (description && prompt && prompt !== description) {
    lines.push(`  prompt: ${fg(theme, "dim", prompt)}`);
  }
  return plainComponent(lines);
}

export function renderSubagentResult(result: any, options: any = {}, theme?: any, _context?: any): RenderComponent {
  const details = result?.details && typeof result.details === "object" ? result.details : {};
  const content = Array.isArray(result?.content)
    ? result.content.filter((part: any) => part?.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text).join("\n").trim()
    : "";
  const status = String(details.status ?? (result?.isError ? "failed" : "completed"));
  const agent = oneLine(details.agent) || "subagent";
  const spawnId = oneLine(details.spawnId ?? details.id ?? "");
  const expanded = Boolean(options?.expanded);
  if (options?.isPartial) {
    return plainComponent([`${fg(theme, "warning", "…")} subagent ${bold(theme, agent)} running`]);
  }
  if (status === "running") {
    const id = spawnId || "(pending)";
    const lines = [
      `${fg(theme, "warning", "⏳")} subagent ${fg(theme, "toolTitle", bold(theme, agent))} running in background ${id}`,
      `  ${fg(theme, "muted", `/subagent-stop ${id}`)}`,
    ];
    if (content) lines.push(`  ${fg(theme, "dim", previewText(content, 120))}`);
    if (expanded) {
      lines.push(`  status: ${status}`);
      lines.push(`  agent: ${agent}`);
      if (spawnId) lines.push(`  spawnId: ${spawnId}`);
      if (details.limit !== undefined) lines.push(`  limit: ${details.limit}`);
    }
    return plainComponent(lines);
  }
  const failed = ["failed", "aborted", "UNAVAILABLE"].includes(status);
  const icon = status === "completed" ? "✓" : status === "partial" ? "◐" : failed ? "✗" : "•";
  const header = `${fg(theme, failed ? "error" : "success", icon)} subagent ${fg(theme, "toolTitle", bold(theme, agent))} ` +
    `${fg(theme, failed ? "error" : "muted", status)}${spawnId ? ` ${fg(theme, "dim", `(${spawnId})`)}` : ""}`;
  const outputText = (failed
    ? (content || details.error || details.finalText || "")
    : (details.finalText || content || details.error || "")).trim() || "(no output)";
  const outputLines = outputText.split(/\r?\n/);
  if (!expanded) {
    const lines = [header];
    const shown = outputLines.slice(0, failed ? 4 : 3);
    for (const line of shown) lines.push(`  ${fg(theme, "toolOutput", previewText(line, 200))}`);
    if (outputLines.length > shown.length) {
      lines.push(`  ${fg(theme, "muted", `... ${outputLines.length - shown.length} more lines`)}`);
    }
    return plainComponent(lines);
  }
  const lines = [header];
  if (details.description) lines.push(`  task: ${details.description}`);
  if (details.error) lines.push(`  ${fg(theme, "error", `error: ${details.error}`)}`);
  if (details.partialNote) lines.push(`  note: ${details.partialNote}`);
  if (details.partialText && details.partialText !== details.finalText) {
    lines.push("  partial output:");
    for (const line of String(details.partialText).split(/\r?\n/)) lines.push(`    ${line}`);
  }
  lines.push("  output:");
  for (const line of outputLines) lines.push(`    ${line}`);
  if (spawnId) lines.push(`  spawnId: ${spawnId}`);
  if (details.exitCode !== undefined && details.exitCode !== null) lines.push(`  exitCode: ${details.exitCode}`);
  if (details.limit !== undefined) lines.push(`  limit: ${details.limit}`);
  if (details.transcriptPath) lines.push(`  transcript: ${details.transcriptPath}`);
  if (details.background) lines.push("  background: true");
  if (details.stopped) lines.push("  stopped: true");
  return plainComponent(lines);
}

function backgroundStarted(agent: string, spawnId: string, verb: "started" | "continued", limit: number, note = "") {
  return {
    content: [{ type: "text" as const, text: `Subagent ${agent} ${verb} in background as ${spawnId} ` +
      `(status: running; it may wait for a slot first). ${BACKGROUND_AGENT_GUIDANCE} ` +
      `Use /subagent-stop ${spawnId} to stop it.${note && ` ${note}`}` }],
    details: { status: "running", spawnId, id: spawnId, agent, background: true,
      limit, guidance: BACKGROUND_AGENT_GUIDANCE },
  };
}

/** An ordinary answer: nothing failed, and no agent was started. */
function subagentRefusal(agent: string, text: string) {
  return { content: [{ type: "text" as const, text }], details: { status: "refused", agent } };
}

/** Whether the work list knows this agent: it has an issue, and no link keeps the records off. */
function spawnRecorded(cwd: string, issueId: string): boolean {
  return Boolean(issueId) && !recordsLink(cwd);
}

export function registerSubagentTool(pi: ExtensionAPI, options: SubagentToolOptions = {}): SubagentRuntime {
  const slots = new SlotPool(subagentLimit());
  const nestedSlots = new SlotPool(nestedSubagentLimit());
  const backgroundAgents = new Map<string, BackgroundAgentEntry>();
  const retainedAgents = new Map<string, RetainedFinishedAgent>();
  /** Agents that the user stopped or took off the list, with the session they belonged to. */
  const stoppedAgents = new Map<string, string>();
  const syncAgents = new Map<string, SyncAgentEntry>();
  const transcripts = new Map<string, AgentTranscript>();
  const transcriptRetainMax = 64;
  const retainTranscript = (transcript: AgentTranscript) => {
    transcripts.set(transcript.spawnId, transcript);
    if (transcripts.size <= transcriptRetainMax) return;
    for (const [id, candidate] of transcripts) {
      if (transcripts.size <= transcriptRetainMax) break;
      if (id === transcript.spawnId || !candidate.complete) continue;
      transcripts.delete(id);
    }
  };
  const agentTranscript = (spawnId: string): AgentTranscript | undefined => {
    const id = String(spawnId ?? "").trim();
    return id ? transcripts.get(id) : undefined;
  };
  const agentTranscripts = (): AgentTranscript[] => [...transcripts.values()];
  let shuttingDown = false;
  const shutdownSessions = new Set<string>();
  const shutdownWaitMs = 2000;
  const stopWaitMs = 2000;

  const notifyCommand = (ctx: any, message: string, kind: "info" | "warning" = "info") => {
    bindReportContext(ctx);
    reportNotice({ ctx, message, kind });
  };

  const reportActivity = (ctx: any, session: string, reason: string) => {
    try { options.onActivityChange?.(ctx, session, reason); } catch { /* UI refresh is advisory */ }
  };

  const snapshotEntry = (entry: BackgroundAgentEntry, now: number,
    heavyQueued: Set<string>): LiveAgentSnapshot => ({
    spawnId: entry.spawnId,
    agent: entry.agent,
    task: normalizeAgentDescription(entry.description) || normalizeAgentDescription(entry.task) || entry.task,
    description: normalizeAgentDescription(entry.description) || normalizeAgentDescription(entry.task),
    startedAt: entry.startedAt,
    state: entry.state === "running" && heavyQueued.has(entry.spawnId) ? "waiting-heavy" : entry.state,
    model: entry.model,
    modelMode: entry.modelMode,
    pid: entry.pid,
    latestTool: entry.latestTool,
    tokens: totalTokenUsage(entry.tokenState),
    elapsedSeconds: Math.max(0, Math.floor((now - entry.startedAt) / 1000)),
  });

  const snapshotSyncEntry = (entry: SyncAgentEntry, now: number,
    heavyQueued: Set<string>): LiveAgentSnapshot => ({
    spawnId: entry.spawnId,
    agent: entry.agent,
    task: normalizeAgentDescription(entry.description) || normalizeAgentDescription(entry.task) || entry.task,
    description: normalizeAgentDescription(entry.description) || normalizeAgentDescription(entry.task),
    startedAt: entry.startedAt,
    state: heavyQueued.has(entry.spawnId) ? "waiting-heavy" : entry.state,
    model: entry.model,
    modelMode: entry.modelMode,
    pid: entry.pid,
    latestTool: entry.latestTool,
    tokens: totalTokenUsage(entry.tokenState),
    elapsedSeconds: Math.max(0, Math.floor((now - entry.startedAt) / 1000)),
  });

  const snapshotFinished = (retained: RetainedFinishedAgent, now: number): LiveAgentSnapshot => ({
    spawnId: retained.meta.spawnId,
    agent: retained.meta.agent,
    task: normalizeAgentDescription(retained.meta.description) || normalizeAgentDescription(retained.meta.task) || retained.meta.task,
    description: normalizeAgentDescription(retained.meta.description) || normalizeAgentDescription(retained.meta.task),
    startedAt: retained.meta.startedAt,
    state: "finished",
    model: retained.meta.model,
    modelMode: retained.meta.modelMode,
    latestTool: retained.lastLatestTool,
    tokens: retained.meta.transcript.tokens,
    elapsedSeconds: Math.max(0, Math.floor((retained.finishedAt - retained.meta.startedAt) / 1000)),
  });

  const pruneRetained = (now = Date.now(), keep: Set<string> = new Set()) => {
    const ttl = finishedAgentTtlMs();
    for (const [id, retained] of retainedAgents) {
      if (keep.has(id)) continue;
      if (now - retained.finishedAt < (retained.cut ? Math.max(ttl, CUT_STALE_MS) : ttl)) continue;
      retainedAgents.delete(id);
      cleanupStepCapFile(retained.meta.stepsFile);
    }
  };

  const agentSnapshots = (session: string): LiveAgentSnapshot[] => {
    const now = Date.now();
    const heavyQueued = heavyQueuedSessions();
    return [
      ...[...backgroundAgents.values()]
        .filter((entry) => entry.ownerSession === session)
        .map((entry) => snapshotEntry(entry, now, heavyQueued)),
      ...[...syncAgents.values()]
        .filter((entry) => entry.ownerSession === session)
        .map((entry) => snapshotSyncEntry(entry, now, heavyQueued)),
    ];
  };

  const listedAgentSnapshots = (session: string, openId?: string, now = Date.now()): LiveAgentSnapshot[] => {
    const keep = new Set<string>();
    const open = String(openId ?? "").trim();
    if (open && open !== "main") keep.add(open);
    pruneRetained(now, keep);
    const live = agentSnapshots(session);
    const finished = [...retainedAgents.values()]
      .filter((retained) => retained.meta.ownerSession === session)
      .filter((retained) => !backgroundAgents.has(retained.meta.spawnId))
      .map((retained) => snapshotFinished(retained, now));
    return [...live, ...finished];
  };

  const liveAgents = (): LiveAgentSnapshot[] => {
    const now = Date.now();
    const heavyQueued = heavyQueuedSessions();
    return [
      ...[...backgroundAgents.values()].map((entry) => snapshotEntry(entry, now, heavyQueued)),
      ...[...syncAgents.values()].map((entry) => snapshotSyncEntry(entry, now, heavyQueued)),
    ];
  };

  const liveAgentPids = (): number[] => {
    const pids = new Set<number>();
    for (const entry of backgroundAgents.values()) {
      if (typeof entry.pid === "number" && Number.isInteger(entry.pid) && entry.pid > 0) pids.add(entry.pid);
    }
    for (const entry of syncAgents.values()) {
      if (typeof entry.pid === "number" && Number.isInteger(entry.pid) && entry.pid > 0) pids.add(entry.pid);
    }
    return [...pids];
  };

  const notifyAgents = (ctx: any, session: string, _reason: string) => {
    try { options.onAgentsChange?.(ctx, session, agentSnapshots(session)); } catch { /* UI refresh is advisory */ }
  };

  const refreshAgents = (ctx: any, session?: string, reason = "refresh") => {
    if (session) {
      try { options.onAgentsChange?.(ctx, session, agentSnapshots(session)); } catch { /* UI refresh is advisory */ }
      return;
    }
    const sessions = new Set<string>();
    for (const entry of backgroundAgents.values()) sessions.add(entry.ownerSession);
    for (const retained of retainedAgents.values()) sessions.add(retained.meta.ownerSession);
    for (const owner of sessions) {
      try { options.onAgentsChange?.(ctx, owner, agentSnapshots(owner)); } catch { /* UI refresh is advisory */ }
    }
  };

  const deliverBackgroundResult = (ctx: any, entry: BackgroundAgentEntry, result: ChildResult, limit: number,
    waitingRow = false) => {
    if (shuttingDown || entry.stopReason === "shutdown") return;
    const stopped = entry.stopReason === "user" && result.status === "aborted";
    const allUserMessages = [...entry.userMessages];
    const deliveredCount = Number.isInteger(entry.deliveredUserMessages)
      ? Math.max(0, Math.min(entry.deliveredUserMessages, allUserMessages.length))
      : 0;
    const userMessages = allUserMessages.slice(deliveredCount);
    const userSection = formatAgentUserMessagesSection(userMessages);
    const statusOutput = stopped
      ? `Subagent ${entry.agent} (${entry.spawnId}) stopped by user.`
      : `Subagent ${entry.agent} (${entry.spawnId}) ${result.status}.\n${formatSubagentOutput(result)}`;
    const note = retainedAgents.get(entry.spawnId)?.cut
      ? `\n\n${cutNote(entry.agent, entry.spawnId,
        result.cut ? extendedStepCap(entry.baseStepCap, messageCount(entry)) : undefined)}` : "";
    const content = (userSection ? `${userSection}\n\n${statusOutput}` : statusOutput) + note;
    const details = {
      ...result,
      spawnId: entry.spawnId,
      id: entry.spawnId,
      agent: entry.agent,
      status: result.status,
      limit,
      background: true,
      userMessages,
      ...(stopped ? { stopped: true } : {}),
    };
    try { options.onResultArrived?.(entry.ownerSession, entry.spawnId); }
    catch { /* result-arrival bookkeeping is advisory */ }
    const sendMessage = (pi as any).sendMessage;
    if (typeof sendMessage !== "function") {
      reportDegrade({ ctx, cwd: entry.cwd, session: entry.ownerSession, where: "subagent_result",
        message: `Workforce subagent result delivery degraded: pi.sendMessage unavailable for ${entry.spawnId}` });
      return;
    }
    const fail = (error: unknown) => {
      reportDegrade({ ctx, cwd: entry.cwd, session: entry.ownerSession, where: "subagent_result",
        message: `Workforce subagent result delivery failed for ${entry.spawnId}: ${error instanceof Error ? error.message : String(error)}` });
    };
    const triggerTurn = !stopped && (entry.resumedBy !== "user" || waitingRow);
    try {
      const pending = sendMessage.call(pi, {
        customType: SUBAGENT_RESULT_CUSTOM_TYPE,
        content,
        display: false,
        details,
      }, { triggerTurn, deliverAs: "steer" });
      if (pending && typeof pending.catch === "function") pending.catch(fail);
      const nextDelivered = deliveredCount + userMessages.length;
      entry.deliveredUserMessages = nextDelivered;
      const retained = retainedAgents.get(entry.spawnId);
      if (retained) retained.meta.deliveredUserMessages = nextDelivered;
      try { options.onResultDelivered?.(entry.ownerSession, entry.agent, result, true); }
      catch { /* result-delivery bookkeeping is advisory */ }
    } catch (error) {
      fail(error);
    }
  };

  const acquireSlotFor = async (
    request: { cwd: string; ownerSession: string; spawnId: string },
    taskSignal: AbortSignal | undefined,
    ctx?: any,
  ): Promise<{ release: () => void | Promise<void>; limit: number }> => {
    const depth = Number(process.env.PI_WORKFORCE_DEPTH ?? "0");
    const sidecar = agentSlotsSidecar();
    if (depth > 0) {
      // A nested child must not wait on a machine slot its own ancestor holds.
      const release = await nestedSlots.acquire(taskSignal);
      return { release, limit: nestedSlots.limit };
    }
    if (sidecar) {
      try {
        const handle = await waitForAgentSlot(request.cwd, sidecar, {
          pid: process.pid, session: request.ownerSession, spawnId: request.spawnId, signal: taskSignal,
        });
        return { release: handle.release, limit: handle.limit };
      } catch (error) {
        if (taskSignal?.aborted || (error instanceof Error && error.message === "aborted")) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        reportDegrade({ ctx, cwd: request.cwd, session: request.ownerSession, where: "subagent_slots",
          message: `Workforce subagent slots degraded: wf-agents sidecar failed (${reason}); using per-process SlotPool` });
        const release = await slots.acquire(taskSignal);
        return { release, limit: slots.limit };
      }
    }
    reportDegrade({ ctx, cwd: request.cwd, session: request.ownerSession, where: "subagent_slots",
      message: "Workforce subagent slots degraded: wf-agents sidecar unavailable; using per-process SlotPool" });
    const release = await slots.acquire(taskSignal);
    return { release, limit: slots.limit };
  };

  const flushPendingSteers = (entry: BackgroundAgentEntry) => {
    if (!entry.control || !entry.pendingSteers.length) return;
    const queued = entry.pendingSteers.splice(0);
    for (const message of queued) {
      if (!entry.control.sendSteer(message)) {
        entry.pendingSteers.unshift(message);
        break;
      }
    }
  };

  const recordUserMessage = (ctx: any, entry: BackgroundAgentEntry, message: string) => {
    entry.userMessages.push(message);
    appendUserMessageToTranscript(entry.transcript, message);
    if (entry.stepsFile) {
      try {
        writeStepCapFile(entry.stepsFile, entry.baseStepCap, messageCount(entry));
      } catch (error) {
        reportDegrade({ ctx, cwd: entry.cwd, session: entry.ownerSession, where: "step_cap",
          message: `Workforce step cap extension degraded for ${entry.spawnId}: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    notifyAgents(ctx, entry.ownerSession, "message");
  };

  const launchBackgroundRun = (ctx: any, entry: BackgroundAgentEntry): void => {
    const registry = ctx?.modelRegistry; // the session can be another one when a slot is free
    entry.promise = (async () => {
      let release: (() => void | Promise<void>) | undefined;
      let runLimit = slots.limit;
      let result: ChildResult | undefined;
      try {
        try {
          const acquired = await acquireSlotFor(entry, entry.controller.signal, ctx);
          release = acquired.release;
          runLimit = acquired.limit;
        } catch (error) {
          if (entry.controller.signal.aborted || (error instanceof Error && error.message === "aborted")) {
            result = { status: "aborted", spawnId: entry.spawnId, finalText: "", exitCode: null,
              error: "cancelled while waiting for a subagent slot" };
          } else {
            throw error;
          }
        }
        if (!result) {
          entry.state = "running";
          notifyAgents(ctx, entry.ownerSession, "running");
          reportActivity(ctx, entry.ownerSession, "subagent-acquired");
          // The user can have changed the mode while a fresh agent waited; `single` stops spending at once.
          // A resumed agent keeps the model and thinking it started with; report-check still gets
          // `entry.session` so it can re-ask modelInForce for the juror and a continuation.
          if (entry.session && !entry.resumedBy) {
            const { resolution, choice, login, refusal } = await modelInForce(entry.agentDef, entry.session, entry.cwd, entry.agentDir, registry);
            Object.assign(entry, { model: choice.model, login, thinking: choice.thinking, modelMode: choice.mode,
              modelModeSource: resolution.modeSource, modelMapped: !choice.usesSessionModel });
            Object.assign(entry.transcript, choice.mode === "single" ? { model: undefined, modelMode: undefined } : { model: choice.model, modelMode: choice.mode });
            if (refusal) throw new Error(refusal);
          }
          const stepCap = extendedStepCap(entry.baseStepCap, messageCount(entry));
          result = await runChild({
            cwd: entry.cwd, agentDir: entry.agentDir, sessionDir: entry.sessionDir,
            model: entry.model, login: entry.login, thinking: entry.thinking, registry, agent: entry.agentDef,
            prompt: entry.prompt, mode: "rpc", spawnId: entry.spawnId,
            parentSession: entry.parentSession, signal: entry.controller.signal,
            ...(stepCap > 0 ? { stepCap } : {}),
            ...(entry.stepsFile ? { stepsFile: entry.stepsFile } : {}),
            onStart: (pid) => {
              entry.pid = pid;
              notifyAgents(ctx, entry.ownerSession, "pid");
            },
            onControl: (control) => { entry.control = control; },
            onPromptAccepted: () => flushPendingSteers(entry),
            onEvent: (event) => {
              if (event && typeof event === "object" &&
                ["agent_start", "turn_start", "message_start", "message_update",
                  "tool_execution_start", "message_end"].includes(String(event.type))) {
                flushPendingSteers(entry);
              }
              const transcriptChanged = applyAgentTranscriptEvent(entry.transcript, event);
              const latest = latestToolFromEvent(event);
              const toolChanged = Boolean(latest && latest !== entry.latestTool);
              if (toolChanged) entry.latestTool = latest;
              const tokenChanged = applyTokenUsageEvent(entry.tokenState, event);
              if (tokenChanged) entry.transcript.tokens = totalTokenUsage(entry.tokenState);
              if (!toolChanged && !tokenChanged && !transcriptChanged) return;
              notifyAgents(ctx, entry.ownerSession, transcriptChanged ? "transcript" : toolChanged ? "tool" : "tokens");
            },
          });
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        result = { status: "failed", spawnId: entry.spawnId, finalText: "", exitCode: null, error: reason };
      }
      if (!result) {
        result = { status: "failed", spawnId: entry.spawnId, finalText: "", exitCode: null,
          error: "background child produced no result" };
      }
      if (result.status === "failed" && entry.modelMode && entry.modelMode !== "single" && entry.modelMapped !== false) {
        const modeChoice: ResolvedModelChoice = {
          mode: entry.modelMode, agent: entry.agent, model: entry.model, thinking: entry.thinking,
          provider: loginAndId(entry.model, entry.login)[0] || undefined,
          providerModelId: loginAndId(entry.model, entry.login)[1],
          usesSessionModel: false, usesSessionThinking: false, usesSession: false, mapped: true,
        };
        result = { ...result, error: formatAgentRunFailure(entry.agent, modeChoice, result.error || result.status, entry.modelModeSource) };
      }
      const savedReport = saveCompletedReport({
        cwd: entry.cwd, ownerSession: entry.ownerSession, issueId: entry.issueId,
        spawnId: entry.spawnId, result,
      });
      result = await checkChildReport({
        ctx, cwd: entry.cwd, ownerSession: entry.ownerSession,
        agentDir: entry.agentDir, sessionDir: entry.sessionDir, agent: entry.agentDef,
        spawnId: entry.spawnId, parentSession: entry.parentSession,
        model: entry.model, login: entry.login, thinking: entry.thinking, registry,
        session: entry.session,
        signal: entry.controller.signal,
        firstOrder: entry.firstOrder ?? entry.prompt,
        newestMessage: newestMessageFor(entry),
        reportPath: savedReport?.relative,
        result, transcript: entry.transcript, mode: "rpc",
        stepCap: entry.baseStepCap > 0 ? extendedStepCap(entry.baseStepCap, messageCount(entry)) : undefined,
        stepsFile: entry.stepsFile,
        onStart: (pid) => {
          entry.pid = pid;
          notifyAgents(ctx, entry.ownerSession, "pid");
        },
        onControl: (control) => { entry.control = control; },
        onPromptAccepted: () => flushPendingSteers(entry),
        takePendingSteers: () => entry.pendingSteers.splice(0),
        onEvent: (event) => {
          if (event && typeof event === "object" &&
            ["agent_start", "turn_start", "message_start", "message_update",
              "tool_execution_start", "message_end"].includes(String(event.type))) {
            flushPendingSteers(entry);
          }
          const transcriptChanged = applyAgentTranscriptEvent(entry.transcript, event);
          const latest = latestToolFromEvent(event);
          const toolChanged = Boolean(latest && latest !== entry.latestTool);
          if (toolChanged) entry.latestTool = latest;
          const tokenChanged = applyTokenUsageEvent(entry.tokenState, event);
          if (tokenChanged) entry.transcript.tokens = totalTokenUsage(entry.tokenState);
          if (!toolChanged && !tokenChanged && !transcriptChanged) return;
          notifyAgents(ctx, entry.ownerSession, transcriptChanged ? "transcript" : toolChanged ? "tool" : "tokens");
        },
      });
      entry.control = undefined;
      finalizeAgentTranscript(entry.transcript, result);
      let waitingRow = false;
      const recorded = spawnRecorded(entry.cwd, entry.issueId);
      if (recorded && entry.resumedBy === "user") {
        try {
          waitingRow = spawnHasWaitingRow(entry.cwd, entry.ownerSession, entry.issueId, entry.spawnId);
        } catch (error) {
          reportDegrade({ ctx, cwd: entry.cwd, session: entry.ownerSession, where: "subagent_waiting_row",
            message: `Workforce subagent waiting-row check degraded for ${entry.spawnId}: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      let finishState: "returned" | "handoff" = result.status === "completed" ? "returned" : "handoff";
      let finishError = result.error ?? result.partialNote;
      const interruptedByShutdown = entry.stopReason === "shutdown" || shuttingDown;
      if (interruptedByShutdown && savedReport) {
        finishState = "handoff";
        finishError = `finished report saved before shutdown: ${savedReport.relative}`;
        logReportCheck(entry.cwd, entry.spawnId, {
          v: 1, record: "report-check", at: utcNow(), spawnId: entry.spawnId, agent: entry.agent,
          decision: "shutdown", ok: null, reportChars: String(result.finalText ?? "").length,
          reportPath: savedReport.relative,
        }, ctx);
      }
      try {
        if (recorded) finishSpawn(entry.cwd, entry.ownerSession, entry.issueId, entry.spawnId,
          finishState, finishError, finishState === "handoff" && finishError ? finishError : undefined);
      } catch (error) {
        reportDegrade({ ctx, cwd: entry.cwd, session: entry.ownerSession, where: "subagent_spawn_finish",
          message: `Workforce subagent spawn finish degraded for ${entry.spawnId}: ${error instanceof Error ? error.message : String(error)}` });
      }
      if (release) {
        try {
          await release();
        } catch (error) {
          reportDegrade({ ctx, cwd: entry.cwd, session: entry.ownerSession, where: "subagent_slot_release",
            message: `Workforce subagent slot release degraded: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      reportActivity(ctx, entry.ownerSession, "subagent-released");
      entry.pid = undefined;
      entry.finished = true;
      backgroundAgents.delete(entry.spawnId);
      if (!entry.stopReason) {
        // A cut agent stays cut until a run ends with its own answer; only a new cut is told again.
        const cutNow = Boolean(result.cut) && entry.agent !== "juror";
        const finishedWork = result.status === "completed" || result.status === "partial";
        retainedAgents.set(entry.spawnId, {
          meta: {
            spawnId: entry.spawnId, agent: entry.agent, agentDef: entry.agentDef,
            cwd: entry.cwd, agentDir: entry.agentDir, sessionDir: entry.sessionDir,
            model: entry.model, login: entry.login, thinking: entry.thinking, ...(entry.modelMode ? { modelMode: entry.modelMode } : {}),
            ...(entry.modelModeSource ? { modelModeSource: entry.modelModeSource } : {}),
            ...(entry.modelMapped !== undefined ? { modelMapped: entry.modelMapped } : {}),
            ownerSession: entry.ownerSession, issueId: entry.issueId,
            heldItems: [...entry.heldItems], task: entry.task,
            firstOrder: entry.firstOrder ?? entry.prompt, description: entry.description,
            startedAt: entry.startedAt, parentSession: entry.parentSession,
            baseStepCap: entry.baseStepCap, stepsFile: entry.stepsFile,
            userMessages: [...entry.userMessages],
            userMessagesAtPromptStart: entry.userMessagesAtPromptStart,
            deliveredUserMessages: entry.deliveredUserMessages, mainMessages: entry.mainMessages,
            earlierMessages: entry.earlierMessages,
            transcript: entry.transcript,
            ...(entry.session ? { session: entry.session } : {}),
          },
          finishedAt: Date.now(),
          limit: runLimit,
          lastResult: result,
          lastLatestTool: entry.latestTool,
          cut: cutNow || (Boolean(entry.cut) && !finishedWork),
          told: Boolean(entry.told) && !cutNow,
        });
      } else {
        retainedAgents.delete(entry.spawnId);
        cleanupStepCapFile(entry.stepsFile);
      }
      notifyAgents(ctx, entry.ownerSession, "finished");
      deliverBackgroundResult(ctx, entry, result, runLimit, waitingRow);
    })();
  };

  const sendAgentMessage = async (ctx: any, spawnId: string, text: string,
    session?: string): Promise<AgentMessageResult> => {
    const id = String(spawnId ?? "").trim();
    const message = String(text ?? "").trim();
    if (!id) return { ok: false, error: "missing agent id" };
    if (!message) return { ok: false, error: "empty message" };
    const active = backgroundAgents.get(id);
    if (active) {
      if (session && active.ownerSession !== session) return { ok: false, error: "agent belongs to another session" };
      if (active.stopReason) return { ok: false, error: "agent is stopping" };
      if (active.control) {
        const previousCount = active.userMessages.length;
        // Extend the cap file before steering so the child's next turn reads the new cap.
        recordUserMessage(ctx, active, message);
        if (!active.control.sendSteer(message)) {
          active.userMessages.length = previousCount;
          const last = active.transcript.entries[active.transcript.entries.length - 1];
          if (last && last.kind === "user" && last.source === "client" &&
            !last.confirmed && last.text === message) {
            active.transcript.entries.pop();
          }
          if (active.stepsFile) {
            try { writeStepCapFile(active.stepsFile, active.baseStepCap, messageCount(active)); }
            catch { /* best effort rollback */ }
          }
          notifyAgents(ctx, active.ownerSession, "message");
          return { ok: false, error: "agent is not accepting messages" };
        }
      } else {
        active.pendingSteers.push(message);
        recordUserMessage(ctx, active, message);
      }
      return { ok: true, mode: "steer" };
    }
    const retained = retainedAgents.get(id);
    if (!retained) return { ok: false, error: `no agent with id ${id}` };
    if (session && retained.meta.ownerSession !== session) return { ok: false, error: "agent belongs to another session" };
    return resumeAgent(ctx, retained, message, "user");
  };

  const ownOpenRows = (cwd: string, session: string, issueId: string): string[] =>
    queueForSession(cwd, session, issueId, { liveSpawnIds: new Set([...backgroundAgents.keys(), ...syncAgents.keys()]) }).rows
      .filter((row) => row.issue === issueId)
      .map((row) => row.ask);

  /** The issues that an order line can name. */
  const orderLedger = (cwd: string, session: string): OrderLedger => {
    const issues = loadOneSessionLedger(cwd, session)?.issues ?? [];
    const work = loadLatestWork(cwd, session)?.issue;
    return { issues: !work || issues.some((row) => row.id === work.id) ? issues : [...issues, work] };
  };

  /** The issue and the rows that the order line of a prompt names, or null without such a line. */
  const namedRows = (cwd: string, session: string, prompt: string): { issue: string; items: string[] } | null => {
    const named = orderRows(prompt, orderLedger(cwd, session));
    return named && { issue: named.issue, items: named.items ?? ownOpenRows(cwd, session, named.issue) };
  };

  /** A finished agent goes on in its own child session, with a fresh allowance of steps. It holds the rows
   * that `named` gives it, in that issue, and the rows it had without. */
  const resumeAgent = (ctx: any, retained: RetainedFinishedAgent, message: string,
    from: "user" | "main", named?: { issue: string; items: string[] } | null): AgentMessageResult => {
    const meta = named ? { ...retained.meta, issueId: named.issue, heldItems: named.items } : retained.meta;
    const id = meta.spawnId;
    retainedAgents.delete(id);
    const userMessages = from === "user" ? [...meta.userMessages, message] : [...meta.userMessages];
    const mainMessages = meta.mainMessages + (from === "main" ? 1 : 0);
    const earlierMessages = from === "main" ? userMessages.length + mainMessages : meta.earlierMessages;
    meta.transcript.complete = false;
    meta.transcript.endedAt = undefined;
    delete meta.transcript.status;
    delete meta.transcript.error;
    meta.transcript.streamingAssistantId = undefined;
    appendUserMessageToTranscript(meta.transcript, message, undefined, undefined, from === "main" ? from : undefined);
    if (meta.stepsFile) {
      try {
        writeStepCapFile(meta.stepsFile, meta.baseStepCap, userMessages.length + mainMessages - earlierMessages);
      } catch (error) {
        reportDegrade({ ctx, cwd: meta.cwd, session: meta.ownerSession, where: "step_cap",
          message: `Workforce step cap extension degraded for ${id}: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    const controller = new AbortController();
    const modelModeSource = meta.modelModeSource ?? (() => {
      try { return loadModelModes({ cwd: meta.cwd, agentDir: meta.agentDir }).modeSource; }
      catch { return undefined; }
    })();
    const entry: BackgroundAgentEntry = {
      ...meta,
      ...(modelModeSource ? { modelModeSource } : {}),
      firstOrder: meta.firstOrder ?? meta.prompt,
      userMessages,
      userMessagesAtPromptStart: userMessages.length,
      mainMessages,
      earlierMessages,
      controller,
      prompt: message,
      state: "queued",
      resumedBy: from,
      cut: retained.cut,
      told: retained.told,
      tokenState: { completed: meta.transcript.tokens ?? 0, current: 0 },
      pendingSteers: [],
      finished: false,
      promise: Promise.resolve(),
    };
    try {
      if (spawnRecorded(meta.cwd, meta.issueId)) resumeSpawn(meta.cwd, meta.ownerSession, meta.issueId, id, {
        id, agent: meta.agent, description: meta.description ?? meta.task,
        state: "running", childSession: id, items: [...meta.heldItems],
      });
    } catch (error) {
      retainedAgents.set(id, retained);
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `could not resume agent: ${reason}` };
    }
    backgroundAgents.set(id, entry);
    reportActivity(ctx, meta.ownerSession, "subagent-resumed");
    notifyAgents(ctx, meta.ownerSession, "resumed");
    launchBackgroundRun(ctx, entry);
    return { ok: true, mode: "resume" };
  };

  /** Why the main session cannot continue this agent, or the agent to continue. */
  const resumable = (id: string, role: string, session: string): RetainedFinishedAgent | string => {
    const retained = retainedAgents.get(id);
    const running = backgroundAgents.get(id) ?? syncAgents.get(id);
    const owner = retained?.meta.ownerSession ?? running?.ownerSession ?? stoppedAgents.get(id);
    if (role === "juror" || retained?.meta.agent === "juror") return "A juror is not continued; each one judges once.";
    if (owner && owner !== session) return `Agent ${id} belongs to another session and cannot be continued from this one.`;
    if (stoppedAgents.has(id)) return `The user stopped agent ${id}, so it is not continued.`;
    if (running) return `Agent ${id} is still running; its result arrives by itself.`;
    if (!retained) return `No finished agent ${id} is kept any more; start a new agent with what is left.`;
    const was = retained.meta.agent;
    return was === role ? retained : `Agent ${id} is a ${was}, not a ${role}; name ${was} to continue it.`;
  };

  const stopBackgroundEntry = async (entry: BackgroundAgentEntry, ctx: any): Promise<void> => {
    entry.stopReason = "user";
    stoppedAgents.set(entry.spawnId, entry.ownerSession);
    try { entry.controller.abort(); } catch { /* abort is best effort */ }
    await Promise.race([
      entry.promise.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, stopWaitMs)),
    ]);
    if (!entry.finished && entry.stopReason !== "shutdown" && spawnRecorded(entry.cwd, entry.issueId)) {
      try {
        finishSpawn(entry.cwd, entry.ownerSession, entry.issueId, entry.spawnId, "handoff", "stopped by user");
      } catch (error) {
        reportDegrade({ ctx, cwd: entry.cwd, session: entry.ownerSession, where: "subagent_stop",
          message: `Workforce subagent stop cleanup degraded for ${entry.spawnId}: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    notifyAgents(ctx, entry.ownerSession, "stop");
  };

  const stopAgent = async (ctx: any, spawnId: string, session?: string): Promise<boolean> => {
    const id = String(spawnId ?? "").trim();
    const entry = backgroundAgents.get(id);
    if (entry) {
      if (session && entry.ownerSession !== session) return false;
      await stopBackgroundEntry(entry, ctx);
      return true;
    }
    const retained = retainedAgents.get(id);
    if (retained) {
      if (session && retained.meta.ownerSession !== session) return false;
      retainedAgents.delete(id);
      stoppedAgents.set(id, retained.meta.ownerSession);
      cleanupStepCapFile(retained.meta.stepsFile);
      notifyAgents(ctx, retained.meta.ownerSession, "stop");
      return true;
    }
    return false;
  };

  const stopAllAgents = async (ctx: any, session?: string): Promise<string[]> => {
    const entries = [...backgroundAgents.values()].filter((entry) => !session || entry.ownerSession === session);
    await Promise.all(entries.map((entry) => stopBackgroundEntry(entry, ctx)));
    const stopped = entries.map((entry) => entry.spawnId);
    for (const [id, retained] of [...retainedAgents]) {
      if (session && retained.meta.ownerSession !== session) continue;
      retainedAgents.delete(id);
      stoppedAgents.set(id, retained.meta.ownerSession);
      cleanupStepCapFile(retained.meta.stepsFile);
      stopped.push(id);
      notifyAgents(ctx, retained.meta.ownerSession, "stop");
    }
    return stopped;
  };

  if (typeof (pi as any).registerCommand === "function") {
    (pi as any).registerCommand("subagent-stop", {
      description: "List running background subagents, or stop one with /subagent-stop <spawnId>",
      handler: async (args: string, ctx: any) => {
        const id = String(args ?? "").trim().split(/\s+/).filter(Boolean)[0] ?? "";
        if (!id) {
          const rows = [...backgroundAgents.values()].map((entry) => `- ${entry.spawnId} (${entry.agent})`);
          notifyCommand(ctx, rows.length ? `Running background subagents:\n${rows.join("\n")}` : "No background subagents are running.");
          return;
        }
        const entry = backgroundAgents.get(id);
        if (!entry) {
          notifyCommand(ctx, `No running background subagent with id ${id}`, "warning");
          return;
        }
        await stopBackgroundEntry(entry, ctx);
        notifyCommand(ctx, `Stopped background subagent ${id}.`);
      },
    });
  }

  if (typeof (pi as any).on === "function") {
    pi.on("session_start", async (_event: any, ctx: any) => {
      if (process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR) return;
      try {
        const cwd = String(ctx?.cwd ?? "");
        const session = String(ctx?.sessionManager?.getSessionId?.() ?? "");
        if (session) shutdownSessions.delete(session);
        if (!cwd || !session) return;
        const ledgers = loadAllSessionLedgers(cwd);
        let candidates: SavedReportNotice[] = [];
        for (const ledger of ledgers.values()) {
          for (const issue of ledger.issues ?? []) {
            for (const spawn of issue.spawns ?? []) {
              const candidate = savedReportNoticeCandidate(cwd, { ...issue, session: issue.session ?? ledger.sessionID }, spawn);
              if (candidate) candidates.push(candidate);
            }
          }
        }
        if (!candidates.length) return;
        const live = liveReportSessions(backgroundAgents, syncAgents);
        candidates = candidates.filter((candidate) => !live.has(candidate.session));
        candidates = untrackedReportCandidates(cwd, candidates);
        if (!candidates.length) return;
        candidates.sort((left, right) =>
          right.stamp.localeCompare(left.stamp) ||
          String(right.spawn).localeCompare(String(left.spawn), undefined, { numeric: true }));
        const shown = candidates.slice(0, 3);
        for (const candidate of shown) {
          const agent = noticeField(candidate.row.agent) || "agent";
          const task = noticeField(candidate.description) || noticeField(candidate.fallbackTask) || "task";
          reportNotice({
            ctx, cwd, session, kind: "info",
            message: `Workforce: undelivered report for agent ${agent} (task: ${task}) saved at ${candidate.relative}`,
          });
        }
        const others = candidates.length - shown.length;
        if (others > 0) {
          reportNotice({
            ctx, cwd, session, kind: "info",
            message: `Workforce: ${others} more saved report${others === 1 ? "" : "s"} from earlier sessions, not shown here.`,
          });
        }
        try {
          markSpawnReportsAnnounced(cwd, candidates.map((candidate) => ({
            session: candidate.session, issue: candidate.issue, spawn: candidate.spawn,
          })));
        } catch (error) {
          reportDegrade({ ctx, cwd, session, where: "subagent_report_save",
            message: `a saved-report notice could not be recorded on its spawn row: ${error instanceof Error ? error.message : String(error)}` });
        }
      } catch (error) {
        reportDegrade({ ctx, cwd: ctx?.cwd, where: "subagent_report_save",
          message: `the saved-report notice could not be built: ${error instanceof Error ? error.message : String(error)}` });
      }
    });
    pi.on("session_shutdown", async (_event: any, ctx: any) => {
      shuttingDown = true;
      try {
        const current = ctx?.sessionManager?.getSessionId?.();
        if (current) shutdownSessions.add(String(current));
      } catch { /* ctx may be unavailable during shutdown */ }
      const entries = [...backgroundAgents.values()];
      for (const entry of entries) {
        entry.stopReason = "shutdown";
        try { entry.controller.abort(); } catch { /* abort is best effort */ }
      }
      if (entries.length) {
        await Promise.race([
          Promise.allSettled(entries.map((entry) => entry.promise.catch(() => undefined))),
          new Promise((resolve) => setTimeout(resolve, shutdownWaitMs)),
        ]);
      }
      for (const entry of entries) {
        if (!entry.finished) {
          entry.stopReason = "shutdown";
          try { entry.controller.abort(); } catch { /* abort is best effort */ }
        }
      }
      backgroundAgents.clear();
      const retainedSessions = new Set([...retainedAgents.values()].map((retained) => retained.meta.ownerSession));
      for (const retained of retainedAgents.values()) cleanupStepCapFile(retained.meta.stepsFile);
      retainedAgents.clear();
      stoppedAgents.clear();
      const sessions = new Set([...entries.map((entry) => entry.ownerSession), ...retainedSessions]);
      try {
        const current = ctx?.sessionManager?.getSessionId?.();
        if (current) sessions.add(current);
      } catch { /* ctx may be unavailable during shutdown */ }
      for (const session of sessions) notifyAgents(ctx, session, "shutdown");
      transcripts.clear();
      shuttingDown = false;
    });
  }

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate a task to a handbook-scoped Pi child with inherited model and thinking. " +
      DELEGATION_GUIDANCE,
    parameters: Type.Object({
      agent: Type.String(), prompt: Type.String(),
      description: Type.String({ description: DESCRIPTION_GUIDANCE }),
      canary: Type.Optional(Type.Boolean()),
      resume: Type.Optional(Type.String({ description: "Id of a finished agent to continue with its context kept" })),
    }),
    renderCall(args, theme, context) {
      return renderSubagentCall(args, theme, context);
    },
    renderResult(result, options, theme, context) {
      return renderSubagentResult(result, options, theme, context);
    },
    async execute(_id, params, signal, _onUpdate, ctx: any) {
      const depth = Number(process.env.PI_WORKFORCE_DEPTH ?? "0");
      if (depth >= 2) return { content: [{ type: "text", text: "SUBAGENT_UNAVAILABLE: depth ceiling 2" }],
        details: { status: "UNAVAILABLE", depth }, isError: true };
      const agents = discoverAgents(ctx.cwd);
      const agent = agents.find((candidate) => candidate.name === params.agent);
      const current = depth > 0 ? agents.find((candidate) => candidate.name === process.env.PI_WORKFORCE_CHILD) : undefined;
      if (!agent || !canSpawn(depth, current)) {
        return { content: [{ type: "text", text: `SUBAGENT_UNAVAILABLE: ${params.agent}` }],
          details: { status: "UNAVAILABLE", available: agents.map((candidate) => candidate.name) }, isError: true };
      }
      const session = ctx.sessionManager.getSessionId();
      // Without records there is no work list: the agent works all the same and holds no row.
      const unrecorded = Boolean(recordsLink(ctx.cwd));
      const ownerSession = !unrecorded && loadLatestWork(ctx.cwd, session) ? session : (process.env.PI_WORKFORCE_PARENT ?? session);
      const resumeId = String(params.resume ?? "").trim();
      if (resumeId) {
        const message = stripIssueOrderLine(params.prompt).trim();
        const found = resumable(resumeId, agent.name, ownerSession);
        const refusal = typeof found === "string" ? found
          : message ? "" : `The prompt is empty; write the next action for agent ${resumeId}.`;
        if (typeof found === "string" || refusal) return subagentRefusal(agent.name, refusal);
        const missing = unrecorded ? "" : missingFromOrder(params.prompt, orderLedger(found.meta.cwd, ownerSession));
        if (missing) return subagentRefusal(agent.name, `Agent ${resumeId} was not continued: ${missing}. ` +
          "It keeps the rows it had. Correct the \"Issue:\" line and call again, or leave that line out to keep those rows.");
        const named = unrecorded ? null : namedRows(found.meta.cwd, ownerSession, params.prompt);
        const resumed = resumeAgent(ctx, found, message, "main", named);
        if (!resumed.ok) return { content: [{ type: "text", text: `SUBAGENT_FAILED: ${resumed.error}` }],
          details: { status: "failed", agent: agent.name, error: resumed.error }, isError: true };
        return backgroundStarted(agent.name, resumeId, "continued", slots.limit,
          unrecorded ? "" : heldNote(params.prompt, orderLedger(found.meta.cwd, ownerSession), named));
      }
      const sessionModel = `${ctx.model.provider}/${ctx.model.id}`;
      const sessionThinking = String(ctx.thinkingLevel ?? "off");
      const inherited: SessionModel = { model: sessionModel, login: ctx.model.provider, thinking: sessionThinking };
      let picked: Awaited<ReturnType<typeof modelInForce>>;
      try {
        await askOwnSettings(ctx);
        picked = await modelInForce(agent, inherited, ctx.cwd, agentDir(), ctx.modelRegistry);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `SUBAGENT_UNAVAILABLE: model mode configuration failed: ${reason}` }],
          details: { status: "failed", agent: agent.name, error: reason }, isError: true };
      }
      reportIgnoredChoice({ ctx }, picked.resolution);
      const startFailure = ({ choice, refusal }: typeof picked) => ({
        content: [{ type: "text", text: `SUBAGENT_FAILED: ${refusal}` }],
        details: { status: "failed", agent: agent.name, model: choice.model, thinking: choice.thinking,
          error: refusal, modelMode: choice.mode },
        isError: true,
      });
      if (picked.refusal) return startFailure(picked);
      const notifyActivity = (reason: string) => {
        try { options.onActivityChange?.(ctx, session, reason); } catch { /* UI refresh is advisory */ }
      };
      const work = unrecorded ? undefined : loadLatestWork(ctx.cwd, ownerSession);
      if (!work && !unrecorded) return { content: [{ type: "text", text: "SUBAGENT_UNAVAILABLE: no parent issue" }], details: {}, isError: true };
      const named = work ? namedRows(ctx.cwd, ownerSession, params.prompt) : null;
      let heldIssueId = work?.issue.id ?? "";
      let heldItems: string[] = [];
      if (!work) { /* no rows to hold */ }
      else if (named) {
        heldIssueId = named.issue;
        heldItems = named.items;
      } else {
        let current: { issue: string; ask: string } | null = options.currentWorkRow?.(ownerSession, ctx.cwd) ?? null;
        if (!current) {
          const liveHere = new Set<string>([...backgroundAgents.keys(), ...syncAgents.keys()]);
          const rows = queueForSession(ctx.cwd, ownerSession, work.issue.id, { liveSpawnIds: liveHere }).rows;
          const candidates = workable(rows, {
            current: work.issue.id, prompt: "", passed: [], running: false, wrote: true,
          });
          const pick = candidates.find((row: any) => row.issue === work.issue.id) ?? candidates[0];
          if (pick) current = { issue: pick.issue, ask: pick.ask };
        }
        if (current) {
          heldIssueId = current.issue;
          heldItems = [current.ask];
        } else {
          heldItems = ownOpenRows(ctx.cwd, ownerSession, work.issue.id);
        }
      }
      // Not refused when something is missing: the work of a new agent is useful without its row.
      const holds = unrecorded ? "" : heldNote(params.prompt, orderLedger(ctx.cwd, ownerSession), { issue: heldIssueId, items: heldItems });
      // Once per cut agent: the order can be other work.
      const held = [...retainedAgents.values()].filter((retained) => retained.cut && !retained.told &&
        retained.meta.agent === agent.name && retained.meta.ownerSession === ownerSession &&
        retained.meta.issueId === heldIssueId && Date.now() - retained.finishedAt <= CUT_STALE_MS);
      if (held.length) {
        for (const retained of held) retained.told = true;
        return subagentRefusal(agent.name, cutRefusal(agent.name, held.map((retained) => retained.meta.spawnId)));
      }
      const spawnId = `wf-${Date.now()}-${randomBytes(4).toString("hex")}`;
      let limit = slots.limit;

      const childPrompt = stripIssueOrderLine(params.prompt);
      const prompt = params.canary ? `P2_CANARY ${agent.name}\n${childPrompt}` : childPrompt;
      const description = shortAgentDescription(params.description, heldItems[0], childPrompt);

      if (ctx?.hasUI === true && depth === 0) {
        const controller = new AbortController();
        const baseStepCap = agent.steps && agent.steps > 0 ? agent.steps : 0;
        let stepsFile: string | undefined;
        if (baseStepCap > 0) {
          const path = join(tmpdir(), `pwf-steps-${spawnId}-${randomBytes(4).toString("hex")}.json`);
          try {
            writeStepCapFile(path, baseStepCap, 0);
            stepsFile = path;
          } catch (error) {
            reportDegrade({ ctx, cwd: ctx.cwd, session: ownerSession, where: "step_cap",
              message: `Workforce step cap file degraded for ${spawnId}: ${error instanceof Error ? error.message : String(error)}` });
          }
        }
        const startedAt = Date.now();
        const task = description;
        const { choice: modelChoice, login, resolution } = picked;
        const transcript = createAgentTranscript({
          spawnId, agent: agent.name, task, description, startedAt,
          ...(modelChoice.mode !== "single" ? { model: modelChoice.model, modelMode: modelChoice.mode } : {}),
        });
        const entry: BackgroundAgentEntry = {
          spawnId, agent: agent.name, agentDef: agent,
          controller, cwd: ctx.cwd, agentDir: agentDir(),
          sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR,
          model: modelChoice.model, login, thinking: modelChoice.thinking, modelMode: modelChoice.mode,
          modelModeSource: resolution.modeSource,
          modelMapped: !modelChoice.usesSessionModel, session: inherited,
          ownerSession, issueId: heldIssueId, heldItems: [...heldItems],
          task, firstOrder: prompt, description, startedAt, parentSession: ownerSession,
          baseStepCap, stepsFile, userMessages: [], userMessagesAtPromptStart: 0,
          deliveredUserMessages: 0, mainMessages: 0, earlierMessages: 0, transcript,
          prompt, state: "queued",
          tokenState: createTokenUsageState(),
          pendingSteers: [],
          finished: false, promise: Promise.resolve(),
        };
        backgroundAgents.set(spawnId, entry);
        try {
          if (spawnRecorded(ctx.cwd, heldIssueId)) startSpawn(ctx.cwd, ownerSession, heldIssueId, { id: spawnId, agent: agent.name,
            description, state: "running", childSession: spawnId, items: heldItems });
        } catch (error) {
          backgroundAgents.delete(spawnId);
          cleanupStepCapFile(stepsFile);
          notifyAgents(ctx, ownerSession, "create-failed");
          throw error;
        }
        retainTranscript(transcript);
        notifyActivity("subagent-started");
        notifyAgents(ctx, ownerSession, "queued");
        launchBackgroundRun(ctx, entry);
        return backgroundStarted(agent.name, spawnId, "started", limit, holds);
      }

      let release: (() => void | Promise<void>) | undefined;
      try {
        const acquired = await acquireSlotFor({ cwd: ctx.cwd, ownerSession, spawnId }, signal, ctx);
        release = acquired.release;
        limit = acquired.limit;
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.message === "aborted")) {
          return { content: [{ type: "text", text: "SUBAGENT_ABORTED: cancelled while waiting for a subagent slot" }],
            details: { status: "aborted", limit }, isError: true };
        }
        throw error;
      }
      notifyActivity("subagent-acquired");
      let syncEntry: SyncAgentEntry | undefined;
      let syncTranscript: AgentTranscript | undefined;
      let syncResult: ChildResult | undefined;
      try {
        // As in a background run: the mode can be another one after the wait for a slot.
        picked = await modelInForce(agent, inherited, ctx.cwd, agentDir(), ctx.modelRegistry);
        if (picked.refusal) return startFailure(picked);
        const { choice: modelChoice, login, resolution } = picked;
        if (spawnRecorded(ctx.cwd, heldIssueId)) startSpawn(ctx.cwd, ownerSession, heldIssueId, { id: spawnId, agent: agent.name,
          description, state: "running", childSession: spawnId, items: heldItems });
        syncEntry = {
          spawnId, agent: agent.name, ownerSession,
          task: description,
          description,
          startedAt: Date.now(), state: "running",
          model: modelChoice.model, modelMode: modelChoice.mode,
          tokenState: createTokenUsageState(),
        };
        syncTranscript = createAgentTranscript({
          spawnId, agent: agent.name, task: syncEntry.task, description,
          startedAt: syncEntry.startedAt,
          ...(modelChoice.mode !== "single" ? { model: modelChoice.model, modelMode: modelChoice.mode } : {}),
        });
        retainTranscript(syncTranscript);
        syncAgents.set(spawnId, syncEntry);
        notifyAgents(ctx, ownerSession, "running");
        notifyActivity("subagent-started");
        let result = await runChild({ cwd: ctx.cwd, agentDir: agentDir(),
          sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR,
          model: modelChoice.model, login, thinking: modelChoice.thinking, registry: ctx.modelRegistry,
          agent, prompt,
          spawnId, parentSession: ownerSession, signal,
          onStart: (pid) => {
            if (syncEntry) syncEntry.pid = pid;
            notifyAgents(ctx, ownerSession, "pid");
          },
          onEvent: (event) => {
            if (!syncEntry) return;
            const transcriptChanged = syncTranscript ? applyAgentTranscriptEvent(syncTranscript, event) : false;
            const latest = latestToolFromEvent(event);
            const toolChanged = Boolean(latest && latest !== syncEntry.latestTool);
            if (toolChanged) syncEntry.latestTool = latest;
            const tokenChanged = applyTokenUsageEvent(syncEntry.tokenState, event);
            if (tokenChanged && syncTranscript) syncTranscript.tokens = totalTokenUsage(syncEntry.tokenState);
            if (transcriptChanged || toolChanged || tokenChanged) {
              notifyAgents(ctx, ownerSession, transcriptChanged ? "transcript" : toolChanged ? "tool" : "tokens");
            }
          } });
        if (result.status === "failed" && modelChoice.mode !== "single" && !modelChoice.usesSessionModel) {
          result = { ...result, error: formatAgentRunFailure(agent.name, modelChoice, result.error || result.status, resolution.modeSource) };
        }
        const savedReport = saveCompletedReport({
          cwd: ctx.cwd, ownerSession, issueId: heldIssueId, spawnId, result,
        });
        result = await checkChildReport({
          ctx, cwd: ctx.cwd, ownerSession, agentDir: agentDir(),
          sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR, agent,
          spawnId, parentSession: ownerSession,
          model: modelChoice.model, login, thinking: modelChoice.thinking, registry: ctx.modelRegistry,
          session: inherited,
          signal, firstOrder: prompt, reportPath: savedReport?.relative, result,
          transcript: syncTranscript as AgentTranscript, mode: "json",
          stepCap: agent.steps && agent.steps > 0 ? agent.steps : undefined,
          onStart: (pid) => {
            if (syncEntry) syncEntry.pid = pid;
            notifyAgents(ctx, ownerSession, "pid");
          },
          onEvent: (event) => {
            if (!syncEntry) return;
            const transcriptChanged = syncTranscript ? applyAgentTranscriptEvent(syncTranscript, event) : false;
            const latest = latestToolFromEvent(event);
            const toolChanged = Boolean(latest && latest !== syncEntry.latestTool);
            if (toolChanged) syncEntry.latestTool = latest;
            const tokenChanged = applyTokenUsageEvent(syncEntry.tokenState, event);
            if (tokenChanged && syncTranscript) syncTranscript.tokens = totalTokenUsage(syncEntry.tokenState);
            if (transcriptChanged || toolChanged || tokenChanged) {
              notifyAgents(ctx, ownerSession, transcriptChanged ? "transcript" : toolChanged ? "tool" : "tokens");
            }
          },
        });
        syncResult = result;
        finalizeAgentTranscript(syncTranscript, result);
        let syncFinishState: "returned" | "handoff" = result.status === "completed" ? "returned" : "handoff";
        let syncFinishError = result.error ?? result.partialNote;
        // Pi aborts the turn signal on an orderly shutdown (SIGTERM) before it runs session_shutdown;
        // the tool result is not delivered then, so the saved report stays for the next session.
        const turnAborted = Boolean(ctx?.signal?.aborted);
        if ((shuttingDown || shutdownSessions.has(ownerSession) || turnAborted) && savedReport) {
          syncFinishState = "handoff";
          syncFinishError = `finished report saved before shutdown: ${savedReport.relative}`;
        }
        if (spawnRecorded(ctx.cwd, heldIssueId)) finishSpawn(ctx.cwd, ownerSession, heldIssueId, spawnId,
          syncFinishState, syncFinishError, syncFinishState === "handoff" && syncFinishError ? syncFinishError : undefined);
        try { options.onResultArrived?.(ownerSession, spawnId); }
        catch { /* result-arrival bookkeeping is advisory */ }
        try { options.onResultDelivered?.(ownerSession, agent.name, result, false); }
        catch { /* result-delivery bookkeeping is advisory */ }
        return {
          content: [{ type: "text", text: formatSubagentOutput(result) + (holds && `\n\n${holds}`) }],
          details: { ...result, limit },
          isError: result.status !== "completed" && result.status !== "partial",
        };
      } finally {
        finalizeAgentTranscript(syncTranscript, syncResult);
        if (syncEntry) {
          syncAgents.delete(spawnId);
          notifyAgents(ctx, ownerSession, "finished");
        }
        if (release) {
          try {
            await release();
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            reportDegrade({ ctx, cwd: ctx.cwd, session: ownerSession, where: "subagent_slot_release",
              message: `Workforce subagent slot release degraded: ${reason}` });
          }
        }
        notifyActivity("subagent-released");
      }
    },
  });

  return { refreshAgents, agentSnapshots, listedAgentSnapshots, liveAgents, liveAgentPids,
    agentTranscript, agentTranscripts, sendAgentMessage, stopAgent, stopAllAgents };
}
