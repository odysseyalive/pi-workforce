/** Shared work-list rendering for RPC widgets and next-run system context. */
import type { ActivityCounts } from "./activity.ts";
import { type AskFile, openCount } from "./asks.ts";
import type { IssueSummary } from "./issues.ts";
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

function countLabel(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function clipText(value: unknown, max: number): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 3) + "..." : text;
}

function agentElapsedSeconds(agent: any): number {
  const startedAt = Number(agent?.startedAt);
  if (Number.isFinite(startedAt) && startedAt > 0) {
    return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  }
  const elapsed = Number(agent?.elapsedSeconds);
  return Number.isFinite(elapsed) && elapsed > 0 ? Math.floor(elapsed) : 0;
}

export function renderAgentLines(agents?: Array<LiveAgentSnapshot | any>): string[] {
  if (!Array.isArray(agents) || !agents.length) return [];
  return agents.map((agent) => {
    const name = clipText(agent?.agent || "agent", 40) || "agent";
    const rawState = String(agent?.state ?? "");
    const state = rawState === "queued" ? "queued"
      : rawState === "waiting-heavy" || rawState === "waiting for the heavy queue"
        ? "waiting for the heavy queue" : "running";
    const elapsed = agentElapsedSeconds(agent);
    const task = shortAsk(agent?.task || agent?.description || "(no task)");
    const latest = clipText(agent?.latestTool || "no tool yet", 80) || "no tool yet";
    return `  agent  ${name}  ${state}  ${elapsed}s  task: ${task}  ·  last: ${latest}`;
  });
}

export function renderActivityLine(activity: ActivityCounts): string {
  return `Running: ${countLabel(activity.runningSubagents, "subagent", "subagents")}, ` +
    `${countLabel(activity.runningScripts, "script", "scripts")} ` +
    `(${activity.heavy} heavy, ${activity.background} background)`;
}

export function renderStatusLine(issueId: string, open: number, activity?: ActivityCounts): string {
  const base = `${issueId}: ${open} open`;
  if (!activity) return base;
  return `${base} · ${countLabel(activity.runningSubagents, "agent", "agents")} · ` +
    countLabel(activity.runningScripts, "script", "scripts");
}
export function shortAsk(value: unknown): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > SHORT_ASK_MAX ? text.slice(0, SHORT_ASK_MAX - 3) + "..." : text;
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

export function renderWidget(work: WorkView): string[] {
  if (Array.isArray(work.queueRows)) {
    const lines = renderVisibleList(work).split("\n");
    if (work.activity) lines.splice(1, 0, renderActivityLine(work.activity));
    const agentLines = renderAgentLines(work.agents);
    if (agentLines.length) lines.splice(work.activity ? 2 : 1, 0, ...agentLines);
    return lines;
  }
  const count = openCount(work.asks);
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
  if (work.activity) lines.splice(1, 0, renderActivityLine(work.activity));
  const agentLines = renderAgentLines(work.agents);
  if (agentLines.length) lines.splice(work.activity ? 2 : 1, 0, ...agentLines);
  return lines;
}

export function renderSystemSection(work: WorkView): string {
  if (Array.isArray(work.queueRows)) {
    return [
      `Issue ${work.issue.id} (${work.issue.sha256})`,
      "Track these asks without closing them on reply prose alone.",
      "To finish a row, write status \"done\" and an optional one-line \"proof\"; the plugin attaches evidence itself; never edit owner or issue files.",
      renderVisibleList(work),
      ...(work.activity ? [renderActivityLine(work.activity)] : []),
      ...renderAgentLines(work.agents),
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
    "To finish a row, write status \"done\" and an optional one-line \"proof\"; the plugin attaches evidence itself; never edit owner or issue files.",
    rows || "- No asks",
    ...(work.activity ? [renderActivityLine(work.activity)] : []),
    ...renderAgentLines(work.agents),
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
