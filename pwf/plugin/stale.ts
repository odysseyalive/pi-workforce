/** Says when an open handoff names another commit than HEAD, ported from opencode-workforce stale.js.
 * Whatever cannot be read or asked is silence: this check never holds up a prompt. */
import { realpathSync } from "node:fs";
import { gitAtRoot, gitRoot, keyValue } from "./handoff-model.ts";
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

/** The line for the system prompt, or "", without the handoffs in `leaveOut`. It leaves out the current
 * HEAD: a text that changes with every commit would make the provider read the whole conversation anew. */
export function staleHandoffLine(cwd: string, leaveOut: string[] = []): string {
  try {
    const top = realpathSync(cwd);
    const open = openHandoffs(top).filter((row) => !leaveOut.includes(row.name));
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
