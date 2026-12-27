/** Advisory heavy-job integration. Never blocks, pauses, kills, or throttles. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "./config.ts";

const HEAVY_PATTERN = /\b(?:ffmpeg|make\s+-j\w*|npm\s+run\s+build|pnpm\s+build|yarn\s+build|pytest|cargo\s+build|cargo\s+test)\b/i;

export function isHeavyCommand(command: string): boolean {
  return HEAVY_PATTERN.test(command);
}

export function commandDigest(command: string): string {
  return createHash("sha256").update(command).digest("hex");
}

export function sidecarPath(cwd: string): string | undefined {
  const candidates = [
    join(cwd, ".pi", "workforce", "bin", "wf-heavy"),
    join(agentDir(), "workforce", "bin", "wf-heavy"),
  ];
  return candidates.find((path) => existsSync(path));
}

export interface HeavyAdvisory {
  acquired?: boolean;
  ticketId?: string;
  notice: string;
  degraded?: boolean;
}

/** Synchronous only for candidate heavy commands; catches every failure loudly. */
export function heavyAdvisory(cwd: string, session: string, command: string, pid: number): HeavyAdvisory {
  const sidecar = sidecarPath(cwd);
  if (!sidecar) return { notice: "Workforce heavy sidecar unavailable; continuing without advisory queue.", degraded: true };
  const args = [sidecar, "acquire", "--session", session, "--digest", commandDigest(command),
    "--label", "shell-heavy", "--pid", String(pid)];
  try {
    const output = execFileSync("python3", args, { cwd, env: process.env, encoding: "utf8", timeout: 1500 });
    const parsed = JSON.parse(output.trim().split("\n").pop() || "{}");
    const notice = parsed.notice?.message || (parsed.acquired ? "Heavy advisory slot acquired." : "Heavy advisory slot busy; queued notice only.");
    return { acquired: Boolean(parsed.acquired), ticketId: parsed.ticket?.id, notice };
  } catch (error) {
    return { notice: `Workforce heavy advisory degraded: ${error instanceof Error ? error.message : String(error)}`, degraded: true };
  }
}

export function releaseAdvisory(cwd: string, ticketId: string): void {
  const sidecar = sidecarPath(cwd);
  if (!sidecar) return;
  try {
    execFileSync("python3", [sidecar, "release", "--id", ticketId], {
      cwd, env: process.env, encoding: "utf8", timeout: 1500,
    });
  } catch (error) {
    process.stderr.write(`Workforce heavy release degraded: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}
