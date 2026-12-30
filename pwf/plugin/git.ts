/** The plugin's questions to git at the root of a repository. A project can come with its own .git, and the
 * settings in it can name programs for git to start: a file monitor, a text converter, a signature check, the fetch of a
 * missing object. The environment and `-c` outrank those settings. No switch turns a clean or process
 * filter off, so a call must not make git read a file of the working tree: name a commit. */
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

/** For a question to git that nobody asked for. Git fetches an object that is missing, and the project's
 * settings name the program for that. GIT_ALLOW_PROTOCOL stops an older git, which knows only that one. */
export const GIT_ASKS = { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
/** Git can print an error, list nothing and still exit 0: such an answer is none. */
export const GIT_FAILED = /^(?:error|fatal):/m;

const SAFE = ["--no-pager", ...["core.fsmonitor=false", "safe.bareRepository=explicit", "log.showSignature=false",
  `core.hooksPath=${devNull}`].flatMap((setting) => ["-c", setting])];
// They say where the user's own settings are; any other GIT_ variable points git somewhere else.
const KEPT = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"];
const MAX_OUTPUT = 16 * 1024 * 1024;
export const MAX_READ = 5 * 1024 * 1024;
const MAX_REFS = 256 * 1024 * 1024; // more than two million refs

/** The program and the arguments that start git with at most 1 GiB of memory (`ulimit` counts in KiB). It
 * reads some files of a .git whole, a ref for one, and one that a project brings can be without an end.
 * The limit counts what a program writes to (`-d`), as in `pwf/audit/__init__.py`: node and git-lfs reserve
 * far more, and git maps a big pack. What git maps and reads whole has a check of its own in `readable`.
 * Without a shell, or where the system does not hold to such a limit, git runs as it is. */
export function gitCall(args: string[]): [string, string[]] {
  return existsSync("/bin/sh") ? ["/bin/sh", ["-c", 'ulimit -d 1048576 2>/dev/null; exec git "$@"', "git", ...args]] : ["git", args];
}

/** The settings of every call at a root. */
function atRoot(root: string): { cwd: string; env: NodeJS.ProcessEnv } {
  const kept = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") || KEPT.includes(name));
  return { cwd: root, env: { ...Object.fromEntries(kept), ...GIT_ASKS, GIT_TERMINAL_PROMPT: "0", GIT_CEILING_DIRECTORIES: dirname(root),
    // Git reads the whole file of grafts into memory, and it can be a link to a device that never ends.
    GIT_GRAFT_FILE: devNull } };
}

/** The nearest folder at or above this one with a .git. A clone cannot bring a .git, but it can bring
 * a folder that git takes for a repository, with settings of its own that start programs. */
export function gitRoot(folder: string): string | undefined {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return dir;
    if (dir === dirname(dir)) return undefined;
  }
}

/** The bytes of a regular file of a bearable size. A clone can bring a link to a device that never ends. */
export function readPlain(path: string): Buffer | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const found = fstatSync(fd);
      return found.isFile() && found.size <= MAX_READ ? readFileSync(fd) : undefined;
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

/** Where a path in git's settings or files leads, read as git reads it: a link is followed before the ".."
 * behind it. Throws when nothing is there, or when its bytes are not UTF-8 and could name another file here. */
export function gitPath(folder: string, path: string): string {
  if (path.includes("\ufffd")) throw new Error("not a name in UTF-8");
  return realpathSync.native(isAbsolute(path) ? path : `${folder}/${path}`);
}

/** False where git would read a file whole that can be without an end: `commondir`, or a list of other
 * object folders, which can name further lists. The memory limit does not hold on every system, and it does
 * not count `packed-refs`, which git maps: that one may be of any size that a real project has. */
export function readable(root: string): boolean {
  const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  const named = (file: string, folder: string, start = ""): string => {
    const bytes = readPlain(file);
    let end = bytes?.length ?? 0;
    while (end && [10, 13].includes(bytes![end - 1])) end -= 1; // only line ends come off, a blank belongs to the name
    const text = String(bytes?.subarray(0, end));
    if (!bytes || !text.startsWith(start)) throw new Error("not a file that names a folder");
    return gitPath(folder, text.slice(start.length));
  };
  try {
    let folder = join(root, ".git");
    // In a worktree or a submodule .git is a file that names the folder; a worktree's names the common one.
    if (!statSync(folder).isDirectory()) folder = named(folder, root, "gitdir: ");
    if (there(join(folder, "commondir"))) folder = named(join(folder, "commondir"), folder);
    const refs = statSync(join(folder, "packed-refs"), { throwIfNoEntry: false });
    return !there(join(folder, "objects", "info", "alternates")) && (refs?.size ?? 0) <= MAX_REFS;
  } catch { return false; }
}

/** One question and all of its outcome. `root` is the real path of a gitRoot, here and below. */
export function askAtRoot(root: string, timeout: number, ...args: string[]): SpawnSyncReturns<string> {
  return spawnSync(...gitCall([...SAFE, ...args]), { ...atRoot(root), encoding: "utf8", timeout });
}

/** What it prints, without the line break that git puts at the end: a name can begin or end with a blank.
 * Throws when git fails or prints an error. */
export function gitAtRoot(root: string, timeout: number, ...args: string[]): string {
  const result = askAtRoot(root, timeout, ...args);
  if (result.error || result.status !== 0 || GIT_FAILED.test(result.stderr)) throw result.error ?? new Error("git gave no answer");
  return result.stdout.replace(/\n$/, "");
}

/** The same without holding up Pi: the bytes that git prints, or undefined. It failed, is missing,
 * complained, wrote too much or took longer than `timeout` milliseconds. */
export function gitInTime(root: string, timeout: number, args: string[]): Promise<Buffer | undefined> {
  return new Promise((done) => {
    if (timeout <= 0) return done(undefined);
    // A group of its own, so that what git started ends with it.
    const child = spawn(...gitCall([...SAFE, ...args]), { ...atRoot(root), stdio: ["ignore", "pipe", "pipe"], detached: true, windowsHide: true });
    child.on("error", () => done(undefined));
    if (!child.stdout || !child.stderr) return; // no more files can be opened; the error follows
    const stop = () => {
      clearTimeout(timer);
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      child.stdout.destroy();
      child.stderr.destroy();
      done(undefined);
    };
    const timer = setTimeout(stop, timeout);
    const read = (stream: NodeJS.ReadableStream) => {
      const parts: Buffer[] = [];
      let size = 0;
      stream.on("data", (part: Buffer) => {
        parts.push(part);
        if ((size += part.length) > MAX_OUTPUT) stop();
      });
      return () => Buffer.concat(parts);
    };
    const [out, complaints] = [read(child.stdout), read(child.stderr)];
    child.on("close", (code) => {
      clearTimeout(timer);
      done(code === 0 && !GIT_FAILED.test(complaints().toString()) ? out() : undefined);
    });
  });
}
