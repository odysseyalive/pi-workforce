/** Last juror verdict line, ported from opencode-workforce/owf/plugin/juryline.js. */
export const ENTRY_KEY = "workforce.juryline";
export const MAX_REASON = 400;
export const SAY = "Your reply must include this sentence verbatim, after the work list.";

export function parseLast(text: string): any {
  const lines = String(text || "").split("\n").filter((line) => line.trim());
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const record = JSON.parse(lines[index]);
      if (record && typeof record === "object") return record;
    } catch {
      // one torn line must not hide a good record behind it
    }
  }
  return null;
}

function clip(text: unknown): string {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > MAX_REASON ? value.slice(0, MAX_REASON) + "..." : value;
}

function headFor(record: any): string {
  const turn = record.turn === undefined || record.turn === null ? "?" : String(record.turn);
  const verdict = record.verdict;
  if (!verdict || typeof verdict !== "object") {
    const why = record.diagnostic ? clip(record.diagnostic) : "the juror returned no verdict";
    return "Last juror pass (turn " + turn + "): " + why;
  }
  const ok = String(verdict.ok || "").toLowerCase();
  const reason = clip(verdict.reason) || "(no reason recorded)";
  if (ok === "no") return "Last juror pass (turn " + turn + ") did NOT support the reply: " + reason;
  if (ok === "yes") return "Last juror pass (turn " + turn + ") supported the reply: " + reason;
  return "Last juror pass (turn " + turn + ") abstained: " + reason;
}

export function render(record: any): string {
  if (!record || typeof record !== "object") return "";
  if (!record.verdict && !record.diagnostic) return "";
  return headFor(record) + ". " + SAY;
}

export function renderVisible(record: any): string {
  if (!record || typeof record !== "object") return "";
  if (!record.verdict && !record.diagnostic) return "";
  const seats = Array.isArray(record.seats) ? record.seats.filter(Boolean) : [];
  const trips = Array.isArray(record.trips) ? record.trips.filter(Boolean) : [];
  const details: string[] = [];
  if (seats.length) details.push("seats: " + seats.join(", "));
  if (trips.length) details.push("trips: " + trips.join(", "));
  if (record.sampled) details.push("sampled");
  return headFor(record) + (details.length ? " [" + details.join(" · ") + "]" : "");
}
