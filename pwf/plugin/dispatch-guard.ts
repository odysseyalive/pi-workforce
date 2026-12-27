/** Main-session first-edit guard and work-item delegation reminder, ported from
 * claude-workforce/workforce/bin/wf-dispatch-guard (bash_changes_files, path_exempt,
 * names_elsewhere, first_in_turn, INLINE_REASON). */
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { agentDir } from "./config.ts";

export const REMINDER_EVERY = 15;

// ── what counts as a Bash file change ──────────────────────────────────────────────────
const HEREDOC = /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)^[ \t]*\2[ \t]*$/gm;
const QUOTED = /'[^']*'|"(?:\\.|[^"\\])*"/g;
// An `i` in a switch bundle is in-place, except in a perl switch that takes the rest of its
// word as an argument: `-MDigest::MD5`, `-MList::Util`, `-Ilib`, `-d:Trace`, `-F,`, `-xdir`
// hold an `i` and edit nothing.
const IN_PLACE = /(?:^|[\s;&|(`])(?:g?sed|perl)\s+(?:[^\s;&|]+\s+)*?(?:-(?![MmIdDFx])[A-Za-z]*i[^\s]*|--in-place\S*)(?=\s|$)/m;
const INTERPRETER = /(?:^|[\s;&|(`/])(?:python[0-9.]*|node|ruby|perl)\b/;
// A write to a standard stream or a child's stdin pipe is not a file change.
const WRITES = /(?<!stdout)(?<!stderr)(?<!stdin)(?<!stdout\.buffer)(?<!stderr\.buffer)\.write\(|\bwrite_(?:text|bytes)\(|writeFileSync|\bopen\([^)\n]*['"](?:[wax]b?\+?|[>+]>?)['"]/;
const REDIRECT = /(?<![0-9&>])>>?[ \t]*(?!&|[ \t]*\/dev\/)[^\s;&|<>]+|\btee\s+(?!\/dev\/)\S/;
const INLINE_SCRIPT = /(?:python[0-9.]*|node|ruby|perl)\s+(?:-\S+\s+)*?-[ce]\s/;

function matches(pattern: RegExp, text: string): RegExpMatchArray[] {
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g");
  return [...text.matchAll(re)];
}

function unquote(text: string, replacement = "''"): string {
  return text.replace(QUOTED, replacement);
}

/** Static redirect to a file; variable/glob targets cannot be resolved from text, so let them pass. */
function staticRedirect(text: string): boolean {
  const re = /(?<![0-9&>])>>?[ \t]*(?!&|[ \t]*\/dev\/)([^\s;&|<>]+)|\btee\s+(?!\/dev\/)(\S+)/g;
  for (const match of text.matchAll(re)) {
    const target = (match[1] || match[2] || "").replace(/^['"]|['"]$/g, "");
    if (!target || /[$`*]/.test(target)) continue;
    return true;
  }
  return false;
}

export function bash_changes_files(command: string): boolean {
  const text = String(command || "");
  const heredocs = matches(HEREDOC, text);
  const bodies = heredocs.map((m) => m[3] ?? "");
  const rawCode = text.replace(HEREDOC, "\n");
  const code = unquote(rawCode, "''");
  if (IN_PLACE.test(code)) return true;
  for (const m of heredocs) {
    const start = m.index ?? 0;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = text.indexOf("\n", start);
    const head = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
    const beforeHeredoc = head.slice(0, head.indexOf("<<"));
    if (INTERPRETER.test(beforeHeredoc) && WRITES.test(m[3] ?? "")) return true;
    if (staticRedirect(head)) return true;
  }
  if (staticRedirect(rawCode)) return true;
  return Boolean(!bodies.length && INLINE_SCRIPT.test(text) && WRITES.test(text));
}

// ── where a change is never stopped ────────────────────────────────────────────────────
function expandHome(path: string): string {
  if (path === "~") return process.env.HOME || homedir();
  if (path.startsWith("~/")) return join(process.env.HOME || homedir(), path.slice(2));
  return path;
}

export function realPath(path: string): string {
  const resolved = resolve(expandHome(String(path || "")));
  let current = resolved;
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolved;
      tail.push(basename(current));
      current = parent;
    }
  }
}

function under(path: string, root: string): boolean {
  if (!root) return false;
  const base = root.replace(/[\\/]+$/, "");
  return path === base || path.startsWith(base + sep);
}

function scratchName(path: string, project: string): boolean {
  const rel = realPath(path).slice(realPath(project).length).replace(/^[\\/]+/, "");
  if (!rel) return false;
  const first = rel.split(/[\\/]/)[0] || "";
  return /^\.?tmp(?:-.*)?$/i.test(first) || /^\.?(?:scratch|temp)(?:-.*)?$/i.test(first);
}

export function exemptRoots(project: string): string[] {
  const roots: string[] = [
    realPath(join(project, ".pi", "workforce")),
    realPath(agentDir()),
  ];
  const home = realPath(project);
  const temps = new Set<string>([tmpdir(), process.env.TMPDIR || "", process.env.TEMP || "",
    process.env.TMP || "", "/tmp", "/private/tmp"].filter(Boolean));
  for (const temp of temps) {
    const root = realPath(temp);
    roots.push(root);
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined) {
      roots.push(realPath(join(root, `pi-${uid}`)));
      roots.push(realPath(join(root, `claude-${uid}`)));
    }
  }
  return roots.filter((root) => !under(home, root));
}

export function path_exempt(path: string, project: string): boolean {
  const raw = String(path || "");
  if (!raw) return true;
  if (basename(raw).startsWith("wf-asks.")) return true;
  const projectReal = realPath(project);
  const full = realPath(isAbsolute(raw) ? raw : join(project, raw));
  if (!under(full, projectReal)) return true;
  if (exemptRoots(project).some((root) => under(full, root))) return true;
  return scratchName(full, project);
}

// An absolute or home-relative path in a command's own words (quotes and heredoc bodies
// removed), and a quoted string that is nothing but such a path, wherever it is.
const PATH_TOKEN = /(?<![\w.:/~$}\\-])(?:~|\$HOME|\$\{HOME\})?\/[\w.@%+-][\w./@%+-]*/g;
const PATH_LITERAL = /['"]((?:~|\$HOME|\$\{HOME\})?\/[\w.@%+-]+(?:\/[\w.@%+-]*)*)['"]/g;
const HOME_PREFIX = /^(?:~|\$HOME|\$\{HOME\})/;
// A path that climbs out of the shell's directory: `..`, `../sibling/app.sh`.
const PARENT_TOKEN = /(?<![\w.:/~$}\\-])\.\.(?:\/[\w.@%+-]*)*(?![\w.@%+-])/g;
// The first change of directory in a command, and its target.
const CHDIR = /(?:^|[\s;&|(])(?:cd|pushd)(?![\w-])(?:\s+([^\s;&|)]+))?/;

export function parent_paths(code: string): string[] {
  const match = CHDIR.exec(code);
  const head = match
    ? code.slice(0, match.index) + " " + (match[1] || "")
    : code;
  return [...head.matchAll(PARENT_TOKEN)].map((m) => m[0]);
}

export function names_elsewhere(command: string, cwd: string, project: string): boolean {
  const text = String(command || "");
  if (text.includes("wf-asks.") || text.includes(".pi/workforce/") || text.includes("mktemp")) {
    return true;
  }
  const projectReal = realPath(project);
  const shellCwd = isAbsolute(String(cwd || "")) ? String(cwd) : project;
  if (!under(realPath(shellCwd), projectReal)) return true;
  const home = process.env.HOME || homedir();
  const code = unquote(text, " ");
  const codeNoHeredoc = code.replace(HEREDOC, "\n");
  const tokens = [
    ...[...codeNoHeredoc.matchAll(PATH_TOKEN)].map((m) => m[0]),
    ...[...text.matchAll(PATH_LITERAL)].map((m) => m[1]),
  ];
  for (let token of tokens) {
    token = token.replace(HOME_PREFIX, () => home);
    if (!token.startsWith("/dev/") && path_exempt(token, project)) return true;
  }
  return parent_paths(codeNoHeredoc)
    .some((token) => path_exempt(join(shellCwd, token), project));
}

const EDIT_TOOLS = new Set([
  "edit", "write", "multi_edit", "multiedit", "notebook_edit", "notebookedit", "patch",
]);
const BASH_TOOLS = new Set(["bash", "shell", "powershell"]);

export function edit_target(input: unknown): string {
  const data = (input && typeof input === "object" ? input : {}) as any;
  const value = data.path ?? data.file_path ?? data.notebook_path ?? data.file ?? "";
  return typeof value === "string" ? value : "";
}

export function file_change(toolName: string, input: unknown, cwd: string, project: string): boolean {
  const tool = String(toolName || "").toLowerCase();
  if (EDIT_TOOLS.has(tool)) {
    const path = edit_target(input);
    return Boolean(path) && !path_exempt(path, project);
  }
  if (!BASH_TOOLS.has(tool)) return false;
  const command = (input && typeof input === "object" ? (input as any).command : undefined);
  return typeof command === "string" && bash_changes_files(command) &&
    !names_elsewhere(command, cwd, project);
}

// ── state and wording ──────────────────────────────────────────────────────────────────
export interface WorkItemGuardState {
  itemKey: string;
  blocked: boolean;
  dispatched: boolean;
  calls: number;
}

export function inChildSession(env: NodeJS.ProcessEnv = process.env): boolean {
  const depth = Number(env.PI_WORKFORCE_DEPTH ?? "0");
  return (Number.isFinite(depth) && depth > 0) ||
    Boolean(env.PI_WORKFORCE_CHILD || env.PI_WORKFORCE_JUROR);
}

/** Stable identity of the current work-list item, not a turn or prompt wording. */
export function workItemIdentity(issueId: string | undefined, loop?: {
  worked?: { key?: string } | null;
  planned?: string;
} | null, fallbackAsk = ""): string {
  let row = "";
  if (loop?.worked?.key) {
    // rowKey is [session, issue, ask].join("\n"); keep multi-line asks intact so the
    // plan-to-work transition for the same row keeps one identity.
    const parts = String(loop.worked.key).split("\n");
    row = parts.length > 2 ? parts.slice(2).join("\n") : (parts[parts.length - 1] || "");
  } else if (loop?.planned) {
    row = String(loop.planned);
  } else {
    row = String(fallbackAsk || "");
  }
  return `${issueId || ""}\n${row}`;
}

export const INLINE_REASON =
  "Denied once: this is the first file change of this work item in the main session, and no " +
  "subagent has been dispatched for this work item yet. Hand the job to the fitting agent with " +
  "the subagent tool: code to coder, prose to writer, visuals to designer (or another fitting " +
  "handbook), and put in the order what this session already knows: the paths, the excerpts " +
  "that matter, the decisions made. If no agent's description fits, or the user asked for it to " +
  "be done here, re-issue this exact call: the exact retry is allowed, and no later change in " +
  "this work item is stopped.";

export function delegationReminder(count: number): string {
  return `[workforce delegation] ${count} tool calls in this work item without dispatching a subagent ` +
    "(coder, writer, designer). Hand code to coder, prose to writer, and visuals to designer; " +
    "keep only conclusions in the main session.";
}

const COUNTED_TOOLS = new Set([
  "bash", "shell", "powershell", "read", "grep", "find", "glob", "ls", "list", "search",
  "edit", "write", "multi_edit", "multiedit", "patch",
]);

export function isCountedTool(toolName: string): boolean {
  return COUNTED_TOOLS.has(String(toolName || "").toLowerCase());
}

export function isSubagentTool(toolName: string): boolean {
  return String(toolName || "").toLowerCase() === "subagent";
}
