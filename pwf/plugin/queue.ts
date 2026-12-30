/** One queue of every open row: five shown, a true count, and the workable order. */
import { agentSpawnIdFor, askCut, fromAgent, isUserHeld, itemDone, numberedRows, pendingFallbackRow, promptHoldSpec, promptHoldsRow, runningSpawnIds, spawnRuns, statusWord, TRACKED } from "./checklist.ts";
import { shortRowText } from "./short-text.ts";

export const HEAD = 5;
export const SHORT_ASK_MAX = 120;

const OWN = { agent: 0, message: 1, user: 2, handoff: 3, peer: 4 };
const TRIED = 6;
export const WAITING = 7;

export interface QueueIssue {
  id: string;
  state?: string;
  title?: string;
  ask?: string;
  createdAt?: string;
  opened_at?: string;
  child?: boolean;
  peer?: unknown;
  items?: any[];
  spawns?: any[];
  [key: string]: unknown;
}
export interface QueueLedger {
  sessionID?: string;
  updated?: string | null;
  issues: QueueIssue[];
}
export interface QueueRow {
  issue: string;
  ask: string;
  short: string;
  status: string;
  item: any;
  label: string;
  rank: number;
  at: string;
  order: number;
  /** What an "Issue:" line calls the row; none for a row that the user holds. */
  number?: number;
  untouched?: boolean;
}

export function shortAsk(value: unknown): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > SHORT_ASK_MAX ? text.slice(0, SHORT_ASK_MAX - 3) + "..." : text;
}

/** `running`: the agents that run for any issue of the session, by its records. */
function liveSpawn(issue: QueueIssue, item: any, spawnId: string, running: Set<string>, liveSpawnIds?: Set<string>): boolean {
  return Boolean(liveSpawnIds?.has(spawnId)) && spawnRuns(issue, item, spawnId, running);
}

function agentHolds(issue: QueueIssue, item: any, running: Set<string>, liveSpawnIds?: Set<string>): boolean {
  if (!liveSpawnIds || !liveSpawnIds.size) return false;
  const holdsItem = (issue.spawns || []).some((spawn) => {
    if (!spawn || spawn.state !== "running") return false;
    if (!liveSpawnIds.has(spawn.id)) return false;
    return Array.isArray(spawn.items) && spawn.items.includes(item.ask);
  });
  if (holdsItem) return true;
  const waitingOn = typeof item.waitingOn === "string" ? item.waitingOn.trim() : "";
  if (waitingOn && liveSpawn(issue, item, waitingOn, running, liveSpawnIds)) return true;
  return false;
}

/** Waiting info for a row tied to our own spawn, including a legacy blocked-with-proof row. */
function waitState(issue: QueueIssue, item: any, status: string, running: Set<string>,
  liveSpawnIds?: Set<string>): { active: boolean; released: boolean; spawnId?: string } {
  if (itemDone(item) || isUserHeld(item)) return { active: false, released: false };
  const spawnId = agentSpawnIdFor(issue, item, status, liveSpawnIds);
  if (!spawnId) return { active: false, released: status === "waiting" };
  const active = liveSpawn(issue, item, spawnId, running, liveSpawnIds);
  if (active) return { active: true, released: false, spawnId };
  return { active: false, released: status === "blocked" || status === "waiting" || Boolean(item.waitingOn), spawnId };
}

function statusOf(item: any, _issue: QueueIssue): string {
  if (item.channel) return itemDone(item) ? "done" : (statusWord(item) || "open");
  if (item.fallback === true) return itemDone(item) ? (statusWord(item) || "done") : TRACKED;
  return statusWord(item) || (itemDone(item) ? "done" : "open");
}

function rankOf(issue: QueueIssue, item: any, status: string, running: Set<string>,
  current: string | null | undefined, liveSpawnIds?: Set<string>, waitActive = false): number {
  if (waitActive || agentHolds(issue, item, running, liveSpawnIds)) return OWN.agent;
  if (["blocked", "decision", "standing"].includes(status) || item.asked) return WAITING;
  if (item.tries) return TRIED;
  if (item.from) return OWN.handoff;
  if (issue.id === current) return OWN.message;
  return fromAgent(issue) ? OWN.peer : OWN.user;
}

export function queueRows(ledger: QueueLedger, options: any = {}): QueueRow[] {
  const rows: QueueRow[] = [];
  const running = runningSpawnIds(ledger?.issues);
  for (const issue of Array.isArray(ledger && ledger.issues) ? ledger.issues : []) {
    if (!issue || issue.state !== "open") continue;
    const written = numberedRows(issue);
    const writtenAt = new Map<any, number>();
    written.forEach((item: any, index: number) => writtenAt.set(item, index));
    const holdSpec = !(issue as any).holdReleased
      ? promptHoldSpec(String((issue as any).askFull || (issue as any).ask || "").trim())
      : promptHoldSpec("");
    for (const item of issue.items || []) {
      if (!item || item.channel || !item.ask || itemDone(item)) continue;
      const isWritten = item.fallback !== true && writtenAt.has(item);
      const untouched = issue.id === options.current &&
        pendingFallbackRow(issue, item);
      const promptHeld = Boolean(isWritten && holdSpec.active &&
        promptHoldsRow(holdSpec, writtenAt.get(item) ?? -1, written.length));
      if (!untouched && (isUserHeld(item) || promptHeld)) {
        const heldItem = { ...item, status: "waiting: user" };
        delete heldItem.waitingOn;
        rows.push({
          issue: issue.id, ask: item.ask,
          short: shortRowText(heldItem.short, heldItem.ask), status: "waiting: user",
          item: heldItem, label: "waiting: user", rank: WAITING,
          at: String(item.at || issue.createdAt || issue.opened_at || ""), order: rows.length,
        });
        continue;
      }
      let status = untouched ? "open"
        : item.fallback === true ? TRACKED : statusWord(item) || "open";
      const wait = untouched ? { active: false, released: false }
        : waitState(issue, item, status, running, options.liveSpawnIds);
      if (wait.active) status = "waiting";
      else if (wait.released) status = "open";
      const itemRow = wait.released
        ? { ...item, status: "open", waitingOn: undefined }
        : wait.active ? { ...item, status: "waiting", ...(wait.spawnId ? { waitingOn: wait.spawnId } : {}) }
          : item;
      if (wait.released && "waitingOn" in itemRow) delete itemRow.waitingOn;
      rows.push({
        issue: issue.id, ask: item.ask, short: shortRowText(itemRow.short, itemRow.ask),
        status, item: itemRow,
        label: untouched ? "open" : wait.active ? "waiting" : wait.released ? "open" : statusOf(item, issue),
        rank: rankOf(issue, item, status, running, options.current, options.liveSpawnIds, wait.active),
        at: String(item.at || issue.createdAt || issue.opened_at || ""), order: rows.length,
        ...(isWritten ? { number: writtenAt.get(item)! + 1 } : {}),
        ...(untouched ? { untouched: true } : {}),
      });
    }
  }
  return rows.sort((a, b) => a.rank - b.rank ||
    (Number(a.item.tries) || 0) - (Number(b.item.tries) || 0) ||
    (a.at < b.at ? -1 : a.at > b.at ? 1 : a.order - b.order));
}

/** The first part is empty: every row is this session's own. */
export function rowKey(row: QueueRow): string {
  return ["", row.issue, row.ask].join("\n");
}

export function heldByAgent(row: QueueRow): boolean {
  return row.rank === OWN.agent;
}

export function signature(rows: QueueRow[]): string {
  return rows.map((row) => rowKey(row) + "\n" + row.status).sort().join("\n");
}

export function headLines(rows: QueueRow[]): string[] {
  const more = rows.length - HEAD;
  return rows.slice(0, HEAD).map((row) => row.label + "  " +
    (row.short || shortRowText(row.item?.short, row.ask)))
    .concat(more > 0 ? ["and " + more + " more item" + (more === 1 ? "" : "s")] : []);
}

export function render(ledger: QueueLedger, options: any = {}): string {
  const rows = options.rows || queueRows(ledger, options);
  if (!rows.length) return "";
  const current = options.current
    ? (ledger.issues || []).find((issue) => issue && issue.id === options.current) : null;
  const verdict = current && (options.verdicts || {})[current.id];
  const header = !current ? "WORK LIST" : "WORK LIST  " + current.id + "  " +
    (current.title || shortRowText(undefined, current.ask)) +
    (current.state === "open" ? "  working" : "  answered") +
    (verdict ? "  " + verdict : "") +
    (current.see && (current.see as any).issue
      ? "  see " + (current.see as any).session + " " + (current.see as any).issue : "");
  return [header].concat(headLines(rows).map((line) => "  " + line)).join("\n");
}

function explicitShort(row: QueueRow): string | undefined {
  const value = row.item && row.item.short;
  return typeof value === "string" && value.trim() ? askCut(value) : undefined;
}

function rowTags(item: any): { kinds?: string[]; senses?: string[] } {
  return {
    ...(Array.isArray(item?.kinds) ? { kinds: item.kinds.slice() } : {}),
    ...(Array.isArray(item?.senses) ? { senses: item.senses.slice() } : {}),
  };
}

export function carriedRow(row: QueueRow): Record<string, unknown> {
  const short = explicitShort(row);
  return { issue: row.issue, ask: row.ask, ...(short ? { short } : {}), status: row.status,
    ...rowTags(row.item) };
}

export function fileRows(rows: QueueRow[], issueID: string | null | undefined): {
  items: any[]; carried: any[];
} {
  const own = (row: QueueRow) => row.issue === issueID;
  const head = rows.slice(0, HEAD);
  return {
    items: head.filter((row) => own(row) && row.status !== TRACKED && !row.untouched).map((row) => ({
      ask: row.ask, ...(explicitShort(row) ? { short: explicitShort(row) } : {}),
      status: row.status, ...(row.item.from ? { from: row.item.from } : {}),
      ...(row.item.toolAdded === true ? { toolAdded: true } : {}),
      ...(row.status === "waiting" && row.item.waitingOn ? { waitingOn: row.item.waitingOn } : {}),
      ...rowTags(row.item),
    })),
    carried: head.filter((row) => !own(row)).map(carriedRow),
  };
}

const QUEUE_REQUEST = /\b(?:continue|keep (?:going|working)|carry on|go (?:on|ahead)|pick up|resume|work ?list|queue|backlog|remaining|next (?:one|item))\b/i;
const QUESTION_REQUEST = /^\s*(?:(?:please\s+)?(?:can|could|would|will)\s+you(?:\s+please)?|please)?\s*(?:continue|keep\s+(?:going|working)|carry\s+on|go\s+(?:on|ahead)|pick\s+up|resume)\b/i;

export function workable(rows: QueueRow[], options: any = {}): QueueRow[] {
  const passed: string[] = options.passed || [];
  const found = rows.filter((row) => row.rank !== OWN.agent && row.rank !== WAITING &&
    passed.indexOf(rowKey(row)) === -1 &&
    !(row.status === TRACKED && row.issue === options.current));
  const prompt = String(options.prompt || "");
  if (options.running) return found;
  if (/\?\s*$/.test(prompt) && !options.wrote) {
    return QUESTION_REQUEST.test(prompt) ? found : [];
  }
  if (QUEUE_REQUEST.test(prompt)) return found;
  return options.wrote || found.some((row) => row.status !== TRACKED) ? found : [];
}
