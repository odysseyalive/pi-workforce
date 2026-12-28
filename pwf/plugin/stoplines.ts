/** Small visible Stop lines for the Work list/journal layer. */
import { isCodemodeToolName, toolSources } from "./classify.ts";

export interface StopEvidenceRow { name?: string; input?: any; output?: any; [key: string]: unknown }

const GROUNDING_SOURCES = new Set(["read", "search", "web_fetch", "web_search"]);

function stringifyTarget(target: unknown): string {
  if (typeof target === "string") return target;
  try { return JSON.stringify(target) ?? String(target); }
  catch { return String(target); }
}

function extractUrl(value: string): string | undefined {
  const match = value.match(/https?:\\?\/\\?\/[^\s"'`<>\])},]+/i);
  if (!match) return undefined;
  return match[0].replace(/\\\//g, "/").replace(/[.;,]+$/, "");
}

function extractUrlProperty(value: string): string | undefined {
  const match = value.match(/\b(?:url|uri|href)\s*[:=]\s*["'`]([^"'`\r\n]+)["'`]/i);
  return match ? match[1] : undefined;
}

function stringLeaves(value: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof value === "string") {
    if (value) out.push(value);
    return out;
  }
  if (!value || typeof value !== "object") return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) stringLeaves(item, out, seen);
    return out;
  }
  for (const item of Object.values(value)) stringLeaves(item, out, seen);
  return out;
}

function readTarget(row: StopEvidenceRow): string {
  const input = row.input && typeof row.input === "object" ? row.input : {};
  const target = input.path ?? input.file_path ?? input.pattern ?? input.command ?? input;
  return stringifyTarget(target);
}

function fetchTarget(row: StopEvidenceRow): string {
  const input = row.input;
  if (typeof input === "string") return extractUrl(input) ?? input;
  if (input && typeof input === "object") {
    const target = input.url ?? input.uri ?? input.href ?? input.page_url
      ?? input.path ?? input.file_path ?? input.pattern ?? input.command ?? input;
    return stringifyTarget(target);
  }
  const output = stringLeaves(row.output).join("\n");
  return extractUrl(output) ?? extractUrlProperty(output) ?? String(row.name || "fetch").toLowerCase();
}

export function groundingLine(evidence: StopEvidenceRow[]): string {
  const rows = (Array.isArray(evidence) ? evidence : [])
    .filter((row) => row && typeof row === "object");
  if (!rows.length) {
    return "Stop says: GROUNDING 0 reads this turn — answering from context already in hand.";
  }
  const targets = new Set<string>();
  let reads = 0;
  for (const row of rows) {
    const name = String(row.name || "").toLowerCase();
    let found = toolSources(row.name || "", row.input)
      .filter((source) => GROUNDING_SOURCES.has(source.source));
    if (!found.length && isCodemodeToolName(name)) {
      found = toolSources(row.name || "", { output: row.output })
        .filter((source) => GROUNDING_SOURCES.has(source.source));
    }
    for (const source of found) {
      const target = source.target
        ?? (source.source === "web_fetch" || source.source === "web_search" ? fetchTarget(row) : readTarget(row));
      reads += 1;
      targets.add(target);
    }
  }
  if (!reads) {
    return "Stop says: GROUNDING 0 reads this turn — answering from context already in hand.";
  }
  return "Stop says: GROUNDING " + reads + " reads · " + targets.size + " distinct";
}
