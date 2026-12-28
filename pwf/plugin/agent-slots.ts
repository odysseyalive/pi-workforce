/** Host-side client for the machine-wide wf-agents slot sidecar. */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "./config.ts";

const DEFAULT_POLL_MS = 1000;
const MAX_POLL_MS = 2000;

export interface AgentSlot {
  id: string;
  pid: number;
  startTime: number | null;
  session: string;
  spawnId: string;
  acquiredAt: string;
}

export interface AgentSlotStatus {
  active: AgentSlot[];
  count: number;
  limit: number;
}

export interface AgentSlotAcquireResult {
  acquired: boolean;
  slot?: AgentSlot;
  active: number;
  limit: number;
  position?: number;
}

export function agentSlotsSidecar(cwd: string): string | undefined {
  const candidates = [
    join(cwd, ".pi", "workforce", "bin", "wf-agents"),
    join(agentDir(), "workforce", "bin", "wf-agents"),
  ];
  return candidates.find((path) => existsSync(path));
}

function runSidecar<T>(cwd: string, sidecar: string, args: string[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    execFile("python3", [sidecar, ...args], {
      cwd,
      env: process.env,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr ? `: ${String(stderr).trim()}` : "";
        reject(new Error(`wf-agents ${args[0]} failed: ${error.message}${detail}`));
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

export async function acquireAgentSlot(
  cwd: string,
  sidecar: string,
  request: { pid: number; session: string; spawnId: string },
): Promise<AgentSlotAcquireResult> {
  return runSidecar<AgentSlotAcquireResult>(cwd, sidecar, [
    "acquire",
    "--pid", String(request.pid),
    "--session", request.session,
    "--spawn-id", request.spawnId,
  ]);
}

export async function releaseAgentSlot(
  cwd: string,
  sidecar: string,
  id: string,
): Promise<{ released: boolean; id: string; active?: number; limit?: number }> {
  return runSidecar(cwd, sidecar, ["release", "--id", id]);
}

export async function agentSlotStatus(cwd: string, sidecar: string): Promise<AgentSlotStatus> {
  return runSidecar<AgentSlotStatus>(cwd, sidecar, ["status"]);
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

export interface MachineSlotHandle {
  slot: AgentSlot;
  limit: number;
  release: () => Promise<void>;
}

/** Poll the sidecar until a machine slot is acquired; no default timeout. */
export async function waitForAgentSlot(
  cwd: string,
  sidecar: string,
  request: {
    pid: number;
    session: string;
    spawnId: string;
    signal?: AbortSignal;
    pollIntervalMs?: number;
    onLimit?: (limit: number) => void;
  },
): Promise<MachineSlotHandle> {
  const explicitPoll = request.pollIntervalMs;
  let pollMs = explicitPoll ?? DEFAULT_POLL_MS;
  for (;;) {
    if (request.signal?.aborted) throw new Error("aborted");
    const result = await acquireAgentSlot(cwd, sidecar, request);
    if (typeof result.limit === "number") request.onLimit?.(result.limit);
    if (result.acquired && result.slot) {
      let released = false;
      const slot = result.slot;
      return {
        slot,
        limit: result.limit,
        release: async () => {
          if (released) return;
          released = true;
          await releaseAgentSlot(cwd, sidecar, slot.id);
        },
      };
    }
    if (request.signal?.aborted) throw new Error("aborted");
    await abortableDelay(pollMs, request.signal);
    if (explicitPoll === undefined) pollMs = Math.min(MAX_POLL_MS, Math.round(pollMs * 1.5));
  }
}
