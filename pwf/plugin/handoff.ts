/** Versioned handoff items and deterministic three-section JOB.md rendering. */
import { join } from "node:path";
import type { AskItem } from "./asks.ts";
import { paths, readBytesNoFollow, utcNow, writeOwnedJson, writeOwnedText, withStateLock } from "./state.ts";

export interface HandoffItem {
  id: string;
  kind: "open" | "resume" | "decision";
  ask: string;
  note?: string;
}
export interface HandoffFile { version: 1; items: HandoffItem[] }

export function validateHandoff(value: unknown): HandoffFile {
  const file = value as HandoffFile;
  if (!file || file.version !== 1 || !Array.isArray(file.items)) throw new Error("handoff requires version 1 and items[]");
  const ids = new Set<string>();
  for (const item of file.items) {
    if (!item || typeof item.id !== "string" || !item.id.trim() || ids.has(item.id)) {
      throw new Error("handoff item ids must be nonempty and unique");
    }
    ids.add(item.id);
    if (!["open", "resume", "decision"].includes(item.kind)) throw new Error(`invalid handoff kind: ${item.kind}`);
    if (typeof item.ask !== "string" || !item.ask.trim()) throw new Error(`handoff ${item.id} requires ask text`);
  }
  return { version: 1, items: file.items.map((item) => ({ ...item })) };
}

export function renderJob(items: HandoffItem[]): string {
  const section = (kind: HandoffItem["kind"], title: string) => {
    const rows = items.filter((item) => item.kind === kind)
      .map((item) => `- ${item.id}: ${item.ask}${item.note ? ` — ${item.note}` : ""}`);
    return `## ${title}\n${rows.length ? rows.join("\n") : "- None"}`
  };
  return `# Workforce handoff\n\n${section("open", "Open")}\n\n${section("resume", "Resume")}\n\n${section("decision", "Decisions")}\n`;
}

export function createHandoff(cwd: string, input: unknown, stamp = utcNow()): { dir: string; file: HandoffFile } {
  const file = validateHandoff(input);
  const safeStamp = stamp.replace(/[^A-Za-z0-9._-]/g, "-");
  const dir = join(paths(cwd).jobs, `handoff-${safeStamp}`);
  return withStateLock(cwd, () => {
    writeOwnedJson(cwd, join(dir, "items.json"), file, "pwf/plugin/handoff.ts:createHandoff");
    writeOwnedText(cwd, join(dir, "JOB.md"), renderJob(file.items), "pwf/plugin/handoff.ts:createHandoff");
    return { dir, file };
  });
}

export function loadHandoff(itemsPath: string): HandoffFile {
  return validateHandoff(JSON.parse(readBytesNoFollow(itemsPath).toString("utf8")));
}

export function handoffAskItems(file: HandoffFile, source: string): AskItem[] {
  return file.items.map((item) => ({
    ask: item.kind === "decision" ? `Decide: ${item.ask}` : item.ask,
    status: "open",
    from: `${source}#${item.id}`,
    reason: item.note,
  }));
}
