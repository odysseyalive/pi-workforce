/** Small visible Stop lines for the Work list/journal layer. */
export interface StopEvidenceRow { name?: string; input?: any; [key: string]: unknown }

const READ_TOOLS = new Set(["read", "grep", "glob", "find", "ls"]);

export function groundingLine(evidence: StopEvidenceRow[]): string {
  const rows = (Array.isArray(evidence) ? evidence : []).filter((row) =>
    row && READ_TOOLS.has(String(row.name || "").toLowerCase()));
  if (!rows.length) {
    return "Stop says: GROUNDING 0 reads this turn — answering from context already in hand.";
  }
  const targets = new Set<string>();
  for (const row of rows) {
    const input = row.input && typeof row.input === "object" ? row.input : {};
    const target = input.path ?? input.file_path ?? input.pattern ?? input.command ?? input;
    try { targets.add(typeof target === "string" ? target : JSON.stringify(target)); }
    catch { targets.add(String(target)); }
  }
  return "Stop says: GROUNDING " + rows.length + " reads · " + targets.size + " distinct";
}
