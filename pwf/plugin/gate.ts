/**
 * One-shot channel-debt gate. Continuation carrier facts were revalidated before
 * this enforcement mechanism: P05.TURN_END and P05.LOOP_GUARD. Tool success
 * accounting cites P04.MUTATE/P04.BLOCK (blocked calls are not evidence).
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Sense } from "./classify.ts";
import { type ChannelSnapshot, ledgerGate } from "./ledger.ts";
import { appendOwnedJsonl, paths, safeId, sha256, utcNow, withStateLock } from "./state.ts";

export const GATE_FACTS = ["P04.MUTATE", "P04.BLOCK", "P05.TURN_END", "P05.LOOP_GUARD"] as const;
export type GateAction = "none" | "continue" | "complete" | "incomplete" | "degraded";

export interface GateInput {
  required: Sense[];
  counts?: ChannelSnapshot;
  reply: string;
  corrected: boolean;
  openCount: number;
}

export interface GateDecision {
  action: GateAction;
  missing: Sense[];
  reason?: string;
}

export function claimsClosure(reply: string): boolean {
  const text = reply.trim();
  if (!text) return false;
  if (/(?:\bnot\b|\bnever\b|\bcan(?:not|'t)\b|\bcould(?:not|n't)\b|\bunable\b|\bfailed\s+to\b)[^.!\n]{0,60}\b(?:done|complete|completed|finished|fixed|implemented|verified|validated|answered|resolved)\b/i.test(text)) {
    return false;
  }
  return /\b(?:done|complete|completed|finished|fixed|implemented|verified|validated|answered|resolved)\b/i.test(text);
}

export function evaluateGate(input: GateInput): GateDecision {
  if (!input.openCount || !input.required.length || !claimsClosure(input.reply)) return { action: "none", missing: [] };
  if (!input.counts) {
    return { action: "degraded", missing: [...input.required], reason: "channel ledger unavailable; gate skipped" };
  }
  const missing = input.required.filter((sense) => (input.counts?.[sense]?.successes ?? 0) === 0);
  if (missing.length) {
    return input.corrected
      ? { action: "incomplete", missing, reason: "evidence still missing after one correction; continuation cap reached" }
      : { action: "continue", missing };
  }
  return { action: "complete", missing: [] };
}

export function correctionText(issue: string, missing: Sense[]): string {
  return [
    `P1B_GATE_CORRECTION ${issue}`,
    `Closure was claimed without successful evidence for: ${missing.join(", ")}.`,
    "Use the appropriate tool channel, then answer again. This is the only gate correction for this issue.",
  ].join("\n");
}

export interface GateRecord {
  version: 1;
  id: string;
  issue: string;
  action: Exclude<GateAction, "none">;
  required: Sense[];
  missing: Sense[];
  corrected: boolean;
  counts?: ChannelSnapshot;
  replySha256: string;
  facts: readonly string[];
  timestamp: string;
}

export function persistGate(cwd: string, sessionId: string, issueId: string, action: Exclude<GateAction, "none">,
  input: GateInput, missing: Sense[]): { record: GateRecord; evidenceRef: string } {
  const record: GateRecord = {
    version: 1,
    id: `g-${randomBytes(6).toString("hex")}`,
    issue: issueId,
    action,
    required: [...input.required],
    missing,
    corrected: input.corrected,
    counts: input.counts,
    replySha256: sha256(input.reply),
    facts: GATE_FACTS,
    timestamp: utcNow(),
  };
  const target = join(paths(cwd).gate, `${safeId(sessionId)}.${safeId(issueId)}.jsonl`);
  withStateLock(cwd, () => {
    appendOwnedJsonl(cwd, target, record, "pwf/plugin/gate.ts:persistGate");
  });
  const evidenceRef = `gate/${safeId(sessionId)}.${safeId(issueId)}.jsonl#${record.id}`;
  ledgerGate(cwd, sessionId, issueId, record.id, action, input.required, missing);
  return { record, evidenceRef };
}
