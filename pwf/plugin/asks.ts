/** Checklist schema and evidence-only status transitions. */
import { parsePeerEnvelope } from "./peer.ts";
import { sha256, STATE_VERSION } from "./state.ts";

export const ASK_STATUSES = ["open", "working", "done", "answered", "dropped", "standing", "blocked"] as const;
export type AskStatus = typeof ASK_STATUSES[number];

export interface EvidenceRef {
  kind: "ledger" | "gate" | "jury";
  ref: string;
}

export interface AskItem {
  ask: string;
  status: AskStatus;
  from?: string;
  reason?: string;
  evidence?: EvidenceRef;
}

export interface AskFile {
  version: 1;
  issue: string;
  prompt: string;
  title: string;
  items: AskItem[];
  carried: AskItem[];
}

/** Deterministic Phase 1a splitting: numbered/bulleted rows or nonempty lines. */
export function splitAsks(prompt: string): string[] {
  const lines = prompt.replace(/\r\n?/g, "\n").split("\n");
  const marker = /^\s*(?:\d+[.)]|[-*•])\s+(.*\S)\s*$/;
  const marked = lines.some((line) => marker.test(line));
  const rows: string[] = [];
  if (marked) {
    for (const line of lines) {
      const match = line.match(marker);
      if (match) {
        rows.push(match[1].trim());
      } else if (rows.length && line.trim()) {
        rows[rows.length - 1] += " " + line.trim();
      }
    }
  } else {
    for (const line of lines) if (line.trim()) rows.push(line.trim());
  }
  return rows.length ? rows : [prompt.trim() || "(empty prompt)"];
}

export function makeTitle(prompt: string): string {
  const first = prompt.trim().split(/\r?\n/, 1)[0] || "Untitled ask";
  return first.length > 72 ? first.slice(0, 69) + "..." : first;
}

export function createAskFile(issue: string, prompt: string): AskFile {
  const peer = parsePeerEnvelope(prompt);
  const source = peer ? peer.body : prompt;
  return {
    version: STATE_VERSION,
    issue,
    prompt,
    title: makeTitle(source),
    items: splitAsks(source).map((ask) => peer
      ? { ask, status: "open" as const, from: `peer:${peer.from}` }
      : { ask, status: "open" as const }),
    carried: [],
  };
}

/** A model's prose is deliberately not an accepted evidence channel. */
export function transitionAsk(item: AskItem, status: AskStatus, evidence?: EvidenceRef, reason?: string): AskItem {
  if (!ASK_STATUSES.includes(status)) throw new Error(`unknown ask status: ${status}`);
  if ((status === "done" || status === "answered") &&
      (!evidence || !["ledger", "gate", "jury"].includes(evidence.kind) || !evidence.ref.trim())) {
    throw new Error(`${status} requires a ledger, gate, or jury evidence reference`);
  }
  if (status === "blocked" && !reason?.trim()) throw new Error("blocked requires a reason");
  const next: AskItem = { ...item, status };
  if (evidence) next.evidence = { ...evidence };
  if (reason) next.reason = reason;
  return next;
}

export function openCount(file: AskFile): number {
  return file.items.filter((item) => ["open", "working", "blocked"].includes(item.status)).length;
}

export function askDigest(file: AskFile): string {
  return sha256(file.items.map((item) => `${item.ask}\0${item.status}`).join("\n"));
}
