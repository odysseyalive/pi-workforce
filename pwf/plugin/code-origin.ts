/** Whose code is in the file just edited: human code decides how new code in it is written, AI code
 * ranks below it even when it is newer. Ported from opencode-workforce `owf/plugin/code-origin.js`.
 *
 * Fail-open: anything that goes wrong means no report. HEAD is blamed, never the file on disk, because
 * git would run the project's filters over that; the plugin reads the file and carries the lines over. */
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { gitInTime, gitPath, gitRoot, readable, readPlain } from "./git.ts";
import { reportDegrade } from "./report.ts";

/** The mark of an AI commit that Workforce for Claude Code, OpenCode and Pi share. */
export const AI_MARK = /^(?:Co-Authored-By:[ \t]*Claude\b(?:[^<\n\r\u2028\u2029]*<noreply@anthropic\.com>|(?: Code)?(?: (?:Opus|Sonnet|Haiku|Fable|Instant|[0-9.]+))+(?: \([^)\n\r\u2028\u2029]*\))?(?: <[^>\n\r\u2028\u2029]*>)?)[ \t]*$|Claude-Session:[ \t]*https:\/\/claude\.ai\/|(?:[^\w\s]{1,4} )?Generated with \[Claude Code\](?:\(|[ \t]*$))/im;
// What git searches the messages for: a little more than the mark. The auto-commit example that comes
// with Pi begins its subject with [pi]; Pi itself and Workforce write no mark.
const MAY_BE_AI = "Co-Authored-By:[[:blank:]]*Claude|Claude-Session:|Generated with \\[Claude Code\\]|^\\[pi\\] ";
const MAX_MESSAGE = 20000;
const SETTING = ".pi/workforce/code-origin.json";
const ENTRY = "workforce-code-origin";
const TOTAL_MS = 2000;
const CHECK_MS = 300; // for the checks that Pi waits for
const MAX_LISTS = 8; // of ignored revisions
export const MAX_LINES = 10000;
const MAX_RANGES = 5; // of each kind, so that a report stays below about 90 tokens

// All that the example writes: a subject of at most 50 characters after the prefix, or 50 and three dots.
const PI_COMMIT = /^\[pi\] (?:[^\n]{1,50}|[^\n]{50}\.\.\.)\n*$/;

/** The mark stands at the end of a message, so of a long one that part is looked at. */
export const isAi = (message: string): boolean => PI_COMMIT.test(message) || AI_MARK.test(message.slice(-MAX_MESSAGE));

function linesOf(text: string): string[] {
  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function ranges(lines: number[]): string {
  const spans: number[][] = [];
  for (const line of lines) {
    const last = spans[spans.length - 1];
    if (last && line === last[1] + 1) last[1] = line;
    else spans.push([line, line]);
  }
  return spans.slice(0, MAX_RANGES).map(([from, to]) => from === to ? String(from) : `${from}-${to}`).join(", ") +
    (spans.length > MAX_RANGES ? `, +${spans.length - MAX_RANGES} more` : "");
}

/** For each line of `now`, the index of the line of `then` it still is, or -1. The same start and end
 * first, then the lines that occur once on both sides and in the same order, each grown over its equal
 * neighbours. A line in doubt is -1: unknown is said, a wrong author is not. */
export function carryLines(then: string[], now: string[]): number[] {
  const out: number[] = new Array(now.length).fill(-1);
  let from = 0;
  while (from < then.length && from < now.length && then[from] === now[from]) { out[from] = from; from += 1; }
  let a = then.length;
  let b = now.length;
  while (a > from && b > from && then[a - 1] === now[b - 1]) out[--b] = --a;

  const once = (lines: string[], end: number) => {
    const seen = new Map<string, number>();
    for (let at = from; at < end; at += 1) seen.set(lines[at], seen.has(lines[at]) ? -1 : at);
    return seen;
  };
  const before = once(then, a);
  // The longest run of pairs that rises on both sides, by patience sorting.
  type Pair = { old: number; at: number; left?: Pair };
  const piles: Pair[] = [];
  for (const [line, at] of once(now, b)) {
    const old = before.get(line);
    if (at < 0 || old === undefined || old < 0) continue;
    let low = 0;
    let high = piles.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (piles[mid].old < old) low = mid + 1;
      else high = mid;
    }
    piles[low] = { old, at, left: piles[low - 1] };
  }
  for (let pair: Pair | undefined = piles[piles.length - 1]; pair; pair = pair.left) out[pair.at] = pair.old;
  for (let at = from + 1; at < b; at += 1) {
    const old = out[at - 1] + 1;
    if (out[at] < 0 && old > 0 && old < a && then[old] === now[at]) out[at] = old;
  }
  for (let at = b - 2; at >= from; at -= 1) {
    const old = out[at + 1] - 1;
    if (out[at] < 0 && old >= from && then[old] === now[at]) out[at] = old;
  }
  return out;
}

// The files, and the repositories with a history, for which git took longer than the limit. It is not
// asked about them again, so that the wait comes once.
const slow = new Set<string>();

type Marked = { commits: Set<string>; first: number };
let marked: { key: string; value: Promise<Marked | undefined> } | undefined;

/** The commits with an AI mark and the time of the first one, kept for one HEAD. Git searches the
 * messages itself and prints only those that may have one. A history too long for the time limit has no answer. */
function markedCommits(root: string, head: string, timeout: number): Promise<Marked | undefined> {
  const key = `${root}\0${head}`;
  if (marked?.key !== key) {
    marked = { key, value: gitInTime(root, timeout, ["-c", "i18n.logOutputEncoding=UTF-8", "log", "--no-notes", "-i", "-E",
      `--grep=${MAY_BE_AI}`, "-z", "--format=%H %ct %B", head]).then((log) => {
      if (log === undefined) return undefined;
      const found: Marked = { commits: new Set(), first: Infinity };
      for (const row of log.toString().split("\0")) {
        const [, sha, time, message] = /^(\w+) (\d+) ([^]*)$/.exec(row) ?? [];
        if (!sha || !isAi(message)) continue;
        found.commits.add(sha);
        found.first = Math.min(found.first, Number(time));
      }
      return found;
    }) };
  }
  return marked.value;
}

/** What the project says about unmarked commits after the first AI commit. */
function settled(cwd: string, fault: (why: string) => void): "human" | "ai" | undefined {
  const path = join(cwd, SETTING);
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  try {
    const value = JSON.parse(String(readPlain(path))).unmarked_after_ai;
    if (value === "human" || value === "ai") return value;
  } catch { /* said below */ }
  fault(`${SETTING} is ignored: it must be {"unmarked_after_ai": "human"} or {"unmarked_after_ai": "ai"}`);
  return undefined;
}

/** The report for one file of the project, or "". Only a file with lines of both kinds gets one: with one
 * kind there is nothing to choose. */
export async function originReport(cwd: string, path: string, fault: (why: string) => void): Promise<string> {
  const from = Date.now();
  const end = from + TOTAL_MS;
  try {
    const top = realpathSync(cwd);
    const named = resolve(cwd, path);
    const file = realpathSync(named);
    const root = gitRoot(top);
    if (!root || slow.has(root) || slow.has(file) || !file.startsWith(join(top, sep)) || gitRoot(dirname(file)) !== root) return "";
    // One character for each byte, so that bytes which are not UTF-8 stay different.
    const text = readPlain(named)?.toString("latin1");
    if (text === undefined || text.includes("\0")) return "";
    const disk = linesOf(text);
    // On a slow disk these checks would hold up Pi with every file, so a repository gets one try.
    const late = (since: number) => Date.now() - since > CHECK_MS && Boolean(slow.add(root));
    if (disk.length > MAX_LINES || !readable(root) || late(from)) return "";

    const git = (...args: string[]) => gitInTime(root, end - Date.now(), args);
    // A timer can end a moment before the clock says so.
    const none = (asked: string) => { if (Date.now() > end - 20) slow.add(asked); return ""; };
    const place = await git("rev-parse", "--show-toplevel", "--is-shallow-repository", "HEAD");
    const [home, shallow, head] = String(place).split("\n");
    if (home !== root || !/^[0-9a-f]{40,64}$/.test(head)) return none(root);
    // Lists of revisions that blame passes over, which gives their lines to another commit. The empty name
    // in the call below drops them, but git reads them first. The one here gives `config` something to print.
    const listed = await git("-c", "blame.ignoreRevsFile=", "config", "-z", "--type=path", "--get-all", "blame.ignoreRevsFile");
    if (!listed) return none(root);
    const lists = listed.toString().split("\0").filter(Boolean);
    const since = Date.now();
    if (lists.length > MAX_LISTS || lists.some((list) => !readPlain(gitPath(root, list)) || late(since))) return "";
    const marks = markedCommits(root, head, end - Date.now());
    const blaming = git("blame", "--no-textconv", "--ignore-revs-file=", "--porcelain", head, "--", file.slice(join(root, sep).length));
    const ai = await marks;
    if (!ai) return none(root);
    const blame = (await blaming)?.toString("latin1");
    if (blame === undefined) return none(file);

    const then: string[] = [];
    const commits: string[] = [];
    const times = new Map<string, number>();
    const oldest = new Set<string>();
    let sha = "";
    for (const line of blame.split("\n")) {
      if (line.startsWith("\t")) { then.push(line.slice(1).replace(/\r$/, "")); commits.push(sha); }
      else if (/^[0-9a-f]{40,64} \d/.test(line)) sha = line.slice(0, line.indexOf(" "));
      else if (line.startsWith("committer-time ")) times.set(sha, Number(line.slice(15)));
      else if (line === "boundary") oldest.add(sha);
    }
    const setting = settled(cwd, fault);
    const cut = shallow === "true";
    const kind = (commit: string) => {
      // The oldest commit of a shallow clone stands for all that came before it.
      if (cut && oldest.has(commit)) return undefined;
      if (ai.commits.has(commit)) return "ai";
      if (times.get(commit)! >= ai.first) return setting;
      return cut && setting !== "human" ? undefined : "human"; // an AI commit may lie before the cut
    };
    const human: number[] = [];
    const machine: number[] = [];
    carryLines(then, disk).forEach((old, at) => {
      const who = old < 0 ? undefined : kind(commits[old]);
      if (who) (who === "human" ? human : machine).push(at + 1);
    });
    // A lone bracket or a blank line shows nobody's way to write.
    const says = (line: number) => /[\p{L}\d]/u.test(Buffer.from(disk[line - 1], "latin1").toString());
    if (!human.some(says) || !machine.some(says)) return "";
    return `[workforce] By commit marks in git, this file as it is now: human lines ${ranges(human)}; AI lines ${ranges(machine)}` +
      (human.length + machine.length < disk.length ? "; other lines are not committed or not marked" : "") +
      ". Write new code the way the human lines do.";
  } catch { return ""; }
}

/** The report stands in the result of the first edit of a file that went well (`P04.MUTATE`: tool_result
 * patches what the model reads). An agent is a session of its own and hears it too. */
export function registerCodeOrigin(pi: any): void {
  const sessions = new Map<string, Set<string>>();
  // The entries survive a reload and a resume.
  const seenIn = (ctx: any): Set<string> => {
    const session = ctx.sessionManager.getSessionId();
    let seen = sessions.get(session);
    if (!seen) {
      seen = new Set((ctx.sessionManager.getEntries?.() ?? []).filter((entry: any) => entry?.type === "custom" && entry.customType === ENTRY)
        .map((entry: any) => entry.data?.file));
      sessions.set(session, seen);
    }
    return seen;
  };
  pi.on("tool_result", async (event: any, ctx: any) => {
    try {
      // The result of a nested call goes to the script that made it, not to the model.
      if (process.env.PI_WORKFORCE_CODE_ORIGIN === "off" || event.isError || event.parentToolCallId ||
        !["edit", "write"].includes(event.toolName)) return undefined;
      const path = String(event.input?.path ?? "");
      const file = resolve(ctx.cwd, path);
      const seen = seenIn(ctx);
      if (!path || seen.has(file)) return undefined;
      seen.add(file);
      const text = await originReport(ctx.cwd, path, (message) => reportDegrade({ ctx, where: "code_origin", message, short: message }));
      if (text) pi.appendEntry?.(ENTRY, { file });
      return text ? { content: [...(event.content ?? []), { type: "text", text }] } : undefined;
    } catch { return undefined; }
  });
}
