/** Machine-wide heavy-job queue. Heavy commands wait for a slot; nothing is killed, paused, or throttled. */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "./config.ts";

const HEAVY_PATTERN = /\b(?:ffmpeg|make\s+-j\w*|npm\s+run\s+build|npm\s+test|pnpm\s+build|pnpm\s+test|yarn\s+build|yarn\s+test|pytest|cargo\s+build|cargo\s+test|go\s+test|cmake\s+--build|ninja|blender\s+-b)\b/i;
const GPU_COMMAND_PATTERN = /\b(?:blender|cuda|vulkan\w*|rocm\w*|nvcc|torchrun|nvidia-smi)\b/i;
const GPU_TOKEN_PATTERN = /(?:^|[\s"'=:(])(?:--?gpu|gpu)(?:[\s"'=:,)]|$)/i;
const FFMPEG_GPU_PATTERN = /(?:hwaccel|nvenc|vaapi)/i;
const DEFAULT_POLL_MS = 100;

export function isHeavyCommand(command: string): boolean {
  return HEAVY_PATTERN.test(command);
}

export function heavyLane(command: string): "cpu" | "gpu" {
  if (GPU_COMMAND_PATTERN.test(command)) return "gpu";
  if (GPU_TOKEN_PATTERN.test(command)) return "gpu";
  if (/\bffmpeg\b/i.test(command) && FFMPEG_GPU_PATTERN.test(command)) return "gpu";
  return "cpu";
}

export function commandDigest(command: string): string {
  return createHash("sha256").update(command).digest("hex");
}

export function heavyRequestId(session: string, toolCallId: string, command: string): string {
  return "hreq-" + createHash("sha256")
    .update(`${session}\n${toolCallId}\n${commandDigest(command)}`)
    .digest("hex").slice(0, 24);
}

export function sidecarPath(cwd: string): string | undefined {
  const candidates = [
    join(cwd, ".pi", "workforce", "bin", "wf-heavy"),
    join(agentDir(), "workforce", "bin", "wf-heavy"),
  ];
  return candidates.find((path) => existsSync(path));
}

export interface HeavyTicket {
  id: string;
  session: string;
  digest: string;
  label: string;
  lane: string;
  pid: number;
  startTime?: number | null;
  started: string;
  state: string;
  requestId?: string;
}

export interface HeavyAcquireResponse {
  acquired: boolean;
  ticket?: HeavyTicket;
  position?: number;
  notice?: { id?: string; kind?: string; message?: string } | string;
  active?: number;
  limit?: number;
  promoted?: boolean;
  reused?: boolean;
  gpuPercent?: number | null;
  gpuSource?: string;
  gpuActive?: number;
  gpuLimit?: number;
  gpuThreshold?: number;
}

export interface HeavyAdvisory {
  acquired?: boolean;
  ticketId?: string;
  notice: string;
  degraded?: boolean;
}

function noticeText(parsed: any, fallback: string): string {
  const notice = parsed?.notice;
  if (typeof notice === "string" && notice) return notice;
  if (notice && typeof notice.message === "string" && notice.message) return notice.message;
  return fallback;
}

/** Synchronous single attempt, kept for compatibility and status/test helpers. */
export function heavyAdvisory(cwd: string, session: string, command: string, pid: number, requestId?: string): HeavyAdvisory {
  const sidecar = sidecarPath(cwd);
  if (!sidecar) return { notice: "Workforce heavy sidecar unavailable; continuing without heavy queue.", degraded: true };
  const args = [sidecar, "acquire", "--session", session, "--digest", commandDigest(command),
    "--label", "shell-heavy", "--lane", heavyLane(command), "--pid", String(pid)];
  if (requestId) args.push("--request-id", requestId);
  try {
    const output = execFileSync("python3", args, { cwd, env: process.env, encoding: "utf8", timeout: 1500 });
    const parsed = JSON.parse(output.trim().split("\n").pop() || "{}");
    const notice = noticeText(parsed, parsed.acquired ? "Heavy slot acquired." : "Heavy slot busy; queued.");
    return { acquired: Boolean(parsed.acquired), ticketId: parsed.ticket?.id, notice };
  } catch (error) {
    return { notice: `Workforce heavy sidecar degraded: ${error instanceof Error ? error.message : String(error)}`, degraded: true };
  }
}

function runSidecar<T>(cwd: string, sidecar: string, args: string[], signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    execFile("python3", [sidecar, ...args], {
      cwd, env: process.env, encoding: "utf8", maxBuffer: 1024 * 1024, signal,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr ? `: ${String(stderr).trim()}` : "";
        reject(new Error(`wf-heavy ${args[0]} failed: ${error.message}${detail}`));
        return;
      }
      try {
        const lines = String(stdout).trim().split(/\r?\n/);
        resolve(JSON.parse(lines[lines.length - 1] || "{}") as T);
      } catch (parseError) {
        reject(parseError instanceof Error ? parseError : new Error(String(parseError)));
      }
    });
  });
}

export interface HeavyAcquireRequest {
  session: string;
  command: string;
  pid: number;
  requestId?: string;
  label?: string;
  lane?: "cpu" | "gpu";
  signal?: AbortSignal;
}

function acquireArgs(request: HeavyAcquireRequest): string[] {
  const args = [
    "acquire",
    "--session", request.session,
    "--digest", commandDigest(request.command),
    "--label", request.label ?? "shell-heavy",
    "--lane", request.lane ?? heavyLane(request.command),
    "--pid", String(request.pid),
  ];
  if (request.requestId) args.push("--request-id", request.requestId);
  return args;
}

export async function acquireHeavySlot(
  cwd: string,
  sidecar: string,
  request: HeavyAcquireRequest,
): Promise<HeavyAcquireResponse> {
  return runSidecar<HeavyAcquireResponse>(cwd, sidecar, acquireArgs(request), request.signal);
}

export async function releaseHeavySlot(
  cwd: string,
  sidecar: string,
  id: string,
): Promise<{ released: boolean; id: string }> {
  return runSidecar<{ released: boolean; id: string }>(cwd, sidecar, ["release", "--id", id]);
}

export async function reownHeavySlot(
  cwd: string,
  sidecar: string,
  id: string,
  pid: number,
): Promise<{ reowned: boolean; id: string; ticket?: HeavyTicket }> {
  return runSidecar<{ reowned: boolean; id: string; ticket?: HeavyTicket }>(
    cwd, sidecar, ["reown", "--id", id, "--pid", String(pid)]);
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error("aborted"));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface HeavyWaitRequest extends HeavyAcquireRequest {
  toolCallId?: string;
  sidecar?: string;
  pollIntervalMs?: number;
  onQueued?: (info: { position: number; active: number; limit: number; notice: string }) => void;
}

export interface HeavySlotHandle {
  acquired: boolean;
  degraded?: boolean;
  queued: boolean;
  ticketId?: string;
  notice: string;
  gpuPercent?: number | null;
  gpuSource?: string;
  release: () => Promise<void>;
}

/** Poll the sidecar until a machine slot is acquired; no default timeout. */
export async function waitForHeavySlot(cwd: string, request: HeavyWaitRequest): Promise<HeavySlotHandle>;
export async function waitForHeavySlot(cwd: string, sidecar: string, request: HeavyWaitRequest): Promise<HeavySlotHandle>;
export async function waitForHeavySlot(
  cwd: string,
  sidecarOrRequest: string | HeavyWaitRequest,
  maybeRequest?: HeavyWaitRequest,
): Promise<HeavySlotHandle> {
  const request = typeof sidecarOrRequest === "string" ? maybeRequest! : sidecarOrRequest;
  const sidecar = typeof sidecarOrRequest === "string"
    ? sidecarOrRequest
    : request.sidecar ?? sidecarPath(cwd);
  if (!sidecar) {
    return {
      acquired: false, degraded: true, queued: false,
      notice: "Workforce heavy sidecar unavailable; continuing without heavy queue.",
      release: async () => {},
    };
  }
  const requestId = request.requestId ?? heavyRequestId(request.session, request.toolCallId ?? request.command, request.command);
  const pollMs = request.pollIntervalMs ?? DEFAULT_POLL_MS;
  let queued = false;
  let queueNotice = "";
  let queuedTicketId: string | undefined;
  try {
    for (;;) {
      if (request.signal?.aborted) throw new Error("aborted");
      const result = await acquireHeavySlot(cwd, sidecar, { ...request, requestId });
      if (request.signal?.aborted) throw new Error("aborted");
      if (result.acquired && result.ticket?.id) {
        const ticketId = result.ticket.id;
        const acquiredNotice = noticeText(result, `Heavy slot acquired for session ${request.session} (${ticketId})`);
        let notice = acquiredNotice;
        if (queued) {
          const queuedPart = queueNotice || `Heavy slot busy; session ${request.session} queued`;
          notice = `${queuedPart} Waited for slot; ${acquiredNotice}`;
        }
        let released = false;
        const release = async () => {
          if (released) return;
          released = true;
          await releaseHeavySlot(cwd, sidecar, ticketId);
        };
        return { acquired: true, queued, ticketId, notice, gpuPercent: result.gpuPercent, gpuSource: result.gpuSource, release };
      }
      const position = result.position ?? 1;
      const active = result.active ?? 0;
      const limit = result.limit ?? 1;
      const busyNotice = noticeText(result,
        `Heavy slot busy (${active}/${limit}); session ${request.session} queued at position ${position}; waiting for slot`);
      if (result.ticket?.id) queuedTicketId = result.ticket.id;
      if (!queued) {
        queued = true;
        queueNotice = busyNotice;
        request.onQueued?.({ position, active, limit, notice: busyNotice });
      }
      if (request.signal?.aborted) throw new Error("aborted");
      try {
        await abortableDelay(pollMs, request.signal);
      } catch (error) {
        if (queuedTicketId) {
          try { await releaseHeavySlot(cwd, sidecar, queuedTicketId); } catch { /* best effort */ }
        }
        throw error;
      }
    }
  } catch (error) {
    if (request.signal?.aborted || (error instanceof Error && error.message === "aborted")) {
      throw new Error("aborted");
    }
    if (queuedTicketId) {
      try { await releaseHeavySlot(cwd, sidecar, queuedTicketId); } catch { /* best effort */ }
    }
    const reason = error instanceof Error ? error.message : String(error);
    return {
      acquired: false, degraded: true, queued,
      notice: `Workforce heavy sidecar degraded (${reason}); continuing without heavy queue.`,
      release: async () => {},
    };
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
