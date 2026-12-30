/** Shared short text helpers for work-list rows and agent descriptions. */

export const SHORT_ROW_MAX = 60;
export const AGENT_DESCRIPTION_MAX = 50;
export const DEFAULT_TERMINAL_WIDTH = 120;

interface WidthHelpers {
  visibleWidth(text: string): number;
  truncateToWidth(text: string, maxWidth: number, ellipsis?: string): string;
}

const ANSI_SEQUENCE_SOURCE = String.raw`\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]`;

function stripTerminalSequences(text: string): string {
  return text.replace(new RegExp(ANSI_SEQUENCE_SOURCE, "g"), "");
}

/** One line of text from a file, a message or a model as the terminal may get it: without escape
 * sequences, control characters and marks that turn the direction of the text. A line break or tab
 * becomes a space, other text stays. */
export function screenText(value: unknown): string {
  return stripTerminalSequences(String(value ?? "")).replace(/\r\n|[\t\n\v\f\r\u2028\u2029]/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

/** The same for text of several lines, which stay lines. */
export function screenLines(value: unknown): string {
  return String(value ?? "").split(/\r?\n/).map(screenText).join("\n");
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
  const cleaned = stripLeadingItemCode(screenText(raw).replace(/\s+/g, " ").trim());
  if (!cleaned) return "";
  return cutDescriptionAtWord(cleaned, Math.max(4, Math.floor(Number(max) || AGENT_DESCRIPTION_MAX)));
}

/** First sentence of a prompt, without a leading item code. */
export function firstPromptSentence(value: unknown): string {
  const text = String(value ?? "").replace(/\r\n?/g, "\n");
  const line = text.split("\n").map((part) => screenText(part).trim()).find(Boolean) ?? "";
  if (!line) return "";
  const cleaned = stripLeadingItemCode(line);
  // A list stands in one line here. The dot of "1." ends no sentence when a "2." follows, nor does that of
  // each next number; a sentence that ends in a number ends there. No item ends in "to version", so a number
  // after such words belongs to them.
  let next = /^1[.)]\s/.test(line) ? 2 : 1;
  for (const { index } of cleaned.matchAll(/[.!?](?=\s|$)/g)) {
    if (!index) continue;
    const number = /(?:^|\s)(\d{1,3})\.$/.exec(cleaned.slice(Math.max(0, index - 4), index + 1))?.[1];
    const named = /\b(?:to|from|of|in|at|by|for|on|with|than|until) (?:version|step|phase|stage|section|chapter|milestone) \d+$/i.test(cleaned.slice(0, index));
    if (Number(number) !== next || named || (next === 1 && !/\s2\.\s/.test(cleaned.slice(index)))) return cleaned.slice(0, index + 1);
    next += 1;
  }
  return cleaned;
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
/** Whole sentences that only bound the work. Narrow on purpose: an unsure sentence counts as a request. */
const LIMIT_SENTENCES = [
  // "Do not touch main", but not when the sentence may also carry a job ("..., fix the tests instead").
  /^(?:do not|don['\u2019]t|never)\s+(?:touch|refactor|redesign)\b(?!.*(?:[,:;?(\u2013\u2014]|\s-|\b(?:and|but|then|so|instead|just|only|until|unless|before|after|once|while|without|when|if|on)\b))/i,
  // "Never push", "Do not commit or push to main": only these words, so "do not push alerts twice" is a job.
  /^(?:do not|don['\u2019]t|never)\s+(?:push|commit|merge|deploy|publish|install|edit|change|modify)(?:\s+(?:or|push|commit|merge|deploy|publish|install|edit|change|modify|to|into|the|any|anything|other|else|yet|it|files?|code|main|master|release|production|branch|branches|[\w./-]+\.[a-z]{1,4}))*$/i,
  /^(?:(?:make|add)\s+)?no\s+(?:(?:new|other|extra|additional|further|unrelated)\s+)?(?:changes|edits|commits|dependencies|packages|libraries)$/i,
  /^(?:use only|only use)\s+(?:the\s+)?(?:(?:python|node)\s+)?(?:standard library|stdlib)$/i,
  /^(?:keep\s+(?:it|(?:the|your)\s+(?:answer|reply|report|summary))|(?:answer|reply|respond)\s+in)\s+(?:(?:under|below|within|at most|up to|no more than|less than|fewer than)\s+)?\d+\s+(?:words|lines|sentences|paragraphs|pages|characters)$/i,
  /^stop after\s+\d+\s+(?:minutes?|hours?)$/i,
];
const TRANSPORT_PLACEHOLDER = /\bnot read yet\b|\bagent-say show\s+[0-9]+-[0-9]+\b/i;
const READ_MESSAGE_PLACEHOLDER = /^(?:please\s+)?(?:read|open|view|check|handle|process|review)\b(?:\s+and\s+[a-z]+)?\s+(?:(?:the|a|an|new|this|unread|pending)\s+)*(?:[a-z0-9_.-]+\s+){0,2}(?:message|msg|mail|mailbox)\b/i;

/** Blank brackets, quotes and backticks/fences while keeping every index in place. */
function maskProtectedText(raw: string): string {
  const text = String(raw ?? "").replace(/\r\n?/g, "\n");
  const chars = text.split("");
  const mask = text.split("");
  const hide = (start: number, end: number): void => {
    for (let index = start; index < end && index < mask.length; index += 1) {
      if (mask[index] !== "\n") mask[index] = " ";
    }
  };
  let index = 0;
  while (index < chars.length) {
    const char = chars[index];
    if (char === "`" || char === "~") {
      let run = 1;
      while (index + run < chars.length && chars[index + run] === char) run += 1;
      if (run >= 3) {
        const marker = char.repeat(run);
        const close = text.indexOf(marker, index + run);
        const end = close === -1 ? text.length : close + run;
        hide(index, end);
        index = end;
        continue;
      }
      if (char === "`") {
        const marker = "`".repeat(run);
        const close = text.indexOf(marker, index + run);
        if (close !== -1) {
          hide(index, close + run);
          index = close + run;
          continue;
        }
        hide(index, Math.min(text.length, index + run));
        index += run;
        continue;
      }
    }
    if (char === '"' || char === "'" || char === "\u201c" || char === "\u201d" ||
        char === "\u2018" || char === "\u2019") {
      const closing = char === "\u201c" ? "\u201d" : char === "\u2018" ? "\u2019"
        : char === "\u201d" ? "\u201c" : char === "\u2019" ? "\u2018" : char;
      const prev = index > 0 ? chars[index - 1] : "";
      const next = index + 1 < chars.length ? chars[index + 1] : "";
      const apostrophe = (char === "'" || char === "\u2019") &&
        /[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next || "");
      const closesCurly = (char === "\u201d" || char === "\u2019") && Boolean(prev);
      if (!apostrophe && !closesCurly) {
        let cursor = index + 1;
        let found = -1;
        while (cursor < chars.length && chars[cursor] !== "\n") {
          if (chars[cursor] === "\\" && (char === '"' || char === "'")) { cursor += 2; continue; }
          if (chars[cursor] === closing) { found = cursor; break; }
          cursor += 1;
        }
        if (found !== -1) {
          hide(index, found + 1);
          index = found + 1;
          continue;
        }
      }
    }
    if (char === "(" || char === "[" || char === "{") {
      let depth = 0;
      let cursor = index;
      for (; cursor < chars.length; cursor += 1) {
        const part = chars[cursor];
        if (part === "(" || part === "[" || part === "{") depth += 1;
        else if (part === ")" || part === "]" || part === "}") {
          depth -= 1;
          if (depth <= 0) { cursor += 1; break; }
        }
      }
      hide(index, cursor);
      index = cursor;
      continue;
    }
    index += 1;
  }
  return mask.join("");
}

interface RequestSegment { text: string; listed: boolean; group: number; }

function requestSegments(raw: string): RequestSegment[] {
  const text = String(raw ?? "").replace(/\r\n?/g, "\n");
  const masked = maskProtectedText(text);
  const out: RequestSegment[] = [];
  let offset = 0;
  let group = 0;
  for (const line of text.split("\n")) {
    const lineMask = masked.slice(offset, offset + line.length);
    offset += line.length + 1;
    if (!line.trim()) continue;
    if (!lineMask.trim()) continue;
    const marker = /^\s*(?:[-*\u2022]|\d+[.)])\s+/.exec(line);
    const content = marker ? line.slice(marker[0].length) : line;
    const contentMask = marker ? lineMask.slice(marker[0].length) : lineMask;
    if (!content.trim()) continue;
    const listed = Boolean(marker);
    let pendingListed = listed;
    let currentGroup = listed ? (group += 1) : -1;
    const chunks: Array<{ text: string; mask: string; listed: boolean; group: number }> = [];
    const inlineMarker = /(\s)(\d+[.)])\s+/g;
    let chunkStart = 0;
    let markerMatch: RegExpExecArray | null;
    while ((markerMatch = inlineMarker.exec(contentMask)) !== null) {
      const at = markerMatch.index + markerMatch[1].length;
      const beforeText = content.slice(chunkStart, at);
      const beforeMask = contentMask.slice(chunkStart, at);
      if (beforeText.trim()) {
        chunks.push({ text: beforeText, mask: beforeMask, listed: pendingListed, group: currentGroup });
      }
      chunkStart = markerMatch.index + markerMatch[0].length;
      pendingListed = true;
      currentGroup = (group += 1);
    }
    const tailText = content.slice(chunkStart);
    const tailMask = contentMask.slice(chunkStart);
    if (tailText.trim()) {
      chunks.push({ text: tailText, mask: tailMask, listed: pendingListed, group: currentGroup });
    }
    for (const chunk of chunks) {
      const parts: string[] = [];
      const splitPattern = /(?<=[.!?;])\s+/g;
      let start = 0;
      let match: RegExpExecArray | null;
      splitPattern.lastIndex = 0;
      while ((match = splitPattern.exec(chunk.mask)) !== null) {
        parts.push(chunk.text.slice(start, match.index));
        start = match.index + match[0].length;
      }
      parts.push(chunk.text.slice(start));
      for (const part of parts) {
        const clean = part.trim();
        if (clean) out.push({ text: clean, listed: chunk.listed, group: chunk.group });
      }
    }
  }
  return out;
}

function stripRequestLead(sentence: string): { text: string; explicit: boolean } {
  let text = sentence.trim().replace(/^["'([\]]+/, "").trim();
  let explicit = false;
  const leads = [
    /^(?:hi|hello|hey)\b[^,!.?]*[,.!?]\s*/i,
    /^(?:please|kindly)\b[,:\s]+/i,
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
    // "please:" also names a label or stands in a quote: a colon counts only after a comma or a full stop.
    const colon = /[,.]\s+please\s*:\s*(?=\S)/i.exec(maskProtectedText(text));
    const mid = colon ? undefined : /\bplease[,\s]+(.+)$/i.exec(text);
    if (colon || mid) {
      const after = (colon ? text.slice(colon.index + colon[0].length) : mid![1]).trim();
      const first = (/^[A-Za-z][A-Za-z'-]*/.exec(after)?.[0] ?? "").toLowerCase();
      if (REQUEST_VERBS.has(first)) { text = after; explicit = true; }
    }
  }
  return { text, explicit };
}

function requestCandidate(sentence: string): { text: string; score: number } | undefined {
  const raw = stripLeadingItemCode(sentence.trim());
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

function isLimitSentence(sentence: string): boolean {
  const { text } = stripRequestLead(stripLeadingItemCode(sentence.trim()));
  const clean = text.replace(/\s+/g, " ").replace(/[\s.!;]+$/, "");
  return LIMIT_SENTENCES.some((pattern) => pattern.test(clean));
}

function shapeRequestShort(value: string, max: number): string {
  let text = stripLeadingItemCode(value).replace(/\s+/g, " ").trim();
  text = text.replace(/^please[,:\s]+/i, "").trim();
  if (!text) return "";
  const masked = maskProtectedText(text);
  const boundaries = [
    /\s+(?:and(?:\s+then)?|then|but|so(?:\s+that)?)\s+/gi,
    /[,;]\s+/g,
    /\s+(?:\u2014|\u2013|--)\s+/gi,
    /:\s+/g,
  ];
  let cut = text.length;
  for (const pattern of boundaries) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(masked)) !== null) {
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

/** What agent-say puts before a message: that the user allowed it, and a line with the task it is about. */
const TRANSPORT_LEADS = /^\s*(?:\(introduction, allowed by the user on [^)\n]*\)\s*)?(?:re: [0-9a-f]{8}\/i\d{1,4}[^\S\n]*(?:\n|$))?/;

/** A short row phrase drawn from a request body itself: its request sentence, never transport text. */
export function requestShortText(value: unknown, max = SHORT_ROW_MAX, from?: string): string {
  const raw = String(value ?? "").replace(TRANSPORT_LEADS, "");
  const segments = requestSegments(raw);
  const limit = Math.max(4, Math.floor(Number(max) || SHORT_ROW_MAX));
  let best: { text: string; score: number } | undefined;
  let fallback = "";
  // A limit never counts as a request; it names the row only when the message holds no request.
  let limitBest: { text: string; score: number } | undefined;
  let requestFallback = "";
  let proseRequests = 0;
  const listedRequests = new Set<number>();
  for (const segment of segments) {
    const sentence = segment.text;
    const usable = !LIMIT_OR_NOTE.test(sentence) && !NEGATIVE_ORDER.test(sentence) &&
      !TRANSPORT_PLACEHOLDER.test(sentence) && !READ_MESSAGE_PLACEHOLDER.test(sentence);
    if (!fallback && usable) fallback = sentence;
    const candidate = requestCandidate(sentence);
    if (isLimitSentence(sentence)) {
      if (candidate && (!limitBest || candidate.score > limitBest.score)) limitBest = candidate;
      continue;
    }
    if (!requestFallback && usable) requestFallback = sentence;
    if (candidate && (!best || candidate.score > best.score)) best = candidate;
    if (segment.listed) {
      if (usable) listedRequests.add(segment.group);
    } else if (candidate) {
      proseRequests += 1;
    }
  }
  const requestCount = listedRequests.size + proseRequests;
  if (requestCount >= 2) {
    const peer = String(from ?? "").trim() ||
      /^(?:from|message from)\s+([A-Za-z0-9_.-]+)\b/i.exec(raw)?.[1] || "";
    const phrase = peer ? `Do ${requestCount} jobs from ${peer}` : `Do ${requestCount} jobs`;
    return normalizeAgentDescription(phrase, limit);
  }
  const chosen = best?.text ?? (requestCount ? requestFallback : limitBest?.text ?? fallback);
  return chosen ? shapeRequestShort(chosen, limit) : "";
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

/** Words of a typed command; text in single or double quotes stays one word. */
export function splitQuoted(text: string): string[] {
  const words: string[] = [];
  for (const match of String(text ?? "").matchAll(/(?:"([^"]*)"|'([^']*)'|([^\s"']+|["']))+/g)) {
    words.push(match[0].replace(/"([^"]*)"|'([^']*)'/g, (_all, double, single) => double ?? single ?? ""));
  }
  return words;
}
