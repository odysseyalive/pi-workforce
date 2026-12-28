/** Automatic detached-process capture and wf-bg-watch integration. */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDir } from "./config.ts";
import { commandDigest, commandInvocations, deriveScriptDescription, describeScriptCommand, extractScriptDescription, isGenericBackgroundStartDescription, normalizeScriptCommand, retryArgsWithoutUnknownOptions } from "./heavy.ts";
import { reportDegrade } from "./report.ts";
import { normalizeAgentDescription } from "./short-text.ts";

const LIGHT_COMMANDS = new Set([
  "printf", "echo", "pwd", "true", "false", "test", "[", "[[", ":", "cd",
  "ls", "cat", "head", "tail", "grep", "rg", "find", "wc", "sort", "uniq",
  "cut", "sed", "awk", "tr", "tee", "mkdir", "rmdir", "rm", "cp", "mv",
  "touch", "chmod", "chown", "ln", "stat", "readlink", "realpath", "basename",
  "dirname", "date", "uname", "id", "whoami", "hostname", "which", "type",
  "command", "env", "printenv", "export", "unset", "set", "read", "jq", "git",
]);

/** True when any command-position invocation is not a known quick/light command. */
export function isLongScriptCommand(command: string): boolean {
  const invocations = commandInvocations(command);
  if (!invocations.length) return false;
  return invocations.some((invocation) => !LIGHT_COMMANDS.has(invocation.name));
}

export function backgroundGraceMs(): number {
  const raw = process.env.WORKFORCE_BG_GRACE_MS;
  if (raw === undefined || raw.trim() === "") return 5000;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return 5000;
  return Math.floor(value);
}

export function backgroundNotifyMs(): number {
  const raw = process.env.WORKFORCE_BG_NOTIFY_MS;
  if (raw === undefined || raw.trim() === "") return 1000;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 1000;
  return Math.floor(value);
}

export function stripBackgroundSuffix(command: string): string {
  return command.trimEnd().replace(/&\s*$/, "").trimEnd();
}

export function isBackgroundCommand(command: string): boolean {
  const trimmed = command.trim();
  return trimmed.endsWith("&") && !trimmed.endsWith("&&") && !trimmed.includes("PWF_BG_PID=");
}

function markerTokenSuffix(token: string): string {
  return `PWF_BG_TOKEN=${token}`;
}

export function wrapBackgroundCommand(command: string, token: string = createObservationToken()): string {
  const base = command.trimEnd().replace(/&\s*$/, "").trimEnd();
  const marker = `PWF_BG_PID=%s ${markerTokenSuffix(token)}`;
  return `${base} & child=$!; printf '\\n${marker}\\n' "$child"`;
}

export function extractBackgroundPid(text: string, token?: string): number | undefined {
  const source = String(text ?? "");
  if (token !== undefined) {
    return parseMarkerTail(source, token, { background: true, observed: false })?.pid;
  }
  const match = /PWF_BG_PID=(\d+)/.exec(source);
  return match ? Number(match[1]) : undefined;
}

export function extractBackgroundLog(text: string, token?: string): string | undefined {
  const source = String(text ?? "");
  if (token !== undefined) {
    return parseMarkerTail(source, token, { background: true, observed: false })?.logPath;
  }
  const match = /PWF_BG_LOG=([^\r\n]+?)(?: PWF_BG_TOKEN=\S+)?(?:\\n|[\r\n]|$)/.exec(source);
  return match ? match[1].trim() : undefined;
}

export interface MarkerTail {
  pid?: number;
  logPath?: string;
  observedPids: number[];
  rest: string;
}

export interface MarkerTailKinds {
  background?: boolean;
  observed?: boolean;
}

interface ParsedMarkerLine {
  kind: "pid" | "log" | "obs";
  pid?: number;
  logPath?: string;
}

function parseMarkerLine(line: string, token: string, kinds: MarkerTailKinds): ParsedMarkerLine | undefined {
  const text = line.replace(/\r$/, "").trim();
  if (!text) return undefined;
  if (kinds.background !== false) {
    const pidMatch = /^PWF_BG_PID=(\d+)\s+PWF_BG_TOKEN=(\S+)$/.exec(text);
    if (pidMatch) return pidMatch[2] === token ? { kind: "pid", pid: Number(pidMatch[1]) } : undefined;
    const logMatch = /^PWF_BG_LOG=(.*)\s+PWF_BG_TOKEN=(\S+)$/.exec(text);
    if (logMatch) return logMatch[2] === token ? { kind: "log", logPath: logMatch[1].trim() } : undefined;
  }
  if (kinds.observed !== false) {
    const obsMatch = /^PWF_OBS_JOB=(\d+)\s+PWF_JOB_TOKEN=(\S+)$/.exec(text);
    if (obsMatch) return obsMatch[2] === token ? { kind: "obs", pid: Number(obsMatch[1]) } : undefined;
  }
  return undefined;
}

/**
 * Parse marker lines only when they form the tail of one wrapped call's output and
 * every marker line carries that call's random token. Anything else stays untouched.
 */
export function parseMarkerTail(text: string, token: string, kinds: MarkerTailKinds = {}): MarkerTail | undefined {
  const source = String(text ?? "");
  if (!token) return undefined;
  const lines = source.split("\n");
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  if (end === 0) return undefined;
  const markers: ParsedMarkerLine[] = [];
  let start = end;
  let cursor = end;
  while (cursor > 0) {
    let candidate = cursor - 1;
    while (candidate >= 0 && lines[candidate].trim() === "") candidate--;
    if (candidate < 0) break;
    const marker = parseMarkerLine(lines[candidate], token, kinds);
    if (!marker) break;
    markers.unshift(marker);
    start = candidate;
    cursor = candidate;
  }
  if (!markers.length) return undefined;
  const tail: MarkerTail = { observedPids: [], rest: lines.slice(0, start).join("\n") };
  for (const marker of markers) {
    if (marker.kind === "pid" && marker.pid !== undefined) tail.pid = marker.pid;
    else if (marker.kind === "log" && marker.logPath !== undefined) tail.logPath = marker.logPath;
    else if (marker.kind === "obs" && marker.pid !== undefined && !tail.observedPids.includes(marker.pid)) {
      tail.observedPids.push(marker.pid);
    }
  }
  return tail;
}

export const OBSERVATION_TOKEN_ENV = "PWF_JOB_TOKEN";
export const OBSERVATION_JOB_MARKER = "PWF_OBS_JOB";

export function createObservationToken(): string {
  return randomBytes(12).toString("hex");
}

/**
 * Run the command in the current shell, tagged with a unique token so leftover
 * child processes can be found afterwards. The original command's output and
 * exit status are preserved; live shell jobs are also listed as marker lines.
 */
export function wrapObservedCommand(command: string, token: string): string {
  return `export ${OBSERVATION_TOKEN_ENV}=${quoteShellArg(token)}\n` +
    `${command}\n` +
    `__pwf_obs_ec=$?\n` +
    `for __pwf_obs_pid in $(jobs -p 2>/dev/null); do\n` +
    `  if kill -0 "$__pwf_obs_pid" 2>/dev/null; then printf '\\n${OBSERVATION_JOB_MARKER}=%s PWF_JOB_TOKEN=${token}\\n' "$__pwf_obs_pid"; fi\n` +
    `done\n` +
    `exit "$__pwf_obs_ec"`;
}

export function extractObservedJobPids(text: string, token?: string): number[] {
  const pids: number[] = [];
  const pattern = new RegExp(`^\\s*${OBSERVATION_JOB_MARKER}=(\\d+)(?:\\s+PWF_JOB_TOKEN=(\\S+))?\\s*$`, "gm");
  const source = String(text ?? "");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (token !== undefined && match[2] !== token) continue;
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

export function stripObservedJobMarkers(text: string, token?: string): string {
  const source = String(text ?? "");
  if (token !== undefined) {
    return parseMarkerTail(source, token, { background: false, observed: true })?.rest ?? source;
  }
  return source.replace(new RegExp(`\\n?${OBSERVATION_JOB_MARKER}=\\d+(?: PWF_JOB_TOKEN=\\S+)?\\n?`, "g"), "");
}

interface ProcSnapshot {
  pid: number;
  ppid: number;
  state: string;
}

function readProcSnapshot(pid: number): ProcSnapshot | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close < 0) return undefined;
    const tail = raw.slice(close + 2).trim().split(/\s+/);
    if (tail.length < 2) return undefined;
    const ppid = Number(tail[1]);
    if (!Number.isInteger(ppid)) return undefined;
    return { pid, ppid, state: tail[0] };
  } catch {
    return undefined;
  }
}

function procRunning(pid: number): boolean {
  const snapshot = readProcSnapshot(pid);
  return Boolean(snapshot && snapshot.state !== "Z" && snapshot.state !== "X");
}

function procHasObservationToken(pid: number, token: string): boolean {
  try {
    const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
    return (`\u0000${environ}\u0000`).includes(`\u0000${OBSERVATION_TOKEN_ENV}=${token}\u0000`);
  } catch {
    return false;
  }
}

function readProcCommand(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\u0000").filter((part) => part.length > 0).join(" ").trim();
  } catch {
    return "";
  }
}

function readProcLogPath(pid: number): string | undefined {
  for (const fd of ["1", "2"]) {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      if (!target.startsWith("/") || target.startsWith("/dev/") || target.endsWith(" (deleted)")) continue;
      if (statSync(target).isFile()) return target;
    } catch { /* descriptor may be gone or not a regular file */ }
  }
  return undefined;
}

export interface ObservedLeftoverProcess {
  pid: number;
  command: string;
  logPath?: string;
}

/**
 * Find live processes left by one observed command, using both the unique
 * environment token (covers subshell/orphan/nohup/setsid children) and direct
 * shell job pids. Only top-level processes are returned; descendants of an
 * already tracked pid belong to that job.
 */
export function detectObservedLeftovers(token: string,
  options: { excludePids?: number[]; markerPids?: number[] } = {}): ObservedLeftoverProcess[] {
  if (!token) return [];
  const exclude = new Set<number>();
  for (const value of options.excludePids ?? []) {
    if (Number.isInteger(value) && value > 0) exclude.add(value);
  }
  const snapshots = new Map<number, ProcSnapshot | undefined>();
  const snapshot = (pid: number): ProcSnapshot | undefined => {
    if (!snapshots.has(pid)) snapshots.set(pid, readProcSnapshot(pid));
    return snapshots.get(pid);
  };
  const candidates = new Set<number>();
  let entries: string[] = [];
  try { entries = readdirSync("/proc"); } catch { entries = []; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    const info = snapshot(pid);
    if (!info || info.state === "Z" || info.state === "X") continue;
    if (!procHasObservationToken(pid, token)) continue;
    candidates.add(pid);
  }
  const excluded = (pid: number): boolean => {
    if (exclude.has(pid)) return true;
    for (const blocked of exclude) {
      let current = pid;
      let guard = 0;
      while (current > 1 && guard++ < 128) {
        if (current === blocked) return true;
        const info = snapshot(current);
        if (!info || info.ppid <= 0) break;
        if (info.ppid === blocked) return true;
        current = info.ppid;
      }
    }
    return false;
  };
  const hasCandidateAncestor = (pid: number): boolean => {
    let current = pid;
    let guard = 0;
    while (guard++ < 128) {
      const info = snapshot(current);
      if (!info || info.ppid <= 1) return false;
      current = info.ppid;
      if (candidates.has(current)) return true;
    }
    return false;
  };
  const roots: number[] = [];
  const seen = new Set<number>();
  const addRoot = (pid: number) => {
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) return;
    if (excluded(pid) || !procRunning(pid)) return;
    seen.add(pid);
    roots.push(pid);
  };
  for (const pid of candidates) {
    if (excluded(pid) || hasCandidateAncestor(pid)) continue;
    addRoot(pid);
  }
  for (const pid of options.markerPids ?? []) {
    if (excluded(pid)) continue;
    if (candidates.has(pid) && hasCandidateAncestor(pid)) continue;
    addRoot(pid);
  }
  roots.sort((left, right) => left - right);
  return roots.map((pid) => {
    const command = readProcCommand(pid);
    const logPath = readProcLogPath(pid);
    return { pid, command, ...(logPath ? { logPath } : {}) };
  });
}

/**
 * Per-job description from its own process command. Multi-job calls always name
 * each row from its own process; a single job honors a specific explicit
 * description or first-line comment, while generic background-start wording
 * gives way to the process fallback.
 */
export function describeObservedJob(originalCommand: string, jobCommand: string, jobCount: number,
  preferredDescription?: string): string {
  const own = String(jobCommand ?? "").trim();
  if (jobCount > 1) {
    if (own) return describeScriptCommand(own);
    return deriveScriptDescription(originalCommand);
  }
  const preferred = normalizeAgentDescription(preferredDescription);
  if (preferred && !isGenericBackgroundStartDescription(preferred)) return preferred;
  const explicit = extractScriptDescription(originalCommand);
  if (explicit && !isGenericBackgroundStartDescription(explicit)) return explicit;
  if (own) return describeScriptCommand(own);
  return deriveScriptDescription(originalCommand);
}

/** Description for one tracked pid, using its own process command when several jobs share a call. */
export function describeProcessJob(pid: number, originalCommand: string,
  fallbackDescription: string, jobCount: number): string {
  const own = readProcCommand(pid);
  return describeObservedJob(originalCommand, own, jobCount, fallbackDescription);
}

function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function createBackgroundLogPath(label = "test"): string {
  const base = process.env.WORKFORCE_BG_DIR || join(tmpdir(), "workforce-bg");
  const logs = join(base, "logs");
  mkdirSync(logs, { recursive: true });
  const stamp = new Date().toISOString().replace(/[^0-9A-Za-z.-]/g, "-");
  const suffix = randomBytes(4).toString("hex");
  const path = join(logs, `${label}-${stamp}-${process.pid}-${suffix}.log`);
  writeFileSync(path, "");
  return path;
}

/** Auto-background a command immediately with output redirected to a log file. */
export function wrapAutoBackgroundCommand(command: string, logPath: string, token: string = createObservationToken()): string {
  const base = command.trim();
  const quotedLog = quoteShellArg(logPath);
  const statusPath = `${logPath}.status`;
  const quotedStatus = quoteShellArg(statusPath);
  const quotedTemp = quoteShellArg(`${statusPath}.tmp`);
  const marker = markerTokenSuffix(token);
  return `( ${base}\nec=$?; printf '%s\\n' "$ec" > ${quotedTemp} && mv ${quotedTemp} ${quotedStatus}; exit "$ec" ) > ${quotedLog} 2>&1 & child=$!; ` +
    `printf '\\nPWF_BG_PID=%s ${marker}\\nPWF_BG_LOG=%s ${marker}\\n' "$child" ${quotedLog}`;
}

/**
 * Run a command in the foreground for a short grace window, then let it continue detached
 * with a log file if it is still running. Quick commands keep their normal output and status.
 */
export function wrapGraceBackgroundCommand(command: string, logPath: string, graceMs: number, token: string = createObservationToken()): string {
  const base = command.trim();
  const quotedLog = quoteShellArg(logPath);
  const statusPath = `${logPath}.status`;
  const quotedStatus = quoteShellArg(statusPath);
  const quotedTemp = quoteShellArg(`${statusPath}.tmp`);
  const attempts = Math.max(1, Math.ceil(Math.max(0, graceMs) / 50) + 1);
  const marker = markerTokenSuffix(token);
  return `( ${base}\nec=$?; printf '%s\\n' "$ec" > ${quotedTemp} && mv ${quotedTemp} ${quotedStatus}; exit "$ec" ) > ${quotedLog} 2>&1 & child=$!; ` +
    `i=0; while [ ! -f ${quotedStatus} ] && [ "$i" -lt ${attempts} ]; do sleep 0.05; i=$((i+1)); done; ` +
    `if [ -f ${quotedStatus} ]; then wait "$child" 2>/dev/null; status=$(cat ${quotedStatus} 2>/dev/null || printf 1); rm -f ${quotedStatus}; cat ${quotedLog}; exit "\${status:-0}"; fi; ` +
    `printf '\\nPWF_BG_PID=%s ${marker}\\nPWF_BG_LOG=%s ${marker}\\n' "$child" ${quotedLog}`;
}

export interface HeavyBackgroundOptions {
  command: string;
  sidecar: string;
  logPath: string;
  session: string;
  digest: string;
  label?: string;
  description?: string;
  lane: "cpu" | "gpu";
  requestId: string;
  graceMs?: number;
  timeoutSeconds?: number;
  token?: string;
}

function shellRetryWithoutDescription(withDescription: string[], withoutDescription: string[]): string {
  const primary = withDescription.join(" ");
  const fallback = withoutDescription.join(" ");
  return `__pwf_desc_err=$(mktemp "\${TMPDIR:-/tmp}/pwf-desc.XXXXXX" 2>/dev/null || printf '/tmp/pwf-desc-%s' "$$"); ` +
    `{ ${primary}; } 2>"$__pwf_desc_err"; __pwf_desc_ec=$?; ` +
    `if [ "$__pwf_desc_ec" -eq 2 ] && grep -q 'unrecognized arguments:.*--description' "$__pwf_desc_err"; then ` +
    `rm -f "$__pwf_desc_err"; ${fallback}; ` +
    `else cat "$__pwf_desc_err" >&2; rm -f "$__pwf_desc_err"; (exit "$__pwf_desc_ec"); fi`;
}

/** Build the wf-heavy run invocation that waits for a slot and runs the command with output to the log. */
export function heavyRunCommand(options: HeavyBackgroundOptions): string {
  const quotedLog = quoteShellArg(options.logPath);
  const description = options.description || describeScriptCommand(options.command);
  const buildArgs = (includeDescription: boolean): string[] => {
    const args = [
      "python3", quoteShellArg(options.sidecar), "run",
      "--session", quoteShellArg(options.session),
      "--digest", quoteShellArg(options.digest),
      "--label", quoteShellArg(options.label ?? "test"),
    ];
    if (includeDescription) args.push("--description", quoteShellArg(description));
    args.push(
      "--lane", quoteShellArg(options.lane),
      "--log", quotedLog,
      "--request-id", quoteShellArg(options.requestId),
      "--command", quoteShellArg(options.command),
    );
    return args;
  };
  return shellRetryWithoutDescription(buildArgs(true), buildArgs(false));
}

/**
 * Run a heavy command through wf-heavy run in the foreground: the command itself waits for its
 * queue/GPU slot, captures output to the log, then cats the log and exits with the command status
 * (including wf-heavy exit 75 on an optional wait timeout). Never called from tool_call waiting.
 */
export function wrapHeavyForegroundCommand(options: HeavyBackgroundOptions): string {
  const timeoutSeconds = options.timeoutSeconds;
  const description = options.description || describeScriptCommand(options.command);
  const command = typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
    ? `timeout ${timeoutSeconds} /bin/sh -c ${quoteShellArg(options.command)}`
    : options.command;
  const run = heavyRunCommand({ ...options, command, description });
  const quotedLog = quoteShellArg(options.logPath);
  return `( ${run} >> ${quotedLog} 2>&1; ec=$?; cat ${quotedLog}; exit "$ec" )`;
}

/**
 * Keep explicit background semantics for a heavy command when auto-backgrounding is off:
 * detach the wf-heavy runner (no PWF_BG_PID/registration), so it queues on its own.
 */
export function wrapHeavyDetachedQueueCommand(options: HeavyBackgroundOptions): string {
  const run = heavyRunCommand(options);
  const quotedLog = quoteShellArg(options.logPath);
  return `( ${run} >> ${quotedLog} 2>&1 ) &`;
}

/**
 * Auto-background a heavy command through wf-heavy run so the wrapper waits for its queue/GPU slot.
 * With graceMs set, the heavy run is wrapped in the grace wrapper instead of detaching immediately.
 */
export function wrapHeavyBackgroundCommand(options: HeavyBackgroundOptions): string {
  const run = heavyRunCommand(options);
  const token = options.token ?? createObservationToken();
  if (options.graceMs !== undefined) {
    return wrapGraceBackgroundCommand(run, options.logPath, options.graceMs, token);
  }
  const quotedLog = quoteShellArg(options.logPath);
  const statusPath = `${options.logPath}.status`;
  const quotedStatus = quoteShellArg(statusPath);
  const quotedTemp = quoteShellArg(`${statusPath}.tmp`);
  const marker = markerTokenSuffix(token);
  return `( ${run}\nec=$?; printf '%s\\n' "$ec" > ${quotedTemp} && mv ${quotedTemp} ${quotedStatus}; exit "$ec" ) >> ${quotedLog} 2>&1 & child=$!; ` +
    `printf '\\nPWF_BG_PID=%s ${marker}\\nPWF_BG_LOG=%s ${marker}\\n' "$child" ${quotedLog}`;
}

export function backgroundSidecar(cwd: string): string | undefined {
  const candidates = [
    join(cwd, ".pi", "workforce", "bin", "wf-bg-watch"),
    join(agentDir(), "workforce", "bin", "wf-bg-watch"),
  ];
  return candidates.find((path) => existsSync(path));
}

export function registerBackgroundJob(cwd: string, session: string, pid: number, command: string,
  logPath?: string, description?: string, matchCommand?: string): string {
  const sidecar = backgroundSidecar(cwd);
  if (!sidecar) return "Workforce background watcher unavailable; continuing.";
  const normalized = normalizeScriptCommand(matchCommand ?? command);
  const digest = commandDigest(normalized);
  const label = `bash-${digest.slice(0, 10)}`;
  const scriptDescription = normalizeAgentDescription(description) || describeScriptCommand(command);
  let args = [sidecar, "add", "--pid", String(pid), "--session", session, "--label", label,
    "--description", scriptDescription, "--command", command, "--digest", digest];
  if (logPath) args.push("--log", logPath, "--exit-file", `${logPath}.status`);
  const removable = ["--description", "--command", "--digest"];
  try {
    let output: string | undefined;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        output = execFileSync("python3", args,
          { cwd, env: process.env, encoding: "utf8", timeout: 1500,
            stdio: ["ignore", "pipe", "pipe"] });
        break;
      } catch (error) {
        const retry = retryArgsWithoutUnknownOptions(args, error, removable);
        if (!retry) throw error;
        args = retry;
      }
    }
    if (output === undefined) throw new Error("wf-bg-watch add failed");
    const parsed = JSON.parse(output.trim().split("\n").pop() || "{}");
    const logPart = logPath ? ` (log ${logPath})` : "";
    return `tracked background pid ${pid} as ${parsed.job?.id ?? "unknown"}${logPart}`;
  } catch (error) {
    return `background watcher degraded: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export interface RunningScriptNotice {
  description: string;
  pid?: number;
  logPath?: string;
  label?: string;
}

/** Wording shown when a bash command is still running in the background. */
export function formatRunningScriptNotice(script: RunningScriptNotice): string {
  const description = normalizeAgentDescription(script.description) ||
    normalizeAgentDescription(script.label) || "A background script";
  const pidPart = script.pid !== undefined ? ` (pid ${script.pid})` : "";
  const logPart = script.logPath ? ` Log: ${script.logPath}` : " Log: not captured";
  return `${description}${pidPart} is still running in the background. It MUST NOT be started again; ` +
    `its result will arrive by itself when it ends.${logPart}`;
}

export interface BackgroundNotice {
  id?: string;
  timestamp?: string;
  job?: string;
  session?: string;
  message?: string;
  log?: string;
  exitCode?: number;
  tail?: string;
}

export interface BackgroundSample {
  notices: BackgroundNotice[];
  running: number;
  runningBySession?: Record<string, number>;
}

export function formatBackgroundNotice(notice: BackgroundNotice): string {
  let message = String(notice?.message ?? `Background job ended: ${notice?.job ?? "job"}`);
  const exitCode = notice?.exitCode;
  if (exitCode !== undefined && exitCode !== null && !/exit code/i.test(message)) {
    message += ` (exit code: ${exitCode})`;
  }
  const tail = typeof notice?.tail === "string" ? notice.tail : "";
  if (tail && !message.includes(tail)) {
    message += `\nLast output:\n${tail}`;
  }
  return message;
}

export function sampleBackgroundState(cwd: string): BackgroundSample {
  const sidecar = backgroundSidecar(cwd);
  if (!sidecar) return { notices: [], running: 0 };
  try {
    const output = execFileSync("python3", [sidecar, "sample"],
      { cwd, env: process.env, encoding: "utf8", timeout: 1500,
        stdio: ["ignore", "pipe", "pipe"] });
    const parsed = JSON.parse(output.trim().split("\n").pop() || "{}");
    return {
      notices: Array.isArray(parsed.notices) ? parsed.notices : [],
      running: Number(parsed.running ?? 0),
      runningBySession: parsed.runningBySession && typeof parsed.runningBySession === "object" ? parsed.runningBySession : undefined,
    };
  } catch (error) {
    reportDegrade({ cwd, where: "background_sample",
      message: `Workforce background sample degraded: ${error instanceof Error ? error.message : String(error)}` });
    return { notices: [], running: 0 };
  }
}

export function sampleBackground(cwd: string, session: string): string[] {
  return sampleBackgroundState(cwd).notices
    .filter((notice) => notice.session === session)
    .map((notice) => formatBackgroundNotice(notice));
}
