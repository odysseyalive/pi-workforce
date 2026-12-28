/** When the list of Claude hooks is gone or does not fit the Claude settings: the way back, what
 * the user is told at the start of a session, and when a recorded list may be forgotten. The list
 * itself is read in hooks.ts.
 */
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { toolTargetPath } from "./deny-rules.ts";
import { realPath } from "./dispatch-guard.ts";
import { parseGuardShellCommands } from "./guards.ts";
import { approveCommand, pwfPath, recordedGuards } from "./hook-approval.ts";
import { readBytesNoFollow, sha256 } from "./state.ts";

const SETTINGS_FILES = ["settings.json", "settings.local.json", "permissions.json"];
/** What a conversion leaves in .pi beside the list. */
const CONVERSION_TRACES = [".pi/agents", ".pi/skills", ".pi/workforce/convert-report.json",
  ".pi/workforce/claude-hooks.last-good.json", ".pi/workforce/last-good"];

/** A command that brings the list back, or only looks: then it runs although the list is gone.
 * Nothing in it may start another program or write a file of its own choice. */
export function isWayBack(command: string, project: string, start: string): boolean {
  const text = command.replace(/\s2>(?:&1|\s*\/dev\/null)(?=\s|$)/g, " ");
  const plain = text.replace(/stash@\{\d+\}/g, "stash");
  // Single quotes hold any text, but only where no double quote changes what they mean.
  if (/[$`<>(){}*?[\]\\#]/.test(plain.includes('"') ? plain : plain.replace(/'[^']*'/g, ""))) return false;
  let cwd = start;
  const segments = parseGuardShellCommands(text);
  return segments.length > 0 && segments.every(({ tokens }) => {
    const [program, ...args] = tokens.map(({ value }) => value);
    if (program === "cd" && args.length === 1) {
      cwd = toolTargetPath(cwd, args[0]);
      return `${realPath(cwd)}/`.startsWith(`${realPath(project)}/`);
    }
    if (program === "git") return isGitWayBack(args[0] === "--no-pager" ? args.slice(1) : args);
    const words = /^python3?$/.test(program) ? args : [program, ...args];
    // A bare name is looked for in PATH, but python takes it from this folder.
    const isPwf = program === "pwf" || words[0] !== undefined && toolTargetPath(cwd, words[0]) === resolve(pwfPath());
    return isPwf && words[1] === "convert" && isConversionOf(project, cwd, words.slice(2));
  });
}

function isGitWayBack([name, ...args]: string[]): boolean {
  // Also shortened: --output writes a file, --ext-diff and --textconv start a program.
  if (args.some((arg) => /^--(?:ou|ext|textc)/.test(arg))) return false;
  if (name === "stash") return /^(?:pop|apply|list|show)$/.test(args[0] ?? "");
  return /^(?:switch|checkout|restore|status|log|diff)$/.test(name ?? "");
}

/** Undoing it, or answering for the user, is no way back. */
function isConversionOf(project: string, cwd: string, args: string[]): boolean {
  if (args.some((arg) => /^--(?:u|appr|f)/.test(arg))) return false;
  const at = args.findIndex((arg) => /^--project(?:=|$)/.test(arg));
  const named = at < 0 ? "." : args[at].slice("--project=".length) || args[at + 1] || ".";
  return realPath(toolTargetPath(cwd, named)) === realPath(project);
}

/** What stops the calls while guards are missing, with the ways out in the order to try them. */
export function guardsLostReason(project: string, state: "gone" | "shorter" | string): string {
  const file = join(project, ".pi/workforce/claude-hooks.json");
  const convert = approveCommand(project, "--apply --accept-hooks");
  const forget = `Only when the project is to go on without these guards, the user types in a terminal: ${approveCommand(project, "--forget-hooks")}`;
  const stops = "so Pi stops every call that can change or start something.";
  if (state === "shorter") {
    return `The list of Claude hooks and deny rules of this project (${file}) has lost entries, ${stops} To put them back: git restore. ` +
      `To accept the list as it is now, the user answers the question that Pi asks with the next message, or types in a ` +
      `terminal: ${approveCommand(project)}. ${forget}`;
  }
  return `The list of Claude hooks and deny rules of this project (${file}) is ${state === "gone" ? "gone" : `unusable (${state})`}, ${stops} ` +
    "These commands still run and can bring it back: git stash pop after a git stash, git switch or git checkout to the branch that has it, " +
    `git restore, or a new conversion${state === "gone" ? "" : ", after the user deleted that file"}: ${convert}. ${forget}`;
}

/** The hooks and deny rules of a project's own Claude files. */
interface ClaudeGuards {
  /** For each settings file: a key for each hook, as `pwf convert` stores them (settings_hook_key
   * in claude_convert.py), and the deny rules as written. */
  settings: Record<string, { hooks: string[]; deny: string[] }>;
  /** Hooks that an agent or a skill brings. */
  elsewhere: boolean;
  /** A settings file is no JSON, or a link, which `pwf convert` does not follow. */
  broken: boolean;
  link: boolean;
}

function claudeGuards(project: string): ClaudeGuards {
  const guards: ClaudeGuards = { settings: {}, elsewhere: false, broken: false, link: false };
  const folder = join(project, ".claude");
  for (const name of SETTINGS_FILES) {
    if (!present(join(folder, name))) continue;
    if (lstatSync(join(folder, name)).isSymbolicLink()) { guards.link = true; continue; }
    let data: any;
    try { data = JSON.parse(readBytesNoFollow(join(folder, name)).toString("utf8").replace(/^\uFEFF/, "")); }
    catch { guards.broken = true; continue; }
    const rules = data?.permissions?.deny ?? (name === "permissions.json" ? data?.deny : undefined);
    guards.settings[`.claude/${name}`] = { hooks: settingsKeys(data?.hooks),
      deny: Array.isArray(rules) ? rules.filter((rule) => typeof rule === "string") : [] };
  }
  const texts = [...namesIn(join(folder, "agents")).map((name) => join(folder, "agents", name)),
    ...namesIn(join(folder, "skills")).map((name) => join(folder, "skills", name, "SKILL.md"))];
  guards.elsewhere = texts.some((path) => {
    try { return /^---\r?\n(?:(?!---).*\n)*?hooks:/.test(readBytesNoFollow(path).toString("utf8")); }
    catch { return false; }
  });
  return guards;
}

const hasGuards = (guards: ClaudeGuards): boolean =>
  guards.elsewhere || Object.values(guards.settings).some(({ hooks, deny }) => hooks.length > 0 || deny.length > 0);

function present(path: string): boolean {
  try { lstatSync(path); return true; }
  catch { return false; }
}

function namesIn(folder: string): string[] {
  try { return readdirSync(folder).slice(0, 500); }
  catch { return []; }
}

function settingsKeys(hooks: unknown): string[] {
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return [];
  return Object.entries(hooks).flatMap(([event, value]) => (Array.isArray(value) ? value : [value]).flatMap((entry: any) =>
    (Array.isArray(entry?.hooks) ? entry.hooks : [entry?.hooks]).filter((hook: any) => hook && typeof hook === "object")
      .map((hook: any) => sha256(flatText([event, entry.matcher ?? "", hook])))));
}

/** A JSON value as one text that comes out the same in Python (flat_text in claude_convert.py). */
function flatText(value: unknown): string {
  if (typeof value === "string") return `"${value}`;
  if (typeof value === "number") return String(Math.floor(value * 1000 + 0.5));
  if (Array.isArray(value)) return `[${value.map(flatText).join("\0")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${key}\0${flatText((value as any)[key])}`).join("\0")}}`;
  }
  return String(value);
}

/** The line for the start of a session when the Claude settings hold something that Pi does not
 * enforce: there is no list, or the settings changed after it was made. */
export function settingsNotice(project: string, list: Record<string, any> | undefined): string | undefined {
  const folder = list ? project : claudeFolder(project);
  if (!folder || recordedGuards(folder) === "given up") return undefined;
  const now = claudeGuards(folder);
  const convert = approveCommand(folder, "--apply --accept-hooks");
  if (!list) {
    return hasGuards(now) ? "NOT PROTECTED: the Claude hooks or deny rules of this project do not work in Pi, because there is no " +
      `.pi/workforce/claude-hooks.json here. If another copy of the project has it, commit it there. Otherwise: ${convert}` : undefined;
  }
  if (!list.settingsHooks || typeof list.settingsHooks !== "object") return undefined;
  const rules = (Array.isArray(list.denyRules) ? list.denyRules : []) as any[];
  const alike = (some: string[], others: unknown[]): boolean => some.every((item) => others.includes(item));
  // A file that is not here says nothing: settings.local.json stays on the computer it was written
  // on, and who moved to Pi for good may have taken .claude away.
  const same = !now.broken && Object.entries(now.settings).every(([file, { hooks, deny }]) => {
    const [before, denied] = [list.settingsHooks[file] ?? [], rules.filter((rule) => rule?.source === file)];
    return alike(hooks, before) && alike(before, hooks) && alike(deny, denied.map((rule) => rule.raw)) &&
      alike(denied.filter((rule) => rule.carried !== false).map((rule) => rule.raw), deny);
  });
  return same ? undefined : `The hooks or deny rules in .claude/settings.json ${now.broken ? "cannot be read" : "changed after the conversion"}. ` +
    `Pi works with the earlier ones. To take the change over: ${convert}`;
}

/** The nearest folder with Claude settings, up to the git root; never the user's own ~/.claude. */
function claudeFolder(start: string): string | undefined {
  const home = process.env.HOME ? resolve(process.env.HOME) : "";
  for (let dir = resolve(start); dir !== home; dir = dirname(dir)) {
    if (present(join(dir, ".claude"))) return dir;
    if (present(join(dir, ".git")) || dirname(dir) === dir) return undefined;
  }
  return undefined;
}

/** Whether nothing is left of the conversion and of the Claude hooks it came from, as in a new
 * project in the place of an old one. Pi itself makes a .pi folder again, so that alone says nothing. */
export function isConversionGone(project: string): boolean {
  const guards = claudeGuards(project);
  return !CONVERSION_TRACES.some((name) => present(join(project, name))) && !hasGuards(guards) && !guards.broken && !guards.link;
}
