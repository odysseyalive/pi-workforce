/** One reporting path for warnings, degrades and notices.
 *
 * Warnings are always recorded in the workforce ledger with their full detail. A UI session
 * only sees a short plain notice through ctx.ui.notify, deduplicated per session. A call with
 * no context keeps its line queued for the next context. Raw stderr is written only when the
 * caller is known to be without a UI (print, JSON, or child processes). This is the only module
 * in pwf/plugin that writes to process.stderr or the console.
 */
import { ledgerDegraded } from "./ledger.ts";
import { screenLines } from "./short-text.ts";
import { LinkedFolderError } from "./state.ts";

export type ReportKind = "info" | "warning";

export interface ReportDegradeOptions {
  ctx?: any;
  cwd?: string;
  session?: string;
  where: string;
  error?: unknown;
  message?: string;
  short?: string;
  stderrLine?: string;
  /** The answer to something the user typed: shown every time, not once per session. */
  answer?: boolean;
}

export interface ReportNoticeOptions {
  ctx?: any;
  cwd?: string;
  session?: string;
  message: string;
  kind?: ReportKind;
  /** Say it once per project and session under this name. */
  once?: string;
}

interface PendingItem {
  kind: ReportKind;
  text: string;
  raw: string;
}

const pending = new Map<string, PendingItem[]>();
const seen = new Map<string, Set<string>>();
const contexts = new Map<string, any>();
let lastContext: any;
let ledgerDepth = 0;

const PLAIN_WHERE: Record<string, string> = {
  peer_show: "a peer message could not be updated",
  record_ignore: "git is not told to leave the session records out",
  asks_recovery: "the asks file could not be recovered",
  input: "the input could not be recorded",
  before_agent_start: "the turn could not be prepared",
  turn_end: "the end of the turn could not be processed",
  tool_execution_end: "a tool result could not be recorded",
  tool_result: "a tool result could not be processed",
  tool_checklist: "the work list could not be checked",
  queue_file: "the work list could not be saved",
  queue_item: "a work item could not be saved",
  handoff_model: "the model of the handoff could not be saved or selected",
  memory: "the project memory could not be read",
  memory_entries: "a project memory entry is not text and is not sent; the others are",
  memory_ledger: "the record of applied memory lines could not be used; every line is sent",
  jury_record: "the earlier turns could not be read; the juror judges without them",
  heavy: "the heavy queue is unavailable; the command runs without it",
  background_sample: "background jobs could not be checked",
  background_delivery: "a background result could not be delivered",
  subagent_slots: "the agent slots sidecar is unavailable; using the in-process queue",
  report_check: "an agent report was delivered without a report check",
  report_check_log: "a report-check record could not be written",
  subagent_report_save: "a finished agent report could not be saved",
};

function contextKey(cwd: string, session: string): string {
  return `${cwd || ""}|${session || ""}`;
}

function sessionOf(ctx: any): string {
  if (!ctx) return "";
  try {
    const manager = ctx.sessionManager;
    if (manager && typeof manager.getSessionId === "function") {
      return String(manager.getSessionId() ?? "");
    }
    if (manager && manager.id !== undefined && manager.id !== null) return String(manager.id);
  } catch {
    return "";
  }
  return "";
}

function rememberContext(ctx: any): void {
  if (!ctx || typeof ctx !== "object") return;
  const cwd = String(ctx.cwd ?? "");
  const session = sessionOf(ctx);
  contexts.set(contextKey(cwd, session), ctx);
  if (session) contexts.set(`session:${session}`, ctx);
  if (cwd) contexts.set(`cwd:${cwd}`, ctx);
  lastContext = ctx;
}

function contextFor(cwd: string, session: string): any {
  if (session) {
    const bySession = contexts.get(`session:${session}`);
    if (bySession) return bySession;
  }
  if (cwd) {
    const byCwd = contexts.get(`cwd:${cwd}`);
    if (byCwd) return byCwd;
    return undefined;
  }
  return lastContext;
}

function resolveTarget(options: { ctx?: any; cwd?: string; session?: string }): {
  ctx: any | undefined;
  cwd: string;
  session: string;
} {
  let ctx = options.ctx;
  let cwd = options.cwd ? String(options.cwd) : "";
  let session = options.session ? String(options.session) : "";
  if (ctx) {
    rememberContext(ctx);
    if (!cwd && ctx.cwd) cwd = String(ctx.cwd);
    if (!session) session = sessionOf(ctx);
  } else {
    const found = contextFor(cwd, session);
    if (found) {
      ctx = found;
      if (!cwd && found.cwd) cwd = String(found.cwd);
      if (!session) session = sessionOf(found);
    }
  }
  if (!cwd && !options.ctx) cwd = String(process.env.PI_WORKFORCE_PROJECT_DIR || "");
  if (!session && !options.ctx) session = String(process.env.PI_WORKFORCE_SESSION_ID || "");
  return { ctx: ctx ?? undefined, cwd, session };
}

export function isChildProcess(): boolean {
  const depth = Number(process.env.PI_WORKFORCE_DEPTH ?? "0");
  return Boolean(process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR) ||
    (Number.isFinite(depth) && depth > 0);
}

function hasUi(ctx: any): boolean {
  if (!ctx) return false;
  if (isChildProcess()) return false;
  return ctx.hasUI === true && typeof ctx.ui?.notify === "function";
}

function writeStderr(line: string): void {
  try {
    process.stderr.write(screenLines(line).replace(/\n+$/, "") + "\n");
  } catch {
    /* a closed stderr must never throw into the session */
  }
}

function pendingKey(cwd: string, session: string): string {
  return cwd || session ? contextKey(cwd, session) : contextKey("", "");
}

function identityKey(cwd: string, session: string): string {
  if (cwd && session) return contextKey(cwd, session);
  if (session) return `session:${session}`;
  if (cwd) return `cwd:${cwd}`;
  return "";
}

function queueItem(key: string, item: PendingItem): void {
  const list = pending.get(key) ?? [];
  if (list.length >= 100) list.shift();
  list.push(item);
  pending.set(key, list);
}

function deliver(ctx: any, item: PendingItem): void {
  if (!ctx) {
    queueItem(contextKey("", ""), item);
    return;
  }
  if (hasUi(ctx)) {
    try {
      ctx.ui.notify(screenLines(item.text), item.kind);
    } catch {
      /* a failing notify must not fall back to raw terminal output */
    }
    return;
  }
  writeStderr(item.raw);
}

function flushFor(ctx: any, cwd: string, session: string): void {
  const keys = new Set<string>();
  keys.add(contextKey(cwd, session));
  keys.add(contextKey(cwd, ""));
  keys.add(contextKey("", session));
  keys.add(contextKey("", ""));
  for (const key of keys) {
    const list = pending.get(key);
    if (!list || !list.length) continue;
    pending.delete(key);
    for (const item of list) deliver(ctx, item);
  }
}

/** Remember the active context and deliver anything queued while no context was available. */
export function bindReportContext(ctx: any): void {
  if (!ctx) return;
  rememberContext(ctx);
  const cwd = String(ctx.cwd ?? "");
  const session = sessionOf(ctx);
  flushFor(ctx, cwd, session);
}

/** The last known context, for helper modules that run inside a session event. */
export function currentReportContext(): any {
  return lastContext;
}

export function resetReportState(): void {
  pending.clear();
  seen.clear();
  contexts.clear();
  lastContext = undefined;
  ledgerDepth = 0;
}

function duplicate(identity: string, key: string): boolean {
  if (!identity) return false;
  let set = seen.get(identity);
  if (!set) {
    set = new Set<string>();
    seen.set(identity, set);
  }
  if (set.has(key)) return true;
  set.add(key);
  if (set.size > 500) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
  return false;
}

function plainWarning(where: string, message: string, inLedger: boolean): string {
  const normalized = String(where || "").replace(/[_:.]+/g, " ").replace(/\s+/g, " ").trim();
  const phrase = PLAIN_WHERE[where] ||
    (normalized ? `${normalized} needs attention` : "something went wrong");
  const text = `Workforce warning: ${phrase}${inLedger ? ". Details are in the ledger." : `: ${message}`}`;
  return text.length <= 200 ? text : text.slice(0, 197) + "...";
}

/** Record a warning/degrade in the ledger and show it once per session, short and plain. */
export function reportDegrade(options: ReportDegradeOptions): void {
  if (options.error instanceof LinkedFolderError && !options.answer) return; // tellLinkedFolder said it
  const { ctx, cwd, session } = resolveTarget(options);
  const where = String(options.where || "workforce").trim() || "workforce";
  const message = options.message !== undefined
    ? String(options.message)
    : options.error instanceof Error
      ? options.error.message
      : String(options.error ?? "");
  let inLedger = true;
  if (cwd && session && ledgerDepth === 0) {
    ledgerDepth += 1;
    try {
      ledgerDegraded(cwd, session, where, message);
    } catch (error) {
      /* fail open: reporting must never block the session */
      inLedger = !(error instanceof LinkedFolderError);
    } finally {
      ledgerDepth -= 1;
    }
  }
  const identity = identityKey(cwd, session);
  const dedupeKey = `${where}\n${message}`;
  if (duplicate(identity, dedupeKey) && !options.answer) return;
  const item: PendingItem = {
    kind: "warning",
    text: options.short ? String(options.short) : plainWarning(where, message, inLedger),
    raw: options.stderrLine ? String(options.stderrLine) : `Workforce degraded at ${where}: ${message}`,
  };
  if (!ctx) {
    queueItem(pendingKey(cwd, session), item);
    return;
  }
  deliver(ctx, item);
}

/** Deliver a normal notice through the same UI/queue/stderr path; shown each time unless `once` is set. */
export function reportNotice(options: ReportNoticeOptions): void {
  const { ctx, cwd, session } = resolveTarget(options);
  const message = String(options.message ?? "");
  if (!message) return;
  if (options.once && duplicate(identityKey(cwd, session), options.once)) return;
  const item: PendingItem = {
    kind: options.kind === "warning" ? "warning" : "info",
    text: message,
    raw: message,
  };
  if (!ctx) {
    queueItem(pendingKey(cwd, session), item);
    return;
  }
  deliver(ctx, item);
}
