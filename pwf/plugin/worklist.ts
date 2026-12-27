/** Shared work-list rendering for RPC widgets and next-run system context. */
import { type AskFile, openCount } from "./asks.ts";
import type { IssueSummary } from "./issues.ts";

export interface CarriedRow { issue?: string | null; ask: string; status: string }
export interface WorkView {
  issue: IssueSummary | IssueSummaryWithState;
  asks: AskFile;
  carried?: CarriedRow[];
}
interface IssueSummaryWithState extends IssueSummary { state?: string; items?: any[] }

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
  const count = openCount(work.asks);
  const lines = [`Workforce ${work.issue.id}: ${count} open`];
  const rows = shownRows(work);
  for (const item of rows) {
    const marker = item.status === "working" ? ">" : item.status === "blocked" ? "!" : "[ ]";
    lines.push(`${marker} ${item.ask}${item.reason ? ` — ${item.reason}` : ""}`);
  }
  for (const row of dedupeRows(work.carried ?? [])) {
    if (["done", "answered", "dropped", "standing", "superseded"].includes(row.status)) continue;
    lines.push(`[ ] ${row.issue ? `${row.issue}: ` : ""}${row.ask}`);
  }
  if (lines.length === 1) lines.push("No open asks");
  return lines;
}

export function renderSystemSection(work: WorkView): string {
  const shown = shownRows(work);
  const carried = dedupeRows(work.carried ?? []).filter((item) =>
    !["done", "answered", "dropped", "standing", "superseded"].includes(item.status));
  const rows = shown
    .map((item) => `- ${item.ask} [${item.status}]`)
    .concat(carried.map((item) =>
      `- ${item.issue ? `${item.issue}: ` : ""}${item.ask} [${item.status}]`))
    .join("\n");
  return [
    `Issue ${work.issue.id} (${work.issue.sha256})`,
    "Track these asks without closing them on reply prose alone.",
    "done/answered requires a ledger, gate, or jury evidence reference.",
    rows || "- No asks",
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
  const rows = shownRows(work).map((item) => `  ${item.status}  ${item.ask}`);
  const carried = dedupeRows(work.carried ?? []).filter((row) =>
    !["done", "answered", "dropped", "standing", "superseded"].includes(row.status))
    .map((row) => `  ${row.status}  ${row.issue ? `${row.issue}: ` : ""}${row.ask}`);
  if (carried.length) rows.push("STILL OPEN FROM EARLIER MESSAGES", ...carried);
  return [header, ...(rows.length ? rows : ["  open  (no rows yet)"])].join("\n");
}
