/** Verdict contract, ported from opencode-workforce jury.js. */
import type { IssueRecord } from "./issues.ts";

export interface Verdict {
  ok: "yes" | "no" | "abstain";
  reason: string;
  notes: string;
}

export function parseVerdict(text: string): Verdict | undefined {
  const raw = String(text || "");
  const lines = raw.split(/\r?\n/);
  let start = -1;
  let ok = "";
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = /^\s*ok:\s*(yes|no|abstain)\s*$/i.exec(lines[index]);
    if (!match) continue;
    start = index;
    ok = match[1].toLowerCase();
    break;
  }
  if (start >= 0) {
    let reason: string | null = null;
    let notes: string | null = null;
    let field: string | null = null;
    for (let index = start + 1; index < lines.length; index += 1) {
      const line = lines[index];
      const reasonMatch = /^\s*reason:\s*(.*)$/i.exec(line);
      const notesMatch = /^\s*notes:\s*(.*)$/i.exec(line);
      if (/^\s*ok:/i.test(line)) break;
      if (reasonMatch) { field = "reason"; reason = reasonMatch[1]; continue; }
      if (notesMatch) { field = "notes"; notes = notesMatch[1]; continue; }
      if (field && line.trim()) {
        if (field === "reason") reason = (reason ?? "") + " " + line.trim();
        else notes = (notes ?? "") + " " + line.trim();
      }
    }
    reason = (reason ?? "").trim();
    if (!reason) return undefined;
    return { ok: ok as Verdict["ok"], reason, notes: (notes ?? "").trim() || "none" };
  }
  // Pi's earlier JSON contract, accepted only with a non-empty reason.
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const value = JSON.parse(trimmed);
    if (!["yes", "no", "abstain"].includes(value.ok)) return undefined;
    const reason = String(value.reason ?? "").trim();
    if (!reason) return undefined;
    return { ok: value.ok, reason, notes: String(value.notes ?? "").trim() || "none" };
  } catch { return undefined; }
}

/** Legacy Pi seating predicate kept for compatibility; the runtime uses seating.seat(). */
export function shouldSeat(issue: Pick<IssueRecord, "kinds">, afterGate: boolean): boolean {
  return afterGate || issue.kinds.includes("judgment");
}
