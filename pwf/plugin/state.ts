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
import { dirname, join, relative, resolve, sep } from "node:path";
import { isChildProcess, reportDegrade, reportNotice } from "./report.ts";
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
  widen: string;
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
    widen: join(root, "widen"),
    owners: join(root, "owners"),
    index: join(root, "issues", "index.json"),
  };
}

/** The folders that the records of a turn go to, below .pi/workforce. With a link at one of them the
 * records would hold half of a turn, so the work list, the gate and the jury are off then; transcripts
 * of agents and the project's settings still go to folders that are real. Not `jobs`: no turn needs it. */
const RECORD_FOLDERS = ["asks", "issues", "ledger", "gate", "jury", "widen", "owners", "children",
  join("last-good", "asks"), join("last-good", "row-states")];

/** The first link on the way from the project folder down to one of these folders. The project folder
 * itself, and what lies above it, may be a link. Looked up anew each time: a folder can become one. */
export function linkedFolder(cwd: string, ...folders: string[]): string | undefined {
  const project = resolve(cwd);
  const looked = new Set<string>();
  for (const folder of folders) {
    let path = project;
    for (const name of relative(project, folder).split(sep)) {
      if (!name || name === "..") break;
      path = join(path, name);
      if (looked.has(path)) continue;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) return path;
      if (!stat) break;
      looked.add(path);
    }
  }
  return undefined;
}

/** The link that keeps the work list of this project off, when there is one. */
export function recordsLink(cwd: string): string | undefined {
  try { return linkedFolder(cwd, ...RECORD_FOLDERS.map((name) => join(paths(cwd).root, name))); }
  catch { return undefined; } // the write itself says what is wrong
}

/** A write that was not made because a folder on the way is a link; the user was told already. */
export class LinkedFolderError extends Error {}

/** Say once per project and session what a link keeps off. Agents leave it to the main session. */
export function tellLinkedFolder(cwd: string, folder: string): void {
  if (isChildProcess()) return;
  const off = recordsLink(cwd);
  const name = relative(resolve(cwd), off ?? folder);
  if (!off) {
    reportNotice({ cwd, kind: "warning", once: "linked folder",
      message: `Workforce writes nothing in ${name}, because it is a link. Everything else works as usual.` });
    return;
  }
  const nothing = `${resolve(paths(cwd).root)}${sep}`.startsWith(off + sep);
  reportNotice({ cwd, kind: "warning", once: "linked records", message: (nothing
    ? `Workforce keeps no records in this project, because ${name} is a link: the work list and the checks at the end of a turn are off. `
    : `Workforce has no work list and no checks at the end of a turn in this project, because ${name} is a link. `) +
    "Messages, agents and tools work as usual. A real folder in its place turns them on again." });
}

/** Records are not written through a linked folder: call this before the first mkdir, lock or write. */
export function assertNoLinkedFolder(cwd: string, ...targets: string[]): void {
  const folder = linkedFolder(cwd, ...targets.map((target) => dirname(target)));
  if (!folder) return;
  tellLinkedFolder(cwd, folder);
  throw new LinkedFolderError(`${relative(resolve(cwd), folder)} is a link, and Workforce writes only into real folders of a project`);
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
    while (offset < size) {
      const read = readSync(fd, buffer, offset, size - offset, offset);
      if (read === 0) break; // the file was cut short meanwhile
      offset += read;
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

export function readJsonFile<T>(path: string): T {
  return JSON.parse(readBytesNoFollow(path).toString("utf8")) as T;
}

export function atomicBytes(path: string, bytes: Buffer, mode = 0o600): void {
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

export function atomicWriteText(path: string, text: string): void {
  atomicBytes(path, Buffer.from(String(text), "utf8"));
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

/** The folders of a record and of its ownership record. */
function assertRealFolders(cwd: string, target: string): void {
  assertNoLinkedFolder(cwd, target, ownerPath(cwd, target));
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
  const path = ownerPath(cwd, target);
  assertNoLinkedFolder(cwd, path);
  const record: OwnerRecord = { version: 1, source, sha256: sha256(readBytesNoFollow(target)) };
  atomicWriteJson(path, record);
}

/** Write JSON only if the existing bytes still match their ownership record. */
export function writeOwnedJson(cwd: string, target: string, value: unknown, source: string): void {
  assertRealFolders(cwd, target);
  assertOwnedWritable(cwd, target);
  atomicWriteJson(target, value);
  writeOwner(cwd, target, source);
}

export function writeOwnedText(cwd: string, target: string, text: string, source: string): void {
  assertRealFolders(cwd, target);
  assertOwnedWritable(cwd, target);
  atomicBytes(target, Buffer.from(text, "utf8"));
  writeOwner(cwd, target, source);
}

/** Atomically publish an existing file without loading it into memory, then record ownership. */
export function writeOwnedFile(cwd: string, target: string, contentPath: string, source: string): void {
  assertRealFolders(cwd, target);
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
  assertRealFolders(cwd, target);
  if (existsSync(target)) assertRegularNoFollow(target);
  atomicWriteJson(target, value);
  writeOwner(cwd, target, source);
}

export function writeOwnedTextAdopting(cwd: string, target: string, text: string, source: string): void {
  assertRealFolders(cwd, target);
  if (existsSync(target)) assertRegularNoFollow(target);
  atomicBytes(target, Buffer.from(String(text), "utf8"));
  writeOwner(cwd, target, source);
}

/** Append one bounded JSONL record without copying prompt/tool content into state. */
export function appendOwnedJsonl(cwd: string, target: string, value: unknown, source: string): void {
  assertRealFolders(cwd, target);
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

/** What the runtime writes in `.pi/workforce`, by name: anything else there may be the project's to
 * share. Of last-good only the copies of the work list; hooks.ts reads a hook list beside them. */
const RECORDS_IGNORED = `# Pi Workforce keeps the records of your sessions out of git. Edit this file as you like: it is written only when it is missing.
/.gitignore
/asks/
/children/
/gate/
/issues/
/jobs/
/jury/
/last-good/asks/
/last-good/row-states/
/ledger/
/owners/
/widen/
/writer.lock*
/.*.tmp
`;
const ignoreFailed = new Set<string>(); // where that was said already

/** Give the record folder its .gitignore when there is none, also after a `git clean -fdx` in a running
 * session: one lstat per lock. One that is there, of any kind, stays; a failure never stops the record.
 * withStateLock has looked for links. */
function ignoreRecords(cwd: string): void {
  const root = resolve(paths(cwd).root);
  const file = join(root, ".gitignore");
  try {
    if (lstatSync(file, { throwIfNoEntry: false })) return;
    mkdirSync(root, { recursive: true });
    const fd = openSync(file, "wx", 0o644); // "wx" follows no link, also not a dangling one
    try {
      writeFileSync(fd, RECORDS_IGNORED);
    } catch (error) {
      unlinkSync(file); // half a file would stay for good
      throw error;
    } finally {
      closeSync(fd);
    }
  } catch (error: any) {
    if (error?.code === "EEXIST") return; // another process was faster
    if (ignoreFailed.has(root)) return;
    ignoreFailed.add(root);
    reportDegrade({ cwd, where: "record_ignore", message: `no ${file}, so git add takes the session records too: ${error?.message ?? error}` });
  }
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

function createLockFile(lock: string, token: string): boolean {
  try {
    writeFileSync(lock, token + "\n", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error: any) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}

function readLockOwner(lock: string, label: string): string | undefined {
  let owner = "";
  try {
    owner = readBytesNoFollow(lock).toString("utf8").trim();
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error(`workforce ${label} lock is unreadable; no state changed: ${lock}`);
  }
  // An empty file is a lock another writer is still creating; retry rather
  // than treating it as malformed.
  if (owner === "") return "";
  if (!/^\d+\.[0-9a-f]+$/.test(owner)) {
    throw new Error(`workforce ${label} lock is malformed; no state changed: ${lock}`);
  }
  return owner;
}

function releaseLockFile(lock: string, token: string, label: string, cwd?: string): void {
  try {
    if (readBytesNoFollow(lock).toString("utf8").trim() === token) unlinkSync(lock);
  } catch (error) {
    // Preserve the operation result, but never hide a stale-lock risk.
    const prefix = label === "writer" ? "Workforce lock" : `Workforce ${label} lock`;
    reportDegrade({ cwd, where: "lock_cleanup",
      message: `${prefix} cleanup degraded: ${error instanceof Error ? error.message : String(error)}` });
  }
}

function staleRecoveryLockPath(lock: string, staleOwner: string): string {
  return `${lock}.recover.${sha256(staleOwner).slice(0, 16)}`;
}

const MAX_RECOVERY_DEPTH = 8;
const LOCK_WAIT_BUDGET_MS = 3000;
const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

function waitLockRetry(): void {
  const jitter = 10 + Math.floor(Math.random() * 16);
  Atomics.wait(lockWaitBuffer, 0, 0, jitter);
}

/**
 * Acquire a lock file. A dead owner's lock is reclaimed at once while holding
 * a recovery lock keyed by the stale token, so concurrent reclaimers re-read
 * and unlink under serialization instead of deleting a fresh lock. A live
 * owner in another process is waited for with short jittered Atomics.wait
 * sleeps up to about three seconds; a lock held by this same process (a
 * nested call) fails at once, as does malformed lock content.
 */
function acquireLockFile(
  lock: string,
  label: string,
  token: string,
  cwd?: string,
  depth = 0,
  deadline = Date.now() + LOCK_WAIT_BUDGET_MS,
): void {
  for (;;) {
    if (createLockFile(lock, token)) return;
    const owner = readLockOwner(lock, label);
    if (owner === undefined || owner === "") {
      // Missing lock or a file another writer has not finished writing yet.
      if (Date.now() >= deadline) {
        throw new Error(`workforce ${label} lock busy; no state changed: ${lock}`);
      }
      waitLockRetry();
      continue;
    }
    const pid = Number(owner.split(".")[0]);
    if (processAlive(pid)) {
      if (pid === process.pid) {
        throw new Error(`workforce ${label} active (pid ${pid}); no state changed`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`workforce ${label} active (pid ${pid}); no state changed`);
      }
      waitLockRetry();
      continue;
    }
    if (depth >= MAX_RECOVERY_DEPTH) {
      throw new Error(`workforce ${label} lock recovery depth exceeded; no state changed: ${lock}`);
    }
    const recovery = staleRecoveryLockPath(lock, owner);
    const recoveryToken = `${process.pid}.${randomBytes(6).toString("hex")}`;
    acquireLockFile(recovery, label === "writer" ? "writer recovery" : `${label} recovery`, recoveryToken, cwd, depth + 1, deadline);
    try {
      const current = readLockOwner(lock, label);
      if (current === owner && !processAlive(Number(current.split(".")[0]))) {
        try {
          unlinkSync(lock);
        } catch (error: any) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
    } finally {
      releaseLockFile(recovery, recoveryToken, label === "writer" ? "writer recovery" : `${label} recovery`, cwd);
    }
  }
}

/**
 * Serialize writers. A dead owner's lock is reclaimed at once; a live owner in
 * another process is waited for (short jittered Atomics.wait sleeps, about
 * three seconds total) before producing a loud busy error. A nested call in
 * this same process fails at once.
 */
export function withStateLock<T>(cwd: string, operation: () => T): T {
  const lock = join(paths(cwd).root, "writer.lock");
  assertNoLinkedFolder(cwd, lock);
  ignoreRecords(cwd);
  return withFileLock(lock, "writer", operation, cwd);
}

/** The same for any other file; `pwf/bin/hook_approvals.py` takes a lock of this form as well. */
export function withFileLock<T>(lock: string, label: string, operation: () => T, cwd?: string): T {
  mkdirSync(dirname(lock), { recursive: true });
  const token = `${process.pid}.${randomBytes(6).toString("hex")}`;
  acquireLockFile(lock, label, token, cwd);
  try {
    return operation();
  } finally {
    releaseLockFile(lock, token, label, cwd);
  }
}

export function utcNow(): string {
  return new Date().toISOString();
}
