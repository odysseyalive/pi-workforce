/** Small visible Stop lines for the Work list/journal layer. */
export interface StopEvidenceRow { name?: string; input?: any; output?: any; [key: string]: unknown }

const READ_TOOLS = new Set(["read", "grep", "glob", "find", "ls"]);
const CODEMODE_TOOLS = new Set(["codemode", "code_mode", "code-mode"]);
const FETCH_NAME = /(?:^|[^a-z0-9])(?:web[_-]?fetch|fetch)(?:$|[^a-z0-9])/i;
const CODEMODE_READ_TOOL = new RegExp([
  String.raw`mcp__e2e[_-]?proof[_-]?mcp__[A-Za-z0-9_-]+`,
  String.raw`mcp__[A-Za-z0-9_-]+__(?:web[_-]?fetch|fetch)`,
  String.raw`e2e[_-]?proof[_-]?mcp__[A-Za-z0-9_-]+`,
  String.raw`e2e[_-]?proof[_-]?mcp\.[A-Za-z0-9_-]+`,
  String.raw`e2e[_-]?proof[_-]?mcp\s+[A-Za-z0-9]+[_-][A-Za-z0-9_-]*`,
  String.raw`(?<![A-Za-z0-9_])web[_-]?fetch(?![A-Za-z0-9_])`,
  String.raw`(?<![A-Za-z0-9_])fetch(?![A-Za-z0-9_])`,
].join("|"), "gi");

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

function codemodeTargets(value: unknown): string[] {
  const texts: string[] = [];
  const seen = new Set<string>();
  for (const text of stringLeaves(value)) {
    if (seen.has(text)) continue;
    seen.add(text);
    texts.push(text);
  }
  const targets: string[] = [];
  for (const text of texts) {
    const matches = [...text.matchAll(CODEMODE_READ_TOOL)];
    for (let index = 0; index < matches.length; index += 1) {
      const match = matches[index];
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const nextStart = index + 1 < matches.length ? (matches[index + 1].index ?? text.length) : text.length;
      const previousEnd = index > 0
        ? (matches[index - 1].index ?? 0) + matches[index - 1][0].length
        : Math.max(0, start - 200);
      const after = text.slice(end, Math.min(nextStart, end + 500));
      const before = text.slice(previousEnd, start);
      const target = extractUrl(after) ?? extractUrlProperty(after)
        ?? extractUrl(before) ?? extractUrlProperty(before)
        ?? match[0].toLowerCase();
      targets.push(target);
    }
  }
  return targets;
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
    let found: string[];
    if (READ_TOOLS.has(name)) found = [readTarget(row)];
    else if (FETCH_NAME.test(name)) found = [fetchTarget(row)];
    else if (CODEMODE_TOOLS.has(name)) {
      found = codemodeTargets(row.input);
      if (!found.length) found = codemodeTargets(row.output);
    } else continue;
    if (!found.length) continue;
    reads += found.length;
    for (const target of found) targets.add(target);
  }
  if (!reads) {
    return "Stop says: GROUNDING 0 reads this turn — answering from context already in hand.";
  }
  return "Stop says: GROUNDING " + reads + " reads · " + targets.size + " distinct";
}
