/** Host-package-free verdict parsing and seating rules. */
import type { IssueRecord } from "./issues.ts";

export interface Verdict {
  ok: "yes" | "no" | "abstain";
  reason: string;
  notes: string;
}

export function parseVerdict(text: string): Verdict | undefined {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const value = JSON.parse(trimmed);
    if (!["yes", "no", "abstain"].includes(value.ok)) return undefined;
    return { ok: value.ok, reason: String(value.reason ?? ""), notes: String(value.notes ?? "") };
  } catch { return undefined; }
}

export function shouldSeat(issue: Pick<IssueRecord, "kinds">, afterGate: boolean): boolean {
  return afterGate || issue.kinds.includes("judgment");
}
