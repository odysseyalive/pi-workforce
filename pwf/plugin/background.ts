/** Automatic detached-process capture and wf-bg-watch integration. */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDir } from "./config.ts";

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
  const match = /PWF_BG_LOG=([^\r\n]+)/.exec(text);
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

/** Auto-background a non-heavy test command with output redirected to a log file. */
export function wrapAutoBackgroundCommand(command: string, logPath: string): string {
  const base = command.trim();
  const quotedLog = quoteShellArg(logPath);
  return `( ${base} ) > ${quotedLog} 2>&1 & child=$!; printf '\\nPWF_BG_PID=%s\\nPWF_BG_LOG=%s\\n' "$child" ${quotedLog}`;
}

export interface HeavyBackgroundOptions {
  command: string;
  sidecar: string;
  logPath: string;
  session: string;
  digest: string;
  label?: string;
  lane: "cpu" | "gpu";
  requestId: string;
}

/** Auto-background a heavy test command through wf-heavy run so the wrapper waits for its queue/GPU slot. */
export function wrapHeavyBackgroundCommand(options: HeavyBackgroundOptions): string {
  const quotedLog = quoteShellArg(options.logPath);
  const args = [
    "python3", quoteShellArg(options.sidecar), "run",
    "--session", quoteShellArg(options.session),
    "--digest", quoteShellArg(options.digest),
    "--label", quoteShellArg(options.label ?? "test"),
    "--lane", quoteShellArg(options.lane),
    "--log", quotedLog,
    "--request-id", quoteShellArg(options.requestId),
    "--command", quoteShellArg(options.command),
  ];
  return `${args.join(" ")} >> ${quotedLog} 2>&1 & child=$!; printf '\\nPWF_BG_PID=%s\\nPWF_BG_LOG=%s\\n' "$child" ${quotedLog}`;
}

export function backgroundSidecar(cwd: string): string | undefined {
  const candidates = [
    join(cwd, ".pi", "workforce", "bin", "wf-bg-watch"),
    join(agentDir(), "workforce", "bin", "wf-bg-watch"),
  ];
  return candidates.find((path) => existsSync(path));
}

export function registerBackgroundJob(cwd: string, session: string, pid: number, command: string, logPath?: string): string {
  const sidecar = backgroundSidecar(cwd);
  if (!sidecar) return "Workforce background watcher unavailable; continuing.";
  const label = `bash-${createHash("sha256").update(command).digest("hex").slice(0, 10)}`;
  const args = [sidecar, "add", "--pid", String(pid), "--session", session, "--label", label];
  if (logPath) args.push("--log", logPath);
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

export function sampleBackground(cwd: string, session: string): string[] {
  const sidecar = backgroundSidecar(cwd);
  if (!sidecar) return [];
  try {
    const output = execFileSync("python3", [sidecar, "sample"], { cwd, env: process.env, encoding: "utf8", timeout: 1500 });
    const parsed = JSON.parse(output.trim().split("\n").pop() || "{}");
    return (parsed.notices ?? []).filter((notice: any) => notice.session === session).map((notice: any) => notice.message);
  } catch (error) {
    process.stderr.write(`Workforce background sample degraded: ${error instanceof Error ? error.message : String(error)}\n`);
    return [];
  }
}
