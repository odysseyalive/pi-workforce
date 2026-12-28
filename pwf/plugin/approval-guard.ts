/** The shell commands that would answer for the user: `pwf convert --approve-hooks` and
 * `--forget-hooks`, and writes into the folder where the approvals are kept.
 *
 * A filter on text. It stops the ways a model writes by itself, not every way there is. Behind it
 * stand the typed yes, which needs a terminal, and `pwf`, which refuses both options inside Pi.
 * Text that is only quoted, searched for or read is no command, so it passes.
 */
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { AGENT_DIR_VARIABLE, agentDir } from "./config.ts";
import { globMatcher, toolTargetPath } from "./deny-rules.ts";
import { realPath } from "./dispatch-guard.ts";
import { parseGuardShellCommands } from "./guards.ts";
import { APPROVAL_REASON } from "./hook-approval.ts";
import { isWrapper, shellActions } from "./shell-words.ts";

const FOLDER_REASON = "the workforce folder of the agent holds the user's approvals; a shell command may read it, and " +
  "may change only its bin, references, agents, audit, data and skills";

/** `--approve-hooks` and `--forget-hooks`, also shortened as far as `pwf` still takes them. */
const USER_OPTION = /^--(?:appr|f)/;
const USER_OPTION_TEXT = /--(?:appr|fo)/;

/** Programs whose words are text or names to look at. */
const TEXT_PROGRAMS = new Set(["echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "ack", "gh", ":"]);
const READERS = new Set([...TEXT_PROGRAMS, "ls", "cat", "head", "tail", "less", "more", "stat", "file", "wc", "jq", "diff", "cmp", "du",
  "sha256sum", "md5sum", "realpath", "readlink", "basename", "dirname", "test", "[", "[[", "bat", "cut", "strings", "cd", "pushd",
  "export", "local", "declare", "source", "."]);
const INTERPRETER = /^(?:python[\d.]*|node|nodejs|perl|ruby|php|deno|bun|lua|tclsh|expect)$/;
const STARTS_PROGRAM = /subprocess|system|popen|spawn|exec|fork|\bpty\b|\brun\s*\(|`/i;
const WRITES_FILE = /write|unlink|remove|rename|replace|copy|move|rmtree|symlink|truncate|dump|open\s*\([^)]*,\s*(?:mode\s*=\s*)?["']?[rwax+b]*[wax+]|>/i;

/** Parts of the workforce agent folder a shell command may change: programs and texts, no state. */
const OPEN_PARTS = /^(?:(?:bin|references|agents|audit|data|skills)(?:\/|$)|(?:model-modes\.json|platform\.md|provenance\.md|installed\.tsv|VERSION)$)/;

const isDynamic = (word: string): boolean => /[$`]/.test(word);

/** Git shows and stores text, unless it is told to start something. */
function isGitText(name: string, args: string[]): boolean {
  return name === "git" && !args.some((arg) => /^(?:run|foreach|-x.*|--exec.*)$/.test(arg));
}

export function approvalBashReason(command: string, cwd: string): string | undefined {
  const actions = shellActions(command);
  if (answersForUser(command, actions)) return APPROVAL_REASON;
  return writesApprovals(command, actions, cwd) ? FOLDER_REASON : undefined;
}

function answersForUser(command: string, actions: string[][]): boolean {
  const whole = plainText(command);
  for (const [program, ...args] of actions) {
    const name = basename(program);
    if (program === ">" || TEXT_PROGRAMS.has(name) || isGitText(name, args)) continue;
    const words = [program, ...args].map((word) => word.replace(/\$\{?\w+\}?/g, ""));
    if (words.some((word) => USER_OPTION.test(word)) && /convert/.test(words.join(" "))) return true;
    // The option comes from somewhere else in the command: a substitution, a pipe into xargs.
    const starts = /^\$/.test(program) || words.some((word) => /(?:^|\/)(?:pwf|claude_convert\.py)$/.test(word));
    if (starts && USER_OPTION_TEXT.test(whole) && /convert/.test(whole) &&
      (/^(?:xargs|parallel)$/.test(name) || args.some(isDynamic))) return true;
  }
  const code = plainText(interpreterCode(command, actions));
  return /convert/.test(code) && USER_OPTION_TEXT.test(code) && STARTS_PROGRAM.test(code);
}

function writesApprovals(command: string, actions: string[][], start: string): boolean {
  let cwd = start;
  for (const [program, ...args] of actions) {
    const name = basename(program);
    if (name === "cd" || name === "pushd") cwd = args[0] ? toolTargetPath(cwd, withKnownFolders(args[0])) : cwd;
    if (program !== ">" && (onlyReads(name, args) || isWrapper(name) || isGitText(name, args) && !args.includes("-C"))) continue;
    for (const word of program === ">" ? args : changedOperands(name, args)) {
      const value = withKnownFolders(word);
      if ([value, value.slice(value.indexOf("=") + 1)].some((path) => isApprovalPlace(cwd, path))) return true;
      if (isDynamic(value) && namesApprovals(command)) return true;
    }
  }
  const code = interpreterCode(command, actions);
  return namesApprovals(code) && WRITES_FILE.test(code);
}

function onlyReads(name: string, args: string[]): boolean {
  if (name === "sed") return !args.some((arg) => /^(?:-[a-zA-Z]*i|--in-place)/.test(arg));
  if (/^[gm]?awk$/.test(name)) return !/[>|]|system/.test(args.join(" "));
  if (name === "find") return !args.some((arg) => /^-(?:delete|exec|ok|fprint|fls)/.test(arg));
  return READERS.has(name);
}

/** The operands a program may change. Of a copy or a new archive only the target is. */
function changedOperands(name: string, args: string[]): string[] {
  if (/^(?:cp|rsync|install)$/.test(name) && !args.some((arg) => /^(?:-t|--target-directory)/.test(arg))) return args.slice(-1);
  if (name === "tar" && /^(?:-?[a-zA-Z]*c[a-zA-Z]*|--create)$/.test(args[0] ?? "")) return args.slice(1, 2);
  return args;
}

function withKnownFolders(word: string): string {
  return word.replace(new RegExp(`\\$\\{${AGENT_DIR_VARIABLE}(?::?-[^{}]*)?\\}|\\$${AGENT_DIR_VARIABLE}\\b`, "g"), () => agentDir())
    .replace(/\$HOME\b|\$\{HOME\}/g, () => process.env.HOME || homedir());
}

/** Whether a path, as far as it can be read, leads to a closed part of the approval folder. */
function isApprovalPlace(cwd: string, word: string): boolean {
  const folder = join(agentDir(), "workforce");
  // A sentence that begins with a path is text.
  if (!word || /\s/.test(word) && !/\s/.test(folder)) return false;
  const written = toolTargetPath(cwd, word);
  return [written, realPath(written)].some((path) => [folder, realPath(folder)].some((place) => {
    const [parts, names] = [path.split("/"), place.split("/")];
    if (parts.length < names.length) return false;
    const leads = names.every((name, index) => parts[index] === name || isDynamic(parts[index]) ||
      /[*?[{]/.test(parts[index]) && globMatcher(parts[index].replace(/\{.*\}/g, "*"), true).test(name));
    return leads && !OPEN_PARTS.test(parts.slice(names.length).join("/"));
  }));
}

/** Whether a text names the approval folder, for a target that the text does not show. */
function namesApprovals(text: string): boolean {
  const plain = plainText(text);
  const agent = [agentDir(), realPath(agentDir()), ".pi/agent"].some((dir) => plain.includes(dir)) ||
    new RegExp(`\\$\\{?${AGENT_DIR_VARIABLE}|environ\\W+(?:get\\W+)?${AGENT_DIR_VARIABLE}|env\\W+${AGENT_DIR_VARIABLE}`).test(plain);
  return agent && [...plain.matchAll(/(?<=[\/, ])workforce(?:\/([^\s;|&<>(),]*))?/g)].some(([, part]) => !OPEN_PARTS.test(part ?? ""));
}

/** Code for python, node and the like: on the command line or in a here document. */
function interpreterCode(command: string, actions: string[][]): string {
  const inline = actions.filter(([program]) => INTERPRETER.test(basename(program))).map((words) => words.join(" "));
  const documents = parseGuardShellCommands(command)
    .filter(({ tokens }) => tokens.some(({ value }) => INTERPRETER.test(basename(value)))).flatMap(({ heredocs }) => heredocs);
  return [...inline, ...documents].join("\n");
}

function plainText(text: string): string {
  return text.replace(/\\\n/g, "").replace(/["'\\]/g, "").replace(/\/(?:\.?\/)+/g, "/");
}
