/** Current running activity: subagent spawn rows and advisory script sidecars. Host-package-free. */
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSlotsSidecar } from "./agent-slots.ts";
import { commandDigest, describeScriptCommand, normalizeScriptCommand, scriptDescriptionFromStored } from "./heavy.ts";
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

export function pidAlive(value: unknown): boolean {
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
export function processStartTime(pid: number): number | undefined {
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

function startTimeNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** True only when a stored pid/startTime pair is complete and names a process that no longer runs:
 * the pid is dead, or its start time differs (the pid was reused). A row without both fields is not gone. */
export function savedProcessGone(pidValue: unknown, startTimeValue: unknown): boolean {
  const pid = pidNumber(pidValue);
  const expected = startTimeNumber(startTimeValue);
  if (pid === undefined || expected === undefined) return false;
  if (!pidAlive(pid)) return true;
  const current = processStartTime(pid);
  return current !== undefined && current !== expected;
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


interface ProcessEntry {
  pid: number;
  ppid: number;
  state: string;
  command: string;
}

function readProcessTable(): Map<number, ProcessEntry> {
  const table = new Map<number, ProcessEntry>();
  let entries: string[] = [];
  try { entries = readdirSync("/proc"); } catch { entries = []; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    let ppid = -1;
    let state = "";
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = raw.lastIndexOf(")");
      if (close < 0) continue;
      const tail = raw.slice(close + 2).trim().split(/\s+/);
      if (tail.length < 2) continue;
      state = tail[0];
      ppid = Number(tail[1]);
    } catch { continue; }
    if (!Number.isInteger(ppid)) continue;
    let command = "";
    try {
      command = readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .split("\u0000").filter((part) => part.length > 0).join(" ").trim();
    } catch { command = ""; }
    table.set(pid, { pid, ppid, state, command });
  }
  return table;
}

const SCRIPT_PROCESS_EXT = /\.(?:py|pyw|js|mjs|cjs|ts|mts|cts|rb|pl|php|lua|r|jl|sh|bash|zsh|dash|ksh|fish)(?:\s|$)/i;
const SHELL_PROCESS = /^(?:\/?(?:usr\/)?bin\/)?(?:bash|sh|zsh|dash|ksh|fish)$/;
const INTERPRETER_PROCESS = /^(?:python(?:\d+(?:\.\d+)*)?|node(?:js)?|ruby|perl|php|lua|Rscript)$/;

function isDescendantScriptCommand(command: string): boolean {
  const trimmed = String(command ?? "").trim();
  if (!trimmed) return false;
  const tokens = trimmed.split(/\s+/);
  const program = tokens[0] ?? "";
  if (SHELL_PROCESS.test(program) && tokens.includes("-c")) return false;
  if (SCRIPT_PROCESS_EXT.test(trimmed)) return true;
  if (INTERPRETER_PROCESS.test(program)) {
    const args = tokens.slice(1);
    if (args.some((arg) => /^-(?:c|e|m|p)(?:$|[^A-Za-z])/.test(arg))) return false;
    if (args.some((arg) => arg === "-c" || arg === "-e" || arg === "-m" || arg === "--eval" || arg === "--print")) return false;
    return args.some((arg) => !arg.startsWith("-"));
  }
  return false;
}

function descendantScriptRows(rootPid: number, rootId: string, explicitPids: Set<number>,
  elapsedSeconds: number): SessionScript[] {
  const table = readProcessTable();
  const byParent = new Map<number, ProcessEntry[]>();
  for (const entry of table.values()) {
    if (entry.ppid <= 0) continue;
    const list = byParent.get(entry.ppid);
    if (list) list.push(entry);
    else byParent.set(entry.ppid, [entry]);
  }
  const seen = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  const found: Array<{ pid: number; row: SessionScript }> = [];
  while (queue.length) {
    const parent = queue.shift() as number;
    for (const child of byParent.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child.pid);
      if (child.state === "Z" || child.state === "X") continue;
      if (explicitPids.has(child.pid)) continue;
      if (!isDescendantScriptCommand(child.command)) continue;
      found.push({
        pid: child.pid,
        row: {
          id: `${rootId}:${child.pid}`,
          description: describeScriptCommand(child.command),
          state: "running",
          elapsedSeconds,
          live: true,
        },
      });
    }
  }
  found.sort((left, right) => left.pid - right.pid);
  return found.map((entry) => entry.row);
}

function subagentsDirectory(): string {
  return process.env.WORKFORCE_SUBAGENTS_DIR || join(tmpdir(), "workforce-subagents");
}

function machineRunningSubagents(): number | undefined {
  if (!agentSlotsSidecar()) return undefined;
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
  const machine = machineRunningSubagents();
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

export interface SessionScript {
  id: string;
  description: string;
  state: "running" | "waiting-heavy";
  elapsedSeconds: number;
  live: boolean;
}

interface CollectedScript {
  row: SessionScript;
  kind: "heavy" | "background";
  record: any;
}

function scriptElapsedSeconds(record: any): number {
  let startedMs: number | undefined;
  const startedAt = Number(record?.startedAt);
  if (Number.isFinite(startedAt) && startedAt > 0) startedMs = startedAt;
  else if (typeof record?.started === "number" && Number.isFinite(record.started)) startedMs = record.started;
  else if (typeof record?.started === "string" && record.started) {
    const parsed = Date.parse(record.started);
    if (Number.isFinite(parsed)) startedMs = parsed;
  }
  if (startedMs === undefined) return 0;
  return Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
}

function scriptId(record: any, prefix: string): string {
  const id = record?.id;
  if (typeof id === "string" && id) return id;
  const pid = pidNumber(record?.pid);
  return pid !== undefined ? `${prefix}-${pid}` : prefix;
}

function collectSessionScripts(cwd: string, session?: string): CollectedScript[] {
  const ownSession = typeof session === "string" && session.length > 0 ? session : undefined;
  const collected: CollectedScript[] = [];
  try {
    const bgState = readState(join(backgroundDirectory(), "state.json"));
    const jobs = Array.isArray(bgState?.jobs) ? bgState.jobs : [];
    for (const job of jobs) {
      if (!job || typeof job !== "object" || job.state !== "running") continue;
      if (ownSession && job.session !== ownSession) continue;
      if (!backgroundAlive(job)) continue;
      collected.push({
        kind: "background",
        record: job,
        row: {
          id: scriptId(job, "job"),
          description: scriptDescriptionFromStored(job),
          state: "running",
          elapsedSeconds: scriptElapsedSeconds(job),
          live: true,
        },
      });
    }
  } catch { /* missing or malformed background state means no scripts */ }
  try {
    const heavyState = readState(join(heavyDirectory(), "state.json"));
    const active = Array.isArray(heavyState?.active) ? heavyState.active : [];
    for (const ticket of active) {
      if (!ticket || typeof ticket !== "object") continue;
      if (!(ticket.state === undefined || ticket.state === "active")) continue;
      if (ownSession && ticket.session !== ownSession) continue;
      if (!pidAlive(ticket.pid)) continue;
      collected.push({
        kind: "heavy",
        record: ticket,
        row: {
          id: scriptId(ticket, "heavy"),
          description: scriptDescriptionFromStored(ticket),
          state: "running",
          elapsedSeconds: scriptElapsedSeconds(ticket),
          live: true,
        },
      });
    }
    const queue = Array.isArray(heavyState?.queue) ? heavyState.queue : [];
    for (const ticket of queue) {
      if (!ticket || typeof ticket !== "object") continue;
      if (!(ticket.state === undefined || ticket.state === "queued")) continue;
      if (ownSession && ticket.session !== ownSession) continue;
      const queuedPid = pidNumber(ticket.pid);
      if (queuedPid !== undefined && !pidAlive(queuedPid)) continue;
      collected.push({
        kind: "heavy",
        record: ticket,
        row: {
          id: scriptId(ticket, "heavy"),
          description: scriptDescriptionFromStored(ticket),
          state: "waiting-heavy",
          elapsedSeconds: scriptElapsedSeconds(ticket),
          live: true,
        },
      });
    }
  } catch { /* missing or malformed heavy state means no scripts */ }
  const explicitPids = new Set<number>();
  for (const entry of collected) {
    const pid = pidNumber(entry.record?.pid);
    if (pid !== undefined) explicitPids.add(pid);
  }
  const expanded: CollectedScript[] = [];
  for (const entry of collected) {
    if (entry.kind === "background" && entry.row.state === "running") {
      const rootPid = pidNumber(entry.record?.pid);
      if (rootPid !== undefined) {
        const children = descendantScriptRows(rootPid, entry.row.id, explicitPids, entry.row.elapsedSeconds);
        if (children.length) {
          for (const row of children) expanded.push({ ...entry, row });
          continue;
        }
      }
    }
    expanded.push(entry);
  }
  return expanded;
}

export function listSessionScripts(cwd: string, session?: string): SessionScript[] {
  return collectSessionScripts(cwd, session).map((entry) => entry.row);
}

export interface RunningScriptMatch extends SessionScript {
  kind: "heavy" | "background";
  pid?: number;
  log?: string;
}

/** Find a live script in this session whose command/digest matches the same command. */
export function findRunningScriptCommand(cwd: string, session: string, command: string): RunningScriptMatch | undefined {
  const normalized = normalizeScriptCommand(command);
  if (!normalized) return undefined;
  const digests = new Set([
    commandDigest(command),
    commandDigest(command.trim()),
    commandDigest(normalized),
  ]);
  const shortHashes = new Set([...digests].map((digest) => digest.slice(0, 10)));
  for (const entry of collectSessionScripts(cwd, session)) {
    const record = entry.record;
    const storedCommand = typeof record?.command === "string" ? normalizeScriptCommand(record.command) : "";
    if (storedCommand && storedCommand === normalized) {
      return {
        ...entry.row, kind: entry.kind,
        ...(pidNumber(record.pid) !== undefined ? { pid: pidNumber(record.pid) } : {}),
        ...(typeof record.log === "string" ? { log: record.log } : {}),
      };
    }
    const storedDigest = typeof record?.digest === "string" ? record.digest : "";
    if (storedDigest && digests.has(storedDigest)) {
      return {
        ...entry.row, kind: entry.kind,
        ...(pidNumber(record.pid) !== undefined ? { pid: pidNumber(record.pid) } : {}),
        ...(typeof record.log === "string" ? { log: record.log } : {}),
      };
    }
    const label = typeof record?.label === "string" ? record.label : "";
    const labelHash = /^bash-([0-9a-f]{6,})$/i.exec(label);
    if (labelHash && shortHashes.has(labelHash[1].slice(0, 10))) {
      return {
        ...entry.row, kind: entry.kind,
        ...(pidNumber(record.pid) !== undefined ? { pid: pidNumber(record.pid) } : {}),
        ...(typeof record.log === "string" ? { log: record.log } : {}),
      };
    }
  }
  return undefined;
}

export function activityCounts(cwd: string, session?: string): ActivityCounts {
  const ownSession = typeof session === "string" && session.length > 0 ? session : undefined;
  const scripts = collectSessionScripts(cwd, ownSession);
  const heavy = scripts.filter((entry) => entry.kind === "heavy" && entry.row.state === "running").length;
  const background = scripts.filter((entry) => entry.kind === "background").length;
  const waitingHeavy = scripts.filter((entry) => entry.kind === "heavy" && entry.row.state === "waiting-heavy").length;
  return {
    runningSubagents: runningSubagents(cwd),
    runningScripts: scripts.length,
    heavy,
    background,
    waitingHeavy,
  };
}

export const countActivity = activityCounts;
