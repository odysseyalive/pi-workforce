/** Visible turn widening line, ported from opencode-workforce/owf/plugin/widenline.js. */
export const ENTRY_KEY = "workforce.widen";
export const SAY = "Say this line in the block after the work list.";

export interface WidenRecord {
  at?: string;
  turn?: number | string | null;
  kinds?: string[];
  needed?: string[];
  missing?: string[];
  sampled?: boolean;
  asks?: string | null;
}

export function describe(record: WidenRecord | null | undefined): string {
  const source = record || {};
  const kinds = Array.isArray(source.kinds) ? source.kinds.filter(Boolean) : [];
  const needed = Array.isArray(source.needed) ? source.needed.filter(Boolean) : [];
  const missing = Array.isArray(source.missing) ? source.missing.filter(Boolean) : [];
  const subject = kinds.length ? kinds.slice(0, 2).join(" + ") : "";
  const parts = [subject ? subject + " claim" : "claim"];
  if (!needed.length) {
    parts.push("no channel required");
  } else {
    parts.push("needed " + needed.join("/"));
    const opened = needed.filter((sense) => missing.indexOf(sense) === -1);
    if (missing.length) {
      parts.push("NOT opened: " + missing.join("/"));
      if (opened.length) parts.push("opened: " + opened.join("/"));
    } else {
      parts.push("opened");
    }
  }
  if (source.sampled) parts.push("sampled for audit");
  return parts.join(" · ");
}

export function render(record: WidenRecord | null | undefined): string {
  if (!record || typeof record !== "object") return "";
  const turn = record.turn === undefined || record.turn === null ? "?" : String(record.turn);
  const lines: string[] = [];
  if (record.kinds || record.needed) {
    lines.push("Widen (turn " + turn + "): " + describe(record) + ". " + SAY);
  }
  if (record.asks) lines.push(String(record.asks));
  return lines.join("\n");
}

/** The direct transcript line shown after a turn, matching the Claude Stop says form. */
export function renderStop(record: WidenRecord | null | undefined): string {
  if (!record || typeof record !== "object") return "";
  const lines = ["Stop says: WIDEN " + describe(record)];
  if (record.asks) lines.push(String(record.asks));
  return lines.join("\n");
}
