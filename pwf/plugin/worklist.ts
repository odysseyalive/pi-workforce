/** Shared work-list rendering for RPC widgets and next-run system context. */
import { type AskFile, openCount } from "./asks.ts";
import type { IssueSummary } from "./issues.ts";

export interface WorkView {
  issue: IssueSummary;
  asks: AskFile;
}

export function renderWidget(work: WorkView): string[] {
  const count = openCount(work.asks);
  const lines = [`Workforce ${work.issue.id}: ${count} open`];
  for (const item of work.asks.items) {
    if (["done", "answered", "dropped"].includes(item.status)) continue;
    const marker = item.status === "working" ? ">" : item.status === "blocked" ? "!" : "[ ]";
    lines.push(`${marker} ${item.ask}${item.reason ? ` — ${item.reason}` : ""}`);
  }
  if (lines.length === 1) lines.push("No open asks");
  return lines;
}

export function renderSystemSection(work: WorkView): string {
  const rows = work.asks.items.map((item) => `- ${item.ask} [${item.status}]`).join("\n");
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
