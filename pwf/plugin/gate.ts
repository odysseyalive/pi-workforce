/**
 * One-shot channel-debt gate. Ported from opencode-workforce/owf/plugin/gate.js.
 * Continuation carrier facts were revalidated before this enforcement mechanism: P05.TURN_END
 * and P05.LOOP_GUARD. Tool success accounting cites P04.MUTATE/P04.BLOCK.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Sense, toolSources } from "./classify.ts";
import { appendUnused } from "./instruments.ts";
import { type ChannelSnapshot, ledgerGate } from "./ledger.ts";
import { blockerScope, normalizeBlocker } from "./seating.ts";
export { blockerScope } from "./seating.ts";
import { appendOwnedJsonl, paths, readBytesNoFollow, safeId, sha256, utcNow, withStateLock } from "./state.ts";

export const GATE_FACTS = ["P04.MUTATE", "P04.BLOCK", "P05.TURN_END", "P05.LOOP_GUARD"] as const;
export type GateAction = "none" | "continue" | "complete" | "incomplete" | "degraded";

export const SENSE_HOW: Record<string, string> = {
  sight: "read the file itself",
  hearing:
    "read the record that decided it (git log, the project's changelog or decision notes), " +
    "or ask a source outside this turn's own reasoning",
  touch: "run it and read what came back, rather than reading a description of it",
  taste: "enumerate the set (glob, find, ls, grep -l) before saying what is in it or missing from it",
};

export interface GateKind { kind: string; sense: string; juryOnly?: boolean; seatOnly?: boolean; carried?: string | boolean }
export interface GateAsk {
  injected?: boolean;
  kinds?: GateKind[];
  senses?: string[];
  carried?: { senses?: string[]; issues?: any[]; hits?: any[]; seatOnly?: boolean };
  seatOnly?: boolean;
  blocker?: string;
  blockerScope?: "outside" | "project";
  trigger?: "ask" | "reply" | "stuck" | string;
  noWebTool?: boolean;
}

export function blockingSenses(ask: GateAsk | null | undefined): string[] {
  if (!ask || ask.injected) return [];
  const out: string[] = [];
  for (const hit of ask.kinds ?? []) {
    if (hit.juryOnly || hit.seatOnly || hit.carried) continue;
    if (hit.sense && !out.includes(hit.sense)) out.push(hit.sense);
  }
  return out;
}

export interface GateUnused {
  agents?: string[];
  skills?: string[];
  sources?: string[];
  skillsInstalled?: number;
  skillsFitting?: number;
  webAgents?: string[];
  agentTools?: Record<string, string[] | boolean>;
  failedSearchError?: string;
}

// W4/W5e: order unused sources by the blocker's scope. Never name a source the turn already
// used or that this machine does not have. For outside blockers, search comes first, then the
// page reader for what it finds; the researcher is only the fallback when no web search is
// available, and the advisor agents are never named in blocker/widen order text.
const SOURCE_ORDER_OUTSIDE = ["web_search", "web_fetch", "researcher"];
const SOURCE_ORDER_PROJECT = ["git_log", "record"];
const AGENT_SOURCES = new Set(["researcher"]);
const SOURCE_ACTION: Record<string, string> = {
  web_search: "web_search (web search)",
  web_fetch: "web_fetch (the web page reader)",
  researcher: "the researcher agent",
  git_log: "git log (git_log)",
  record: "the project notes (changes, decisions)",
};
const PROJECT_NOTES = "the project notes (changes, decisions)";
function agentHasWebTool(unused: GateUnused, agent: string): boolean {
  if (Array.isArray(unused.webAgents) && unused.webAgents.indexOf(agent) !== -1) return true;
  const raw = unused.agentTools && typeof unused.agentTools === "object"
    ? (unused.agentTools as any)[agent] : undefined;
  if (raw === true) return true;
  const tools = Array.isArray(raw) ? raw : [];
  return tools.some((tool) => toolSources(String(tool), {}).some((source) =>
    source.source === "web_search" || source.source === "web_fetch"));
}
export function blockerSourceNames(blocker: string, unused?: GateUnused,
  scope?: "outside" | "project"): string[] {
  if (!unused || !Array.isArray(unused.sources)) return [];
  const available = new Set(unused.sources);
  const agents = new Set(Array.isArray(unused.agents) ? unused.agents : []);
  const outside = (scope || blockerScope(blocker)) !== "project";
  const failed = typeof unused.failedSearchError === "string" && Boolean(unused.failedSearchError.trim());
  const out: string[] = [];
  if (outside && failed) {
    // A failed search is already spent; prefer the page reader when present. Never fall
    // back to the researcher here: it has the same search tool or none.
    if (available.has("web_fetch")) out.push(SOURCE_ACTION.web_fetch);
    return out;
  }
  const order = outside ? SOURCE_ORDER_OUTSIDE : SOURCE_ORDER_PROJECT;
  for (const source of order) {
    if (!available.has(source)) continue;
    if (outside && source === "researcher") {
      if (available.has("web_search")) continue;
      if (!agentHasWebTool(unused, source)) continue;
    }
    if (AGENT_SOURCES.has(source) && !agents.has(source)) continue;
    const label = SOURCE_ACTION[source];
    if (label) out.push(label);
  }
  return out;
}

export function reasonFor(missing: string[], ask: GateAsk, unused?: GateUnused, counts?: unknown): string {
  const kinds = (ask?.kinds ?? []).map((hit) => hit.kind);
  const channels = missing.map((sense) => `${sense} (${SENSE_HOW[sense] || "open it"})`);
  let text: string;
  if (ask?.blocker) {
    const blocker = String(ask.blocker).replace(/\s+/g, " ").trim();
    const quoted = JSON.stringify(blocker.length > 240 ? blocker.slice(0, 237) + "..." : blocker);
    const scope = ask.blockerScope || blockerScope(blocker);
    const named = blockerSourceNames(blocker, unused, scope);
    const failedError = typeof unused?.failedSearchError === "string"
      ? String(unused.failedSearchError).split(/\r?\n/).map((line) => line.trim()).find(Boolean) || ""
      : "";
    const askTriggered = ask.trigger === "ask";
    let targets = named.join(", then ");
    if (scope === "project" && named.length &&
        !named.some((name) => name.indexOf("project notes") !== -1) &&
        named.some((name) => name.indexOf("git log") !== -1)) {
      targets = targets + ", and " + PROJECT_NOTES;
    }
    let action: string;
    let searchNote = "";
    if (scope === "outside" && failedError) {
      const failed = "The web search failed with " + JSON.stringify(failedError) + ". ";
      if (named.length) {
        action = failed + "Open " + targets + " now. ";
      } else {
        action = failed + "Try once more with other words; if it fails again, " +
          "say so in the answer and stop. ";
      }
    } else if (ask?.noWebTool && scope === "outside") {
      action = "You have no web tool. Say in your report which outside question is " +
        "open and what you checked, so that it can be looked up. ";
    } else {
      action = named.length
        ? "Open " + targets + " now. "
        : "Open an unused source for this row now. ";
      const hasWebSearch = named.some((name) => name.indexOf("web_search") !== -1);
      const hasWebFetch = named.some((name) => name.indexOf("web_fetch") !== -1);
      searchNote = scope === "outside" && hasWebSearch
        ? (hasWebFetch
          ? "Search the web first, then open the page reader for what it finds. "
          : "Search the web first. ")
        : "";
    }
    const opening = askTriggered
      ? "This job asks for the cause of something outside the project, and no web source " +
        "was opened for it. "
      : "You reported a blocker: " + quoted + ". It says something cannot be done, " +
        "tested, found or explained, or the cause is unknown, and no hearing source was " +
        "opened for this row. ";
    text = "A widen check, not a new request. " + opening + action + searchNote +
      "After you check, say what you searched and what it showed, then answer. " +
      "This is the only continuation for this turn.";
    return text;
  }
  text = "A gate check, not a new request. The ask was tagged " +
    (kinds.length ? kinds.join(", ") : "with a docket") +
    ", which is closed by " + channels.join(" and ") +
    ". This turn recorded none of that. Before you finish, open the channel, or state in " +
    "one line why it does not apply. This is the only continuation for this turn.";
  return appendUnused(text, unused, counts);
}

export interface DecideInput {
  ask?: GateAsk | null;
  counts?: Record<string, number> | ChannelSnapshot | null;
  continuation?: boolean;
  enabled?: boolean;
  unused?: GateUnused;
}
export interface DecideResult { block: boolean; missing: string[]; reason?: string }

function countOf(counts: any, sense: string): number {
  if (!counts) return 0;
  const value = counts[sense];
  if (typeof value === "number") return value;
  if (value && typeof value === "object") return Number(value.successes ?? value.attempts ?? 0) || 0;
  return 0;
}

export function decide(input: DecideInput): DecideResult {
  const { ask, counts, continuation, enabled, unused } = input || {};
  if (enabled === false || continuation) return { block: false, missing: [] };
  const missing = blockingSenses(ask).filter((sense) => countOf(counts, sense) <= 0);
  if (!missing.length) return { block: false, missing: [] };
  return { block: true, missing, reason: reasonFor(missing, ask || {}, unused, counts) };
}

// W4: persist the once-per issue+row hash+normalized blocker widening fire under an owned
// lock. The key hashes the row and normalized blocker; no reply prose is stored.
export function widenFireKey(kind: string, issueId: string, rowAsk: string, blocker: string): string {
  const rowHash = sha256(String(rowAsk ?? "")).slice(0, 16);
  const blockerHash = sha256(normalizeBlocker(blocker)).slice(0, 16);
  return [kind || "stuck", issueId || "", rowHash, blockerHash].join("|");
}

export function claimWidenFire(cwd: string, sessionId: string, issueId: string, rowAsk: string,
  blocker: string, kind = "stuck"): boolean {
  const key = widenFireKey(kind, issueId, rowAsk, blocker);
  const target = join(paths(cwd).widen, `${safeId(sessionId)}.jsonl`);
  return withStateLock(cwd, () => {
    if (existsSync(target)) {
      const text = readBytesNoFollow(target).toString("utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          if (JSON.parse(line).key === key) return false;
        } catch { /* a damaged line does not hide a live key */ }
      }
    }
    const rowHash = sha256(String(rowAsk ?? "")).slice(0, 16);
    const blockerHash = sha256(normalizeBlocker(blocker)).slice(0, 16);
    appendOwnedJsonl(cwd, target, {
      version: 1, key, kind: kind || "stuck", issue: issueId || "",
      rowHash, blockerHash, timestamp: utcNow(),
    }, "pwf/plugin/gate.ts:claimWidenFire");
    return true;
  });
}

const PLAN_STOP = new Set(["the", "and", "for", "that", "this", "with", "from", "into",
  "not", "are", "its", "all", "you", "your", "row", "work", "user", "asked", "make", "right",
  "away", "ordinary"]);

export function planCheck(plan: string, row: string): string {
  const text = String(plan || "").trim();
  if (!text) return "";
  const tokens: string[] = [];
  for (const word of String(row || "").toLowerCase().match(/[a-z0-9_]{3,}/g) || []) {
    if (!PLAN_STOP.has(word) && !tokens.includes(word)) tokens.push(word);
  }
  const body = text.toLowerCase();
  const named = tokens.filter((word) => body.includes(word));
  if (!tokens.length || named.length < Math.min(2, tokens.length)) {
    return "The plan turn did not name the ask it was given: " + row + ". Name that ask and " +
      "say what you are about to do for it, in one line.";
  }
  const VERB = /\b(add|audit|build|change|check|close|fix|land|make|move|open|port|read|remove|rename|repair|replace|run|test|update|verify|wire|write)\b/i;
  if (!VERB.test(text)) {
    return "The plan turn named the ask but not what it will do for it: " + row + ". Say what " +
      "you are about to do for it, in one line.";
  }
  return "";
}

export function gateLine(record: any): string {
  if (!record || typeof record !== "object") return "Gate: clean, no channel missing.";
  const turn = record.turn === undefined || record.turn === null ? "?" : String(record.turn);
  const source = String(record.source || "gate");
  const missing = Array.isArray(record.missing) ? record.missing.filter(Boolean) : [];
  if (source === "gate") return "Gate (turn " + turn + "): blocked on " + (missing.join(", ") || "an unopened channel") + ".";
  if (source === "plan") return "Gate (turn " + turn + "): the plan did not name the ask, so it was re-planned.";
  if (source === "asks") return "Gate (turn " + turn + "): the ASKS line fired.";
  if (source === "promise") return "Gate (turn " + turn + "): the reply promised work and ended.";
  if (source === "jury") return "Gate (turn " + turn + "): the jury sent the continuation.";
  if (source === "worklist") return "Gate (turn " + turn + "): the work list continued an ask.";
  return "Gate (turn " + turn + "): " + source + " continuation.";
}

const BACKGROUND_PID = /^\s*PID: (\d+)\s*$/m;
function pidAlive(pid: number): boolean {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return false;
  try { process.kill(id, 0); return true; } catch (error: any) { return Boolean(error && error.code === "EPERM"); }
}
function backgroundPid(state: any): string | null {
  const metadata = state?.metadata || {};
  if (Number.isInteger(metadata.pid) && metadata.pid > 0) return String(metadata.pid);
  const output = String(state?.output || "");
  const hit = BACKGROUND_PID.exec(output);
  if (hit) return hit[1];
  for (const piece of Array.isArray(state?.content) ? state.content : []) {
    if (!piece || typeof piece.text !== "string") continue;
    const match = BACKGROUND_PID.exec(piece.text);
    if (match) return match[1];
  }
  return null;
}
export function waitingOnParts(messages: any[] | null | undefined): boolean {
  for (const message of messages || []) {
    for (const part of message?.content || []) {
      if (!part || part.type !== "tool") continue;
      if (part.name === "subagent" || part.name === "task") {
        if (part.state && part.state.status === "running") return true;
        continue;
      }
      if (part.name !== "shell" && part.name !== "bash") continue;
      const pid = backgroundPid(part.state);
      if (pid && pidAlive(Number(pid))) return true;
    }
  }
  return false;
}

// Transitional Pi wrappers kept for existing state/tests; the source gate uses decide().
export function claimsClosure(reply: string): boolean {
  const text = reply.trim();
  if (!text) return false;
  if (/(?:\bnot\b|\bnever\b|\bcan(?:not|'t)\b|\bcould(?:not|n't)\b|\bunable\b|\bfailed\s+to\b)[^.!\n]{0,60}\b(?:done|complete|completed|finished|fixed|implemented|verified|validated|answered|resolved)\b/i.test(text)) {
    return false;
  }
  return /\b(?:done|complete|completed|finished|fixed|implemented|verified|validated|answered|resolved)\b/i.test(text);
}

export interface GateInput {
  required: Sense[];
  counts?: ChannelSnapshot;
  reply: string;
  corrected: boolean;
  openCount: number;
}
export interface GateDecision { action: GateAction; missing: Sense[]; reason?: string }
export function evaluateGate(input: GateInput): GateDecision {
  if (!input.openCount || !input.required.length || !claimsClosure(input.reply)) return { action: "none", missing: [] };
  if (!input.counts) return { action: "degraded", missing: [...input.required], reason: "channel ledger unavailable; gate skipped" };
  const missing = input.required.filter((sense) => (input.counts?.[sense]?.successes ?? 0) === 0);
  if (missing.length) {
    return input.corrected
      ? { action: "incomplete", missing, reason: "evidence still missing after one correction; continuation cap reached" }
      : { action: "continue", missing };
  }
  return { action: "complete", missing: [] };
}
export function correctionText(issue: string, missing: Sense[]): string {
  return [
    `P1B_GATE_CORRECTION ${issue}`,
    `Closure was claimed without successful evidence for: ${missing.join(", ")}.`,
    "Use the appropriate tool channel, then answer again. This is the only gate correction for this issue.",
  ].join("\n");
}
export interface GateRecord {
  version: 1;
  id: string;
  issue: string;
  action: Exclude<GateAction, "none">;
  required: Sense[];
  missing: Sense[];
  corrected: boolean;
  counts?: ChannelSnapshot;
  replySha256: string;
  facts: readonly string[];
  timestamp: string;
}
export function persistGate(cwd: string, sessionId: string, issueId: string, action: Exclude<GateAction, "none">,
  input: GateInput, missing: Sense[]): { record: GateRecord; evidenceRef: string } {
  const record: GateRecord = {
    version: 1, id: `g-${randomBytes(6).toString("hex")}`, issue: issueId, action,
    required: [...input.required], missing, corrected: input.corrected, counts: input.counts,
    replySha256: sha256(input.reply), facts: GATE_FACTS, timestamp: utcNow(),
  };
  const target = join(paths(cwd).gate, `${safeId(sessionId)}.${safeId(issueId)}.jsonl`);
  withStateLock(cwd, () => { appendOwnedJsonl(cwd, target, record, "pwf/plugin/gate.ts:persistGate"); });
  const evidenceRef = `gate/${safeId(sessionId)}.${safeId(issueId)}.jsonl#${record.id}`;
  ledgerGate(cwd, sessionId, issueId, record.id, action, input.required, missing);
  return { record, evidenceRef };
}
