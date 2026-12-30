/** Last-good asks copies, validation, and safe recovery from broken checklist JSON. */
import { existsSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { clipAskText, type AskFile } from "./asks.ts";
import { askCut, canonicalStatus, carry as carryChecklist, copyQuote, parseChecklistText, readFile, tagRow, type ChecklistFile } from "./checklist.ts";
import { assertNoLinkedFolder, atomicWriteText, paths, readBytesNoFollow, safeId, sha256, writeOwnedJsonAdopting, writeOwnedTextAdopting } from "./state.ts";

export interface AsksCheck {
  path: string;
  exists: boolean;
  valid: boolean;
  error?: string;
  text?: string;
  file?: ChecklistFile;
}

export interface RecoveredAsks {
  path: string;
  recovered: boolean;
  valid: boolean;
  exists: boolean;
  error?: string;
  source?: "captured" | "last-good" | "issue-record" | "skeleton";
  text: string;
  file?: ChecklistFile;
}

export function asksPathFor(cwd: string, sessionId: string, issueId: string): string {
  return join(paths(cwd).asks, `${safeId(sessionId)}.${safeId(issueId)}.json`);
}

/** Resolve a tool-written path only when it is a direct file in this project's asks dir. */
export function resolveAsksTarget(cwd: string, rawPath: unknown): { path: string; session: string; issue: string } | undefined {
  const input = String(rawPath ?? "").trim();
  if (!input) return undefined;
  const asksRoot = resolve(paths(cwd).asks);
  const full = resolve(cwd, input);
  const rel = relative(asksRoot, full);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) return undefined;
  if (!/^[A-Za-z0-9._-]+\.json$/.test(rel)) return undefined;
  const match = /^(.*)\.([^.]+)\.json$/.exec(rel);
  if (!match) return undefined;
  return { path: full, session: match[1], issue: match[2] };
}

function lastGoodPath(cwd: string, asksPath: string): string {
  const name = basename(asksPath).replace(/[^A-Za-z0-9._-]/g, "_");
  return join(paths(cwd).root, "last-good", "asks", name);
}

function readTextIfPresent(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return readBytesNoFollow(path).toString("utf8");
  } catch {
    return undefined;
  }
}

export function checkAsksFile(path: string): AsksCheck {
  const exists = existsSync(path);
  if (!exists) return { path, exists: false, valid: false, error: "missing" };
  let text: string;
  try {
    text = readBytesNoFollow(path).toString("utf8");
  } catch (error) {
    return {
      path, exists: true, valid: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const parsed = parseChecklistText(text);
  if (!parsed.file) {
    return { path, exists: true, valid: false, text, error: parsed.error || "invalid JSON" };
  }
  return { path, exists: true, valid: true, text, file: parsed.file };
}

/** Keep a raw valid asks copy outside the issue/owner files, under .pi/workforce. It is what a later
 * read compares with (knownRows): save only what is in the issue record. */
export function saveLastGood(cwd: string, asksPath: string, text: string): boolean {
  const raw = String(text ?? "");
  if (!parseChecklistText(raw).file) return false;
  try {
    rememberRows(cwd, asksPath, raw);
    assertNoLinkedFolder(cwd, lastGoodPath(cwd, asksPath));
    atomicWriteText(lastGoodPath(cwd, asksPath), raw);
    return true;
  } catch {
    return false;
  }
}

export function readLastGood(cwd: string, asksPath: string): { text: string; file: ChecklistFile } | undefined {
  const text = readTextIfPresent(lastGoodPath(cwd, asksPath));
  if (text === undefined) return undefined;
  const parsed = parseChecklistText(text);
  if (!parsed.file) return undefined;
  return { text, file: parsed.file };
}

function rowTexts(text: string | undefined): Set<string> {
  const file = text === undefined ? null : readFile(text);
  return new Set([...(file?.items ?? []), ...(file?.carried ?? [])].map((row) => JSON.stringify(row)));
}

/** The rows the plugin has already read from this file or written to it itself. Any other row in
 * the file is an edit by the session; one of these may be older than the issue record. */
export function knownRows(cwd: string, asksPath: string): Set<string> {
  return rowTexts(readTextIfPresent(lastGoodPath(cwd, asksPath)));
}

const MAX_ROW_STATES = 1000;
const rowStatesPath = (cwd: string, asksPath: string) =>
  join(paths(cwd).root, "last-good", "row-states", basename(lastGoodPath(cwd, asksPath)));
/** What a row says about its job, without the short text and tags that the plugin adds itself. */
export function rowState(row: any): string {
  return sha256(JSON.stringify([askCut(row.ask), row.session ?? "", canonicalStatus(row.status),
    ...[row.proof, row.reason, row.waitingOn].map(askCut)])).slice(0, 16);
}

/** Every state (rowState) in which a row of this file was read or written so far, the newest last.
 * An edited row in one of these says nothing new: it may come from an old copy of the list. */
export function earlierRowStates(cwd: string, asksPath: string): Set<string> {
  try { return new Set(JSON.parse(readTextIfPresent(rowStatesPath(cwd, asksPath)) ?? "[]")); }
  catch { return new Set(); }
}

export function rememberRows(cwd: string, asksPath: string, text: string): void {
  const file = readFile(text);
  const states = earlierRowStates(cwd, asksPath);
  const before = states.size;
  for (const row of [...(file?.items ?? []), ...(file?.carried ?? [])]) states.add(rowState(row));
  if (states.size === before) return;
  try {
    assertNoLinkedFolder(cwd, rowStatesPath(cwd, asksPath));
    atomicWriteText(rowStatesPath(cwd, asksPath), JSON.stringify([...states].slice(-MAX_ROW_STATES)) + "\n");
  } catch { /* like the last-good copy: it must not stop the list from being saved */ }
}

/** Write a checklist file the plugin changed itself, so those changes do not count as edits. Rows
 * the session edited and nothing has read yet still do, and so does `marked`. */
export function writeAsksFile(cwd: string, asksPath: string, data: any, source: string, marked?: unknown): void {
  const before = rowTexts(readTextIfPresent(asksPath));
  const known = knownRows(cwd, asksPath);
  const settled = (list: "items" | "carried") => (Array.isArray(data[list]) ? data[list] : [])
    .filter((row: any) => row !== marked && [...rowTexts(JSON.stringify({ [list]: [row] }))]
      .every((text) => known.has(text) || !before.has(text)));
  writeOwnedJsonAdopting(cwd, asksPath, data, source);
  saveLastGood(cwd, asksPath,
    JSON.stringify({ ...data, items: settled("items"), carried: settled("carried") }, null, 2) + "\n");
}

/** The current valid file, read before a write/edit tool touches it. */
export function captureAsks(asksPath: string): string | undefined {
  const check = checkAsksFile(asksPath);
  return check.valid ? check.text : undefined;
}

function readIssueRecord(cwd: string, sessionId: string, issueId: string): any | undefined {
  const target = join(paths(cwd).issues, `${safeId(sessionId)}.${safeId(issueId)}.json`);
  if (!existsSync(target)) return undefined;
  try {
    const data = JSON.parse(readBytesNoFollow(target).toString("utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

function readSessionIssues(cwd: string, sessionId: string): any[] {
  const directory = paths(cwd).issues;
  const session = safeId(sessionId);
  let names: string[] = [];
  try { names = readdirSync(directory); } catch { return []; }
  const issues: any[] = [];
  for (const name of names) {
    if (!name.startsWith(session + ".i") || !name.endsWith(".json")) continue;
    try {
      const data = JSON.parse(readBytesNoFollow(join(directory, name)).toString("utf8"));
      if (data && typeof data === "object" && data.id) issues.push(data);
    } catch { /* skip unreadable */ }
  }
  issues.sort((a, b) => Number(/^i(\d+)$/.exec(a.id)?.[1] || 0) -
    Number(/^i(\d+)$/.exec(b.id)?.[1] || 0));
  return issues;
}

/** Build a valid asks file from the issue record, or a minimal skeleton when absent. */
export function reconstructAskFile(cwd: string, sessionId: string, issueId: string):
  { file: AskFile; text: string; source: "issue-record" | "skeleton" } {
  const session = safeId(sessionId);
  const id = safeId(issueId);
  const issue = readIssueRecord(cwd, session, id);
  if (!issue) {
    const file: AskFile = { version: 1, issue: id, prompt: "", title: "", items: [], carried: [] };
    return { file, text: JSON.stringify(file, null, 2) + "\n", source: "skeleton" };
  }
  const items = (Array.isArray(issue.items) ? issue.items : [])
    .filter((item: any) => item && !item.channel &&
      typeof item.ask === "string" && item.ask.trim())
    .map((item: any) => {
      const out: any = { ask: askCut(item.ask), status: String(item.status || "open") };
      if (item.fallback === true) out.fallback = true;
      if (typeof item.short === "string" && item.short.trim()) out.short = askCut(item.short);
      if (typeof item.proof === "string" && item.proof.trim()) out.proof = askCut(item.proof);
      if (typeof item.reason === "string" && item.reason.trim()) out.reason = askCut(item.reason);
      if (typeof item.waitingOn === "string" && item.waitingOn.trim()) out.waitingOn = askCut(item.waitingOn);
      copyQuote(out, item);
      if (typeof item.from === "string" && item.from.trim()) out.from = askCut(item.from);
      if (Array.isArray(item.kinds)) out.kinds = item.kinds.slice();
      if (Array.isArray(item.senses)) out.senses = item.senses.slice();
      if (typeof item.continues === "string" && item.continues.trim()) out.continues = item.continues;
      return tagRow(out);
    });
  let carried: any[] = [];
  try {
    const rows = carryChecklist({ sessionID: session, issues: readSessionIssues(cwd, session) } as any, { skip: id });
    carried = rows.map((row: any) => {
      const out: any = {
        issue: row.issue ?? null,
        ask: row.ask,
        ...(typeof row.short === "string" && row.short.trim() ? { short: askCut(row.short) } : {}),
        status: row.status ?? "open",
        ...(row.quote ? { quote: row.quote } : {}),
      };
      if (Array.isArray(row.kinds)) out.kinds = row.kinds.slice();
      if (Array.isArray(row.senses)) out.senses = row.senses.slice();
      return tagRow(out);
    });
  } catch {
    carried = [];
  }
  const fullNote = clipAskText(issue.askFull || issue.ask || "");
  const file: AskFile = {
    version: 1,
    issue: id,
    prompt: askCut(issue.ask || ""),
    ...(fullNote ? { promptFull: fullNote } : {}),
    title: askCut(issue.title || ""),
    items,
    carried,
  };
  return { file, text: JSON.stringify(file, null, 2) + "\n", source: "issue-record" };
}

export function recoverAsksFile(cwd: string, sessionId: string, issueId: string,
  options: { capturedText?: string; createMissing?: boolean } = {}): RecoveredAsks {
  const session = safeId(sessionId);
  const id = safeId(issueId);
  const path = asksPathFor(cwd, session, id);
  const check = checkAsksFile(path);
  if (check.exists && check.valid) {
    return { path, recovered: false, valid: true, exists: true, text: check.text!, file: check.file };
  }
  if (!check.exists && !options.createMissing) {
    return { path, recovered: false, valid: false, exists: false, error: "missing", text: "" };
  }
  let text: string | undefined;
  let source: RecoveredAsks["source"];
  if (options.capturedText && parseChecklistText(options.capturedText).file) {
    text = options.capturedText;
    source = "captured";
  }
  if (text === undefined) {
    const lastGood = readLastGood(cwd, path);
    if (lastGood) {
      text = lastGood.text;
      source = "last-good";
    }
  }
  if (text === undefined) {
    const rebuilt = reconstructAskFile(cwd, session, id);
    text = rebuilt.text;
    source = rebuilt.source;
  }
  const parsed = parseChecklistText(text);
  if (!parsed.file) {
    // Reconstruction should always be valid; fall back to the minimal skeleton defensively.
    const skeleton: AskFile = { version: 1, issue: id, prompt: "", title: "", items: [], carried: [] };
    text = JSON.stringify(skeleton, null, 2) + "\n";
    source = "skeleton";
  }
  writeOwnedTextAdopting(cwd, path, text,
    source === "captured" ? "pwf/plugin/asks-recovery.ts:restoreCaptured" :
      source === "last-good" ? "pwf/plugin/asks-recovery.ts:restoreLastGood" :
        "pwf/plugin/asks-recovery.ts:reconstruct");
  if (source !== "captured") saveLastGood(cwd, path, text);
  const finalCheck = checkAsksFile(path);
  return {
    path,
    recovered: true,
    valid: true,
    exists: true,
    error: check.error,
    source,
    text,
    file: finalCheck.file,
  };
}
