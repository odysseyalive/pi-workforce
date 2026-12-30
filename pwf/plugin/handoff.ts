/** Source-compatible handoff items and JOB.md rendering from opencode-workforce/owf/audit/handoff.py. */
import { join } from "node:path";
import type { AskItem } from "./asks.ts";
import { paths, readBytesNoFollow, utcNow, writeOwnedJson, writeOwnedText, withStateLock } from "./state.ts";

export interface HandoffItem {
  id: string;
  title: string;
  kind: "open" | "resume" | "decision";
  ask: string;
  done_when: string;
  resume?: string;
  options?: string[];
  after?: string[];
  replaces?: Array<{ session?: string; issue?: string; ask?: string }>;
  [key: string]: unknown;
}
export interface HandoffFile { version: 1; items: HandoffItem[] }

export const ID_RX = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const TITLE_MAX = 60;
export const ROW_MAX = 200;
export const RESUME_BANNED = /\b(?:TaskStop|SendMessage|resumeFromRunId|runResume)\b|\ba[0-9a-f]{16}\b|\bses_\w{8,}|\/tmp\/(?:claude-|opencode\b)|(?:~|\$HOME|\$\{HOME\}|\/home\/[^/\s]+)\/(?:\.claude|\.config\/opencode|\.local\/share\/opencode)(?:\/|\b)/;

function oneLine(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\n");
}

export function itemOrder(items: HandoffItem[]): HandoffItem[] | null {
  const left = [...items];
  const done = new Set<string>();
  const out: HandoffItem[] = [];
  while (left.length) {
    const index = left.findIndex((item) => (item.after ?? []).every((id) => done.has(id)));
    if (index === -1) return null;
    const [item] = left.splice(index, 1);
    done.add(item.id);
    out.push(item);
  }
  return out;
}

export function handoffProblems(items: unknown): string[] {
  if (!Array.isArray(items)) return ["items must be a list"];
  const out: string[] = [];
  const dicts = items.filter((item): item is HandoffItem => Boolean(item && typeof item === "object"));
  const ids = dicts.map((item) => item.id);
  const titles = dicts.map((item) => String(item.title ?? "").split(/\s+/).join(" ").toLowerCase());
  items.forEach((raw, number) => {
    if (!raw || typeof raw !== "object") { out.push(`item ${number + 1} is not an object`); return; }
    const item = raw as HandoffItem;
    const name = `item ${number + 1} (${item.id || "no id"})`;
    const need = (ok: boolean, why: string) => { if (!ok) out.push(`${name}: ${why}`); };
    need(typeof item.id === "string" && ID_RX.test(item.id), "id must match [a-z0-9][a-z0-9-]{0,39}");
    need(ids.filter((id) => id === item.id).length === 1, "id is used twice");
    const lower = String(item.title ?? "").split(/\s+/).join(" ").toLowerCase();
    need(titles.filter((title) => title === lower).length === 1, "title is used twice, and the title is what a row shows");
    need(oneLine(item.title) && item.title.length <= TITLE_MAX, `title must be one line of at most ${TITLE_MAX} characters`);
    need(oneLine(item.ask), "ask must be one line");
    need(oneLine(item.done_when), "done_when must be one line");
    need(["open", "resume", "decision"].includes(item.kind), "kind must be open, resume or decision");
    if (item.kind === "resume") {
      need(oneLine(item.resume), "a stopped job needs resume, one line: the order or command that continues it");
      need(!RESUME_BANNED.test(String(item.resume ?? "")), "resume must work without the old session: no agent, task or session id, and no scratchpad or account path");
    }
    if (item.kind === "decision") {
      need(Array.isArray(item.options) && item.options.length > 1 && item.options.every(oneLine),
        "a decision needs options, two or more");
    }
    const after = item.after ?? [];
    need(Array.isArray(after) && after.every((id) => ids.includes(id) && id !== item.id),
      "after must list ids of other items");
    const replaces = item.replaces ?? [];
    need(Array.isArray(replaces) && replaces.every((r) => Boolean(r && typeof r === "object")),
      "replaces must be a list of {session, issue, ask}");
  });
  if (!out.length && itemOrder(dicts) === null) out.push("after goes round in a circle");
  return out;
}

export function validateHandoff(value: unknown): HandoffFile {
  const file = value as HandoffFile;
  if (!file || file.version !== 1 || !Array.isArray(file.items)) {
    throw new Error("handoff requires version 1 and items[]");
  }
  const problems = handoffProblems(file.items);
  if (problems.length) throw new Error(problems.join("\n"));
  return { version: 1, items: file.items.map((item) => ({ ...item })) };
}

export function rowText(item: HandoffItem): string {
  const text = (item.kind === "resume" ? "Resume: " : item.kind === "decision" ? "Decide: " : "") + item.title;
  const ask = item.ask.split(/\s+/).join(" ");
  const more = ask.toLowerCase() !== item.title.trim().toLowerCase() ? [ask] : [];
  if (item.kind === "decision") more.push("(" + (item.options ?? []).join(" / ") + ")");
  const full = text + (more.length ? ": " + more.join(" ") : "");
  return full.length <= ROW_MAX ? full : text;
}

function bullet(item: HandoffItem): string {
  const parts = [`- ${item.title}: ${item.ask.split(/\s+/).join(" ")}`, `Done when: ${item.done_when}`];
  if (item.kind === "resume") parts.push(`Resume: ${String(item.resume).split(/\s+/).join(" ")}`);
  if (item.kind === "decision") parts.push(`Options: ${(item.options ?? []).join(" / ")}`);
  if (item.after?.length) parts.push(`After: ${item.after.join(", ")}`);
  return parts.map((part) => part.endsWith(".") || part.endsWith("?") || part.endsWith("!") ? part : part + ".").join(" ");
}

const SECTIONS: Array<[string, HandoffItem["kind"]]> = [
  ["## Stopped at handoff", "resume"], ["## Open items", "open"], ["## Waiting on the user", "decision"],
];

export function renderJob(items: HandoffItem[]): string {
  const ordered = itemOrder(items) ?? items;
  let text = [
    "# Workforce handoff", "", "goal: ", "session: ", "account: ", "created: ", "next: ",
    "handoff: open", "branch: ", "head: ", "", "## Committed", "- none", "",
    "## Uncommitted", "- none", "", "## Stopped at handoff", "- none", "",
    "## Open items", "- none", "", "## Waiting on the user", "- none", "",
    "## Pages", "- none", "",
  ].join("\n");
  for (const [heading, kind] of SECTIONS) {
    const body = ordered.filter((item) => item.kind === kind).map(bullet).join("\n") || "- none";
    const rx = new RegExp(`^${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$.*?(?=^## |\\Z)`, "ms");
    text = text.replace(rx, `${heading}\n${body}\n\n`);
  }
  return text;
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
  return (itemOrder(file.items) ?? file.items).map((item) => ({
    ask: rowText(item),
    short: item.title,
    status: item.kind === "decision" ? "decision" : "open",
    from: `${source}#${item.id}`,
    ...(item.held ? { status: "held", quote: String(item.held) } : {}),
  }));
}
