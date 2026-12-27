/** Checksummed issue records and per-session project index. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AskFile, type AskItem, createAskFile, openCount, transitionAsk } from "./asks.ts";
import { classifyPrompt, type Sense, type TaskKind } from "./classify.ts";
import { ASKS_RULES, absorbFile, briefLine, carry as carryChecklist, fromAgent, headLine, itemDone, pruneFile, readFile as readChecklist, reminderLine, untitledIssues, wantsChecklist } from "./checklist.ts";
import { peerFrom, peerWords, type PeerInfo } from "./peer.ts";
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
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface IssueRecord extends IssueSummary {
  version: 1;
  session: string;
  ask?: string;
  peer?: PeerInfo;
  child?: boolean;
  brief?: boolean;
  reminder?: string;
  closed_at?: string | null;
  repeats?: number;
  injected?: boolean;
  kinds: TaskKind[];
  senses: Sense[];
  items: AskItem[];
  spawns: SpawnRow[];
  createdAt: string;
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
  const fallbackOpen = items.filter((item) => item.fallback === true &&
    !item.channel && item.ask && !itemDone(item));
  const countFallback = written.length === 0 && !fromAgent(issue) && fallbackOpen.length > 0;
  const openWritten = openCount({ items } as AskFile);
  return {
    id: issue.id,
    title: issue.title,
    sha256: issue.sha256,
    chars: issue.chars,
    state: issue.state,
    askCount: written.length || (countFallback ? fallbackOpen.length : 0),
    openCount: countFallback ? fallbackOpen.length : openWritten,
    updatedAt: issue.updatedAt,
  };
}

function oneLine(text: string): string {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, 200);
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
    status: row.status ?? "open",
  })) as AskItem[];
}

export function createIssue(cwd: string, sessionId: string, prompt: string,
  options: { peer?: PeerInfo; brief?: boolean } = {}): CreatedWork {
  return withStateLock(cwd, () => {
    const p = paths(cwd);
    const session = safeId(sessionId);
    const index = existsSync(p.index) ? readJsonFile<IssueIndex>(p.index) : emptyIndex();
    const sessionIndex = index.sessions[session] ?? { issues: [] };
    const peer = options.peer ?? peerFrom(prompt);
    const words = peer ? peerWords(prompt) : prompt;
    const classification = classifyPrompt(prompt);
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
        const carried = carriedFor(cwd, session, existing.id);
        const asks = createAskFile(existing.id, words, carried);
        const asksPath = join(p.asks, `${session}.${existing.id}.json`);
        assertOwnedWritable(cwd, asksPath);
        writeOwnedJsonAdopting(cwd, asksPath, asks, "pwf/plugin/issues.ts:createIssue");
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
    const carried = carriedFor(cwd, session, id);
    const asks = createAskFile(id, words, carried);
    const ask = oneLine(words);
    const issue: IssueRecord = {
      version: STATE_VERSION,
      id,
      session,
      ...(ask ? { ask } : {}),
      ...(peer ? { peer } : {}),
      ...(brief ? { brief: true } : {}),
      ...(classification.injected ? { injected: true } : {}),
      title: "",
      sha256: digest,
      chars: Array.from(prompt).length,
      kinds: classification.kinds.map((hit) => hit.kind),
      senses: classification.senses,
      state: "open",
      items: ask ? [{ ask, status: "open", fallback: true }] : [],
      spawns: [],
      createdAt: now,
      updatedAt: now,
    };
    const asksPath = join(p.asks, `${session}.${id}.json`);
    const issuePath = join(p.issues, `${session}.${id}.json`);
    // Validate every owned destination before creating any member of this work item.
    assertOwnedWritable(cwd, asksPath);
    assertOwnedWritable(cwd, issuePath);
    assertOwnedWritable(cwd, p.index);
    writeOwnedJson(cwd, asksPath, asks, "pwf/plugin/issues.ts:createIssue");
    writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:createIssue");
    sessionIndex.issues.push(summaryOf(issue, asks));
    index.sessions[session] = sessionIndex;
    writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:createIssue");
    return { issue, asks, issuePath, asksPath };
  });
}

export function loadAskFile(cwd: string, sessionId: string, issueId: string): AskFile {
  return readJsonFile<AskFile>(join(paths(cwd).asks, `${safeId(sessionId)}.${safeId(issueId)}.json`));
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

export function finishSpawn(cwd: string, sessionId: string, issueId: string, spawnId: string,
  state: "returned" | "handoff", error?: string): void {
  withStateLock(cwd, () => {
    const issue = loadIssue(cwd, sessionId, issueId);
    const row = issue.spawns.find((spawn) => spawn.id === spawnId);
    if (!row) throw new Error(`spawn row missing: ${spawnId}`);
    row.state = state;
    row.error = error;
    row.updatedAt = utcNow();
    issue.updatedAt = row.updatedAt;
    writeSpawnState(cwd, sessionId, issueId, issue);
  });
}

/** Append handoff/blueprint rows without duplicating their stable source ids. */
export function appendAskItems(cwd: string, sessionId: string, issueId: string, items: AskItem[]): number {
  return withStateLock(cwd, () => {
    const session = safeId(sessionId);
    const id = safeId(issueId);
    const asks = loadAskFile(cwd, session, id);
    const issue = loadIssue(cwd, session, id);
    const sources = new Set(asks.items.map((item) => item.from).filter(Boolean));
    const additions = items.filter((item) => !item.from || !sources.has(item.from));
    if (!additions.length) return 0;
    asks.items.push(...additions);
    issue.items = asks.items.map((item) => ({ ...item }));
    issue.state = "open";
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
    writeOwnedJsonAdopting(cwd, asksPath, asks, "pwf/plugin/issues.ts:appendAskItems");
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
    let changed = 0;
    asks.items = asks.items.map((item) => {
      if (item.status !== "done" && item.status !== "answered") return item;
      if (item.evidence?.ref === evidenceRef) return item;
      changed += 1;
      return { ...item, evidence: { kind: "gate" as const, ref: evidenceRef } };
    });
    if (!changed) return 0;
    issue.items = asks.items.map((item) => ({ ...item }));
    issue.state = openCount(asks) === 0 && asks.items.some((item) => item.status === "done" || item.status === "answered") ? "closed" : "open";
    issue.updatedAt = utcNow();
    const p = paths(cwd);
    const index = readJsonFile<IssueIndex>(p.index);
    const summary = index.sessions[session]?.issues.find((row) => row.id === id);
    if (!summary) throw new Error(`issue index row missing: ${session}/${id}`);
    Object.assign(summary, summaryOf(issue, asks));
    const asksPath = join(p.asks, `${session}.${id}.json`);
    const issuePath = join(p.issues, `${session}.${id}.json`);
    assertOwnedWritable(cwd, asksPath);
    assertOwnedWritable(cwd, issuePath);
    assertOwnedWritable(cwd, p.index);
    writeOwnedJsonAdopting(cwd, asksPath, asks, "pwf/plugin/issues.ts:closeWithGate");
    writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:closeWithGate");
    writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:closeWithGate");
    return changed;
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
    const fallback = items.some((item) => item.fallback === true && item.ask && !itemDone(item));
    const real = items.some((item) => !item.fallback && !item.channel && !itemDone(item));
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
      (issue.items ?? []).some((item) => item.fallback === true && !itemDone(item)))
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

/** Absorb forward checklist marks written by the session, prune finished rows, sync issue/index. */
export function absorbSessionChecklist(cwd: string, sessionId: string, issueId: string): number {
  return withStateLock(cwd, () => {
    const session = safeId(sessionId);
    const id = safeId(issueId);
    const asksPath = join(paths(cwd).asks, `${session}.${id}.json`);
    if (!existsSync(asksPath)) return 0;
    const raw = readChecklist(readBytesNoFollow(asksPath).toString("utf8"));
    if (!raw) return 0;
    const issues = loadSessionIssues(cwd, session);
    let issue = issues.find((row) => row && row.id === id);
    if (!issue) { issue = loadIssue(cwd, session, id); issues.push(issue); }
    const before = new Map(issues.map((row) => [row.id, JSON.stringify(row)]));
    const ledger: any = { sessionID: session, issues };
    const at = utcNow();
    const changed = absorbFile(ledger, id, raw, { at });
    let closed = 0;
    for (const row of issues) if (closeIfFinished(row, at)) closed += 1;
    const pruned = pruneFile(raw);
    if (pruned !== raw) {
      writeOwnedJsonAdopting(cwd, asksPath, {
        version: 1, issue: pruned.issue || id, prompt: pruned.prompt, title: pruned.title,
        items: pruned.items, carried: pruned.carried, titles: pruned.titles,
      }, "pwf/plugin/issues.ts:absorbSessionChecklist");
    }
    const changedIssues = issues.filter((row) => before.get(row.id) !== JSON.stringify(row));
    if (!changed && !closed && !changedIssues.length) return 0;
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
    return 1;
  });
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
