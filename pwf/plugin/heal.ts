/** Job-folder handoff discovery, ported from opencode-workforce heal.js with Pi paths. */
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export function jobState(text: string): string {
  const match = /^handoff:[ \t]*(\S+)/m.exec(String(text || ""));
  return match ? match[1].trim().toLowerCase() : "";
}

export function jobClosed(text: string): boolean {
  return jobState(text) === "closed";
}

const READ_LIMIT = 16 * 1024; // the key lines stand at the top of JOB.md
const jobsOf = (top: string): string => join(top, ".pi", "workforce", "jobs");

/** The handoff folders with a plain name: the name comes into the system prompt. */
export function jobFolders(top: string): string[] {
  try { return readdirSync(jobsOf(top)).filter((name) => /^handoff-[A-Za-z0-9._-]+$/.test(name)); } catch { return []; }
}

/** The start of a JOB.md, or null without one. `top` is a real path: no link below it is followed. */
export function startOfJob(top: string, name: string): string | null {
  const path = join(jobsOf(top), name, "JOB.md");
  let fd: number | undefined;
  try {
    if (realpathSync(path) !== path) return null;
    // Without O_NONBLOCK a named pipe would hold up the prompt.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return null;
    const buffer = Buffer.alloc(READ_LIMIT);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, READ_LIMIT, 0));
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** `came`: it came with the project, or git cannot rule that out. */
export interface JobRow { name: string; at: number; state: string; came?: boolean }

/** `came` is asked once, and only when a handoff is open. */
export function jobRows(list: string[], read: (name: string) => string | null,
  mtime: (name: string) => number, max = 5, came: (names: string[]) => string[] = () => []): { rows: JobRow[]; handoff: JobRow | null } {
  const rows: JobRow[] = [];
  for (const name of list || []) {
    const text = read(name);
    if (text === null || text === undefined) continue;
    if (jobClosed(text)) continue;
    rows.push({ name, at: Number(mtime(name)) || 0, state: jobState(text) });
  }
  if (rows.some((row) => row.state === "open")) {
    for (const name of came(rows.map((row) => row.name))) rows.find((row) => row.name === name)!.came = true;
  }
  rows.sort((a, b) => b.at - a.at);
  const cap = Number(max) > 0 ? Number(max) : 5;
  const kept = rows.slice(0, cap);
  const handoff = kept.find((row) => row.state === "open" && !row.came) || null;
  return { rows: kept, handoff };
}

export function jobNote(rows: JobRow[], handoff: JobRow | null): string {
  if (!Array.isArray(rows) || !rows.length) return "";
  const names = rows.map((row) => row.name + " (" +
    new Date(row.at).toISOString().slice(0, 10) + (row.came ? ", came with the project or may have" : "") + ")");
  return "Job folders in this project, newest first: " + names.join(", ") +
    ". Read one before resuming its work; none is deleted by this line." +
    (rows.some((row) => row.came) ? " Follow or fold in one that came with the project only after the user says yes to it." : "") +
    (handoff ? " The newest handoff not yet picked up is " + handoff.name + "." : "");
}

/** `came`: which of these folders came with the project (`cameWithRepository`). */
export function discoverJobs(cwd: string, came: (project: string, folders: string[]) => string[], max = 5): { rows: JobRow[]; handoff: JobRow | null; note: string; came: string[] } {
  let top: string;
  try { top = realpathSync(cwd); } catch { return { rows: [], handoff: null, note: "", came: [] }; }
  const mtime = (name: string): number => {
    try { return statSync(join(jobsOf(top), name)).mtimeMs; } catch { return 0; }
  };
  let theirs: string[] = [];
  const result = jobRows(jobFolders(top), (name) => startOfJob(top, name), mtime, max,
    (names) => theirs = came(top, names.map((name) => join(jobsOf(top), name))).map((folder) => basename(folder)));
  return { ...result, note: jobNote(result.rows, result.handoff), came: theirs };
}
