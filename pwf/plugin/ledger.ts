/** Append-only metadata ledger: digests and counts; dropped print-mode stop lines keep their text. */
import { join } from "node:path";
import { SENSES, type Sense } from "./classify.ts";
import { appendOwnedJsonl, paths, safeId, sha256, utcNow, withStateLock } from "./state.ts";

export interface LedgerRecord {
  version: 1;
  kind: "input" | "tool" | "turn_end" | "gate" | "degraded" | "print_dropped";
  timestamp: string;
  [key: string]: unknown;
}

export interface ChannelCount {
  attempts: number;
  successes: number;
}
export type ChannelSnapshot = Record<Sense, ChannelCount>;

export function emptyChannels(): ChannelSnapshot {
  return Object.fromEntries(SENSES.map((sense) => [sense, { attempts: 0, successes: 0 }])) as ChannelSnapshot;
}

export function recordChannels(snapshot: ChannelSnapshot, channels: Sense[], isError: boolean): ChannelSnapshot {
  const next: ChannelSnapshot = Object.fromEntries(SENSES.map((sense) => [sense, { ...snapshot[sense] }])) as ChannelSnapshot;
  for (const sense of channels) {
    next[sense].attempts += 1;
    if (!isError) next[sense].successes += 1;
  }
  return next;
}

function append(cwd: string, sessionId: string, record: Omit<LedgerRecord, "version" | "timestamp">): void {
  withStateLock(cwd, () => {
    const target = join(paths(cwd).ledger, `${safeId(sessionId)}.jsonl`);
    appendOwnedJsonl(cwd, target, { version: 1, timestamp: utcNow(), ...record }, "pwf/plugin/ledger.ts");
  });
}

export function ledgerInput(cwd: string, sessionId: string, source: string, prompt: string, issue: string): void {
  append(cwd, sessionId, {
    kind: "input",
    eventSource: source,
    issue,
    promptSha256: sha256(prompt),
    promptChars: Array.from(prompt).length,
  });
}

export function ledgerTool(cwd: string, sessionId: string, issue: string | undefined, toolName: string,
  args: unknown, isError: boolean, channels: Sense[], counts: ChannelSnapshot, durationMs?: number): void {
  let argsJson = "{}";
  try {
    argsJson = JSON.stringify(args ?? {});
  } catch {
    argsJson = JSON.stringify(String(args));
  }
  append(cwd, sessionId, {
    kind: "tool",
    issue,
    toolName,
    inputSha256: sha256(argsJson),
    inputChars: argsJson.length,
    isError,
    channels,
    counts,
    durationMs,
  });
}

export function ledgerTurnEnd(cwd: string, sessionId: string, issue: string | undefined,
  reply: string, toolCount: number, channels: ChannelSnapshot): void {
  append(cwd, sessionId, {
    kind: "turn_end",
    issue,
    replySha256: sha256(reply),
    replyChars: Array.from(reply).length,
    counts: { tools: toolCount, senses: channels },
  });
}

export function ledgerGate(cwd: string, sessionId: string, issue: string, gateId: string,
  action: string, required: Sense[], missing: Sense[]): void {
  append(cwd, sessionId, { kind: "gate", issue, gateId, action, required, missing });
}

export function ledgerDegraded(cwd: string, sessionId: string, where: string, message: string): void {
  append(cwd, sessionId, {
    kind: "degraded",
    where,
    message: message.slice(0, 500),
  });
}

export interface DroppedMessageEntry {
  customType?: string;
  content?: unknown;
}

export function ledgerPrintDropped(cwd: string, sessionId: string, issue: string | undefined,
  entries: DroppedMessageEntry[]): void {
  append(cwd, sessionId, {
    kind: "print_dropped",
    issue,
    entries: entries.map((entry) => ({
      customType: entry.customType ?? "",
      content: typeof entry.content === "string" ? entry.content : String(entry.content ?? ""),
    })),
  });
}
