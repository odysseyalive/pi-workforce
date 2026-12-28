/** Current running activity: subagent spawn rows and advisory script sidecars. Host-package-free. */
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSlotsSidecar } from "./agent-slots.ts";
import { loadAllSessionLedgers } from "./issues.ts";

export interface ActivityCounts {
  runningSubagents: number;
  runningScripts: number;
  heavy: number;
  background: number;
  waitingHeavy: number;
}

function readState(file: string): any {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function pidNumber(value: unknown): number | undefined {
  const pid = typeof value === "number" ? value
    : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function pidAlive(value: unknown): boolean {
  const pid = pidNumber(value);
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

/** Field 22 of /proc/<pid>/stat, matching the sidecars' startTime sampler. */
function processStartTime(pid: number): number | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close < 0) return undefined;
    const tail = raw.slice(close + 2).trim().split(/\s+/);
    if (tail.length <= 19) return undefined;
    const value = Number(tail[19]);
    return Number.isInteger(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function backgroundAlive(job: any): boolean {
  const pid = pidNumber(job?.pid);
  if (pid === undefined || !pidAlive(pid)) return false;
  const current = processStartTime(pid);
  if (current === undefined) return false;
  if (job.startTime === undefined || job.startTime === null) return true;
  const expected = Number(job.startTime);
  return Number.isFinite(expected) && current === expected;
}

function subagentsDirectory(): string {
  return process.env.WORKFORCE_SUBAGENTS_DIR || join(tmpdir(), "workforce-subagents");
}

function machineRunningSubagents(cwd: string): number | undefined {
  if (!agentSlotsSidecar(cwd)) return undefined;
  try {
    const state = readState(join(subagentsDirectory(), "state.json"));
    if (!state || !Array.isArray(state.active)) return 0;
    return state.active.filter((slot: any) => {
      if (!slot || typeof slot !== "object") return false;
      const pid = pidNumber(slot.pid);
      if (pid === undefined || !pidAlive(pid)) return false;
      if (slot.startTime === undefined || slot.startTime === null) return true;
      const current = processStartTime(pid);
      if (current === undefined) return false;
      return Number(slot.startTime) === current;
    }).length;
  } catch {
    return 0;
  }
}

function runningSubagents(cwd: string): number {
  const machine = machineRunningSubagents(cwd);
  if (machine !== undefined) return machine;
  try {
    let count = 0;
    for (const ledger of loadAllSessionLedgers(cwd).values()) {
      const issues = Array.isArray(ledger?.issues) ? ledger.issues : [];
      for (const issue of issues) {
        const spawns = Array.isArray(issue?.spawns) ? issue.spawns : [];
        for (const spawn of spawns) {
          if (spawn && spawn.state === "running") count += 1;
        }
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function heavyDirectory(): string {
  return process.env.WORKFORCE_HEAVY_DIR || join(tmpdir(), "workforce-heavy");
}

function backgroundDirectory(): string {
  return process.env.WORKFORCE_BG_DIR || join(tmpdir(), "workforce-bg");
}

function activeHeavyTickets(session?: string): number {
  try {
    const state = readState(join(heavyDirectory(), "state.json"));
    const active = Array.isArray(state?.active) ? state.active : [];
    return active.filter((ticket: any) =>
      ticket && typeof ticket === "object" &&
      (ticket.state === undefined || ticket.state === "active") &&
      (!session || ticket.session === session) &&
      pidAlive(ticket.pid)).length;
  } catch {
    return 0;
  }
}

function waitingHeavyTickets(session?: string): number {
  try {
    const state = readState(join(heavyDirectory(), "state.json"));
    const queue = Array.isArray(state?.queue) ? state.queue : [];
    return queue.filter((ticket: any) =>
      ticket && typeof ticket === "object" &&
      (ticket.state === undefined || ticket.state === "queued") &&
      (!session || ticket.session === session) &&
      (pidNumber(ticket.pid) === undefined || pidAlive(ticket.pid))).length;
  } catch {
    return 0;
  }
}

function runningBackgroundJobs(session?: string): number {
  try {
    const state = readState(join(backgroundDirectory(), "state.json"));
    const jobs = Array.isArray(state?.jobs) ? state.jobs : [];
    return jobs.filter((job: any) =>
      job && typeof job === "object" && job.state === "running" &&
      (!session || job.session === session) && backgroundAlive(job)).length;
  } catch {
    return 0;
  }
}

export function activityCounts(cwd: string, session?: string): ActivityCounts {
  const ownSession = typeof session === "string" && session.length > 0 ? session : undefined;
  const heavy = activeHeavyTickets(ownSession);
  const background = runningBackgroundJobs(ownSession);
  return {
    runningSubagents: runningSubagents(cwd),
    runningScripts: heavy + background,
    heavy,
    background,
    waitingHeavy: waitingHeavyTickets(ownSession),
  };
}

export const countActivity = activityCounts;
