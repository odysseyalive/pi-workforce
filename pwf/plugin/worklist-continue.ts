/** OpenCode Workforce work-list continuation semantics plus the transitional Pi wrapper. */
import type { AskFile } from "./asks.ts";

export const MAX_CONTINUES = 25;
export const FINISHED = ["done", "complete", "completed", "closed", "fixed", "shipped",
  "answered", "dropped", "withdrawn", "cancelled", "canceled", "n/a", "not needed",
  "superseded"];

export interface WorklistRow {
  ask?: string;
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
    ["standing", "blocked"].indexOf(String(item.status || "").trim().toLowerCase()) === -1);
}

export const HANDOFF = new RegExp(
  "\\?|\\byour call\\b|\\bunless you\\b|\\bsay the word\\b|\\blet me know\\b|\\bwant me to\\b" +
  "|\\bwhich (?:one|way)\\b|\\bdo you want\\b|\\bshould i\\b", "i");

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
  phase?: "plan" | "work";
  reason?: string;
}

/** Direct port of opencode-workforce shouldContinue; wording is part of the behavior. */
export function shouldContinue(options: ContinuationOptions): SourceContinuation {
  const opts = options || {};
  if (opts.enabled === false) return { continue: false };
  const rows = openRows(opts.issue);
  if (!rows.length) return { continue: false };
  if (HANDOFF.test(String(opts.reply || "").slice(-400))) return { continue: false };
  const cap = Number(opts.cap) > 0 ? Number(opts.cap) : MAX_CONTINUES;
  const names = rows.map((item) => String(item.ask));
  if (Number(opts.done || 0) >= cap) {
    return {
      continue: true,
      choice: true,
      rows: names,
      reason: "The work list still has " + names.length + " open item(s): " +
        names.join("; ") + ". The continuation cap for this message is reached, so present " +
        "the user with the choice now: continue with the list, or stop. Do not start another " +
        "row in this turn.",
    };
  }
  const runningNote = Number(opts.running) > 0
    ? " A child is still running: name the dependency if this row needs it." : "";
  const row = names[0];
  if (String(opts.planned || "") !== row) {
    return {
      continue: true,
      rows: names,
      row,
      phase: "plan",
      reason: "The work list has " + names.length + " open item(s). PLAN THIS ASK AND DO " +
        "NOT WORK IT YET: in one line, say in plain words what the user asked for (" + row +
        ") and what you are about to do for it, then stop. No promise opener and no work " +
        "this turn: the gate and jury read this reply at the turn end and can redirect it " +
        "before the work begins." + runningNote,
    };
  }
  return {
    continue: true,
    rows: names,
    row,
    phase: "work",
    reason: "The ask you planned is: " + row + ". Do it now, then say what came back and " +
      "update its status in the checklist. Do not start a second ask in this turn: the next " +
      "ask is planned in the next message, so each one is judged before the one after it " +
      "starts. If this ask cannot finish, mark it standing, or present the user with the " +
      "choice." + runningNote,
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
  return { issue, phase: "plan", planned: "", count: 0, cap, questionStop: false, choiceSent: false };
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
