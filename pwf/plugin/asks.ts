/** Checklist schema and evidence-only status transitions. */
import { sha256, STATE_VERSION } from "./state.ts";
import type { Sense } from "./classify.ts";

export const ASK_LIMIT = 8000;
export const DISPLAY_ASK_LIMIT = 200;
export const ASK_STATUSES = ["open", "working", "waiting", "waiting: user", "held", "done", "answered", "dropped", "standing", "blocked"] as const;
export type AskStatus = typeof ASK_STATUSES[number];

export interface EvidenceRef {
  kind: "ledger" | "gate" | "jury";
  ref: string;
}

export interface AskItem {
  ask: string;
  short?: string;
  status: AskStatus | string;
  from?: string;
  reason?: string;
  waitingOn?: string;
  evidence?: EvidenceRef;
  fallback?: boolean;
  channel?: string;
  issue?: string | null;
  continues?: string;
  kinds?: string[];
  senses?: Sense[];
  [key: string]: unknown;
}

export interface AskFile {
  version: 1;
  issue: string;
  prompt: string;
  promptFull?: string;
  title: string;
  items: AskItem[];
  carried: AskItem[];
}

/** Full ask text kept for checks, gates, tags and the jury; the 200-char fields are display only. */
export function clipAskText(value: unknown): string {
  const text = String(value ?? "").trim();
  return text.length > ASK_LIMIT ? text.slice(0, ASK_LIMIT) : text;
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

/** Source openFile lifecycle: the checklist starts empty; the session writes its own rows. */
export function createAskFile(issue: string, prompt: string, carried: AskItem[] = []): AskFile {
  const full = clipAskText(prompt);
  return {
    version: STATE_VERSION,
    issue,
    prompt: prompt.replace(/\s+/g, " ").trim().slice(0, DISPLAY_ASK_LIMIT),
    ...(full ? { promptFull: full } : {}),
    title: "",
    items: [],
    carried,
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
  return file.items.filter((item) => !item.fallback && !item.channel &&
    ["open", "working", "waiting", "waiting: user", "held", "blocked"].includes(String(item.status || "").trim().toLowerCase())).length;
}

export function askDigest(file: AskFile): string {
  return sha256(file.items.map((item) => `${item.ask}\0${item.status}`).join("\n"));
}
