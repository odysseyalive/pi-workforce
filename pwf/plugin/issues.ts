/** Checksummed issue records and per-session project index. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { processStartTime } from "./activity.ts";
import { ASK_STATUSES, clipAskText, type AskFile, type AskItem, createAskFile, openCount, transitionAsk } from "./asks.ts";
import { classifyPrompt, hitForKind, SENSES, type Sense, type TaskKind } from "./classify.ts";
import { ASKS_RULES, CARRY_ASK, absorbCarried, absorbFile, agentSpawnIdFor, askCut, briefLine, carry as carryChecklist, foreignCarried, fromAgent, headLine, copyQuote, isHeld, isUserHeld, itemDone, openFallbackCount, openFallbackRows, ownAsk, parseChecklistText, pruneFile, readFile as readChecklist, reminderLine, statusWord, tagRow, TRACKED, untitledIssues, wantsChecklist, countAsks, releaseUnchecked, replacesRequest, stampItem } from "./checklist.ts";
import { asksPathFor, earlierRowStates, knownRows, readLastGood, reconstructAskFile, rememberRows, rowState, saveLastGood, writeAsksFile } from "./asks-recovery.ts";
import { fileRows, queueRows, carriedRow } from "./queue.ts";
import { SHORT_ROW_MAX, requestShortText, shortRowText } from "./short-text.ts";
import { QUESTION, type LastTurn } from "./worklist-continue.ts";
import { peerFrom, peerShownWords, peerWords, shownPeerBody, type PeerInfo } from "./peer.ts";
import {
  assertOwnedWritable,
  paths,
  readBytesNoFollow,
  readJsonFile,
  safeId,
  sha256,
  STATE_VERSION,
  utcNow,
  withStateLock,
  writeOwnedJson,
  writeOwnedJsonAdopting,
} from "./state.ts";

export interface IssueSummary {
  id: string;
  title: string;
  sha256: string;
  chars: number;
  state: "open" | "closed" | "blocked";
  askCount: number;
  openCount: number;
  updatedAt: string;
}

export interface SpawnRow {
  id: string;
  agent: string;
  description: string;
  state: "running" | "returned" | "handoff";
  childSession: string;
  items?: string[];
  error?: string;
  /** One line for the next session when a finished report was kept instead of returned. */
  note?: string;
  /** Pid and /proc start time of the Pi process that saved the finished report. The next session
   * announces the report only when this process no longer runs. */
  pid?: number;
  startTime?: number;
  /** The next session was told about this row's saved report. */
  reportAnnounced?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface IssueRecord extends IssueSummary {
  version: 1;
  session: string;
  ask?: string;
  askFull?: string;
  peer?: PeerInfo;
  child?: boolean;
  brief?: boolean;
  reminder?: string;
  /** This question had its reply; see repliedQuestion. */
  replied?: boolean;
  /** The user typed this message himself. */
  typed?: boolean;
  /** The session was asked whether he wants it to wait. */
  holdAsked?: boolean;
  /** When the user gave the go for this message; words from before it hold nothing any more. */
  goAt?: string;
  /** The held rows that his last go left alone and the model was told of, by their text. */
  goLeft?: string[];
  closed_at?: string | null;
  repeats?: number;
  injected?: boolean;
  kinds: TaskKind[];
  senses: Sense[];
  items: AskItem[];
  spawns: SpawnRow[];
  createdAt: string;
  answerReply?: string;
  answerDigest?: string;
  answeredAt?: string;
  earlierReplies?: string[];
}

export interface IssueIndex {
  version: 1;
  sessions: Record<string, { issues: IssueSummary[] }>;
}

export interface CreatedWork {
  issue: IssueRecord;
  asks: AskFile;
  issuePath: string;
  asksPath: string;
}

function emptyIndex(): IssueIndex {
  return { version: STATE_VERSION, sessions: {} };
}

function summaryOf(issue: IssueRecord, _asks: AskFile): IssueSummary {
  const items = issue.items ?? [];
  const written = items.filter((item) => !item.channel && item.fallback !== true);
  const countFallback = openFallbackCount(issue);
  const openWritten = openCount({ items } as AskFile);
  return {
    id: issue.id,
    title: issue.title,
    sha256: issue.sha256,
    chars: issue.chars,
    state: issue.state,
    askCount: written.length || countFallback,
    openCount: openWritten + countFallback,
    updatedAt: issue.updatedAt,
  };
}

/** Open rows shown for an issue: written checklist rows plus any open fallback row. */
export function openCountFor(issue: any, asks: AskFile): number {
  return openCount(asks) + openFallbackCount(issue);
}

function oneLine(text: string): string {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, 200);
}

/** The full ask text with the issue, falling back to the asks file's full prompt. */
export function issueAskFull(issue: any, asks?: any): string {
  const full = String(issue?.askFull ?? "").trim();
  if (full) return full;
  const promptFull = String(asks?.promptFull ?? "").trim();
  if (promptFull) return promptFull;
  return String(asks?.prompt || issue?.ask || "").trim();
}

/** Resolve a row's display ask to the issue's full text when it is the message itself. */
export function fullAskFor(issue: any, asks: any, candidate: unknown): string {
  const value = String(candidate ?? "").trim();
  const full = issueAskFull(issue, asks);
  if (!value) return full;
  if (!full) return value;
  const norm = (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim();
  const nv = norm(value);
  if (!nv) return full;
  if (nv === norm(issue?.ask) || nv === norm(asks?.prompt) || nv === norm(full)) return full;
  if (nv.length >= 190 && norm(full).startsWith(nv)) return full;
  const showId = String(issue?.peer?.show ?? "").trim();
  if (showId) {
    const id = showId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp("\\bagent-say show\\s+" + id + "\\b").test(value) ||
        new RegExp("\\bnot read yet\\b", "i").test(value)) return full;
  }
  return value;
}

function sameTags(value: unknown, want: readonly string[]): boolean {
  if (!Array.isArray(value) || value.length !== want.length) return false;
  for (let index = 0; index < want.length; index += 1) {
    if (String(value[index]) !== String(want[index])) return false;
  }
  return true;
}
function setRowTags(row: any, kinds: string[], senses: Sense[]): boolean {
  if (!row || typeof row !== "object") return false;
  const changed = !sameTags(row.kinds, kinds) || !sameTags(row.senses, senses);
  row.kinds = kinds.slice();
  row.senses = senses.slice();
  return changed;
}
function tagIssueText(text: string): { kinds: string[]; senses: Sense[] } {
  const classification = classifyPrompt(text);
  return { kinds: classification.kinds.map((hit) => hit.kind), senses: classification.senses.slice() };
}
function tagAskRows(data: any): any {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  for (const row of Array.isArray(data.items) ? data.items : []) {
    if (row && typeof row === "object" && !row.channel) tagRow(row);
  }
  for (const row of Array.isArray(data.carried) ? data.carried : []) {
    if (row && typeof row === "object" && !row.channel) tagRow(row);
  }
  return data;
}

const ANSWER_REPLY_MAX = 20000;
export const EARLIER_REPLIES_MAX = 3;
export const EARLIER_REPLY_LIMIT = 1000;

/** Clip earlier replies to the last few short excerpts (for the juror prompt). */
export function normalizeEarlierReplies(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [];
  return list
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(-EARLIER_REPLIES_MAX)
    .map((item) => item.length > EARLIER_REPLY_LIMIT ? item.slice(0, EARLIER_REPLY_LIMIT) : item);
}

export function earlierRepliesOf(issue: any): string[] {
  return normalizeEarlierReplies(issue?.earlierReplies);
}

/** Digest of the reply text used to tie an issue to the turn that answered it. */
export function replyDigest(reply: string): string {
  return sha256(String(reply ?? "").trim());
}

/** True once every substantive row is finished (or the issue record is closed). */
export function issueIsAnswered(issue: any): boolean {
  if (!issue) return false;
  if (issue.state === "closed") return true;
  const items = Array.isArray(issue.items) ? issue.items : [];
  const rows = items.filter((item: any) => item && !item.channel && item.ask);
  return rows.length > 0 && rows.every((item: any) => itemDone(item));
}

function clearAnswer(issue: any): void {
  delete issue.answerReply;
  delete issue.answerDigest;
  delete issue.answeredAt;
}

/** Append a finished turn reply to this issue's short reply history (last 3, 1000 chars each). */
export function recordIssueReply(cwd: string, sessionId: string, issueId: string, reply: string): boolean {
  const text = String(reply ?? "").trim();
  if (!text) return false;
  const session = safeId(sessionId);
  const id = safeId(issueId);
  const target = join(paths(cwd).issues, `${session}.${id}.json`);
  if (!existsSync(target)) return false;
  const clipped = text.length > EARLIER_REPLY_LIMIT ? text.slice(0, EARLIER_REPLY_LIMIT) : text;
  return withStateLock(cwd, () => {
    if (!existsSync(target)) return false;
    const issue = readJsonFile<IssueRecord>(target);
    if (!issue || !issue.id) return false;
    const history = normalizeEarlierReplies(issue.earlierReplies);
    history.push(clipped);
    const next = history.slice(-EARLIER_REPLIES_MAX);
    if (Array.isArray(issue.earlierReplies) &&
        issue.earlierReplies.length === next.length &&
        issue.earlierReplies.every((item, index) => item === next[index])) {
      return false;
    }
    issue.earlierReplies = next;
    assertOwnedWritable(cwd, target);
    writeOwnedJson(cwd, target, issue, "pwf/plugin/issues.ts:recordIssueReply");
    return true;
  });
}

/** Record the reply that answered an ask/issue so later replies are not judged against it. */
export function recordAnswerReply(cwd: string, sessionId: string, issueId: string, reply: string): boolean {
  const text = String(reply ?? "").trim();
  if (!text) return false;
  const session = safeId(sessionId);
  const id = safeId(issueId);
  const target = join(paths(cwd).issues, `${session}.${id}.json`);
  if (!existsSync(target)) return false;
  return withStateLock(cwd, () => {
    if (!existsSync(target)) return false;
    const issue = readJsonFile<IssueRecord>(target);
    if (!issue || !issue.id) return false;
    const digest = replyDigest(text);
    if (issue.answerDigest === digest && issue.answerReply === text) return false;
    issue.answerReply = text.length > ANSWER_REPLY_MAX ? text.slice(0, ANSWER_REPLY_MAX) : text;
    issue.answerDigest = digest;
    issue.answeredAt = utcNow();
    assertOwnedWritable(cwd, target);
    writeOwnedJson(cwd, target, issue, "pwf/plugin/issues.ts:recordAnswerReply");
    return true;
  });
}


export interface SessionLedger {
  sessionID: string;
  updated: string | null;
  issues: IssueRecord[];
}

function closedWithUnfinishedRow(data: any): boolean {
  return Boolean(data && data.state !== "open" && !fromAgent(data) && Array.isArray(data.items) &&
    data.items.some((item: any) => item && !item.channel && item.ask && !itemDone(item)));
}

/** Persist a reopened issue under the writer lock, re-reading the current file so a
 * concurrent writer is not overwritten. Returns the current row when available. */
function persistReopenedIssue(cwd: string, target: string): IssueRecord | undefined {
  try {
    return withStateLock(cwd, () => {
      if (!existsSync(target)) return undefined;
      const current = readJsonFile<IssueRecord>(target);
      if (!closedWithUnfinishedRow(current)) return current;
      current.state = "open";
      delete current.closed_at;
      clearAnswer(current);
      assertOwnedWritable(cwd, target);
      writeOwnedJson(cwd, target, current, "pwf/plugin/issues.ts:reopenClosed");
      return current;
    });
  } catch {
    return undefined;
  }
}

/** Read the per-issue files (not just index summaries) of every session, or of `only` one, and
 * reopen closed issues that still carry a user's unfinished row. */
export function loadAllSessionLedgers(cwd: string, only?: string): Map<string, SessionLedger> {
  const directory = paths(cwd).issues;
  const groups = new Map<string, IssueRecord[]>();
  const seen = new Set<string>();
  let names: string[] = [];
  try { names = readdirSync(directory); } catch { names = []; }
  for (const name of names) {
    if (name === "index.json" || !name.endsWith(".json")) continue;
    if (only && !name.startsWith(safeId(only) + ".i")) continue;
    let data: any;
    try { data = readJsonFile<any>(join(directory, name)); } catch { continue; }
    if (!data || typeof data !== "object" || !data.id) continue;
    const session = safeId(String(data.session || name.replace(/\.i\d+\.json$/, "") || "unknown"));
    const key = session + "\0" + data.id;
    if (seen.has(key)) continue;
    seen.add(key);
    let reopened = false;
    if (closedWithUnfinishedRow(data)) {
      data.state = "open";
      delete data.closed_at;
      clearAnswer(data);
      reopened = true;
    }
    if (reopened) {
      const target = join(directory, `${session}.${safeId(String(data.id))}.json`);
      const current = persistReopenedIssue(cwd, target);
      if (current) data = current;
    }
    const list = groups.get(session) || [];
    list.push(data as IssueRecord);
    groups.set(session, list);
  }
  const out = new Map<string, SessionLedger>();
  for (const [session, issues] of groups) {
    issues.sort((a, b) => {
      const an = Number(/^i(\d+)$/.exec(a.id)?.[1] || 0);
      const bn = Number(/^i(\d+)$/.exec(b.id)?.[1] || 0);
      return an - bn;
    });
    const stamps = issues.map((issue) => String(issue.updatedAt || issue.createdAt || ""))
      .filter(Boolean).sort();
    out.set(session, { sessionID: session, updated: stamps.length ? stamps[stamps.length - 1] : null,
      issues });
  }
  return out;
}

export function loadOneSessionLedger(cwd: string, sessionId: string): SessionLedger | null {
  const session = safeId(sessionId);
  const directory = paths(cwd).issues;
  let names: string[] = [];
  try { names = readdirSync(directory).filter((name) => name.startsWith(session + ".i") && name.endsWith(".json")); }
  catch { names = []; }
  const issues: IssueRecord[] = [];
  for (const name of names) {
    try {
      const data = readJsonFile<IssueRecord>(join(directory, name));
      if (data && data.id) {
        if (closedWithUnfinishedRow(data)) {
          data.state = "open"; delete data.closed_at; clearAnswer(data);
        }
        issues.push(data);
      }
    } catch { /* skip unreadable */ }
  }
  if (!issues.length) return null;
  issues.sort((a, b) => Number(/^i(\d+)$/.exec(a.id)?.[1] || 0) - Number(/^i(\d+)$/.exec(b.id)?.[1] || 0));
  const stamps = issues.map((issue) => String(issue.updatedAt || issue.createdAt || "")).filter(Boolean).sort();
  return { sessionID: session, updated: stamps.length ? stamps[stamps.length - 1] : null, issues };
}

/** The open rows of this session. Another session's work comes here through a handoff only. */
export function queueForSession(cwd: string, sessionId: string, currentIssueId?: string | null,
  options: { liveSpawnIds?: Set<string> } = {}): {
  current: SessionLedger; rows: any[];
} {
  const session = safeId(sessionId);
  const current = loadAllSessionLedgers(cwd, session).get(session) || { sessionID: session, updated: null, issues: [] };
  const rows = queueRows(current, { current: currentIssueId ?? null, liveSpawnIds: options.liveSpawnIds });
  return { current, rows };
}

/** Write the first five queue rows into this issue's checklist file: its rows as items, those of the
 * session's other issues as carried rows. Rows left out stay on the issue record. */
export function writeQueueFile(cwd: string, sessionId: string, issueId?: string | null, queued?: any[]): any[] {
  const session = safeId(sessionId);
  const issue = issueId ? loadIssue(cwd, session, issueId) : undefined;
  const targetId = issue ? issue.id : "carry";
  const rows = queued || queueForSession(cwd, session, issue?.id ?? null).rows;
  const file = fileRows(rows, issue?.id ?? null);
  const asksPath = join(paths(cwd).asks, `${session}.${targetId}.json`);
  let existing: any = null;
  try { if (existsSync(asksPath)) existing = readChecklist(readBytesNoFollow(asksPath).toString("utf8")); }
  catch { existing = null; }
  const forms = wholeMessageAskForms(issue, existing);
  const hasModelRows = (Array.isArray(existing?.items) ? existing.items : [])
    .some((row: any) => replacesRequest(issue, row) && row.toolAdded !== true &&
      !isWholeMessageAsk(row.ask, forms));
  const preservedFallback = hasModelRows ? [] : (Array.isArray(existing?.items) ? existing.items : [])
    .filter((item: any) => item && item.fallback === true && item.ask && !itemDone(item) &&
      !file.items.some((row: any) => askCut(row.ask) === askCut(item.ask)));
  const next = {
    version: 1, issue: targetId,
    prompt: existing?.prompt || askCut(issue?.ask || ""),
    promptFull: existing?.promptFull || clipAskText(issue?.askFull || issue?.ask || ""),
    title: existing?.title || issue?.title || "",
    items: [...preservedFallback, ...file.items], carried: file.carried,
    titles: existing?.titles || {},
  };
  writeAsksFile(cwd, asksPath, next, "pwf/plugin/issues.ts:writeQueueFile");
  return rows;
}

export function loadSessionIssues(cwd: string, sessionId: string): IssueRecord[] {
  const p = paths(cwd);
  if (!existsSync(p.index)) return [];
  const index = readJsonFile<IssueIndex>(p.index);
  const session = safeId(sessionId);
  const rows: IssueRecord[] = [];
  for (const summary of index.sessions[session]?.issues ?? []) {
    const file = join(p.issues, `${session}.${safeId(summary.id)}.json`);
    if (!existsSync(file)) continue;
    try { rows.push(readJsonFile<IssueRecord>(file)); } catch { /* skip unreadable */ }
  }
  return rows;
}

export function carriedFor(cwd: string, sessionId: string, skipId?: string): AskItem[] {
  const session = safeId(sessionId);
  const ledger: any = { sessionID: session, issues: loadSessionIssues(cwd, session) };
  return carryChecklist(ledger, { skip: skipId }).map((row) => ({
    issue: row.issue ?? null,
    ask: row.ask,
    ...(typeof row.short === "string" && row.short.trim() ? { short: row.short } : {}),
    status: row.status ?? "open",
    ...(Array.isArray(row.kinds) ? { kinds: row.kinds.slice() } : {}),
    ...(Array.isArray(row.senses) ? { senses: row.senses.slice() } : {}),
  })) as AskItem[];
}

// W8: carried_docket. A turn with no docket of its own (a peer note, an agent result, a
// background notice, or a bare continue/resume) inherits the senses of the session's
// earlier open work rows. It seats a juror and never gates or blocks a channel.
export const CARRIED_PROMPT_MAX = 400;
export const CARRIED_TITLE_MAX = 60;
export const CARRIED_ASK_MAX = 200;

export interface CarriedDocketRow {
  issue: string;
  ask: string;
  short?: string;
  status?: string;
  kinds?: string[];
  senses?: string[];
  peer?: string;
}
export interface CarriedDocketIssue {
  issue: string;
  title: string;
  prompt: string;
  peer?: string;
  rows: CarriedDocketRow[];
}
export interface CarriedDocketHit {
  kind: string;
  sense: string;
  why?: string;
  juryOnly?: boolean;
  seatOnly: true;
  carried: string;
  issue: string;
  row?: string;
  peer?: string;
}
export interface CarriedDocket {
  senses: Sense[];
  kinds: string[];
  hits: CarriedDocketHit[];
  issues: CarriedDocketIssue[];
  rows: CarriedDocketRow[];
}

const CARRIED_PRIVATE_PATH = /(?:\/home\/|\/Users\/|\/root\/|\/tmp\/|[A-Za-z]:\\)[^\s"'`<>|]+/g;
const CARRIED_TILDE_PATH = /~\/[^\s"'`<>|]+/g;

function sanitizeCarriedText(value: unknown, max: number): string {
  let text = String(value ?? "").replace(/\s+/g, " ").trim();
  text = text.replace(CARRIED_PRIVATE_PATH, "[path]").replace(CARRIED_TILDE_PATH, "[path]");
  return text.length > max ? text.slice(0, max).trim() : text;
}

function carriedPeerSender(peer: any): string | undefined {
  const raw = peer && typeof peer === "object"
    ? (peer.fromName ?? peer["from-name"] ?? peer.from ?? peer.teammate_id ?? peer.teammateId)
    : peer;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  let sender = raw.replace(/\s+/g, " ").trim();
  sender = sender.replace(CARRIED_PRIVATE_PATH, "peer").replace(CARRIED_TILDE_PATH, "peer");
  if (/[\\/]/.test(sender)) sender = sender.replace(/[\\/][^\s]*/g, "").trim();
  if (!sender) sender = "peer";
  return sender.slice(0, 64);
}

function carriedKinds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    const kind = typeof raw === "string" ? raw.trim()
      : raw && typeof raw === "object" && typeof (raw as any).kind === "string"
        ? String((raw as any).kind).trim() : "";
    if (kind && !out.includes(kind)) out.push(kind);
  }
  return out;
}

function carriedSenses(value: unknown): Sense[] {
  if (!Array.isArray(value)) return [];
  const out: Sense[] = [];
  for (const raw of value) {
    const sense = typeof raw === "string" ? raw.trim() : "";
    if ((SENSES as readonly string[]).includes(sense) && !out.includes(sense as Sense)) {
      out.push(sense as Sense);
    }
  }
  return out;
}

function carriedOpenRows(issue: any): any[] {
  const items = Array.isArray(issue?.items) ? issue.items : [];
  return items.filter((item: any) => item && typeof item === "object" &&
    !item.channel && typeof item.ask === "string" && item.ask.trim() && !itemDone(item));
}

function carriedIssueNumber(issue: any): number {
  const match = /^i(\d+)$/.exec(String(issue?.id || ""));
  return match ? Number(match[1]) : -1;
}

function carriedRowHits(row: any, issueText: string, issueCls: any): Array<{
  kind: string; sense: Sense; why?: string; juryOnly?: boolean;
}> {
  const explicitKinds = carriedKinds(row?.kinds);
  const explicitSenses = carriedSenses(row?.senses);
  let rowCls: any = undefined;
  const classifyRow = () => {
    if (!rowCls) rowCls = classifyPrompt(String(row?.ask || ""));
    return rowCls;
  };
  if (explicitKinds.length || explicitSenses.length) {
    let cls = classifyRow();
    if (!cls.kinds.length && !cls.senses.length) cls = classifyPrompt(issueText);
    const kinds = explicitKinds.length ? explicitKinds
      : (cls.kinds.length ? cls.kinds.map((hit: any) => hit.kind) : issueCls.kinds.map((hit: any) => hit.kind));
    const senses: Sense[] = explicitSenses.length ? explicitSenses
      : (cls.senses.length ? cls.senses.slice() : issueCls.senses.slice());
    const out: Array<{ kind: string; sense: Sense; why?: string; juryOnly?: boolean }> = [];
    const covered = new Set<string>();
    for (let index = 0; index < kinds.length; index += 1) {
      const kind = kinds[index];
      const resolved = hitForKind(kind);
      let sense: Sense | undefined = resolved?.sense;
      if (sense && senses.length && !senses.includes(sense)) {
        sense = senses[index] ?? senses[0];
      }
      if (!sense) sense = senses[index] ?? senses[0];
      if (!sense) continue;
      covered.add(sense);
      out.push({ kind, sense, why: resolved?.why || "", juryOnly: Boolean(resolved?.juryOnly) });
    }
    for (const sense of senses) {
      if (covered.has(sense)) continue;
      const fromCls = (cls.kinds || []).find((hit: any) => hit.sense === sense)
        ?? (issueCls.kinds || []).find((hit: any) => hit.sense === sense);
      const kind = fromCls?.kind || (sense === "touch" ? "work" : sense);
      out.push({ kind, sense, why: fromCls?.why || "", juryOnly: Boolean(fromCls?.juryOnly) });
    }
    return out;
  }
  let cls = classifyRow();
  if (!cls.kinds.length && !cls.senses.length) cls = classifyPrompt(issueText);
  if (cls.kinds.length) {
    return cls.kinds.map((hit: any) => ({
      kind: String(hit.kind), sense: hit.sense as Sense, why: hit.why || "", juryOnly: Boolean(hit.juryOnly),
    }));
  }
  return (cls.senses || []).map((sense: Sense) => {
    const fromIssue = (issueCls.kinds || []).find((hit: any) => hit.sense === sense);
    return { kind: fromIssue?.kind || (sense === "touch" ? "work" : sense),
      sense, why: fromIssue?.why || "", juryOnly: Boolean(fromIssue?.juryOnly) };
  });
}

/** Pure carried_docket selection over full issue records (newest issue first). */
export function selectCarriedDocket(issues: any[], options: {
  skip?: string | string[] | null;
  mainOnly?: boolean;
} = {}): CarriedDocket | undefined {
  if (options.mainOnly !== false &&
      (process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR)) return undefined;
  const wrapsSkip = Array.isArray(options.skip) ? options.skip : (options.skip ? [options.skip] : []);
  const skip = new Set(wrapsSkip.map((id) => String(id || "")).filter(Boolean));
  const ordered = (Array.isArray(issues) ? issues.slice() : [])
    .filter((issue) => issue && typeof issue === "object")
    .sort((a, b) => carriedIssueNumber(b) - carriedIssueNumber(a));
  const hits: CarriedDocketHit[] = [];
  const seenKinds = new Set<string>();
  const seenSenses = new Set<string>();
  const outIssues: CarriedDocketIssue[] = [];
  const outRows: CarriedDocketRow[] = [];
  for (const issue of ordered) {
    if (!issue.id || issue.state !== "open" || skip.has(String(issue.id)) || repliedQuestion(issue)) continue;
    const rows = carriedOpenRows(issue);
    if (!rows.length) continue;
    const issueText = String(issue.askFull ?? issue.ask ?? issue.prompt ?? rows[0].ask ?? "").trim();
    const issueCls = classifyPrompt(issueText);
    const peer = carriedPeerSender(issue.peer);
    let issueEntry: CarriedDocketIssue | undefined;
    const contributedRows = new Set<string>();
    const addRow = (row: any, rowTags: { kinds: string[]; senses: string[] }) => {
      const ask = sanitizeCarriedText(row.ask, CARRIED_ASK_MAX);
      const key = ask;
      if (contributedRows.has(key)) return;
      contributedRows.add(key);
      const meta: CarriedDocketRow = {
        issue: String(issue.id),
        ask,
        ...(typeof row.short === "string" && row.short.trim()
          ? { short: sanitizeCarriedText(row.short, CARRIED_ASK_MAX) } : {}),
        ...(typeof row.status === "string" && row.status.trim() ? { status: row.status.trim() } : {}),
        ...(rowTags.kinds.length ? { kinds: rowTags.kinds.slice() } : {}),
        ...(rowTags.senses.length ? { senses: rowTags.senses.slice() } : {}),
        ...(peer ? { peer } : {}),
      };
      if (issueEntry) issueEntry.rows.push(meta);
      outRows.push(meta);
    };
    for (const row of rows) {
      const rowHits = carriedRowHits(row, issueText, issueCls);
      for (const candidate of rowHits) {
        if (seenKinds.has(candidate.kind) || seenSenses.has(candidate.sense)) continue;
        seenKinds.add(candidate.kind);
        seenSenses.add(candidate.sense);
        if (!issueEntry) {
          issueEntry = {
            issue: String(issue.id),
            title: sanitizeCarriedText(issue.title || "", CARRIED_TITLE_MAX),
            prompt: sanitizeCarriedText(issueText, CARRIED_PROMPT_MAX),
            ...(peer ? { peer } : {}),
            rows: [],
          };
          outIssues.push(issueEntry);
        }
        const rowTags = {
          kinds: rowHits.map((hit) => hit.kind).filter((kind, at, list) => list.indexOf(kind) === at),
          senses: rowHits.map((hit) => hit.sense).filter((sense, at, list) => list.indexOf(sense) === at),
        };
        addRow(row, rowTags);
        hits.push({
          kind: candidate.kind,
          sense: candidate.sense,
          why: candidate.why || "",
          juryOnly: Boolean(candidate.juryOnly),
          seatOnly: true,
          carried: String(issue.id),
          issue: String(issue.id),
          row: sanitizeCarriedText(row.ask, CARRIED_ASK_MAX),
          ...(peer ? { peer } : {}),
        });
      }
    }
  }
  if (!hits.length) return undefined;
  const senses: Sense[] = [];
  const kinds: string[] = [];
  for (const hit of hits) {
    if (!senses.includes(hit.sense as Sense)) senses.push(hit.sense as Sense);
    if (!kinds.includes(hit.kind)) kinds.push(hit.kind);
  }
  return { senses, kinds, hits, issues: outIssues, rows: outRows };
}

/** Carried work docket for a session's earlier open issues; main sessions only.
 * Also accepts a ledger/issue array directly (the source `carriedDocket(ledger)` shape). */
export function carriedDocket(cwdOrLedger: string | any[] | { issues?: any[] },
  sessionIdOrOptions?: string | string[] | { skip?: string | string[] | null; mainOnly?: boolean } | null,
  skipArg?: string | string[] | { skip?: string | string[] | null; mainOnly?: boolean } | null):
  CarriedDocket | undefined {
  if (Array.isArray(cwdOrLedger) ||
      (cwdOrLedger && typeof cwdOrLedger === "object" && Array.isArray((cwdOrLedger as any).issues))) {
    const issues = Array.isArray(cwdOrLedger) ? cwdOrLedger : ((cwdOrLedger as any).issues || []);
    const options = sessionIdOrOptions && typeof sessionIdOrOptions === "object" && !Array.isArray(sessionIdOrOptions)
      ? sessionIdOrOptions as any
      : { ...(sessionIdOrOptions ? { skip: sessionIdOrOptions as string | string[] } : {}) };
    return selectCarriedDocket(issues, options);
  }
  const session = safeId(String(sessionIdOrOptions || ""));
  const options = skipArg && typeof skipArg === "object" && !Array.isArray(skipArg)
    ? skipArg as any
    : { ...(skipArg ? { skip: skipArg } : {}) };
  return selectCarriedDocket(loadSessionIssues(String(cwdOrLedger || ""), session), options);
}

export function createIssue(cwd: string, sessionId: string, prompt: string,
  options: { peer?: PeerInfo; brief?: boolean; carry?: boolean; typed?: boolean } = {}): CreatedWork {
  return withStateLock(cwd, () => {
    const p = paths(cwd);
    const session = safeId(sessionId);
    const index = existsSync(p.index) ? readJsonFile<IssueIndex>(p.index) : emptyIndex();
    const sessionIndex = index.sessions[session] ?? { issues: [] };
    const peer = options.peer ?? peerFrom(prompt);
    const words = peer ? peerWords(prompt) : prompt;
    const fullAsk = clipAskText(words || prompt);
    const classification = classifyPrompt(fullAsk || words || prompt);
    const brief = options.brief ?? !wantsChecklist(prompt);
    const now = utcNow();
    const digest = sha256(prompt);
    // Source repeat_of: a repeated peer delivery updates the open issue instead of opening a twin.
    if (peer) {
      for (const summary of sessionIndex.issues) {
        const issuePath = join(p.issues, `${session}.${safeId(summary.id)}.json`);
        if (!existsSync(issuePath)) continue;
        const existing = readJsonFile<IssueRecord>(issuePath);
        if (existing.state !== "open" || existing.sha256 !== digest) continue;
        if (!existing.peer || existing.peer.from !== peer.from) continue;
        if (peer.re || existing.peer.re) {
          if ((peer.re || "") !== (existing.peer.re || "")) continue;
        }
        existing.repeats = (existing.repeats ?? 0) + 1;
        existing.updatedAt = now;
        if (!String(existing.askFull || "").trim()) existing.askFull = fullAsk;
        clearAnswer(existing);
        let repeatTags = classification.kinds.length || classification.senses.length
          ? { kinds: classification.kinds.map((hit) => hit.kind), senses: classification.senses.slice() }
          : undefined;
        if (!repeatTags) {
          const resolvedText = [existing.askFull, words, prompt, existing.ask].find((text) =>
            typeof text === "string" && text.trim()) || "";
          const resolved = tagIssueText(resolvedText);
          if (resolved.kinds.length || resolved.senses.length) repeatTags = resolved;
        }
        if (repeatTags) {
          existing.kinds = repeatTags.kinds.slice();
          existing.senses = repeatTags.senses.slice();
        }
        for (const item of existing.items ?? []) {
          if (!item || item.channel) continue;
          tagRow(item);
        }
        const carried = carriedFor(cwd, session, existing.id);
        const askPrompt = String(existing.askFull || existing.ask || "").trim() || fullAsk || words;
        const asks = createAskFile(existing.id, askPrompt, carried);
        const asksPath = join(p.asks, `${session}.${existing.id}.json`);
        writeAsksFile(cwd, asksPath, asks, "pwf/plugin/issues.ts:createIssue");
        assertOwnedWritable(cwd, issuePath);
        assertOwnedWritable(cwd, p.index);
        writeOwnedJson(cwd, issuePath, existing, "pwf/plugin/issues.ts:createIssue");
        Object.assign(summary, summaryOf(existing, asks));
        index.sessions[session] = sessionIndex;
        writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:createIssue");
        return { issue: existing, asks, issuePath, asksPath };
      }
    }
    const previousNumbers = sessionIndex.issues.map((issue) => Number(/^i(\d+)$/.exec(issue.id)?.[1] ?? 0));
    const id = `i${Math.max(0, ...previousNumbers) + 1}`;
    const carried = options.carry === false ? [] : carriedFor(cwd, session, id);
    const asks = createAskFile(id, fullAsk || words, carried);
    const ask = oneLine(words);
    const peerBodyText = peer && !peer.show
      ? peerWords(prompt).replace(/^From\s+[^:]{1,60}:\s*/i, "") : "";
    const peerShort = peer && !peer.show
      ? requestShortText(peerBodyText || words || prompt, SHORT_ROW_MAX, peer.from) : "";
    const multiPeerShort = /^Do \d+ jobs\b/.test(peerShort) ? peerShort : "";
    const issue: IssueRecord = {
      version: STATE_VERSION,
      id,
      session,
      ...(ask ? { ask } : {}),
      ...(fullAsk ? { askFull: fullAsk } : {}),
      ...(peer ? { peer } : {}),
      ...(options.typed && !peer ? { typed: true } : {}),
      ...(brief ? { brief: true } : {}),
      ...(classification.injected ? { injected: true } : {}),
      title: "",
      sha256: digest,
      chars: Array.from(prompt).length,
      kinds: classification.kinds.map((hit) => hit.kind),
      senses: classification.senses,
      state: "open",
      items: ask ? [{ ask, status: "open", fallback: true,
        ...(multiPeerShort ? { short: multiPeerShort } : {}),
        ...(classification.kinds.length ? { kinds: classification.kinds.map((hit) => hit.kind) } : {}),
        ...(classification.senses.length ? { senses: classification.senses.slice() } : {}) }] : [],
      spawns: [],
      createdAt: now,
      updatedAt: now,
    };
    const asksPath = join(p.asks, `${session}.${id}.json`);
    const issuePath = join(p.issues, `${session}.${id}.json`);
    // Validate every owned destination before creating any member of this work item.
    assertOwnedWritable(cwd, issuePath);
    assertOwnedWritable(cwd, p.index);
    writeAsksFile(cwd, asksPath, asks, "pwf/plugin/issues.ts:createIssue");
    writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:createIssue");
    sessionIndex.issues.push(summaryOf(issue, asks));
    index.sessions[session] = sessionIndex;
    writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:createIssue");
    return { issue, asks, issuePath, asksPath };
  });
}

function normText(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function statusKey(row: any): string {
  return String(row?.status || "").trim().toLowerCase().replace(/\.+$/, "");
}

/** True for a peer pointer, transport line, or generic "read a message" placeholder row.
 * A placeholder must name this issue's peer or show id, or be exactly the words we generate;
 * ordinary request text that merely says "message ... new/from/for" is not a placeholder. */
export function peerPlaceholderText(text: unknown, showId: string, from?: string, oldAsk?: string): boolean {
  const value = normText(text);
  if (!value) return false;
  if (oldAsk && value === normText(oldAsk)) return true;
  const peer = String(from ?? "").trim();
  const id = String(showId ?? "").trim();
  const generated = peer && id
    ? `Message from ${peer}, not read yet (agent-say show ${id})` : "";
  if (generated && value.toLowerCase() === normText(generated).toLowerCase()) return true;
  const namesPeer = Boolean(peer) && new RegExp(
    "(^|[^A-Za-z0-9_.-])" + peer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=$|[^A-Za-z0-9_.-])",
    "i").test(value);
  const namesShow = Boolean(id) && new RegExp(
    "\\bagent-say show\\s+" + id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(value);
  if (namesShow) return true;
  if (!namesPeer) return false;
  if (/\bnot read yet\b/i.test(value)) return true;
  const readMessage = /^(?:please\s+)?(?:read|open|view|check|handle|process|review|respond(?:\s+to)?|reply(?:\s+to)?|answer|deal\s+with|act\s+on)\b(?:\s+and\s+(?:handle|respond(?:\s+to)?|answer|process|review|act\s+on|deal\s+with))?\s+(?:(?:the|a|an|new|this|unread|pending|peer(?:'s)?|[A-Za-z0-9_.-]+\s+){0,4})?(?:message|msg|mail|mailbox)\b(?:\s+(?:from|for|by|with)\s+[A-Za-z0-9_.-]+)?(?:\s+(?:and|then)\s+(?:handle|respond(?:\s+to)?|reply|answer|process|act|deal(?:\s+with)?|do)(?:\s+.*)?)?\s*[.!?]?$/i;
  if (readMessage.test(value)) return true;
  if (/^(?:please\s+)?(?:read|open|view|check|handle|process|review|respond|reply|deal)\b/i.test(value) &&
      /\b(?:message|msg|mail|note)\b/i.test(value)) return true;
  return false;
}

/** Rows that hold the whole message rather than one split request. */
function wholeMessageAskForms(issue: any, raw: any): string[] {
  const values: string[] = [];
  const add = (value: unknown): void => {
    const text = normText(value).toLowerCase();
    if (text) values.push(text);
  };
  add(issue?.ask);
  add(issue?.askFull);
  add(raw?.prompt);
  add(raw?.promptFull);
  for (const row of [...(Array.isArray(issue?.items) ? issue.items : []),
    ...(Array.isArray(raw?.items) ? raw.items : [])]) {
    if (row && !row.channel && row.fallback === true) add(row.ask);
  }
  return [...new Set(values)];
}

function isWholeMessageAsk(ask: unknown, forms: string[]): boolean {
  const text = normText(ask).toLowerCase();
  if (!text) return false;
  for (const form of forms) {
    if (text === form) return true;
    if (text.length >= 190 && form.startsWith(text)) return true;
    if (form.length >= 190 && text.startsWith(form.slice(0, Math.min(text.length, 200)))) return true;
  }
  return false;
}

interface PeerRowReconcile {
  rows: any[];
  changed: boolean;
  replacedAsks: string[];
}

function reconcilePeerRows(rows: any[], options: {
  ask: string;
  short: string;
  tags: { kinds: string[]; senses: Sense[] };
  showId: string;
  from: string;
  oldAsk: string;
  addIfEmpty?: boolean;
  fallbackWhenEmpty?: boolean;
}): PeerRowReconcile {
  const list = Array.isArray(rows) ? rows : [];
  const norm = (value: unknown) => normText(value).toLowerCase();
  const isShown = (row: any) => Boolean(row && !row.channel && norm(row.ask) === norm(options.ask));
  const isPlaceholder = (row: any) => Boolean(row && !row.channel && row.ask &&
    !isShown(row) && peerPlaceholderText(row.ask, options.showId, options.from, options.oldAsk));
  const shownIndices: number[] = [];
  const placeholderIndices: number[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const row = list[index];
    if (!row || row.channel || !row.ask) continue;
    if (isShown(row)) shownIndices.push(index);
    else if (isPlaceholder(row)) placeholderIndices.push(index);
  }
  const replacedAsks: string[] = [];
  let changed = false;
  const tagUnrelated = (row: any): void => {
    if (!row || row.channel || !row.ask) return;
    const before = JSON.stringify([row.kinds, row.senses]);
    tagRow(row);
    if (JSON.stringify([row.kinds, row.senses]) !== before) changed = true;
    if (typeof row.short === "string" && row.short.trim() &&
        peerPlaceholderText(row.short, options.showId, options.from, options.oldAsk) &&
        row.short !== options.short) {
      row.short = options.short;
      changed = true;
    }
  };
  const primaryShown = shownIndices[0];
  if (primaryShown !== undefined) {
    const keep = new Set<number>([primaryShown]);
    for (const index of placeholderIndices) {
      replacedAsks.push(String(list[index]?.ask || ""));
    }
    for (const index of shownIndices.slice(1)) replacedAsks.push(String(list[index]?.ask || ""));
    const next: any[] = [];
    for (let index = 0; index < list.length; index += 1) {
      const row = list[index];
      if (index === primaryShown) {
        if (row.ask !== options.ask) { row.ask = options.ask; changed = true; }
        if (row.short !== options.short) { row.short = options.short; changed = true; }
        if (setRowTags(row, options.tags.kinds, options.tags.senses)) changed = true;
        next.push(row);
        continue;
      }
      if (keep.has(index) || placeholderIndices.includes(index) || shownIndices.includes(index)) continue;
      if (row && !row.channel && row.ask && row.short &&
          peerPlaceholderText(row.short, options.showId, options.from, options.oldAsk) &&
          row.short !== options.short) {
        row.short = options.short;
        changed = true;
      }
      tagUnrelated(row);
      next.push(row);
    }
    return { rows: next, changed, replacedAsks };
  }
  if (placeholderIndices.length) {
    const placeholders = placeholderIndices.map((index) => list[index]);
    for (const row of placeholders) replacedAsks.push(String(row?.ask || ""));
    const fallback = placeholders.every((row) => row?.fallback === true);
    const allDropped = placeholders.every((row) => statusKey(row) === "dropped");
    const status = allDropped ? "dropped" : "open";
    const replacement: any = {
      ask: options.ask,
      short: options.short,
      status,
      ...(fallback ? { fallback: true } : {}),
      ...(placeholders.some(releaseUnchecked) ? { freed: placeholders.find(releaseUnchecked).freed } : {}),
      kinds: options.tags.kinds.slice(),
      senses: options.tags.senses.slice(),
    };
    const placeholderSet = new Set(placeholderIndices);
    const firstPlaceholder = placeholderIndices[0];
    const next: any[] = [];
    for (let index = 0; index < list.length; index += 1) {
      if (index === firstPlaceholder) {
        next.push(replacement);
        continue;
      }
      if (placeholderSet.has(index)) continue;
      const row = list[index];
      tagUnrelated(row);
      next.push(row);
    }
    return { rows: next, changed: true, replacedAsks };
  }
  const realRows = list.filter((row) => row && !row.channel && row.ask);
  if (!realRows.length) {
    if (options.addIfEmpty === false) return { rows: list, changed, replacedAsks };
    const row: any = {
      ask: options.ask,
      short: options.short,
      status: "open",
      ...(options.fallbackWhenEmpty ? { fallback: true } : {}),
      kinds: options.tags.kinds.slice(),
      senses: options.tags.senses.slice(),
    };
    return { rows: [...list, row], changed: true, replacedAsks };
  }
  for (const row of list) tagUnrelated(row);
  return { rows: list, changed, replacedAsks };
}

export interface ResolvedPeerShow {
  issueId: string;
  fullAsk: string;
  ask: string;
  short: string;
  replacedAsks: string[];
}

/** Replace a peer pointer/read-placeholder row with ONE shown-request row and its own short. */
export function resolvePeerShow(cwd: string, sessionId: string, showId: string, output: string,
  onResolved?: (resolved: ResolvedPeerShow) => void): boolean {
  const id = String(showId || "").trim();
  if (!id) return false;
  const shown = shownPeerBody(output, id);
  if (!shown || !shown.body.trim()) return false;
  return withStateLock(cwd, () => {
    const p = paths(cwd);
    const session = safeId(sessionId);
    if (!existsSync(p.index)) return false;
    const index = readJsonFile<IssueIndex>(p.index);
    const sessionIndex = index.sessions[session];
    if (!sessionIndex) return false;
    let changed = false;
    const bodyShort = requestShortText(shown.body);
    for (const summary of sessionIndex.issues) {
      const issuePath = join(p.issues, `${session}.${safeId(summary.id)}.json`);
      if (!existsSync(issuePath)) continue;
      const issue = readJsonFile<IssueRecord>(issuePath);
      if (!issue || !issue.peer) continue;
      const pointer = String(issue.peer.show || "").trim() ||
        (/\bagent-say show ([0-9]+-[0-9]+)\b/.exec(String(issue.ask || ""))?.[1] ?? "");
      if (pointer !== id) continue;
      const from = issue.peer.from || shown.from || "peer";
      const shownText = peerShownWords(from, shown.body);
      const fullAsk = clipAskText(shownText);
      const ask = oneLine(shownText);
      if (!ask) continue;
      const oldAsk = String(issue.ask || "");
      const askShort = requestShortText(shown.body, SHORT_ROW_MAX, from) || bodyShort;
      const short = askShort || requestShortText(shownText, SHORT_ROW_MAX, from) ||
        shortRowText(undefined, shown.body);
      const shownTags = tagIssueText(fullAsk);
      const replacedAsks: string[] = [];
      let issueChanged = false;
      if (issue.peer.show !== id) { issue.peer.show = id; issueChanged = true; }
      if (issue.ask !== ask) { issue.ask = ask; issueChanged = true; }
      if (String(issue.askFull || "") !== fullAsk) { issue.askFull = fullAsk; issueChanged = true; }
      if (setRowTags(issue, shownTags.kinds, shownTags.senses)) issueChanged = true;
      const hadShownRow = (issue.items ?? []).some((item) => item && !item.channel &&
        normText(item.ask).toLowerCase() === ask.toLowerCase());
      const issueRows = reconcilePeerRows(issue.items ?? [], {
        ask, short, tags: shownTags, showId: id, from, oldAsk,
      });
      if (issueRows.changed) { issue.items = issueRows.rows; issueChanged = true; }
      replacedAsks.push(...issueRows.replacedAsks);
      const hasOpenRow = (issue.items ?? []).some((item) => item && !item.channel && item.ask && !itemDone(item));
      const wholeFallback = (issue.items ?? []).some((item) => item && !item.channel &&
        normText(item.ask).toLowerCase() === ask.toLowerCase() && item.fallback === true);
      if (hasOpenRow && issue.state !== "open") {
        issue.state = "open";
        delete issue.closed_at;
        clearAnswer(issue);
        issueChanged = true;
      }
      let asks: AskFile | undefined;
      try { asks = loadAskFile(cwd, session, issue.id); } catch { asks = undefined; }
      let asksChanged = false;
      if (asks) {
        const oldPrompt = String(asks.prompt || "");
        if (oldPrompt !== ask && (peerPlaceholderText(oldPrompt, id, from, oldAsk) || !oldPrompt)) {
          asks.prompt = ask;
          asksChanged = true;
        }
        if (String(asks.promptFull || "") !== fullAsk) {
          asks.promptFull = fullAsk;
          asksChanged = true;
        }
        const asksRows = reconcilePeerRows(asks.items ?? [], {
          ask, short, tags: shownTags, showId: id, from, oldAsk,
          addIfEmpty: !hadShownRow && hasOpenRow,
          fallbackWhenEmpty: wholeFallback,
        });
        if (asksRows.changed) { asks.items = asksRows.rows; asksChanged = true; }
        replacedAsks.push(...asksRows.replacedAsks);
        for (const row of asks.carried ?? []) {
          if (!row || typeof row !== "object") continue;
          const before = JSON.stringify([row.kinds, row.senses]);
          tagRow(row);
          if (JSON.stringify([row.kinds, row.senses]) !== before) asksChanged = true;
        }
      }
      const uniqueReplaced = [...new Set(replacedAsks.map(normText).filter((value) =>
        value && value.toLowerCase() !== ask.toLowerCase()))];
      if (asks && asksChanged) {
        const asksPath = join(p.asks, `${session}.${safeId(issue.id)}.json`);
        writeAsksFile(cwd, asksPath, asks, "pwf/plugin/issues.ts:resolvePeerShow");
        changed = true;
      }
      if (issueChanged) {
        issue.updatedAt = utcNow();
        assertOwnedWritable(cwd, issuePath);
        writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:resolvePeerShow");
        Object.assign(summary, summaryOf(issue, asks ?? {
          version: STATE_VERSION, issue: issue.id, prompt: "", title: issue.title, items: [], carried: [],
        } as AskFile));
        changed = true;
      }
      onResolved?.({ issueId: issue.id, fullAsk, ask, short, replacedAsks: uniqueReplaced });
    }
    if (changed) {
      assertOwnedWritable(cwd, p.index);
      writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:resolvePeerShow");
    }
    return changed;
  });
}

/** True when an open issue still has session-written/fallback rows or a running agent. */
export function issueHasOpenWork(issue: any): boolean {
  if (!issue || issue.state !== "open") return false;
  const items = Array.isArray(issue.items) ? issue.items : [];
  if (items.some((item: any) => item && !item.channel && item.ask && !itemDone(item))) return true;
  return (Array.isArray(issue.spawns) ? issue.spawns : []).some((spawn: any) =>
    spawn && spawn.state === "running");
}

/** The active work issue: the preferred open issue when it still has work, else the newest
 * open issue with written/fallback work, preferring session-written rows over fallback only. */
export function resolveCurrentWork(cwd: string, sessionId: string, preferredId?: string | null): { issue: IssueRecord; asks: AskFile } | undefined {
  let preferred: IssueRecord | undefined;
  if (preferredId) {
    try { preferred = loadIssue(cwd, sessionId, preferredId); } catch { preferred = undefined; }
  }
  const withAsks = (issue: IssueRecord) => ({ issue, asks: loadAskFile(cwd, sessionId, issue.id) });
  if (preferred) return withAsks(preferred);
  const ledger = loadOneSessionLedger(cwd, sessionId);
  if (ledger) {
    const open = ledger.issues.filter((issue) => issue && issue.state === "open");
    const written = open.filter((issue) => (issue.items ?? []).some((item: any) =>
      item && !item.channel && item.fallback !== true && item.ask && !itemDone(item)));
    const workable = open.filter((issue) => issueHasOpenWork(issue));
    const pick = written[written.length - 1] ?? workable[workable.length - 1] ?? open[open.length - 1];
    if (pick) return withAsks(pick);
  }
  return undefined;
}

/** Keep the reply to a question, the first or a corrected one, with its request, which stays open
 * until the session marks it.
 * `replied`: that turn is over, also when it ended without a reply. */
export function recordQuestionReply(cwd: string, sessionId: string, issueId: string, reply = ""): void {
  const question = withStateLock(cwd, () => {
    const target = join(paths(cwd).issues, `${safeId(sessionId)}.${safeId(issueId)}.json`);
    const issue = readJsonFile<IssueRecord>(target);
    if (openWrittenRow(issue)) return false;
    issue.replied = true;
    writeOwnedJson(cwd, target, issue, "pwf/plugin/issues.ts:recordQuestionReply");
    return true;
  });
  if (!question) return;
  recordAnswerReply(cwd, sessionId, issueId, reply);
  markReminderDue(cwd, sessionId, issueId);
}

/** A row that the session wrote itself and that is not finished. */
export function openWrittenRow(issue: any): boolean {
  return (issue?.items ?? []).some((item: any) =>
    item && !item.channel && item.ask && item.fallback !== true && !itemDone(item));
}

/** A question that had its reply and got no row but its own mark: nothing about it is judged again. */
export function repliedQuestion(issue: any): boolean {
  return Boolean(issue?.replied) && (issue.items ?? []).every((item: any) => !item || item.channel ||
    item.fallback === true || ["answered", "dropped"].includes(statusWord(item)) ||
    (itemDone(item) && sameAskText(item.ask, issue.askFull || issue.ask)));
}

export function loadAskFile(cwd: string, sessionId: string, issueId: string): AskFile {
  const path = asksPathFor(cwd, sessionId, issueId);
  let text: string;
  try {
    text = readBytesNoFollow(path).toString("utf8");
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    return reconstructAskFile(cwd, sessionId, issueId).file;
  }
  if (parseChecklistText(text).file) {
    try { return tagAskRows(JSON.parse(text)) as AskFile; } catch { /* fall through */ }
  }
  const lastGood = readLastGood(cwd, path);
  if (lastGood) {
    try { return tagAskRows(JSON.parse(lastGood.text)) as AskFile; } catch { /* fall through */ }
  }
  return reconstructAskFile(cwd, sessionId, issueId).file;
}

export function loadIssue(cwd: string, sessionId: string, issueId: string): IssueRecord {
  return readJsonFile<IssueRecord>(join(paths(cwd).issues, `${safeId(sessionId)}.${safeId(issueId)}.json`));
}

export function listSessionIssues(cwd: string, sessionId: string): IssueSummary[] {
  const indexPath = paths(cwd).index;
  if (!existsSync(indexPath)) return [];
  const index = readJsonFile<IssueIndex>(indexPath);
  return [...(index.sessions[safeId(sessionId)]?.issues ?? [])];
}

function writeSpawnState(cwd: string, sessionId: string, issueId: string, issue: IssueRecord): void {
  const p = paths(cwd);
  const session = safeId(sessionId);
  const id = safeId(issueId);
  const index = readJsonFile<IssueIndex>(p.index);
  const summary = index.sessions[session]?.issues.find((row) => row.id === id);
  if (summary) summary.updatedAt = issue.updatedAt;
  const issuePath = join(p.issues, `${session}.${id}.json`);
  assertOwnedWritable(cwd, issuePath);
  assertOwnedWritable(cwd, p.index);
  writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:spawn");
  writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:spawn");
}

export function startSpawn(cwd: string, sessionId: string, issueId: string,
  row: Omit<SpawnRow, "createdAt" | "updatedAt">): void {
  withStateLock(cwd, () => {
    const issue = loadIssue(cwd, sessionId, issueId);
    const now = utcNow();
    issue.spawns.push({ ...row, createdAt: now, updatedAt: now });
    issue.updatedAt = now;
    writeSpawnState(cwd, sessionId, issueId, issue);
  });
}

/** Re-open an existing spawn row for a resumed same-session run, or create it if missing. */
export function resumeSpawn(cwd: string, sessionId: string, issueId: string, spawnId: string,
  row: Omit<SpawnRow, "createdAt" | "updatedAt">): void {
  withStateLock(cwd, () => {
    const issue = loadIssue(cwd, sessionId, issueId);
    const now = utcNow();
    const existing = issue.spawns.find((spawn) => spawn.id === spawnId);
    if (existing) {
      existing.state = "running";
      existing.updatedAt = now;
      if (row.agent) existing.agent = row.agent;
      if (row.description !== undefined) existing.description = row.description;
      if (row.childSession) existing.childSession = row.childSession;
      if (Array.isArray(row.items)) existing.items = row.items;
      delete existing.error;
      delete existing.note;
    } else {
      issue.spawns.push({ ...row, createdAt: now, updatedAt: now });
    }
    issue.updatedAt = now;
    writeSpawnState(cwd, sessionId, issueId, issue);
  });
}

function waitsOnSpawn(issue: any, item: any, spawnId: string): boolean {
  return Boolean(item && !itemDone(item) &&
    (item.waitingOn === spawnId ||
      (["waiting", "blocked", "open"].includes(String(item.status || "").toLowerCase()) &&
        agentSpawnIdFor(issue, item, item.status, [spawnId]) === spawnId)));
}

/** The issue a spawn was started for, and the other open ones of the session: their rows may wait on it too. */
function issuesOfSpawn(cwd: string, sessionId: string, issueId: string): IssueRecord[] {
  return [loadIssue(cwd, sessionId, issueId),
    ...(loadOneSessionLedger(cwd, sessionId)?.issues ?? []).filter((issue) => issue.id !== issueId && issue.state === "open")];
}

/** True while an open issue or asks row is waiting on this spawn. */
export function spawnHasWaitingRow(cwd: string, sessionId: string, issueId: string, spawnId: string): boolean {
  return issuesOfSpawn(cwd, sessionId, issueId).some((issue) => rowWaitsOn(cwd, sessionId, issue, spawnId));
}

function rowWaitsOn(cwd: string, sessionId: string, issue: IssueRecord, spawnId: string): boolean {
  if ((issue.items ?? []).some((item: any) => waitsOnSpawn(issue, item, spawnId))) return true;
  const asksPath = join(paths(cwd).asks, `${safeId(sessionId)}.${safeId(issue.id)}.json`);
  try {
    if (!existsSync(asksPath)) return false;
    const asksData = readJsonFile<any>(asksPath);
    return (Array.isArray(asksData?.items) ? asksData.items : [])
      .some((item: any) => waitsOnSpawn(issue, item, spawnId));
  } catch {
    return false;
  }
}

/** Open the rows that waited on this spawn. True when one of them changed. */
function releaseRows(issue: IssueRecord, items: any, spawnId: string): boolean {
  let released = false;
  for (const item of Array.isArray(items) ? items : []) {
    if (!waitsOnSpawn(issue, item, spawnId)) continue;
    if (item.status !== "open") { item.status = "open"; released = true; }
    if (item.waitingOn) { delete item.waitingOn; released = true; }
  }
  return released;
}

export function finishSpawn(cwd: string, sessionId: string, issueId: string, spawnId: string,
  state: "returned" | "handoff", error?: string, note?: string): void {
  withStateLock(cwd, () => {
    for (const issue of issuesOfSpawn(cwd, sessionId, issueId)) {
      const row = issue.id === issueId ? issue.spawns.find((spawn) => spawn.id === spawnId) : undefined;
      if (!row && issue.id === issueId) throw new Error(`spawn row missing: ${spawnId}`);
      const asksPath = join(paths(cwd).asks, `${safeId(sessionId)}.${safeId(issue.id)}.json`);
      let asksData: any;
      try { if (existsSync(asksPath)) asksData = readJsonFile<any>(asksPath); } catch { asksData = undefined; }
      const asksReleased = releaseRows(issue, asksData?.items, spawnId);
      if (releaseRows(issue, issue.items, spawnId) || row) {
        issue.updatedAt = utcNow();
        if (row) {
          Object.assign(row, { state, error, updatedAt: issue.updatedAt });
          if (note) row.note = note;
          else delete row.note;
        }
        writeSpawnState(cwd, sessionId, issue.id, issue);
      }
      if (asksReleased) writeAsksFile(cwd, asksPath, asksData, "pwf/plugin/issues.ts:finishSpawn");
    }
  });
}

/** While a finished report waits for its check or delivery, keep its path on the running row. */
export function markSpawnReport(cwd: string, sessionId: string, issueId: string, spawnId: string,
  reportPath: string): void {
  withStateLock(cwd, () => {
    const issue = loadIssue(cwd, sessionId, issueId);
    const row = issue?.spawns?.find((spawn) => spawn.id === spawnId);
    if (!row || row.state === "returned") return;
    const now = utcNow();
    const line = `finished report saved: ${reportPath}`;
    row.note = line;
    row.error = line;
    row.pid = process.pid;
    const started = processStartTime(process.pid);
    if (started !== undefined) row.startTime = started;
    else delete row.startTime;
    row.updatedAt = now;
    issue.updatedAt = now;
    writeSpawnState(cwd, sessionId, issueId, issue);
  });
}

/** Record that the next session was told about these rows' saved reports. One write per issue. */
export function markSpawnReportsAnnounced(cwd: string, targets: Array<{ session: string; issue: string; spawn: string }>): void {
  if (!targets.length) return;
  const groups = new Map<string, { session: string; issue: string; spawns: Set<string> }>();
  for (const target of targets) {
    const session = safeId(target.session);
    const issue = safeId(target.issue);
    const key = session + "\0" + issue;
    let group = groups.get(key);
    if (!group) {
      group = { session, issue, spawns: new Set() };
      groups.set(key, group);
    }
    group.spawns.add(target.spawn);
  }
  withStateLock(cwd, () => {
    for (const group of groups.values()) {
      const record = loadIssue(cwd, group.session, group.issue);
      let changed = false;
      for (const spawn of record?.spawns ?? []) {
        if (!spawn || !group.spawns.has(spawn.id) || spawn.reportAnnounced) continue;
        spawn.reportAnnounced = true;
        changed = true;
      }
      if (changed) writeSpawnState(cwd, group.session, group.issue, record);
    }
  });
}

/** Issue rows rebuilt from the asks file: marks stay, and a released or held row the file lacks stays too. The
 * order of the record stays as well, because a row's number is its place there. */
function rowsKeepingRelease(issue: IssueRecord, items: AskItem[]): AskItem[] {
  const rows: AskItem[] = items.map((item) => ({ ...item }));
  for (const old of (issue.items ?? []).filter((item) => releaseUnchecked(item) || isHeld(item))) {
    const row = rows.find((item) => !item.channel && sameAskText(item.ask, old.ask));
    if (!row) rows.unshift(old);
    else if (!isHeld(old)) row.freed = old.freed;
    else if (!itemDone(row)) Object.assign(row, { status: old.status, quote: old.quote });
  }
  const before = (issue.items ?? []).map(rowName);
  const places = new Map(rows.map((row) => [row, takeOut(before, row) ?? before.length]));
  return rows.sort((a, b) => places.get(a)! - places.get(b)!);
}

/** What absorbFile knows a row by, and where that name stands in a list. Each entry counts once. */
const rowName = (row: AskItem): string => `${row.channel ?? ""}\n${askCut(row.ask)}`;
function takeOut(names: Array<string | undefined>, row: AskItem): number | undefined {
  const index = names.indexOf(rowName(row));
  if (index < 0) return undefined;
  names[index] = undefined;
  return index;
}

/** Append handoff/blueprint rows without duplicating their stable source ids. A step whose text stands in
 * the issue already gets a text of its own, or the next read of the file would merge the two. */
export function appendAskItems(cwd: string, sessionId: string, issueId: string, items: AskItem[]): number {
  return withStateLock(cwd, () => {
    const session = safeId(sessionId);
    const id = safeId(issueId);
    const asks = loadAskFile(cwd, session, id);
    const issue = loadIssue(cwd, session, id);
    const present = [...(issue.items ?? []), ...asks.items].filter((item) => item && !item.channel);
    const sources = new Set(present.map((item) => item.from).filter(Boolean));
    const forms = wholeMessageAskForms(issue, asks);
    const key = (ask: string) => askCut(ask).toLowerCase();
    const texts = new Set(present.map((item) => key(item.ask)));
    const additions = items.filter((item) => !item.from || !sources.has(item.from)).map((item) => {
      const ask = ownAsk(item.ask, (text) => texts.has(key(text)) || isWholeMessageAsk(text, forms));
      texts.add(key(ask));
      return tagRow({ ...item, ask });
    });
    if (!additions.length) return 0;
    for (const item of asks.items) if (item && typeof item === "object" && !item.channel) tagRow(item);
    // The file does not hold the request itself before it is split; the record does.
    const request = additions.some((item) => replacesRequest(issue, item)) ? []
      : openFallbackRows(issue, { includeAgents: true }).filter((item) =>
        !asks.items.some((row) => sameAskText(row.ask, item.ask))) as AskItem[];
    // The file holds the first open rows only; the finished ones and the rest are in the record.
    const inFile = asks.items.map(rowName);
    const others = (issue.items ?? []).filter((item) => (itemDone(item) || !item.fallback) &&
      takeOut(inFile, item) === undefined);
    asks.items.push(...additions);
    issue.items = rowsKeepingRelease(issue, [...request, ...others, ...asks.items]);
    issue.state = "open";
    clearAnswer(issue);
    issue.updatedAt = utcNow();
    const p = paths(cwd);
    const index = readJsonFile<IssueIndex>(p.index);
    const summary = index.sessions[session]?.issues.find((row) => row.id === id);
    if (!summary) throw new Error(`issue index row missing: ${session}/${id}`);
    Object.assign(summary, summaryOf(issue, asks));
    const asksPath = join(p.asks, `${session}.${id}.json`);
    const issuePath = join(p.issues, `${session}.${id}.json`);
    assertOwnedWritable(cwd, issuePath);
    assertOwnedWritable(cwd, p.index);
    writeAsksFile(cwd, asksPath, asks, "pwf/plugin/issues.ts:appendAskItems");
    writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:appendAskItems");
    writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:appendAskItems");
    return additions.length;
  });
}

/** Attach gate evidence to rows the session already marked done; never close open rows. */
export function closeWithGate(cwd: string, sessionId: string, issueId: string, evidenceRef: string): number {
  return withStateLock(cwd, () => {
    const session = safeId(sessionId);
    const id = safeId(issueId);
    const asks = loadAskFile(cwd, session, id);
    const issue = loadIssue(cwd, session, id);
    const missingFallback = (issue.items ?? []).filter((item) => item && !item.channel &&
      item.fallback === true && typeof item.ask === "string" && item.ask.trim() &&
      !asks.items.some((row) => row && !row.channel &&
        askCut(row.ask) === askCut(item.ask) && row.fallback === true));
    if (missingFallback.length) asks.items.unshift(...missingFallback.map((item) => ({ ...item })));
    let changed = 0;
    asks.items = asks.items.map((item) => {
      if (item.status !== "done" && item.status !== "answered") return item;
      if (item.evidence?.ref === evidenceRef) return item;
      changed += 1;
      return { ...item, evidence: { kind: "gate" as const, ref: evidenceRef } };
    });
    if (!changed) return 0;
    issue.items = rowsKeepingRelease(issue, asks.items);
    const openFallback = asks.items.some((item) => item && !item.channel &&
      item.fallback === true && item.ask && !itemDone(item));
    issue.state = openCount(asks) === 0 && !openFallback &&
      asks.items.some((item) => item.status === "done" || item.status === "answered") ? "closed" : "open";
    issue.updatedAt = utcNow();
    const p = paths(cwd);
    const index = readJsonFile<IssueIndex>(p.index);
    const summary = index.sessions[session]?.issues.find((row) => row.id === id);
    if (!summary) throw new Error(`issue index row missing: ${session}/${id}`);
    Object.assign(summary, summaryOf(issue, asks));
    const asksPath = join(p.asks, `${session}.${id}.json`);
    const issuePath = join(p.issues, `${session}.${id}.json`);
    assertOwnedWritable(cwd, issuePath);
    assertOwnedWritable(cwd, p.index);
    writeAsksFile(cwd, asksPath, asks, "pwf/plugin/issues.ts:closeWithGate");
    writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:closeWithGate");
    writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:closeWithGate");
    return changed;
  });
}

/** The words alone, whatever the case, the spacing and the punctuation. */
const plainWords = (value: unknown): string =>
  String(value ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** A text that the user typed himself, and when. */
export interface TypedText { text: string; at: string }

/** True when these words stand in a message that the user typed himself, later than the go he gave
 * for `issue`. One word alone says nothing unless it was the whole message; a script without spaces is
 * one long word. `typed`: what he typed for this turn, uncut. */
function userSaid(issues: any[], quote: unknown, issue: any, typed: TypedText[] = []): boolean {
  const words = plainWords(askCut(quote));
  const unspaced = /[^\x00-\x7f]{3}/.test(words);
  return Boolean(words) && [...issues.filter((row) => row?.typed)
    .map((row) => ({ text: issueAskFull(row), at: row.createdAt })), ...typed].some((message) => {
    if (issue?.goAt >= message.at) return false;
    const said = plainWords(message.text);
    return said === words || (unspaced ? said.includes(words)
      : words.includes(" ") && ` ${said} `.includes(` ${words} `));
  });
}

/** True when a message says nothing but the work of this held row, with or without a go. */
function ordersRow(text: string, item: any): boolean {
  const said = plainWords(text);
  const quote = plainWords(item.quote);
  if (!said || said.length > 2 * CARRY_ASK || /\?\s*$/.test(text) || (quote && said.includes(quote))) return false;
  const order = said.replace(/^(?:(?:ok|okay|yes|please|now|go ahead|go on|go) )+/, "").replace(/(?: (?:now|please))+$/, "");
  const whole = plainWords(item.ask);
  // Only words in front of the work can go: "do not push" is what is left of "do not push until I say go".
  return [whole, quote && whole.startsWith(quote) ? whole.slice(quote.length).trim() : whole]
    .some((form) => [said, order].includes(form));
}

/** True for a message of the user that has open rows and that the session was not yet asked about:
 * whether he wants it to wait (HOLD_LINE). */
export function holdUnasked(issue: any): boolean {
  return Boolean(issue?.typed) && !issue.holdAsked && issue.state === "open" &&
    (issue.items ?? []).some((item: any) => item && !item.channel && item.ask && !itemDone(item) && !isUserHeld(item));
}

/** Note that the session was asked. */
export function noteHoldAsked(cwd: string, sessionId: string, issueId: string): void {
  withStateLock(cwd, () => {
    const issue = loadIssue(cwd, sessionId, issueId);
    issue.holdAsked = true;
    writeOwnedJson(cwd, join(paths(cwd).issues, `${safeId(sessionId)}.${safeId(issueId)}.json`), issue,
      "pwf/plugin/issues.ts:noteHoldAsked");
  });
}

/** A message of the user that is a go and nothing else. */
export interface Go {
  /** It is the word "go" itself, not a longer form such as "yes, go ahead". */
  word: boolean;
  /** The turn it follows; missing when the session cannot be read. */
  last?: LastTurn;
}

export interface Release {
  /** How many rows are free now. */
  freed: number;
  /** The newest request that his message starts or goes on with. */
  issue?: string;
  /** The message was an order for exactly one held row. */
  ordered: boolean;
  /** His go, or an order typed during a turn, left held rows alone. */
  left: boolean;
}

const ownRows = (issue: any): any[] => (issue.items ?? []).filter((item: any) => item && !item.channel);

/** The held rows that a go has left alone, by name, now that the model is told. The next go frees exactly
 * these; until he types again the session cannot open them. */
export function leaveHeld(cwd: string, sessionId: string): string[] {
  return withStateLock(cwd, () => loadSessionIssues(cwd, sessionId).filter((issue) => issue.state === "open").flatMap((issue) => {
    const held = ownRows(issue).filter(isHeld);
    if (!held.length) return [];
    issue.goLeft = held.map((item) => askCut(item.ask));
    writeOwnedJson(cwd, join(paths(cwd).issues, `${safeId(sessionId)}.${safeId(issue.id)}.json`), issue, "pwf/plugin/issues.ts:leaveHeld");
    return held.map((item) => shortRowText(item.short, item.ask));
  }));
}

/** The words of a reply that only says that work waits. A word that is missing here costs him one more go and
 * starts nothing, so none goes in that can name other work: also, too, next, other, rest, all, ones. */
const WAIT_WORDS = new Set((
  "a acknowledged ahead alone alright am an and any anything approval are as at back be been before begin both " +
  "but by care confirm do doing don done explicit for free frees from get give given go going got green happen " +
  "happens has have hear held here hold holding i if in is it item its just keep keeping know leave leaving let " +
  "light list ll look looked m mark marked me my no not noted nothing now of off ok okay on once only or park " +
  "parked pause paused permission ping please problem proceed put re ready request right row run s say signal so " +
  "soon standing start started starting starts stay stays still sure t take task tell thanks that the them then " +
  "there these they this those till time to touch touched understood until untouched ve wait waiting waits want " +
  "was we when whenever will with without won word work yet you your").split(" "));
/** A verb of the row in another form: "deleting" for "delete". No plural, that is more than the row. */
const verbForm = (word: string): string => word.length > 4 ? word.replace(/(?:ing|ion|ed|e)$/, "") : word;

/** True when the turn before asked him something, invited a go, or was cut off, so that "go" can be about
 * that. It cannot when his message asked for nothing but the wait, and the reply asks no question and has only
 * words of the wait and of the held work. The whole reply counts: "say go and I'll do it" can be about the
 * sentence before. */
function askedElse(last: LastTurn, issues: any[]): boolean {
  if (last.cut || !last.asked) return last.cut;
  const rows = ownRows(issues.find((issue) => plainWords(issueAskFull(issue)) === plainWords(last.typed)) ?? {});
  const own = new Set(rows.flatMap((item) => plainWords(item.ask).split(" ").map(verbForm)));
  return !rows.some(isHeld) || rows.some((item) => !isHeld(item) && !["superseded", "dropped"].includes(statusWord(item))) ||
    QUESTION.test(last.said) || plainWords(last.said).split(" ").some((word) => !WAIT_WORDS.has(word) && !own.has(verbForm(word)));
}

/** The user has typed `text`. It frees every row of this session that waits for his answer. A held row
 * waits for a message that orders exactly its work, or for the word "go". A go that can be about something
 * else (an open question on the list, a turn that asked him something or was cut off) leaves it held, and
 * the next one frees it (`goLeft`). A longer go is often the answer to a question and frees no held row.
 * Nor does anything typed while a turn runs (`queued`): he can still take it back.
 * A go that frees no held row goes on with the request `current` when that has no status yet. The request
 * counts as freed by the same rule, because it can be a hold that the model has not marked.
 * A freed row gets its mark in the same write as its status, so a release that fails halfway
 * leaves no open row without one. */
export function releaseUserHeld(cwd: string, sessionId: string, text = "", go?: Go, current?: string, queued = false): Release {
  return withStateLock(cwd, () => {
    const session = safeId(sessionId);
    const p = paths(cwd);
    const issues = loadSessionIssues(cwd, session);
    const out: Release = { freed: 0, ordered: false, left: false };
    let index: IssueIndex | undefined;
    const now = utcNow();
    const open = issues.filter((issue) => issue.state === "open");
    const waiting = open.flatMap(ownRows).filter(isUserHeld);
    const held = waiting.filter(isHeld);
    const starts = Boolean(go) && held.length === waiting.length;
    const word = Boolean(go?.word) && !queued;
    const clear = word && starts && !(go!.last && askedElse(go!.last, open));
    // By text: a copy in a checklist can hold a longer row cut.
    const named = new Set(word ? open.flatMap((issue) => issue.goLeft ?? []) : []);
    const goFrees = (item: any): boolean => clear || named.has(askCut(item.ask));
    const freesHeld = held.some(goFrees);
    out.ordered = held.some((item) => ordersRow(text, item));
    out.left = held.some((item) => !goFrees(item)) && (Boolean(go) || queued && out.ordered);
    const frees = (item: any): boolean => isUserHeld(item) && (!isHeld(item) || goFrees(item) || !queued && ordersRow(text, item));
    // A go that leaves rows held is no request of its own, unless something else is unfinished that it can be for.
    const unfinished = (issue: any) => !repliedQuestion(issue) && ownRows(issue).some((item) =>
      !itemDone(item) && !isHeld(item) && !["blocked", "decision", "standing"].includes(statusWord(item)));
    const alone = out.left && (queued || !open.some(unfinished)) ? open.find((issue) => ownRows(issue).some(isHeld)) : undefined;
    const release = (item: any) => {
      item.status = "open";
      if (/^user$/i.test(String(item.waitingOn ?? "").trim())) delete item.waitingOn;
      delete item.quote;
      item.freed = now;
    };
    for (const issue of issues) {
      if (!issue) continue;
      // A closed issue's file can still carry a held copy that would hold the row again.
      const closed = issue.state === "closed";
      const asksPath = join(p.asks, `${session}.${safeId(issue.id)}.json`);
      let asksData: any;
      let asksChanged = false;
      if (existsSync(asksPath)) {
        try { asksData = JSON.parse(readBytesNoFollow(asksPath).toString("utf8")); }
        catch { asksData = undefined; }
        if (asksData && typeof asksData === "object") {
          for (const list of [asksData.items, asksData.carried]) {
            for (const item of Array.isArray(list) ? list : []) {
              if (!item || item.channel || !frees(item) || (item.session && item.session !== session)) continue;
              release(item);
              asksChanged = true;
            }
          }
        }
      }
      const rows = closed ? [] : ownRows(issue);
      const unsettled = starts && !freesHeld && issue.id === current && issue.typed && !closed && !issue.spawns?.length &&
        !repliedQuestion(issue);
      const whole = unsettled ? openFallbackRows(issue).filter((item) => !isHeld(item)) : [];
      if (unsettled && (whole.length || holdUnasked(issue))) out.issue = issue.id;
      const started = Boolean(unsettled && clear && holdUnasked(issue));
      const freed = rows.filter((item) => clear && whole.includes(item) || frees(item));
      if (freed.length) {
        freed.forEach(release);
        out.freed += freed.length;
      }
      // What was done before asks for nothing in the turn of this go.
      if (freed.length || issue === alone) for (const item of rows) if (itemDone(item)) item.freed ??= "checked";
      if (freed.length || started) {
        out.issue = issue.id;
        issue.holdAsked = true;
        if (clear || rows.some((item) => named.has(askCut(item.ask)))) issue.goAt = now;
      }
      const unmark = Boolean(issue.goLeft || issue === alone) && !(go && queued);
      if (unmark) delete issue.goLeft;
      if (!asksChanged && !freed.length && !started && !unmark) continue;
      if (asksChanged && asksData) {
        // The model may have written the file last: what it wrote is in asksData.
        writeAsksFile(cwd, asksPath, asksData, "pwf/plugin/issues.ts:releaseUserHeld");
      }
      if (freed.length || started || unmark) {
        issue.updatedAt = now;
        const issuePath = join(p.issues, `${session}.${safeId(issue.id)}.json`);
        assertOwnedWritable(cwd, issuePath);
        writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:releaseUserHeld");
        if (!index) {
          const indexPath = p.index;
          index = existsSync(indexPath) ? readJsonFile<IssueIndex>(indexPath) : undefined;
        }
        const summary = index?.sessions[session]?.issues.find((row) => row.id === issue.id);
        if (summary) {
          Object.assign(summary, summaryOf(issue, asksData ?? {
            version: STATE_VERSION, issue: issue.id, prompt: "", title: issue.title, items: [], carried: [],
          } as AskFile));
        }
      }
    }
    if (index) {
      assertOwnedWritable(cwd, p.index);
      writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:releaseUserHeld");
    }
    if (alone) out.issue ??= alone.id;
    return out;
  });
}

/** This session's released rows that are finished but not checked. */
export function finishedReleasedRows(cwd: string, sessionId: string):
  Array<{ session: string; issue: IssueRecord; row: any }> {
  const session = safeId(sessionId);
  return (loadOneSessionLedger(cwd, session)?.issues ?? []).flatMap((issue) =>
    (issue.items ?? []).filter((row) => row && !row.channel && releaseUnchecked(row) && itemDone(row))
      .map((row) => ({ session, issue, row })));
}

/** End one row's check, unless the row was reopened or released again since it was read. */
export function settleReleased(cwd: string, sessionId: string, issueId: string, checked: any,
  mark = "checked"): void {
  withStateLock(cwd, () => {
    const issue = loadIssue(cwd, sessionId, issueId);
    const row = (issue.items ?? []).find((item) => item && !item.channel && itemDone(item) &&
      item.freed === checked.freed && sameAskText(item.ask, checked.ask));
    if (!row) return;
    row.freed = mark;
    writeOwnedJson(cwd, join(paths(cwd).issues, `${safeId(sessionId)}.${safeId(issueId)}.json`), issue,
      "pwf/plugin/issues.ts:settleReleased");
  });
}

/** Source checklist prompt for this turn's issue file. */
export function checklistPrompt(cwd: string, sessionId: string, issueId: string): string {
  const session = safeId(sessionId);
  const file = join(paths(cwd).asks, `${session}.${safeId(issueId)}.json`);
  let carried: any[] = [];
  try { carried = loadAskFile(cwd, session, issueId).carried ?? []; } catch { /* no file */ }
  const issues = loadSessionIssues(cwd, session);
  const ledger: any = { sessionID: session, issues };
  const untitled = untitledIssues(ledger, issueId);
  const issue = loadIssue(cwd, session, issueId);
  const reminder = consumeReminder(cwd, session);
  if (issue?.brief) return briefLine(file, issueId, carried.length) + reminder;
  return ASKS_RULES + "\n" + headLine(file, { issue: issueId, rules: false, carried, untitled }) + reminder;
}

/** Mark a user message that ended without a session-written row for one later reminder. */
export function markReminderDue(cwd: string, sessionId: string, issueId: string): void {
  withStateLock(cwd, () => {
    const session = safeId(sessionId);
    const issue = loadIssue(cwd, session, issueId);
    if (!issue || issue.state !== "open" || fromAgent(issue) || issue.reminder) return;
    const items = issue.items ?? [];
    const fallback = items.some((item) => item.fallback === true && item.ask && !itemDone(item) &&
      !isUserHeld(item));
    const real = items.some((item) => !item.fallback && !item.channel && !itemDone(item) &&
      !isUserHeld(item));
    if (!fallback || real) return;
    issue.reminder = "due";
    issue.updatedAt = utcNow();
    const issuePath = join(paths(cwd).issues, `${session}.${safeId(issueId)}.json`);
    assertOwnedWritable(cwd, issuePath);
    writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:markReminderDue");
  });
}

/** Say a due reminder once, then persist `told` so it cannot repeat across a restart. */
export function consumeReminder(cwd: string, sessionId: string): string {
  return withStateLock(cwd, () => {
    const session = safeId(sessionId);
    const issues = loadSessionIssues(cwd, session);
    const due = new Set(issues.filter((issue) => issue.reminder === "due" &&
      (issue.items ?? []).some((item) => item.fallback === true && !itemDone(item) &&
        !isUserHeld(item)))
      .map((issue) => issue.id));
    const line = reminderLine({ sessionID: session, issues });
    if (!line || !due.size) return line;
    const p = paths(cwd);
    const index = readJsonFile<IssueIndex>(p.index);
    for (const issue of issues) {
      if (!due.has(issue.id)) continue;
      const issuePath = join(p.issues, `${session}.${safeId(issue.id)}.json`);
      assertOwnedWritable(cwd, issuePath);
      writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:consumeReminder");
      const summary = index.sessions[session]?.issues.find((row) => row.id === issue.id);
      if (summary) summary.updatedAt = issue.updatedAt;
    }
    writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:consumeReminder");
    return line;
  });
}

function closeIfFinished(issue: IssueRecord, at?: string | null): boolean {
  if (!issue || issue.state === "closed") return false;
  const items = issue.items ?? [];
  if (!items.length) return false;
  if ((issue.spawns ?? []).some((spawn) => spawn && spawn.state === "running")) return false;
  if (items.some((item) => !itemDone(item))) return false;
  issue.state = "closed";
  issue.closed_at = issue.closed_at || at || null;
  issue.updatedAt = at || issue.updatedAt;
  return true;
}

/** Absorb forward checklist marks written by the session, prune finished rows, sync issue/index.
 * `marked`: the ask workforce_done has just marked. */
export function absorbSessionChecklist(cwd: string, sessionId: string, issueId: string, marked?: string): number {
  return withStateLock(cwd, () => {
    const session = safeId(sessionId);
    const id = safeId(issueId);
    const asksPath = join(paths(cwd).asks, `${session}.${id}.json`);
    if (!existsSync(asksPath)) return 0;
    const rawText = readBytesNoFollow(asksPath).toString("utf8");
    const raw = readChecklist(rawText);
    if (!raw) return 0;
    const known = knownRows(cwd, asksPath);
    const earlier = earlierRowStates(cwd, asksPath);
    const issues = loadSessionIssues(cwd, session);
    let issue = issues.find((row) => row && row.id === id);
    if (!issue) { issue = loadIssue(cwd, session, id); issues.push(issue); }
    const before = new Map(issues.map((row) => [row.id, JSON.stringify(row)]));
    const ledger: any = { sessionID: session, issues };
    const at = utcNow();
    const forms = wholeMessageAskForms(issue, raw);
    const peerFromName = String(issue?.peer?.from || "");
    const peerShowId = String(issue?.peer?.show || "").trim() ||
      (/\bagent-say show ([0-9]+-[0-9]+)\b/.exec(String(issue?.ask || ""))?.[1] ?? "");
    const isPlaceholderRow = (row: any) => Boolean(row && issue?.peer && (
      peerPlaceholderText(row.ask, peerShowId, peerFromName) ||
      (row.short && peerPlaceholderText(row.short, peerShowId, peerFromName))));
    const isWholeRow = (row: any) => Boolean(row && !row.channel && row.ask &&
      row.toolAdded !== true && isWholeMessageAsk(row.ask, forms));
    const modelRowsPresent = raw.items.some((row: any) => replacesRequest(issue, row) &&
      row.toolAdded !== true && !isWholeMessageAsk(row.ask, forms) && !isPlaceholderRow(row));
    const splitMark = (issue.items ?? []).find((row) => releaseUnchecked(row) && isWholeRow(row))?.freed;
    // So does a hold on the whole message.
    const splitHold = (issue.items ?? []).find((row) => isHeld(row) && isWholeRow(row))?.quote;
    let droppedRawWhole = false;
    let droppedIssueWhole = false;
    if (modelRowsPresent) {
      const keptRaw = raw.items.filter((row: any) => !isWholeRow(row));
      if (keptRaw.length !== raw.items.length) { raw.items = keptRaw; droppedRawWhole = true; }
      // A row with a number is closed instead: the rows after it keep theirs.
      for (const row of (issue.items ?? []).filter((item: any) => isWholeRow(item) && item.fallback !== true)) {
        if (itemDone(row) && !releaseUnchecked(row)) continue;
        if (!itemDone(row)) row.status = "superseded";
        delete row.freed;
        delete row.quote;
        droppedIssueWhole = true;
      }
      const keptIssue = (issue.items ?? []).filter((row: any) => !isWholeRow(row) || row.fallback !== true);
      if (keptIssue.length !== (issue.items ?? []).length) { issue.items = keptIssue; droppedIssueWhole = true; }
    }
    // Only what the session edited is a mark. Every other row is a copy, maybe an old one: it takes
    // the status of the issue record instead of overwriting it. So does an edit that only repeats
    // an earlier state, where it would reopen a finished row or free one that the user holds.
    const recorded = (row: any, carried: boolean): any => {
      const owner = carried ? issues.find((entry) => entry.id === row.issue) : issue;
      const rows = (owner?.items ?? []).filter((item: any) => item && !item.channel && askCut(item.ask) === row.ask);
      return rows.find((item: any) => item.fallback !== true) ?? rows[0];
    };
    // And nothing written into the file lifts a hold: only the user does.
    const undoes = (row: any, item: any) => !itemDone(row) && !sameAskText(row.ask, marked) &&
      (isHeld(item) && !isHeld(row) ||
        (itemDone(item) || (isUserHeld(item) && !isUserHeld(row))) && earlier.has(rowState(row)));
    // A hold in the file counts only with words that the user typed. A handoff brings one from another
    // session; where that has no record here, the row waits as a decision and is not started.
    const checkHold = (row: any, item: any, owner: any): void => {
      if (isHeld(item)) row.quote = item.quote;
      else if (!userSaid(issues, row.quote, owner)) {
        const loaded = row.from && !item;
        if (loaded && userSaid([...loadAllSessionLedgers(cwd).values()].flatMap((entry) => entry.issues), row.quote, undefined)) return;
        row.status = loaded ? "decision" : statusWord(item) || "open";
        delete row.quote;
      }
    };
    const rawBefore = JSON.stringify(raw);
    // Rows of another session leave the file. Only the one that a handoff has just replaced counts.
    const replaced = foreignCarried(raw.carried.filter((row: any) =>
      statusWord(row) === "superseded" && !known.has(JSON.stringify(row))), session);
    raw.carried = raw.carried.filter((row: any) => !row.session || row.session === session);
    const copies = new Map<any, boolean>();
    for (const [rows, carried] of [[raw.items, false], [raw.carried, true]] as const) {
      for (const row of rows) {
        const item = recorded(row, carried);
        if (!item || !(known.has(JSON.stringify(row)) || undoes(row, item))) continue;
        // absorbFile drops an unsplit request that the file no longer holds, so that row stays in.
        if (!carried && row.fallback === true) row.status = statusWord(item) || "open";
        else copies.set(row, carried);
      }
    }
    const edited = (row: any) => !copies.has(row);
    for (const [rows, carried] of [[raw.items, false], [raw.carried, true]] as const) {
      for (const row of rows.filter(edited)) {
        if (itemDone(row) || sameAskText(row.ask, marked)) continue;
        const item = recorded(row, carried);
        if (splitHold && modelRowsPresent && !carried && !item && !isHeld(row)) {
          Object.assign(row, { status: "held", quote: splitHold });
        } else if (isHeld(row)) checkHold(row, item, carried ? issues.find((entry) => entry.id === row.issue) : issue);
      }
    }
    const changed = absorbFile(ledger, id, { ...raw, items: raw.items.filter(edited),
      carried: raw.carried.filter(edited) }, { at, freed: splitMark }) || droppedRawWhole || droppedIssueWhole;
    let closed = 0;
    for (const row of issues) {
      // Open rows make a question work, and work is judged when it is finished.
      if (row.replied && openWrittenRow(row)) { delete row.replied; clearAnswer(row); }
      if (closeIfFinished(row, at)) closed += 1;
      if (issueIsAnswered(row) && !row.answerDigest) {
        const proof = (row.items || []).find((item: any) =>
          item && !item.channel && typeof item.proof === "string" && item.proof.trim())?.proof;
        if (proof) {
          row.answerReply = String(proof).trim();
          row.answerDigest = replyDigest(proof);
          row.answeredAt = row.answeredAt || at;
        }
      }
    }
    // Close the replaced rows in the session where they live.
    for (const [foreignSession, rows] of Object.entries(replaced)) {
      try {
        const target = loadOneSessionLedger(cwd, foreignSession);
        if (!target) continue;
        const beforeForeign = new Map(target.issues.map((row) => [row.id, JSON.stringify(row)]));
        const oldUpdated = new Map(target.issues.map((row) => [row.id, row.updatedAt]));
        if (absorbCarried(target as any, rows, { at })) {
          for (const row of target.issues) closeIfFinished(row, at);
          for (const row of target.issues) {
            if (oldUpdated.has(row.id)) row.updatedAt = oldUpdated.get(row.id) || row.updatedAt;
          }
          const changedForeign = target.issues.filter((row) =>
            beforeForeign.get(row.id) !== JSON.stringify(row));
          for (const row of changedForeign) {
            const path = join(paths(cwd).issues, `${safeId(foreignSession)}.${safeId(row.id)}.json`);
            assertOwnedWritable(cwd, path);
            writeOwnedJson(cwd, path, row, "pwf/plugin/issues.ts:absorbSessionChecklist");
          }
        }
      } catch { /* a missing foreign record is not a reason to fail this turn */ }
    }
    for (const [row, carried] of copies) {
      const item = recorded(row, carried);
      if (!item) continue;
      const status = carried && item.fallback === true && !itemDone(item) ? TRACKED : statusWord(item) || "open";
      if (row.status === status && (!row.proof || row.proof === askCut(item.proof))) continue;
      row.status = status;
      copyQuote(row, item);
      for (const field of ["proof", "reason", "waitingOn"]) {
        if (item[field]) row[field] = askCut(item[field]);
        else delete row[field];
      }
    }
    const pruned = pruneFile(raw);
    let readText = rawText;
    rememberRows(cwd, asksPath, rawText);
    if (pruned !== raw || droppedRawWhole || JSON.stringify(raw) !== rawBefore) {
      const next = {
        version: 1, issue: pruned.issue || id, prompt: pruned.prompt,
        ...(pruned.promptFull ? { promptFull: pruned.promptFull } : {}), title: pruned.title,
        items: pruned.items, carried: pruned.carried, titles: pruned.titles,
      };
      writeOwnedJsonAdopting(cwd, asksPath, next, "pwf/plugin/issues.ts:absorbSessionChecklist");
      readText = JSON.stringify(next, null, 2) + "\n";
    }
    const changedIssues = issues.filter((row) => before.get(row.id) !== JSON.stringify(row));
    if (!changed && !closed && !changedIssues.length) {
      saveLastGood(cwd, asksPath, readText);
      return 0;
    }
    const p = paths(cwd);
    const index = readJsonFile<IssueIndex>(p.index);
    assertOwnedWritable(cwd, p.index);
    for (const row of changedIssues) {
      const asks = loadAskFile(cwd, session, row.id);
      const issuePath = join(p.issues, `${session}.${safeId(row.id)}.json`);
      assertOwnedWritable(cwd, issuePath);
      writeOwnedJson(cwd, issuePath, row, "pwf/plugin/issues.ts:absorbSessionChecklist");
      const summary = index.sessions[session]?.issues.find((item) => item.id === row.id);
      if (summary) Object.assign(summary, summaryOf(row, asks ?? {
        version: STATE_VERSION, issue: row.id, prompt: "", title: row.title, items: [], carried: [],
      }));
    }
    writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:absorbSessionChecklist");
    saveLastGood(cwd, asksPath, readText);
    return 1;
  });
}


/** Mutate one row in its home issue file, keyed by session/issue/ask. */
export function updateQueueItem(cwd: string, currentSession: string, row: any, change: (item: any) => void): boolean {
  const session = safeId(row.session || currentSession);
  const issueId = safeId(row.issue);
  const target = join(paths(cwd).issues, `${session}.${issueId}.json`);
  if (!existsSync(target)) return false;
  return withStateLock(cwd, () => {
    const issue = readJsonFile<IssueRecord>(target);
    const key = askCut(row.ask);
    const item = (issue.items || []).find((entry: any) => entry && !entry.channel &&
      askCut(entry.ask) === key && !itemDone(entry));
    if (!item) return false;
    change(item);
    if (!row.session || row.session === currentSession) issue.updatedAt = utcNow();
    const p = paths(cwd);
    let index: IssueIndex | undefined;
    if (existsSync(p.index)) {
      const currentIndex = readJsonFile<IssueIndex>(p.index);
      const summary = currentIndex.sessions[session]?.issues.find((entry) => entry.id === issueId);
      if (summary) {
        Object.assign(summary, summaryOf(issue, {
          version: STATE_VERSION, issue: issueId, prompt: "", title: issue.title, items: [], carried: [],
        } as AskFile));
        index = currentIndex;
      }
    }
    assertOwnedWritable(cwd, target);
    if (index) assertOwnedWritable(cwd, p.index);
    writeOwnedJson(cwd, target, issue, "pwf/plugin/issues.ts:updateQueueItem");
    if (index) writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:updateQueueItem");
    return true;
  });
}

/** Normalize an ask the way checklist matching does: collapsed whitespace, case-insensitive. */
function sameAskText(left: unknown, right: unknown): boolean {
  const key = (value: unknown) => askCut(value).toLowerCase();
  const target = key(right);
  return Boolean(target) && key(left) === target;
}

/** Close user-held copies of a just-finished ask in this session's other open issues so the
 * next user message cannot free them or the loop order the same work a second time. */
function closeHeldSiblings(cwd: string, sessionId: string, markedIssueId: string, markedAsk: string,
  terminal: { status: string; proof?: string; evidence?: unknown }): number {
  if (!itemDone({ ask: markedAsk, status: terminal.status })) return 0;
  const session = safeId(sessionId);
  const markedId = safeId(markedIssueId);
  const now = utcNow();
  return withStateLock(cwd, () => {
    const p = paths(cwd);
    const issues = loadSessionIssues(cwd, session);
    let index: IssueIndex | undefined;
    let indexChanged = false;
    let changedIssues = 0;
    for (const issue of issues) {
      if (!issue || issue.state !== "open" || safeId(issue.id) === markedId) continue;
      const asksPath = join(p.asks, `${session}.${safeId(issue.id)}.json`);
      let asksData: any;
      let asksChanged = false;
      if (existsSync(asksPath)) {
        try { asksData = JSON.parse(readBytesNoFollow(asksPath).toString("utf8")); }
        catch { asksData = undefined; }
        if (asksData && typeof asksData === "object") {
          for (const list of [asksData.items, asksData.carried]) {
            for (const item of Array.isArray(list) ? list : []) {
              if (!item || item.channel || !isUserHeld(item) || !sameAskText(item.ask, markedAsk)) continue;
              item.status = terminal.status;
              if (terminal.proof !== undefined) {
                if (terminal.proof) item.proof = terminal.proof;
                else delete item.proof;
              }
              if (terminal.evidence && typeof terminal.evidence === "object") {
                item.evidence = { ...(terminal.evidence as any) };
              }
              delete item.waitingOn;
              if (item.fallback === true) delete item.fallback;
              asksChanged = true;
            }
          }
        }
      }
      let issueChanged = false;
      for (const item of issue.items ?? []) {
        if (!item || item.channel || !isUserHeld(item) || !sameAskText(item.ask, markedAsk)) continue;
        item.status = terminal.status;
        if (item.freed) stampItem(issue, item, now);
        if (terminal.proof !== undefined) {
          if (terminal.proof) item.proof = terminal.proof;
          else delete item.proof;
        }
        if (terminal.evidence && typeof terminal.evidence === "object") {
          item.evidence = { ...(terminal.evidence as any) };
        }
        delete item.waitingOn;
        if (item.fallback === true) delete item.fallback;
        issueChanged = true;
      }
      if (!asksChanged && !issueChanged) continue;
      changedIssues += 1;
      if (asksChanged && asksData) {
        writeAsksFile(cwd, asksPath, asksData, "pwf/plugin/issues.ts:closeHeldSiblings");
      }
      if (issueChanged) {
        issue.updatedAt = now;
        closeIfFinished(issue, now);
        const issuePath = join(p.issues, `${session}.${safeId(issue.id)}.json`);
        assertOwnedWritable(cwd, issuePath);
        writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:closeHeldSiblings");
        if (!index) {
          index = existsSync(p.index) ? readJsonFile<IssueIndex>(p.index) : undefined;
        }
        const summary = index?.sessions[session]?.issues.find((row) => row.id === issue.id);
        if (summary) {
          Object.assign(summary, summaryOf(issue, asksData ?? {
            version: STATE_VERSION, issue: issue.id, prompt: "", title: issue.title, items: [], carried: [],
          } as AskFile));
          indexChanged = true;
        }
      }
    }
    if (indexChanged && index) {
      assertOwnedWritable(cwd, p.index);
      writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:closeHeldSiblings");
    }
    return changedIssues;
  });
}

/** Tick or add one checklist row safely, then absorb marks and close finished issues immediately. */
export interface MarkAskResult {
  issueId: string;
  targetIssue: string;
  targetSession: string;
  path: string;
  ask: string;
  short: string;
  item: string;
  status: string;
  proof?: string;
  location: "items" | "carried" | "added";
  closed: boolean;
  openCount: number;
  fallbackPending: boolean;
}
export function markAskRow(cwd: string, sessionId: string, issueId: string,
  input: { item: string; status: string; proof?: string; quote?: string; typed?: TypedText[] }): MarkAskResult {
  const session = safeId(sessionId);
  const id = safeId(issueId);
  const asksPath = asksPathFor(cwd, session, id);
  const rawItem = String(input?.item ?? "").trim();
  if (!rawItem) throw new Error("item is required");
  const rawStatus = String(input?.status ?? "").trim().toLowerCase().replace(/\.+$/, "");
  const status = /^waiting\s*:\s*user$/.test(rawStatus) ? "waiting: user" : rawStatus;
  if (!ASK_STATUSES.includes(status as any)) {
    throw new Error(`unknown ask status: ${status || "(empty)"}; use one of ${ASK_STATUSES.join(", ")}`);
  }
  const proof = input.proof === undefined || input.proof === null ? undefined : askCut(input.proof);
  const itemText = askCut(rawItem);
  const result = withStateLock(cwd, () => {
    let data: any;
    if (existsSync(asksPath)) {
      const text = readBytesNoFollow(asksPath).toString("utf8");
      if (parseChecklistText(text).file) {
        data = JSON.parse(text);
      } else {
        const lastGood = readLastGood(cwd, asksPath);
        if (lastGood) data = JSON.parse(lastGood.text);
        else data = JSON.parse(reconstructAskFile(cwd, session, id).text);
      }
    } else {
      data = JSON.parse(reconstructAskFile(cwd, session, id).text);
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
    data.version = data.version ?? 1;
    data.issue = data.issue || id;
    if (typeof data.prompt !== "string") data.prompt = "";
    if (typeof data.title !== "string") data.title = "";
    if (!Array.isArray(data.items)) data.items = [];
    if (!Array.isArray(data.carried)) data.carried = [];
    for (const item of data.items) {
      if (item && typeof item === "object" && !item.channel) tagRow(item);
    }
    for (const row of data.carried) {
      if (row && typeof row === "object" && !row.channel) tagRow(row);
    }
    // No text finds a row of another session; the absorb below takes these out of the file.
    const isForeign = (row: any) => Boolean(row?.session) && row.session !== session;
    const foreign = data.carried.filter(isForeign);
    data.carried = data.carried.filter((row: any) => !isForeign(row));
    const norm = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const normalizeNeedle = (value: unknown) => {
      let text = norm(value);
      if (text.endsWith("...")) text = text.slice(0, -3).trim();
      return text;
    };
    // An open fallback row holds the whole prompt. Keep it in the live checklist while
    // workforce_done adds or ticks a row, unless the asks file already carries the model's
    // own split rows (non-fallback rows with no fallback row).
    let currentIssue: IssueRecord | undefined;
    try { currentIssue = readJsonFile<IssueRecord>(join(paths(cwd).issues, `${session}.${id}.json`)); }
    catch { currentIssue = undefined; }
    const pendingFallback = currentIssue ? openFallbackRows(currentIssue, { includeAgents: true }) : [];
    const hasWorkRows = data.items.some((entry: any) => replacesRequest(currentIssue, entry));
    const hasFallbackRows = data.items.some((entry: any) => entry && !entry.channel &&
      entry.fallback === true && String(entry.ask ?? "").trim());
    if (pendingFallback.length && (!hasWorkRows || hasFallbackRows)) {
      for (const fallback of pendingFallback) {
        const ask = String(fallback.ask ?? "").trim();
        if (!ask) continue;
        if (data.items.some((entry: any) => entry && !entry.channel &&
          entry.fallback === true && norm(entry.ask) === norm(ask))) continue;
        const injected: any = { ask, status: String(fallback.status || "open"), fallback: true };
        if (typeof fallback.short === "string" && fallback.short.trim()) injected.short = fallback.short;
        if (Array.isArray(fallback.kinds)) injected.kinds = fallback.kinds.slice();
        if (Array.isArray(fallback.senses)) injected.senses = fallback.senses.slice();
        data.items.push(tagRow(injected));
      }
    }
    const needle = normalizeNeedle(rawItem);
    const cutNeedle = normalizeNeedle(itemText);
    const exactAsk = (entry: any) => Boolean(entry && typeof entry === "object" && !entry.channel &&
      (norm(entry.ask) === needle || norm(entry.ask) === cutNeedle));
    const exactShort = (entry: any) => Boolean(entry && typeof entry === "object" && !entry.channel &&
      norm(entry.ask) && norm(shortRowText(entry.short, entry.ask)) === needle);
    const partialAsk = (entry: any) => Boolean(entry && typeof entry === "object" && !entry.channel &&
      entry.fallback !== true && norm(entry.ask) && norm(entry.ask).includes(needle));
    let location: MarkAskResult["location"] = "items";
    let row: any = data.items.find(exactAsk);
    if (!row) {
      row = data.carried.find(exactAsk);
      if (row) location = "carried";
    }
    // The checklist file shows only the first rows of the queue. A job left out of it is still open
    // on its own issue: tick that one, never a finished copy here. Its exact text wins over a
    // partial match on a shown row.
    let queued: any[] | undefined;
    const hiddenRow = (matches: (entry: any) => boolean): any => {
      queued ??= queueForSession(cwd, session, id).rows
        .filter((entry: any) => entry?.item && entry.issue !== id);
      const hits = queued.filter(matches);
      if (hits.length !== 1) return undefined;
      const found = carriedRow(hits[0]);
      data.carried.push(found);
      location = "carried";
      return found;
    };
    if (!row) row = hiddenRow(exactAsk);
    if (!row) {
      const matches = [
        ...data.items.filter(exactShort).map((entry: any) => ({ entry, location: "items" as const })),
        ...data.carried.filter(exactShort).map((entry: any) => ({ entry, location: "carried" as const })),
      ];
      if (matches.length === 1) {
        row = matches[0].entry;
        location = matches[0].location;
      } else if (matches.length > 1) {
        const asks = matches.map((match) => String(match.entry.ask || "")).filter(Boolean);
        throw new Error(`item "${rawItem}" matches the short text of ${matches.length} rows; ` +
          `use the full ask text instead: ${asks.join(" | ")}`);
      }
    }
    if (!row) row = hiddenRow((entry) => exactShort({ ...entry.item, ask: entry.ask }));
    if (!row) {
      const matches = data.items.filter(partialAsk);
      if (matches.length === 1) row = matches[0];
    }
    if (!row) {
      const matches = data.carried.filter(partialAsk);
      if (matches.length === 1) { row = matches[0]; location = "carried"; }
    }
    if (!row && currentIssue?.peer) {
      // A stale pointer/read-placeholder label still names the one shown peer row.
      const peer: any = currentIssue.peer;
      const from = String(peer.from || "");
      const showId = String(peer.show || "").trim() ||
        (/\bagent-say show ([0-9]+-[0-9]+)\b/.exec(String(currentIssue.ask || ""))?.[1] ?? "");
      const stale = peerPlaceholderText(rawItem, showId, from) ||
        (itemText !== rawItem && peerPlaceholderText(itemText, showId, from));
      if (stale) {
        const candidates = data.items.filter((entry: any) => entry && typeof entry === "object" &&
          !entry.channel && entry.ask && !peerPlaceholderText(entry.ask, showId, from));
        if (candidates.length === 1) row = candidates[0];
      }
    }
    // A row that still holds a whole message with several jobs is never closed by a part of it.
    if (!row) row = hiddenRow((entry) => partialAsk({ ...entry.item, ask: entry.ask,
      fallback: entry.item.fallback === true &&
        (countAsks(entry.ask).count >= 2 || /(?:^|\s)2[.)]\s/.test(String(entry.ask))) }));
    let targetIssue = id;
    if (!row) {
      row = tagRow({ ask: itemText, status, toolAdded: true });
      data.items.push(row);
      location = "added";
    } else if (location === "carried") {
      if (typeof row.issue === "string" && row.issue.trim()) targetIssue = row.issue.trim();
    }
    const issues = loadSessionIssues(cwd, session);
    const owner = issues.find((issue) => issue.id === targetIssue);
    const record = (owner?.items ?? []).find((item) => item && !item.channel && sameAskText(item.ask, row.ask));
    if (status === "held") {
      if (!isHeld(record) && !userSaid(issues, input.quote, owner, input.typed)) {
        throw new Error('not held: "quote" must be the words that ask you to wait, two or more, copied from a message that the ' +
          "user typed himself" + (owner?.goAt ? " after his last go" : "") +
          '. If you asked him something, use "waiting: user"; if he did not ask you to wait, do the work');
      }
      row.quote = isHeld(record) ? record!.quote : askCut(input.quote);
    } else {
      if (isHeld(record) && !itemDone({ ask: itemText, status })) {
        if (!input.typed || owner!.goLeft?.includes(askCut(record!.ask))) {
          throw new Error(`the user told you to wait with this ("${record!.quote}"), and only his own go frees it`);
        }
        row.freed = utcNow();
      }
      delete row.quote;
    }
    row.status = status;
    if (proof !== undefined) {
      if (proof) row.proof = proof;
      else delete row.proof;
    }
    // A new proof says what the row waits on now, not the old reason or link.
    if (proof) { delete row.reason; delete row.waitingOn; }
    if (row.fallback === true) delete row.fallback;
    data.carried.push(...foreign);
    writeAsksFile(cwd, asksPath, data, "pwf/plugin/issues.ts:workforce_done", row);
    const ask = String(row.ask || itemText);
    return { ask, short: shortRowText(row.short, ask), targetIssue, targetSession: session, location };
  });
  // Absorb outside the lock so the mark, carried issue closure, and prune all land at once.
  absorbSessionChecklist(cwd, session, id, result.ask);
  if (result.targetSession !== session || result.targetIssue !== id) {
    absorbSessionChecklist(cwd, result.targetSession, result.targetIssue);
  }
  let markedRow: any;
  try {
    const markedIssue = loadIssue(cwd, result.targetSession, result.targetIssue);
    markedRow = (markedIssue?.items ?? []).find((entry: any) =>
      entry && !entry.channel && sameAskText(entry.ask, result.ask));
  } catch { markedRow = undefined; }
  if (itemDone({ ask: itemText, status })) {
    const terminalProof = proof !== undefined
      ? proof : (typeof markedRow?.proof === "string" ? markedRow.proof : undefined);
    closeHeldSiblings(cwd, result.targetSession, result.targetIssue, result.ask, {
      status,
      ...(terminalProof !== undefined ? { proof: terminalProof } : {}),
      ...(markedRow?.evidence ? { evidence: markedRow.evidence } : {}),
    });
  }
  const target = loadIssue(cwd, result.targetSession, result.targetIssue);
  const current = result.targetSession === session && result.targetIssue === id
    ? target : loadIssue(cwd, session, id);
  const asks = loadAskFile(cwd, session, id);
  const counted = result.targetSession === session && result.targetIssue === id ? current : target;
  const countedAsks = result.targetSession === session && result.targetIssue === id
    ? asks : loadAskFile(cwd, result.targetSession, result.targetIssue);
  const open = openCountFor(counted, countedAsks);
  const fallbackPending = openFallbackCount(counted, { includeAgents: true }) > 0;
  return {
    issueId: result.targetIssue,
    targetIssue: result.targetIssue,
    targetSession: result.targetSession,
    path: asksPath,
    ask: result.ask,
    short: result.short,
    item: rawItem,
    status,
    ...(proof ? { proof } : {}),
    location: result.location,
    closed: Boolean(target && target.state === "closed"),
    openCount: open,
    fallbackPending,
  };
}

export function loadLatestWork(cwd: string, sessionId: string): { issue: IssueRecord; asks: AskFile } | undefined {
  const issues = listSessionIssues(cwd, sessionId);
  if (!issues.length) return undefined;
  const summary = issues[issues.length - 1];
  const issue = loadIssue(cwd, sessionId, summary.id);
  return { issue, asks: loadAskFile(cwd, sessionId, issue.id) };
}

export function absorbAllSessionChecklists(cwd: string, sessionId: string): number {
  let changed = 0;
  for (const issue of listSessionIssues(cwd, sessionId)) {
    changed += absorbSessionChecklist(cwd, sessionId, issue.id);
  }
  return changed;
}
