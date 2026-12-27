/** Atomic, ownership-checked project state. No user-level paths are used. */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
// Workforce's native project layout is deliberately fixed to .pi; keeping this
// module host-package-free also lets node --test exercise the state invariants.
export const CONFIG_DIR_NAME = ".pi";
export const STATE_VERSION = 1;

export interface WorkforcePaths {
  root: string;
  asks: string;
  issues: string;
  ledger: string;
  gate: string;
  jobs: string;
  jury: string;
  owners: string;
  index: string;
}

export function paths(cwd: string): WorkforcePaths {
  const root = join(cwd, CONFIG_DIR_NAME, "workforce");
  return {
    root,
    asks: join(root, "asks"),
    issues: join(root, "issues"),
    ledger: join(root, "ledger"),
    gate: join(root, "gate"),
    jobs: join(root, "jobs"),
    jury: join(root, "jury"),
    owners: join(root, "owners"),
    index: join(root, "issues", "index.json"),
  };
}

export function safeId(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!safe || safe === "." || safe === "..") throw new Error("unsafe session id");
  return safe;
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertRegularNoFollow(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`not a regular no-follow file: ${path}`);
}

export function readBytesNoFollow(path: string): Buffer {
  assertRegularNoFollow(path);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(path, flags);
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) offset += readSync(fd, buffer, offset, size - offset, offset);
    return buffer;
  } finally {
    closeSync(fd);
  }
}

export function readJsonFile<T>(path: string): T {
  return JSON.parse(readBytesNoFollow(path).toString("utf8")) as T;
}

function atomicBytes(path: string, bytes: Buffer, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, bytes, { flag: "wx", mode });
    const fd = openSync(temporary, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    if (existsSync(temporary)) unlinkSync(temporary);
    throw error;
  }
}

export function atomicWriteJson(path: string, value: unknown): void {
  atomicBytes(path, Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf8"));
}

function ownerPath(cwd: string, target: string): string {
  const root = paths(cwd).root;
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || resolve(root, rel) !== resolve(target)) {
    throw new Error(`state target escapes workforce root: ${target}`);
  }
  return join(paths(cwd).owners, rel.replace(/[\\/]/g, "__") + ".json");
}

interface OwnerRecord {
  version: 1;
  source: string;
  sha256: string;
}

export function assertOwnedWritable(cwd: string, target: string): void {
  if (!existsSync(target)) return;
  const recordPath = ownerPath(cwd, target);
  if (!existsSync(recordPath)) throw new Error(`unowned state would be overwritten: ${target}`);
  const owner = readJsonFile<OwnerRecord>(recordPath);
  const actual = sha256(readBytesNoFollow(target));
  if (actual !== owner.sha256) throw new Error(`hand-edited state would be overwritten: ${target}`);
}

function writeOwner(cwd: string, target: string, source: string): void {
  const record: OwnerRecord = { version: 1, source, sha256: sha256(readBytesNoFollow(target)) };
  atomicWriteJson(ownerPath(cwd, target), record);
}

/** Write JSON only if the existing bytes still match their ownership record. */
export function writeOwnedJson(cwd: string, target: string, value: unknown, source: string): void {
  assertOwnedWritable(cwd, target);
  atomicWriteJson(target, value);
  writeOwner(cwd, target, source);
}

export function writeOwnedText(cwd: string, target: string, text: string, source: string): void {
  assertOwnedWritable(cwd, target);
  atomicBytes(target, Buffer.from(text, "utf8"));
  writeOwner(cwd, target, source);
}

/** Atomically publish an existing file without loading it into memory, then record ownership. */
export function writeOwnedFile(cwd: string, target: string, contentPath: string, source: string): void {
  assertOwnedWritable(cwd, target);
  mkdirSync(dirname(target), { recursive: true });
  const temporary = join(dirname(target), `.${randomBytes(6).toString("hex")}.tmp`);
  try {
    copyFileSync(contentPath, temporary);
    chmodSync(temporary, 0o600);
    const fd = openSync(temporary, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
  } catch (error) {
    if (existsSync(temporary)) unlinkSync(temporary);
    throw error;
  }
  writeOwner(cwd, target, source);
}

/** Update ownership after an authorized session edit (used only for checklist files). */
export function writeOwnedJsonAdopting(cwd: string, target: string, value: unknown, source: string): void {
  if (existsSync(target)) assertRegularNoFollow(target);
  atomicWriteJson(target, value);
  writeOwner(cwd, target, source);
}

/** Append one bounded JSONL record without copying prompt/tool content into state. */
export function appendOwnedJsonl(cwd: string, target: string, value: unknown, source: string): void {
  assertOwnedWritable(cwd, target);
  mkdirSync(dirname(target), { recursive: true });
  const bytes = Buffer.from(JSON.stringify(value) + "\n", "utf8");
  if (bytes.length > 64 * 1024) throw new Error("ledger record exceeds 64 KiB bound");
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(target, flags, 0o600);
  try {
    writeSync(fd, bytes, 0, bytes.length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  writeOwner(cwd, target, source);
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    if (error?.code === "EPERM") return true;
    return false;
  }
}

/**
 * Serialize writers without waiting. A dead owner's lock is reclaimed; a live
 * owner produces a loud busy error rather than blocking a light command.
 */
export function withStateLock<T>(cwd: string, operation: () => T): T {
  const root = paths(cwd).root;
  mkdirSync(root, { recursive: true });
  const lock = join(root, "writer.lock");
  const token = `${process.pid}.${randomBytes(6).toString("hex")}`;
  const acquire = () => {
    try {
      writeFileSync(lock, token + "\n", { flag: "wx", mode: 0o600 });
      return true;
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      let owner = "";
      try {
        owner = readBytesNoFollow(lock).toString("utf8").trim();
      } catch {
        throw new Error(`workforce writer lock is unreadable; no state changed: ${lock}`);
      }
      if (!/^\d+\.[0-9a-f]+$/.test(owner)) {
        throw new Error(`workforce writer lock is malformed; no state changed: ${lock}`);
      }
      const pid = Number(owner.split(".")[0]);
      if (!processAlive(pid)) {
        unlinkSync(lock);
        return false;
      }
      throw new Error(`workforce writer active (pid ${pid}); no state changed`);
    }
  };
  let acquired = acquire();
  if (!acquired) acquired = acquire();
  try {
    return operation();
  } finally {
    try {
      if (readBytesNoFollow(lock).toString("utf8").trim() === token) unlinkSync(lock);
    } catch (error) {
      // Preserve the operation result, but never hide a stale-lock risk.
      process.stderr.write(`Workforce lock cleanup degraded: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}

export function utcNow(): string {
  return new Date().toISOString();
}
