/** The shell commands that would answer for the user: `pwf convert --approve-hooks`,
 * `--forget-hooks` and `--undo`, and writes into the folder where the approvals and the picks of
 * models are kept.
 *
 * A filter on text. It stops the ways a model writes by itself, not every way there is. Behind it
 * stand the typed yes, which needs a terminal, and `pwf`, which refuses both options inside Pi.
 * Text that is only quoted, searched for or read is no command, so it passes.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { AGENT_DIR_VARIABLE, agentDir } from "./config.ts";
import { globMatcher, toolTargetPath } from "./deny-rules.ts";
import { realPath } from "./dispatch-guard.ts";
import { parseGuardShellCommands, scanBashRedirections } from "./guards.ts";
import { APPROVAL_REASON } from "./hook-approval.ts";
import { isWrapper, nestedShellCode, SHELLS, shellActions } from "./shell-words.ts";

const FOLDER_REASON = "the workforce folder of the agent holds the user's approvals and the models they picked; a shell " +
  "command may read it, and may change only its bin, references, agents, audit, data and skills (provider and agents rows " +
  "of model-modes.json: with the edit tool)";

const USER_OPTIONS = ["--approve-hooks", "--forget-hooks", "--undo"];
const PWF = /(?:^|\/)(?:pwf|claude_convert(?:\.py)?)$/;

/** Programs whose words are text or names to look at. */
const TEXT_PROGRAMS = new Set(["echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "ack", "gh", ":"]);
const READERS = new Set([...TEXT_PROGRAMS, "ls", "cat", "head", "tail", "less", "more", "stat", "file", "wc", "jq", "diff", "cmp", "du",
  "sha256sum", "md5sum", "realpath", "readlink", "basename", "dirname", "test", "[", "[[", "bat", "cut", "strings", "cd", "pushd",
  "export", "local", "declare", "source", "."]);
const INTERPRETER = /^(?:python[\d.]*|node|nodejs|perl|ruby|php|deno|bun|lua|tclsh|expect)$/;
const STARTS_PROGRAM = /subprocess|system|popen|spawn|exec|fork|\bpty\b|\brun\s*\(|`/i;
const WRITES_FILE = /write|unlink|remove|rename|replace|copy|move|rmtree|symlink|truncate|dump|open\s*\((?:[^()]|\([^()]*\))*,\s*(?:mode\s*=\s*)?["']?[rwax+b]*[wax+]|>/i;

/** Parts of the workforce agent folder a shell command may change: programs and texts, no state. */
const OPEN_PARTS = /^(?:(?:bin|references|agents|audit|data|skills)(?:\/|$)|(?:platform\.md|provenance\.md|installed\.tsv|VERSION)$)/;

const isDynamic = (word: string): boolean => /[$`]/.test(word);
/** A program or file whose name the text does not show. */
const hidesName = (word: string): boolean => /[$`*?{}]|\[.+\]/.test(basename(word));

/** One of these options. `pwf` takes them shortened as well; for any other program `--f`, `--for`,
 * `--forget`, `--approve` and `--undo` are options of its own. */
function isUserOption(word: string, forPwf: boolean): boolean {
  return (forPwf ? /^--(?:appr|f|u)/ : /^--(?:approve|forget)-/).test(word) && USER_OPTIONS.some((option) => option.startsWith(word));
}

/** Whether a text holds one of them, also shortened. */
const namesUserOption = (text: string): boolean => (text.match(/--[\w-]+/g) ?? []).some((word) => isUserOption(word, true));

/** Git shows and stores text, unless it is told to start something. */
function isGitText(name: string, args: string[]): boolean {
  return name === "git" && !args.some((arg) => /^(?:run|foreach|-x.*|--exec.*)$/.test(arg));
}

export function approvalBashReason(command: string, cwd: string): string | undefined {
  const actions = shellActions(command);
  const scripts = ownScripts(command, actions);
  const code = [interpreterCode(command, actions), ...scripts.filter((script) => script.code).map(({ text }) => text)].join("\n");
  if (answersForUser(command, actions, plainText(code))) {
    return `${APPROVAL_REASON}, and only the user takes a conversion back; ask the user to type the command in a terminal outside Pi`;
  }
  if (writesApprovals(command, actions, code, cwd)) return FOLDER_REASON;
  for (const { text } of scripts.filter((script) => !script.code)) {
    const reason = approvalBashReason(text, cwd);
    if (reason) return reason;
  }
  return undefined;
}

function answersForUser(command: string, actions: string[][], code: string): boolean {
  const whole = plainText(command);
  for (const [program, ...args] of actions) {
    const name = basename(program);
    if (program === ">" || TEXT_PROGRAMS.has(name) || isGitText(name, args)) continue;
    const words = [program, ...args].map((word) => word.replace(/\$\{?\w+\}?/g, ""));
    // For python and the like the program is the file that it reads.
    const named = INTERPRETER.test(name) ? args.slice(0, args.findIndex((arg) => /convert/.test(arg))) : [program];
    const forPwf = words.some((word) => PWF.test(word)) || named.some(hidesName);
    const begins = args.map((arg) => arg.replace(/[$`][\s\S]*/, ""));
    if ([...words, ...begins].some((word) => isUserOption(word, forPwf)) && /convert/.test(words.join(" "))) return true;
    // The option comes from somewhere else in the command: a substitution, a pipe into xargs.
    if (forPwf && namesUserOption(whole) && /convert/.test(whole) &&
      (/^(?:xargs|parallel)$/.test(name) || args.some(isDynamic))) return true;
  }
  // Code often hides the program it starts, but --undo is a word that other programs know.
  const inCode = /\bpwf\b|claude_convert/.test(code) ? code : code.replace(/--u\w*/g, "");
  return /convert/.test(code) && namesUserOption(inCode) && STARTS_PROGRAM.test(code);
}

function writesApprovals(command: string, actions: string[][], code: string, start: string): boolean {
  let cwd = start;
  for (const [program, ...args] of actions) {
    const name = basename(program);
    if (name === "cd" || name === "pushd") cwd = args[0] ? toolTargetPath(cwd, withKnownFolders(args[0])) : cwd;
    if (copiesFolder(cwd, name, args) || (name === "xargs" || name === "parallel") && writesNamedInput(command, args)) return true;
    if (program !== ">" && (onlyReads(name, args) || isWrapper(name) || isGitText(name, args) && !args.includes("-C"))) continue;
    for (const word of program === ">" ? args : changedOperands(name, args)) {
      const value = withKnownFolders(word);
      if ([value, value.slice(value.indexOf("=") + 1)].some((path) => isApprovalPlace(cwd, path))) return true;
      if (isDynamic(value) && namesApprovals(command)) return true;
    }
  }
  return namesApprovals(code) && WRITES_FILE.test(code);
}

function onlyReads(name: string, args: string[]): boolean {
  if (name === "sed") return !args.some((arg) => /^(?:-[a-zA-Z]*i|--in-place)/.test(arg));
  if (/^[gm]?awk$/.test(name)) return !/[>|]|system|(?:^| )(?:-i ?|--include[= ])inplace/.test(args.join(" "));
  if (name === "find") return !args.some((arg) => /^-(?:delete|exec|ok|fprint|fls)/.test(arg));
  return READERS.has(name);
}

/** A copy or move that puts a workforce folder of its own over the closed one. */
function copiesFolder(cwd: string, name: string, args: string[]): boolean {
  if (!/^(?:cp|mv|rsync|install)$/.test(name)) return false;
  const option = args.findIndex((arg) => /^(?:-[a-zA-Z]*t|--target-directory)$/.test(arg));
  const words = args.filter((arg, index) => !arg.startsWith("-") && (option < 0 || index !== option + 1));
  const target = option < 0 ? words.pop() : args[option + 1];
  if (!target || name === "cp" && !args.some((arg) => /^(?:-[a-zA-Z]*[raR]|--recursive|--archive)/.test(arg))) return false;
  const into = realPath(toolTargetPath(cwd, withKnownFolders(target)));
  const place = realPath(join(agentDir(), "workforce"));
  if (!place.startsWith(into === "/" ? into : `${into}/`)) return false;
  const next = place.slice(into.length).split("/").find(Boolean)!;
  return words.some((word) => {
    const last = basename(word);
    if (isDynamic(last)) return into === realPath(agentDir());
    if (/[*?[{]/.test(last)) return next.startsWith(".") === last.startsWith(".") && globMatcher(last.replace(/\{.*\}/g, "*"), true).test(next);
    // The content of a folder: one that is there and holds nothing of that name is harmless.
    const content = /^\.{1,2}$/.test(last) || name === "rsync" && word.endsWith("/");
    const source = toolTargetPath(cwd, withKnownFolders(word));
    return last === next || content && (!existsSync(source) || existsSync(join(source, next)));
  });
}

/** Whether xargs and the like start a program that writes, on names that lead to the closed files. */
function writesNamedInput(command: string, args: string[]): boolean {
  const start = args.findIndex((arg, index) => !arg.startsWith("-") && !/^(?:-[InPLdsaEj])$/.test(args[index - 1] ?? ""));
  if (start < 0 || onlyReads(basename(args[start]), args.slice(start + 1))) return false;
  return namesApprovals(command) || /approved-hooks|model-modes/.test(command) && namesAgentFolder(plainText(command));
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

/** Whether a text names the approval folder, for a target that the text does not show. The
 * `.pi/workforce` of a project is another folder. */
function namesApprovals(text: string): boolean {
  const plain = plainText(text);
  const agentIsPi = [agentDir(), realPath(agentDir())].some((dir) => basename(dir) === ".pi");
  const ofProject = (before: string): boolean => !agentIsPi && /(?:^|[^\w.-])\.pi\/$/.test(before);
  return namesAgentFolder(plain) && [...plain.matchAll(/(?<=[\/, ])workforce(?:\/([^\s;|&<>(),]*))?/g)]
    .some((match) => !OPEN_PARTS.test(match[1] ?? "") && !ofProject(plain.slice(0, match.index)));
}

/** Whether a plain text names the agent folder in one of the ways to write it. */
function namesAgentFolder(plain: string): boolean {
  return [agentDir(), realPath(agentDir()), ".pi/agent", ...homeSpellings()].some((dir) => plain.includes(dir)) ||
    new RegExp(`\\$\\{?${AGENT_DIR_VARIABLE}|environ\\W+(?:get\\W+)?${AGENT_DIR_VARIABLE}|env\\W+${AGENT_DIR_VARIABLE}`).test(plain);
}

/** An agent folder inside the home folder, as a text can write it without naming the home folder. */
function homeSpellings(): string[] {
  const home = process.env.HOME || homedir();
  const inside = [agentDir().replace(/^~(?=\/)/, () => home), realPath(agentDir())]
    .flatMap((dir) => [home, realPath(home)].filter((place) => dir.startsWith(`${place}/`)).map((place) => dir.slice(place.length + 1)));
  // Code often takes the home folder from somewhere and adds the rest: only the rest is there to see.
  return inside.flatMap((rest) => [`~/${rest}`, `$HOME/${rest}`, `\${HOME}/${rest}`, `/${rest}/workforce`]);
}

/** Texts that the command writes into a file and then runs. `code`: not for a shell but for python,
 * node and the like. A file that is copied or renamed in between is not followed. */
function ownScripts(command: string, actions: string[][]): Array<{ text: string; code: boolean }> {
  const written = actions.filter(([program]) => program === ">" || program === "tee").flatMap(([, ...files]) => files.map((file) => basename(file)));
  const out: Array<{ text: string; code: boolean }> = [];
  for (const source of [command, ...nestedShellCode(command)]) {
    let before = "";
    for (const { tokens, heredocs } of parseGuardShellCommands(source)) {
      const { targets, consumed } = scanBashRedirections(tokens);
      const [program = "", ...args] = tokens.filter((_token, index) => !consumed.has(index)).map(({ value }) => value);
      const said = /^(?:echo|printf)$/.test(basename(program)) ? [args.join(" ").replace(/\\n/g, "\n")] : [];
      const text = [...heredocs, ...said].join("\n") || before;
      before = text;
      const files = basename(program) === "tee" ? [...targets, ...args] : targets;
      if (!text || !files.length) continue;
      const names = files.flatMap((file) => isDynamic(file) ? written : [basename(file)]);
      const script = /^\s*#!.*\b(?:python|node|perl|ruby|php|deno|bun)/.test(text);
      const readers = new Set(actions.flatMap(([name, ...operands]) => {
        if (names.includes(basename(name))) return [script];
        if (!SHELLS.has(name) && !INTERPRETER.test(name) && name !== "source" && name !== ".") return [];
        const read = operands.filter((word) => !/^[-+]/.test(word));
        return !read.length || read.some((word) => names.includes(basename(word)) || hidesName(word) && !/\s/.test(word)) ? [INTERPRETER.test(name)] : [];
      }));
      for (const code of readers) out.push({ text, code });
    }
  }
  return out;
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
