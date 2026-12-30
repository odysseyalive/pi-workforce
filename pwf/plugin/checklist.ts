// Source-derived checklist functions from opencode-workforce/owf/plugin/asks.js.
// The per-message file is written by the session; forward marks are absorbed into the issue record.
import { createHash } from "node:crypto";
import { classifyPrompt, SENSES, type Sense } from "./classify.ts";
import { clipAskText } from "./asks.ts";

export const CARRY_ASK = 200;
export const TITLE_MAX = 60;
export const MAX_CARRIED = 40;
export const CHECKLIST_MIN_WORDS = 12;
export const TRACKED = "tracked";
const NO_REPLY = /^\s*\[agent-msg\s[^\]]*\]\s*\(no reply\)\s+\S+ finished the turn\b/i;
const INJECTED = /^\s*(?:Base directory for this skill|Caveat:|This session is being continued|Another Claude session sent a message|Stop hook feedback|\d+ background agents? (?:was|were) stopped|\[Cross-session (?:idle|delivery) notice\]|<(?:[a-z-]+-message|system-reminder|task-notification)\b)/i;
const SLASH_COMMAND = /^\s*\/[A-Za-z][\w:.-]*(?=\s|$)/;
const PICK_UP_REQUEST = /^\s*(?:please\s+|can\s+you\s+|could\s+you\s+|let'?s\s+)?(?:pick\s+up|continue|resume|carry\s+on)\b[^.!?]*\b(?:hand-?\s?off|where\s+we\s+left\s+off)\b/i;
const TRACK_REQUEST = /^\s*(?:please\s+|can\s+you\s+|can\s+we\s+|could\s+you\s+|would\s+you\s+|let'?s\s+)?(?:add|put|record|track|list|keep|show)\b[^.!?]*\b(?:work\s*-?\s*list|worklist|list|items?|asks|queue)\b/i;
export const DONE_STATUSES = [
  "done", "complete", "completed", "closed", "fixed", "shipped", "answered",
  "dropped", "withdrawn", "cancelled", "canceled", "n/a", "not needed", "superseded",
];

export interface ChecklistRow {
  ask: string;
  short?: string;
  status?: string;
  issue?: string | null;
  session?: string | null;
  fallback?: boolean;
  from?: string | null;
  toolAdded?: boolean;
  channel?: string;
  continues?: string;
  kinds?: string[];
  senses?: Sense[];
  [key: string]: unknown;
}
export interface ChecklistFile {
  issue: string;
  prompt: string;
  promptFull?: string;
  title: string;
  items: ChecklistRow[];
  carried: ChecklistRow[];
  titles: Record<string, string>;
}
export interface ChecklistLedger {
  sessionID?: string;
  updated?: string | null;
  issues: Array<{
    id: string;
    state: string;
    title?: string;
    prompt?: string;
    ask?: string;
    items?: ChecklistRow[];
    updated?: string | null;
    done_at?: Record<string, string | null>;
    closed_at?: string | null;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}


function normalizeKinds(value: unknown): string[] {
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
function normalizeSenses(value: unknown): Sense[] {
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
function hasTags(row: any): boolean {
  return Boolean(row && typeof row === "object" &&
    ((Array.isArray(row.kinds) && row.kinds.length > 0) ||
      (Array.isArray(row.senses) && row.senses.length > 0)));
}
function copyTags(target: any, source: any): void {
  if (Array.isArray(source?.kinds)) target.kinds = normalizeKinds(source.kinds);
  if (Array.isArray(source?.senses)) target.senses = normalizeSenses(source.senses);
}
/** One row tag normalizer: keep present kinds/senses, otherwise classify the row's own ask. */
export function tagRow<T extends Record<string, any>>(row: T, text?: string): T {
  if (!row || typeof row !== "object") return row;
  const ask = typeof row.ask === "string" && row.ask.trim() ? row.ask : String(text ?? "");
  const kinds = Array.isArray(row.kinds) ? normalizeKinds(row.kinds) : undefined;
  const senses = Array.isArray(row.senses) ? normalizeSenses(row.senses) : undefined;
  if (kinds && kinds.length && senses && senses.length) {
    row.kinds = kinds;
    row.senses = senses;
    return row;
  }
  const classification = classifyPrompt(ask);
  row.kinds = kinds && kinds.length ? kinds : classification.kinds.map((hit) => hit.kind);
  row.senses = senses && senses.length ? senses : classification.senses.slice();
  return row;
}
function issueTagsFor(ledger: ChecklistLedger, id: string | undefined):
  { kinds: string[]; senses: Sense[] } | undefined {
  if (!id) return undefined;
  const issue = (ledger?.issues || []).find((row) => row && row.id === id);
  if (!issue) return undefined;
  let kinds = normalizeKinds((issue as any).kinds);
  let senses = normalizeSenses((issue as any).senses);
  if (!kinds.length && !senses.length) {
    for (const item of Array.isArray((issue as any).items) ? (issue as any).items : []) {
      if (!item || item.channel) continue;
      const tagged = tagRow({ ...item });
      for (const kind of tagged.kinds || []) if (!kinds.includes(kind)) kinds.push(kind);
      for (const sense of tagged.senses || []) if (!senses.includes(sense)) senses.push(sense);
    }
  }
  return { kinds, senses };
}
function inheritRowTags(row: any, link: string | undefined, ledger: ChecklistLedger):
  { kinds: string[]; senses: Sense[] } | undefined {
  if (!link || hasTags(row)) return undefined;
  const inherited = issueTagsFor(ledger, link);
  if (!inherited || (!inherited.kinds.length && !inherited.senses.length)) return undefined;
  row.kinds = inherited.kinds.slice();
  row.senses = inherited.senses.slice();
  return inherited;
}

export function askCut(text: unknown): string {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, CARRY_ASK).trim();
}
/** The rows of an issue are known by their text. A row whose text is taken gets a number in front of it:
 * "(2) Run the tests". At the end it would be cut off a long text and missing in the short one. */
export function ownAsk(ask: string, taken: (ask: string) => boolean): string {
  let own = ask;
  for (let n = 2; taken(own); n += 1) own = `(${n}) ${ask}`;
  return own;
}
export function statusWord(item: ChecklistRow | null | undefined): string {
  return String(item && typeof item.status === "string" ? item.status : "")
    .trim().toLowerCase().replace(/\.+$/, "");
}
export function itemDone(item: ChecklistRow | null | undefined): boolean {
  return DONE_STATUSES.includes(statusWord(item));
}
const USER_HOLD_STATUS = /^waiting\s*:\s*user$/;
/** True for a row the user asked to hold: status "waiting: user" or waiting with waitingOn "user". */
export function isUserHeld(item: any): boolean {
  if (!item || typeof item !== "object") return false;
  if (itemDone(item)) return false;
  if (USER_HOLD_STATUS.test(statusWord(item))) return true;
  const waitingOn = String(item.waitingOn ?? "").trim().toLowerCase();
  return waitingOn === "user";
}
const DROPPED_STATUS = /^(?:dropped|withdrawn|cancell?ed|n\/a|not needed|superseded)$/;
/** `freed` on an issue record's row: the time the user released it, or how its check ended: "checked"
 * (or nothing to check), "capped" (a third "no") or "unchecked" (its evidence was gone). */
export function releaseUnchecked(item: any): boolean {
  return Boolean(item?.freed) && !["checked", "capped", "unchecked"].includes(item.freed);
}
export function canonicalStatus(value: unknown): string {
  const word = String(value ?? "open").trim().toLowerCase().replace(/\.+$/, "") || "open";
  return USER_HOLD_STATUS.test(word) ? "waiting: user" : word;
}

export interface PromptHold {
  active: boolean;
  all: boolean;
  afterFirst: boolean;
  specific: number[];
}
const NO_HOLD: PromptHold = { active: false, all: false, afterFirst: false, specific: [] };
const ORDINAL_INDEX: Record<string, number> = {
  first: 0, "1st": 0, one: 0,
  second: 1, "2nd": 1, two: 1,
  third: 2, "3rd": 2, three: 2,
  fourth: 3, "4th": 3, four: 3,
  fifth: 4, "5th": 4, five: 4,
  sixth: 5, "6th": 5, six: 5,
  last: -1,
};
function ordinalPosition(token: string): number | undefined {
  const raw = String(token || "").trim().toLowerCase();
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return n >= 1 ? n - 1 : undefined;
  }
  return ORDINAL_INDEX[raw];
}
const ONLY_FIRST_RX = /\b(?:only|just)\s+(?:do\s+|work\s+(?:on\s+)?|start\s+|handle\s+)?(?:the\s+)?(?:first(?:\s+(?:one|item|job|task|ask|thing|row))?|one(?:\s+(?:item|job|task|ask|thing|row))?)\b|\b(?:the\s+)?first(?:\s+(?:one|item|job|task|ask|thing|row))?\s+only\b/i;
const STOP_AFTER_FIRST_RX = /\b(?:then|and\s+then|after\s+that|afterwards?)\s+stop\b|\bstop\s+(?:there|after\s+(?:that|the\s+first|this|one)|now)\b|\b(?:that'?s|thats)\s+all\s+for\s+now\b|\b(?:don'?t|do\s+not|never)\s+(?:go\s+on|continue|start\s+(?:the\s+)?(?:second|next|rest|others?)|do\s+(?:the\s+)?(?:second|rest|others?))\b|\bno\s+more\s+(?:for\s+now|now|until|yet)\b/i;
const UNTIL_USER_RX = /\b(?:until|till)\s+(?:i|we)\s+(?:write|say|answer|reply|tell|ask|confirm|respond|message|come\s+back|get\s+back|give\s+(?:the\s+)?(?:word|go-ahead|signal))\b|\bwait(?:ing)?\s+(?:until|till|for)\s+(?:i|me|my|the\s+user|your\s+next|a\s+(?:new\s+)?message)\b|\bwait\s+for\s+me\b/i;
const LEAVE_OPEN_RX = /\b(?:leave|keep|hold)\b[^.\n]{0,80}\b(?:open|pending|waiting|for\s+later|aside|held|on\s+(?:the|your)\s+list)\b|\bleave\b[^.\n]{0,80}\bfor\s+later\b/i;
const HOLD_RX = /\b(?:hold\s+(?:off|on)|put\s+[^.\n]{0,40}\bon\s+hold|on\s+hold|pause)\b/i;
const NOT_YET_RX = /\bnot\s+yet\b(?!\s+(?:implemented|done|written|fixed|available|supported|working|ready|built|tested|finished|complete|completed|present|defined|set|loaded|added|created|installed|shipped|released))\b|\bnot\s+(?:the\s+|job\s+|item\s+|task\s+|ask\s+|row\s+|number\s+|#)?(?:first|second|third|fourth|fifth|sixth|last|1st|2nd|3rd|4th|5th|6th|\d+|one|two|three|four|five|six)\b[^.\n]{0,20}\byet\b/i;
const REST_RX = /\b(?:the\s+)?(?:rest|others?|remaining|everything\s+else|the\s+other\s+(?:one|item|job|task|ask|thing|row))\b/i;
const DO_FIRST_RX = /\b(?:do|start|work\s+on|handle|finish|take)\s+(?:just\s+|only\s+)?(?:the\s+)?(?:first|job\s+(?:1|one)|item\s+(?:1|one))\b|\b(?:the\s+)?first\s+(?:one|job|item|task|ask|thing|row)\s+(?:now|only)\b/i;
const HELD_OBJECT_RXS = [
  /\b(?:keep|leave|hold|wait(?:\s+(?:on|for))?|pause|stop|skip|not|don'?t)(?:\s+(?:do|start|work\s+on|touch))?\s+(?:the\s+)?(?:job\s+|item\s+|task\s+|ask\s+|row\s+|number\s+|#)?(first|second|third|fourth|fifth|sixth|last|1st|2nd|3rd|4th|5th|6th|\d+|one|two|three|four|five|six)\b/gi,
  /\b(?:the\s+)?(?:job\s+|item\s+|task\s+|ask\s+|row\s+|number\s+|#)?(first|second|third|fourth|fifth|sixth|last|1st|2nd|3rd|4th|5th|6th|\d+|one|two|three|four|five|six)\s+(?:one\s+|item\s+|job\s+|task\s+|ask\s+|thing\s+|row\s+)?(?:is\s+|stays?\s+|remains?\s+)?(?:on\s+hold|held|not\s+yet|wait(?:s|ing)?|open\s+until|held\s+until)\b/gi,
  /\b(?:before|until)\s+(?:the\s+)?(?:job\s+|item\s+|task\s+|ask\s+|row\s+|number\s+|#)?(first|second|third|fourth|fifth|sixth|last|1st|2nd|3rd|4th|5th|6th|\d+|one|two|three|four|five|six)\b/gi,
  /\bnot\s+yet\s+(?:the\s+|job\s+|item\s+|task\s+|ask\s+|row\s+|number\s+|#)?(first|second|third|fourth|fifth|sixth|last|1st|2nd|3rd|4th|5th|6th|\d+|one|two|three|four|five|six)\b/gi,
];
/** Read the full user prompt for a hold: only the first / then stop / wait for me /
 * until I write or say / not yet / leave the second open. Ordinary multi-step prompts
 * without one of these phrases return no hold. */
export function promptHoldSpec(prompt: string): PromptHold {
  const text = String(prompt || "").replace(/\r\n?/g, "\n").replace(/[\u2018\u2019]/g, "'");
  if (!text.trim()) return NO_HOLD;
  const sentences = text.split(/(?<=[.!?;])\s+|\n+/).map((part) => part.trim()).filter(Boolean);
  const specific = new Set<number>();
  let active = false;
  let afterFirst = false;
  let all = false;
  let triggered = false;
  for (const sentence of sentences) {
    const onlyFirst = ONLY_FIRST_RX.test(sentence);
    const stopAfter = STOP_AFTER_FIRST_RX.test(sentence);
    const untilUser = UNTIL_USER_RX.test(sentence);
    const leaveOpen = LEAVE_OPEN_RX.test(sentence);
    const holdWord = HOLD_RX.test(sentence);
    const notYet = NOT_YET_RX.test(sentence);
    const fire = onlyFirst || stopAfter || untilUser || leaveOpen || holdWord || notYet;
    if (!fire) continue;
    active = true;
    triggered = true;
    if (onlyFirst || stopAfter) afterFirst = true;
    for (const pattern of HELD_OBJECT_RXS) {
      const finder = new RegExp(pattern.source, pattern.flags);
      let match: RegExpExecArray | null;
      while ((match = finder.exec(sentence)) !== null) {
        const index = ordinalPosition(match[1]);
        if (index !== undefined) specific.add(index);
      }
    }
  }
  if (!active) return NO_HOLD;
  const hasAllowedFirst = afterFirst || DO_FIRST_RX.test(text);
  if (!triggered) return NO_HOLD;
  if (afterFirst) {
    specific.delete(0);
  }
  if (!afterFirst && !specific.size) {
    if (REST_RX.test(text) || hasAllowedFirst) afterFirst = true;
    else all = true;
  } else if (!afterFirst && specific.size && !REST_RX.test(text)) {
    // Specific held rows only.
  } else if (!afterFirst && specific.size && REST_RX.test(text)) {
    afterFirst = true;
  }
  if (afterFirst) specific.delete(0);
  if (!specific.size && !afterFirst && !all) {
    if (REST_RX.test(text) || hasAllowedFirst) afterFirst = true;
    else all = true;
  }
  return { active: true, all, afterFirst, specific: [...specific] };
}
/** True when the wording holds the message itself. promptHoldSpec also fires on a mere word
 * ("Fix the pause button", "keep the file open"), which held nothing. */
const WHOLE_HOLD_RX = /\bhold\s+off\b|\b(?:pause|hold|leave|keep|put)\s+(?:it|this|that|them|everything|the\s+(?:work|job|task))\b/i;
export function holdsWholeMessage(prompt: string): boolean {
  const text = String(prompt || "").replace(/[\u2018\u2019]/g, "'");
  return promptHoldSpec(text).all &&
    [UNTIL_USER_RX, NOT_YET_RX, WHOLE_HOLD_RX].some((pattern) => pattern.test(text));
}
/** True when the row at this zero-based position is held by the user's prompt. */
export function promptHoldsRow(spec: PromptHold | null | undefined, index: number, count: number): boolean {
  if (!spec || !spec.active) return false;
  if (spec.all) return true;
  if (spec.specific.some((value) => value === index ||
    (value < 0 && count + value === index))) {
    if (index === 0 && spec.afterFirst) return false;
    return true;
  }
  return spec.afterFirst && index >= 1;
}
const WAIT_ACTION = /\b(?:wait(?:ing)?|depend(?:s|ing)?|block(?:ed|ing)?|until|after|finish(?:es|ed)?|result|arriv(?:e|es|ed)?|return(?:s|ed)?|complet(?:e|es|ed)?)\b/i;
const WAIT_AGENT_KIND = /\bsub-?agent\b|\bspawn\b|\bwf-\d|\b(?:coder|tester|writer|designer|researcher|reviewer|worker|lead|agent)\b/i;
/** Text on a row that explains what it waits on (proof comes from the checklist writer). */
export function waitTextOf(item: any): string {
  return [item?.proof, item?.reason, item?.waitingReason, item?.detail]
    .filter((value) => typeof value === "string" && value.trim()).join(" ").trim();
}
function escapeWord(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** The spawn id a row waits on, from a structured waitingOn link or a clear agent wait reason. A live
 * agent that the row names counts whichever issue it was started for. */
export function agentSpawnIdFor(issue: any, item: any, status?: string, liveSpawnIds?: Iterable<string>): string | undefined {
  const explicit = typeof item?.waitingOn === "string" ? item.waitingOn.trim() : "";
  if (explicit && /^user$/i.test(explicit)) return undefined;
  const said = `${explicit} ${waitTextOf(item)}`;
  for (const id of liveSpawnIds ?? []) {
    if (id && new RegExp("(?<![\\w-])" + escapeWord(id) + "(?![\\w-])", "i").test(said)) return id;
  }
  if (explicit) return explicit;
  const spawns = Array.isArray(issue?.spawns) ? issue.spawns.filter((row: any) => row && row.id) : [];
  if (!spawns.length) return undefined;
  const text = waitTextOf(item);
  if (!text) return undefined;
  const lower = text.toLowerCase();
  const byId = spawns.find((row: any) => lower.includes(String(row.id).toLowerCase()));
  if (byId) return String(byId.id);
  const word = String(status || item?.status || "").trim().toLowerCase();
  if (word === "blocked" && !(WAIT_ACTION.test(text) && WAIT_AGENT_KIND.test(text))) return undefined;
  const byAgent = spawns.filter((row: any) => row.agent &&
    new RegExp("\\b" + escapeWord(String(row.agent)) + "\\b", "i").test(text));
  if (byAgent.length) return String((byAgent.find((row: any) => row.state === "running") ??
    byAgent[byAgent.length - 1]).id);
  if (word === "waiting" || /\bsub-?agent\b|\bspawn\b|\bagent\b/i.test(text)) {
    return String((spawns.find((row: any) => row.state === "running") ??
      spawns[spawns.length - 1]).id);
  }
  return undefined;
}
/** The agents that run for one of these issues, by their spawn rows. */
export function runningSpawnIds(issues: any[] | null | undefined): Set<string> {
  return new Set((Array.isArray(issues) ? issues : []).flatMap((issue: any) => (Array.isArray(issue?.spawns) ? issue.spawns : [])
    .filter((spawn: any) => spawn?.id && spawn.state === "running").map((spawn: any) => String(spawn.id))));
}
/** Whether the records say that the agent a row names is at work. An agent has a spawn row in each issue it
 * worked for, and the one of this issue says "returned" while the agent is continued for another: a row
 * that waits on it still waits then. A row that only mentions it does not, nor does a standing one. */
export function spawnRuns(issue: any, item: any, spawnId: string, running: Set<string>): boolean {
  const own = (Array.isArray(issue?.spawns) ? issue.spawns : []).find((spawn: any) => spawn && spawn.id === spawnId);
  if (!own || own.state === "running") return true;
  return running.has(spawnId) && (["waiting", "blocked"].includes(canonicalStatus(item?.status)) || Boolean(item?.waitingOn));
}
function untouchedFallbackRow(row: ChecklistRow | null | undefined): boolean {
  if (!row || row.fallback !== true || row.channel || !row.ask) return false;
  if (itemDone(row) || row.asked || row.tries || row.proof) return false;
  const word = statusWord(row);
  return !word || word === "open";
}
/** Count the current user issue's untouched fallback row(s): no written row and no agent.
 * Those rows are shown as open and workable until the session writes its own items. */
export function untouchedFallbackCount(issue: any): number {
  if (!issue || fromAgent(issue)) return 0;
  if (Array.isArray(issue.spawns) && issue.spawns.length) return 0;
  const rows = (Array.isArray(issue.items) ? issue.items : [])
    .filter((item: any) => item && !item.channel && item.ask);
  if (!rows.length || !rows.every(untouchedFallbackRow)) return 0;
  return rows.length;
}
export function untouchedFallback(issue: any, item?: any): boolean {
  if (!untouchedFallbackCount(issue)) return false;
  return item ? untouchedFallbackRow(item) : true;
}
const PICK_UP_WORDS = new Set(("a all an and at blueprint can carry continue could do everything file finish folder follow from " +
  "go going hand handoff i in it items keep last latest left let lets list load me my newest now of off ok okay on open our over " +
  "pick plan please previous read remaining rest resume rows session start take that the then this through to up us use we were " +
  "where whole with work working would yes you").split(" "));
const PICK_UP_ORDER = /\b(?:continue|resume|pick\s+(?:\w+\s+)?up|carry\s+on|keep\s+(?:going|working)|take\s+over|go\s+on|start|where\s+(?:were\s+we|we\s+left))\b/i;
/** True when a request says nothing but to go on from the handoff or blueprint that `from`, a loaded
 * row's source ("name#row"), names. Any other word, or another path, makes it a request of its own. */
export function onlyPicksUp(prompt: unknown, from: string): boolean {
  const source = from.split("#")[0];
  const words = String(prompt || "").trim().split(/\s+/).filter(Boolean)
    .map((word) => word.replace(/^[@"'`(\[]+/, "").replace(/[/"'`)\].,:;!?]+$/, ""));
  const command = /^\/(?:skill:)?(?:handoff|blueprint)$/.test(words[0] ?? "");
  if (command) words.shift();
  const left = words.filter((word) => {
    const path = word.replace(/\/(?:JOB\.md|items\.json)$/, "");
    return path !== source && !path.endsWith("/" + source);
  });
  if (!left.every((word) => PICK_UP_WORDS.has(word.toLowerCase().replace(/['\u2019-]/g, "")))) return false;
  if (command) return true;
  return PICK_UP_ORDER.test(left.join(" ")) &&
    (left.length < words.length || /\bhand-?\s?off\b|\bblueprint\b|\bwhere\b/i.test(left.join(" ")));
}
/** True for a row that takes the place of the whole request it was split from. A row loaded from a
 * handoff or blueprint stands beside the request, unless that only asked to go on from there. */
export function replacesRequest(issue: any, row: any): boolean {
  if (!row || row.channel || !row.ask || row.fallback === true) return false;
  const from = row.from || (issue?.items ?? []).find((item: any) =>
    item?.from && askCut(item.ask) === askCut(row.ask))?.from;
  return !from || onlyPicksUp(issue?.askFull || issue?.ask, String(from));
}
/** The rows of an issue that have a number, in its order: row 1 is the first. A row keeps its number when
 * another one closes. The unsplit request and the rows of a channel have none. */
export function numberedRows(issue: any): any[] {
  return (Array.isArray(issue?.items) ? issue.items : []).filter((item: any) =>
    item && !item.channel && item.fallback !== true && typeof item.ask === "string" && item.ask.trim());
}
/** Open fallback rows that still hold an unsplit prompt. A fallback row stays open
 * beside any rows workforce_done added until the asks file is split or the row is settled. */
export function openFallbackRows(issue: any, options: { includeAgents?: boolean } = {}): ChecklistRow[] {
  if (!issue) return [];
  if (!options.includeAgents && fromAgent(issue)) return [];
  return (Array.isArray(issue.items) ? issue.items : []).filter((item: any) =>
    item && !item.channel && item.fallback === true &&
    typeof item.ask === "string" && item.ask.trim() && !itemDone(item));
}
export function openFallbackCount(issue: any, options: { includeAgents?: boolean } = {}): number {
  return openFallbackRows(issue, options).length;
}
export function pendingFallbackRow(issue: any, item: any): boolean {
  if (!issue || fromAgent(issue) || !item || item.channel || item.fallback !== true ||
      !item.ask || itemDone(item)) return false;
  return true;
}
export function itemKey(item: ChecklistRow | null | undefined): string {
  return createHash("sha256").update(String((item && item.ask) || "").slice(0, CARRY_ASK))
    .digest("hex").slice(0, 16);
}
export function stampItem(issue: NonNullable<ChecklistLedger["issues"][number]>, item: ChecklistRow,
  at?: string | null): void {
  tagRow(item);
  const times = issue.done_at && typeof issue.done_at === "object" ? issue.done_at : {};
  const key = itemKey(item);
  if (itemDone(item)) {
    if (!times[key]) times[key] = at || null;
  } else {
    delete times[key];
  }
  if (Object.keys(times).length) issue.done_at = times;
  else delete issue.done_at;
  if (releaseUnchecked(item) && DROPPED_STATUS.test(statusWord(item))) item.freed = "checked";
  else if (item.freed && !releaseUnchecked(item) && !itemDone(item)) delete item.freed;
}
export function bareID(value: unknown): string {
  const text = String(value || "");
  const match = /^(?:.*\.)?(i[0-9]{1,9})$/.exec(text);
  return match ? match[1] : text;
}
export function pathFor(root: string, sessionId: string, issueId: string): string {
  const safe = String(sessionId || "unknown").replace(/[^A-Za-z0-9._-]/g, "_");
  const id = String(issueId || "i1").replace(/[^A-Za-z0-9._-]/g, "_");
  return String(root || "").replace(/\/+$/, "") + "/" + safe + "." + id + ".json";
}
export function openFile(issueId: string, prompt: string, carried: ChecklistRow[] = []) {
  const full = clipAskText(prompt);
  return { version: 1, issue: issueId, prompt: askCut(prompt),
    ...(full ? { promptFull: full } : {}), title: "", items: [], carried: carried || [] };
}
export function parseChecklistText(text: string): { file: ChecklistFile | null; error?: string } {
  const raw = String(text ?? "");
  if (!raw.trim()) return { file: null, error: "empty file" };
  let data: any;
  try { data = JSON.parse(raw); } catch (error) {
    return { file: null, error: error instanceof Error ? error.message : String(error) };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { file: null, error: "asks checklist must be a JSON object" };
  }
  const file = readFile(raw);
  return file ? { file } : { file: null, error: "asks checklist could not be read" };
}
export function readFile(text: string): ChecklistFile | null {
  let data: any;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const out: ChecklistFile = {
    issue: typeof data.issue === "string" ? bareID(data.issue) : "",
    prompt: askCut(data.prompt),
    ...(typeof data.promptFull === "string" && data.promptFull.trim()
      ? { promptFull: clipAskText(data.promptFull) } : {}),
    title: askCut(data.title),
    items: [], carried: [], titles: {},
  };
  for (const item of Array.isArray(data.items) ? data.items : []) {
    if (!item || typeof item !== "object") continue;
    const ask = askCut(item.ask);
    if (!ask) continue;
    const row: any = {
      ask,
      ...(typeof item.short === "string" && item.short.trim() ? { short: askCut(item.short) } : {}),
      status: canonicalStatus(item.status || "open"),
      issue: typeof item.issue === "string" ? bareID(item.issue) : null,
      fallback: item.fallback === true,
      ...(item.toolAdded === true ? { toolAdded: true } : {}),
      from: typeof item.from === "string" ? item.from.slice(0, CARRY_ASK) : null,
      proof: typeof item.proof === "string" ? askCut(item.proof) : null,
      ...(typeof item.reason === "string" && item.reason.trim() ? { reason: askCut(item.reason) } : {}),
      ...(typeof item.waitingOn === "string" && item.waitingOn.trim() ? { waitingOn: askCut(item.waitingOn) } : {}),
      ...(typeof item.continues === "string" && item.continues.trim() ? { continues: item.continues.slice(0, CARRY_ASK) } : {}),
      ...(typeof item.freed === "string" ? { freed: item.freed } : {}),
      ...(Array.isArray(item.kinds) ? { kinds: item.kinds } : {}),
      ...(Array.isArray(item.senses) ? { senses: item.senses } : {}),
    };
    out.items.push(tagRow(row));
  }
  for (const row of Array.isArray(data.carried) ? data.carried : []) {
    if (!row || typeof row !== "object") continue;
    const ask = askCut(row.ask);
    if (!ask) continue;
    const carriedRow: any = {
      ask,
      ...(typeof row.short === "string" && row.short.trim() ? { short: askCut(row.short) } : {}),
      status: canonicalStatus(row.status || "open"),
      issue: typeof row.issue === "string" ? bareID(row.issue) : null,
      session: typeof row.session === "string" ? row.session : null,
      proof: typeof row.proof === "string" ? askCut(row.proof) : null,
      ...(typeof row.waitingOn === "string" && row.waitingOn.trim() ? { waitingOn: askCut(row.waitingOn) } : {}),
      ...(typeof row.freed === "string" ? { freed: row.freed } : {}),
      ...(Array.isArray(row.kinds) ? { kinds: row.kinds } : {}),
      ...(Array.isArray(row.senses) ? { senses: row.senses } : {}),
    };
    out.carried.push(tagRow(carriedRow));
  }
  if (data.titles && typeof data.titles === "object" && !Array.isArray(data.titles)) {
    for (const key of Object.keys(data.titles)) {
      if (!/^i[0-9]{1,9}$/.test(key)) continue;
      const title = askCut(data.titles[key]).slice(0, TITLE_MAX).trim();
      if (title) out.titles[key] = title;
    }
  }
  return out;
}
export function absorbTitles(ledger: ChecklistLedger, titles: Record<string, string>): boolean {
  let changed = false;
  for (const key of Object.keys(titles || {})) {
    const issue = (ledger.issues || []).find((item) => item && item.id === key);
    if (!issue || issue.state === "closed" || issue.title) continue;
    issue.title = titles[key].slice(0, TITLE_MAX).trim();
    changed = true;
  }
  return changed;
}
export function absorbCarried(ledger: ChecklistLedger, rows: ChecklistRow[] | undefined,
  opts: { at?: string | null } = {}): boolean {
  let changed = false;
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.session && raw.session !== ledger.sessionID) continue;
    const row = tagRow(raw);
    const issue = (ledger.issues || []).find((item) => item && item.id === row.issue);
    if (!issue || issue.state === "closed") continue;
    let touched = false;
    for (const item of issue.items || []) {
      if (!item || item.channel) continue;
      if (item.fallback === true && statusWord(row) === TRACKED) continue;
      if (askCut(item.ask) !== askCut(row.ask)) continue;
      const beforeTags = JSON.stringify([item.kinds, item.senses]);
      tagRow(item);
      if (!hasTags(item) && hasTags(row)) copyTags(item, row);
      if (JSON.stringify([item.kinds, item.senses]) !== beforeTags) touched = true;
      if (typeof row.short === "string" && row.short.trim() && item.short !== askCut(row.short)) {
        item.short = askCut(row.short);
        touched = true;
      }
      const newProof = Boolean(row.proof) && row.proof !== item.proof;
      if (statusWord(item) === statusWord(row) && !newProof) continue;
      if (!(itemDone(row) || !itemDone(item))) continue;
      if (newProof) { item.proof = row.proof; delete item.reason; delete item.waitingOn; }
      if (row.waitingOn) item.waitingOn = row.waitingOn;
      if (item.fallback === true && !itemDone(row)) {
        delete item.fallback;
        delete item.asked;
        // It has a number from now on, the next free one.
        issue.items = [...issue.items!.filter((other) => other !== item), item];
      }
      if (row.freed && isUserHeld(item)) item.freed = row.freed;
      item.status = row.status;
      stampItem(issue, item, opts.at);
      touched = true;
    }
    if (!touched) continue;
    issue.updated = opts.at || issue.updated;
    changed = true;
  }
  return changed;
}
export function foreignCarried(rows: ChecklistRow[] | undefined, sessionId: string): Record<string, ChecklistRow[]> {
  const out: Record<string, ChecklistRow[]> = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.session || row.session === sessionId) continue;
    (out[row.session] ||= []).push(row);
  }
  return out;
}
/** `opts.freed`: the unchecked release mark of a whole-message row that this file splits up. */
export function absorbFile(ledger: ChecklistLedger, issueId: string, file: ChecklistFile,
  opts: { at?: string | null; freed?: unknown } = {}): boolean {
  if (!ledger || !issueId || !file) return false;
  const issue = (ledger.issues || []).find((row) => row && row.id === issueId);
  if (!issue) return false;
  const known = new Set((ledger.issues || []).map((row) => row && row.id));
  const fallbacks = new Set((issue.items || []).filter((item) => item.fallback === true)
    .map((item) => item.ask));
  const runningSpawns = runningSpawnIds(ledger.issues);
  let changed = false;
  let inheritedForIssue: { kinds: string[]; senses: Sense[] } | undefined;
  if (file.title && file.title !== issue.title) {
    issue.title = file.title.slice(0, TITLE_MAX).trim();
    changed = true;
  }
  if (file.items.length) {
    const all = (issue.items || []).filter((item) => item.channel);
    const byAsk = new Map<string, ChecklistRow>();
    const fileHasWork = file.items.some((row) => replacesRequest(issue, row));
    for (const item of (issue.items || [])) {
      if (item.channel) continue;
      if (fileHasWork && item.fallback === true) continue;
      const existingKey = askCut(item.ask);
      if (!existingKey) continue;
      const before = JSON.stringify([item.kinds, item.senses]);
      tagRow(item);
      if (JSON.stringify([item.kinds, item.senses]) !== before) changed = true;
      const duplicate = byAsk.get(existingKey);
      if (duplicate) {
        changed = true;
        // Another step of a plan (an older version loaded it) is work of its own.
        const step = Boolean(item.from) && item.from !== duplicate.from;
        if (!step) {
          if (releaseUnchecked(item)) duplicate.freed = item.freed;
          if (itemDone(item) && !itemDone(duplicate)) {
            duplicate.status = item.status;
            stampItem(issue, duplicate, opts.at);
          }
          if (item.fallback === true) continue;
          item.status = "superseded";
          delete item.freed;
        }
        // Its place stays taken: the rows after it keep their numbers.
        item.ask = ownAsk(item.ask, (ask) => (issue.items || []).some((other) => askCut(other.ask) === askCut(ask)));
        stampItem(issue, item, opts.at);
        all.push(item);
        byAsk.set(askCut(item.ask), item);
        continue;
      }
      all.push(item);
      byAsk.set(existingKey, item);
    }
    for (const rawRow of file.items) {
      if (!rawRow || typeof rawRow !== "object") continue;
      const row = tagRow(rawRow);
      const key = askCut(row.ask);
      if (!key) continue;
      const link = (typeof row.continues === "string" && row.continues && known.has(row.continues))
        ? row.continues
        : (row.issue && row.issue !== issueId && known.has(row.issue) ? row.issue : undefined);
      const inherited = inheritRowTags(row, link, ledger);
      if (inherited) inheritedForIssue = inherited;
      // A row waiting on our own spawn is not "blocked": tie it to that spawn and make it
      // an open row the moment that spawn has finished. A row the user asked to hold keeps
      // the canonical status "waiting: user" until the next user message releases it.
      const rowUserHeld = isUserHeld(row);
      const derivedSpawn = itemDone(row) || rowUserHeld ? undefined : agentSpawnIdFor(issue, row, row.status, runningSpawns);
      const spawnLive = Boolean(derivedSpawn) && spawnRuns(issue, row, derivedSpawn!, runningSpawns);
      let nextStatus = canonicalStatus(row.status);
      let nextWaitingOn: string | undefined = typeof row.waitingOn === "string" && row.waitingOn.trim()
        ? row.waitingOn.trim() : undefined;
      if (rowUserHeld) {
        nextStatus = "waiting: user";
        nextWaitingOn = undefined;
        if (rawRow && (rawRow.status !== nextStatus || rawRow.waitingOn)) {
          rawRow.status = nextStatus;
          delete rawRow.waitingOn;
          changed = true;
        }
      } else if (derivedSpawn && (row.status === "blocked" || row.status === "waiting")) {
        if (spawnLive) { nextStatus = "waiting"; nextWaitingOn = derivedSpawn; }
        else { nextStatus = "open"; nextWaitingOn = undefined; }
      } else if (derivedSpawn && row.status === "open") {
        nextWaitingOn = spawnLive ? derivedSpawn : undefined;
      } else if (canonicalStatus(row.status) === "waiting" && !derivedSpawn) {
        nextStatus = "open";
        nextWaitingOn = undefined;
      }
      if (itemDone(row)) nextWaitingOn = undefined;
      const prior = byAsk.get(key);
      if (prior) {
        if (link && prior.continues !== link) { prior.continues = link; changed = true; }
        const priorTagsBefore = JSON.stringify([prior.kinds, prior.senses]);
        tagRow(prior);
        if (!hasTags(prior) && hasTags(row)) copyTags(prior, row);
        if (!hasTags(prior) && link) {
          const inheritedPrior = inheritRowTags(prior, link, ledger);
          if (inheritedPrior) inheritedForIssue = inheritedPrior;
        }
        if (JSON.stringify([prior.kinds, prior.senses]) !== priorTagsBefore) changed = true;
        const older = issue.state === "closed" && itemDone(prior) && !itemDone(row);
        if (row.freed && isUserHeld(prior) && !rowUserHeld) prior.freed = row.freed;
        if (prior.status !== nextStatus && !older) {
          prior.status = nextStatus;
          changed = true;
        }
        if (prior.waitingOn !== nextWaitingOn) {
          if (nextWaitingOn) prior.waitingOn = nextWaitingOn;
          else delete prior.waitingOn;
          changed = true;
        }
        if (typeof row.short === "string" && row.short.trim() && prior.short !== askCut(row.short)) {
          prior.short = askCut(row.short);
          changed = true;
        }
        if (row.proof && row.proof !== prior.proof) { prior.proof = row.proof; delete prior.reason; }
        if (row.reason) prior.reason = row.reason;
        stampItem(issue, prior, opts.at);
        continue;
      }
      const entry: ChecklistRow = { ask: row.ask, status: nextStatus };
      if (typeof row.short === "string" && row.short.trim()) entry.short = askCut(row.short);
      if (row.from) entry.from = row.from;
      if (row.proof) entry.proof = row.proof;
      if (row.reason) entry.reason = row.reason;
      if (nextWaitingOn) entry.waitingOn = nextWaitingOn;
      if (opts.at) entry.at = opts.at;
      if (row.fallback === true && fallbacks.has(row.ask)) entry.fallback = true;
      if (row.toolAdded === true) entry.toolAdded = true;
      if (opts.freed) entry.freed = opts.freed;
      if (link) entry.continues = link;
      if (Array.isArray(row.kinds)) entry.kinds = row.kinds.slice();
      if (Array.isArray(row.senses)) entry.senses = row.senses.slice();
      all.push(entry);
      byAsk.set(key, entry);
      stampItem(issue, entry, opts.at);
    }
    // The full prompt's own hold applies to the rows it names (only first, then stop,
    // keep the second open until the user writes again). Once the next user message
    // lifts the hold, holdReleased keeps the rows free.
    if (!(issue as any).holdReleased) {
      const fullPrompt = String((issue as any).askFull || "").trim() ||
        String((file as any).promptFull || "").trim() ||
        String((file as any).prompt || (issue as any).ask || "").trim();
      const holdSpec = promptHoldSpec(fullPrompt);
      if (holdSpec.active) {
        const written = all.filter((item) => item && !item.channel && item.fallback !== true &&
          typeof item.ask === "string" && item.ask.trim());
        const heldAsks = new Set<string>();
        written.forEach((item, index) => {
          if (!promptHoldsRow(holdSpec, index, written.length)) return;
          if (itemDone(item) || isUserHeld(item)) {
            if (isUserHeld(item)) heldAsks.add(askCut(item.ask));
            return;
          }
          const word = canonicalStatus(item.status);
          if (word === "blocked" || word === "standing") return;
          if (item.waitingOn && !/^user$/i.test(String(item.waitingOn).trim())) return;
          if (item.status !== "waiting: user") {
            item.status = "waiting: user";
            changed = true;
          }
          if (item.waitingOn) delete item.waitingOn;
          heldAsks.add(askCut(item.ask));
        });
        for (const rawRow of Array.isArray(file.items) ? file.items : []) {
          if (!rawRow || rawRow.channel || rawRow.fallback === true) continue;
          if (!heldAsks.has(askCut(rawRow.ask))) continue;
          if (rawRow.status !== "waiting: user" || rawRow.waitingOn) {
            rawRow.status = "waiting: user";
            delete rawRow.waitingOn;
            changed = true;
          }
        }
      }
    }
    issue.items = all;
    if (inheritedForIssue && !hasTags(issue)) {
      issue.kinds = inheritedForIssue.kinds.slice();
      issue.senses = inheritedForIssue.senses.slice();
    }
    changed = true;
    if (issue.state === "closed" && all.some((item) => !item.channel &&
      item.fallback !== true && !itemDone(item))) {
      issue.state = "open";
      delete issue.closed_at;
      delete issue.answerReply;
      delete issue.answerDigest;
      delete issue.answeredAt;
    }
  }
  if (absorbCarried(ledger, file.carried, opts)) changed = true;
  if (absorbTitles(ledger, file.titles)) changed = true;
  if (changed) {
    issue.updated = opts.at || issue.updated;
    ledger.updated = opts.at || ledger.updated;
  }
  return changed;
}
export function carry(ledger: ChecklistLedger, options: { skip?: string; max?: number } = {}): ChecklistRow[] {
  const limit = Number(options.max) > 0 ? Number(options.max) : MAX_CARRIED;
  const rows: ChecklistRow[] = [];
  const tracked: ChecklistRow[] = [];
  const seen = new Set<string>();
  const issues = ledger?.issues || [];
  for (let index = issues.length - 1; index >= 0; index -= 1) {
    const issue = issues[index];
    if (!issue || issue.state !== "open" || issue.id === options.skip) continue;
    for (const item of issue.items || []) {
      if (item.channel) continue;
      const ask = askCut(item.ask);
      if (!ask) continue;
      if (item.fallback === true) {
        if (itemDone(item)) continue;
      } else if (!itemDone(item)) {
        // keep unfinished session rows
      } else continue;
      const key = issue.id + "\0" + ask;
      if (seen.has(key)) continue;
      seen.add(key);
      tagRow(item);
      (item.fallback === true ? tracked : rows).push({ issue: issue.id, ask,
        ...(typeof item.short === "string" && item.short.trim() ? { short: askCut(item.short) } : {}),
        status: item.fallback === true ? TRACKED : (statusWord(item) || "open"),
        ...(Array.isArray(item.kinds) ? { kinds: item.kinds.slice() } : {}),
        ...(Array.isArray(item.senses) ? { senses: item.senses.slice() } : {}),
        title: issue.title });
    }
  }
  return rows.concat(tracked).slice(0, limit);
}
export function carryFile(carried: ChecklistRow[]) {
  return { version: 1, issue: "", prompt: "", title: "", items: [], carried: carried || [] };
}
export function carryLine(filePath: string, count: number): string {
  return "Asks checklist for this message: " + filePath + ". It carries " + count +
    " still-open item(s) from this session's earlier issues and opens none of its own. " +
    "Mark one done, answered or dropped when this turn finishes it, and leave the rest.";
}
export const ASKS_RULES =
  "Write the asks checklist in a tool call of its own before any other tool call. It holds " +
  "{\"issue\", \"prompt\", \"title\", \"items\", \"carried\"}, and its \"items\" " +
  "must already hold the row for this request on the first write; never write it with empty " +
  "\"items\": []. Each separate ask is one item with \"ask\" in the user's words (the loop, " +
  "gate and jury judge by it) and \"short\" saying what is to be done in 3-7 plain words " +
  "starting with a verb, with no codes, ids, hashes or paths; for example " +
  "{\"ask\": \"Rename the loader and update its tests\", \"short\": \"Rename loader and tests\", " +
  "\"status\": \"open\"}; break a long or multi-part request into one row per separate thing to " +
  "do, rather than copying the whole request into one row. The work list shows each row as " +
  "its status followed by the short text. Give the issue a short \"title\" of a few words. " +
  "To change a row's status, use only the workforce_done tool { item, status, proof } to tick " +
  "or add a row; do not edit the asks checklist by hand. " +
  "To finish a row, give status \"done\" and an optional one-line \"proof\"; the plugin attaches " +
  "evidence itself; never edit owner or issue files. Mark a question you answered \"answered\" " +
  "too; one the user withdrew or sent by mistake is \"dropped\". An open-ended instruction with no finish " +
  "condition is \"standing\". Use \"blocked\" only for things the user or the outside world " +
  "must settle, never for a row waiting on our own running agent: leave that row \"open\" " +
  "or use status \"waiting\" with \"waitingOn\": \"<agent spawn id>\", and it becomes workable " +
  "when the agent's result arrives. A row the user asked to hold gets status \"waiting: user\" " +
  "(or \"waiting\" with \"waitingOn\": \"user\"); it is skipped until the next message of the user. " +
  "Update statuses and add any ask found along the way with " +
  "workforce_done. A subagent that holds only some rows has a line " +
  "\"Issue: <issue id> items 2, 3\" of its own in its prompt, so only those rows read as its " +
  "work: the numbers after \"Row numbers\" here, or for a row added since, its place among all " +
  "rows of its issue, finished ones counted. " +
  "Then show that list to the user as the first text of your reply, before any " +
  "other tool call: the file is the list, so print its title and the OPEN items " +
  "with their status, and keep it in view as the rows change. A finished row is " +
  "dropped from the list once its status is written; do not print it again.";
export function headLine(filePath: string, options: { issue?: string; rules?: boolean;
  carried?: ChecklistRow[]; untitled?: string[] } = {}): string {
  const parts: string[] = [];
  parts.push("Asks checklist for this message: " + filePath + ". Its issue is \"" +
    (options.issue || "i1") + "\"; write it first.");
  if (options.rules !== false) parts.push(ASKS_RULES);
  if (options.carried && options.carried.length) {
    parts.push("\"carried\" holds " + options.carried.length + " still-open item(s) from this " +
      "session's earlier issues, each naming its own issue id. Mark one done, " +
      "answered or dropped when this turn finishes or withdraws it and leave the " +
      "rest as they are; a carried row's status is written back onto the issue it " +
      "names.");
  }
  if (options.carried && options.carried.filter((row) => row.status !== TRACKED).length >= 3) {
    parts.push("With this many items open they are partitioned rather than worked one after " +
      "another: grouped by the files or areas they touch, the groups that share no " +
      "file go to parallel subagents now, each told which files it owns; only groups " +
      "that overlap wait. Heavy shell jobs (full test suites, builds, browser or 3D " +
      "runs) take turns through one queue for the whole computer by themselves.");
  }
  if (options.untitled && options.untitled.length) {
    parts.push("No title yet on " + options.untitled.join(", ") + ": give each a few words in " +
      "\"titles\": {\"<id>\": \"<title>\"}.");
  }
  return parts.join(" ");
}
export function restoreCarried(file: any, rows: ChecklistRow[]): any {
  if (!file || !Array.isArray(rows) || !rows.length) return file;
  if (Array.isArray(file.carried) && file.carried.length) return file;
  file.carried = rows.map((row) => {
    const out: any = { issue: row.issue, ask: row.ask,
      ...(typeof row.short === "string" && row.short.trim() ? { short: askCut(row.short) } : {}),
      status: row.status || "open" };
    if (Array.isArray(row.kinds)) out.kinds = row.kinds.slice();
    if (Array.isArray(row.senses)) out.senses = row.senses.slice();
    return tagRow(out);
  });
  return file;
}
export function pruneFile(file: any): any {
  if (!file || !Array.isArray(file.items)) return file;
  const kept = file.items.filter((item: ChecklistRow) => !itemDone(item));
  if (kept.length === file.items.length) return file;
  return Object.assign({}, file, { items: kept });
}
export function closePointer(issue: ChecklistLedger["issues"][number] | undefined, at?: string | null): boolean {
  if (!issue) return false;
  const items = issue.items || [];
  const real = items.some((item) => item && item.fallback !== true && !item.channel && !itemDone(item));
  const pointer = items.find((item) => item && item.fallback === true && !itemDone(item));
  if (!real || !pointer) return false;
  pointer.status = "done";
  issue.updated = at || issue.updated;
  return true;
}
export function untitledIssues(ledger: ChecklistLedger, skip?: string): string[] {
  return (ledger?.issues || []).filter((issue) => issue &&
    issue.state === "open" && issue.id !== skip && !issue.title &&
    (issue.items || []).some((item) => !item.channel && item.fallback !== true))
    .map((issue) => issue.id);
}
export function fromAgent(issue: any): boolean {
  return Boolean(issue && (issue.peer || issue.child));
}

export function opensIssue(prompt: string): boolean {
  const text = String(prompt || "");
  if (NO_REPLY.test(text)) return false;
  if (/^\s*\[agent-msg\s+from=([^\s\]]+)/i.test(text)) return true;
  return Boolean(text.trim()) && !INJECTED.test(text);
}

const SIDE_WORK_START = /^(?:please\s+|also\s+|and\s+)*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:also\s+)?)?(?:add|implement|fix|build|create|write|edit|change|update|delete|remove|rename|refactor|run|test|debug|investigate|review|find|make|install|commit|continue|resume|pick\s+up|carry\s+on|keep\s+going|go\s+on|work\s+on|do|start|finish|check|read)\b/i;

/** A side question is a question/answer detour, not a new work request. */
export function sideQuestion(prompt: string): boolean {
  const text = String(prompt || "").trim();
  if (!text) return false;
  if (/^\s*\[agent-msg\s/i.test(text) || /^\s*\//.test(text)) return false;
  if (TRACK_REQUEST.test(text) || PICK_UP_REQUEST.test(text)) return false;
  const asks = /\?/.test(text) ||
    /^(?:what|who|where|when|why|how|which|is|are|was|were|do|does|did|can|could|would|should|will|have|has)\b/i.test(text) ||
    /[:;,-]\s*(?:what|who|where|when|why|how|which|is|are|was|were|do|does|did|can|could|would|should|will)\b/i.test(text);
  if (!asks) return false;
  return !SIDE_WORK_START.test(text);
}

export function wantsChecklist(prompt: string): boolean {
  const text = String(prompt || "");
  return Boolean(/^\s*\[agent-msg\s+from=([^\s\]]+)/i.test(text)) ||
    text.trim().split(/\s+/).filter(Boolean).length >= CHECKLIST_MIN_WORDS ||
    SLASH_COMMAND.test(text) || PICK_UP_REQUEST.test(text) || TRACK_REQUEST.test(text);
}

export function briefLine(filePath: string, issueId: string, count = 0): string {
  return "Asks checklist for this message: " + filePath + ". It is recorded as \"" + issueId +
    "\". When this turn answers or settles it, use workforce_done { item: <the user's words>, status: \"answered\" (or " +
    "\"done\", \"dropped\") }; if it asks for work, add one \"open\" item per ask to \"items\", with \"short\": 3-7 plain words starting with a verb." +
    (count ? " \"carried\" holds " + count + " still-open item(s) from earlier messages: mark " +
      "the ones this turn settles." : "");
}

export function reminderLine(ledger: ChecklistLedger): string {
  const due = (ledger?.issues || []).filter((issue) => issue && issue.state === "open" &&
    (issue as any).reminder === "due" && (issue.items || []).some((item) =>
      item.fallback === true && !itemDone(item) && !isUserHeld(item)));
  for (const issue of due) (issue as any).reminder = "told";
  return due.length ? " No status was written for " + due.map((issue) => issue.id).join(", ") +
    ": mark it in \"carried\" if it is settled." : "";
}
export function lateItems(ledger: ChecklistLedger, issueId: string, rows: ChecklistRow[],
  opts: { at?: string | null } = {}): number {
  const issue = (ledger.issues || []).find((row) => row && row.id === issueId);
  if (!issue || issue.state === "closed") return 0;
  let landed = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !itemDone(row)) continue;
    const want = String(row.status || "").trim().slice(0, 40);
    for (const item of issue.items || []) {
      if (!item || item.channel || item.fallback === true || itemDone(item)) continue;
      if (String(item.ask || "").slice(0, CARRY_ASK) !== String(row.ask || "").slice(0, CARRY_ASK)) continue;
      item.status = want;
      stampItem(issue, item, opts.at);
      landed += 1;
    }
  }
  if (landed) issue.updated = opts.at || issue.updated;
  return landed;
}
export function lateMarks(ledger: ChecklistLedger, files: Array<ChecklistFile | null>,
  opts: { at?: string | null } = {}): number {
  let landed = 0;
  for (const file of files || []) {
    if (!file) continue;
    if (!file.issue) {
      if (absorbCarried(ledger, file.carried, opts)) landed += 1;
      continue;
    }
    if (absorbCarried(ledger, file.carried, opts)) landed += 1;
    if (lateItems(ledger, file.issue, file.items, opts)) landed += 1;
    if (absorbTitles(ledger, file.titles)) landed += 1;
  }
  return landed;
}
export function landFile(ledger: ChecklistLedger, issueId: string, file: ChecklistFile,
  opts: { at?: string | null } = {}): boolean {
  if (!ledger || !file) return false;
  if (!issueId) return lateMarks(ledger, [file], opts) > 0;
  const issue = (ledger.issues || []).find((row) => row && row.id === issueId);
  if (!issue || issue.state === "closed") return false;
  const written = (issue.items || []).some((item) => item && !item.channel && item.fallback !== true);
  const changed = written ? lateMarks(ledger, [file], opts) > 0
    : absorbFile(ledger, issueId, file, opts);
  closePointer(issue, opts.at);
  return changed;
}

// The ASKS count, ported from wf-task-tag.count_asks and wf-widen.asks_line.
export const WORD_NUM: Record<string, number> = { two: 2, three: 3, four: 4, five: 5 };
export const STATED_COUNT = /(^|[^\w])(two|three|four|five|\d+)\s+(?:things?|issues?|questions?|parts?|items?|points?)\b/i;
export const ORDINAL = /\b(number\s+(two|three|four|2|3|4)|second(ly)?\b|third(ly)?\b)/i;
export const ENUMERATED = /^\s{0,3}(\d+[.)]|[-*])\s+\S/gm;
export const SECTION_FAMILIES = [/^#{1,6}\s+\S/gm, /^\*\*[^*\n]{2,60}\*\*/gm, /^\s{0,3}\d+[.)]\s+\S/gm];

export function countAsks(prompt: string): { count: number; how: string } {
  const text = String(prompt || "");
  if (/^\s*(?:Base directory for this skill|Caveat:|This session is being continued|Another Claude session sent a message|Stop hook feedback|\d+ background agents? (?:was|were) stopped|\[Cross-session (?:idle|delivery) notice\]|<(?:[a-z-]+-message|system-reminder|task-notification)\b)/i.test(text)) {
    return { count: 1, how: "injected preamble, not the user's ask" };
  }
  const stated = STATED_COUNT.exec(text);
  if (stated) {
    const raw = String(stated[2]).toLowerCase();
    const n = WORD_NUM[raw] ?? parseInt(raw, 10);
    if (n >= 2 && n <= 9) return { count: n, how: "the user stated it: " + stated[0].trim() };
  }
  const listed = (text.match(ENUMERATED) || []).length;
  if (listed >= 2) return { count: listed, how: listed + " enumerated lines" };
  if (ORDINAL.test(text)) return { count: 2, how: "ordinal marker present; a floor" };
  return { count: 1, how: "no explicit enumeration" };
}

export function sectionCount(reply: string): number {
  const text = String(reply || "");
  return SECTION_FAMILIES.reduce((best, rx) => {
    const hits = (text.match(rx) || []).length;
    return hits > best ? hits : best;
  }, 0);
}

export function asksLine(prompt: string, reply: string): string {
  const text = String(reply || "");
  if (!text.trim()) return "";
  const { count, how } = countAsks(prompt);
  if (count < 2) return "";
  const got = sectionCount(text);
  if (got >= count) return "";
  return "ASKS: the prompt made " + count + " request(s) (" + how + ") and this reply carries " +
    got + " section(s). One heading per thing asked, in the order raised; each answered, or " +
    "named as not answered.";
}
