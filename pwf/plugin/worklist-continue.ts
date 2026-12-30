/** OpenCode Workforce work-list continuation semantics plus the transitional Pi wrapper. */
import type { AskFile } from "./asks.ts";
import { HOLD_LINE, isUserHeld } from "./checklist.ts";
import { HEAD, rowKey, type QueueRow } from "./queue.ts";
import { modelRowName } from "./short-text.ts";

export const MAX_CONTINUES = 25;
export const FINISHED = ["done", "complete", "completed", "closed", "fixed", "shipped",
  "answered", "dropped", "withdrawn", "cancelled", "canceled", "n/a", "not needed",
  "superseded"];

export interface WorklistRow {
  ask?: string;
  short?: string;
  status?: string;
  channel?: string;
  fallback?: boolean;
  [key: string]: unknown;
}
export interface WorklistIssue { items?: WorklistRow[] }

export function itemDone(item: WorklistRow | null | undefined): boolean {
  const word = String(item?.status || "").trim().toLowerCase().replace(/\.+$/, "");
  return FINISHED.indexOf(word) !== -1;
}

export function openRows(issue: WorklistIssue | null | undefined): WorklistRow[] {
  const items = issue && Array.isArray(issue.items) ? issue.items : [];
  return items.filter((item) => item && !item.channel && item.fallback !== true &&
    typeof item.ask === "string" && item.ask.trim() && !itemDone(item) &&
    String(item.status || "").trim().toLowerCase() !== "tracked" &&
    !isUserHeld(item) &&
    ["standing", "blocked", "waiting"].indexOf(
      String(item.status || "").trim().toLowerCase()) === -1);
}

export const HANDOFF = new RegExp(
  "\\byour call\\b|\\bunless you\\b|\\bsay the word\\b|\\blet me know\\b|\\bwant me to\\b" +
  "|\\bwhich (?:one|way)\\b|\\bdo you want\\b|\\bshould i\\b", "i");

const CLOSING_QUESTION = /\?[\s*_`)\]]*$/;
const FENCED_CODE = /```[\s\S]*?```/g;
const INLINE_CODE = /`[^`\n]*`/g;
const QUOTED = /"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g;
const SENTENCE = /(?<=[.!?:])\s+|\n+/;

function blank(match: string): string { return " ".repeat(match.length); }

/** Blank code and quoted spans so a question inside them is not the reply asking one. */
export function maskProse(reply: string): string {
  return String(reply || "")
    .replace(FENCED_CODE, blank)
    .replace(INLINE_CODE, blank)
    .replace(QUOTED, blank);
}

/** The reply's last sentence, with code and quotes removed. */
export function closingSentence(reply: string): string {
  const sentences = maskProse(reply).split(SENTENCE).map((line) => line.trim()).filter(Boolean);
  return sentences.length ? sentences[sentences.length - 1] : "";
}

/** A question mark stops only at the very end; phrases stop only in the closing sentence. */
export function isHandoff(reply: string): boolean {
  const closing = closingSentence(reply);
  return CLOSING_QUESTION.test(closing) || HANDOFF.test(closing);
}

/** The turn that a go of the user follows. */
export interface LastTurn {
  /** What he typed for it. */
  typed: string;
  /** All that it said to him, without the printed list. */
  said: string;
  /** What its go can be about besides held work: a question in prose, or work that was cut off. */
  left?: "asked" | "cut";
  /** The sentences of its replies that speak of a go. */
  invites: string[];
}

/** Read from the session's branch, so it holds after a reload and after /tree. A question anywhere in
 * a finished reply counts: one that is taken for a question wrongly costs him a second go, one that is
 * missed starts work he told us to hold. `streaming`: the turn still runs, and this is what the reply
 * that is not in the branch yet has said so far. */
export function lastTurn(branch: any[], typedByUser: (text: string) => boolean, streaming?: string): LastTurn {
  const messages = branch.filter((entry) => entry?.type === "message").map((entry) => entry.message)
    .filter((message) => ["user", "assistant", "toolResult"].includes(message?.role));
  const text = (message: any): string => typeof message?.content === "string" ? message.content
    : (Array.isArray(message?.content) ? message.content : []).map((part: any) => part?.text ?? "").join("\n");
  let start = messages.length - 1;
  while (start >= 0 && !(messages[start].role === "user" && typedByUser(text(messages[start])))) start -= 1;
  if (streaming !== undefined) messages.push({ role: "assistant", content: streaming });
  if (start < 0) return { typed: "", said: "", invites: [] };
  const turn = messages.slice(start);
  const ended = (message: any) => message.role === "assistant" && (message.stopReason ?? "stop") === "stop";
  // The list that the reply starts with can hold a request that is a question.
  const prose = (keep: (message: any) => boolean) => turn.filter(keep)
    .map((message) => text(message).replace(/^.*WORK LIST {2}.*(?:\n(?: {2,}[a-z][^?\n]*? {2}|STILL OPEN FROM ).*)*/gm, ""));
  const spoken = (message: any) => message.role === "assistant";
  const replies = prose(streaming === undefined ? ended : spoken);
  const cut = streaming === undefined && !ended(messages[messages.length - 1]) ||
    turn.some((message) => message.stopReason === "aborted");
  const asked = replies.some((reply) => isHandoff(reply) || /[?\uff1f](?=[\s*_`)\]]|$)/.test(maskProse(reply)));
  // "go" in quotes or code is the word he is asked for.
  const invites = replies.flatMap((reply) => maskProse(reply.replace(/["\u201c'`*_]{1,3}(go(?: ahead| on)?)["\u201d'`*_]{1,3}/gi, "$1"))
    .split(/(?<=[.!])\s+|\n+/)).filter((sentence) => /\bgo\b/i.test(sentence));
  return { typed: text(messages[start]), said: prose(spoken).join("\n"), invites,
    ...(cut ? { left: "cut" as const } : asked ? { left: "asked" as const } : {}) };
}

export function effectiveIssue(issue: WorklistIssue, file?: WorklistIssue | null): WorklistIssue {
  if (file && Array.isArray(file.items) && file.items.length) return { items: file.items };
  return issue;
}

function sameAsk(left: unknown, right: unknown): boolean {
  const norm = (value: unknown) => String(value || "").replace(/\s+/g, " ").trim();
  return Boolean(norm(left)) && norm(left) === norm(right);
}

export function liveItems(file: WorklistIssue | null | undefined,
  issue: WorklistIssue | null | undefined): WorklistRow[] {
  const rows = file && Array.isArray(file.items) ? file.items : [];
  const record = issue && Array.isArray(issue.items) ? issue.items : [];
  return rows.map((row) => {
    const match = record.find((item) => item && sameAsk(item.ask, row.ask));
    if (!match || !itemDone(match)) return row;
    return { ...row, status: match.status };
  });
}

export interface ContinuationOptions {
  issue?: WorklistIssue | null;
  reply?: string;
  enabled?: boolean;
  running?: number;
  planned?: string;
  done?: number;
  cap?: number;
}
export interface SourceContinuation {
  continue: boolean;
  choice?: boolean;
  rows?: string[];
  row?: string;
  phase?: "plan" | "work" | "settle";
  reason?: string;
  batch?: any[];
  item?: any;
}

function namedRows(rows: any[]): string {
  const more = rows.length - HEAD;
  return rows.slice(0, HEAD).join("; ") + (more > 0 ? "; and " + more + " more" : "");
}

/** Direct port of opencode-workforce shouldContinue; wording is part of the behavior. */
export function shouldContinue(options: ContinuationOptions & any): SourceContinuation {
  const opts = options || {};
  if (opts.enabled === false) return { continue: false };
  if (Array.isArray(opts.rows)) {
    const original = opts.rows as QueueRow[];
    const queue = original.filter((row) => !isUserHeld(row.item && typeof row.item === "object" ? row.item : row));
    if (!queue.length && !opts.stuck) return { continue: false };
    // `unasked`: this turn does not end before the session was asked about a hold.
    if (isHandoff(String(opts.reply || "")) && !opts.unasked) return { continue: false };
    const cap = Number(opts.cap) > 0 ? Number(opts.cap) : MAX_CONTINUES;
    const fullNames = queue.map((item) => String(item.ask));
    const names = queue.map((item) => modelRowName(item));
    const left = Number(opts.left) || fullNames.length;
    if (Number(opts.done || 0) >= cap || opts.stuck) {
      const waiting = (opts.waiting || []).map((item: any) =>
        typeof item === "string" ? item : modelRowName(item));
      return {
        continue: true, choice: true, rows: fullNames,
        reason: "The work list still has " + left + " open item(s)" +
          (names.length ? ": " + namedRows(names) : "") + ". " +
          "The continuation cap for this message is reached" +
          (opts.stuck ? " (and the last two rounds moved none of them)" : "") +
          ", so say what stands in the way and present " +
          "the user with the choice now: continue with the list, or stop, and say how many are " +
          "left. Do not start another row in this turn." + (waiting.length
            ? " These wait on the user or are blocked; put the choices among them to the user too: " +
              namedRows(waiting) + "." : ""),
      };
    }
    const mark = opts.mark || (() => "");
    if (queue[0].untouched || (queue[0].item?.fallback === true && queue[0].status !== "tracked")) {
      const request = String(opts.resumePrompt || queue[0].ask || "");
      return {
        continue: true, rows: fullNames, item: queue[0], row: queue[0].ask, phase: "work",
        reason: queue[0].item?.freed
          ? "The user has freed your earlier request: " + request + ". Write its items and do it."
          : "Your earlier request has no status yet: " + request + "." + HOLD_LINE +
            " If not, write its items and do it, or mark it done or answered if it is; if you asked him " +
            "something, mark it \"waiting: user\".",
      };
    }
    if (queue[0].status === "tracked") {
      const shown = opts.shown || (() => true);
      const batch = queue.filter((row, at) => row.status === "tracked" && (!at || shown(row)))
        .slice(0, HEAD);
      return {
        continue: true, rows: fullNames, batch, phase: "settle",
        reason: "These earlier messages from the user have no status. For each: mark it done or " +
          "answered if it was, do it now if it is small, or give it the status \"open\" if it still " +
          "needs work.\n" + batch.map((row) => "- " + modelRowName(row) + mark(row)).join("\n"),
      };
    }
    const runningNote = Number(opts.running) > 0
      ? " A child is still running: name the dependency if this row needs it." : "";
    const row = fullNames[0];
    const rowName = names[0] || modelRowName(queue[0]);
    if (String(opts.planned || "") !== row) {
      return {
        continue: true, rows: fullNames, item: queue[0], row, phase: "plan",
        reason: "The work list has " + left + " open item(s). PLAN THIS ASK AND DO " +
          "NOT WORK IT YET: in one line, say in plain words what the user asked for (" + rowName +
          ") and what you are about to do for it, then stop. No promise opener and no work " +
          "this turn: the gate and jury read this reply at the turn end and can redirect it " +
          "before the work begins." +
          runningNote,
      };
    }
    return {
      continue: true, rows: fullNames, item: queue[0], row, phase: "work",
      reason: "The ask you planned is: " + rowName + ". Do it now, then say what came back and " +
        "update its status in the checklist" + mark(queue[0]) + ". Do not start a second ask in this turn: the next " +
        "ask is planned in the next message, so each one is judged before the one after it " +
        "starts. If this ask cannot finish, mark it blocked with why only when the user or the " +
        "outside world must settle it; a row waiting on our own running agent stays open or " +
        "waiting with waitingOn and resumes when the result arrives, or present the user with the " +
        "choice." + runningNote,
    };
  }
  const rows = openRows(opts.issue);
  if (!rows.length) return { continue: false };
  if (isHandoff(String(opts.reply || ""))) return { continue: false };
  const cap = Number(opts.cap) > 0 ? Number(opts.cap) : MAX_CONTINUES;
  const fullNames = rows.map((item) => String(item.ask));
  const names = rows.map((item) => modelRowName(item));
  if (Number(opts.done || 0) >= cap) {
    return {
      continue: true,
      choice: true,
      rows: fullNames,
      reason: "The work list still has " + names.length + " open item(s): " +
        names.join("; ") + ". The continuation cap for this message is reached, so present " +
        "the user with the choice now: continue with the list, or stop. Do not start another " +
        "row in this turn.",
    };
  }
  const runningNote = Number(opts.running) > 0
    ? " A child is still running: name the dependency if this row needs it." : "";
  const row = fullNames[0];
  const rowName = names[0] || modelRowName(rows[0]);
  if (String(opts.planned || "") !== row) {
    return {
      continue: true,
      rows: fullNames,
      row,
      phase: "plan",
      reason: "The work list has " + names.length + " open item(s). PLAN THIS ASK AND DO " +
        "NOT WORK IT YET: in one line, say in plain words what the user asked for (" + rowName +
        ") and what you are about to do for it, then stop. No promise opener and no work " +
        "this turn: the gate and jury read this reply at the turn end and can redirect it " +
        "before the work begins." +
        runningNote,
    };
  }
  return {
    continue: true,
    rows: fullNames,
    row,
    phase: "work",
    reason: "The ask you planned is: " + rowName + ". Do it now, then say what came back and " +
      "update its status in the checklist. Do not start a second ask in this turn: the next " +
      "ask is planned in the next message, so each one is judged before the one after it " +
      "starts. If this ask cannot finish, mark it standing, or present the user with the " +
      "choice. Mark a row blocked only when the user or the outside world must settle it; a row " +
      "waiting on our own running agent stays open or waiting with waitingOn." + runningNote,
  };
}

export const WORKLIST_LOOP_CAP = MAX_CONTINUES;
export type LoopPhase = "plan" | "work";

export interface LoopState {
  issue: string;
  phase: LoopPhase;
  planned: string;
  count: number;
  cap: number;
  questionStop: boolean;
  choiceSent: boolean;
  prompt?: string;
  worked?: { key: string; before: string } | null;
  still?: number;
  passed?: string[];
  blockedHandled?: string[];
  passedHandled?: string[];
  /** What this loop has seen of the list, and whether a result arrived since the last hand-out. */
  seen?: Set<string>;
  result?: boolean;
  /** Released rows this message's jurors failed to judge. */
  unjudged?: number;
}

export interface LoopDecision {
  action: "continue" | "stop";
  content?: string;
  reason?: "complete" | "cap" | "question";
  choice?: boolean;
  row?: string;
  phase?: LoopPhase;
}

export function initialLoopState(issue: string, cap = WORKLIST_LOOP_CAP): LoopState {
  if (!Number.isInteger(cap) || cap < 1 || cap > WORKLIST_LOOP_CAP) throw new Error("loop cap must be 1..25");
  return { issue, phase: "plan", planned: "", count: 0, cap, questionStop: false, choiceSent: false,
    prompt: "", worked: null, still: 0, passed: [], blockedHandled: [], passedHandled: [] };
}

const WAITS = ["blocked", "waiting", "waiting: user", "held"];

/** True when the list shows something this loop has not seen: a new row, a row that is gone because
 * it is finished, or a row in a new status. A status that flips back, and a wait, are no news. */
export function listNews(state: LoopState, rows: QueueRow[]): boolean {
  const seen = state.seen ?? (state.seen = new Set());
  const before = seen.size;
  const keys = new Set(rows.map(rowKey));
  for (const row of rows) {
    seen.add("row\n" + rowKey(row));
    if (!WAITS.includes(row.status)) seen.add(row.status + "\n" + rowKey(row));
  }
  for (const entry of [...seen]) {
    if (entry.startsWith("row\n") && !keys.has(entry.slice(4))) seen.add("gone\n" + entry.slice(4));
  }
  return seen.size > before;
}

/** Host-state adapter around the source shouldContinue mechanism. */
export function nextLoopStep(state: LoopState, asks: AskFile, reply = "", running = 0): LoopDecision {
  if (state.questionStop) return { action: "stop", reason: "question" };
  const next = shouldContinue({ issue: asks, reply, running, planned: state.planned,
    done: state.count, cap: state.cap });
  if (!next.continue) return { action: "stop", reason: "complete" };
  // The choice is offered once: a reply that ignores it must not keep the session running.
  if (next.choice && state.choiceSent) return { action: "stop", reason: "cap" };
  state.count += 1;
  if (next.choice) {
    state.choiceSent = true;
    return { action: "continue", content: next.reason, reason: "cap", choice: true };
  }
  state.phase = next.phase!;
  if (next.phase === "plan") state.planned = next.row!;
  return { action: "continue", content: next.reason, row: next.row, phase: next.phase };
}
