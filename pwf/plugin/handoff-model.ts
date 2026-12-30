/** The model a handoff was written with: written into JOB.md, and selected again at pick-up. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { onlyPicksUp } from "./checklist.ts";
import { jobState } from "./heal.ts";
import { askAboutList, visible } from "./hooks.ts";
import { billingLinesForProviders, THINKING_LEVELS } from "./model-modes.ts";
import { GIT_ASKS, GIT_FAILED } from "./removal-check.ts";
import { reportDegrade, reportNotice } from "./report.ts";
import { splitQuoted } from "./short-text.ts";
import { assertNoLinkedFolder, atomicBytes, paths, readBytesNoFollow } from "./state.ts";

export const HANDOFF_MODEL_ENTRY = "workforce-handoff-model";
const MODEL_RX = /^[^/\x00-\x1f\x7f-\x9f]+\/[^\x00-\x1f\x7f-\x9f]+$/;
const LOAD_COMMAND_RX = /\bhandoff(?:_engine\.py)?["']?\s+load\b/;
// What handoff_engine.py prints: after a load, or for an older handoff that has no items.json.
const LOADED_RX = /^(?:handoff: loaded|pwf handoff: no items\.json in) (.+)$/m;

/** JOB.md up to its first section, where the key lines are. */
function headOf(text: string): string {
  const section = text.search(/^## /m);
  return section === -1 ? text : text.slice(0, section);
}

export function keyValue(text: string, key: string): string {
  return new RegExp(`^${key}:[ \\t]*([^\\r\\n]*)`, "m").exec(headOf(text))?.[1].trim() ?? "";
}

/** JOB.md with its `model:` and `thinking:` lines written or corrected; the rest stays as it is. */
export function withModelLines(text: string, model: string, thinking: string): string {
  let head = headOf(text);
  const rest = text.slice(head.length);
  const eol = head.includes("\r\n") ? "\r\n" : "\n";
  const put = (key: string, value: string, after: string[]): void => {
    const line = `${key}: ${value}`;
    const at = [key, ...after].map((name) => new RegExp(`^${name}:[^\\r\\n]*`, "m"))
      .find((rx) => rx.test(head));
    if (at) head = head.replace(at, (old) => old.startsWith(`${key}:`) ? line : old + eol + line);
  };
  put("model", model, ["account", "session"]);
  put("thinking", thinking, ["model"]);
  return head + rest;
}

interface Job { name: string; path: string; mode: number; signature: string }

function handoffJobs(cwd: string): Job[] {
  const jobs = paths(cwd).jobs;
  let names: string[] = [];
  try { names = readdirSync(jobs).filter((name) => name.startsWith("handoff-")); } catch { return []; }
  const out: Job[] = [];
  for (const name of names) {
    const path = join(jobs, name, "JOB.md");
    try {
      if (!lstatSync(join(jobs, name)).isDirectory()) continue;
      const stat = lstatSync(path);
      if (stat.isFile()) {
        out.push({ name, path, mode: stat.mode & 0o777, signature: [stat.ino, stat.size, stat.ctimeMs].join(":") });
      }
    } catch { /* a folder without a JOB.md is not a handoff */ }
  }
  return out;
}

/** The handoffs of this project whose folder or JOB.md the text names by path, in text order. */
export function namedHandoffs(cwd: string, text: string): Job[] {
  const jobs = paths(cwd).jobs;
  const inProject = relative(cwd, jobs);
  const bases = [jobs, inProject, "./" + inProject];
  try { bases.push(realpathSync(jobs)); } catch { /* no jobs folder: nothing is named */ }
  const home = process.env.HOME || homedir();
  if (jobs.startsWith(home + "/")) bases.push("~" + jobs.slice(home.length));
  const found: Array<{ at: number; job: Job }> = [];
  for (const job of handoffJobs(cwd)) {
    for (const base of bases) {
      const path = `${base}/${job.name}`;
      for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
        // Part of a longer path or name is another file: /other/project/.pi/..., handoff-1-old.
        if (/[\w./~-]$/.test(text.slice(0, at)) || /^(?:[\w-]|\.\w)/.test(text.slice(at + path.length))) continue;
        found.push({ at, job });
        break;
      }
    }
  }
  return found.sort((a, b) => a.at - b.at).map((hit) => hit.job)
    .filter((job, index, all) => all.findIndex((other) => other.name === job.name) === index);
}

const PICK_UP_RX = /\b(?:continue|continuing|resume|resuming|pick(?:ing)?\s+(?:\w+\s+)?up|carry\s+on|go\s+on|keep\s+going|take\s+over|work\s+(?:from|on)|start\s+(?:from|with)|finish)\b/i;

/** True when text that names a handoff wants to go on with it, not only to look at it. When this
 * misses one, loading the handoff still switches. */
export function asksToPickUp(text: string): boolean {
  const words = text.replace(/\S*\/\S*/g, " ").replace(/[^\p{L}]+/gu, " ").trim();
  return !words || PICK_UP_RX.test(words);
}

export interface NamedHandoff {
  /** The handoff's folder, or the path as typed when there is no handoff at it. */
  folder?: string;
  missing?: string;
  /** The text asks for something else as well. */
  more: boolean;
}

/** The handoff that `/handoff <text>` is to go on with. Undefined when the text names no path, or
 * wants something else with it, such as an update of the handoff: that is for the skill. */
export function handoffToLoad(cwd: string, text: string): NamedHandoff | undefined {
  const words = splitQuoted(text).filter((word) => !word.startsWith("--"));
  const rest = words.filter((word) => !word.includes("/")).join(" ");
  if (!asksToPickUp(rest)) return undefined;
  const jobs = paths(cwd).jobs;
  const inJobs = (path: string): boolean => {
    const rel = relative(jobs, path);
    return !rel.startsWith("..") && !isAbsolute(rel);
  };
  const more = Boolean(rest) && !onlyPicksUp(`${rest} PATH`, "PATH#");
  const [named] = namedHandoffs(cwd, text);
  if (named) return { folder: dirname(named.path), more };
  for (const word of words.filter((word) => word.includes("/"))) {
    const typed = word.replace(/(?<=[^./])[.,:;!?)]+$/, "");
    const path = resolve(cwd, typed);
    const folder = ["items.json", "JOB.md"].includes(basename(path)) ? dirname(path) : path;
    if (inJobs(folder) && folder !== jobs && ["items.json", "JOB.md"].some((name) => existsSync(join(folder, name)))) {
      return { folder, more };
    }
    if (inJobs(path) || !more) return { missing: typed, more: false };
  }
  return undefined;
}

/** The nearest folder at or above this one with a .git. A clone cannot bring a .git, but it can bring
 * a folder that git takes for a repository, with settings of its own that start programs. */
export function gitRoot(folder: string): string | undefined {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return dir;
    if (dir === dirname(dir)) return undefined;
  }
}

/** Git, started at the root of a repository so that the project's settings and files start no program and
 * no connection. */
export function askAtRoot(root: string, timeout: number, ...args: string[]): SpawnSyncReturns<string> {
  const kept = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") || /^GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)$/.test(name));
  return spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit", ...args],
    { cwd: root, env: { ...Object.fromEntries(kept), ...GIT_ASKS, GIT_CEILING_DIRECTORIES: dirname(root) }, encoding: "utf8", timeout });
}

/** What it prints, without the line break that git puts at the end: a name can begin or end with a blank.
 * Throws when git fails or prints an error. */
export function gitAtRoot(root: string, timeout: number, ...args: string[]): string {
  const result = askAtRoot(root, timeout, ...args);
  if (result.error || result.status !== 0 || GIT_FAILED.test(result.stderr)) throw result.error ?? new Error("git gave no answer");
  return result.stdout.replace(/\n$/, "");
}

/** Those of the handoffs that came with the repository: git tracks something in them, or nobody can tell
 * (`tracked` in handoff_engine.py). Git is asked once for all, at the root of the project's own
 * repository, nowhere below it. */
export function cameWithRepository(project: string, folders: string[], timeout = 5000): string[] {
  try {
    const top = realpathSync(project);
    const root = gitRoot(top);
    const places = new Map<string, string>();
    for (const folder of folders) {
      const real = realpathSync(folder);
      if (gitRoot(real) !== root || root && real !== join(top, relative(project, folder))) continue; // a symlink on the way
      places.set(folder, relative(root ?? real, real));
    }
    if (root && places.size) {
      if (gitAtRoot(root, timeout, "rev-parse", "--show-toplevel") !== root) return folders;
      // A disk that ignores case also reads a job.md as JOB.md.
      const listed = gitAtRoot(root, timeout, "ls-files", "-z", "--", ...[...places.values()].map((place) => `:(literal,icase)${place}`))
        .toLowerCase().split("\0");
      for (const [folder, place] of places) {
        if (listed.some((name) => `${name}/`.startsWith(`${place.toLowerCase()}/`))) places.delete(folder);
      }
    }
    return folders.filter((folder) => !places.has(folder));
  } catch { return folders; }
}

/** Whether these words were given to Pi when it was started. Any shell command can do that, so they are
 * not words that the user typed in the window. */
export function onCommandLine(text: string): boolean {
  const plain = (words: string): string => words.trim().replace(/\s+/g, " ");
  // Pi puts the text of an @file before the first message, between tags of its own.
  return process.argv.slice(2).some((arg) => plain(arg) === plain(text) || arg.startsWith("@") && text.trimStart().startsWith("<file name="));
}

interface SessionState { seen: Map<string, string>; done: Set<string>; refused: Set<string>; chosen: boolean }

export interface HandoffModel {
  /** The user typed this text: switch when it names an open handoff. `whole` is all they typed. */
  typed: (ctx: ExtensionContext, text: string, whole?: string) => Promise<void>;
  /** The load command printed this: switch to the model of the handoff it loaded. `typed` is the
   * command of the user that loaded it; without it the model did, and the user is asked. */
  loaded: (ctx: ExtensionContext, output: string, typed?: string) => Promise<void>;
}

/** Main session only: the caller registers this after the return for child sessions. */
export function registerHandoffModel(pi: ExtensionAPI): HandoffModel {
  const states = new Map<string, SessionState>();
  let switching = false;

  const degrade = (ctx: ExtensionContext, error: unknown): void =>
    reportDegrade({ ctx, where: "handoff_model", error });
  const remember = (data: { chosen: true } | { handoff: string }): void => {
    (pi as any).appendEntry?.(HANDOFF_MODEL_ENTRY, data);
  };
  // The entries survive a reload and a restart; Pi does not record who chose a model.
  const stateOf = (ctx: ExtensionContext): SessionState => {
    const session = ctx.sessionManager.getSessionId();
    let state = states.get(session);
    if (!state) {
      state = { seen: new Map(handoffJobs(ctx.cwd).map((job) => [job.name, job.signature])),
        done: new Set(), refused: new Set(), chosen: false };
      for (const entry of (ctx.sessionManager.getEntries?.() ?? []) as any[]) {
        if (entry?.type !== "custom" || entry.customType !== HANDOFF_MODEL_ENTRY) continue;
        if (entry.data?.chosen) state.chosen = true;
        if (typeof entry.data?.handoff === "string") state.done.add(entry.data.handoff);
      }
      states.set(session, state);
    }
    return state;
  };
  const choose = (ctx: ExtensionContext): void => {
    const state = stateOf(ctx);
    if (state.chosen) return;
    state.chosen = true;
    remember({ chosen: true });
  };

  const writeLines = (ctx: ExtensionContext): void => {
    const state = stateOf(ctx);
    const changed = handoffJobs(ctx.cwd).filter((job) => state.seen.get(job.name) !== job.signature);
    for (const job of changed) {
      state.seen.set(job.name, job.signature);
      if (!ctx.model) continue;
      // One character per byte, so bytes that are not valid UTF-8 stay as they are.
      const text = readBytesNoFollow(job.path).toString("latin1");
      if (jobState(text) !== "open" || keyValue(text, "session") !== ctx.sessionManager.getSessionId()) continue;
      const model = Buffer.from(`${ctx.model.provider}/${ctx.model.id}`).toString("latin1");
      const next = withModelLines(text, model, pi.getThinkingLevel());
      if (next === text) continue;
      assertNoLinkedFolder(ctx.cwd, job.path);
      atomicBytes(job.path, Buffer.from(next, "latin1"), job.mode);
      const written = handoffJobs(ctx.cwd).find((other) => other.name === job.name);
      if (written) state.seen.set(job.name, written.signature);
    }
  };

  /** Only words typed in the window are the user's: elsewhere any shell command can write them. */
  const byUser = (ctx: ExtensionContext, words: string | undefined): boolean =>
    words !== undefined && ctx.mode === "tui" && !onCommandLine(words);
  const maySwitch = async (ctx: ExtensionContext, wanted: string, thinking: string): Promise<boolean> => {
    if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui?.select !== "function") return false;
    const named = (login: string, id: string, level: string): string => {
      const [model, provider] = [id, login].map((word) => /^[\w./:@+-]+$/.test(word) ? word : visible(JSON.stringify(word)));
      return `${model} through your ${provider} login, thinking ${level}`;
    };
    const slash = wanted.indexOf("/");
    const level = pi.getThinkingLevel();
    return await askAboutList(ctx, { noun: "line", answers: ["Not now", "Switch to it"],
      intro: "A handoff was loaded, and not by you in this window. It was written with another model or thinking level than this session has:",
      lines: [`The handoff names: ${named(wanted.slice(0, slash), wanted.slice(slash + 1), thinking || level)}`,
        `This session has: ${ctx.model ? named(ctx.model.provider, ctx.model.id, level) : "no model"}`],
      question: [...billingLinesForProviders([wanted.slice(0, slash)]), "Switch this session to it?"].join("\n") }) === "Switch to it";
  };

  const pickUp = async (ctx: ExtensionContext, job: Job, text: string, agreed: boolean): Promise<void> => {
    const state = stateOf(ctx);
    const wanted = keyValue(text, "model");
    // The user can still pick up a handoff themselves that they did not agree to when the model loaded it.
    if (!wanted || state.done.has(job.name) && !(agreed && state.refused.delete(job.name))) return;
    state.done.add(job.name);
    if (agreed) remember({ handoff: job.name });
    const say = (message: string): void => reportNotice({ ctx, message });
    const thinking = keyValue(text, "thinking");
    const now = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    const stays = `so ${now || "the current model"} stays`;
    if (!MODEL_RX.test(wanted) || (thinking && !THINKING_LEVELS.includes(thinking as any))) {
      say(`The model or thinking line of the handoff cannot be read, ${stays}.`);
      return;
    }
    const level = pi.getThinkingLevel();
    if (wanted === now && (!thinking || thinking === level)) return;
    if (cameWithRepository(ctx.cwd, [dirname(job.path)]).length) {
      say(`The handoff names ${wanted}, but it came with the repository, ${stays}. /model switches.`);
      return;
    }
    if (state.chosen) {
      if (wanted !== now) say(`The handoff was written with ${wanted}; you chose ${now}, ${stays}. /model switches.`);
      return;
    }
    const slash = wanted.indexOf("/");
    const provider = wanted.slice(0, slash);
    const model = ctx.modelRegistry.find(provider, wanted.slice(slash + 1));
    if (wanted !== now && !model) {
      say(`The handoff was written with ${wanted}, which Pi does not have here, ${stays}.`);
      return;
    }
    if (!agreed && !await maySwitch(ctx, wanted, thinking)) {
      state.refused.add(job.name);
      say(`The handoff was written with ${wanted}, so far without your yes, ${stays}. /model switches.`);
      return;
    }
    if (!agreed) remember({ handoff: job.name });
    if (wanted !== now) {
      switching = true;
      try {
        if (!await pi.setModel(model)) {
          say(`The handoff was written with ${wanted}, but there is no login for ${provider}, ${stays}.`);
          return;
        }
      } finally { switching = false; }
    }
    if (thinking) pi.setThinkingLevel(thinking as any);
    const was = wanted === now ? `thinking ${level}` : now;
    say(`Model from the handoff: ${wanted}, thinking ${pi.getThinkingLevel()}${was ? ` (was ${was})` : ""}`);
  };

  const typed = async (ctx: ExtensionContext, text: string, whole = text): Promise<void> => {
    try {
      if (!asksToPickUp(text)) return;
      for (const job of namedHandoffs(ctx.cwd, text)) {
        const body = readBytesNoFollow(job.path).toString("utf8");
        // This session's own handoff is being updated, not picked up.
        if (jobState(body) !== "open" || keyValue(body, "session") === ctx.sessionManager.getSessionId()) continue;
        await pickUp(ctx, job, body, byUser(ctx, whole));
        return;
      }
    } catch (error) { degrade(ctx, error); }
  };

  const loaded = async (ctx: ExtensionContext, output: string, typed?: string): Promise<void> => {
    try {
      const folder = LOADED_RX.exec(output)?.[1].trim();
      if (!folder) return;
      const path = resolve(ctx.cwd, folder);
      const job = handoffJobs(ctx.cwd).find((row) => row.name === basename(path));
      if (!job || realpathSync(dirname(path)) !== realpathSync(paths(ctx.cwd).jobs)) return;
      const body = readBytesNoFollow(job.path).toString("utf8");
      // One command can load a handoff and mark it consumed by this session.
      const own = keyValue(body, "session") === ctx.sessionManager.getSessionId();
      if (jobState(body) !== (own ? "consumed" : "open")) return;
      await pickUp(ctx, job, body, byUser(ctx, typed));
    } catch (error) { degrade(ctx, error); }
  };

  pi.on("session_start", async (event, ctx) => {
    try {
      stateOf(ctx);
      // After /new the command line is still there, but it was not for that session.
      if (event?.reason === "startup" && process.argv.some((arg) => /^--model(?:=|$)/.test(arg))) choose(ctx);
    } catch (error) { degrade(ctx, error); }
  });
  pi.on("model_select", async (_event, ctx) => {
    if (switching) return;
    try { choose(ctx); } catch (error) { degrade(ctx, error); }
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash" || !LOAD_COMMAND_RX.test(String((event.input as any)?.command ?? ""))) return;
    await loaded(ctx, (event.content ?? []).map((part: any) => part?.text ?? "").join("\n"));
  });
  pi.on("turn_end", async (_event, ctx) => {
    try { writeLines(ctx); } catch (error) { degrade(ctx, error); }
  });
  pi.on("session_shutdown", async (_event, ctx) => { states.delete(ctx.sessionManager.getSessionId()); });
  return { typed, loaded };
}
