/** Says when an open handoff names another commit than HEAD, ported from opencode-workforce stale.js.
 * Whatever cannot be read or asked is silence: this check never holds up a prompt. */
import { realpathSync } from "node:fs";
import { askAtRoot, GIT_FAILED, gitAtRoot, gitRoot, readable } from "./git.ts";
import { keyValue } from "./handoff-model.ts";
import { jobFolders, jobState, startOfJob } from "./heal.ts";

const NAMED = 5;

/** The open handoffs with a usable `head:` line, newest first. No link is followed. */
function openHandoffs(top: string): { name: string; head: string }[] {
  const found: { name: string; head: string }[] = [];
  for (const name of jobFolders(top).sort().reverse()) {
    const text = startOfJob(top, name) ?? "";
    const head = keyValue(text, "head").toLowerCase();
    if (jobState(text) === "open" && /^[0-9a-f]{7,40}$/.test(head)) found.push({ name, head });
  }
  return found;
}

/** Whether HEAD's history holds a commit. Throws when git gives another answer than yes, no or "there is none". */
function inHistory(root: string, timeout: number, commit: string, current: string): boolean {
  const { error, status, stderr } = askAtRoot(root, timeout, "merge-base", "--is-ancestor", commit, current);
  const wrong = error ? [] : stderr.split("\n").filter((line) => GIT_FAILED.test(line));
  if (status === 128 && wrong.length === 1 && RegExp(`^fatal: Not a valid (?:object|commit) name ${commit}$`).test(wrong[0])) return false;
  if (error || wrong.length || status !== 0 && status !== 1) throw error ?? new Error("git gave no answer");
  return status === 0;
}

/** The line for the system prompt, or "", about these handoffs or all. It leaves out the current HEAD: a
 * text that changes with every commit would make the provider read the whole conversation anew. */
export function staleHandoffLine(cwd: string, only?: string[]): string {
  try {
    const until = Date.now() + 2000;
    const left = (): number => Math.max(1, until - Date.now());
    const top = realpathSync(cwd);
    const open = openHandoffs(top).filter((row) => only?.includes(row.name) ?? true);
    const root = open.length ? gitRoot(top) : undefined;
    if (!root || !readable(root)) return "";
    const current = gitAtRoot(root, left(), "rev-parse", "--verify", "HEAD");
    if (!/^[0-9a-f]{40,64}$/.test(current)) return "";
    const known = new Map<string, boolean>();
    const [newer, lost]: string[][] = [[], []];
    for (const { name, head } of open.filter((row) => !current.startsWith(row.head)).slice(0, NAMED)) {
      if (!known.has(head)) known.set(head, inHistory(root, left(), head, current));
      (known.get(head) ? newer : lost).push(`${name} at ${head.slice(0, 12)}`);
    }
    const one = (row: string): string => `The open handoff ${row.replace(" at ", " was written at ")}`;
    const lines: string[] = [];
    if (newer.length === 1) {
      lines.push(`${one(newer[0])}, and there are newer commits. Before you rely on it, look at git log ${newer[0].split(" at ")[1]}..HEAD.`);
    } else if (newer.length) {
      lines.push(`These open handoffs were written at older commits: ${newer.join(", ")}. Before you rely on one, look at git log <its commit>..HEAD.`);
    }
    if (lost.length === 1) lines.push(`${one(lost[0])}, which is not in the history of the current commit.`);
    else if (lost.length) lines.push(`These open handoffs were written at commits that are not in the history of the current commit: ${lost.join(", ")}.`);
    return lines.join(" ");
  } catch { return ""; }
}
