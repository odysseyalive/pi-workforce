/** Machine-wide heavy-job queue. Heavy commands wait for a slot; nothing is killed, paused, or throttled. */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { agentDir } from "./config.ts";
import { reportDegrade } from "./report.ts";
import { normalizeAgentDescription } from "./short-text.ts";

const GPU_COMMAND_PATTERN = /\b(?:blender|cuda|vulkan\w*|rocm\w*|nvcc|torchrun|nvidia-smi)\b/i;
const GPU_TOKEN_PATTERN = /(?:^|[\s"'=:(])(?:--?gpu|gpu)(?:[\s"'=:,)]|$)/i;
const FFMPEG_GPU_PATTERN = /(?:hwaccel|nvenc|vaapi)/i;
const DEFAULT_POLL_MS = 1000;
const MAX_POLL_MS = 2000;

const SHELL_PREFIXES = new Set(["sudo", "env", "time", "nice", "command", "nohup", "setsid", "timeout"]);
const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const SHELL_SCRIPT_EXT = /\.(?:sh|bash|zsh|dash|ksh|fish)$/i;
const PREFIX_VALUE_OPTIONS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U",
    "--user", "--group", "--chdir", "--host", "--prompt", "--role", "--type", "--other-user"]),
  nice: new Set(["-n", "--adjustment"]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  time: new Set(["-f", "--format", "-o", "--output"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
};

/** Split a shell command into command-position token lists, ignoring quotes/comments/heredoc bodies. */
export function parseShellCommands(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let token = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  const flushToken = () => {
    if (hasToken) {
      tokens.push(token);
      token = "";
      hasToken = false;
    }
  };
  const endSegment = () => {
    flushToken();
    if (tokens.length) {
      segments.push(tokens);
      tokens = [];
    }
  };
  const consumeHeredocs = (start: number): number => {
    let index = start;
    for (const heredoc of heredocs) {
      let found = false;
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
      }
      if (!found) return command.length;
    }
    heredocs.length = 0;
    return index;
  };
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else token += ch;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = null; i++; continue; }
      if (ch === "\\" && i + 1 < command.length && ['"', '$', '`', '\\', '\n'].includes(command[i + 1])) {
        if (command[i + 1] !== "\n") token += command[i + 1];
        i += 2;
        continue;
      }
      token += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      i++;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < command.length) {
        if (command[i + 1] === "\n") { i += 2; continue; }
        token += command[i + 1];
        hasToken = true;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushToken();
      i++;
      continue;
    }
    if (ch === "\n") {
      endSegment();
      i++;
      if (heredocs.length) i = consumeHeredocs(i);
      continue;
    }
    if (ch === "#" && !hasToken) {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (ch === ";") {
      endSegment();
      i++;
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      const next = command[i + 1];
      if (next === "&") { endSegment(); i += 2; continue; }
      if (prev === ">" || prev === "<" || next === ">") {
        token += ch;
        hasToken = true;
        i++;
        continue;
      }
      endSegment();
      i++;
      continue;
    }
    if (ch === "|") {
      endSegment();
      if (command[i + 1] === "|" || command[i + 1] === "&") i += 2;
      else i++;
      continue;
    }
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      flushToken();
      i += 2;
      let stripTabs = false;
      if (command[i] === "-") { stripTabs = true; i++; }
      while (i < command.length && (command[i] === " " || command[i] === "\t")) i++;
      let delimiter = "";
      let sawDelimiter = false;
      while (i < command.length) {
        const c = command[i];
        if (c === "'" || c === '"') {
          const q = c;
          i++;
          sawDelimiter = true;
          while (i < command.length && command[i] !== q) {
            delimiter += command[i];
            i++;
          }
          if (i < command.length) i++;
          continue;
        }
        if (c === "\\" && i + 1 < command.length) {
          delimiter += command[i + 1];
          i += 2;
          sawDelimiter = true;
          continue;
        }
        if (/\s/.test(c) || c === ";" || c === "&" || c === "|" || c === "<" || c === ">") break;
        delimiter += c;
        sawDelimiter = true;
        i++;
      }
      if (sawDelimiter && delimiter) heredocs.push({ delimiter, stripTabs });
      continue;
    }
    token += ch;
    hasToken = true;
    i++;
  }
  endSegment();
  return segments;
}

function commandName(value: string): string {
  const cleaned = value.replace(/^[({]+/, "");
  const slash = cleaned.lastIndexOf("/");
  return (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isRedirectionToken(token: string): boolean {
  return /^\d*(?:>>?|<<?|<>|>&|<&|&>>?)/.test(token);
}

function commandStart(tokens: string[]): number {
  let i = 0;
  for (;;) {
    if (i >= tokens.length) return i;
    const token = tokens[i];
    if (!token) { i++; continue; }
    if (isEnvAssignment(token)) { i++; continue; }
    if (token === "{" || token === "}" || token === "!" || token === "(" || token === ")") {
      i++;
      continue;
    }
    if (isRedirectionToken(token)) {
      const redir = token;
      i++;
      if (/^\d*(?:>>?|<<?|<>)$/.test(redir) && i < tokens.length) i++;
      continue;
    }
    const name = commandName(token);
    if (SHELL_PREFIXES.has(name)) {
      i++;
      while (i < tokens.length) {
        const next = tokens[i];
        if (!next) { i++; continue; }
        if (isEnvAssignment(next)) { i++; continue; }
        if (next.startsWith("-")) {
          const opt = next;
          i++;
          const valueOptions = PREFIX_VALUE_OPTIONS[name];
          if (valueOptions && valueOptions.has(opt) && i < tokens.length) i++;
          continue;
        }
        break;
      }
      if (name === "timeout" && i < tokens.length) i += 1;
      continue;
    }
    return i;
  }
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

function heavySegment(tokens: string[], depth = 0): boolean {
  const start = commandStart(tokens);
  if (start >= tokens.length) return false;
  const name = commandName(tokens[start]);
  const rawArgs = tokens.slice(start + 1);
  const args = rawArgs.map((token) => token.toLowerCase());
  if (SHELL_INTERPRETERS.has(name)) {
    const code = shellCodeArgument(rawArgs);
    if (code !== undefined && depth < 3) return isHeavyCommandDepth(code, depth + 1);
    return false;
  }
  if (name === "ffmpeg" || name === "ninja" || name === "pytest") return true;
  if (name === "blender") {
    return args.some((arg) => arg === "-b" || arg === "--background" || arg.startsWith("--background="));
  }
  if (name === "make") {
    return args.some((arg) => arg.startsWith("-j") || arg === "--jobs" || arg.startsWith("--jobs=")) ||
      args.includes("test") || args.includes("check");
  }
  if (name === "cmake") return args.includes("--build");
  if (name === "cargo") return args[0] === "build" || args[0] === "test";
  if (name === "go") return args[0] === "test";
  if (name === "node") return args[0] === "--test";
  if (name === "npx") return args[0] === "playwright" && args.includes("test");
  if (name === "docker") return args[0] === "build" || (args[0] === "buildx" && args[1] === "build");
  if (name === "npm" || name === "pnpm" || name === "yarn") {
    if (args[0] === "test" || args[0] === "build") return true;
    return args[0] === "run" && (args[1] === "test" || args[1] === "build");
  }
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(name)) {
    return args[0] === "-m" && (args[1] === "pytest" || args[1] === "unittest");
  }
  return false;
}

function testSegment(tokens: string[], depth = 0): boolean {
  const start = commandStart(tokens);
  if (start >= tokens.length) return false;
  const name = commandName(tokens[start]);
  const rawArgs = tokens.slice(start + 1);
  const args = rawArgs.map((token) => token.toLowerCase());
  if (SHELL_INTERPRETERS.has(name)) {
    const code = shellCodeArgument(rawArgs);
    if (code !== undefined && depth < 3) return isTestCommandDepth(code, depth + 1);
    return false;
  }
  if (["pytest", "jest", "vitest", "rspec", "ctest"].includes(name)) return true;
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(name)) {
    return args[0] === "-m" && (args[1] === "pytest" || args[1] === "unittest");
  }
  if (name === "node") return args[0] === "--test";
  if (name === "npx") return args[0] === "playwright" && args.includes("test");
  if (name === "npm" || name === "pnpm" || name === "yarn") {
    if (args[0] === "test") return true;
    return args[0] === "run" && args[1] === "test";
  }
  if (name === "cargo" || name === "go" || name === "bun" || name === "deno") {
    return args[0] === "test";
  }
  if (name === "make") return args.includes("test") || args.includes("check");
  return false;
}

function isHeavyCommandDepth(command: string, depth: number): boolean {
  return parseShellCommands(command).some((tokens) => heavySegment(tokens, depth));
}

export function isHeavyCommand(command: string): boolean {
  return isHeavyCommandDepth(command, 0);
}

function isTestCommandDepth(command: string, depth: number): boolean {
  return parseShellCommands(command).some((tokens) => testSegment(tokens, depth));
}

export function isTestCommand(command: string): boolean {
  return isTestCommandDepth(command, 0);
}

const CHILD_PI_MARKERS = new Set(["PI_WORKFORCE_CHILD", "PI_WORKFORCE_JUROR"]);

function childPiMarkerKey(token: string): string | undefined {
  if (!isEnvAssignment(token)) return undefined;
  const key = token.slice(0, token.indexOf("="));
  return CHILD_PI_MARKERS.has(key) ? key : undefined;
}

function isManualChildPiDepth(command: string, depth: number): boolean {
  const exportedMarkers = new Set<string>();
  for (const tokens of parseShellCommands(command)) {
    const start = commandStart(tokens);
    if (start >= tokens.length) continue;
    const name = commandName(tokens[start]);
    const rawArgs = tokens.slice(start + 1);
    if (name === "export") {
      for (const token of rawArgs) {
        const key = childPiMarkerKey(token);
        if (key) exportedMarkers.add(key);
      }
      continue;
    }
    if (name === "unset") {
      for (const token of rawArgs) {
        if (CHILD_PI_MARKERS.has(token)) exportedMarkers.delete(token);
      }
      continue;
    }
    if (SHELL_INTERPRETERS.has(name)) {
      const code = shellCodeArgument(rawArgs);
      if (code !== undefined && depth < 3 && isManualChildPiDepth(code, depth + 1)) return true;
      continue;
    }
    if (name === "pi") {
      if (exportedMarkers.size > 0) return true;
      if (tokens.slice(0, start).some((token) => Boolean(childPiMarkerKey(token)))) return true;
    }
  }
  return false;
}

/** A command-position pi launched with a manual workforce child marker (inline, env, or export). */
export function isManualChildPiCommand(command: string): boolean {
  return isManualChildPiDepth(command, 0);
}

const HEAVY_BYPASS_ENV = "PI_WORKFORCE_HEAVY";

function isHeavyBypassAssignment(token: string): boolean {
  if (!isEnvAssignment(token) && !token.startsWith(`${HEAVY_BYPASS_ENV}+=`)) return false;
  const end = token.indexOf("=");
  const key = end >= 0 ? token.slice(0, end).replace(/\+$/, "") : token;
  return key === HEAVY_BYPASS_ENV;
}

function mentionsHeavyBypass(token: string): boolean {
  return isHeavyBypassAssignment(token) || token === HEAVY_BYPASS_ENV;
}

function isHeavyBypassDepth(command: string, depth: number): boolean {
  for (const tokens of parseShellCommands(command)) {
    const start = commandStart(tokens);
    // Inline assignment before the command, env/sudo/time prefixes, or a stand-alone assignment.
    if (tokens.slice(0, start).some(isHeavyBypassAssignment)) return true;
    if (start >= tokens.length) {
      if (tokens.some(isHeavyBypassAssignment)) return true;
      continue;
    }
    const name = commandName(tokens[start]);
    const rawArgs = tokens.slice(start + 1);
    if (name === "export") {
      const args = rawArgs.filter((token) => !token.startsWith("-"));
      if (args.some(mentionsHeavyBypass)) return true;
      continue;
    }
    if (SHELL_INTERPRETERS.has(name)) {
      const code = shellCodeArgument(rawArgs);
      if (code !== undefined && depth < 3 && isHeavyBypassDepth(code, depth + 1)) return true;
    }
  }
  return false;
}

/** A bash command that sets, exports, or prefixes PI_WORKFORCE_HEAVY to escape the heavy queue. */
export function isHeavyBypassCommand(command: string): boolean {
  return isHeavyBypassDepth(command, 0);
}

const WF_HEAVY = "wf-heavy";
const WF_HEAVY_RELEASE = "release";

function pythonRunsWfHeavyRelease(args: string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg) continue;
    if (arg === "--") {
      const script = args[index + 1];
      const subcommand = args[index + 2];
      return Boolean(script && subcommand) && commandName(script) === WF_HEAVY &&
        subcommand.toLowerCase() === WF_HEAVY_RELEASE;
    }
    if (arg === "-c" || arg.startsWith("-c") || arg === "-m" || arg.startsWith("-m")) return false;
    if (arg === "-W" || arg === "-X" || arg === "--check-hash-based-pycs") {
      index++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return commandName(arg) === WF_HEAVY &&
      (args[index + 1] ?? "").toLowerCase() === WF_HEAVY_RELEASE;
  }
  return false;
}

function wfHeavyReleaseInvocation(name: string, args: string[], depth: number): boolean {
  const base = commandName(name);
  if (base === WF_HEAVY) {
    return (args[0] ?? "").toLowerCase() === WF_HEAVY_RELEASE;
  }
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(base)) {
    return pythonRunsWfHeavyRelease(args);
  }
  if (SHELL_INTERPRETERS.has(base)) {
    const code = shellCodeArgument(args);
    if (code !== undefined && depth < 3) return isHeavyReleaseDepth(code, depth + 1);
    return false;
  }
  if (base === "exec") {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--") {
        if (index + 1 < args.length) {
          return wfHeavyReleaseInvocation(args[index + 1], args.slice(index + 2), depth);
        }
        return false;
      }
      if (arg.startsWith("-")) {
        if (arg === "-a" && index + 1 < args.length) index++;
        continue;
      }
      return wfHeavyReleaseInvocation(arg, args.slice(index + 1), depth);
    }
  }
  return false;
}

function isHeavyReleaseDepth(command: string, depth: number): boolean {
  for (const invocation of commandInvocations(command)) {
    if (wfHeavyReleaseInvocation(invocation.name, invocation.args, depth)) return true;
  }
  return false;
}

/** A bash command that manually invokes `wf-heavy release` (only the plugin may release slots). */
export function isHeavyReleaseCommand(command: string): boolean {
  return isHeavyReleaseDepth(command, 0);
}

export interface ShellInvocation {
  name: string;
  raw: string;
  args: string[];
}

const LOOP_HEADER_WORDS = new Set(["for", "select", "case", "function"]);
const LOOP_PREFIX_WORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!"]);
const LOOP_END_WORDS = new Set(["done", "fi", "esac", "in"]);

/** Command-position invocations, after env assignments, shell prefixes, and loop headers are skipped. */
export function commandInvocations(command: string): ShellInvocation[] {
  const result: ShellInvocation[] = [];
  for (const tokens of parseShellCommands(command)) {
    let slice = tokens;
    // Unwrap shell control constructs so a read-only loop body is classified by its reads.
    for (;;) {
      if (!slice.length) break;
      const keyword = commandName(slice[0]);
      if (LOOP_HEADER_WORDS.has(keyword) || LOOP_END_WORDS.has(keyword)) { slice = []; break; }
      if (LOOP_PREFIX_WORDS.has(keyword)) { slice = slice.slice(1); continue; }
      break;
    }
    const start = commandStart(slice);
    if (start >= slice.length) continue;
    const raw = slice[start];
    result.push({ name: commandName(raw), raw, args: slice.slice(start + 1) });
  }
  return result;
}

/** Script files passed to shell interpreters or run directly as shell scripts. */
export function shellScriptTargets(command: string): string[] {
  const targets: string[] = [];
  for (const invocation of commandInvocations(command)) {
    if (SHELL_INTERPRETERS.has(invocation.name)) {
      if (shellCodeArgument(invocation.args) !== undefined) continue;
      for (let i = 0; i < invocation.args.length; i++) {
        const arg = invocation.args[i];
        if (arg === "--") {
          if (i + 1 < invocation.args.length) targets.push(invocation.args[i + 1]);
          break;
        }
        if (arg === "-o" || arg === "+o" || arg === "--rcfile") { i++; continue; }
        if (arg.startsWith("-") || arg.startsWith("+")) continue;
        targets.push(arg);
        break;
      }
    } else if (SHELL_SCRIPT_EXT.test(invocation.name) || SHELL_SCRIPT_EXT.test(invocation.raw)) {
      targets.push(invocation.raw);
    }
  }
  return targets;
}

export const SCRIPT_DESCRIPTION_GUIDANCE =
  "For any bash command that may run in the background or wait for the heavy queue, pass the optional description " +
  "parameter with three to six plain words starting with a verb that say what the script does " +
  "(not just that something starts in the background; no codes, ids, hashes, paths or flags), " +
  "such as \"Run the parser tests\"; otherwise put a first line comment " +
  "\"# <three to six plain words starting with a verb>\" (no codes, ids, hashes, paths or flags), " +
  "such as \"# Run the parser tests\".";

/** A generic background-start description that should give way to the script's own fallback. */
export function isGenericBackgroundStartDescription(value: unknown): boolean {
  const text = normalizeAgentDescription(value);
  if (!text) return false;
  const lower = text.toLowerCase();
  if (/\b(?:in|to|as)\s+(?:the\s+)?background\b/.test(lower)) return true;
  if (/\bbackground\s+(?:jobs?|scripts?|tasks?|process(?:es)?|commands?|programs?|workers?|work|runs?)\b/.test(lower)) {
    return true;
  }
  if (/^(?:start|launch|spawn|kick\s+off|begin)\b/.test(lower) &&
      /\b(?:jobs?|scripts?|tasks?|process(?:es)?|commands?|programs?|workers?)\b/.test(lower)) {
    return true;
  }
  return false;
}

const SCRIPT_FILE_EXT = /\.(?:py|pyw|js|mjs|cjs|ts|mts|cts|rb|pl|php|lua|r|jl|sh|bash|zsh|dash|ksh|fish)$/i;
const PYTHON_PROGRAM = /^python(?:\d+(?:\.\d+)?)?$/;
const NODE_PROGRAM = /^node(?:js)?$/;
const SHELL_CONTROL_WORDS = new Set(["while", "until", "for", "do", "done", "if", "then", "elif", "else", "fi", "case", "esac", "select", "function", "in"]);
const SHELL_CONTROL_HEADERS = new Set(["for", "select", "function", "case", "done", "fi", "esac"]);
const NON_PROGRAM_COMMANDS = new Set(["cd", "export", "set", "unset", "source", ".", "true", ":", "test", "[", "[[", ...SHELL_CONTROL_WORDS]);
const WAIT_LOOP_COMMANDS = new Set(["sleep", "kill", "tail", "wait", "test", "[", "[[", ":", "true"]);

function isShellVariableArg(value: string): boolean {
  return /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]*\}|\([^)]*\)|[0-9@*#?$!-])$/.test(value);
}

function scriptTargetFromInvocation(name: string, raw: string, args: string[]): string | undefined {
  if (SHELL_INTERPRETERS.has(name)) {
    if (shellCodeArgument(args) !== undefined) return undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--") return args[i + 1] && !isShellVariableArg(args[i + 1]) ? args[i + 1] : undefined;
      if (arg === "-o" || arg === "+o" || arg === "--rcfile") { i++; continue; }
      if (arg.startsWith("-") || arg.startsWith("+")) continue;
      if (isShellVariableArg(arg)) continue;
      return arg;
    }
    return undefined;
  }
  if (PYTHON_PROGRAM.test(name)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--") return args[i + 1] && !isShellVariableArg(args[i + 1]) ? args[i + 1] : undefined;
      if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return undefined;
      if (arg === "-m" || arg.startsWith("-m")) return undefined;
      if (arg === "-W" || arg === "-X" || arg === "--check-hash-based-pycs") { i++; continue; }
      if (arg.startsWith("-")) continue;
      if (isShellVariableArg(arg)) continue;
      return arg;
    }
    return undefined;
  }
  if (NODE_PROGRAM.test(name)) {
    const valueOptions = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader",
      "-C", "--conditions", "--input-type", "--env-file", "--env-file-if-exists", "--title"]);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--") return args[i + 1] && !isShellVariableArg(args[i + 1]) ? args[i + 1] : undefined;
      if (arg === "-e" || arg === "--eval" || arg === "--print" || arg === "-p" ||
          arg.startsWith("--eval=") || (arg.startsWith("-p") && arg.length > 2)) return undefined;
      if (valueOptions.has(arg)) { i++; continue; }
      if (arg.startsWith("-")) continue;
      if (isShellVariableArg(arg)) continue;
      return arg;
    }
    return undefined;
  }
  if (SCRIPT_FILE_EXT.test(name) || SCRIPT_FILE_EXT.test(raw)) return raw;
  return undefined;
}

/** Command-position invocations after shell control keywords, used only for fallback descriptions. */
function descriptionInvocations(command: string): ShellInvocation[] {
  const result: ShellInvocation[] = [];
  for (const tokens of parseShellCommands(command)) {
    let start = commandStart(tokens);
    let name = start < tokens.length ? commandName(tokens[start]) : "";
    while (start < tokens.length && SHELL_CONTROL_WORDS.has(name)) {
      if (SHELL_CONTROL_HEADERS.has(name)) {
        start = tokens.length;
        break;
      }
      start += 1;
      start += commandStart(tokens.slice(start));
      name = start < tokens.length ? commandName(tokens[start]) : "";
    }
    if (start >= tokens.length) continue;
    const raw = tokens[start];
    result.push({ name: commandName(raw), raw, args: tokens.slice(start + 1) });
  }
  return result;
}

function scriptFileTarget(command: string): string | undefined {
  for (const invocation of descriptionInvocations(command)) {
    const target = scriptTargetFromInvocation(invocation.name, invocation.raw, invocation.args);
    if (target) return target;
  }
  return undefined;
}

function isWaitOnlyLoop(command: string): boolean {
  const segments = parseShellCommands(command);
  const hasLoop = segments.some((tokens) => {
    const first = tokens.length ? commandName(tokens[0]) : "";
    return first === "while" || first === "until" || first === "for";
  });
  if (!hasLoop) return false;
  const invocations = descriptionInvocations(command);
  if (!invocations.length) return false;
  if (!invocations.every((invocation) => WAIT_LOOP_COMMANDS.has(invocation.name))) return false;
  return invocations.some((invocation) => invocation.name === "sleep" || invocation.name === "tail" || invocation.name === "wait");
}

function buildSegment(tokens: string[]): boolean {
  const start = commandStart(tokens);
  if (start >= tokens.length) return false;
  const name = commandName(tokens[start]);
  const args = tokens.slice(start + 1).map((token) => token.toLowerCase());
  if (["tsc", "webpack", "rollup", "esbuild", "parcel", "ninja", "gradle", "mvn", "xcodebuild"].includes(name)) return true;
  if (name === "make") return !args.includes("test") && !args.includes("check");
  if (name === "cmake") return true;
  if (name === "npm" || name === "pnpm" || name === "yarn" || name === "bun") {
    return args[0] === "build" || (args[0] === "run" && args[1] === "build");
  }
  if (name === "cargo" || name === "go" || name === "dotnet") return args[0] === "build";
  if (name === "docker") return args[0] === "build" || (args[0] === "buildx" && args[1] === "build");
  if (name === "vite") return args[0] === "build";
  if (SHELL_INTERPRETERS.has(name)) {
    const code = shellCodeArgument(tokens.slice(start + 1));
    if (code !== undefined) return parseShellCommands(code).some((part) => buildSegment(part));
  }
  return false;
}

export function isBuildCommand(command: string): boolean {
  return parseShellCommands(command).some((tokens) => buildSegment(tokens));
}

/** Explicit first-line `# ...` comment as the short script description. */
export function extractScriptDescription(command: string): string {
  const firstLine = String(command ?? "").replace(/\r\n?/g, "\n").trimStart().split("\n")[0] ?? "";
  if (!firstLine.startsWith("#") || firstLine.startsWith("#!")) return "";
  return normalizeAgentDescription(firstLine.replace(/^#\s?/, ""));
}

/** Fallback description from the command; never returns the raw command. */
export function deriveScriptDescription(command: string): string {
  const text = String(command ?? "").trim();
  if (!text) return "Run a command";
  if (isTestCommand(text)) return "Run the tests";
  if (isWaitOnlyLoop(text)) return "Wait for running scripts";
  const script = scriptFileTarget(text);
  if (script) {
    const name = basename(script.replace(/\\/g, "/")) || script;
    return normalizeAgentDescription(`Run ${name}`) || "Run a script";
  }
  if (isBuildCommand(text)) return "Build the project";
  const invocations = descriptionInvocations(text);
  const program = invocations.find((invocation) => !NON_PROGRAM_COMMANDS.has(invocation.name))?.name ?? "";
  const cleaned = program.replace(/[^A-Za-z0-9._+-]/g, "");
  return normalizeAgentDescription(cleaned ? `Run a ${cleaned} command` : "Run a command") || "Run a command";
}

/** Leading `# description` comment, else the command fallback. */
export function describeScriptCommand(command: string): string {
  const explicit = extractScriptDescription(command);
  if (explicit && !isGenericBackgroundStartDescription(explicit)) return explicit;
  return deriveScriptDescription(command);
}

function storedLabelDescription(label: string): string {
  const cleaned = label.trim();
  if (!cleaned) return "";
  if (/^bash-[0-9a-f]{6,}$/i.test(cleaned)) return "";
  if (cleaned === "test") return "Run the tests";
  if (cleaned === "heavy" || cleaned === "shell-heavy") return "Run a heavy command";
  if (cleaned === "script") return "Run a script";
  const derived = deriveScriptDescription(cleaned);
  return derived === "Run a command" ? "" : derived;
}

/** Description for a stored sidecar job/ticket, falling back to its command or label. */
export function scriptDescriptionFromStored(record: any): string {
  const given = normalizeAgentDescription(record?.description);
  if (given && !isGenericBackgroundStartDescription(given)) return given;
  const command = typeof record?.command === "string" ? record.command : "";
  if (command.trim()) {
    const described = describeScriptCommand(command);
    if (described && !isGenericBackgroundStartDescription(described)) return described;
  }
  const label = typeof record?.label === "string" ? record.label : "";
  return storedLabelDescription(label) || "Run a command";
}

export function heavyLane(command: string): "cpu" | "gpu" {
  const actual = parseShellCommands(command).map((tokens) => tokens.join(" ")).join("\n");
  if (GPU_COMMAND_PATTERN.test(actual)) return "gpu";
  if (GPU_TOKEN_PATTERN.test(actual)) return "gpu";
  if (/\bffmpeg\b/i.test(actual) && FFMPEG_GPU_PATTERN.test(actual)) return "gpu";
  return "cpu";
}

export function commandDigest(command: string): string {
  return createHash("sha256").update(command).digest("hex");
}

/** Whitespace-insensitive command text used for duplicate-run checks and stored digests. */
export function normalizeScriptCommand(command: string): string {
  const text = String(command ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  const withoutBackground = text.replace(/&\s*$/, "").trim();
  return withoutBackground.replace(/\s+/g, " ");
}

function sidecarErrorText(error: unknown): string {
  const parts: string[] = [];
  const candidate = error as any;
  for (const key of ["stderr", "stdout"]) {
    const value = candidate?.[key];
    if (typeof value === "string") parts.push(value);
    else if (value && typeof value.toString === "function") parts.push(value.toString());
  }
  if (typeof candidate?.message === "string") parts.push(candidate.message);
  return parts.join("\n");
}

/** Options named by an argparse "unrecognized arguments" failure. */
export function unrecognizedCliOptions(error: unknown, stderr?: string): string[] {
  let text = sidecarErrorText(error);
  if (stderr) text += `\n${stderr}`;
  const options = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const marker = "unrecognized arguments:";
    const index = line.toLowerCase().indexOf(marker);
    if (index < 0) continue;
    const fragment = line.slice(index + marker.length);
    for (const match of fragment.matchAll(/--[A-Za-z0-9][A-Za-z0-9-]*/g)) options.add(match[0]);
  }
  return [...options];
}

export function cliFailureStatus(error: unknown): number | undefined {
  const candidate = error as any;
  if (typeof candidate?.status === "number") return candidate.status;
  if (typeof candidate?.code === "number") return candidate.code;
  return undefined;
}

export function argsWithoutCliOptions(args: string[], options: Iterable<string>): string[] | undefined {
  const remove = new Set(options);
  if (!remove.size) return undefined;
  const kept: string[] = [];
  let removed = false;
  for (let index = 0; index < args.length; index += 1) {
    if (remove.has(args[index])) {
      removed = true;
      index += 1;
      continue;
    }
    kept.push(args[index]);
  }
  return removed ? kept : undefined;
}

/** Retry only when a sidecar rejected one of the named optional arguments. */
export function retryArgsWithoutUnknownOptions(args: string[], error: unknown,
  removable: Iterable<string>, stderr?: string): string[] | undefined {
  if (cliFailureStatus(error) !== 2) return undefined;
  const allowed = new Set(removable);
  const unknown = unrecognizedCliOptions(error, stderr).filter((option) => allowed.has(option));
  if (!unknown.length) return undefined;
  return argsWithoutCliOptions(args, unknown);
}

export function heavyRequestId(session: string, toolCallId: string, command: string): string {
  return "hreq-" + createHash("sha256")
    .update(`${session}\n${toolCallId}\n${commandDigest(command)}`)
    .digest("hex").slice(0, 24);
}

export function heavyStatePath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.WORKFORCE_HEAVY_DIR || join(tmpdir(), "workforce-heavy");
  return join(base, "state.json");
}

/** Sessions whose heavy tickets are waiting in the wf-heavy queue (not yet active). */
export function heavyQueuedSessions(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const sessions = new Set<string>();
  try {
    const parsed = JSON.parse(readFileSync(heavyStatePath(env), "utf8"));
    const queue = Array.isArray(parsed?.queue) ? parsed.queue : [];
    for (const ticket of queue) {
      if (!ticket || typeof ticket !== "object") continue;
      if (typeof ticket.session === "string" && ticket.session) sessions.add(ticket.session);
    }
  } catch { /* missing or malformed queue state means nothing is queued */ }
  return sessions;
}

export function sidecarPath(cwd: string): string | undefined {
  const candidates = [
    join(cwd, ".pi", "workforce", "bin", "wf-heavy"),
    join(agentDir(), "workforce", "bin", "wf-heavy"),
  ];
  return candidates.find((path) => existsSync(path));
}

export interface HeavyTicket {
  id: string;
  session: string;
  digest: string;
  label: string;
  description?: string;
  lane: string;
  pid: number;
  startTime?: number | null;
  started: string;
  state: string;
  requestId?: string;
}

export interface HeavyAcquireResponse {
  acquired: boolean;
  ticket?: HeavyTicket;
  position?: number;
  notice?: { id?: string; kind?: string; message?: string } | string;
  active?: number;
  limit?: number;
  promoted?: boolean;
  reused?: boolean;
  gpuPercent?: number | null;
  gpuSource?: string;
  gpuActive?: number;
  gpuLimit?: number;
  gpuThreshold?: number;
  loadavg?: number | null;
  loadPerThread?: number | null;
  cpus?: number;
  loadSource?: string;
  loadThreshold?: number;
}

export interface HeavyAdvisory {
  acquired?: boolean;
  ticketId?: string;
  notice: string;
  degraded?: boolean;
}

function noticeText(parsed: any, fallback: string): string {
  const notice = parsed?.notice;
  if (typeof notice === "string" && notice) return notice;
  if (notice && typeof notice.message === "string" && notice.message) return notice.message;
  return fallback;
}

/** Synchronous single attempt, kept for compatibility and status/test helpers. */
export function heavyAdvisory(cwd: string, session: string, command: string, pid: number, requestId?: string, description?: string): HeavyAdvisory {
  const sidecar = sidecarPath(cwd);
  if (!sidecar) return { notice: "Workforce heavy sidecar unavailable; continuing without heavy queue.", degraded: true };
  let args = [sidecar, "acquire", "--session", session, "--digest", commandDigest(normalizeScriptCommand(command)),
    "--label", "shell-heavy", "--lane", heavyLane(command), "--pid", String(pid),
    "--description", description || describeScriptCommand(command)];
  if (requestId) args.push("--request-id", requestId);
  try {
    let output: string;
    try {
      output = execFileSync("python3", args,
        { cwd, env: process.env, encoding: "utf8", timeout: 1500,
          stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      const retry = retryArgsWithoutUnknownOptions(args, error, ["--description"]);
      if (!retry) throw error;
      args = retry;
      output = execFileSync("python3", args,
        { cwd, env: process.env, encoding: "utf8", timeout: 1500,
          stdio: ["ignore", "pipe", "pipe"] });
    }
    const parsed = JSON.parse(output.trim().split("\n").pop() || "{}");
    const notice = noticeText(parsed, parsed.acquired ? "Heavy slot acquired." : "Heavy slot busy; queued.");
    return { acquired: Boolean(parsed.acquired), ticketId: parsed.ticket?.id, notice };
  } catch (error) {
    return { notice: `Workforce heavy sidecar degraded: ${error instanceof Error ? error.message : String(error)}`, degraded: true };
  }
}

function runSidecar<T>(cwd: string, sidecar: string, args: string[], signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    execFile("python3", [sidecar, ...args], {
      cwd, env: process.env, encoding: "utf8", maxBuffer: 1024 * 1024, signal,
      stdio: ["ignore", "pipe", "pipe"],
    }, (error, stdout, stderr) => {
      if (error) {
        const retry = retryArgsWithoutUnknownOptions(args, error, ["--description"], stderr ? String(stderr) : "");
        if (retry) {
          resolve(runSidecar<T>(cwd, sidecar, retry, signal));
          return;
        }
        const detail = stderr ? `: ${String(stderr).trim()}` : "";
        reject(new Error(`wf-heavy ${args[0]} failed: ${error.message}${detail}`));
        return;
      }
      try {
        const lines = String(stdout).trim().split(/\r?\n/);
        resolve(JSON.parse(lines[lines.length - 1] || "{}") as T);
      } catch (parseError) {
        reject(parseError instanceof Error ? parseError : new Error(String(parseError)));
      }
    });
  });
}

export interface HeavyAcquireRequest {
  session: string;
  command: string;
  pid: number;
  requestId?: string;
  label?: string;
  description?: string;
  lane?: "cpu" | "gpu";
  signal?: AbortSignal;
}

function acquireArgs(request: HeavyAcquireRequest): string[] {
  const args = [
    "acquire",
    "--session", request.session,
    "--digest", commandDigest(normalizeScriptCommand(request.command)),
    "--label", request.label ?? "shell-heavy",
    "--description", request.description || describeScriptCommand(request.command),
    "--lane", request.lane ?? heavyLane(request.command),
    "--pid", String(request.pid),
  ];
  if (request.requestId) args.push("--request-id", request.requestId);
  return args;
}

export async function acquireHeavySlot(
  cwd: string,
  sidecar: string,
  request: HeavyAcquireRequest,
): Promise<HeavyAcquireResponse> {
  return runSidecar<HeavyAcquireResponse>(cwd, sidecar, acquireArgs(request), request.signal);
}

export async function releaseHeavySlot(
  cwd: string,
  sidecar: string,
  id: string,
): Promise<{ released: boolean; id: string }> {
  return runSidecar<{ released: boolean; id: string }>(cwd, sidecar, ["release", "--id", id]);
}

export async function reownHeavySlot(
  cwd: string,
  sidecar: string,
  id: string,
  pid: number,
): Promise<{ reowned: boolean; id: string; ticket?: HeavyTicket }> {
  return runSidecar<{ reowned: boolean; id: string; ticket?: HeavyTicket }>(
    cwd, sidecar, ["reown", "--id", id, "--pid", String(pid)]);
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error("aborted"));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface HeavyWaitRequest extends HeavyAcquireRequest {
  toolCallId?: string;
  sidecar?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  onQueued?: (info: { position: number; active: number; limit: number; notice: string }) => void;
}

export function heavyWaitTimeoutMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.WORKFORCE_HEAVY_WAIT_TIMEOUT_MS ?? env.PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export interface HeavySlotHandle {
  acquired: boolean;
  degraded?: boolean;
  queued: boolean;
  ticketId?: string;
  notice: string;
  gpuPercent?: number | null;
  gpuSource?: string;
  loadPerThread?: number | null;
  loadSource?: string;
  release: () => Promise<void>;
}

/** Poll the sidecar until a machine slot is acquired; no default timeout. */
export async function waitForHeavySlot(cwd: string, request: HeavyWaitRequest): Promise<HeavySlotHandle>;
export async function waitForHeavySlot(cwd: string, sidecar: string, request: HeavyWaitRequest): Promise<HeavySlotHandle>;
export async function waitForHeavySlot(
  cwd: string,
  sidecarOrRequest: string | HeavyWaitRequest,
  maybeRequest?: HeavyWaitRequest,
): Promise<HeavySlotHandle> {
  const request = typeof sidecarOrRequest === "string" ? maybeRequest! : sidecarOrRequest;
  const sidecar = typeof sidecarOrRequest === "string"
    ? sidecarOrRequest
    : request.sidecar ?? sidecarPath(cwd);
  if (!sidecar) {
    return {
      acquired: false, degraded: true, queued: false,
      notice: "Workforce heavy sidecar unavailable; continuing without heavy queue.",
      release: async () => {},
    };
  }
  const requestId = request.requestId ?? heavyRequestId(request.session, request.toolCallId ?? request.command, request.command);
  const explicitPoll = request.pollIntervalMs;
  let pollMs = explicitPoll ?? DEFAULT_POLL_MS;
  const timeoutMs = request.timeoutMs ?? heavyWaitTimeoutMs();
  const started = Date.now();
  let queued = false;
  let queueNotice = "";
  let queuedTicketId: string | undefined;
  const timedOut = () => timeoutMs !== undefined && Date.now() - started >= timeoutMs;
  try {
    for (;;) {
      if (request.signal?.aborted) throw new Error("aborted");
      if (timedOut()) throw new Error(`heavy wait timeout after ${timeoutMs}ms; job not started`);
      const result = await acquireHeavySlot(cwd, sidecar, { ...request, requestId });
      if (request.signal?.aborted) throw new Error("aborted");
      if (result.acquired && result.ticket?.id) {
        const ticketId = result.ticket.id;
        const acquiredNotice = noticeText(result, `Heavy slot acquired for session ${request.session} (${ticketId})`);
        let notice = acquiredNotice;
        if (queued) {
          const queuedPart = queueNotice || `Heavy slot busy; session ${request.session} queued`;
          notice = `${queuedPart} Waited for slot; ${acquiredNotice}`;
        }
        let released = false;
        const release = async () => {
          if (released) return;
          released = true;
          await releaseHeavySlot(cwd, sidecar, ticketId);
        };
        return { acquired: true, queued, ticketId, notice, gpuPercent: result.gpuPercent, gpuSource: result.gpuSource,
          loadPerThread: result.loadPerThread, loadSource: result.loadSource, release };
      }
      const position = result.position ?? 1;
      const active = result.active ?? 0;
      const limit = result.limit ?? 1;
      const busyNotice = noticeText(result,
        `Heavy slot busy (${active}/${limit}); session ${request.session} queued at position ${position}; waiting for slot`);
      if (result.ticket?.id) queuedTicketId = result.ticket.id;
      if (!queued) {
        queued = true;
        queueNotice = busyNotice;
        request.onQueued?.({ position, active, limit, notice: busyNotice });
      }
      if (request.signal?.aborted) throw new Error("aborted");
      if (timedOut()) throw new Error(`heavy wait timeout after ${timeoutMs}ms; job not started`);
      const delayMs = timeoutMs !== undefined
        ? Math.max(1, Math.min(pollMs, timeoutMs - (Date.now() - started)))
        : pollMs;
      try {
        await abortableDelay(delayMs, request.signal);
      } catch (error) {
        if (queuedTicketId) {
          try { await releaseHeavySlot(cwd, sidecar, queuedTicketId); } catch { /* best effort */ }
        }
        throw error;
      }
      if (explicitPoll === undefined) pollMs = Math.min(MAX_POLL_MS, Math.round(pollMs * 1.5));
    }
  } catch (error) {
    if (request.signal?.aborted || (error instanceof Error && error.message === "aborted")) {
      if (queuedTicketId) {
        try { await releaseHeavySlot(cwd, sidecar, queuedTicketId); } catch { /* best effort */ }
      }
      throw new Error("aborted");
    }
    if (error instanceof Error && error.message.startsWith("heavy wait timeout")) {
      if (queuedTicketId) {
        try { await releaseHeavySlot(cwd, sidecar, queuedTicketId); } catch { /* best effort */ }
      }
      throw error;
    }
    if (queuedTicketId) {
      try { await releaseHeavySlot(cwd, sidecar, queuedTicketId); } catch { /* best effort */ }
    }
    const reason = error instanceof Error ? error.message : String(error);
    return {
      acquired: false, degraded: true, queued,
      notice: `Workforce heavy sidecar degraded (${reason}); continuing without heavy queue.`,
      release: async () => {},
    };
  }
}

export function releaseAdvisory(cwd: string, ticketId: string): void {
  const sidecar = sidecarPath(cwd);
  if (!sidecar) return;
  try {
    execFileSync("python3", [sidecar, "release", "--id", ticketId], {
      cwd, env: process.env, encoding: "utf8", timeout: 1500,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    reportDegrade({ cwd, where: "heavy_release",
      message: `Workforce heavy release degraded: ${error instanceof Error ? error.message : String(error)}` });
  }
}
