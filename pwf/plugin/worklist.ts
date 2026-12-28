/** Shared work-list rendering for RPC widgets and next-run system context. */
import type { ActivityCounts } from "./activity.ts";
import type { AskFile } from "./asks.ts";
import { openCountFor, type IssueSummary } from "./issues.ts";
import { headLines, type QueueRow } from "./queue.ts";
import type { LiveAgentSnapshot } from "./subagent.ts";

export interface CarriedRow { issue?: string | null; ask: string; status: string }
export interface WorkView {
  issue: IssueSummary | IssueSummaryWithState;
  asks: AskFile;
  carried?: CarriedRow[];
  queueRows?: QueueRow[];
  activity?: ActivityCounts;
  agents?: LiveAgentSnapshot[];
}
interface IssueSummaryWithState extends IssueSummary { state?: string; items?: any[] }

export const SHORT_ASK_MAX = 120;
export const AGENT_DESCRIPTION_MAX = 50;
const DEFAULT_TERMINAL_WIDTH = 120;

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

function countLabel(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function clipVisibleText(value: unknown, max: number): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (visibleWidth(text) <= max) return text;
  if (/\x1b/.test(text)) return cutToWidth(text, max, "...");
  return text.slice(0, max - 3) + "...";
}

function clipText(value: unknown, max: number): string {
  return clipVisibleText(value, max);
}

function agentElapsedSeconds(agent: any): number {
  const startedAt = Number(agent?.startedAt);
  if (Number.isFinite(startedAt) && startedAt > 0) {
    return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  }
  const elapsed = Number(agent?.elapsedSeconds);
  return Number.isFinite(elapsed) && elapsed > 0 ? Math.floor(elapsed) : 0;
}

export function renderAgentLines(agents?: Array<LiveAgentSnapshot | any>, width?: number): string[] {
  if (!Array.isArray(agents) || !agents.length) return [];
  const maxWidth = resolveTerminalWidth(width);
  return agents.map((agent) => {
    const name = clipText(agent?.agent || "agent", 40) || "agent";
    const rawState = String(agent?.state ?? "");
    const state = rawState === "queued" ? "queued"
      : rawState === "waiting-heavy" || rawState === "waiting for the heavy queue"
        ? "waiting for the heavy queue" : rawState === "finished" ? "finished"
          : rawState === "stopped" ? "stopped" : "running";
    const elapsed = agentElapsedSeconds(agent);
    const task = shortAgentDescription(agent?.description, agent?.task, "") || "(no task)";
    const latest = clipText(agent?.latestTool || "no tool yet", 80) || "no tool yet";
    const row = `  agent  ${name}  ${state}  ${elapsed}s  task: ${task}  ·  last: ${latest}`;
    return visibleWidth(row) <= maxWidth ? row : cutToWidth(row, maxWidth, "...");
  });
}

/** Running line for the work list: only what runs, in the list's words. */
export function renderActivityLine(activity: ActivityCounts): string {
  const parts: string[] = [];
  if (activity.runningSubagents > 0) {
    parts.push(countLabel(activity.runningSubagents, "agent", "agents"));
  }
  if (activity.runningScripts > 0) {
    parts.push(countLabel(activity.runningScripts, "script", "scripts"));
  }
  if (!parts.length) return "";
  let line = `Running: ${parts.join(", ")}`;
  const waiting = Number(activity.waitingHeavy ?? 0);
  if (Number.isFinite(waiting) && waiting > 0) {
    line += ` (${waiting} waiting for the heavy queue)`;
  }
  return line;
}

export function shortAsk(value: unknown): string {
  return clipVisibleText(value || "", SHORT_ASK_MAX);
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

function rowDone(row: any): boolean {
  return ["done", "answered", "dropped"].includes(String(row?.status || ""));
}
function dedupeRows(rows: any[]): any[] {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const row of rows) {
    const ask = String(row?.ask || "").replace(/\s+/g, " ").trim();
    const key = String(row?.issue || "") + "\0" + ask;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...row, ask });
  }
  return out;
}
function shownRows(work: WorkView): any[] {
  const written = work.asks.items.filter((item) => !item.fallback && !rowDone(item));
  if (written.length) return written;
  const record = Array.isArray((work.issue as any).items) ? (work.issue as any).items : [];
  return record.filter((item: any) => item.fallback && !rowDone(item));
}

export function renderWidget(work: WorkView, width?: number): string[] {
  // Live agents render in the shared below-editor list (agents-ui.ts), not this widget.
  if (Array.isArray(work.queueRows)) {
    const lines = renderVisibleList(work).split("\n");
    const activityLine = work.activity ? renderActivityLine(work.activity) : "";
    if (activityLine) lines.splice(1, 0, activityLine);
    return lines;
  }
  const count = openCountFor(work.issue, work.asks);
  const lines = [`Workforce ${work.issue.id}: ${count} open`];
  const rows = shownRows(work);
  for (const item of rows) {
    const marker = item.status === "working" ? ">" : item.status === "blocked" ? "!" : "[ ]";
    lines.push(`${marker} ${item.status}  ${shortAsk(item.ask)}${item.reason ? ` — ${item.reason}` : ""}`);
  }
  for (const row of dedupeRows(work.carried ?? [])) {
    if (["done", "answered", "dropped", "standing", "superseded"].includes(row.status)) continue;
    lines.push(`[ ] ${row.status}  ${row.issue ? `${row.issue}: ` : ""}${shortAsk(row.ask)}`);
  }
  if (lines.length === 1) lines.push("No open asks");
  const activityLine = work.activity ? renderActivityLine(work.activity) : "";
  if (activityLine) lines.splice(1, 0, activityLine);
  return lines;
}

export function renderSystemSection(work: WorkView, width?: number): string {
  const maxWidth = resolveTerminalWidth(width);
  const activityLine = work.activity ? renderActivityLine(work.activity) : "";
  if (Array.isArray(work.queueRows)) {
    return [
      `Issue ${work.issue.id} (${work.issue.sha256})`,
      "Track these asks without closing them on reply prose alone.",
      "Use only the workforce_done tool { item, status, proof } to tick or add a row; do not edit the asks checklist by hand.",
      "To finish a row, give status \"done\" and an optional one-line \"proof\"; the plugin attaches evidence itself; never edit owner or issue files.",
      "Mark a row blocked only when the user or the outside world must settle it; a row waiting on our own running agent stays open or waiting with waitingOn.",
      renderVisibleList(work),
      ...(activityLine ? [activityLine] : []),
      ...renderAgentLines(work.agents, maxWidth),
    ].join("\n");
  }
  const shown = shownRows(work);
  const carried = dedupeRows(work.carried ?? []).filter((item) =>
    !["done", "answered", "dropped", "standing", "superseded"].includes(item.status));
  const rows = shown
    .map((item) => `- ${item.status}  ${shortAsk(item.ask)}`)
    .concat(carried.map((item) =>
      `- ${item.status}  ${item.issue ? `${item.issue}: ` : ""}${shortAsk(item.ask)}`))
    .join("\n");
  return [
    `Issue ${work.issue.id} (${work.issue.sha256})`,
    "Track these asks without closing them on reply prose alone.",
    "Use only the workforce_done tool { item, status, proof } to tick or add a row; do not edit the asks checklist by hand.",
    "To finish a row, give status \"done\" and an optional one-line \"proof\"; the plugin attaches evidence itself; never edit owner or issue files.",
    "Mark a row blocked only when the user or the outside world must settle it; a row waiting on our own running agent stays open or waiting with waitingOn.",
    rows || "- No asks",
    ...(activityLine ? [activityLine] : []),
    ...renderAgentLines(work.agents, maxWidth),
  ].join("\n");
}

export function renderCommand(work: WorkView | undefined): string[] {
  if (!work) return ["Workforce: no tracked asks for this session."];
  return [
    `Issue ${work.issue.id}: ${work.issue.title}`,
    `Prompt sha256 ${work.issue.sha256}; chars ${work.issue.chars}`,
    ...renderWidget(work),
  ];
}

export function renderVisibleList(work: WorkView): string {
  const header = `WORK LIST  ${work.issue.id}  ${work.issue.title || (work.asks.title || "untitled")}  working`;
  if (Array.isArray(work.queueRows)) {
    const lines = headLines(work.queueRows).map((line) => "  " + line);
    return [header, ...(lines.length ? lines : ["  open  (no rows yet)"])].join("\n");
  }
  const rows = shownRows(work).map((item) => `  ${item.status}  ${shortAsk(item.ask)}`);
  const carried = dedupeRows(work.carried ?? []).filter((row) =>
    !["done", "answered", "dropped", "standing", "superseded"].includes(row.status))
    .map((row) => `  ${row.status}  ${row.issue ? `${row.issue}: ` : ""}${shortAsk(row.ask)}`);
  if (carried.length) rows.push("STILL OPEN FROM EARLIER MESSAGES", ...carried);
  return [header, ...(rows.length ? rows : ["  open  (no rows yet)"])].join("\n");
}
