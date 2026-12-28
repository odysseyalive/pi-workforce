/** Automatic detached-process capture and wf-bg-watch integration. */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDir } from "./config.ts";
import { commandInvocations, describeScriptCommand } from "./heavy.ts";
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

export function wrapBackgroundCommand(command: string): string {
  const base = command.trimEnd().replace(/&\s*$/, "").trimEnd();
  return `${base} & child=$!; printf '\\nPWF_BG_PID=%s\\n' "$child"`;
}

export function extractBackgroundPid(text: string): number | undefined {
  const match = /PWF_BG_PID=(\d+)/.exec(text);
  return match ? Number(match[1]) : undefined;
}

export function extractBackgroundLog(text: string): string | undefined {
  const match = /PWF_BG_LOG=([^\r\n]+?)(?:\\n|[\r\n]|$)/.exec(text);
  return match ? match[1].trim() : undefined;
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
export function wrapAutoBackgroundCommand(command: string, logPath: string): string {
  const base = command.trim();
  const quotedLog = quoteShellArg(logPath);
  const statusPath = `${logPath}.status`;
  const quotedStatus = quoteShellArg(statusPath);
  const quotedTemp = quoteShellArg(`${statusPath}.tmp`);
  return `( ${base}\nec=$?; printf '%s\\n' "$ec" > ${quotedTemp} && mv ${quotedTemp} ${quotedStatus}; exit "$ec" ) > ${quotedLog} 2>&1 & child=$!; ` +
    `printf '\\nPWF_BG_PID=%s\\nPWF_BG_LOG=%s\\n' "$child" ${quotedLog}`;
}

/**
 * Run a command in the foreground for a short grace window, then let it continue detached
 * with a log file if it is still running. Quick commands keep their normal output and status.
 */
export function wrapGraceBackgroundCommand(command: string, logPath: string, graceMs: number): string {
  const base = command.trim();
  const quotedLog = quoteShellArg(logPath);
  const statusPath = `${logPath}.status`;
  const quotedStatus = quoteShellArg(statusPath);
  const quotedTemp = quoteShellArg(`${statusPath}.tmp`);
  const attempts = Math.max(1, Math.ceil(Math.max(0, graceMs) / 50) + 1);
  return `( ${base}\nec=$?; printf '%s\\n' "$ec" > ${quotedTemp} && mv ${quotedTemp} ${quotedStatus}; exit "$ec" ) > ${quotedLog} 2>&1 & child=$!; ` +
    `i=0; while [ ! -f ${quotedStatus} ] && [ "$i" -lt ${attempts} ]; do sleep 0.05; i=$((i+1)); done; ` +
    `if [ -f ${quotedStatus} ]; then wait "$child" 2>/dev/null; status=$(cat ${quotedStatus} 2>/dev/null || printf 1); rm -f ${quotedStatus}; cat ${quotedLog}; exit "\${status:-0}"; fi; ` +
    `printf '\\nPWF_BG_PID=%s\\nPWF_BG_LOG=%s\\n' "$child" ${quotedLog}`;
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
}

/** Build the wf-heavy run invocation that waits for a slot and runs the command with output to the log. */
export function heavyRunCommand(options: HeavyBackgroundOptions): string {
  const quotedLog = quoteShellArg(options.logPath);
  const description = options.description || describeScriptCommand(options.command);
  const args = [
    "python3", quoteShellArg(options.sidecar), "run",
    "--session", quoteShellArg(options.session),
    "--digest", quoteShellArg(options.digest),
    "--label", quoteShellArg(options.label ?? "test"),
    "--description", quoteShellArg(description),
    "--lane", quoteShellArg(options.lane),
    "--log", quotedLog,
    "--request-id", quoteShellArg(options.requestId),
    "--command", quoteShellArg(options.command),
  ];
  return args.join(" ");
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
  if (options.graceMs !== undefined) {
    return wrapGraceBackgroundCommand(run, options.logPath, options.graceMs);
  }
  const quotedLog = quoteShellArg(options.logPath);
  const statusPath = `${options.logPath}.status`;
  const quotedStatus = quoteShellArg(statusPath);
  const quotedTemp = quoteShellArg(`${statusPath}.tmp`);
  return `( ${run}\nec=$?; printf '%s\\n' "$ec" > ${quotedTemp} && mv ${quotedTemp} ${quotedStatus}; exit "$ec" ) >> ${quotedLog} 2>&1 & child=$!; ` +
    `printf '\\nPWF_BG_PID=%s\\nPWF_BG_LOG=%s\\n' "$child" ${quotedLog}`;
}

export function backgroundSidecar(cwd: string): string | undefined {
  const candidates = [
    join(cwd, ".pi", "workforce", "bin", "wf-bg-watch"),
    join(agentDir(), "workforce", "bin", "wf-bg-watch"),
  ];
  return candidates.find((path) => existsSync(path));
}

export function registerBackgroundJob(cwd: string, session: string, pid: number, command: string,
  logPath?: string, description?: string): string {
  const sidecar = backgroundSidecar(cwd);
  if (!sidecar) return "Workforce background watcher unavailable; continuing.";
  const label = `bash-${createHash("sha256").update(command).digest("hex").slice(0, 10)}`;
  const scriptDescription = normalizeAgentDescription(description) || describeScriptCommand(command);
  const args = [sidecar, "add", "--pid", String(pid), "--session", session, "--label", label,
    "--description", scriptDescription];
  if (logPath) args.push("--log", logPath, "--exit-file", `${logPath}.status`);
  try {
    const output = execFileSync("python3", args,
      { cwd, env: process.env, encoding: "utf8", timeout: 1500 });
    const parsed = JSON.parse(output.trim().split("\n").pop() || "{}");
    const logPart = logPath ? ` (log ${logPath})` : "";
    return `tracked background pid ${pid} as ${parsed.job?.id ?? "unknown"}${logPart}`;
  } catch (error) {
    return `background watcher degraded: ${error instanceof Error ? error.message : String(error)}`;
  }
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
    const output = execFileSync("python3", [sidecar, "sample"], { cwd, env: process.env, encoding: "utf8", timeout: 1500 });
    const parsed = JSON.parse(output.trim().split("\n").pop() || "{}");
    return {
      notices: Array.isArray(parsed.notices) ? parsed.notices : [],
      running: Number(parsed.running ?? 0),
      runningBySession: parsed.runningBySession && typeof parsed.runningBySession === "object" ? parsed.runningBySession : undefined,
    };
  } catch (error) {
    process.stderr.write(`Workforce background sample degraded: ${error instanceof Error ? error.message : String(error)}\n`);
    return { notices: [], running: 0 };
  }
}

export function sampleBackground(cwd: string, session: string): string[] {
  return sampleBackgroundState(cwd).notices
    .filter((notice) => notice.session === session)
    .map((notice) => formatBackgroundNotice(notice));
}
