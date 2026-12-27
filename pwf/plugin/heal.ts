/** Job-folder handoff discovery, ported from opencode-workforce heal.js with Pi paths. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export function jobState(text: string): string {
  const match = /^handoff:[ \t]*(\S+)/m.exec(String(text || ""));
  return match ? match[1].trim().toLowerCase() : "";
}

export function jobClosed(text: string): boolean {
  return jobState(text) === "closed";
}

export interface JobRow { name: string; at: number; state: string }

export function jobRows(list: string[], read: (name: string) => string | null,
  mtime: (name: string) => number, max = 5): { rows: JobRow[]; handoff: JobRow | null } {
  const rows: JobRow[] = [];
  for (const name of list || []) {
    const text = read(name);
    if (text === null || text === undefined) continue;
    if (jobClosed(text)) continue;
    rows.push({ name, at: Number(mtime(name)) || 0, state: jobState(text) });
  }
  rows.sort((a, b) => b.at - a.at);
  const cap = Number(max) > 0 ? Number(max) : 5;
  const kept = rows.slice(0, cap);
  const handoff = kept.find((row) => row.state === "open") || null;
  return { rows: kept, handoff };
}

export function jobNote(rows: JobRow[], handoff: JobRow | null): string {
  if (!Array.isArray(rows) || !rows.length) return "";
  const names = rows.map((row) => row.name + " (" +
    new Date(row.at).toISOString().slice(0, 10) + ")");
  return "Job folders in this project, newest first: " + names.join(", ") +
    ". Read one before resuming its work; none is deleted by this line." +
    (handoff ? " The newest handoff not yet picked up is " + handoff.name + "." : "");
}

export function discoverJobs(cwd: string, max = 5): { rows: JobRow[]; handoff: JobRow | null; note: string } {
  const jobs = join(cwd, ".pi", "workforce", "jobs");
  let names: string[] = [];
  try { names = readdirSync(jobs).filter((name) => name.startsWith("handoff-")); } catch { return { rows: [], handoff: null, note: "" }; }
  const read = (name: string): string | null => {
    try {
      const path = join(jobs, name, "JOB.md");
      if (!existsSync(path)) return null;
      return readFileSync(path, "utf8");
    } catch { return null; }
  };
  const mtime = (name: string): number => {
    try { return statSync(join(jobs, name)).mtimeMs; } catch { return 0; }
  };
  const result = jobRows(names, read, mtime, max);
  return { ...result, note: jobNote(result.rows, result.handoff) };
}
