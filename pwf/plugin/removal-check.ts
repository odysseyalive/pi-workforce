/** Whether a `git clean` or a removing `find` reaches a file that must stay. The programs are asked
 * themselves, in a form that only prints: their options have too many corners to repeat here. */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { toolTargetPath } from "./deny-rules.ts";
import { realPath } from "./dispatch-guard.ts";

/** Bigger trees get no answer in time; the caller then decides from the text alone. */
const TIMEOUT_MS = 2000;
const MAX_OUTPUT = 16 * 1024 * 1024;

/** For a question to git that nobody asked for. Git fetches an object that is missing, and the project's
 * settings name the program for that. GIT_ALLOW_PROTOCOL stops an older git, which knows only that one. */
export const GIT_ASKS = { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
/** Git can print an error, list nothing and still exit 0: such an answer is none. */
export const GIT_FAILED = /^(?:error|fatal):/m;

function ask(program: string, args: string[], cwd: string): string | undefined {
  const result = spawnSync(program, args, { cwd, encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT,
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...GIT_ASKS } });
  return result.error || result.status !== 0 || GIT_FAILED.test(result.stderr) ? undefined : result.stdout;
}

const isAbove = (folder: string, path: string): boolean => {
  const rest = relative(folder, path);
  return rest === "" || !rest.startsWith("..") && !isAbsolute(rest);
};

/** What a removal of this name takes away: of a link only the link. */
function removed(cwd: string, name: string): string {
  const path = toolTargetPath(cwd, name);
  return name.endsWith("/") ? realPath(path) : join(realPath(dirname(path)), basename(path));
}

/** Whether git can lack an object here and say nothing: a remote promises to send it, and a question
 * fetches nothing. True as well when the settings cannot be read. `git config` starts no program. */
function mayLackObjects(folder: string): boolean {
  let at = folder; // a folder that the command makes first
  while (!existsSync(at) && at !== dirname(at)) at = dirname(at);
  return ask("git", ["config", "-z", "--includes", "--list"], at)?.split("\0").some((row) => {
    const [key, value] = row.split(/\n([\s\S]*)/);
    return /^(?:extensions\.partialclone|remote\.[\s\S]*\.partialclonefilter)$/.test(key) ||
      // A key without a value is true.
      /^remote\.[\s\S]*\.promisor$/.test(key) && !/^(?:false|no|off|0|)$/i.test(value ?? "true");
  }) ?? true;
}

/** `args`: what follows `git`; `kept`: real paths. Undefined when git cannot say it, "unsure" where
 * even its no can be wrong: without a .gitignore that it cannot read, git names too little. */
export function gitCleanReaches(args: string[], cwd: string, kept: string[]): boolean | "unsure" | undefined {
  let index = 0;
  let folder = cwd;
  let plain = true;
  for (; index < args.length && args[index] !== "clean"; index++) {
    if (args[index] === "--no-pager") continue;
    if (args[index] === "-C" && args[index + 1] !== undefined) folder = toolTargetPath(folder, args[++index]);
    else plain = false;
  }
  if (mayLackObjects(folder)) return "unsure";
  if (!plain) return undefined;
  const rest = args.slice(index + 1);
  // --no-dry-run, also shortened, would make this question the real thing.
  if (rest.some((arg) => /^--no-|[$`]/.test(arg))) return undefined;
  const out = ask("git", ["-c", "core.quotePath=false", "-c", "core.fsmonitor=false", "clean", "-n", ...rest.filter((arg) => arg !== "-i" && arg !== "--interactive")], folder);
  return out?.split("\n").some((line) => {
    const name = /^Would remove (.*)$/.exec(line)?.[1];
    return name !== undefined && kept.some((path) => isAbove(removed(folder, name), path));
  });
}

/** Tests of find that start or write nothing. An unknown one is not run. */
const FIND_TESTS = /^-(?:[acm](?:min|time|newer)|newer\w*|anewer|cnewer|empty|executable|false|true|fstype|gid|group|i?name|i?path|i?wholename|i?regex|regextype|inum|links|lname|ilname|maxdepth|mindepth|nogroup|nouser|perm|prune|readable|writable|samefile|size|type|xtype|uid|user|used|xdev|mount|not|a|and|o|or|depth|d|daystart|noleaf|ignore_readdir_race|warn|nowarn)$/;
const FIND_PRINTS = new Set(["-print", "-print0", "-ls", "-quit"]);

/** `args`: what follows `find`, with a removing action in it; `kept`: real paths. Only the places
 * above the kept files are looked at, so this is quick in any tree. Undefined when find cannot say it. */
export function findReaches(given: string[], cwd: string, kept: string[], removers: Set<string>): boolean | undefined {
  // The shell parser takes a `)` away that stands alone.
  let open = 0;
  const args = given.map((arg) => {
    if (arg === "(") open++;
    return arg === "" && open > 0 && open-- ? ")" : arg;
  });
  const first = args.findIndex((arg, index) => /^[-(!,]/.test(arg) && !(/^-[HLP]$/.test(arg) && index === 0));
  const starts = args.slice(0, first).filter((arg) => !/^-[HLP]$/.test(arg));
  const options = args.slice(0, first).filter((arg) => /^-[HLP]$/.test(arg));
  if (args.some((arg) => /[$`]/.test(arg)) || starts.some((arg) => /^~|[*?[{]/.test(arg))) return undefined;
  const deletes = args.includes("-delete");
  const depths: string[] = [];
  const tests: string[] = [];
  for (let index = first; index < args.length; index++) {
    const arg = args[index];
    if (/^-exec(?:dir)?$/.test(arg)) {
      if (!removers.has(basename(args[index + 1] ?? ""))) return undefined;
      while (index < args.length && args[index] !== ";" && args[index] !== "+") index++;
      tests.push("-print");
    } else if (/^-(?:max|min)depth$/.test(arg)) depths.push(arg, args[++index] ?? "");
    else if (arg === "-delete") tests.push("-print");
    // With -delete, find goes through a folder before the folder itself, and then -prune stops nothing.
    else if (FIND_PRINTS.has(arg) || /^-(?:depth|d)$/.test(arg) || deletes && arg === "-prune") tests.push("-true");
    else if (/^-[a-z]/.test(arg) && !FIND_TESTS.test(arg)) return undefined;
    else tests.push(arg);
  }
  for (const start of starts.length ? starts : ["."]) {
    const folder = realPath(toolTargetPath(cwd, start));
    for (const path of kept) {
      if (!isAbove(folder, path)) continue;
      const names = relative(folder, path).split("/").filter(Boolean);
      const base = start.replace(/(?<=.)\/+$/, "");
      const chain = [start, ...names.map((_name, index) => [base === "/" ? "" : base, ...names.slice(0, index + 1)].join("/"))];
      const only = chain.flatMap((name, index) => [...(index ? ["-o"] : []), "-path", name.replace(/[\\*?[]/g, "\\$&")]);
      const out = ask("find", [...options, start, ...depths, "!", "(", ...only, ")", "-prune", "-o", "(", ...tests, ")"], cwd);
      if (out === undefined) return undefined;
      const hits = out.split("\n").filter(Boolean).map((line) => removed(cwd, line));
      // -delete leaves a folder that is not empty; rm -r does not.
      if (hits.some((hit) => deletes ? hit === path : isAbove(hit, path))) return true;
    }
  }
  return false;
}
