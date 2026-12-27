/** Checksummed issue records and per-session project index. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AskFile, type AskItem, createAskFile, openCount, transitionAsk } from "./asks.ts";
import { classifyPrompt, type Sense, type TaskKind } from "./classify.ts";
import {
  assertOwnedWritable,
  paths,
  readJsonFile,
  safeId,
  sha256,
  STATE_VERSION,
  utcNow,
  withStateLock,
  writeOwnedJson,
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

function summaryOf(issue: IssueRecord, asks: AskFile): IssueSummary {
  return {
    id: issue.id,
    title: issue.title,
    sha256: issue.sha256,
    chars: issue.chars,
    state: issue.state,
    askCount: asks.items.length,
    openCount: openCount(asks),
    updatedAt: issue.updatedAt,
  };
}

export function createIssue(cwd: string, sessionId: string, prompt: string): CreatedWork {
  return withStateLock(cwd, () => {
    const p = paths(cwd);
    const session = safeId(sessionId);
    const index = existsSync(p.index) ? readJsonFile<IssueIndex>(p.index) : emptyIndex();
    const sessionIndex = index.sessions[session] ?? { issues: [] };
    const previousNumbers = sessionIndex.issues.map((issue) => Number(/^i(\d+)$/.exec(issue.id)?.[1] ?? 0));
    const id = `i${Math.max(0, ...previousNumbers) + 1}`;
    const now = utcNow();
    const asks = createAskFile(id, prompt);
    const classification = classifyPrompt(prompt);
    const issue: IssueRecord = {
      version: STATE_VERSION,
      id,
      session,
      title: asks.title,
      sha256: sha256(prompt),
      chars: Array.from(prompt).length,
      kinds: classification.kinds,
      senses: classification.senses,
      state: "open",
      items: asks.items.map((item) => ({ ...item })),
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
    assertOwnedWritable(cwd, asksPath);
    assertOwnedWritable(cwd, issuePath);
    assertOwnedWritable(cwd, p.index);
    writeOwnedJson(cwd, asksPath, asks, "pwf/plugin/issues.ts:appendAskItems");
    writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:appendAskItems");
    writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:appendAskItems");
    return additions.length;
  });
}

/** Close eligible rows only after the caller has persisted a gate evidence record. */
export function closeWithGate(cwd: string, sessionId: string, issueId: string, evidenceRef: string): number {
  return withStateLock(cwd, () => {
    const session = safeId(sessionId);
    const id = safeId(issueId);
    const asks = loadAskFile(cwd, session, id);
    const issue = loadIssue(cwd, session, id);
    let changed = 0;
    asks.items = asks.items.map((item) => {
      if (item.status !== "open" && item.status !== "working") return item;
      changed += 1;
      return transitionAsk(item, "done", { kind: "gate", ref: evidenceRef });
    });
    if (!changed) return 0;
    issue.items = asks.items.map((item) => ({ ...item }));
    issue.state = openCount(asks) === 0 ? "closed" : "open";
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
    writeOwnedJson(cwd, asksPath, asks, "pwf/plugin/issues.ts:closeWithGate");
    writeOwnedJson(cwd, issuePath, issue, "pwf/plugin/issues.ts:closeWithGate");
    writeOwnedJson(cwd, p.index, index, "pwf/plugin/issues.ts:closeWithGate");
    return changed;
  });
}

export function loadLatestWork(cwd: string, sessionId: string): { issue: IssueSummary; asks: AskFile } | undefined {
  const issues = listSessionIssues(cwd, sessionId);
  if (!issues.length) return undefined;
  const issue = issues[issues.length - 1];
  return { issue, asks: loadAskFile(cwd, sessionId, issue.id) };
}
