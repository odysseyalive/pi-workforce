/** Bounded in-process concurrency for subagent child spawns. */
export const DEFAULT_SUBAGENT_LIMIT = 4;
export const DEFAULT_NESTED_SUBAGENT_LIMIT = 1;
export const MAX_SUBAGENT_LIMIT = 64;

export function subagentLimit(env: NodeJS.ProcessEnv = process.env): number {
  let raw = env.PI_WORKFORCE_SUBAGENTS;
  if (raw === undefined || raw === "") raw = env.WORKFORCE_SUBAGENTS;
  if (raw === undefined || raw === "") return DEFAULT_SUBAGENT_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_SUBAGENT_LIMIT;
  return Math.max(1, Math.min(MAX_SUBAGENT_LIMIT, Math.floor(parsed)));
}

export function nestedSubagentLimit(env: NodeJS.ProcessEnv = process.env): number {
  let raw = env.PI_WORKFORCE_NESTED_SUBAGENTS;
  if (raw === undefined || raw === "") raw = env.WORKFORCE_NESTED_SUBAGENTS;
  if (raw === undefined || raw === "") return DEFAULT_NESTED_SUBAGENT_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_NESTED_SUBAGENT_LIMIT;
  return Math.max(1, Math.min(MAX_SUBAGENT_LIMIT, Math.floor(parsed)));
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class SlotPool {
  readonly limit: number;
  private active = 0;
  private waiters: Waiter[] = [];

  constructor(limit: number = DEFAULT_SUBAGENT_LIMIT) {
    if (!Number.isFinite(limit)) throw new Error("slot limit must be a number");
    this.limit = Math.max(1, Math.min(MAX_SUBAGENT_LIMIT, Math.floor(limit)));
  }

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      if (this.active < this.limit) {
        this.active += 1;
        resolve(this.releaser());
        return;
      }
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error("aborted"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.drain();
    };
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length) {
      const waiter = this.waiters.shift()!;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.reject(new Error("aborted"));
        continue;
      }
      this.active += 1;
      waiter.resolve(this.releaser());
    }
  }
}
