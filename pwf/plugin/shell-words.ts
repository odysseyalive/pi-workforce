/** Every simple command that a shell command line runs, as far as its text shows it.
 *
 * Deny rules and the write guard look at these. A shell can always build a command that its text
 * does not show, so this makes a rule a strong hint, not a sandbox.
 */
import { parseGuardShellCommands, scanBashRedirections, type GuardShellSegment } from "./guards.ts";

const MAX_DEPTH = 6;
const MAX_COMMANDS = 2000;

export const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "ash"]);
const KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "(", ")", "time", "coproc", "fi", "done", "esac"]);
/** Programs that run their operands as a command, with their options that take a value. */
const WRAPPERS: Record<string, string[]> = {
  sudo: ["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U", "-D", "-R", "-T", "--user", "--group", "--chdir", "--host", "--prompt", "--role", "--type", "--other-user"],
  doas: ["-u", "-C"], env: ["-u", "--unset", "-C", "--chdir"], nice: ["-n", "--adjustment"], ionice: ["-c", "-n", "-p"],
  timeout: ["-k", "-s", "--kill-after", "--signal"], stdbuf: ["-i", "-o", "-e"], time: ["-f", "-o", "--format", "--output"],
  xargs: ["-I", "-n", "-P", "-L", "-d", "-s", "-a", "-E", "--replace", "--max-args", "--max-procs", "--max-lines", "--delimiter", "--arg-file"],
  flock: ["-w", "-E", "--wait"], exec: ["-a"], watch: ["-n", "--interval"], strace: ["-e", "-o", "-p"], taskset: ["-p"], chrt: ["-p"],
  command: [], builtin: [], nohup: [], setsid: [], busybox: [], noglob: [], unbuffer: [], parallel: ["-j", "--jobs"], "systemd-run": ["-p", "-u"],
};
const OWN_OPERAND = new Set(["flock", "taskset", "chrt", "parallel"]);
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);

const baseName = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

/** The bodies of here documents whose delimiter is quoted are plain text, not shell code. */
function withoutQuotedHeredocs(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    out.push(lines[index]);
    const quoted = /<<-?\s*(?:(['"])([^'"]+)\1|\\(\w+))/.exec(lines[index]);
    if (!quoted) continue;
    const end = quoted[2] ?? quoted[3];
    while (++index < lines.length && lines[index].trim() !== end) { /* text */ }
  }
  return out.join("\n");
}

/** Code inside $( ), backticks, <( ) and >( ), wherever a shell would run it. */
function substitutions(text: string): string[] {
  const out: string[] = [];
  let single = false;
  let double = false;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (single) { if (ch === "'") single = false; continue; }
    if (ch === "\\") { index++; continue; }
    if (ch === '"') { double = !double; continue; }
    if (ch === "'" && !double) { single = true; continue; }
    if (ch === "#" && !double && /^$|\s/.test(text[index - 1] ?? "")) {
      while (index < text.length && text[index] !== "\n") index++;
      continue;
    }
    if (ch === "`") {
      let end = index + 1;
      while (end < text.length && text[end] !== "`") end += text[end] === "\\" ? 2 : 1;
      out.push(text.slice(index + 1, end).replace(/\\([`\\$])/g, "$1"));
      index = end;
      continue;
    }
    if ((ch === "$" || (!double && (ch === "<" || ch === ">"))) && text[index + 1] === "(") {
      const end = closing(text, index + 2);
      out.push(text.slice(index + 2, end));
      index = end;
    }
  }
  return out;
}

function closing(text: string, start: number): number {
  let depth = 1;
  let quote = "";
  for (let index = start; index < text.length; index++) {
    const ch = text[index];
    if (quote) {
      if (ch === "\\" && quote === '"') index++;
      else if (ch === quote) quote = "";
    } else if (ch === "\\") index++;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return index;
  }
  return text.length;
}

/** $'...' and $"..." as plain quoted text. */
function plainQuotes(text: string): string {
  return text.replace(/\$'((?:[^'\\]|\\[\s\S])*)'/g, (_all, body: string) => {
    const decoded = body.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|([0-7]{1,3})|([\s\S]))/g,
      (_escape, hex, unicode, octal, other) => hex || unicode ? String.fromCharCode(parseInt(hex ?? unicode, 16))
        : octal ? String.fromCharCode(parseInt(octal, 8)) : ({ n: "\n", t: "\t" } as Record<string, string>)[other] ?? other);
    return `'${decoded.replace(/'/g, "'\\''")}'`;
  }).replace(/\$"/g, '"');
}

export function shellCommands(command: string): string[][] {
  return shellActions(command).filter(([name]) => name !== ">");
}

/** The same with every file a redirection writes in its place, as [">", target]. */
export function shellActions(command: string): string[][] {
  const out: string[][] = [];
  collect(command, 0, out, new Map());
  return out;
}

/** Whether this program runs its operands as a command; that command has its own entry. */
export function isWrapper(name: string): boolean {
  return Object.hasOwn(WRAPPERS, name);
}

/** Shell code inside a command line that a shell runs as well: substitutions, `sh -c`, eval, a
 * here document for a shell. */
export function nestedShellCode(command: string): string[] {
  const codes: string[] = [];
  collect(command, 0, [], new Map(), codes);
  return codes.slice(1);
}

function collect(source: string, depth: number, out: string[][], variables: Map<string, string>, codes: string[] = []): void {
  if (depth > MAX_DEPTH || out.length > MAX_COMMANDS) return;
  codes.push(source);
  const text = plainQuotes(source);
  for (const code of substitutions(withoutQuotedHeredocs(text))) collect(code, depth + 1, out, variables, codes);
  const segments = parseGuardShellCommands(text);
  for (const segment of segments) {
    for (const { value } of segment.tokens) {
      const assignment = /^([A-Za-z_]\w*)=([\s\S]+)$/.exec(value);
      if (!assignment) { if (value === "export" || value === "local" || value === "declare") continue; break; }
      variables.set(assignment[1], assignment[2]);
    }
  }
  let before: string[] = [];
  for (const segment of segments) {
    const words = wordsOf(segment);
    const input = [...segment.heredocs, ...hereStrings(segment)];
    if (/^(?:echo|printf)$/.test(baseName(before[0] ?? ""))) input.push(before.slice(1).join(" "));
    for (const target of scanBashRedirections(segment.tokens).targets) out.push([">", expand([target], variables).join(" ")]);
    run(expand(words, variables), input, depth, out, variables, codes);
    before = words;
  }
}

function wordsOf(segment: GuardShellSegment): string[] {
  const scan = scanBashRedirections(segment.tokens);
  return segment.tokens.filter((_token, index) => !scan.consumed.has(index)).map((token) => token.value);
}

function hereStrings(segment: GuardShellSegment): string[] {
  return segment.tokens.flatMap((token, index) => /^\d*<<</.test(token.value) && token.unquotedPrefix >= 3
    ? [token.value.replace(/^\d*<<</, "") || (segment.tokens[index + 1]?.value ?? "")] : []);
}

/** Known variables put in, unset positional ones taken out, a command in braces taken apart. */
function expand(words: string[], variables: Map<string, string>): string[] {
  return words.flatMap((word) => {
    const value = word.replace(/\$(?:[@*1-9]|\{[@*1-9]\})/g, "")
      .replace(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/g, (all, name, braced) => variables.get(name ?? braced) ?? all);
    if (value !== word) return value.split(/\s+/).filter(Boolean);
    const braces = /^\{([^{}\s]*,[^{}\s]*)\}$/.exec(word);
    return braces ? braces[1].split(",") : [word];
  });
}

function run(
  given: string[], input: string[], depth: number, out: string[][], variables: Map<string, string>, codes: string[],
): void {
  if (depth > MAX_DEPTH || out.length > MAX_COMMANDS) return;
  let words = given.slice();
  for (;;) {
    const first = words[0];
    if (first === undefined) return;
    if (first === "" || KEYWORDS.has(first) || /^[A-Za-z_]\w*\+?=/.test(first) || /^[^\s()]*\(\)\{?$/.test(first) ||
      /^[^(]+\)$/.test(first)) words = words.slice(1);
    else if (first === "function") words = words.slice(2);
    else if (first === "case") {
      const pattern = words.findIndex((word) => word.endsWith(")"));
      if (pattern < 0) return;
      words = words.slice(pattern + 1);
    } else if (/^\(+/.test(first)) words = [first.replace(/^\(+/, ""), ...words.slice(1)];
    else break;
  }
  words = words.map((word) => word.includes("(") ? word : word.replace(/\)+$/, ""));
  // A variable nobody set is empty: r${X}m.
  const bare = words[0].replace(/\$(?:\w+|\{\w+\})/g, "");
  if (bare && bare !== words[0]) run([bare, ...words.slice(1)], input, depth + 1, out, variables, codes);
  const name = baseName(words[0]);
  const args = words.slice(1);
  out.push([name, ...args]);
  if (name !== words[0]) out.push(words);
  const code = (text: string | undefined) => { if (text) collect(text, depth + 1, out, variables, codes); };
  const again = (rest: string[]) => run(rest, input, depth + 1, out, variables, codes);

  if (SHELLS.has(name) || name === "source" || name === ".") {
    const flag = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
    if (flag >= 0) code(args.slice(flag + 1).find((arg) => !/^[-+]/.test(arg)));
    else for (const text of input) code(text);
  } else if (name === "eval") code(args.join(" "));
  else if (name === "trap" || name === "su" || name === "script" || name === "runuser") {
    const flag = args.findIndex((arg) => arg === "--command" || /^-[A-Za-z]*c$/.test(arg));
    code(name === "trap" ? args[0] : flag >= 0 ? args[flag + 1] : undefined);
  } else if (name === "find" || name === "fd" || name === "fdfind") {
    args.forEach((arg, index) => {
      if (/^(?:-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(arg)) {
        const rest = args.slice(index + 1);
        const end = rest.findIndex((word) => word === ";" || word === "+");
        again(end < 0 ? rest : rest.slice(0, end));
      } else if (arg === "-delete") {
        const paths = args.slice(0, args.findIndex((word) => word.startsWith("-")));
        for (const flags of [[], ["-f"], ["-r"], ["-rf"]]) out.push(["rm", ...flags, ...paths]);
      }
    });
  } else if (name === "git") {
    let index = 0;
    while (index < args.length && args[index].startsWith("-")) {
      const value = GIT_VALUE_OPTIONS.has(args[index]) ? args[index + 1] : undefined;
      const alias = /^alias\.[^=]+=!([\s\S]*)$/.exec(value ?? "");
      if (alias) code(alias[1]);
      index += value === undefined ? 1 : 2;
    }
    if (index) out.push(["git", ...args.slice(index)]);
  } else if (Object.hasOwn(WRAPPERS, name)) {
    if (name === "env") {
      const split = args.findIndex((arg) => /^(?:-S|--split-string)/.test(arg));
      if (split >= 0) code(args[split].replace(/^(?:-S|--split-string)=?/, "") || args.slice(split + 1).join(" "));
    }
    if (name === "flock" && args.includes("-c")) code(args[args.indexOf("-c") + 1]);
    if (name === "watch") code(args.filter((arg) => !arg.startsWith("-")).join(" "));
    // The command is the first operand, or the second when the first belongs to the wrapper or
    // may be the value of an option that is not known here.
    for (let index = 0, operands = 0; index < args.length; index++) {
      const arg = args[index];
      if (WRAPPERS[name].includes(arg)) { index++; continue; }
      if (arg.startsWith("-") || /^[A-Za-z_]\w*=/.test(arg) || /^[\d.]+[smhd]?$/.test(arg)) continue;
      again(args.slice(index));
      if (++operands === 2 || !(OWN_OPERAND.has(name) || args[index - 1]?.startsWith("-"))) break;
    }
  }
}
