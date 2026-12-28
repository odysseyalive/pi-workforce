/** Shared short text helpers for work-list rows and agent descriptions. */

export const SHORT_ROW_MAX = 60;
export const AGENT_DESCRIPTION_MAX = 50;
export const DEFAULT_TERMINAL_WIDTH = 120;

interface WidthHelpers {
  visibleWidth(text: string): number;
  truncateToWidth(text: string, maxWidth: number, ellipsis?: string): string;
}

const ANSI_SEQUENCE_SOURCE = String.raw`\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-_]`;

function stripTerminalSequences(text: string): string {
  return text.replace(new RegExp(ANSI_SEQUENCE_SOURCE, "g"), "");
}

let graphemeSegmenter: any;
try {
  if (typeof Intl !== "undefined" && typeof (Intl as any).Segmenter === "function") {
    graphemeSegmenter = new (Intl as any).Segmenter(undefined, { granularity: "grapheme" });
  }
} catch {
  graphemeSegmenter = undefined;
}

function graphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (part: any) => String(part.segment));
  }
  return Array.from(text);
}

function codePointWidth(codePoint: number): number {
  if (!Number.isFinite(codePoint) || codePoint === 0) return 0;
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (codePoint >= 0x300 && codePoint <= 0x36f) return 0;
  if ((codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x206f) ||
    codePoint === 0xfeff) return 0;
  if (codePoint >= 0xfe00 && codePoint <= 0xfe0f) return 0;
  if (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) return 0;
  if (codePoint >= 0x1100 && (
    codePoint <= 0x115f ||
    codePoint === 0x2329 || codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  )) return 2;
  return 1;
}

function graphemeWidth(segment: string): number {
  if (!segment) return 0;
  const points = Array.from(segment, (char) => char.codePointAt(0) ?? 0);
  if (points.some((point) => point === 0x200d || point === 0xfe0f || point === 0x20e3)) return 2;
  let width = 0;
  for (const point of points) {
    const cell = codePointWidth(point);
    if (cell === 2) return 2;
    width += cell;
  }
  return width;
}

function fallbackVisibleWidth(text: string): number {
  const plain = stripTerminalSequences(String(text ?? ""));
  let width = 0;
  for (const segment of graphemes(plain)) width += graphemeWidth(segment);
  return width;
}

function fallbackTruncateToWidth(text: string, maxWidth: number, ellipsis = "..."): string {
  const max = Math.max(0, Math.floor(maxWidth));
  if (max === 0) return "";
  if (fallbackVisibleWidth(text) <= max) return text;
  let tail = String(ellipsis ?? "");
  let tailWidth = fallbackVisibleWidth(tail);
  if (tailWidth > max) {
    let clipped = "";
    let used = 0;
    for (const segment of graphemes(stripTerminalSequences(tail))) {
      const width = graphemeWidth(segment);
      if (used + width > max) break;
      clipped += segment;
      used += width;
    }
    tail = clipped;
    tailWidth = used;
  }
  const budget = max - tailWidth;
  let output = "";
  let used = 0;
  let stopped = false;
  let sawAnsi = false;
  const escapePattern = new RegExp(ANSI_SEQUENCE_SOURCE, "g");
  let cursor = 0;
  let match: RegExpExecArray | null;
  const consumePlain = (plain: string): void => {
    for (const segment of graphemes(plain)) {
      const width = graphemeWidth(segment);
      if (used + width > budget) {
        stopped = true;
        return;
      }
      output += segment;
      used += width;
    }
  };
  while (!stopped && (match = escapePattern.exec(text)) !== null) {
    if (match.index > cursor) {
      consumePlain(text.slice(cursor, match.index));
      if (stopped) break;
    }
    sawAnsi = true;
    output += match[0];
    cursor = match.index + match[0].length;
  }
  if (!stopped && cursor < text.length) consumePlain(text.slice(cursor));
  if (sawAnsi) {
    if (!output.endsWith("\x1b[0m")) output += "\x1b[0m";
  }
  output += tail;
  return output;
}

let widthHelpers: WidthHelpers | undefined;
try {
  const tui: any = await import("@earendil-works/pi-tui");
  if (typeof tui?.visibleWidth === "function" && typeof tui?.truncateToWidth === "function") {
    widthHelpers = { visibleWidth: tui.visibleWidth, truncateToWidth: tui.truncateToWidth };
  }
} catch {
  // Standalone host tests do not map Pi's package table; the ANSI/wide-aware fallback bounds rows.
}

export function visibleWidth(text: string): number {
  return widthHelpers ? widthHelpers.visibleWidth(text) : fallbackVisibleWidth(text);
}

export function cutToWidth(text: string, maxWidth: number, ellipsis = "..."): string {
  const max = Math.max(0, Math.floor(maxWidth));
  if (max === 0) return "";
  if (visibleWidth(text) <= max) return text;
  if (widthHelpers) {
    try {
      const cut = widthHelpers.truncateToWidth(text, max, ellipsis);
      if (visibleWidth(cut) <= max) return cut;
      return widthHelpers.truncateToWidth(cut, max, "");
    } catch {
      // Fall through to the bounded local implementation.
    }
  }
  return fallbackTruncateToWidth(text, max, ellipsis);
}

export function resolveTerminalWidth(width?: number): number {
  if (typeof width === "number" && Number.isFinite(width) && width > 0) return Math.floor(width);
  const columns = (process.stdout as any)?.columns;
  if (typeof columns === "number" && Number.isFinite(columns) && columns > 0) return Math.floor(columns);
  return DEFAULT_TERMINAL_WIDTH;
}

const ITEM_CODE_PREFIX = /^(?:\[[A-Za-z]{1,3}\d+[a-z]?\]\s*|(?:[A-Za-z]{1,3}\d+[a-z]?|\d+[a-z]?)(?=$|[\s:.)\-\u2013\u2014]))[\s:.)\-\u2013\u2014]*/;

function stripLeadingItemCode(text: string): string {
  return text.replace(ITEM_CODE_PREFIX, "").replace(/\s+/g, " ").trim();
}

function cutDescriptionAtWord(text: string, max: number): string {
  if (visibleWidth(text) <= max) return text;
  const ellipsis = "...";
  const budget = Math.max(1, max - visibleWidth(ellipsis));
  const words = text.split(" ").filter(Boolean);
  const kept: string[] = [];
  let used = 0;
  for (const word of words) {
    const width = visibleWidth(word);
    const next = used + (kept.length ? 1 : 0) + width;
    if (next > budget) break;
    kept.push(word);
    used = next;
  }
  if (!kept.length) return cutToWidth(text, max, ellipsis);
  return kept.join(" ") + ellipsis;
}

/** Guard one short plain agent description: first line, no leading item code, word cut. */
export function normalizeAgentDescription(value: unknown, max = AGENT_DESCRIPTION_MAX): string {
  const raw = String(value ?? "").replace(/\r\n?/g, "\n").split("\n")[0] ?? "";
  const cleaned = stripLeadingItemCode(raw.replace(/\s+/g, " ").trim());
  if (!cleaned) return "";
  return cutDescriptionAtWord(cleaned, Math.max(4, Math.floor(Number(max) || AGENT_DESCRIPTION_MAX)));
}

/** First sentence of a prompt, without a leading item code. */
export function firstPromptSentence(value: unknown): string {
  const text = String(value ?? "").replace(/\r\n?/g, "\n");
  const line = text.split("\n").map((part) => part.trim()).find(Boolean) ?? "";
  if (!line) return "";
  const cleaned = stripLeadingItemCode(line);
  const match = cleaned.match(/^(.+?[.!?])(?=\s|$)/);
  return match ? match[1] : cleaned;
}

/** Stored short agent description with held work-list row and first prompt sentence fallbacks. */
export function shortAgentDescription(description: unknown, heldRow?: unknown, prompt?: unknown,
  max = AGENT_DESCRIPTION_MAX): string {
  const given = normalizeAgentDescription(description, max);
  if (given) return given;
  const held = normalizeAgentDescription(heldRow, max);
  if (held) return held;
  const sentence = firstPromptSentence(prompt);
  return normalizeAgentDescription(sentence, max);
}

const REQUEST_VERBS = new Set([
  "add", "analyze", "analyse", "answer", "ask", "audit", "build", "check", "clean", "commit",
  "compare", "confirm", "consider", "create", "debug", "delete", "describe", "determine", "diagnose",
  "edit", "ensure", "examine", "explain", "fetch", "find", "fix", "give", "handle", "identify",
  "implement", "inspect", "install", "investigate", "keep", "list", "look", "make", "measure",
  "open", "probe", "propose", "prove", "read", "refactor", "remove", "rename", "repair", "report",
  "research", "resolve", "respond", "return", "review", "run", "search", "send", "set", "show",
  "start", "stop", "summarize", "summarise", "tell", "test", "trace", "update", "use", "verify",
  "view", "wire", "write",
]);
const QUESTION_START = /^(?:why|how|what|where|when|who|which|is|are|was|were|do|does|did|can|could|would|should|will|has|have)\b/i;
const LIMIT_OR_NOTE = /^(?:limits?|constraints?|budget|note|notes|fyi|context|background)\s*:/i;
const NEGATIVE_ORDER = /^(?:do not|don't|never|avoid|no)\b.*\b(?:web|search|research|browse|fetch|online|internet|limit|stop)\b/i;
const TRANSPORT_PLACEHOLDER = /\bnot read yet\b|\bagent-say show\s+[0-9]+-[0-9]+\b/i;
const READ_MESSAGE_PLACEHOLDER = /^(?:please\s+)?(?:read|open|view|check|handle|process|review)\b(?:\s+and\s+[a-z]+)?\s+(?:(?:the|a|an|new|this|unread|pending)\s+)*(?:[a-z0-9_.-]+\s+){0,2}(?:message|msg|mail|mailbox)\b/i;

function requestSentences(raw: string): string[] {
  const out: string[] = [];
  const lines = String(raw ?? "").replace(/\r\n?/g, "\n").split(/\n+/);
  for (const line of lines) {
    const cleaned = line.replace(/^\s*(?:[-*\u2022]|\d+[.)])\s+/, "").trim();
    if (!cleaned) continue;
    for (const part of cleaned.split(/(?<=[.!?])\s+|(?<=;)\s+/)) {
      const text = part.trim();
      if (text) out.push(text);
    }
  }
  return out;
}

function stripRequestLead(sentence: string): { text: string; explicit: boolean } {
  let text = sentence.trim().replace(/^["'([\]]+/, "").trim();
  let explicit = false;
  const leads = [
    /^(?:hi|hello|hey)\b[^,!.?]*[,.!?]\s*/i,
    /^(?:please|kindly)\b[,\s]+/i,
    /^(?:(?:can|could|would|will)\s+you(?:\s+please)?)\b[,\s]+/i,
    /^(?:(?:i|we)\s+(?:need|want|would\s+like)\s+you\s+to)\b[,\s]+/i,
    /^(?:you\s+(?:should|need\s+to|must))\b[,\s]+/i,
    /^(?:i(?:'d| would)\s+like\s+you\s+to)\b[,\s]+/i,
  ];
  let repeat = true;
  while (repeat) {
    repeat = false;
    for (const lead of leads) {
      const match = lead.exec(text);
      if (!match) continue;
      text = text.slice(match[0].length).trim();
      explicit = true;
      repeat = true;
      break;
    }
  }
  if (explicit) text = text.replace(/^help\s+(?=(?:to\s+)?[a-z])/i, "");
  if (!explicit) {
    const mid = /\bplease[,\s]+(.+)$/i.exec(text);
    if (mid) {
      const after = mid[1].trim();
      const first = (/^[A-Za-z][A-Za-z'-]*/.exec(after)?.[0] ?? "").toLowerCase();
      if (REQUEST_VERBS.has(first)) { text = after; explicit = true; }
    }
  }
  return { text, explicit };
}

function requestCandidate(sentence: string): { text: string; score: number } | undefined {
  const raw = sentence.trim();
  if (!raw || LIMIT_OR_NOTE.test(raw) || NEGATIVE_ORDER.test(raw) || TRANSPORT_PLACEHOLDER.test(raw) ||
      READ_MESSAGE_PLACEHOLDER.test(raw)) {
    return undefined;
  }
  const { text, explicit } = stripRequestLead(raw);
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean || LIMIT_OR_NOTE.test(clean) || NEGATIVE_ORDER.test(clean)) return undefined;
  if (/^(?:limit|limits|constraint|constraints)\b/i.test(clean)) return undefined;
  const first = (/^[A-Za-z][A-Za-z'-]*/.exec(clean)?.[0] ?? "").toLowerCase();
  if (explicit && REQUEST_VERBS.has(first)) return { text: clean, score: 3 };
  if (REQUEST_VERBS.has(first)) return { text: clean, score: 2 };
  if (QUESTION_START.test(clean)) return { text: clean, score: 1 };
  return undefined;
}

function shapeRequestShort(value: string, max: number): string {
  let text = stripLeadingItemCode(value).replace(/\s+/g, " ").trim();
  text = text.replace(/^please[,\s]+/i, "").trim();
  if (!text) return "";
  const boundaries = [
    /\s+(?:and(?:\s+then)?|then|but|so(?:\s+that)?)\s+/gi,
    /[,;]\s+/g,
    /\s+(?:\u2014|\u2013|--)\s+/g,
    /:\s+/g,
  ];
  let cut = text.length;
  for (const pattern of boundaries) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const left = text.slice(0, match.index).trim();
      const words = left.split(/\s+/).filter(Boolean);
      if (words.length >= 3 && visibleWidth(left) >= 10) {
        cut = Math.min(cut, match.index);
        break;
      }
    }
  }
  text = text.slice(0, cut).trim().replace(/[.!?,;:]+$/g, "").trim();
  text = text.replace(/\s+(?:and|then|but|so)$/i, "").trim();
  if (!text || READ_MESSAGE_PLACEHOLDER.test(text)) return "";
  text = text.charAt(0).toUpperCase() + text.slice(1);
  return normalizeAgentDescription(text, Math.max(4, Math.floor(Number(max) || SHORT_ROW_MAX)));
}

/** A short row phrase drawn from a request body itself: its request sentence, never transport text. */
export function requestShortText(value: unknown, max = SHORT_ROW_MAX): string {
  const sentences = requestSentences(String(value ?? ""));
  let best: { text: string; score: number } | undefined;
  let fallback = "";
  for (const sentence of sentences) {
    const usable = !LIMIT_OR_NOTE.test(sentence) && !NEGATIVE_ORDER.test(sentence) &&
      !TRANSPORT_PLACEHOLDER.test(sentence) && !READ_MESSAGE_PLACEHOLDER.test(sentence);
    if (!fallback && usable) fallback = sentence;
    const candidate = requestCandidate(sentence);
    if (candidate && (!best || candidate.score > best.score)) best = candidate;
  }
  const chosen = best?.text ?? fallback;
  return chosen ? shapeRequestShort(chosen, max) : "";
}

/** Resolve one row's short text: explicit short when present, else the ask's first sentence. */
export function shortRowText(short: unknown, ask: unknown, max = SHORT_ROW_MAX): string {
  const limit = Math.max(4, Math.floor(Number(max) || SHORT_ROW_MAX));
  const given = normalizeAgentDescription(firstPromptSentence(short), limit);
  if (given) return given;
  return normalizeAgentDescription(firstPromptSentence(ask), limit);
}

/** Model-facing row name: full ask, with the resolved short beside it when it differs. */
export function modelRowName(row: unknown): string {
  const record = (row && typeof row === "object" ? row : {}) as any;
  const ask = String(record.ask ?? "").replace(/\s+/g, " ").trim();
  const short = shortRowText(record.short, ask);
  if (!ask) return short;
  return short && short !== ask ? `${ask} (short: ${short})` : ask;
}
