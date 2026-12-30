/** Shared work-list rendering for RPC widgets and next-run system context. */
import type { ActivityCounts } from "./activity.ts";
import type { AskFile } from "./asks.ts";
import { openCountFor, type IssueSummary } from "./issues.ts";
import { numberedName } from "./peer.ts";
import { HEAD, headLines, type QueueRow } from "./queue.ts";
import {
  AGENT_DESCRIPTION_MAX,
  DEFAULT_TERMINAL_WIDTH,
  cutToWidth,
  firstPromptSentence,
  modelRowName,
  normalizeAgentDescription,
  resolveTerminalWidth,
  shortAgentDescription,
  shortRowText,
  screenText,
  SHORT_ROW_MAX,
  visibleWidth,
} from "./short-text.ts";
import type { LiveAgentSnapshot } from "./subagent.ts";

export {
  AGENT_DESCRIPTION_MAX,
  DEFAULT_TERMINAL_WIDTH,
  cutToWidth,
  firstPromptSentence,
  modelRowName,
  normalizeAgentDescription,
  resolveTerminalWidth,
  shortAgentDescription,
  shortRowText,
  SHORT_ROW_MAX,
  visibleWidth,
} from "./short-text.ts";

export interface CarriedRow { issue?: string | null; ask: string; short?: string; status: string }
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

function queueHeader(work: WorkView): string {
  const title = work.issue.title || work.asks.title || "";
  return title
    ? `WORK LIST  ${work.issue.id}  ${title}  working`
    : `WORK LIST  ${work.issue.id}  working`;
}

/** Model-facing queue list: full ask names, with short beside each where it differs. */
function renderModelQueueList(work: WorkView): string {
  const queue = work.queueRows ?? [];
  const head = queue.slice(0, HEAD).map((row) => `  ${row.label}  ${modelRowName(row)}`);
  const more = queue.length - HEAD;
  if (more > 0) head.push(`  and ${more} more item${more === 1 ? "" : "s"}`);
  return [queueHeader(work), ...(head.length ? head : ["  open  (no rows yet)"])].join("\n");
}

/** What an "Issue:" line calls the shown rows, for the model only: the user's list stays free of numbers. */
function rowNumberLines(work: WorkView): string[] {
  const named = (work.queueRows ?? []).slice(0, HEAD).filter((row) => row.number)
    .map((row) => numberedName(row.issue, row.number, row));
  return named.length ? [`Row numbers for "Issue:": ${named.join("; ")}`] : [];
}

function widgetLines(work: WorkView, width?: number): string[] {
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
    lines.push(`${marker} ${item.status}  ${shortRowText(item.short, item.ask)}${item.reason ? ` — ${item.reason}` : ""}`);
  }
  for (const row of dedupeRows(work.carried ?? [])) {
    if (["done", "answered", "dropped", "standing", "superseded"].includes(row.status)) continue;
    lines.push(`[ ] ${row.status}  ${row.issue ? `${row.issue}: ` : ""}${shortRowText(row.short, row.ask)}`);
  }
  if (lines.length === 1) lines.push("No open asks");
  const activityLine = work.activity ? renderActivityLine(work.activity) : "";
  if (activityLine) lines.splice(1, 0, activityLine);
  return lines;
}

export function renderWidget(work: WorkView, width?: number): string[] {
  return widgetLines(work, width).map(screenText);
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
      renderModelQueueList(work),
      ...rowNumberLines(work),
      ...(activityLine ? [activityLine] : []),
      ...renderAgentLines(work.agents, maxWidth),
    ].join("\n");
  }
  const shown = shownRows(work);
  const carried = dedupeRows(work.carried ?? []).filter((item) =>
    !["done", "answered", "dropped", "standing", "superseded"].includes(item.status));
  const rows = shown
    .map((item) => `- ${item.status}  ${modelRowName(item)}`)
    .concat(carried.map((item) =>
      `- ${item.status}  ${item.issue ? `${item.issue}: ` : ""}${modelRowName(item)}`))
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
    screenText(`Issue ${work.issue.id}: ${work.issue.title}`),
    `Prompt sha256 ${work.issue.sha256}; chars ${work.issue.chars}`,
    ...renderWidget(work),
  ];
}

export function renderVisibleList(work: WorkView): string {
  const header = queueHeader(work);
  if (Array.isArray(work.queueRows)) {
    const lines = headLines(work.queueRows).map((line) => "  " + line);
    return [header, ...(lines.length ? lines : ["  open  (no rows yet)"])].map(screenText).join("\n");
  }
  const rows = shownRows(work).map((item) => `  ${item.status}  ${shortRowText(item.short, item.ask)}`);
  const carried = dedupeRows(work.carried ?? []).filter((row) =>
    !["done", "answered", "dropped", "standing", "superseded"].includes(row.status))
    .map((row) => `  ${row.status}  ${row.issue ? `${row.issue}: ` : ""}${shortRowText(row.short, row.ask)}`);
  if (carried.length) rows.push("STILL OPEN FROM EARLIER MESSAGES", ...carried);
  return [header, ...(rows.length ? rows : ["  open  (no rows yet)"])].map(screenText).join("\n");
}
