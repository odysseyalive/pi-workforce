/** Automatic detached-process capture and wf-bg-watch integration. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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

export function backgroundSidecar(cwd: string): string | undefined {
  const candidates = [
    join(cwd, ".pi", "workforce", "bin", "wf-bg-watch"),
    join(agentDir(), "workforce", "bin", "wf-bg-watch"),
  ];
  return candidates.find((path) => existsSync(path));
}

export function registerBackgroundJob(cwd: string, session: string, pid: number, command: string): string {
  const sidecar = backgroundSidecar(cwd);
  if (!sidecar) return "Workforce background watcher unavailable; continuing.";
  const label = `bash-${createHash("sha256").update(command).digest("hex").slice(0, 10)}`;
  try {
    const output = execFileSync("python3", [sidecar, "add", "--pid", String(pid), "--session", session, "--label", label],
      { cwd, env: process.env, encoding: "utf8", timeout: 1500 });
    const parsed = JSON.parse(output.trim().split("\n").pop() || "{}");
    return `tracked background pid ${pid} as ${parsed.job?.id ?? "unknown"}`;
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
