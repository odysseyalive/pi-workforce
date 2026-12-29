/** Says when an open handoff names another commit than HEAD, ported from opencode-workforce stale.js.
 * Whatever cannot be read or asked is silence: this check never holds up a prompt. */
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { gitAtRoot, gitRoot, keyValue } from "./handoff-model.ts";
import { jobState } from "./heal.ts";

const READ_LIMIT = 16 * 1024; // the key lines stand at the top of JOB.md
const NAMED = 5;

function startOf(path: string): string {
  // Without O_NONBLOCK a named pipe would hold up the prompt.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return "";
    const buffer = Buffer.alloc(READ_LIMIT);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, READ_LIMIT, 0));
  } finally { closeSync(fd); }
}

/** The open handoffs with a usable `head:` line, newest first. No link is followed. */
function openHandoffs(top: string): { name: string; head: string }[] {
  const jobs = join(top, ".pi", "workforce", "jobs");
  const found: { name: string; head: string }[] = [];
  for (const name of readdirSync(jobs).sort().reverse()) {
    if (!/^handoff-[A-Za-z0-9._-]+$/.test(name)) continue;
    try {
      const path = join(jobs, name, "JOB.md");
      if (realpathSync(path) !== path) continue;
      const text = startOf(path);
      const head = keyValue(text, "head").toLowerCase();
      if (jobState(text) === "open" && /^[0-9a-f]{7,40}$/.test(head)) found.push({ name, head });
    } catch { /* no readable JOB.md */ }
  }
  return found;
}

/** The line for the system prompt, or "". It leaves out the current HEAD: a text that changes with
 * every commit would make the provider read the whole conversation anew. */
export function staleHandoffLine(cwd: string): string {
  try {
    const top = realpathSync(cwd);
    const open = openHandoffs(top);
    const root = open.length ? gitRoot(top) : undefined;
    if (!root) return "";
    const current = gitAtRoot(root, 2000, "rev-parse", "--verify", "HEAD");
    if (!/^[0-9a-f]{40,64}$/.test(current)) return "";
    const stale = open.filter((row) => !current.startsWith(row.head));
    if (!stale.length) return "";
    const names = stale.slice(0, NAMED).map((row) => `${row.name} at ${row.head.slice(0, 12)}`).join(", ") +
      (stale.length > NAMED ? ` and ${stale.length - NAMED} more` : "");
    return stale.length === 1
      ? `State record stale: the open handoff ${names} does not name the current commit. Update that handoff, or fold it ` +
        "into a new one, before you rely on it. Leave it as it is if another session that is still running wrote it."
      : `State record stale: the open handoffs ${names} do not name the current commit. Update those handoffs, or fold them ` +
        "into a new one, before you rely on them. Leave one as it is if another session that is still running wrote it.";
  } catch { return ""; }
}
