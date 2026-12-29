/** One active copy of the plugin. With a personal and a project install Pi loads both copies, and a
 * tool that two copies register stops Pi (P14.DUPLICATE_TOOL). The user's own copy is the one that
 * runs: a project's copy waits until the session starts and then stands down for it.
 *
 * It cannot decide sooner: which copy loads first differs (P14.LOAD_ORDER). At session_start Pi names
 * every copy that really loaded (P14.COPY_VISIBLE), so no marker of ours can be stale or false, and
 * what a copy registers then still works (P14.LATE_REGISTRATION). */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHECKOUT, agentDir, ownPath } from "./config.ts";

// Pi keeps this module for a new session and loads it again on /reload, so the user is told once per load.
let told = false;

export function startOneCopy(pi: ExtensionAPI, start: (pi: ExtensionAPI) => void): void {
  const personal = realFile(join(agentDir(), "extensions", "workforce", "index.ts"));
  if (CHECKOUT || !personal || personal === realFile(fileURLToPath(new URL("./index.ts", import.meta.url)))) {
    start(pi);
    return;
  }
  // The files of a personal install are there. That does not say that Pi loaded them: they can be
  // switched off in Pi's settings, and an agent starts with one named copy.
  let started: Array<(event: any, ctx: any) => unknown> | undefined;
  pi.on("session_start", async (event, ctx) => {
    if (!started) {
      if (personalCopyLoaded(pi, personal)) {
        if (!told && ctx.hasUI) ctx.ui.notify(notice(), "info");
        told = true;
        return;
      }
      const handlers: NonNullable<typeof started> = [];
      const on = (name: string, handler: any) => name === "session_start" ? handlers.push(handler) : (pi.on as any)(name, handler);
      start(Object.assign(Object.create(pi), { on }));
      started = handlers;
    }
    // Pi does not call a session_start handler that is added during session_start. As Pi does, one
    // that fails does not keep the others from running.
    const failures: unknown[] = [];
    for (const handler of started) {
      try { await handler(event, ctx); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
  });
}

/** Every version of the plugin registers commands while it loads, so this also finds an older copy. */
function personalCopyLoaded(pi: ExtensionAPI, personal: string): boolean {
  return (pi.getCommands?.() ?? []).some((command) => command.source === "extension" && realFile(command.sourceInfo.path) === personal);
}

function realFile(path: string): string | undefined {
  try { return realpathSync(path); } catch { return undefined; }
}

function notice(): string {
  const [personal, own] = [join(agentDir(), "workforce", "VERSION"), ownPath("VERSION")].map(version);
  const [ofPersonal, ofOwn] = personal === own ? ["", ""] : [` (version ${personal})`, ` (version ${own})`];
  return `Workforce runs from your personal install${ofPersonal}, because your own copy goes before a project's. This project's copy${ofOwn} is not used.`;
}

/** The project's file can say anything, and be a link to a device that never ends; only a version is shown. */
function version(path: string): string {
  let file: number | undefined;
  try {
    if (!statSync(path).isFile()) return "unknown";
    file = openSync(path, "r");
    const bytes = Buffer.alloc(64);
    const text = bytes.toString("utf8", 0, readSync(file, bytes)).trim();
    return /^[0-9][\w.+-]{0,30}$/.exec(text)?.[0] ?? "unknown";
  } catch { return "unknown"; } finally { if (file !== undefined) closeSync(file); }
}
