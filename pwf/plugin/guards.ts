/** Fetch guard, protected-path/directive guard, bash stdin warning, heavy queue. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AGENT_DIR_VARIABLE, agentDir } from "./config.ts";
import { backgroundGraceMs, backgroundNotifyMs, createBackgroundLogPath, createObservationToken, describeObservedJob, describeProcessJob, detectObservedLeftovers, formatBackgroundNotice, formatRunningScriptNotice, isBackgroundCommand, isLongScriptCommand, parseMarkerTail, registerBackgroundJob, sampleBackgroundState, stripBackgroundSuffix, wrapAutoBackgroundCommand, wrapBackgroundCommand, wrapGraceBackgroundCommand, wrapHeavyBackgroundCommand, wrapHeavyDetachedQueueCommand, wrapHeavyForegroundCommand, wrapObservedCommand } from "./background.ts";
import { answerWithoutRunning } from "./bash-refusal.ts";
import { dispatchBlockReason } from "./dispatch.ts";
import { approvalBashReason } from "./approval-guard.ts";
import { approvalWriteReason } from "./hook-approval.ts";
import { followLinks, globMatcher, toolTargetPath } from "./deny-rules.ts";
import { immutableBlockReason, plainLineEnds, plainText } from "./directives.ts";
import { inPlaceEditTargets, nodeWriteTargets, pythonWriteTargets, realPath } from "./dispatch-guard.ts";
import { findHookProject } from "./hooks.ts";
import { askOwnSettings, settingsEditDone, settingsEditOpen, settingsEditReason } from "./model-consent.ts";
import { findReaches, gitCleanReaches } from "./removal-check.ts";
import { nestedShellCode, shellCommands } from "./shell-words.ts";
import { findRunningScriptCommand } from "./activity.ts";
import { commandDigest, commandInvocations, describeScriptCommand, heavyLane, heavyRequestId, isGenericBackgroundStartDescription, isHeavyBypassCommand, isHeavyCommand, isHeavyReleaseCommand, isManualChildPiCommand, isTestCommand, normalizeScriptCommand, shellScriptTargets, sidecarPath } from "./heavy.ts";
import { normalizeAgentDescription } from "./short-text.ts";
import { bindReportContext, reportDegrade, reportNotice } from "./report.ts";
import { applyZoneCommand } from "./timezone.ts";

export { isTestCommand };

const PROTECTED_SEGMENTS = new Set([".claude", ".opencode"]);
const SOURCE_ADVICE = "; the files of Claude Code and OpenCode stay as they are: the user edits them, and " +
  "pwf convert --apply --accept-hooks brings changed hooks and deny rules to Pi";
const LIST_ADVICE = "; it is made from .claude/settings.json: the user changes that file, and " +
  "pwf convert --apply --accept-hooks writes the list again";
const PROTECTED_PATHS = new Set([
  ".pi/workforce/installed.tsv",
  ".pi/workforce/directives.md",
  ".pi/workforce/issues/index.json",
  ".pi/workforce/owners",
  ".pi/workforce/owners/issues__index.json.json",
  ".pi/workforce/claude-hooks.json",
  ".pi/workforce/claude-hooks.last-good.json",
  ".pi/workforce/last-good/claude-hooks.json",
]);
const PROTECTED_PREFIXES = [".pi/workforce/owners/"];

const CONVERSION_PROMPT_RX = /(?:\/skill:convert-claude\b|\bconvert-claude\b|\bconvert\s+(?:this\s+|the\s+|a\s+|my\s+)?claude(?:\s+(?:code\s+)?project)?\s+(?:to|into)\s+pi\b|\bclaude\s+(?:code\s+)?project\s+(?:to|into)\s+pi\b)/i;
const MCP_READERS = new Set(["cat", "head", "tail", "less", "more", "grep", "rg", "sed", "awk"]);
const conversionSessions = new Set<string>();

function isConversionPrompt(text: unknown): boolean {
  return typeof text === "string" && CONVERSION_PROMPT_RX.test(text);
}

function isMcpConfigPath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/").replace(/["']/g, "");
  return basename(normalized) === ".mcp.json";
}

function readsMcpConfig(command: string): boolean {
  for (const invocation of commandInvocations(command)) {
    if (!MCP_READERS.has(invocation.name)) continue;
    if (invocation.args.some((arg) => isMcpConfigPath(arg))) return true;
    if (invocation.args.some((arg) => /(?:^|[<>\s])\.mcp\.json(?:$|[<>\s])/.test(arg))) return true;
  }
  return false;
}

export function protectedPathReason(cwd: string, target: string): string | undefined {
  const written = toolTargetPath(cwd, target);
  // The same file under another name: a link to it, or to a folder above it.
  return namedPathReason(cwd, written) ?? namedPathReason(cwd, followLinks(written)) ?? namedPathReason(realPath(cwd), followLinks(written));
}

function namedPathReason(cwd: string, absolute: string): string | undefined {
  const rel = relative(resolve(cwd), absolute).replace(/\\/g, "/");
  if (basename(absolute) === "CLAUDE.md") return "CLAUDE.md is forbidden";
  if (rel.split("/").some((part) => PROTECTED_SEGMENTS.has(part))) return ".claude/.opencode are forbidden" + SOURCE_ADVICE;
  if (/(?:^|\/)\.pi\/workforce\/(?:claude-hooks(?:\.last-good)?\.json|last-good\/claude-hooks\.json)$/.test(rel)) {
    return "protected Claude hooks manifest" + LIST_ADVICE;
  }
  if (PROTECTED_PATHS.has(rel) || PROTECTED_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    return "protected Workforce directive/ownership file";
  }
  return undefined;
}

export function isFetchCommand(command: string): boolean {
  return /\b(?:curl|wget)\b[^\n]*(?:https?:\/\/)/i.test(command);
}

const BASH_WRITE_COMMANDS = new Set(["tee", "touch", "mkdir", "rm", "cp", "mv", "chmod", "truncate", "dd", "install", "ln"]);
const PYTHON_INTERPRETER = /^python(?:\d+(?:\.\d+)*)?$/;
const NODE_INTERPRETER = /^node(?:js)?$/;
const BASH_REDIRECTION = /^(\d*)(<<<|<<-|<<|<&|<>|&>>|&>|>>|>\||>&|>|<)(.*)$/;
const BASH_SHELL_PREFIXES = new Set(["sudo", "env", "time", "nice", "command", "nohup"]);
const BASH_PREFIX_VALUE_OPTIONS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U",
    "--user", "--group", "--chdir", "--host", "--prompt", "--role", "--type", "--other-user"]),
  nice: new Set(["-n", "--adjustment"]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  time: new Set(["-f", "--format", "-o", "--output"]),
};

function bashProtectedTargetReason(target: string): string | undefined {
  const normalized = target.replace(/\\/g, "/").replace(/\/+/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (!parts.length) return undefined;
  if (parts[parts.length - 1] === "CLAUDE.md") return "CLAUDE.md is forbidden";
  if (parts.some((part) => part === ".claude" || part === ".opencode")) return "protected .claude/.opencode path" + SOURCE_ADVICE;
  if (/(?:^|\/)\.pi\/workforce\/(?:installed\.tsv|directives\.md)$/.test(normalized)) {
    return "protected Workforce file";
  }
  if (/(?:^|\/)\.pi\/workforce\/issues\/index\.json(?=$|\/)/.test(normalized) ||
      /(?:^|\/)\.pi\/workforce\/owners(?=$|\/)/.test(normalized)) {
    return "protected Workforce issue index/ownership file";
  }
  if (/(?:^|\/)\.pi\/workforce\/(?:claude-hooks(?:\.last-good)?\.json|last-good\/claude-hooks\.json)(?=$|\/)/.test(normalized)) {
    return "protected Claude hooks manifest" + LIST_ADVICE;
  }
  return approvalWriteReason("/", normalized);
}

export interface GuardShellToken {
  value: string;
  unquotedPrefix: number;
  /** Where the token ends in the command. */
  end: number;
}

/** Shell-aware tokens with the leading unquoted character count, so quoted `>` stays data. */
export interface GuardShellSegment {
  tokens: GuardShellToken[];
  heredocs: string[];
}

/** `visit` sees each character the shell acts on: not escaped, not in single quotes or a comment. */
export function parseGuardShellCommands(
  command: string, visit?: (index: number, quoted: boolean) => void,
): GuardShellSegment[] {
  const segments: GuardShellSegment[] = [];
  let tokens: GuardShellToken[] = [];
  let token = "";
  let unquotedPrefix = 0;
  let prefixStillUnquoted = true;
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  const appendUnquoted = (ch: string) => {
    token += ch;
    if (prefixStillUnquoted) unquotedPrefix++;
    hasToken = true;
  };
  const appendQuoted = (ch: string) => {
    token += ch;
    prefixStillUnquoted = false;
    hasToken = true;
  };
  const flushToken = () => {
    if (hasToken) {
      tokens.push({ value: token, unquotedPrefix, end: index });
      token = "";
      unquotedPrefix = 0;
      prefixStillUnquoted = true;
      hasToken = false;
    }
  };
  const endSegment = () => {
    flushToken();
    if (tokens.length) {
      segments.push({ tokens, heredocs: [] });
      tokens = [];
    }
  };
  const consumeHeredocs = (start: number, bodies: string[]): number => {
    let index = start;
    for (const heredoc of heredocs) {
      let found = false;
      const lines: string[] = [];
      while (index < command.length) {
        let lineEnd = command.indexOf("\n", index);
        if (lineEnd < 0) lineEnd = command.length;
        let line = command.slice(index, lineEnd);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        const compare = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
        index = lineEnd < command.length ? lineEnd + 1 : command.length;
        if (compare === heredoc.delimiter) {
          found = true;
          break;
        }
        lines.push(line);
      }
      bodies.push(lines.join("\n"));
      if (!found) {
        heredocs.length = 0;
        return command.length;
      }
    }
    heredocs.length = 0;
    return index;
  };
  let index = 0;
  while (index < command.length) {
    const ch = command[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else appendQuoted(ch);
      index++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = null; index++; continue; }
      if (ch === "\\" && index + 1 < command.length && ['"', '$', '`', '\\', '\n'].includes(command[index + 1])) {
        if (command[index + 1] !== "\n") appendQuoted(command[index + 1]);
        index += 2;
        continue;
      }
      visit?.(index, true);
      appendQuoted(ch);
      index++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      prefixStillUnquoted = false;
      hasToken = true;
      index++;
      continue;
    }
    if (ch === "\\") {
      if (index + 1 < command.length) {
        if (command[index + 1] === "\n") { index += 2; continue; }
        appendQuoted(command[index + 1]);
        index += 2;
        continue;
      }
      index++;
      continue;
    }
    visit?.(index, false);
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushToken();
      index++;
      continue;
    }
    if (ch === "\n") {
      endSegment();
      index++;
      if (heredocs.length) {
        const bodies: string[] = [];
        index = consumeHeredocs(index, bodies);
        const last = segments[segments.length - 1];
        if (last) last.heredocs.push(...bodies);
      }
      continue;
    }
    if (ch === "#" && !hasToken) {
      while (index < command.length && command[index] !== "\n") index++;
      continue;
    }
    if (ch === ";") {
      endSegment();
      index++;
      continue;
    }
    if (ch === "&") {
      const prev = index > 0 ? command[index - 1] : "";
      const next = command[index + 1];
      if (next === "&") { endSegment(); index += 2; continue; }
      if (prev === ">" || prev === "<" || next === ">") {
        appendUnquoted(ch);
        index++;
        continue;
      }
      endSegment();
      index++;
      continue;
    }
    if (ch === "|") {
      if (token.endsWith(">") && prefixStillUnquoted && command[index - 1] === ">") { appendUnquoted(ch); index++; continue; } // >|
      endSegment();
      if (command[index + 1] === "|" || command[index + 1] === "&") index += 2;
      else index++;
      continue;
    }
    // A redirection begins in the middle of a word too, unless the word is its number.
    if (ch === ">" && hasToken && !/[<>&]/.test(command[index - 1]) && !(prefixStillUnquoted && /^\d+$/.test(token))) flushToken();
    if (ch === "<" && command.startsWith("<<<", index)) {
      // A here string, not a here document whose second `<` starts it.
      for (let count = 0; count < 3; count++) appendUnquoted(command[index++]);
      continue;
    }
    if (ch === "<" && command[index + 1] === "<") {
      flushToken();
      index += 2;
      let stripTabs = false;
      if (command[index] === "-") { stripTabs = true; index++; }
      while (index < command.length && (command[index] === " " || command[index] === "\t")) index++;
      let delimiter = "";
      let sawDelimiter = false;
      while (index < command.length) {
        const c = command[index];
        if (c === "'" || c === '"') {
          const q = c;
          index++;
          sawDelimiter = true;
          while (index < command.length && command[index] !== q) {
            delimiter += command[index];
            index++;
          }
          if (index < command.length) index++;
          continue;
        }
        if (c === "\\" && index + 1 < command.length) {
          delimiter += command[index + 1];
          index += 2;
          sawDelimiter = true;
          continue;
        }
        if (/\s/.test(c) || c === ";" || c === "&" || c === "|" || c === "<" || c === ">") break;
        delimiter += c;
        sawDelimiter = true;
        index++;
      }
      if (sawDelimiter && delimiter) heredocs.push({ delimiter, stripTabs });
      continue;
    }
    appendUnquoted(ch);
    index++;
  }
  endSegment();
  return segments;
}

interface BashRedirection {
  op: string;
  rest: string;
  kind: "output" | "input" | "fd";
}

function parseBashRedirection(token: GuardShellToken): BashRedirection | undefined {
  const match = BASH_REDIRECTION.exec(token.value);
  if (!match) return undefined;
  const operatorEnd = match[1].length + match[2].length;
  if (token.unquotedPrefix < operatorEnd) return undefined;
  const op = match[2];
  const rest = match[3];
  if (op === "<" || op === "<&" || op === "<<" || op === "<<-" || op === "<<<") {
    return { op, rest, kind: "input" };
  }
  if (op === ">&" && rest !== "" && /^(?:\d+|-)$/.test(rest)) {
    return { op, rest, kind: "fd" };
  }
  return { op, rest, kind: "output" };
}

export function scanBashRedirections(tokens: GuardShellToken[]): { targets: string[]; consumed: Set<number> } {
  const targets: string[] = [];
  const consumed = new Set<number>();
  for (let index = 0; index < tokens.length; index++) {
    if (consumed.has(index)) continue;
    const parsed = parseBashRedirection(tokens[index]);
    if (!parsed) continue;
    consumed.add(index);
    let target = parsed.rest;
    if (!target && index + 1 < tokens.length) {
      consumed.add(index + 1);
      target = tokens[index + 1].value;
    }
    if (parsed.kind !== "output" || !target) continue;
    if (target === "/dev/null") continue;
    if (parsed.op === ">&" && /^(?:\d+|-)$/.test(target)) continue;
    targets.push(target);
  }
  return { targets, consumed };
}

function bashCommandName(value: string): string {
  const cleaned = value.replace(/^[({]+/, "");
  const slash = cleaned.lastIndexOf("/");
  return (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
}

const JUROR_READ_ONLY_COMMANDS = new Set([
  "basename", "cat", "cd", "cmp", "cut", "df", "diff", "dirname", "du", "echo",
  "file", "find", "git", "grep", "head", "hexdump", "id", "ls", "nl", "od",
  "printenv", "printf", "pwd", "readlink", "realpath", "rg", "sed", "sha1sum",
  "sha256sum", "sha512sum", "sort", "stat", "strings", "tail", "tr", "uname", "wc",
  "which", "whoami", "xxd",
]);

const JUROR_GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "blame", "cat-file", "describe", "diff", "grep", "log", "ls-files", "rev-parse",
  "shortlog", "show", "status",
]);

const JUROR_READ_ONLY_GUIDANCE =
  "Jurors must not run scripts, project test commands, or other side-effecting commands. " +
  "Read the files with read, check the recorded output in the turn's evidence, or use " +
  "read-only commands such as cat, grep, ls, find, head, tail, sed -n, wc, git log and git diff.";

/** True for a nested juror child, marked by the subagent runner. */
export function isJurorRole(env: NodeJS.ProcessEnv = process.env): boolean {
  const marker = String(env.PI_WORKFORCE_JUROR ?? "").trim().toLowerCase();
  if (marker && marker !== "0" && marker !== "false") return true;
  return String(env.PI_WORKFORCE_CHILD ?? "").trim() === "juror";
}

/** The commands above that have an option which writes a file or runs a program. */
const JUROR_COMMANDS_WITH_RISKS = new Set(["file", "find", "git", "printf", "rg", "sed", "sort", "xxd"]);
const SYSTEM_COMMAND = /^\/(?:usr\/(?:local\/)?)?s?bin\/[^/]+$/;

/** A character the shell acts on where a juror's command would do more than it shows, or more than
 * parseGuardShellCommands sees. Every `>` but to /dev/null or another descriptor counts, and so does
 * a redirection without a space before it, since it would stay part of the word. */
function jurorShellDetail(text: string, index: number, quoted: boolean): string | undefined {
  const at = (pattern: RegExp) => { pattern.lastIndex = index; return pattern.test(text); };
  if (at(/`|\$(?:\(|\\\n)/y) || (!quoted && at(/[<>]\(/y))) return "shell substitution";
  if (at(/\$(?:\[|\{(?!\w+\}))/y) || (!quoted && at(/\$['"]|\r(?!\n)|(?<=\\[<>])&/y))) {
    return "a shell form that cannot be checked; write the text out in plain quotes";
  }
  if (quoted) return undefined;
  if (at(/[()]/y)) return "parentheses; run the commands without them, or quote them";
  if (at(/<<(?!<)/y)) return "here document";
  if (at(/>/y) && !at(/(?<=(?:^|[\s;|>])(?:\d*|&))>(?:&(?:\d+|-)|>?[ \t]*\/dev\/null)(?=$|[\s;&|<>])/y)) return "output redirection";
  if (at(/</y) && !at(/(?<=(?:^|[\s;|])\d*)<(?:<<)?(?![<>&#(\\])/y)) return "input redirection without a space before it";
  return undefined;
}

/** The first of these options, also when a long one is shortened or a short one is bundled, as in
 * sort --out=x, sort -ro x and git grep -nO. `valued` are the letters that take the rest as value. */
function refusedOption(args: string[], words: string[], letters = "", valued = ""): string | undefined {
  const bundled = new RegExp(`^-(?!-)[^${letters}${valued}]*[${letters}]`);
  return args.find((arg) => {
    const long = /^--([^=]+)/.exec(arg)?.[1];
    return long ? words.some((word) => word.startsWith(long)) : bundled.test(arg);
  });
}

// Part of a sed pattern: a bracket that holds the delimiter is left out, sed versions read it differently.
const SED_CLASS = String.raw`\[:\w+:\]|\\(?![\]\\\n])`;
const SED_PATTERN = (end: string) =>
  String.raw`(?:\\[\s\S]|\[(?:\^|(?!\^))(?:${SED_CLASS}|(?!${end})[^\[\\\n])(?:${SED_CLASS}|(?!${end})[^\]\[\\\n])*\]|(?!${end})[^\\\[\n])*`;
/** One step of a sed script that only prints or changes the output. */
const SED_READING_STEP = new RegExp([
  String.raw`[\s;{}!,$]|[+~]?\d+|#[^\n]*|/${SED_PATTERN("/")}/[IM]*`,
  String.raw`[pPdDqQ=nNhHgGxlFz]|[aicrR][^\n]*|[btT:][ \t]*[^\s;}]*`,
  String.raw`[sy]([^\\\n])${SED_PATTERN(String.raw`\1`)}\1(?:\\[\s\S]|(?!\1)[^\\])*\1[gpiImM\d]*`,
].join("|"), "gy");

function jurorSedDetail(args: string[]): string | undefined {
  const scripts: string[] = [];
  const operands: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") { operands.push(...args.slice(index + 1)); break; }
    if (!/^-./.test(arg)) { operands.push(arg); continue; }
    const script = /^(?:-[nrEsuzb]*e|--expression=)([\s\S]*)$/.exec(arg);
    if (script) scripts.push(script[1] || (args[++index] ?? ""));
    else if (!/^(?:-[nrEsuzb]+|--(?:quiet|silent|posix|debug|regexp-extended|separate|unbuffered|null-data|zero-terminated|sandbox))$/.test(arg)) {
      return `the sed option ${arg} is not allowed, only -n, -E, -r, -s, -u, -z and -e are: others edit files or run a script file`;
    }
  }
  const script = scripts.length ? scripts.join("\n") : operands[0] ?? "";
  return script.replace(SED_READING_STEP, "")
    ? "this sed script can write a file or run a command, or cannot be checked" : undefined;
}

/** Where the git subcommand is. Another folder is fine, as after cd; -c, --git-dir and the like can bring a program to run. */
function gitSubcommandIndex(args: string[]): number {
  let index = 0;
  while (args[index] === "--no-pager" || (args[index] === "-C" && index + 1 < args.length)) index += args[index] === "-C" ? 2 : 1;
  return index;
}

function jurorReadOnlyCommandDetail(name: string, args: string[]): string | undefined {
  if (name === "sed") return jurorSedDetail(args);
  if (name === "find") {
    const dangerous = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fls", "-fprint", "-fprint0", "-fprintf"]);
    if (args.some((arg) => dangerous.has(arg) || /^-(?:exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)(?:=|$)/.test(arg))) {
      return "find can delete files or execute commands";
    }
    return undefined;
  }
  if (name === "sort") {
    return refusedOption(args, ["output", "compress-program"], "o", "kStT") && "sort can write files or run a compressor";
  }
  if (name === "rg") return refusedOption(args, ["pre", "hostname-bin"]) && "rg --pre and --hostname-bin run a command";
  if (name === "file") return refusedOption(args, ["compile"], "C", "eFfmP") && "file -C writes a magic file";
  if (name === "printf") {
    return /^-v|%[^a-zA-Z%]*[hjlLtz]*n/.test(args[args[0] === "--" ? 1 : 0] ?? "") ? "printf -v and %n set a variable" : undefined;
  }
  if (name === "xxd") {
    const { operands } = bashCommandOperands(args, new Set(["-c", "-cols", "-g", "-groupsize", "-l", "-len", "-n", "-name", "-o", "-s", "-seek", "-R"]));
    return operands.length > 1 ? "xxd writes to its second file" : undefined;
  }
  if (name === "git") {
    const index = gitSubcommandIndex(args);
    const subcommand = args[index];
    if (subcommand?.startsWith("-")) return `the option ${subcommand} is not allowed before the git subcommand, only -C <path> and --no-pager are`;
    if (!subcommand || !JUROR_GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) {
      return `${subcommand ? `the subcommand ${subcommand} is not` : "a subcommand is missing;"} one of the read-only git subcommands ` +
        [...JUROR_GIT_READ_ONLY_SUBCOMMANDS].join(", ");
    }
    const rest = args.slice(index + 1);
    const option = subcommand === "cat-file" ? refusedOption(rest, ["filters", "textconv"])
      : subcommand === "status" ? refusedOption(rest, ["verbose"], "v", "u") // its diff has no --no-textconv
      : refusedOption(rest.filter((arg) => arg !== "--text"), ["output", "ext-diff", "textconv", "open-files-in-pager"],
        subcommand === "grep" ? "O" : "", "efmABC");
    if (option) return `the git option ${option} can write a file or run a helper`;
    return undefined;
  }
  return undefined;
}

/** Reason to block a bash command for the read-only juror role. */
export function jurorBashBlockReason(command: string): string | undefined {
  const detail = jurorRefusal(command);
  return detail && `P03_JUROR_GUARD: refusing ${detail}; ${JUROR_READ_ONLY_GUIDANCE}`;
}

/** The words of one command without its redirections, and which of them is the command. */
function jurorCommand({ tokens }: GuardShellSegment): { words: GuardShellToken[]; start: number } {
  const { consumed } = scanBashRedirections(tokens);
  const words = tokens.filter((_token, index) => !consumed.has(index));
  return { words, start: bashCommandStart(words.map((word) => word.value)) };
}

/** What a juror may not run in this command, if anything. */
function jurorRefusal(command: string): string | undefined {
  const text = String(command ?? "");
  let refusal: string | undefined;
  const expansions: number[] = [];
  const segments = parseGuardShellCommands(text, (index, quoted) => {
    refusal ??= jurorShellDetail(text, index, quoted);
    // $HOME is a path; every other variable, also an empty one, can make another word.
    if (/^\$(?!\{?HOME\b)[\w{@*#?!$-]/.test(text.slice(index, index + 7)) || (!quoted && text[index] === "{")) expansions.push(index);
  });
  if (refusal) return refusal;
  let from = 0;
  for (const segment of segments) {
    const { words, start } = jurorCommand(segment);
    const before = words.slice(0, start).map((word) => word.value);
    if (before.some(bashIsEnvAssignment)) return "variable assignment";
    if (before.some((word) => BASH_SHELL_PREFIXES.has(bashCommandName(word)))) return "shell command wrapper";
    const to = segment.tokens[segment.tokens.length - 1].end;
    const unread = expansions.some((index) => index >= from && index < to && (text[index] === "$" ||
      /,|\{[^}]*\.\./.test(text.slice(index, segment.tokens.find((token) => token.end > index)!.end))));
    from = to;
    if (start >= words.length) continue;
    const word = words[start].value;
    const name = bashCommandName(word);
    if (word.includes("/") && !SYSTEM_COMMAND.test(word)) return `command "${word}", which is outside the system folders`;
    if (!JUROR_READ_ONLY_COMMANDS.has(name)) return `command "${name}"`;
    if (unread && JUROR_COMMANDS_WITH_RISKS.has(name)) {
      return `command "${name}": a variable or {a,b} can hide an option; write the words out, or put the text in single quotes`;
    }
    const detail = jurorReadOnlyCommandDetail(name, words.slice(start + 1).map((arg) => arg.value));
    if (detail) return `command "${name}": ${detail}`;
  }
  return undefined;
}

/** A juror's command with the options that keep git from the diff and textconv programs a
 * repository's own config names. No option does that for filter.<name>.clean, merge.<name>.driver,
 * gpg.program and the diff inside a submodule: those can still run. */
export function jurorSafeCommand(command: string): string {
  let safe = command;
  for (const segment of parseGuardShellCommands(command).reverse()) {
    const { words, start } = jurorCommand(segment);
    if (start >= words.length || bashCommandName(words[start].value) !== "git") continue;
    const args = words.slice(start + 1);
    const subcommand = args[gitSubcommandIndex(args.map((arg) => arg.value))];
    if (!subcommand || !["blame", "diff", "log", "show"].includes(subcommand.value)) continue;
    safe = `${safe.slice(0, subcommand.end)} --no-ext-diff --no-textconv${safe.slice(subcommand.end)}`;
  }
  return safe;
}

/** Git settings for a juror's process: no file watcher from a repository's config is started, and
 * no reading command writes the index or runs the hook for that. */
export function jurorGitSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const count = Number(env.GIT_CONFIG_COUNT) || 0;
  return {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: "core.fsmonitor",
    [`GIT_CONFIG_VALUE_${count}`]: "false",
  };
}

function bashIsEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function bashCommandStart(tokens: string[]): number {
  let index = 0;
  for (;;) {
    if (index >= tokens.length) return index;
    const token = tokens[index];
    if (!token) { index++; continue; }
    if (bashIsEnvAssignment(token)) { index++; continue; }
    if (token === "{" || token === "}" || token === "!" || token === "(" || token === ")") {
      index++;
      continue;
    }
    const name = bashCommandName(token);
    if (BASH_SHELL_PREFIXES.has(name)) {
      index++;
      while (index < tokens.length) {
        const next = tokens[index];
        if (!next) { index++; continue; }
        if (bashIsEnvAssignment(next)) { index++; continue; }
        if (next.startsWith("-")) {
          const option = next;
          index++;
          const valueOptions = BASH_PREFIX_VALUE_OPTIONS[name];
          if (valueOptions?.has(option) && index < tokens.length) index++;
          continue;
        }
        break;
      }
      continue;
    }
    return index;
  }
}

function bashCommandOperands(
  args: string[],
  valueOptions: Set<string>,
  targetDirOptions?: Set<string>,
): { operands: string[]; targetDir?: string } {
  const operands: string[] = [];
  let targetDir: string | undefined;
  let endOptions = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!endOptions && arg === "--") { endOptions = true; continue; }
    if (!endOptions && arg.startsWith("-") && arg !== "-") {
      if (targetDirOptions?.has(arg)) {
        if (index + 1 < args.length) targetDir = args[++index];
        continue;
      }
      let matchedTargetDir = false;
      if (targetDirOptions) {
        for (const option of targetDirOptions) {
          if (option.startsWith("--") && arg.startsWith(`${option}=`)) {
            targetDir = arg.slice(option.length + 1);
            matchedTargetDir = true;
            break;
          }
        }
      }
      if (matchedTargetDir) continue;
      if (valueOptions.has(arg) && index + 1 < args.length) index++;
      continue;
    }
    operands.push(arg);
  }
  return targetDir === undefined ? { operands } : { operands, targetDir };
}

function bashWriteTargets(name: string, args: string[]): string[] {
  if (name === "touch") {
    return bashCommandOperands(args, new Set(["-d", "-r", "-t", "--date", "--reference"])).operands;
  }
  if (name === "mkdir") {
    return bashCommandOperands(args, new Set(["-m", "--mode"])).operands;
  }
  if (name === "rm" || name === "tee") {
    return bashCommandOperands(args, new Set()).operands;
  }
  if (name === "truncate") {
    return bashCommandOperands(args, new Set(["-s", "--size", "-r", "--reference"])).operands;
  }
  if (name === "dd") {
    return args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3));
  }
  if (name === "install" || name === "ln") {
    const createsDirectories = name === "install" &&
      args.some((arg) => arg === "--directory" || /^-[A-Za-z]*d[A-Za-z]*$/.test(arg));
    const { operands, targetDir } = bashCommandOperands(
      args,
      name === "install"
        ? new Set(["-m", "--mode", "-o", "--owner", "-g", "--group", "-S", "--suffix", "-Z"])
        : new Set(["-S", "--suffix", "-Z"]),
      new Set(["-t", "--target-directory"]),
    );
    if (createsDirectories) return targetDir === undefined ? operands : [targetDir, ...operands];
    if (targetDir !== undefined) return [targetDir];
    return operands.length >= 2 ? [operands[operands.length - 1]] : [];
  }
  if (name === "cp" || name === "mv") {
    const { operands, targetDir } = bashCommandOperands(
      args,
      new Set(["-S", "--suffix"]),
      new Set(["-t", "--target-directory"]),
    );
    if (name === "cp") {
      if (targetDir !== undefined) return [targetDir];
      return operands.length >= 2 ? [operands[operands.length - 1]] : [];
    }
    return targetDir !== undefined ? [targetDir, ...operands] : operands;
  }
  if (name === "chmod") {
    const hasReference = args.some((arg) => arg === "--reference" || arg.startsWith("--reference="));
    const { operands } = bashCommandOperands(args, new Set(["--reference"]));
    return hasReference ? operands : operands.slice(1);
  }
  return [];
}

function normalizeShellPath(value: string): string {
  return posix.normalize(value.replace(/\\/g, "/"));
}

export function resolveBashTarget(target: string, cwd: string): string {
  const cleaned = target.replace(/^['"]|['"]$/g, "");
  if (!cleaned) return cleaned;
  if (cleaned.startsWith("/") || cleaned.startsWith("~") || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    return normalizeShellPath(cleaned);
  }
  const base = cwd && cwd !== "." ? cwd.replace(/\\/g, "/").replace(/\/+$/, "") : "";
  return normalizeShellPath(base ? `${base}/${cleaned}` : cleaned);
}

function resolveShellDir(cwd: string, target: string): string {
  const cleaned = target.replace(/^['"]|['"]$/g, "");
  if (!cleaned) return cwd;
  if (cleaned.startsWith("/") || cleaned.startsWith("~") || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    return normalizeShellPath(cleaned);
  }
  const base = cwd && cwd !== "." ? cwd.replace(/\\/g, "/").replace(/\/+$/, "") : "";
  return normalizeShellPath(base ? `${base}/${cleaned}` : cleaned);
}

function pythonInlineCodeArgument(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg || arg === "--") return undefined;
    if (arg === "-c") return args[index + 1];
    if (arg.startsWith("-c") && arg.length > 2) return arg.slice(2);
    if (arg === "-m" || arg.startsWith("-m")) return undefined;
    if (arg === "-W" || arg === "-X" || arg === "--check-hash-based-pycs") { index++; continue; }
    if (arg.startsWith("-")) continue;
    return undefined;
  }
  return undefined;
}

const NODE_VALUE_OPTIONS = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader",
  "-C", "--conditions", "--input-type", "--env-file", "--env-file-if-exists", "--title",
]);

function nodeInlineCodeArgument(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg || arg === "--") return undefined;
    if (arg === "--eval" || arg === "--print") return args[index + 1];
    if (arg.startsWith("--eval=")) return arg.slice("--eval=".length);
    if (arg.startsWith("--print=")) return arg.slice("--print=".length);
    if (/^-[ep]+$/.test(arg)) return args[index + 1];
    if (NODE_VALUE_OPTIONS.has(arg)) { index++; continue; }
    if (arg.startsWith("-")) continue;
    return undefined;
  }
  return undefined;
}

function isProtectedBashWriteDepth(command: string, depth: number, initialCwd = "", base?: string): string | undefined {
  let cwd = initialCwd;
  const targetReason = (target: string): string | undefined => {
    const path = resolveBashTarget(target, cwd);
    return bashProtectedTargetReason(path) ?? (base ? protectedPathReason(base, path) : undefined);
  };
  for (const segment of parseGuardShellCommands(command)) {
    const tokens = segment.tokens;
    const scan = scanBashRedirections(tokens);
    for (const target of scan.targets) {
      const reason = targetReason(target);
      if (reason) return reason;
    }
    const words = tokens.filter((_token, index) => !scan.consumed.has(index)).map((token) => token.value);
    const start = bashCommandStart(words);
    if (start >= words.length) continue;
    const name = bashCommandName(words[start]);
    const args = words.slice(start + 1);
    if (name === "cd" || name === "pushd") {
      let target: string | undefined;
      let afterDash = false;
      for (const arg of args) {
        if (!afterDash && arg === "--") { afterDash = true; continue; }
        if (!afterDash && arg.startsWith("-") && arg !== "-") continue;
        target = arg;
        break;
      }
      if (target && target !== "-") cwd = resolveShellDir(cwd, target);
      continue;
    }
    if (SHELL_INTERPRETERS.has(name)) {
      if (depth < 3) {
        const code = shellCodeArgument(args);
        if (code !== undefined) {
          const reason = isProtectedBashWriteDepth(code, depth + 1, cwd, base);
          if (reason) return reason;
        }
      }
      continue;
    }
    if (PYTHON_INTERPRETER.test(name)) {
      const code = pythonInlineCodeArgument(args);
      if (code !== undefined) {
        for (const target of pythonWriteTargets(code)) {
          const reason = targetReason(target);
          if (reason) return reason;
        }
      }
      for (const body of segment.heredocs) {
        for (const target of pythonWriteTargets(body)) {
          const reason = targetReason(target);
          if (reason) return reason;
        }
      }
      continue;
    }
    if (NODE_INTERPRETER.test(name)) {
      const code = nodeInlineCodeArgument(args);
      if (code !== undefined) {
        for (const target of nodeWriteTargets(code)) {
          const reason = targetReason(target);
          if (reason) return reason;
        }
      }
      for (const body of segment.heredocs) {
        for (const target of nodeWriteTargets(body)) {
          const reason = targetReason(target);
          if (reason) return reason;
        }
      }
      continue;
    }
    if (name === "sed" || name === "perl") {
      const targets = inPlaceEditTargets(name, args);
      if (targets) {
        for (const target of targets) {
          const reason = targetReason(target);
          if (reason) return reason;
        }
      }
      continue;
    }
    if (!BASH_WRITE_COMMANDS.has(name)) continue;
    for (const target of bashWriteTargets(name, args)) {
      const reason = targetReason(target);
      if (reason) return reason;
    }
  }
  return undefined;
}

/** Why a shell command may not run: it writes a protected file. With `base`, the folder the
 * command runs in, links are followed, and removing or moving a folder that holds the hook list
 * counts too. */
export function isProtectedBashWrite(command: string, base?: string): string | undefined {
  const quote = (word: string): string => `'${word.replace(/'/g, "'\\''")}'`;
  const direct = isProtectedBashWriteDepth(command, 0, "", base);
  if (direct) return direct;
  const commands = shellCommands(command);
  for (const code of [...nestedShellCode(command), ...commands.map((words) => words.map(quote).join(" "))]) {
    const reason = isProtectedBashWriteDepth(code, 0, "", base);
    if (reason) return reason;
  }
  return base ? guardFolderReason(command, commands, base) : undefined;
}

const REMOVERS = new Set(["rm", "rmdir", "mv", "unlink", "shred", "trash", "trash-put"]);
const PLACERS = new Set(["mv", "cp", "install", "ln", "rsync"]);
const GUARD_FOLDER_REASON = "it holds the project's Claude hooks and deny rules or the user's approvals";
const GIT_UNSURE_REASON = "git cannot say whether this would remove the project's Claude hooks and deny rules: this is a partial clone, " +
  "where a .gitignore can be missing and git does not mention it, or git's settings cannot be read. So every forced git clean is refused here, " +
  "also with -e .pi. Delete what should go by name, or ask the user to run the command in their own terminal";

/** Removing, moving or linking a folder above the hook list or the approval file, also under a
 * pattern such as .pi/w*. A filter on text; what it misses, Pi notices with the next call. */
function guardFolderReason(command: string, commands: string[][], base: string): string | undefined {
  const project = findHookProject(base);
  const list = join(project, ".pi", "workforce", "claude-hooks.json");
  const kept = [join(agentDir(), "workforce", "approved-hooks.json"), ...(existsSync(list) ? [list] : [])];
  const places = new Set([...kept, ...kept.map(realPath)].flatMap((path) => {
    const above = [path];
    while (dirname(above[above.length - 1]) !== above[above.length - 1]) above.push(dirname(above[above.length - 1]));
    return above;
  }));
  let cwd = base;
  const hit = (operand: string, folders = [...places]): boolean => braceWords(operand).some((word) => {
    const path = toolTargetPath(cwd, word);
    if (folders.includes(path) || folders.includes(realPath(path))) return true;
    if (!/[*?[]/.test(path)) return false;
    return folders.some((place) => {
      const [parts, names] = [path.split("/"), place.split("/")];
      // A shell pattern does not take a name with a leading dot.
      return parts.length === names.length && parts.every((part, index) =>
        globMatcher(part, true).test(names[index]) && !(names[index].startsWith(".") && /^[*?[]/.test(part)));
    });
  });
  const real = [...new Set(kept.map(realPath))];
  let wholeGit = "";
  const inner = [...places].filter((path) => path !== project && path !== realPath(project) && /\/\.pi(?:\/|$)|approved-hooks/.test(path));
  for (const [name, ...args] of commands) {
    const operands = args.filter((arg) => !arg.startsWith("-"));
    if (PLACERS.has(name) && operands.length > 1) {
      // Into a folder: the file keeps its name there. Only what is moved away is taken from here.
      const into = args.some((arg) => /^(?:-t|--target-directory)/.test(arg)) ? operands[0] : operands[operands.length - 1];
      if (operands.some((word) => kept.includes(toolTargetPath(cwd, join(into, basename(word)))))) return GUARD_FOLDER_REASON;
      if (name === "rsync" && args.some((arg) => arg.startsWith("--del")) && hit(into)) return GUARD_FOLDER_REASON;
      if (name === "mv") operands.splice(operands.lastIndexOf(into), 1);
    }
    if (name === "cd" || name === "pushd") cwd = operands[0] ? toolTargetPath(cwd, operands[0]) : cwd;
    else if (REMOVERS.has(name) && !(name === "rm" && args.length && commandsOfFind(commands, args)) && operands.some((word) => hit(word))) return GUARD_FOLDER_REASON;
    else if (name === "ln" && operands.some((word) => hit(word, inner))) return GUARD_FOLDER_REASON;
    else if (name === "find" && findRemoves(args)) {
      if (findReaches(args, cwd, real, REMOVERS) ?? (operands.some((word) => hit(word)) && findNames(args))) return GUARD_FOLDER_REASON;
    }
    else if (name === "git" && kept.includes(list)) {
      // `git -C sub clean` comes a second time as `git clean`, without the folder.
      const again = wholeGit.endsWith(`\0${args.join("\0")}`);
      wholeGit = args.join("\0");
      const at = args.findIndex((arg) => /^(?:clean|rm|mv)$/.test(arg));
      if (at < 0 || again) continue;
      if (args[at] !== "clean") { if (operands.some((word) => hit(word))) return GUARD_FOLDER_REASON; continue; }
      const forced = args.some((arg) => arg === "--force" || /^-[a-zA-Z]*f/.test(arg)) && !args.some((arg) => arg === "--dry-run" || /^-[a-zA-Z]*n/.test(arg));
      const paths = operands.slice(operands.indexOf("clean") + 1);
      const onlyIgnored = args.some((arg) => /^-[a-zA-Z]*X/.test(arg));
      const spares = !onlyIgnored && / (?:-e |--exclude[= ])\/?\.pi\/?(?= |$)/.test(` ${args.join(" ")}`);
      const reaches = forced && (gitCleanReaches(args, cwd, real) ?? (!spares && (!paths.length || paths.some((word) => hit(word)))));
      if (reaches === "unsure") return GIT_UNSURE_REASON;
      if (reaches) {
        return `${GUARD_FOLDER_REASON}; git clean leaves it with -e ${onlyIgnored ? "'!.pi'" : ".pi"}`;
      }
    }
  }
  // A script given on the command line that removes or moves what it names as text.
  if (/\b(?:rmtree|renames?|unlink|rmdir|os\.(?:remove|replace)|move|rm|rmSync|renameSync|unlinkSync|rmdirSync|symlink|symlinkSync)\s*\(/.test(command) &&
    [...command.matchAll(/(?<=["'])[^"'\s]+(?=["'])/g)].some(([word]) => hit(word, inner))) return GUARD_FOLDER_REASON;
  return undefined;
}

function braceWords(word: string): string[] {
  const braces = /^([^{}]*)\{([^{}]*,[^{}]*)\}([\s\S]*)$/.exec(word);
  return braces ? braces[2].split(",").slice(0, 50).flatMap((part) => braceWords(`${braces[1]}${part}${braces[3]}`)).slice(0, 200) : [word];
}

function findRemoves(args: string[]): boolean {
  return args.includes("-delete") || args.some((arg, index) => /^-(?:exec|ok)(?:dir)?$/.test(arg) && REMOVERS.has(basename(args[index + 1] ?? "")));
}

/** Whether the names a find looks for can be a guard file or its folders. */
function findNames(args: string[]): boolean {
  const wanted = args.flatMap((arg, index) => /^-i?name$/.test(arg) ? [args[index + 1] ?? ""] : []);
  return !wanted.length || wanted.some((name) => ["claude-hooks.json", "approved-hooks.json", "workforce", ".pi"]
    .some((kept) => globMatcher(name.toLowerCase()).test(kept)));
}

/** An `rm` that stands for the -delete of a find: that find is looked at itself. */
function commandsOfFind(commands: string[][], args: string[]): boolean {
  const paths = args.filter((arg) => !arg.startsWith("-")).join("\0");
  return commands.some(([name, ...rest]) => name === "find" && rest.includes("-delete") &&
    rest.slice(0, rest.findIndex((word) => word.startsWith("-"))).join("\0") === paths);
}

// ── model-modes.json guard (M1: mode changes go through the model_mode tool, and picks are the user's) ──
const MODEL_MODES_FILENAME = "model-modes.json";
const MODEL_MODE_TOOL_REASON =
  'Refusing to change the "mode" field in model-modes.json directly; use the model_mode tool ' +
  '(actions: "status", "single", "anthropic", or "multi", optional scope "all" or "project") so login and ' +
  "model validation run. Provider and agents rows may still be edited when the user asks, leaving mode unchanged.";
const MODEL_PICKS_REASON =
  "Refusing to change the picks of multi mode in model-modes.json: only the user picks these models, by typing " +
  "/model-mode multi choose in Pi's window.";

export function isModelModesPath(target: string): boolean {
  const normalized = String(target || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").pop() === MODEL_MODES_FILENAME;
}

/** The model modes file that a target names or leads to through a link. */
function modelModesFile(cwd: string, target: string): string | undefined {
  const path = realPath(toolTargetPath(toolTargetPath("/", cwd), target));
  return isModelModesPath(target) || isModelModesPath(path) ? path : undefined;
}

/** Whether a target is the user's own file, for all projects. */
function isOwnModelModes(cwd: string, target: string): boolean {
  const known = target.replace(new RegExp(`^\\$\\{?${AGENT_DIR_VARIABLE}\\}?(?=/)`), () => agentDir()).replace(/^\$\{?HOME\}?(?=\/)/, "~");
  return modelModesFile(cwd, known) === realPath(join(agentDir(), "workforce", MODEL_MODES_FILENAME));
}

function readTextIfFile(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

/** The text of an ordinary file; reading a pipe or a device could wait for ever. */
function regularFileText(path: string): string | undefined {
  try { return statSync(path).isFile() ? readFileSync(path, "utf8") : undefined; } catch { return undefined; }
}

const OWN_FILE_REASON =
  "Refusing to write the user's own model-modes.json from the shell: the model_mode tool switches the mode and the login, " +
  "and the edit tool changes provider and agents rows; both ask the user in Pi's window. A change made any other way is not " +
  "used until the user said yes to it.";

type GuardedField = "mode" | "picks";

interface ParsedModeField {
  ok: boolean;
  has: boolean;
  value: unknown;
}

function parseModeField(text: string | undefined, field: GuardedField): ParsedModeField {
  if (text === undefined) return { ok: true, has: false, value: undefined };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, has: false, value: undefined };
    }
    const has = Object.prototype.hasOwnProperty.call(parsed, field);
    return { ok: true, has, value: (parsed as any)[field] };
  } catch {
    return { ok: false, has: false, value: undefined };
  }
}

function mentions(text: string, field: GuardedField): boolean {
  return new RegExp(`(?:["']${field}["']\\s*[:=]|["']${field}["']\\s*\\]|\\.${field}\\b|\\b${field}\\b\\s*[:=])`).test(text);
}

/** Why a text that names a guarded field may not go into the file. */
function mentionReason(text: string): string | undefined {
  return mentions(text, "picks") ? MODEL_PICKS_REASON : mentions(text, "mode") ? MODEL_MODE_TOOL_REASON : undefined;
}

function fieldChanged(beforeText: string | undefined, afterText: string | undefined, field: GuardedField): boolean {
  const before = parseModeField(beforeText, field);
  const after = parseModeField(afterText, field);
  if (before.ok && after.ok) {
    return before.has !== after.has || (before.has && JSON.stringify(before.value) !== JSON.stringify(after.value));
  }
  const afterMentions = mentions(afterText ?? "", field);
  return mentions(beforeText ?? "", field) !== afterMentions || (!after.ok && afterMentions);
}

function modelModeChangeReason(beforeText: string | undefined, afterText: string | undefined): string | undefined {
  if (fieldChanged(beforeText, afterText, "picks")) return MODEL_PICKS_REASON;
  return fieldChanged(beforeText, afterText, "mode") ? MODEL_MODE_TOOL_REASON : undefined;
}

function applyEditText(existing: string, input: any): string | undefined {
  if (Array.isArray(input?.edits)) {
    let text = existing;
    for (const edit of input.edits) {
      if (typeof edit?.oldText !== "string" || typeof edit?.newText !== "string") continue;
      if (edit.oldText === "") text += edit.newText;
      else if (text.includes(edit.oldText)) text = text.replace(edit.oldText, edit.newText);
    }
    return text;
  }
  if (typeof input?.oldText === "string" && typeof input?.newText === "string") {
    if (input.oldText === "") return existing + input.newText;
    return existing.includes(input.oldText) ? existing.replace(input.oldText, input.newText) : undefined;
  }
  if (typeof input?.content === "string") return input.content;
  return undefined;
}

export function modelModeToolWriteReason(cwd: string, toolName: string, input: unknown): string | undefined {
  const name = String(toolName || "").toLowerCase();
  if (!["write", "edit", "patch", "multi_edit", "multiedit"].includes(name)) return undefined;
  const data = (input && typeof input === "object" ? input : {}) as any;
  const target = String(data.path ?? data.file_path ?? data.file ?? "");
  const file = target ? modelModesFile(cwd, target) : undefined;
  if (!file) return undefined;
  const existing = readTextIfFile(file);
  if (name === "write") {
    const content = typeof data.content === "string" ? data.content
      : typeof data.text === "string" ? data.text : undefined;
    if (content === undefined) return undefined;
    return modelModeChangeReason(existing, content);
  }
  if (name === "edit" || name === "multi_edit" || name === "multiedit") {
    const proposed = applyEditText(existing ?? "", data);
    if (proposed !== undefined) return modelModeChangeReason(existing, proposed);
    const edits = Array.isArray(data.edits) ? data.edits : [];
    const candidate = [data.newText, data.patch, ...edits.map((edit: any) => edit?.newText)]
      .filter((value: unknown): value is string => typeof value === "string").join("\n");
    return mentionReason(candidate);
  }
  const patch = typeof data.patch === "string" ? data.patch : JSON.stringify(data ?? {});
  const changedLines = patch.split(/\r?\n/).filter((line) => /^[+-]/.test(line) && !/^\+\+\+|^---/.test(line));
  return mentionReason(changedLines.join("\n"));
}

/** What a write or edit makes of the user's own model modes file, from the old text to the new one;
 * undefined for any other file. */
function ownModelModesWrite(cwd: string, toolName: string, input: any): { path: string; before?: string; after?: string } | undefined {
  if (!["write", "edit"].includes(toolName)) return undefined;
  const target = String(input?.path ?? input?.file_path ?? "");
  const path = target ? modelModesFile(cwd, target) : undefined;
  if (!path || !isOwnModelModes(cwd, target)) return undefined;
  const before = readTextIfFile(path);
  if (toolName === "write") return { path, before, after: typeof input.content === "string" ? input.content : undefined };
  return { path, before, after: editedText(before ?? "", callEdits(input)) };
}

/** All edits of a call: its list, and the older form with one old and one new text. */
function callEdits(input: any): any[] {
  const single = typeof input.oldText === "string" ? [{ oldText: input.oldText, newText: input.newText }] : [];
  return [...(Array.isArray(input.edits) ? input.edits : []), ...single];
}

/** Why a write or edit may not go on because of a block that the user marked immutable. */
function immutableWriteReason(cwd: string, toolName: string, input: any): string | undefined {
  const target = String(input?.path ?? input?.file_path ?? "");
  const text = target ? regularFileText(toolTargetPath(cwd, target)) : undefined;
  if (text === undefined) return undefined;
  const before = plainText(text);
  // Pi writes a byte order mark in a new text into the file, where it can take a marker away.
  const plain = (value: unknown) => typeof value === "string" ? plainLineEnds(value) : value;
  const after = toolName === "write" ? plainText(String(input.content ?? ""))
    : editedText(before, callEdits(input).map((edit) => ({ oldText: plain(edit?.oldText), newText: plain(edit?.newText) })));
  return immutableBlockReason(target, before, after);
}

/** The text after the edits, as Pi makes it: each old text is found in the original, and once.
 * Undefined where Pi would refuse, or would take a text that only looks alike. */
function editedText(text: string, edits: any[]): string | undefined {
  if (!edits.length || edits.some((edit) => !edit?.oldText || typeof edit.oldText !== "string" || typeof edit.newText !== "string" ||
    text.split(edit.oldText).length !== 2)) return undefined;
  const places = edits.map(({ oldText, newText }) => ({ start: text.indexOf(oldText), end: text.indexOf(oldText) + oldText.length, newText }))
    .sort((a, b) => a.start - b.start);
  if (places.some(({ start }, index) => index > 0 && start < places[index - 1].end)) return undefined;
  return places.reduceRight((out, { start, end, newText }) => out.slice(0, start) + newText + out.slice(end), text);
}

/** Why a write or edit of the user's own file may not go on. Its login and rows decide who bills
 * for every project, so the user is asked; the mode and the picks are not for the model at all. */
async function ownModelModesReason(ctx: any, { path, before, after }: { path: string; before?: string; after?: string }, call: string): Promise<string | undefined> {
  if (after === undefined) {
    return `the new text of ${path} cannot be told from this call; give the edit tool each old text exactly as it is there, once`;
  }
  return modelModeChangeReason(before, after) ?? await settingsEditReason(ctx, path, after, call);
}

function collectModelModeBashWrites(command: string, depth: number, initialCwd: string,
  hits: Array<{ target: string; text: string; cwd: string }>): void {
  let cwd = initialCwd;
  for (const segment of parseGuardShellCommands(command)) {
    const tokens = segment.tokens;
    const scan = scanBashRedirections(tokens);
    const heredocText = segment.heredocs.join("\n");
    const segmentText = [tokens.map((token) => token.value).join(" "), heredocText].filter(Boolean).join("\n");
    for (const target of scan.targets) {
      if (isModelModesPath(target)) hits.push({ target, text: segmentText, cwd });
    }
    const words = tokens.filter((_token, index) => !scan.consumed.has(index)).map((token) => token.value);
    const start = bashCommandStart(words);
    if (start >= words.length) continue;
    const name = bashCommandName(words[start]);
    const args = words.slice(start + 1);
    if (name === "cd" || name === "pushd") {
      let target: string | undefined;
      let afterDash = false;
      for (const arg of args) {
        if (!afterDash && arg === "--") { afterDash = true; continue; }
        if (!afterDash && arg.startsWith("-") && arg !== "-") continue;
        target = arg;
        break;
      }
      if (target && target !== "-") cwd = resolveShellDir(cwd, target);
      continue;
    }
    if (SHELL_INTERPRETERS.has(name)) {
      if (depth < 3) {
        const code = shellCodeArgument(args);
        if (code !== undefined) collectModelModeBashWrites(code, depth + 1, cwd, hits);
      }
      continue;
    }
    if (PYTHON_INTERPRETER.test(name)) {
      const code = pythonInlineCodeArgument(args);
      if (code !== undefined) {
        for (const target of pythonWriteTargets(code)) {
          if (isModelModesPath(target)) hits.push({ target, text: code, cwd });
        }
      }
      for (const body of segment.heredocs) {
        for (const target of pythonWriteTargets(body)) {
          if (isModelModesPath(target)) hits.push({ target, text: body, cwd });
        }
      }
      continue;
    }
    if (NODE_INTERPRETER.test(name)) {
      const code = nodeInlineCodeArgument(args);
      if (code !== undefined) {
        for (const target of nodeWriteTargets(code)) {
          if (isModelModesPath(target)) hits.push({ target, text: code, cwd });
        }
      }
      for (const body of segment.heredocs) {
        for (const target of nodeWriteTargets(body)) {
          if (isModelModesPath(target)) hits.push({ target, text: body, cwd });
        }
      }
      continue;
    }
    if (name === "sed" || name === "perl") {
      const targets = inPlaceEditTargets(name, args);
      if (targets) {
        for (const target of targets) {
          if (isModelModesPath(target)) hits.push({ target, text: segmentText, cwd });
        }
      }
      continue;
    }
    if (!BASH_WRITE_COMMANDS.has(name)) continue;
    for (const target of bashWriteTargets(name, args)) {
      if (isModelModesPath(target)) {
        const text = name === "tee" || name === "mv" || name === "cp" ? command : segmentText;
        hits.push({ target, text, cwd });
      }
    }
  }
}

export function modelModeBashWriteReason(cwd: string, command: string): string | undefined {
  let text = String(command || "");
  const hits: Array<{ target: string; text: string; cwd: string }> = [];
  collectModelModeBashWrites(text, 0, cwd, hits);
  for (const hit of hits) {
    if (mentions(hit.text, "mode")) return MODEL_MODE_TOOL_REASON;
    // A first hint, no protection: what is written there another way waits for the user's yes (accepted-models.ts).
    if (isOwnModelModes(hit.cwd, hit.target)) return OWN_FILE_REASON;
  }
  // A redirection whose target is in sight is no write to the file: it would be a hit.
  text = text.replace(/\d*>{1,2}(?:&\d|\s*[\w./~-]+(?=[\s;|&)]|$))/g, " ");
  if (!hits.length && /model-modes\.json/.test(text) && mentions(text, "mode")
    && /(?:>|>>|\btee\b|\bsed\b[^\n]*\s-i|\bperl\b[^\n]*\s-i|write_text|write_bytes|writeFile|json\.dump|\bopen\s*\([^)]*['"][wax])/.test(text)) {
    return MODEL_MODE_TOOL_REASON;
  }
  return undefined;
}

export function needsStdinWarning(command: string): boolean {
  const trimmed = command.trim();
  return /(?:^|[;&|]\s*)read\b/.test(trimmed) || /(?:^|[;&|]\s*)cat\s*(?:$|[;&|])/.test(trimmed);
}

/** Shell script file bodies are inspected so a heavy script is queued without parsing its output. */
export function scriptHeavyContent(cwd: string, command: string): string {
  for (const target of shellScriptTargets(command)) {
    try {
      const path = resolve(cwd, target);
      const stats = statSync(path);
      if (!stats.isFile() || stats.size > 256 * 1024) continue;
      const text = readFileSync(path, "utf8");
      if (isHeavyCommand(text)) return text;
    } catch { /* a missing target stays a plain script command */ }
  }
  return "";
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface LiveAgentTarget {
  pid?: number;
  agent?: string;
  spawnId?: string;
}

export interface GuardOptions {
  onActivityChange?: (ctx: any, session: string, reason: string) => void;
  onResultArrived?: (session: string, jobId?: string) => void;
  getLiveAgents?: () => LiveAgentTarget[];
  getLiveAgentPids?: () => number[];
  liveAgentPids?: number[] | (() => number[]);
}

const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);

function numericPid(value: unknown): number | undefined {
  const pid = typeof value === "number" ? value
    : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function liveAgentTargets(options: GuardOptions = {}): LiveAgentTarget[] {
  const targets: LiveAgentTarget[] = [];
  const add = (source: LiveAgentTarget) => {
    const pid = numericPid(source.pid);
    if (pid === undefined) return;
    const existing = targets.find((target) => target.pid === pid);
    if (!existing) {
      targets.push({ pid, ...(source.agent ? { agent: source.agent } : {}),
        ...(source.spawnId ? { spawnId: source.spawnId } : {}) });
      return;
    }
    if (source.agent && !existing.agent) existing.agent = source.agent;
    if (source.spawnId && !existing.spawnId) existing.spawnId = source.spawnId;
  };
  if (typeof options.getLiveAgents === "function") {
    try {
      for (const agent of options.getLiveAgents() ?? []) if (agent) add(agent);
    } catch { /* guard degrades open */ }
  }
  try {
    const source = typeof options.getLiveAgentPids === "function" ? options.getLiveAgentPids()
      : typeof options.liveAgentPids === "function" ? options.liveAgentPids()
        : options.liveAgentPids;
    if (Array.isArray(source)) {
      for (const pid of source) add({ pid: pid as number });
    }
  } catch { /* guard degrades open */ }
  return targets;
}

function killTargetPids(args: string[]): { pids: number[]; signal?: string } {
  const pids: number[] = [];
  let signal: string | undefined;
  let afterDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!afterDash && arg === "--") { afterDash = true; continue; }
    if (!afterDash && (arg === "-s" || arg === "-n")) {
      signal = args[i + 1];
      i++;
      continue;
    }
    if (!afterDash && /^-(?:s|n).+/.test(arg)) {
      signal = arg.slice(2);
      continue;
    }
    if (!afterDash && /^-[A-Za-z]+$/.test(arg)) {
      if (arg === "-l" || arg === "-L") return { pids: [], signal: undefined };
      signal = arg.slice(1);
      continue;
    }
    if (!afterDash && /^-\d+$/.test(arg)) {
      signal = arg.slice(1);
      continue;
    }
    if (!afterDash && arg.startsWith("-")) continue;
    const pid = numericPid(arg);
    if (pid !== undefined) pids.push(pid);
  }
  return { pids, signal };
}

function shellCodeArgument(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return undefined;
    if (arg === "-o" || arg === "+o" || arg === "--rcfile") { i++; continue; }
    if (arg.startsWith("-") || arg.startsWith("+")) {
      if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return args[i + 1];
      continue;
    }
    return undefined;
  }
  return undefined;
}

function findAgentStopTarget(command: string, targets: LiveAgentTarget[], depth = 0): LiveAgentTarget | undefined {
  if (!command || !targets.length) return undefined;
  const byPid = new Map<number, LiveAgentTarget>();
  for (const target of targets) if (target.pid !== undefined) byPid.set(target.pid, target);
  for (const invocation of commandInvocations(command)) {
    if (invocation.name === "kill") {
      const { pids, signal } = killTargetPids(invocation.args);
      if (signal === "0") continue;
      for (const pid of pids) {
        const target = byPid.get(pid);
        if (target) return target;
      }
      continue;
    }
    if (invocation.name === "pkill") {
      for (const arg of invocation.args) {
        if (!arg || arg === "--") continue;
        if (/^\d+$/.test(arg)) {
          const target = byPid.get(Number(arg));
          if (target) return target;
        }
        if (/^-\d+$/.test(arg)) {
          const target = byPid.get(Number(arg.slice(1)));
          if (target) return target;
        }
        for (const target of targets) {
          if (target.spawnId && arg.includes(target.spawnId)) return target;
        }
      }
      continue;
    }
    if (SHELL_INTERPRETERS.has(invocation.name) && depth < 3) {
      const code = shellCodeArgument(invocation.args);
      if (code) {
        const found = findAgentStopTarget(code, targets, depth + 1);
        if (found) return found;
      }
    }
  }
  return undefined;
}

/** Reason for blocking a bash command that kills a running agent's child process. */
export function agentStopReason(
  command: string,
  agentsOrPids: Array<number | LiveAgentTarget> = [],
): string | undefined {
  const targets: LiveAgentTarget[] = [];
  for (const entry of agentsOrPids) {
    const source = typeof entry === "number" ? { pid: entry } : entry;
    const pid = numericPid(source?.pid);
    if (pid === undefined) continue;
    targets.push({ pid, ...(source.agent ? { agent: source.agent } : {}),
      ...(source.spawnId ? { spawnId: source.spawnId } : {}) });
  }
  const target = findAgentStopTarget(command, targets);
  if (!target) return undefined;
  const pidPart = target.pid !== undefined ? ` process ${target.pid}` : "";
  const who = target.agent || target.spawnId
    ? ` (${[target.agent, target.spawnId].filter(Boolean).join(", ")})` : "";
  const stop = target.spawnId
    ? `Use /subagent-stop ${target.spawnId} instead.`
    : "Use /subagent-stop instead.";
  return `P03_AGENT_STOP_GUARD: refusing to kill running subagent${pidPart}${who}; ${stop}`;
}

export function registerGuards(pi: ExtensionAPI, options: GuardOptions = {}): void {
  const notifyActivity = (ctx: any, session: string, reason: string) => {
    try { options.onActivityChange?.(ctx, session, reason); } catch { /* UI refresh is advisory */ }
  };
  const stdinWarnings = new Set<string>();
  const heavyNotices = new Map<string, string>();
  const backgroundCalls = new Map<string, string>();
  const autoBackgroundLabels = new Map<string, string>();
  const autoBackgroundLogs = new Map<string, string>();
  const autoBackgroundDescriptions = new Map<string, string>();
  const explicitBackgroundDescriptions = new Map<string, string>();
  const originalCommands = new Map<string, string>();
  const observedCalls = new Map<string, { token: string; command: string }>();
  const backgroundWakeTimers = new Map<string, ReturnType<typeof setInterval>>();
  const backgroundWakeContexts = new Map<string, any>();

  const stopBackgroundWakeTimer = (session: string) => {
    const timer = backgroundWakeTimers.get(session);
    if (timer !== undefined) {
      clearInterval(timer);
      backgroundWakeTimers.delete(session);
    }
    backgroundWakeContexts.delete(session);
  };
  const stopAllBackgroundWakeTimers = () => {
    for (const session of [...backgroundWakeTimers.keys()]) stopBackgroundWakeTimer(session);
  };
  const runningForSession = (sample: { running: number; runningBySession?: Record<string, number> }, session: string): number => {
    if (sample.runningBySession && typeof sample.runningBySession === "object") {
      return Number(sample.runningBySession[session] ?? 0);
    }
    return sample.running;
  };
  const backgroundUserLine = (notice: any): string | undefined => {
    const exitCode = notice?.exitCode;
    if (exitCode === undefined || exitCode === null || Number(exitCode) === 0) return undefined;
    return `Workforce background job ended with exit code ${exitCode}.`;
  };
  const notifyBackgroundUser = (ctx: any, notice: any) => {
    const line = backgroundUserLine(notice);
    if (!line) return;
    reportNotice({ ctx, message: line, kind: "warning" });
  };
  const backgroundStartLine = (label: string | undefined, pid: number | undefined): string => {
    const what = label ? ` ${label} command` : "";
    const pidPart = pid !== undefined ? ` (pid ${pid})` : "";
    return `Running${what} in background${pidPart}.`;
  };
  const sendHiddenModelDetail = (customType: string, content: string, details: any, currentCtx?: any) => {
    const sendMessage = (pi as any).sendMessage;
    if (typeof sendMessage !== "function") {
      reportDegrade({ ctx: currentCtx, where: `${customType}_delivery`,
        message: `Workforce ${customType} delivery degraded: pi.sendMessage unavailable` });
      return;
    }
    const fail = (error: unknown) => {
      reportDegrade({ ctx: currentCtx, where: `${customType}_delivery`,
        message: `Workforce ${customType} delivery failed: ${error instanceof Error ? error.message : String(error)}` });
    };
    try {
      const pending = sendMessage.call(pi, {
        customType,
        content,
        display: false,
        details,
      }, { deliverAs: "steer" });
      if (pending && typeof pending.catch === "function") pending.catch(fail);
    } catch (error) {
      fail(error);
    }
  };
  const consumeMarkerTail = (content: any[], token: string,
    kinds: { background?: boolean; observed?: boolean }): { markers?: ReturnType<typeof parseMarkerTail>; content: any[] } => {
    const blocks = [...content];
    for (let index = blocks.length - 1; index >= 0; index--) {
      const block = blocks[index];
      if (!block || block.type !== "text" || typeof block.text !== "string") {
        return { content };
      }
      if (block.text.trim() === "") continue;
      const tail = parseMarkerTail(block.text, token, kinds);
      if (!tail) return { content: blocks };
      if (tail.rest === "") blocks.splice(index, 1);
      else blocks[index] = { ...block, text: tail.rest };
      return { markers: tail, content: blocks };
    }
    return { content: blocks };
  };
  const deliverBackgroundNotice = (ctx: any, notice: any) => {
    const content = `Workforce background: ${formatBackgroundNotice(notice)}`;
    try { options.onResultArrived?.(String(notice?.session ?? ""), notice?.id); }
    catch { /* result-arrival bookkeeping is advisory */ }
    notifyBackgroundUser(ctx, notice);
    const sendMessage = (pi as any).sendMessage;
    if (typeof sendMessage !== "function") {
      reportDegrade({ ctx, cwd: ctx?.cwd, session: notice?.session || ctx?.sessionManager?.getSessionId?.(),
        where: "background_delivery", message: "Workforce background delivery degraded: pi.sendMessage unavailable" });
      return;
    }
    const fail = (error: unknown) => {
      reportDegrade({ ctx, cwd: ctx?.cwd, session: notice?.session || ctx?.sessionManager?.getSessionId?.(),
        where: "background_delivery",
        message: `Workforce background delivery failed: ${error instanceof Error ? error.message : String(error)}` });
    };
    try {
      const pending = sendMessage.call(pi, {
        customType: "workforce-background",
        content,
        display: false,
        details: notice,
      }, { triggerTurn: true, deliverAs: "steer" });
      if (pending && typeof pending.catch === "function") pending.catch(fail);
    } catch (error) {
      fail(error);
    }
  };
  const pollBackgroundWake = (session: string) => {
    const ctx = backgroundWakeContexts.get(session);
    if (!ctx) {
      stopBackgroundWakeTimer(session);
      return;
    }
    const sample = sampleBackgroundState(ctx.cwd);
    for (const notice of sample.notices) {
      if (notice.session === session) deliverBackgroundNotice(ctx, notice);
    }
    if (runningForSession(sample, session) <= 0) stopBackgroundWakeTimer(session);
  };
  const ensureBackgroundWakeTimer = (ctx: any, session: string) => {
    if (!ctx?.hasUI || !session) return;
    if (process.env.PI_WORKFORCE_BG === "off") return;
    const depth = Number(process.env.PI_WORKFORCE_DEPTH ?? "0");
    if ((Number.isFinite(depth) && depth > 0) || process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR) return;
    backgroundWakeContexts.set(session, ctx);
    if (backgroundWakeTimers.has(session)) return;
    pollBackgroundWake(session);
    if (!backgroundWakeContexts.has(session) || backgroundWakeTimers.has(session)) return;
    const timer = setInterval(() => pollBackgroundWake(session), Math.max(10, backgroundNotifyMs()));
    if (typeof (timer as any).unref === "function") (timer as any).unref();
    backgroundWakeTimers.set(session, timer);
  };

  pi.on("input", async (event, ctx) => {
    bindReportContext(ctx);
    const session = ctx?.sessionManager?.getSessionId?.();
    if (session && event?.source !== "extension" && isConversionPrompt(event?.text)) {
      conversionSessions.add(session);
    }
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    bindReportContext(ctx);
    const session = ctx.sessionManager.getSessionId();
    if ((event as any)?.messageType === "user" && isConversionPrompt((event as any)?.prompt)) {
      conversionSessions.add(session);
    }
    if (process.env.PI_WORKFORCE_BG === "off") return;
    if (backgroundWakeTimers.has(session) && ctx?.hasUI) backgroundWakeContexts.set(session, ctx);
    const sample = sampleBackgroundState(ctx.cwd);
    const notices = sample.notices.filter((notice) => notice.session === session);
    if (backgroundWakeTimers.has(session) && runningForSession(sample, session) <= 0) {
      stopBackgroundWakeTimer(session);
    }
    if (!notices.length) return;
    for (const notice of notices) {
      try { options.onResultArrived?.(session, notice?.id); }
      catch { /* result-arrival bookkeeping is advisory */ }
    }
    const messages = notices.map((notice) => formatBackgroundNotice(notice));
    const current = event.systemPromptOptions.sections["workforce-bg"];
    const lines = messages.map((message) => `- ${message}`);
    event.systemPromptOptions.sections["workforce-bg"] = current ? `${current}\n${lines.join("\n")}` : lines.join("\n");
    for (const notice of notices) notifyBackgroundUser(ctx, notice);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const session = ctx?.sessionManager?.getSessionId?.();
    if (session) {
      stopBackgroundWakeTimer(session);
      conversionSessions.delete(session);
    } else {
      stopAllBackgroundWakeTimers();
    }
    observedCalls.clear();
    backgroundCalls.clear();
  });

  pi.on("tool_call", async (event, ctx) => {
    bindReportContext(ctx);
    const dispatchReason = dispatchBlockReason(ctx.cwd, event.toolName, event.input,
      Number(process.env.PI_WORKFORCE_DEPTH ?? "0"), process.env.PI_WORKFORCE_CHILD);
    if (dispatchReason) return { block: true, reason: `P03_DISPATCH_GUARD: ${dispatchReason}` };
    let ownModes = ownModelModesWrite(ctx.cwd, event.toolName, event.input);
    if (ownModes) {
      // An answer to what waits there can change the file, so the edit is looked at after it.
      if (!settingsEditOpen(ctx)) await askOwnSettings(ctx, "answer").catch(() => undefined);
      ownModes = ownModelModesWrite(ctx.cwd, event.toolName, event.input);
    }
    const modelModeEditReason = ownModes ? await ownModelModesReason(ctx, ownModes, String(event.toolCallId ?? ""))
      : modelModeToolWriteReason(ctx.cwd, event.toolName, event.input);
    if (modelModeEditReason) return { block: true, reason: `P03_GUARD_MODEL_MODE: ${modelModeEditReason}` };
    const session = ctx?.sessionManager?.getSessionId?.();
    if (session && conversionSessions.has(session)) {
      if (event.toolName === "read") {
        const target = String((event.input as any)?.path ?? (event.input as any)?.file_path ?? "");
        if (target && isMcpConfigPath(target)) {
          return {
            block: true,
            reason: "P03_CONVERT_SECRET_GUARD: do not open .mcp.json directly during a conversion; " +
              "\"" + join(agentDir(), "workforce", "bin", "pwf") + "\" convert reports it with secret values replaced by ${NAME} placeholders and never prints values.",
          };
        }
      }
      if (event.toolName === "bash" || event.toolName === "powershell") {
        const command = String((event.input as any)?.command ?? "");
        if (readsMcpConfig(command)) {
          return {
            block: true,
            reason: "P03_CONVERT_SECRET_GUARD: do not cat or read .mcp.json directly during a conversion; " +
              "\"" + join(agentDir(), "workforce", "bin", "pwf") + "\" convert reports it with secret values replaced by ${NAME} placeholders and never prints values.",
          };
        }
      }
    }
    if (event.toolName === "write" || event.toolName === "edit") {
      const target = String((event.input as any)?.path ?? (event.input as any)?.file_path ?? "");
      const reason = target ? protectedPathReason(ctx.cwd, target) ?? approvalWriteReason(ctx.cwd, target) : undefined;
      if (reason) return { block: true, reason: `P03_GUARD_PROTECTED_WRITE: ${reason}` };
      let blockReason: string | undefined;
      try { blockReason = immutableWriteReason(ctx.cwd, event.toolName, event.input); }
      catch (error) { reportDegrade({ ctx, where: "directives", error }); }
      if (blockReason) return { block: true, reason: `P03_GUARD_IMMUTABLE_BLOCK: ${blockReason}` };
    }
    if (event.toolName === "bash" || event.toolName === "powershell") {
      let command = String((event.input as any)?.command ?? "");
      if (isJurorRole()) {
        const refusal = jurorRefusal(command);
        // A juror reports what it finds; a command it may not run is no error of the session.
        if (refusal && answerWithoutRunning(pi, event, `Not run, ${refusal}. ${JUROR_READ_ONLY_GUIDANCE}`)) return;
        if (refusal) return { block: true, reason: jurorBashBlockReason(command)! };
        const safe = jurorSafeCommand(command);
        if (safe !== command) { (event.input as any).command = safe; command = safe; }
      }
      if (process.env.PI_WORKFORCE_TZ !== "off") {
        const zoned = applyZoneCommand(ctx.cwd, command);
        if (zoned !== command) { (event.input as any).command = zoned; command = zoned; }
      }
      const modelModeWriteReason = modelModeBashWriteReason(ctx.cwd, command);
      if (modelModeWriteReason) return { block: true, reason: `P03_GUARD_MODEL_MODE: ${modelModeWriteReason}` };
      const protectedReason = isProtectedBashWrite(command, ctx.cwd) ?? approvalBashReason(command, ctx.cwd);
      if (protectedReason) return { block: true, reason: `P03_GUARD_PROTECTED_WRITE: ${protectedReason}` };
      const stopReason = agentStopReason(command, liveAgentTargets(options));
      if (stopReason) return { block: true, reason: stopReason };
      if (isManualChildPiCommand(command)) {
        return {
          block: true,
          reason: "P03_DISPATCH_GUARD: do not start a child pi by hand with PI_WORKFORCE_CHILD " +
            "(or PI_WORKFORCE_JUROR) in the environment; dispatch the agent with the subagent tool instead.",
        };
      }
      if (isHeavyBypassCommand(command)) {
        return {
          block: true,
          reason: "P03_HEAVY_GUARD: refusing to set or export PI_WORKFORCE_HEAVY in a bash command to bypass " +
            "the heavy queue; let heavy commands wait in the queue, and use the Workforce plugin control " +
            "(not a bash environment override) when heavy queueing must be disabled for a session.",
        };
      }
      if (isHeavyReleaseCommand(command)) {
        return {
          block: true,
          reason: "P03_HEAVY_GUARD: refusing to run wf-heavy release from bash; only the Workforce plugin " +
            "releases heavy slots in its own lifecycle. Let the plugin release the queue ticket for the job it started.",
        };
      }
      if (isFetchCommand(command) && process.env.PI_WORKFORCE_FETCH_BYPASS !== "1") {
        return { block: true, reason: "P03_FETCH_GUARD: use e2e-proof-mcp web_fetch for HTTP(S) page fetches, not curl/wget." };
      }
      if (needsStdinWarning(command)) stdinWarnings.add(event.toolCallId);
      const callCommand = command;
      if (event.toolCallId) originalCommands.set(event.toolCallId, callCommand);
      const markerToken = createObservationToken();
      const rawExplicitDescription = normalizeAgentDescription((event.input as any)?.description);
      const explicitDescription = rawExplicitDescription && !isGenericBackgroundStartDescription(rawExplicitDescription)
        ? rawExplicitDescription : "";
      const scriptDescription = explicitDescription || describeScriptCommand(command);
      if (session) {
        const duplicate = findRunningScriptCommand(ctx.cwd, session, callCommand);
        if (duplicate) {
          const description = duplicate.description || scriptDescription;
          const pidPart = duplicate.pid !== undefined ? ` (pid ${duplicate.pid})` : "";
          const logPart = duplicate.log ? ` Log: ${duplicate.log}.` : "";
          return {
            block: true,
            reason: `P03_DUPLICATE_RUN: "${description}"${pidPart} is still running in this session. ` +
              `It MUST NOT be started again; its result will arrive by itself when it ends.${logPart}`,
          };
        }
      }
      if (event.toolCallId) {
        autoBackgroundDescriptions.set(event.toolCallId, scriptDescription);
        if (explicitDescription) explicitBackgroundDescriptions.set(event.toolCallId, explicitDescription);
        else explicitBackgroundDescriptions.delete(event.toolCallId);
      }
      const bgEnabled = process.env.PI_WORKFORCE_BG !== "off";
      const depth = Number(process.env.PI_WORKFORCE_DEPTH ?? "0");
      const inChild = (Number.isFinite(depth) && depth > 0) || Boolean(process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR);
      const autoBackgroundAllowed = bgEnabled && !inChild && Boolean(ctx.hasUI);
      const explicitBackground = isBackgroundCommand(command);
      const heavyScriptContent = scriptHeavyContent(ctx.cwd, command);
      const heavyEnabled = process.env.PI_WORKFORCE_HEAVY !== "off";
      const heavy = heavyEnabled && (isHeavyCommand(command) || Boolean(heavyScriptContent));
      const laneSource = heavyScriptContent ? `${command}\n${heavyScriptContent}` : command;
      const testCommand = isTestCommand(command);
      const scriptCandidate = !testCommand && !heavy && isLongScriptCommand(command);
      const autoBackground = autoBackgroundAllowed && event.toolName === "bash" && !explicitBackground && (testCommand || heavy || scriptCandidate);
      const heavyOptions = (source: string, label: string, logPath: string) => {
        const sidecar = sidecarPath();
        if (!sidecar) {
          const notice = "Workforce heavy sidecar unavailable; continuing without heavy queue.";
          heavyNotices.set(event.toolCallId, notice);
          reportDegrade({ ctx, where: "heavy", message: notice,
            stderrLine: `Workforce heavy degraded: ${notice}` });
          return undefined;
        }
        const session = ctx.sessionManager.getSessionId();
        return {
          command: source,
          sidecar,
          logPath,
          session,
          digest: commandDigest(normalizeScriptCommand(source)),
          label,
          description: scriptDescription,
          lane: heavyLane(laneSource),
          requestId: heavyRequestId(session, event.toolCallId, source),
          token: markerToken,
        };
      };
      const wrapHeavy = (source: string, label: string, logPath: string, graceMs?: number): string | undefined => {
        const options = heavyOptions(source, label, logPath);
        if (!options) return undefined;
        return wrapHeavyBackgroundCommand({
          ...options,
          ...(graceMs !== undefined ? { graceMs } : {}),
        });
      };
      if (autoBackground) {
        const label = testCommand ? "test" : heavy ? "heavy" : "script";
        const logPath = createBackgroundLogPath(label);
        let wrapped: string | undefined;
        if (testCommand) {
          const graceMs = backgroundGraceMs();
          if (heavy) wrapped = wrapHeavy(command, label, logPath, graceMs);
          if (!wrapped) wrapped = wrapGraceBackgroundCommand(command, logPath, graceMs, markerToken);
        } else if (heavy) {
          wrapped = wrapHeavy(command, label, logPath);
          if (!wrapped) wrapped = wrapAutoBackgroundCommand(command, logPath, markerToken);
        } else {
          wrapped = wrapGraceBackgroundCommand(command, logPath, backgroundGraceMs(), markerToken);
        }
        command = wrapped;
        (event.input as any).command = command;
        if (event.toolCallId) backgroundCalls.set(event.toolCallId, markerToken);
        autoBackgroundLabels.set(event.toolCallId, label);
        autoBackgroundLogs.set(event.toolCallId, logPath);
      } else if (autoBackgroundAllowed && event.toolName === "bash" && explicitBackground && heavy) {
        const logPath = createBackgroundLogPath("heavy");
        const wrapped = wrapHeavy(stripBackgroundSuffix(command), "heavy", logPath) ?? wrapAutoBackgroundCommand(stripBackgroundSuffix(command), logPath, markerToken);
        (event.input as any).command = wrapped;
        command = wrapped;
        if (event.toolCallId) backgroundCalls.set(event.toolCallId, markerToken);
        autoBackgroundLabels.set(event.toolCallId, "heavy");
        autoBackgroundLogs.set(event.toolCallId, logPath);
      } else {
        let skipBackgroundWrap = false;
        if (heavyEnabled && heavy) {
          const label = testCommand ? "test" : "heavy";
          const logPath = createBackgroundLogPath(label);
          const explicit = isBackgroundCommand(command);
          const source = explicit ? stripBackgroundSuffix(command) : command;
          const options = heavyOptions(source, label, logPath);
          if (options) {
            if (explicit) {
              const wrapped = wrapHeavyDetachedQueueCommand(options);
              (event.input as any).command = wrapped;
              command = wrapped;
              skipBackgroundWrap = true;
            } else {
              const rawTimeout = (event.input as any)?.timeout;
              const timeoutSeconds = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
                ? rawTimeout : undefined;
              const wrapped = timeoutSeconds !== undefined
                ? wrapHeavyForegroundCommand({ ...options, timeoutSeconds })
                : wrapHeavyForegroundCommand(options);
              (event.input as any).command = wrapped;
              command = wrapped;
              if (timeoutSeconds !== undefined) {
                const raised = Math.max(3600, timeoutSeconds * 20);
                (event.input as any).timeout = Number.isFinite(raised) ? raised : 3600;
              }
            }
          }
        }
        if (!skipBackgroundWrap && process.env.PI_WORKFORCE_BG !== "off" && isBackgroundCommand(command)) {
          const wrapped = wrapBackgroundCommand(command, markerToken);
          (event.input as any).command = wrapped;
          command = wrapped;
          if (event.toolCallId) backgroundCalls.set(event.toolCallId, markerToken);
        }
      }
      if (autoBackgroundAllowed && event.toolName === "bash" && event.toolCallId) {
        observedCalls.set(event.toolCallId, { token: markerToken, command: callCommand });
        const observed = wrapObservedCommand(command, markerToken);
        (event.input as any).command = observed;
        command = observed;
      }
    }
  });

  // A refused call has no result of its own.
  for (const event of ["turn_end", "agent_end"] as const) pi.on(event, (_event: any, ctx: any) => settingsEditDone(ctx));

  pi.on("tool_result", async (event, ctx) => {
    bindReportContext(ctx);
    settingsEditDone(ctx, String(event.toolCallId ?? ""));
    const originalContent = Array.isArray(event.content) ? event.content : [];
    const additions: any[] = [];
    const toolName = String(event.toolName ?? "").toLowerCase();
    const isBashTool = !toolName || toolName === "bash" || toolName === "shell" || toolName === "powershell";
    const autoDescription = event.toolCallId ? autoBackgroundDescriptions.get(event.toolCallId) : undefined;
    if (event.toolCallId) autoBackgroundDescriptions.delete(event.toolCallId);
    const explicitDescription = event.toolCallId ? explicitBackgroundDescriptions.get(event.toolCallId) : undefined;
    if (event.toolCallId) explicitBackgroundDescriptions.delete(event.toolCallId);
    const originalCallCommand = event.toolCallId ? originalCommands.get(event.toolCallId) : undefined;
    if (event.toolCallId) originalCommands.delete(event.toolCallId);
    let backgroundToken: string | undefined;
    if (isBashTool && event.toolCallId) {
      backgroundToken = backgroundCalls.get(event.toolCallId);
      backgroundCalls.delete(event.toolCallId);
    }
    const observedCall = isBashTool && event.toolCallId ? observedCalls.get(event.toolCallId) : undefined;
    if (isBashTool && event.toolCallId) observedCalls.delete(event.toolCallId);
    if (stdinWarnings.delete(event.toolCallId)) {
      additions.push({ type: "text", text: "[workforce] This bash command reads stdin; pass a heredoc or file instead." });
    }
    const expectedToken = backgroundToken ?? observedCall?.token;
    const consumed = expectedToken
      ? consumeMarkerTail(originalContent, expectedToken, {
        background: Boolean(backgroundToken),
        observed: Boolean(observedCall),
      })
      : { markers: undefined, content: originalContent };
    const markerTail = consumed.markers;
    const strippedContent = consumed.content;
    let backgroundShort: string | undefined;
    let backgroundDetail: string | undefined;
    let backgroundMeta: Record<string, any> | undefined;
    const observedMarkerPids = markerTail?.observedPids ?? [];
    const explicitMarkerPid = backgroundToken ? markerTail?.pid : undefined;
    const observedLeftovers = observedCall
      ? detectObservedLeftovers(observedCall.token, {
        excludePids: explicitMarkerPid ? [explicitMarkerPid] : [],
        markerPids: observedMarkerPids,
      })
      : [];
    if (backgroundToken) {
      const pid = markerTail?.pid;
      const autoLog = event.toolCallId ? autoBackgroundLogs.get(event.toolCallId) : undefined;
      const logPath = autoLog ?? markerTail?.logPath;
      const autoLabel = event.toolCallId ? autoBackgroundLabels.get(event.toolCallId) : undefined;
      if (event.toolCallId) {
        autoBackgroundLogs.delete(event.toolCallId);
        autoBackgroundLabels.delete(event.toolCallId);
      }
      if (pid) {
        const command = originalCallCommand ?? String((event.input as any)?.command ?? "");
        const session = ctx.sessionManager.getSessionId();
        const callDescription = observedCall && observedLeftovers.length
          ? describeProcessJob(pid, observedCall.command, explicitDescription || autoDescription || "",
            observedLeftovers.length + 1)
          : (explicitDescription || autoDescription);
        const scriptDescription = callDescription || describeScriptCommand(command);
        const message = registerBackgroundJob(ctx.cwd, session, pid, command, logPath, scriptDescription, command);
        if (message.startsWith("tracked")) ensureBackgroundWakeTimer(ctx, session);
        notifyActivity(ctx, session, "background-registered");
        const runningNotice = formatRunningScriptNotice({ description: scriptDescription, pid, logPath });
        const detail = autoLabel
          ? `${autoLabel} command running in background as pid ${pid}${logPath ? `; log: ${logPath}` : ""}; ${message}; ${runningNotice}`
          : logPath ? `tracked background pid ${pid}; log: ${logPath}; ${message}; ${runningNotice}` : `${message}; ${runningNotice}`;
        backgroundDetail = `[workforce background] ${detail}`;
        backgroundMeta = { pid, logPath, label: autoLabel, description: scriptDescription, tracked: message };
        backgroundShort = runningNotice;
      }
    }
    let leftoverModelLines: string[] = [];
    let leftoverVisibleLines: string[] = [];
    let leftoverMeta: any[] = [];
    if (observedCall && observedLeftovers.length) {
      const session = ctx.sessionManager.getSessionId();
      let trackedAny = false;
      leftoverModelLines = observedLeftovers.map((job) => {
        const description = describeObservedJob(observedCall.command, job.command, observedLeftovers.length, explicitDescription);
        const jobCommand = job.command || observedCall.command;
        const message = registerBackgroundJob(ctx.cwd, session, job.pid, jobCommand, job.logPath, description, observedCall.command);
        if (message.startsWith("tracked")) trackedAny = true;
        const runningNotice = formatRunningScriptNotice({ description, pid: job.pid, logPath: job.logPath });
        leftoverMeta.push({ pid: job.pid, logPath: job.logPath, description, tracked: message, notice: runningNotice });
        leftoverVisibleLines.push(runningNotice);
        const logPart = job.logPath ? `; log: ${job.logPath}` : "";
        return `[workforce background] leftover ${description} (pid ${job.pid})${logPart}; ${message}; ${runningNotice}`;
      });
      if (trackedAny) ensureBackgroundWakeTimer(ctx, session);
      notifyActivity(ctx, session, "background-registered");
    }
    const heavyNotice = heavyNotices.get(event.toolCallId);
    if (heavyNotice !== undefined) heavyNotices.delete(event.toolCallId);
    const modelLines: string[] = [];
    if (backgroundDetail) modelLines.push(backgroundDetail);
    for (const line of leftoverModelLines) modelLines.push(line);
    if (heavyNotice !== undefined) modelLines.push(`[workforce heavy advisory] ${heavyNotice}`);
    if (modelLines.length) {
      const customType = backgroundDetail || leftoverModelLines.length
        ? "workforce-background-start" : "workforce-heavy-advisory";
      sendHiddenModelDetail(customType, modelLines.join("\n"), {
        ...(backgroundMeta ?? {}),
        backgroundDetail,
        ...(leftoverMeta.length ? { leftover: leftoverMeta } : {}),
        heavyAdvisory: heavyNotice,
        visible: backgroundShort,
      }, ctx);
    }
    let content = strippedContent;
    let changed = markerTail !== undefined;
    if (backgroundShort) {
      content = [...content, { type: "text", text: backgroundShort }];
      changed = true;
    }
    if (heavyNotice !== undefined) {
      content = [...content, { type: "text", text: heavyNotice }];
      changed = true;
    }
    if (leftoverVisibleLines.length) {
      content = [...content, { type: "text", text: leftoverVisibleLines.join("\n") }];
      changed = true;
    }
    if (additions.length) {
      content = [...content, ...additions];
      changed = true;
    }
    if (changed) return { content };
  });

}
