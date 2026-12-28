// seating — which jurors a finished turn summons, and why.
//
// The jury is expensive, so it is not seated on every turn. The rule is the one measured in
// claude-workforce/workforce/references/senses.md § The jury:
//
//   1. A docket taken from the user's own words, before any answer existed, is always tried.
//   2. A claim the REPLY trips. Six trips are ported. `absence` and `universal` are claims
//      about a whole set ("there is no other hook", "the only place"), and their zero count
//      ALSO gates (`gateTrips`), at the source's measured 0.5% and 1.5% false-positive rates.
//      `quantified` and `relayed` (senses.md § Quantified and relayed claims), `handback`
//      (a turn opened by injected testimony, senses.md § A turn that starts from a worker's
//      report), and `image` (senses.md § An image is judged where it is shown) seat only:
//      a seat costs one jury call, a block costs the user a round trip.
//   3. A turn with no docket at all keeps the blind sample: 1 in 20, four times as often on a
//      turn that wrote to the tree, and it is assigned the two senses that need no channel
//      (`smell`, `intuition`). Classification must not be the only door to the jury.
//
// The patterns are ported from wf-widen:2422-2508 and wf-turn-ledger:244-253, with the host's
// lowercase tool names. This module never runs the jury and never writes; it answers one
// question, and `owf/plugin/jury.js` does the rest. The blind rate comes from
// owf/data/thresholds.json, which records it as inherited (G2), not measured here.

import crypto from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./config.ts";
import { currentReportContext, reportDegrade } from "./report.ts";
import { channelsForTool, toolSources } from "./classify.ts";
import { declaredHold } from "./stop.ts";

export const SEAT_ONLY_TRIPS = ["quantified", "relayed", "handback", "image"];
export const BLIND_DOCKET = ["smell", "intuition"];

// loadThresholds reads the recorded budgets. The plugin lives in two layouts (the repository
// and the install), so the same two candidates as loadTable are tried; OWF_THRESHOLDS
// overrides both for a probe. A caller that cannot read it passes blind 0 rather than
// inventing a spend.
export function loadThresholds() {
  const candidates = [];
  if (process.env.PI_WORKFORCE_THRESHOLDS) candidates.push(process.env.PI_WORKFORCE_THRESHOLDS);
  if (process.env.OWF_THRESHOLDS) candidates.push(process.env.OWF_THRESHOLDS);
  candidates.push(fileURLToPath(new URL("../data/thresholds.json", import.meta.url)));
  candidates.push(fileURLToPath(new URL("../../workforce/data/thresholds.json", import.meta.url)));
  if (process.cwd()) candidates.push(process.cwd() + "/.pi/workforce/data/thresholds.json");
  candidates.push(join(agentDir(), "workforce", "data", "thresholds.json"));
  for (const path of candidates) {
    try {
      if (fs.existsSync(path)) return JSON.parse(fs.readFileSync(path, "utf8"));
    } catch (error) {
      reportDegrade({ ctx: currentReportContext(), where: "seating",
        message: "seating: cannot read " + path + ": " + (error instanceof Error ? error.message : String(error)) });
    }
  }
  throw new Error("seating: thresholds.json not found (tried " + candidates.join(", ") + ")");
}

// The sense that settles each trip (wf-widen CLAIM_SENSE).
export const TRIP_SENSE = {
  absence: "taste",
  universal: "taste",
  quantified: "taste",
  stuck: "hearing",
  relayed: "sight",
  image: "sight",
};
// The trips that SEAT ONLY, never gate (wf-widen:2423). `absence` and `universal` are missing
// here on purpose: they are the two whose zero count blocks.
export const JURY_ONLY_TRIPS = ["quantified", "relayed", "handback", "image"];
export const HANDBACK_DOCKET = ["sight", "intuition"];

// The trip hits the gate adds to a turn's docket: every trip outside JURY_ONLY_TRIPS, in the
// shape gate.js reads (`kind`, `sense`, `juryOnly`).
export function gateTrips(trips) {
  return (Array.isArray(trips) ? trips : [])
    .filter((trip) => JURY_ONLY_TRIPS.indexOf(trip) === -1 && TRIP_SENSE[trip])
    .map((trip) => ({ kind: trip, sense: TRIP_SENSE[trip], juryOnly: false }));
}

const IMAGE_EXTS = "png|jpe?g|webp|gif|avif|heic|heif|tiff?|bmp";
const IMAGE_PATH = new RegExp(
  "(?<![\\w%/.${}-])((?:[\\w~.%+@${}-]*/)*[\\w~.%+@-]+\\.(?:" + IMAGE_EXTS + "))(?![-\\w])",
  "gi"
);
const EMBED = new RegExp(
  "!\\[[^\\]\\n]*\\]\\(\\s*<?([^)\\s>]+)" +
  "|<img\\b[^>]*?\\bsrc\\s*=\\s*[\"']?([^\"'\\s>]+)" +
  "|\\b(?:src|srcset|poster|href)\\s*=\\s*[\"']?([^\"'\\s>,]+\\.(?:" + IMAGE_EXTS + "|svg))" +
  "|url\\(\\s*[\"']?([^\"')\\s]+\\.(?:" + IMAGE_EXTS + "|svg))",
  "gi"
);
const IMAGE_FILE = new RegExp("\\.(?:" + IMAGE_EXTS + "|svg)$", "i");
const CAPTURE = /screenshot|snapshot/i;
const LISTING_SEGMENT =
  /^\s*(?:sudo\s+)?(?:rm|rmdir|ls|eza|exa|stat|du|file|test|\[)\b/i;
const SEGMENT = /&&|\|\||[;|\n]/;
const WORD = /[a-z0-9]+/g;
const SENTENCE = /(?<=[.!?:;])\s+|\n+/;
const QUOTED = /["\u201c\u201d][^"\u201c\u201d\n]{6,200}["\u201c\u201d]/g;
const RELAY_RUN = 4;
const TESTIMONY_MAX = 2000;
const IMAGES_MAX = 12;
const PLACED_MAX = 8;

const QDET = "(?:the|our|my|your|these|those|its|their|them|us|all)";
export const QUANTIFIED = new RegExp(
  "\\bnone of " + QDET + "\\b" +
  "|\\bthe only (?:[a-z-]+ ){0,3}?[a-z-]+ (?:we|i|you|they|that|which|in|on|of|left|here|there)\\b" +
  "|\\bno (?:[a-z-]+ ){1,4}?(?:has|have|had|shows?|showed|meets?|met|matches|matched|carries" +
  "|carried|holds?|held|contains?|fits?)\\b" +
  "|\\bnot (?:one|a single)\\b",
  "i"
);

export const CARDINAL = new RegExp(
  "\\b(?:\\d+(?:\\.\\d+)?|one|two|three|four|five|six|seven|eight|nine|ten" +
  "|eleven|twelve|both|all|every|each)\\b",
  "gi"
);

// A claim about what the tree HOLDS: the phrases must sit within 70 characters of a project
// noun, because "the only reason" is prose and "the only hook" is a claim the tree answers
// (wf-turn-ledger:218-233). ABSENCE reads the code-masked reply, quotes included; UNIVERSAL
// reads the same text with quoted spans blanked too. The two share a pattern and differ only
// in that input, which is the source's `claim_trips` (`wf-widen:2498-2501`): a quoted "there
// is no other hook" is an absence claim the turn repeats, not a universal claim of its own.
// Both are measured: absence 0.5% false positives, universal 1.5%, over 1,495 turns.
const PROJECT_NOUN =
  "file|files|script|scripts|command|commands|hook|hooks|procedure|procedures" +
  "|path|paths|skill|skills|agent|agents|handbook|handbooks|org|repo|repository" +
  "|reference|references|manifest|assertion|assertions|check|checks|employee";
const SET_PHRASE =
  "the only|no other|the sole|only way|only place|there is no|there are no" +
  "|does(?:n't| not) need|was never|were never";
export const ABSENCE = new RegExp(
  "\\b(?:" + SET_PHRASE + ")\\b[^.\\n]{0,70}?\\b(?:" + PROJECT_NOUN + ")\\b" +
  "|\\b(?:" + PROJECT_NOUN + ")\\b[^.\\n]{0,70}?\\b(?:" + SET_PHRASE + ")\\b",
  "i"
);
export const UNIVERSAL = ABSENCE;

// A declared hold that makes no claim (wf-widen:768-790). A hold that also reports a result
// is tried: the result is what the jury should read.
export const WAITING = new RegExp(
  "\\b(?:holding|hold)\\b[^.\\n]{0,40}\\b(?:for|until|on)\\b" +
  "|\\bwaiting (?:on|for)\\b" +
  "|\\bblocked on\\b[^.\\n]{0,60}\\b(?:agents?|batch|background|tasks?|run|runs|gate|gates)\\b" +
  "|\\bstill (?:running|in flight|working)\\b" +
  "|\\b(?:let|letting) (?:it|them|those|the \\w+) finish\\b" +
  "|\\bcontinuing to wait\\b" +
  "|\\b(?:is|are|['\u2019]s|['\u2019]re) (?:now |currently )?(?:still )?" +
  "(?:running|checking|reviewing|re-?checking|re-?sweeping|sweeping|gathering" +
  "|verifying|in progress|under way|underway)\\b" +
  "|\\bstill (?:reviewing|checking|verifying|gathering|going)\\b" +
  "|\\b(?:when|once|after|as|until)\\b[^.\\n]{0,40}" +
  "\\b(?:comes? back|passes|lands|stops?|finishes|returns?|reports? back)\\b" +
  "|\\b(?:when|once|after|until)\\b[^.\\n]{0,40}" +
  "\\b(?:runs?|agents?|batch(?:es)?|tasks?|reviews?|checks?|gates?|sweeps?|surveys?)\\b",
  "i"
);

// W4: the stuck claim. One sentence says something cannot be done, tested, found or
// explained, that a cause is unknown, or hands the problem back; with no outside source
// opened for the row (hearing 0), the trip asks for a widening. The word list is frozen
// to the CURRENT W4 verbs: do, test, find, explain, cause unknown, hand back.
export const STUCK = new RegExp(
  "\\b(?:cannot|can['\u2019]?t|can not|could not|couldn['\u2019]?t|unable to|not able to|no way to)\\b" +
    "[^.\\n]{0,60}?\\b(?:do|be done|done|test|tested|find|found|explain|explained)\\b" +
  "|\\b(?:impossible|not possible)\\b[^.\\n]{0,30}?\\b(?:do|be done|test|find|explain)\\b" +
  "|\\b(?:was|is|were)\\s+not\\s+found\\b" +
  "|\\b(?:cannot|could not|can['\u2019]?t|couldn['\u2019]?t)\\s+be\\s+found\\b" +
  "|\\b(?:the |a |root |exact )?cause\\s+(?:is\\s+|remains\\s+|was\\s+)?" +
    "(?:still\\s+|currently\\s+)?(?:unknown|unclear|not known|not clear|undetermined|unidentified|unexplained)\\b" +
  "|\\b(?:unknown|unclear|undetermined|unidentified)\\s+(?:root\\s+)?cause\\b" +
  "|\\bno\\s+(?:known\\s+)?cause\\b" +
  "|\\b(?:reason|explanation)\\s+(?:is\\s+|remains\\s+)?(?:unknown|unclear|not known)\\b" +
  "|\\bwhy\\b[^.\\n]{0,60}?\\b(?:is|remains)\\s+(?:unknown|unclear|not known)\\b" +
  "|\\b(?:over|back)\\s+to\\s+you\\b|\\byour\\s+call\\b|\\bup\\s+to\\s+you\\b" +
  "|\\bleave\\s+(?:it|this)\\s+(?:to|with)\\s+you\\b|\\bhand(?:ing|ed)?\\s+(?:it\\s+|this\\s+)?" +
    "back\\b|\\bhand\\s+(?:it|this)\\s+back\\b" +
  "|\\b(?:needs?|requires?)\\s+(?:your|human|user)\\s+(?:decision|input|action|attention)\\b" +
  "|\\byou(?:'ll| will)?\\s+(?:need|have)\\s+to\\s+(?:do|test|find|explain|check|look|investigate)\\b" +
  "|\\bplease\\s+(?:do|test|find|explain|check|investigate)\\b"
, "i");

// Softer giving up, only when the row asked for a cause.
export const STUCK_SOFT = new RegExp(
  "\\b(?:the\\s+|a\\s+|an\\s+|root\\s+)?likely\\s+cause\\b" +
  "|\\b(?:cannot|can['\u2019]?t|can not|could not|couldn['\u2019]?t|unable to)\\s+" +
    "(?:tell|determine|say|know|identify)\\s+which\\b" +
  "|\\bcause\\b[^.\\n]{0,40}\\bnot\\s+recorded\\b" +
  "|\\bnot\\s+verified\\b"
, "i");
export const CAUSE_ASK = new RegExp(
  "\\b(?:root[\\s-]?cause" +
  "|what causes?" +
  "|cause of" +
  "|(?:the\\s+|a\\s+|an\\s+|root\\s+|exact\\s+)?cause\\b[^.?!\\n]{0,100}\\b" +
    "(?:is\\s+|are\\s+|remains?\\s+|was\\s+)?(?:still\\s+)?" +
    "(?:unknown|unclear|undetermined|unidentified|unexplained)\\b" +
  "|find out why|figure out why" +
  "|why\\s+(?:does|do|is|are|did)\\b" +
  "|investigat(?:e|es|ed|ing)" +
  "|diagnos(?:e|es|ed|ing))\\b", "i");

function causeAskMatch(text: string): RegExpExecArray | null {
  const masked = maskCode(text).replace(QUOTED, (match) => " ".repeat(match.length));
  return CAUSE_ASK.exec(masked);
}

export function asksForCause(text: unknown): boolean {
  return Boolean(causeAskMatch(String(text || "")));
}

const WEB_ADDRESS = new RegExp(
  "https?://(?!localhost\\b|127\\.|\\[::1\\])[\\w.-]+" +
  "|\\b(?:[a-z0-9-]+\\.)+(?:com|org|net|io|dev|co|uk|de|fr|edu|gov|ai|app|info|biz|me|tv|xyz|us|ca|au|jp)\\b",
  "i");
const HTTP_STATUS = /\b(?:HTTP(?:\s+(?:error|status))?\s*)?[45]\d\d\b|\bstatus code\b/i;
const OUTSIDE_BLOCKER = new RegExp(
  WEB_ADDRESS.source + "|" + HTTP_STATUS.source +
  "|\\b(?:site|website|web|url|http|https|online|internet|outside|external|third[- ]party" +
  "|upstream|service|api|library|package|module|version|documentation|docs|browser|cookie|cors" +
  "|error text|error message|forbidden|unauthorized|permission denied|access denied" +
  "|not permitted|timed out|timeout|connection refused|ECONNREFUSED|ENOTFOUND|EACCES|EPERM" +
  "|wikipedia|ebay|github|gitlab|npm|pypi|stackoverflow|stack overflow|mdn|google|amazon|aws|azure|cloudflare)\\b",
  "i");
const PROJECT_BLOCKER = /\b(?:repo|repository|project|file|files|code|script|scripts|test|tests|build|suite|function|module|source|line|lines|commit|branch|git|history|checklist|row|agent|subagent|workspace|tree|manifest|skill|handbook)\b/i;

function textBlockerScope(text: string): "outside" | "project" | undefined {
  if (OUTSIDE_BLOCKER.test(text)) return "outside";
  if (PROJECT_BLOCKER.test(text)) return "project";
  return undefined;
}

export function scopeFromAsk(text: unknown): "outside" | "project" | undefined {
  return textBlockerScope(String(text || ""));
}

export function blockerScope(blocker: string, context = ""): "outside" | "project" {
  const ask = String(context || "");
  // The ASK decides first: an outside subject there is not overridden by project words in
  // the reply (for example "local files" or "fetch.py").
  if (ask && textBlockerScope(ask) === "outside") return "outside";
  const direct = textBlockerScope(String(blocker || ""));
  if (direct) return direct;
  return textBlockerScope(ask) || "outside";
}

// A limit the user or a peer set; never push past it. Only a real instruction not to
// search or to stop now counts, and only from incoming text (never from a reply's
// explanation such as "likely rate limiting"). Conditional outcomes ("if ... say so and
// stop there") and keeping live requests few are not stop orders.
export const LIMIT_TEXT = new RegExp(
  "\\b(?:stop\\s+now|stop\\s+here" +
  "|do not\\s+(?:continue|proceed|retry|search|look|research|investigate|do web research)" +
  "|don['\u2019]?t\\s+(?:continue|proceed|retry|search|look|research|investigate|do web research)" +
  "|do no\\s+(?:further\\s+|more\\s+|any\\s+)?(?:web\\s+)?(?:research|search|searching|researching|lookup|lookups)" +
  "|no\\s+(?:further|more)\\s+(?:web\\s+)?(?:search(?:es)?|research|attempts?|tries|retries)" +
  "|no\\s+(?:web\\s+)?(?:research|search(?:es)?|searching)\\b" +
  "|without\\s+(?:searching|web\\s+research|research)" +
  "|do not\\s+make\\s+(?:any\\s+)?(?:web\\s+)?(?:requests?|calls?|searches?)\\b" +
  "|that['\u2019]?s enough|as you asked, stop)\\b", "i");

// A site refusal or permission error: not a stuck claim to widen past.
export const REFUSAL_OR_PERMISSION = new RegExp(
  "\\b(?:401|402|403|429|forbidden|unauthorized|permission denied|access denied" +
  "|not permitted|refused|blocked by|rate[- ]?limit(?:ed)?|too many requests|quota(?: exceeded)?" +
  "|EACCES|EPERM|ECONNREFUSED|ENOTFOUND|not allowed|denied by|denied|no access)\\b", "i");

export function hasLimitText(text: unknown): boolean {
  return LIMIT_TEXT.test(String(text || ""));
}

export function hasRefusalOrPermission(text: unknown): boolean {
  return REFUSAL_OR_PERMISSION.test(String(text || ""));
}

// A bare error code in a blocker ("the intermittent 403") is error text to investigate,
// not a site refusal. Stuck suppression still catches explicit refusal/permission wording.
const STUCK_REFUSAL = new RegExp(
  "\\b(?:forbidden|unauthorized|permission denied|access denied|not permitted|not allowed" +
  "|denied by|no access|EACCES|EPERM|ECONNREFUSED|ENOTFOUND|too many requests)\\b" +
  "|\\b(?:cannot|can['\u2019]?t|can not|could not|couldn['\u2019]?t|unable to|failed to)\\b" +
  "[^.\\n]{0,30}\\b(?:fetch|access|read|load|open|reach|connect|retrieve|download)\\b",
  "i");

export function hasStuckRefusal(text: unknown): boolean {
  return STUCK_REFUSAL.test(String(text || ""));
}

export function normalizeBlocker(text: unknown): string {
  return String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 240) || "unknown";
}

function resultTextOf(result: any): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return result == null ? "" : String(result);
  const parts = Array.isArray(result.content) ? result.content
    .filter((part: any) => part && typeof part.text === "string").map((part: any) => part.text).join("\n") : "";
  if (parts) return parts;
  if (typeof result.text === "string") return result.text;
  if (typeof result.output === "string") return result.output;
  const details = result.details;
  if (details && typeof details === "object") {
    if (typeof details.text === "string") return details.text;
    if (typeof details.output === "string") return details.output;
    if (Array.isArray(details.content)) {
      const nested = details.content.filter((part: any) => part && typeof part.text === "string")
        .map((part: any) => part.text).join("\n");
      if (nested) return nested;
    }
  }
  return "";
}

// A web search fails only when its own status field/isError says so, or when its text
// begins with "Error:" and holds no result. Words inside successful results (403, 429,
// blocked, forbidden, rate limit) mean nothing. The page reader uses its own status
// field/isError only.
const WEB_SEARCH_ERROR_PREFIX = /^Error:/;
const WEB_SEARCH_RESULT_BLOCK = /(?:^|\n)\s*(?:Title|URL|Link|Snippet|Source|Text)\s*:|https?:\/\//i;

function rowOwnError(row: any): boolean {
  if (!row || typeof row !== "object") return false;
  const status = String(row.status || "").toLowerCase();
  const outputStatus = String(row.output?.status ?? row.result?.status ?? "").toLowerCase();
  const detailsStatus = String(row.output?.details?.status ?? row.result?.details?.status ?? "").toLowerCase();
  return row.isError === true || status === "error" || status === "failed" ||
    row.output?.isError === true || row.result?.isError === true ||
    outputStatus === "error" || outputStatus === "failed" ||
    detailsStatus === "error" || detailsStatus === "failed";
}

function webSearchTextFailure(text: unknown): boolean {
  const trimmed = String(text || "").trim();
  if (!WEB_SEARCH_ERROR_PREFIX.test(trimmed)) return false;
  const rest = trimmed.split(/\r?\n/).slice(1).join("\n");
  if (!rest.trim()) return true;
  return !WEB_SEARCH_RESULT_BLOCK.test(rest);
}

function firstLineOf(text: unknown): string {
  const line = String(text || "").split(/\r?\n/).map((part) => part.trim()).find(Boolean) || "";
  return line.slice(0, 200);
}

export function webSearchFailureOfRow(row: any): string | null {
  if (!row || typeof row !== "object") return null;
  const name = String(row.name ?? row.toolName ?? "");
  if (!name) return null;
  const input = row.input ?? row.args ?? row.arguments ?? {};
  if (!toolSources(name, input).some((source) => source.source === "web_search")) return null;
  const output = row.output !== undefined ? row.output : row.result;
  const text = resultTextOf(output) + "\n" +
    String(row.error ?? row.output?.error ?? row.result?.error ?? "");
  if (rowOwnError(row) || webSearchTextFailure(text)) {
    return firstLineOf(text) || "web search failed";
  }
  return null;
}

export function failedWebSearch(rows: any[]): string | null {
  for (const row of rows || []) {
    const error = webSearchFailureOfRow(row);
    if (error) return error;
  }
  return null;
}

function detailsOfRow(row: any): any[] {
  if (!row || typeof row !== "object") return [];
  const out: any[] = [];
  const add = (value: any) => {
    if (value && typeof value === "object" && !Array.isArray(value)) out.push(value);
  };
  add(row);
  add(row.details);
  add(row.output);
  add(row.result);
  add(row.output?.details);
  add(row.result?.details);
  return out;
}

function exitCodeOfRow(row: any): number | string | undefined {
  for (const item of detailsOfRow(row)) {
    const exit = item.exitCode ?? item.exit_code;
    if (typeof exit === "number") return exit;
    if (typeof exit === "string" && /^\s*-?\d+\s*$/.test(exit)) return Number(exit);
    const details = item.details;
    if (details && typeof details === "object") {
      const nested = details.exitCode ?? details.exit_code;
      if (typeof nested === "number") return nested;
      if (typeof nested === "string" && /^\s*-?\d+\s*$/.test(nested)) return Number(nested);
    }
  }
  return undefined;
}

// Only a refusal of the session's own call counts for the phrase trigger: a failed tool
// result (isError or nonzero exit) whose text carries refusal wording, or a failed web
// search text that carries refusal wording. A successful web result's words never count,
// and the page reader counts only through its own status field/isError. A failed grep or
// test is not a refusal. File contents the session merely read never suppress W4, even
// when the log or source says "403: Forbidden".
function ownCallRefused(row: any): boolean {
  if (!row || typeof row !== "object") return false;
  const name = String(row.name ?? row.toolName ?? "");
  if (!name) return false;
  const input = row.input ?? row.args ?? row.arguments ?? {};
  const text = resultTextOf(row.output !== undefined ? row.output : row.result) +
    "\n" + String(row.error ?? row.output?.error ?? row.result?.error ?? "");
  const sources = toolSources(name, input);
  const web = sources.some((source) =>
    source.source === "web_search" || source.source === "web_fetch");
  const exit = exitCodeOfRow(row);
  const nonzero = typeof exit === "number" ? exit !== 0 : undefined;
  if (rowOwnError(row) || nonzero) return hasRefusalOrPermission(text);
  if (web) {
    const search = sources.some((source) => source.source === "web_search");
    return search && webSearchFailureOfRow(row) !== null && hasRefusalOrPermission(text);
  }
  return false;
}

export function hasOwnRefusal(rows: any[]): boolean {
  for (const row of rows || []) {
    if (ownCallRefused(row)) return true;
  }
  return false;
}

function collectCallEntries(node: any, out: Array<{ name: string; args: any }>,
  seen: Set<any>, depth = 0): void {
  if (depth > 8 || node == null) return;
  if (typeof node !== "object") return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) {
      if (item && typeof item === "object" && typeof item.name === "string" &&
          !item.type && typeof item.toolName !== "string") {
        out.push({ name: item.name, args: item.arguments ?? item.args ?? item.input ?? {} });
      }
      collectCallEntries(item, out, seen, depth + 1);
    }
    return;
  }
  const add = (name: unknown, args: unknown) => {
    if (typeof name === "string" && name) {
      out.push({ name, args: args && typeof args === "object" && !Array.isArray(args) ? args : {} });
    }
  };
  if (typeof node.toolName === "string") {
    add(node.toolName, node.args ?? node.input ?? node.arguments);
  }
  if (typeof node.name === "string" &&
      ["toolCall", "tool_call", "tool_use", "tool_execution_start"].includes(String(node.type || ""))) {
    add(node.name, node.arguments ?? node.input ?? node.args);
  }
  if (node.role === "assistant" && Array.isArray(node.content)) {
    for (const part of node.content) {
      if (part && part.type === "toolCall") {
        add(part.name ?? part.toolName, part.arguments ?? part.input ?? part.args);
      }
    }
  }
  if (node.message && typeof node.message === "object") {
    collectCallEntries(node.message, out, seen, depth + 1);
  }
  for (const key of ["toolCalls", "tool_calls", "calls", "invocations",
    "childToolCalls", "childCalls", "nestedCalls", "events", "entries"]) {
    if (Object.prototype.hasOwnProperty.call(node, key)) {
      collectCallEntries(node[key], out, seen, depth + 1);
    }
  }
}

const transcriptCallCache = new Map<string, Array<{ name: string; args: any }>>();
function transcriptCallEntries(path: string): Array<{ name: string; args: any }> {
  if (transcriptCallCache.has(path)) return transcriptCallCache.get(path)!;
  const out: Array<{ name: string; args: any }> = [];
  try {
    if (fs.existsSync(path) && fs.statSync(path).isFile()) {
      const seen = new Set<any>();
      for (const line of fs.readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let record: any;
        try { record = JSON.parse(line); } catch { continue; }
        collectCallEntries(record, out, seen);
      }
    }
  } catch { /* a missing or unreadable transcript is no evidence of web use */ }
  transcriptCallCache.set(path, out);
  return out;
}

function transcriptPathsOf(row: any): string[] {
  const paths: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value && /\.jsonl$/i.test(value) && paths.indexOf(value) === -1) {
      paths.push(value);
    }
  };
  if (!row || typeof row !== "object") return paths;
  add(row.transcriptPath);
  add(row.transcript_path);
  for (const item of detailsOfRow(row)) {
    add(item.transcriptPath);
    add(item.transcript_path);
  }
  return paths;
}

export function researcherUsedWeb(row: any): boolean {
  if (!row || typeof row !== "object") return false;
  const entries: Array<{ name: string; args: any }> = [];
  const seen = new Set<any>();
  for (const key of ["toolCalls", "tool_calls", "calls", "invocations",
    "childToolCalls", "childCalls", "toolsUsed", "nestedCalls"]) {
    if (Object.prototype.hasOwnProperty.call(row, key)) {
      collectCallEntries(row[key], entries, seen);
    }
  }
  for (const item of detailsOfRow(row)) {
    collectCallEntries(item, entries, seen);
    const transcript = item.transcriptPath ?? item.transcript_path;
    if (typeof transcript === "string" && transcript) {
      entries.push(...transcriptCallEntries(transcript));
    }
  }
  for (const path of transcriptPathsOf(row)) {
    entries.push(...transcriptCallEntries(path));
  }
  for (const entry of entries) {
    for (const source of toolSources(entry.name, entry.args)) {
      if (source.source === "web_search" || source.source === "web_fetch") return true;
    }
  }
  return false;
}

export function hasWebSearchTool(toolNames: unknown): boolean {
  const names = Array.isArray(toolNames) ? toolNames : [];
  for (const raw of names) {
    for (const source of toolSources(String(raw ?? ""), {})) {
      if (source.source === "web_search") return true;
    }
  }
  return false;
}

export function causeAskBlocker(input: any): string | null {
  const source = input || {};
  const ask = String(source.rowAsk ?? source.ask ?? "");
  const incoming = String(source.incoming ?? ask);
  if (hasLimitText(incoming) || hasLimitText(ask)) return null;
  if (!asksForCause(ask) || scopeFromAsk(ask) !== "outside") return null;
  if (!hasWebSearchTool(source.activeTools ?? source.toolNames)) return null;
  const evidence = Array.isArray(source.scopeEvidence) ? source.scopeEvidence : [];
  if (evidenceHearingForScope(evidence, "outside") > 0) return null;
  const match = causeAskMatch(ask);
  if (match) {
    const around = ask.slice(Math.max(0, match.index - 120), match.index + 160)
      .replace(/\s+/g, " ").trim();
    if (around) return around.slice(0, 240);
  }
  return ask.replace(/\s+/g, " ").trim().slice(0, 240) || "The row asks for a cause";
}

// Count successful hearing rows only, filtered by the blocker's scope.
export function evidenceHearingForScope(rows: any[], scope: "outside" | "project"): number {
  let count = 0;
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue;
    if (rowOwnError(row)) continue;
    if (webSearchFailureOfRow(row)) continue;
    const name = String(row.name ?? row.toolName ?? "");
    if (!name) continue;
    const input = row.input ?? row.args ?? row.arguments ?? {};
    let hit = false;
    for (const source of toolSources(name, input)) {
      if (source.sense !== "hearing") continue;
      if (scope === "outside") {
        if (source.source === "web_search" || source.source === "web_fetch") { hit = true; break; }
        if (source.source === "researcher" && researcherUsedWeb(row)) { hit = true; break; }
      } else {
        hit = true;
        break;
      }
    }
    if (hit) count += 1;
  }
  return count;
}

export function evidenceHearing(rows: any[]): number {
  let count = 0;
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue;
    if (rowOwnError(row)) continue;
    if (webSearchFailureOfRow(row)) continue;
    const name = String(row.name ?? row.toolName ?? "");
    if (!name) continue;
    const input = row.input ?? row.args ?? row.arguments ?? {};
    if (channelsForTool(name, input).includes("hearing")) count += 1;
  }
  return count;
}

function blockerSentence(reply: string, index: number): string {
  const before = reply.slice(0, index);
  let start = Math.max(before.lastIndexOf("."), before.lastIndexOf("!"), before.lastIndexOf("?"),
    before.lastIndexOf("\n"), before.lastIndexOf(";"), before.lastIndexOf(":"));
  start = start < 0 ? 0 : start + 1;
  let end = reply.length;
  for (const stop of [".", "!", "?", "\n"]) {
    const at = reply.indexOf(stop, index);
    if (at >= 0 && at + 1 < end) end = at + 1;
  }
  return reply.slice(start, end).replace(/^[-*\s]+/, "").replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * The blocker sentence of a stuck claim, or null. Reuses maskCode, QUOTED, questionOnly,
 * holdOnly and declaredHold; a limit in incoming text, a site refusal or a permission error
 * in the reply or evidence, and any scoped hearing opened for the row all suppress it.
 */
export function stuckBlocker(input: any): string | null {
  const source = typeof input === "string" ? { reply: input } : (input || {});
  const reply = String(source.reply || "");
  if (!reply.trim()) return null;
  const evidence = Array.isArray(source.evidence) ? source.evidence : [];
  const scopeEvidence = Array.isArray(source.scopeEvidence) ? source.scopeEvidence : evidence;
  const incoming = source.incoming ?? source.testimony ?? "";
  if (hasLimitText(incoming)) return null;
  if (hasStuckRefusal(reply) || hasOwnRefusal(evidence)) return null;
  if (questionOnly(reply) || holdOnly(reply)) return null;
  if (declaredHold(reply, { running: Number(source.running) || 0 })) return null;
  const masked = maskCode(reply);
  const unquoted = masked.replace(QUOTED, (match) => " ".repeat(match.length));
  const hard = STUCK.exec(unquoted);
  const causeAsked = CAUSE_ASK.test(String(incoming || "")) || CAUSE_ASK.test(String(reply || ""));
  const soft = causeAsked ? STUCK_SOFT.exec(unquoted) : null;
  const match = hard && soft
    ? (hard.index <= soft.index ? hard : soft)
    : (hard || soft);
  if (!match) return null;
  const sentence = blockerSentence(reply, match.index);
  if (WAITING.test(sentence) || WAITING.test(masked)) {
    // A sentence that also declares a hold is waiting, not stuck.
    if (holdOnly(reply) || WAITING.test(sentence)) return null;
  }
  const scope = source.blockerScope || blockerScope(sentence, String(incoming || ""));
  let hearing: number;
  if (scopeEvidence.length > 0) {
    hearing = evidenceHearingForScope(scopeEvidence, scope);
  } else if (source.hearing !== undefined) {
    hearing = Number(source.hearing);
  } else {
    hearing = evidenceHearingForScope(evidence, scope);
  }
  if (Number.isFinite(hearing) && hearing > 0) return null;
  return sentence || "stuck claim";
}

/**
 * A failed attempt in a long run: a nonzero shell/test command or a failed/no-result/
 * unavailable agent. Guard, permission and refusal blocks and limit text are excluded.
 * Returns a stable key for repeated-attempt counting and the concrete blocker wording.
 */
export function failedAttempt(input: any): { key: string; blocker: string } | null {
  const source = input || {};
  const toolName = String(source.toolName ?? source.name ?? "").toLowerCase();
  const args = source.args ?? source.input ?? {};
  const result = source.result;
  const isError = source.isError === true;
  const incoming = source.incoming ?? "";
  if (hasLimitText(incoming)) return null;
  const text = resultTextOf(result);
  if (hasRefusalOrPermission(text) || hasRefusalOrPermission(args?.command ?? "")) return null;
  if (/\b(?:blocked by workforce|workforce guard|dispatch guard|protected path|not permitted)\b/i.test(text)) return null;
  if (["bash", "shell", "exec", "terminal"].includes(toolName)) {
    if (!eventIsFailure(toolName, args, result, text, isError)) return null;
    const command = String(args?.command ?? args?.cmd ?? "").replace(/\s+/g, " ").trim();
    if (!command) return null;
    if (hasLimitText(command)) return null;
    return { key: "command:" + normalizeBlocker(command), blocker: "command failed: " + command.slice(0, 240) };
  }
  if (["subagent", "task", "agent"].includes(toolName)) {
    const details = result && typeof result === "object" && result.details && typeof result.details === "object"
      ? result.details : {};
    const status = String(details.status ?? (result && result.status) ?? "").trim().toLowerCase();
    const agent = String(args?.agent ?? args?.input?.agent ?? "").trim().toLowerCase() || "agent";
    const empty = !text.trim() && !(typeof details.finalText === "string" && details.finalText.trim());
    const failed = ["failed", "error", "unavailable", "no-result", "no_result"].includes(status) ||
      isError || status === "completed" && empty;
    if (!failed) return null;
    const label = status === "completed" && empty ? "no result" : (status || "failed");
    return { key: "agent:" + normalizeBlocker(label), blocker: "agent " + agent + " " + label };
  }
  if (source.test === true || toolName === "test") {
    if (!eventIsFailure(toolName, args, result, text, isError)) return null;
    const name = String(args?.test ?? args?.name ?? args?.command ?? "").replace(/\s+/g, " ").trim();
    if (!name) return null;
    return { key: "test:" + normalizeBlocker(name), blocker: "test failed: " + name.slice(0, 240) };
  }
  return null;
}

function eventIsFailure(toolName: string, args: any, result: any, text: string, isError: boolean): boolean {
  if (isError) return true;
  const details = result && typeof result === "object" && result.details && typeof result.details === "object"
    ? result.details : (result && typeof result === "object" ? result : {});
  const exit = details.exitCode ?? details.exit_code ?? (result && (result.exitCode ?? result.exit_code));
  if (typeof exit === "number" && exit !== 0) return true;
  if (typeof exit === "string" && /^[1-9][0-9]*$/.test(exit.trim())) return true;
  if (/(?:^|\n)\s*(?:exit code|exit status)\s*[:=]?\s*[1-9]\d*/i.test(text)) return true;
  const status = String(details.status ?? "").trim().toLowerCase();
  if (["bash", "shell", "exec", "terminal", "subagent", "task", "agent"].includes(toolName) &&
      ["failed", "error", "unavailable", "no-result", "no_result"].includes(status)) return true;
  return false;
}

// maskCode blanks fenced and inline code so a quoted command is not read as a claim.
export function maskCode(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, (match) => " ".repeat(match.length))
    .replace(/`[^`\n]*`/g, (match) => " ".repeat(match.length));
}

function sentences(text) {
  return String(text || "")
    .split(SENTENCE)
    .map((line) => line.trim())
    .filter(Boolean);
}

// A reply that only asks the user a question passes nothing on.
export function questionOnly(reply) {
  const said = sentences(maskCode(reply));
  return said.length > 0 && said.every((line) => line.endsWith("?"));
}

// A reply that only says what it is waiting on, or asks, makes no claim to pass on.
export function holdOnly(reply) {
  const said = sentences(maskCode(reply));
  return said.length > 0 && said.every((line) => WAITING.test(line) || line.endsWith("?"));
}

function wordRuns(text) {
  const words = String(text || "").toLowerCase().match(WORD) || [];
  const runs = new Set();
  for (let index = 0; index + RELAY_RUN <= words.length; index += 1) {
    runs.add(words.slice(index, index + RELAY_RUN).join(" "));
  }
  return runs;
}

function cardinals(text) {
  CARDINAL.lastIndex = 0;
  const out = new Set();
  let match = CARDINAL.exec(String(text || ""));
  while (match) {
    out.add(match[0].toLowerCase());
    match = CARDINAL.exec(String(text || ""));
  }
  return out;
}

// relayedClaims: a reply sentence that restates a counted or quantified claim from the
// testimony it was handed, and carries a count or quantifier THE TESTIMONY ALSO CARRIES.
// The count must come from the hand-back, not from the user's own ask.
export function relayedClaims(reply, testimony) {
  if (!reply || !testimony) return [];
  const said = String(testimony).slice(0, TESTIMONY_MAX);
  const runs = wordRuns(said);
  const counts = cardinals(said);
  const quantified = QUANTIFIED.test(said);
  const out = [];
  for (const line of sentences(maskCode(reply))) {
    const shared = wordRuns(line);
    let common = false;
    for (const run of runs) {
      if (shared.has(run)) {
        common = true;
        break;
      }
    }
    if (!common) continue;
    let carries = false;
    for (const count of cardinals(line)) {
      if (counts.has(count)) {
        carries = true;
        break;
      }
    }
    if (carries || (quantified && QUANTIFIED.test(line))) out.push(line);
  }
  return out;
}

function newText(name, input) {
  if (name === "write") return [input.content, input.text];
  if (name === "edit") return [input.new_string, input.newString, input.text];
  if (name === "patch") return [input.patch, input.text, input.content];
  return [];
}

function targetOf(input) {
  return input.path || input.file_path || input.filePath || null;
}

function pushUnique(list, value, limit) {
  if (typeof value !== "string" || !value) return;
  if (list.indexOf(value) !== -1) return;
  if (list.length >= limit) return;
  list.push(value);
}

// imageWork reads the turn's tool calls, never its prose (senses.md § An image is judged
// where it is shown). `rows` is collectTurn's evidence array.
export function imageWork(rows, testimony, reply) {
  const files = [];
  const placedIn = [];
  const read = [];

  for (const row of rows || []) {
    const name = String((row && row.name) || "").toLowerCase();
    const input = row && row.input && typeof row.input === "object" ? row.input : {};
    if (name === "read") {
      const target = targetOf(input);
      if (typeof target === "string" && IMAGE_FILE.test(target)) pushUnique(read, target, IMAGES_MAX);
      continue;
    }
    if (name === "grep" || name === "glob" || name === "list" ||
        name === "webfetch" || name === "websearch" ||
        name === "task" || name === "subagent" || name === "agent" ||
        CAPTURE.test(name)) {
      continue;
    }
    if (name === "write" || name === "edit" || name === "patch") {
      const target = targetOf(input);
      if (typeof target === "string" && IMAGE_FILE.test(target)) {
        pushUnique(files, target, IMAGES_MAX);
        continue;
      }
      for (const text of newText(name, input)) {
        if (typeof text !== "string") continue;
        EMBED.lastIndex = 0;
        let match = EMBED.exec(text);
        while (match) {
          const found = match.slice(1).find(Boolean);
          if (found) pushUnique(files, found, IMAGES_MAX);
          pushUnique(placedIn, target, PLACED_MAX);
          match = EMBED.exec(text);
        }
      }
      continue;
    }
    if (name === "shell" || name === "bash") {
      const command = typeof input.command === "string" ? input.command : "";
      for (const segment of command.split(SEGMENT)) {
        if (LISTING_SEGMENT.test(segment) || CAPTURE.test(segment)) continue;
        IMAGE_PATH.lastIndex = 0;
        let match = IMAGE_PATH.exec(segment);
        while (match) {
          pushUnique(files, match[1], IMAGES_MAX);
          match = IMAGE_PATH.exec(segment);
        }
      }
      continue;
    }
    let body = "";
    try {
      body = JSON.stringify(input);
    } catch (error) {
      body = "";
    }
    IMAGE_PATH.lastIndex = 0;
    let match = IMAGE_PATH.exec(body);
    while (match) {
      pushUnique(files, match[1], IMAGES_MAX);
      match = IMAGE_PATH.exec(body);
    }
  }

  const said = String(reply || "").toLowerCase();
  for (const path of read) {
    const base = path.split("/").pop().toLowerCase();
    if (base && said.indexOf(base) !== -1) pushUnique(files, path, IMAGES_MAX);
  }
  if (testimony) {
    const text = String(testimony).slice(0, TESTIMONY_MAX);
    IMAGE_PATH.lastIndex = 0;
    let match = IMAGE_PATH.exec(text);
    while (match) {
      pushUnique(files, match[1], IMAGES_MAX);
      match = IMAGE_PATH.exec(text);
    }
  }
  return { files: files, placedIn: placedIn };
}

// claimTrips: every claim the reply trips, in the upstream order. `injected` is the ask's
// own marker (the prompt hook classified the opening message as injected testimony).
export function claimTrips(input) {
  const source = input || {};
  const reply = source.reply || "";
  const testimony = source.testimony || "";
  const masked = maskCode(reply);
  const unquoted = masked.replace(QUOTED, (match) => " ".repeat(match.length));
  const trips = [];

  if (ABSENCE.test(masked)) trips.push("absence");
  if (UNIVERSAL.test(unquoted)) trips.push("universal");
  if (QUANTIFIED.test(unquoted)) trips.push("quantified");
  const stuck = stuckBlocker({
    reply,
    evidence: source.evidence || [],
    scopeEvidence: source.scopeEvidence,
    blockerScope: source.blockerScope,
    hearing: source.hearing,
    incoming: source.incoming ?? testimony,
    running: source.running,
  });
  if (stuck) trips.push("stuck");
  if (source.injected && testimony && relayedClaims(reply, testimony).length) {
    trips.push("relayed");
  }
  if (!trips.length && source.injected && testimony &&
      !questionOnly(reply) && !holdOnly(reply)) {
    trips.push("handback");
  }
  const images = imageWork(source.evidence, source.injected ? testimony : "", reply);
  if (images.files.length) trips.push("image");
  return { trips: trips, images: images, stuck: stuck || null };
}

// blindRate: the sample is 1 in `blind`, four times as often on a turn that changed the
// tree, because a wrong reading that was acted on is the risky case.
export function blindRate(blind, changedTree) {
  const rate = Number(blind) > 0 ? Math.floor(Number(blind)) : 0;
  if (rate <= 0) return 0;
  return changedTree ? Math.max(1, Math.floor(rate / 4)) : rate;
}

// The audit sample is 1 in `audit` for a turn whose only docket is a claim the reply
// tripped and that did not shut a channel (when one is shut the gate blocks instead). A
// docket from the user's words and a seat-only trip are always tried, so a sampled pass
// never lets a user-worded ask or a relayed claim go unread (wf-widen:3031-3042).
export function auditRate(audit) {
  const rate = audit === undefined ? 5 : Number(audit);
  return rate > 0 ? Math.floor(rate) : 0;
}

// The source's cost dials are environment variables (`WF_AUDIT_SAMPLE`, `WF_BLIND_SAMPLE`),
// with the recorded value as the default. 0 turns a sample off; an unreadable value keeps
// the default rather than inventing a spend.
export function sampleRate(name, fallback) {
  const envName = name.indexOf("OWF_") === 0 ? "PI_WORKFORCE_" + name.slice(4) : name;
  const raw = process.env[envName] !== undefined ? process.env[envName] : process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

// seat answers which jurors to convene. It is pure except for the two sample hashes,
// which are deterministic in the reply, so a replay seats the same turn the same way.
// W8: carried work is a seat-only docket inherited from earlier open issue rows. It never
// gates, never counts as a reply trip, and is always tried when it seats.
function carriedEntriesOf(carried: any): Array<{
  kind: string; sense: string; issue?: string; peer?: string; row?: string; why?: string; juryOnly?: boolean;
}> {
  if (Array.isArray(carried)) carried = { senses: carried };
  if (!carried || typeof carried !== "object") return [];
  const out: Array<{
    kind: string; sense: string; issue?: string; peer?: string; row?: string; why?: string; juryOnly?: boolean;
  }> = [];
  const seen = new Set<string>();
  const push = (raw: any) => {
    if (!raw || typeof raw !== "object") return;
    const sense = typeof raw.sense === "string" ? raw.sense.trim() : "";
    if (!sense || seen.has(sense)) return;
    seen.add(sense);
    const kind = String(raw.kind || raw.name || "work").trim() || "work";
    out.push({
      kind,
      sense,
      ...(raw.issue || raw.carried ? { issue: String(raw.issue || raw.carried) } : {}),
      ...(raw.peer ? { peer: String(raw.peer) } : {}),
      ...(raw.row ? { row: String(raw.row) } : {}),
      ...(raw.why ? { why: String(raw.why) } : {}),
      ...(raw.juryOnly ? { juryOnly: true } : {}),
    });
  };
  if (Array.isArray(carried.hits) && carried.hits.length) {
    for (const hit of carried.hits) push(hit);
    return out;
  }
  const senses = Array.isArray(carried.senses)
    ? carried.senses.filter((sense: any) => typeof sense === "string" && sense.trim()) : [];
  const kinds = Array.isArray(carried.kinds)
    ? carried.kinds.filter((kind: any) => typeof kind === "string" && kind.trim()) : [];
  const issues = Array.isArray(carried.issues) ? carried.issues : [];
  for (let index = 0; index < senses.length; index += 1) {
    const sense = String(senses[index]).trim();
    const issue = issues.find((entry: any) => entry && Array.isArray(entry.senses) && entry.senses.includes(sense))
      ?? issues[index] ?? issues[0];
    const row = issue && Array.isArray(issue.rows) && issue.rows[0]
      ? (issue.rows[0].ask || issue.rows[0].row) : undefined;
    push({
      kind: kinds[index] || kinds[0] || "work",
      sense,
      issue: issue?.issue || issue?.id,
      peer: issue?.peer,
      row,
    });
  }
  return out;
}

function normalizeCarriedMeta(carried: any, entries: Array<{ sense: string }>): any {
  if (Array.isArray(carried)) carried = { senses: carried };
  if (!carried || typeof carried !== "object" || !entries.length) return null;
  const senses: string[] = [];
  for (const entry of entries) {
    if (entry.sense && !senses.includes(entry.sense)) senses.push(entry.sense);
  }
  if (!senses.length) return null;
  const issues = Array.isArray(carried.issues) ? carried.issues : [];
  const kinds = Array.isArray(carried.kinds) ? carried.kinds : [];
  return {
    ...carried,
    senses,
    ...(kinds.length ? { kinds } : {}),
    issues,
  };
}

export function seat(input) {
  const source = input || {};
  const ask = source.ask || {};
  const reply = source.reply || "";
  const injected = Boolean(ask.injected);
  const docket = Array.isArray(ask.senses) ? ask.senses.slice() : [];
  const carriedInput = ask.carried ?? source.carried ?? null;
  const carriedEntries = carriedEntriesOf(carriedInput);
  const carriedMeta = normalizeCarriedMeta(carriedInput, carriedEntries);
  const claim = claimTrips({
    reply: reply,
    testimony: source.testimony || "",
    injected: injected,
    evidence: source.evidence || [],
    scopeEvidence: source.scopeEvidence,
    blockerScope: source.blockerScope,
    hearing: source.hearing,
    incoming: source.incoming,
    running: source.running,
  });

  const seats = [];
  const sources = [];
  const add = (sense, entry) => {
    if (!sense || seats.indexOf(sense) !== -1) return;
    seats.push(sense);
    sources.push(entry);
  };

  for (const trip of claim.trips) {
    if (trip === "handback") continue;
    const sense = TRIP_SENSE[trip];
    add(sense, { kind: "trip", name: trip, sense: sense });
  }
  for (const sense of docket) {
    add(sense, { kind: "docket", name: "ask", sense: sense });
  }
  // A hand-back seats only when nothing but image work did, and image work is not a claim
  // the hand-back made (wf-widen:2643-2648).
  const others = claim.trips.filter((trip) => trip !== "handback");
  const onlyImage = docket.length === 0 && others.every((trip) => trip === "image");
  if (claim.trips.indexOf("handback") !== -1 && onlyImage) {
    for (const sense of HANDBACK_DOCKET) {
      add(sense, { kind: "trip", name: "handback", sense: sense });
    }
  }
  for (const entry of carriedEntries) {
    add(entry.sense, {
      kind: "carried", name: entry.kind, sense: entry.sense, seatOnly: true,
      ...(entry.issue ? { issue: entry.issue } : {}),
      ...(entry.peer ? { peer: entry.peer } : {}),
      ...(entry.row ? { row: entry.row } : {}),
    });
  }

  // THE AUDIT SAMPLE. A seat that came only from a gating claim trip (`absence`,
  // `universal`) is priced at 1 in `samples.audit`, because auditing only the turns that
  // fail their own dispatch is the self-scoring bias: a turn that looks fine is then
  // judged by nothing but the session that produced it. A docket from the user's words, or
  // any seat-only trip, is tried every time (wf-widen:3004-3042).
  let sampled = false;
  const gating = claim.trips.some((trip) => JURY_ONLY_TRIPS.indexOf(trip) === -1);
  const always = docket.length > 0 || Boolean(carriedMeta) ||
    claim.trips.some((trip) => JURY_ONLY_TRIPS.indexOf(trip) !== -1);
  if (seats.length && gating && !always) {
    const rate = auditRate(source.audit);
    const hit = rate > 0 &&
      crypto.createHash("sha256").update(String(reply)).digest()[0] % rate === 0;
    if (hit) sampled = true;
    else {
      seats.length = 0;
      sources.length = 0;
    }
  }

  const rate = blindRate(source.blind, Boolean(source.changedTree));
  if (!seats.length && reply && rate > 0) {
    const digest = crypto.createHash("sha256").update(String(reply)).digest();
    if (digest[1] % rate === 0) {
      sampled = true;
      for (const sense of BLIND_DOCKET) {
        add(sense, { kind: "blind", name: "no docket", sense: sense });
      }
    }
  }

  return {
    seats: seats,
    sources: sources,
    trips: claim.trips,
    docket: docket,
    carried: carriedMeta,
    seatOnly: Boolean(carriedMeta),
    sampled: sampled,
    images: claim.images.files.length ? claim.images : null,
    stuck: claim.stuck || null,
  };
}
