/** Main-session first-edit guard and work-item delegation reminder, ported from
 * claude-workforce/workforce/bin/wf-dispatch-guard (bash_changes_files, path_exempt,
 * names_elsewhere, first_in_turn, INLINE_REASON). */
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { agentDir } from "./config.ts";
import { linkedFolder } from "./state.ts";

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

/** Shared sed/perl in-place detection (used by the first-edit guard and protected-path guard). */
export function hasInPlaceEdit(code: string): boolean {
  return IN_PLACE.test(code);
}

/** Shared interpreter write detection for inline scripts and heredoc bodies. */
export function interpreterWrites(code: string): boolean {
  return WRITES.test(code);
}

/**
 * File operands modified by an in-place sed/perl invocation, or undefined when the invocation
 * is not an in-place edit. Reuses the first-edit guard's in-place switch pattern.
 */
export function inPlaceEditTargets(name: string, args: string[]): string[] | undefined {
  const base = String(name || "").toLowerCase();
  if (base !== "sed" && base !== "perl") return undefined;
  if (!hasInPlaceEdit(`${base} ${args.join(" ")}`)) return undefined;
  let explicitScript = false;
  let endOptions = false;
  const operands: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!endOptions && arg === "--") { endOptions = true; continue; }
    if (!endOptions && arg.startsWith("--")) {
      if (arg === "--expression" || arg === "--file") {
        explicitScript = true;
        if (index + 1 < args.length) index++;
        continue;
      }
      if (arg.startsWith("--expression=") || arg.startsWith("--file=")) {
        explicitScript = true;
        continue;
      }
      continue;
    }
    if (!endOptions && arg.startsWith("-") && arg !== "-") {
      if (arg === "-e" || arg === "-f") {
        explicitScript = true;
        if (index + 1 < args.length) index++;
        continue;
      }
      if (arg.startsWith("-e") || arg.startsWith("-f")) {
        explicitScript = true;
        continue;
      }
      continue;
    }
    operands.push(arg);
  }
  // Without -e/-f the first operand is the sed/perl program, not a file target.
  if (!explicitScript) operands.shift();
  return operands;
}

function splitTopLevelArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;
  let triple = false;
  let escape = false;
  for (let index = 0; index < raw.length; index++) {
    const ch = raw[index];
    if (quote) {
      current += ch;
      if (escape) { escape = false; continue; }
      if (ch === "\\") { escape = true; continue; }
      if (triple) {
        if (raw.slice(index, index + 3) === quote.repeat(3)) {
          current += raw.slice(index + 1, index + 3);
          index += 2;
          quote = null;
          triple = false;
        }
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      if (ch !== "`" && raw.slice(index, index + 3) === ch.repeat(3)) {
        current += raw.slice(index + 1, index + 3);
        index += 2;
        triple = true;
      }
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") { depth++; current += ch; continue; }
    if (ch === ")" || ch === "]" || ch === "}") { depth--; current += ch; continue; }
    if (ch === "," && depth === 0) { args.push(current); current = ""; continue; }
    current += ch;
  }
  if (current.trim() || args.length) args.push(current);
  return args;
}

function callParenContent(text: string, openIndex: number): { raw: string; end: number } | undefined {
  let depth = 0;
  let quote: string | null = null;
  let triple = false;
  let escape = false;
  for (let index = openIndex; index < text.length; index++) {
    const ch = text[index];
    if (quote) {
      if (escape) { escape = false; continue; }
      if (ch === "\\") { escape = true; continue; }
      if (triple) {
        if (text.slice(index, index + 3) === quote.repeat(3)) {
          index += 2;
          quote = null;
          triple = false;
        }
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      if (ch !== "`" && text.slice(index, index + 3) === ch.repeat(3)) { triple = true; index += 2; }
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") { depth++; continue; }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        if (ch !== ")") return undefined;
        return { raw: text.slice(openIndex + 1, index), end: index };
      }
    }
  }
  return undefined;
}

function pythonString(expr: string): string | undefined {
  const trimmed = String(expr || "").trim();
  const match = /^([A-Za-z]*)(['"])([\s\S]*)\2$/.exec(trimmed);
  if (!match) return undefined;
  const prefix = match[1].toLowerCase();
  if (!/^[rub]*$/.test(prefix)) return undefined;
  let value = match[3];
  if (!prefix.includes("r")) value = value.replace(/\\(['"\\])/g, "$1");
  return value;
}

function pythonPathExpression(expr: string): string | undefined {
  const direct = pythonString(expr);
  if (direct !== undefined) return direct;
  const trimmed = String(expr || "").trim();
  const match = /^(?:pathlib\s*\.\s*)?Path\s*\(/.exec(trimmed);
  if (!match) return undefined;
  const openIndex = match[0].lastIndexOf("(");
  const call = callParenContent(trimmed, openIndex);
  if (!call) return undefined;
  const args = splitTopLevelArgs(call.raw);
  return pythonPathExpression(args[0] ?? "");
}

function pythonWriteMode(expr: string | undefined): boolean {
  if (expr === undefined) return false;
  const mode = pythonString(expr);
  if (mode === undefined) return false;
  return /[wax+]/.test(mode.toLowerCase());
}

function pythonCallParts(rawArgs: string[]): { positionals: string[]; keywords: Map<string, string> } {
  const positionals: string[] = [];
  const keywords = new Map<string, string>();
  for (const rawArg of rawArgs) {
    const trimmed = rawArg.trim();
    if (!trimmed) continue;
    const keyword = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/.exec(trimmed);
    if (keyword) {
      keywords.set(keyword[1], keyword[2]);
      continue;
    }
    positionals.push(trimmed);
  }
  return { positionals, keywords };
}

function maskPythonCode(text: string): string {
  const chars = text.split("");
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "#") {
      while (index < text.length && text[index] !== "\n") {
        chars[index] = " ";
        index++;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const triple = text.slice(index, index + 3) === quote.repeat(3);
      const width = triple ? 3 : 1;
      for (let skip = 0; skip < width; skip++) chars[index + skip] = " ";
      index += width;
      let escaped = false;
      while (index < text.length) {
        const current = text[index];
        if (escaped) {
          chars[index] = " ";
          escaped = false;
          index++;
          continue;
        }
        if (current === "\\") {
          chars[index] = " ";
          escaped = true;
          index++;
          continue;
        }
        if (triple) {
          if (text.slice(index, index + 3) === quote.repeat(3)) {
            chars[index] = " ";
            chars[index + 1] = " ";
            chars[index + 2] = " ";
            index += 3;
            break;
          }
        } else if (current === quote) {
          chars[index] = " ";
          index++;
          break;
        } else if (current === "\n") {
          break;
        }
        chars[index] = " ";
        index++;
      }
      continue;
    }
    index++;
  }
  return chars.join("");
}

/** Statically named paths a Python snippet opens or creates for writing. */
export function pythonWriteTargets(code: string): string[] {
  const source = String(code || "");
  const text = maskPythonCode(source);
  const targets: string[] = [];
  const add = (path: string | undefined) => { if (path) targets.push(path); };

  const openPattern = /(?<![\w.])(?:(?:io|codecs)\.)?open\s*\(/g;
  for (let match = openPattern.exec(text); match; match = openPattern.exec(text)) {
    const openIndex = match.index + match[0].lastIndexOf("(");
    const call = callParenContent(source, openIndex);
    if (!call) continue;
    openPattern.lastIndex = Math.max(openPattern.lastIndex, call.end + 1);
    const { positionals, keywords } = pythonCallParts(splitTopLevelArgs(call.raw));
    const fileExpr = positionals[0] ?? keywords.get("file");
    const modeExpr = keywords.get("mode") ?? positionals[1];
    if (pythonWriteMode(modeExpr)) add(pythonPathExpression(fileExpr ?? ""));
  }

  const pathPattern = /(?<![\w.])(?:pathlib\s*\.\s*)?Path\s*\(/g;
  for (let match = pathPattern.exec(text); match; match = pathPattern.exec(text)) {
    const openIndex = match.index + match[0].lastIndexOf("(");
    const call = callParenContent(source, openIndex);
    if (!call) continue;
    pathPattern.lastIndex = Math.max(pathPattern.lastIndex, call.end + 1);
    const args = splitTopLevelArgs(call.raw);
    const path = pythonPathExpression(args[0] ?? "");
    if (!path) continue;
    let restIndex = call.end + 1;
    while (restIndex < text.length && /\s/.test(text[restIndex])) restIndex++;
    if (text[restIndex] !== ".") continue;
    const methodMatch = /^\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(text.slice(restIndex));
    if (!methodMatch) continue;
    const method = methodMatch[1];
    const methodOpen = restIndex + methodMatch[0].lastIndexOf("(");
    const methodCall = callParenContent(source, methodOpen);
    if (!methodCall) continue;
    if (method === "write_text" || method === "write_bytes" || method === "touch") {
      add(path);
    } else if (method === "open") {
      const { positionals, keywords } = pythonCallParts(splitTopLevelArgs(methodCall.raw));
      const modeExpr = keywords.get("mode") ?? positionals[0];
      if (pythonWriteMode(modeExpr)) add(path);
    }
  }

  const osOpenPattern = /(?<![\w.])os\s*\.\s*open\s*\(/g;
  for (let match = osOpenPattern.exec(text); match; match = osOpenPattern.exec(text)) {
    const openIndex = match.index + match[0].lastIndexOf("(");
    const call = callParenContent(source, openIndex);
    if (!call) continue;
    osOpenPattern.lastIndex = Math.max(osOpenPattern.lastIndex, call.end + 1);
    const { positionals, keywords } = pythonCallParts(splitTopLevelArgs(call.raw));
    const path = pythonPathExpression(positionals[0] ?? keywords.get("path") ?? "");
    const flags = keywords.get("flags") ?? positionals[1] ?? "";
    if (path && /\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/.test(flags)) add(path);
  }

  return targets;
}

function maskJsCode(text: string): string {
  const chars = text.split("");
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    const next = text[index + 1];
    if (ch === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") {
        chars[index] = " ";
        index++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      chars[index] = " ";
      chars[index + 1] = " ";
      index += 2;
      while (index < text.length) {
        if (text[index] === "*" && text[index + 1] === "/") {
          chars[index] = " ";
          chars[index + 1] = " ";
          index += 2;
          break;
        }
        if (text[index] !== "\n") chars[index] = " ";
        index++;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      chars[index] = " ";
      index++;
      let escaped = false;
      while (index < text.length) {
        const current = text[index];
        if (escaped) {
          chars[index] = current === "\n" ? "\n" : " ";
          escaped = false;
          index++;
          continue;
        }
        if (current === "\\") {
          chars[index] = " ";
          escaped = true;
          index++;
          continue;
        }
        if (current === quote) {
          chars[index] = " ";
          index++;
          break;
        }
        if (current === "\n" && quote !== "`") break;
        chars[index] = current === "\n" ? "\n" : " ";
        index++;
      }
      continue;
    }
    index++;
  }
  return chars.join("");
}

function jsQuotedValue(expr: string): string | undefined {
  const text = expr.trim();
  const quote = text[0];
  if (quote !== "'" && quote !== '"' && quote !== "`") return undefined;
  let value = "";
  let index = 1;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\\") {
      const next = text[index + 1];
      if (next === undefined) return undefined;
      const escapes: Record<string, string> = {
        n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0",
      };
      value += escapes[next] ?? next;
      index += 2;
      continue;
    }
    if (ch === quote) {
      if (index !== text.length - 1) return undefined;
      return value;
    }
    if (quote === "`" && ch === "$" && text[index + 1] === "{") {
      let depth = 1;
      index += 2;
      let innerQuote: string | null = null;
      let innerEscaped = false;
      while (index < text.length && depth > 0) {
        const current = text[index];
        if (innerQuote) {
          if (innerEscaped) { innerEscaped = false; index++; continue; }
          if (current === "\\") { innerEscaped = true; index++; continue; }
          if (current === innerQuote) innerQuote = null;
          index++;
          continue;
        }
        if (current === "'" || current === '"' || current === "`") {
          innerQuote = current;
          index++;
          continue;
        }
        if (current === "{") depth++;
        else if (current === "}") depth--;
        index++;
      }
      continue;
    }
    value += ch;
    index++;
  }
  return undefined;
}

function splitTopLevelOperator(text: string, operator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;
  let escape = false;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (quote) {
      current += ch;
      if (escape) { escape = false; continue; }
      if (ch === "\\") { escape = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; current += ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") { depth++; current += ch; continue; }
    if (ch === ")" || ch === "]" || ch === "}") { depth--; current += ch; continue; }
    if (ch === operator && depth === 0) {
      if (operator === "+" && (text[index - 1] === "+" || text[index + 1] === "+")) {
        current += ch;
        continue;
      }
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() || parts.length) parts.push(current);
  return parts;
}

function unwrapJsParens(expr: string): string {
  let text = expr.trim();
  for (;;) {
    if (!text.startsWith("(")) return text;
    const call = callParenContent(text, 0);
    if (!call || call.end !== text.length - 1) return text;
    text = text.slice(1, call.end).trim();
  }
}

function jsPathExpression(expr: string, depth = 0): string | undefined {
  if (depth > 8) return undefined;
  const trimmed = unwrapJsParens(String(expr || ""));
  if (!trimmed) return undefined;
  const literal = jsQuotedValue(trimmed);
  if (literal !== undefined) return literal;
  const sum = splitTopLevelOperator(trimmed, "+");
  if (sum.length > 1) {
    const values = sum
      .map((part) => jsPathExpression(part, depth + 1))
      .filter((part): part is string => part !== undefined);
    return values.length ? values.join("") : undefined;
  }
  const callPattern = /^(?:(?:[A-Za-z_$][\w$]*\s*\.\s*)*(?:join|resolve)|require\s*\(\s*['"](?:node:)?path['"]\s*\)\s*\.\s*(?:join|resolve))\s*\(/;
  if (!callPattern.test(trimmed)) return undefined;
  const match = callPattern.exec(trimmed)!;
  const openIndex = match[0].lastIndexOf("(");
  const call = callParenContent(trimmed, openIndex);
  if (!call || call.end !== trimmed.length - 1) return undefined;
  const parts = splitTopLevelArgs(call.raw)
    .map((part) => jsPathExpression(part, depth + 1))
    .filter((part): part is string => part !== undefined);
  return parts.length ? parts.join("/") : undefined;
}

/** Statically named paths a Node snippet writes through fs write helpers. */
export function nodeWriteTargets(code: string): string[] {
  const source = String(code || "");
  const text = maskJsCode(source);
  const targets: string[] = [];
  const add = (path: string | undefined) => { if (path) targets.push(path); };
  const writeCall = /(?<![\w$])(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream)\s*\(/g;
  for (let match = writeCall.exec(text); match; match = writeCall.exec(text)) {
    const openIndex = match.index + match[0].lastIndexOf("(");
    const call = callParenContent(source, openIndex);
    if (!call) continue;
    writeCall.lastIndex = Math.max(writeCall.lastIndex, call.end + 1);
    const args = splitTopLevelArgs(call.raw);
    add(jsPathExpression(args[0] ?? ""));
  }
  const openCall = /(?<![\w$])open(?:Sync)?\s*\(/g;
  for (let match = openCall.exec(text); match; match = openCall.exec(text)) {
    const openIndex = match.index + match[0].lastIndexOf("(");
    const call = callParenContent(source, openIndex);
    if (!call) continue;
    openCall.lastIndex = Math.max(openCall.lastIndex, call.end + 1);
    const args = splitTopLevelArgs(call.raw);
    const mode = jsQuotedValue(args[1] ?? "");
    if (mode !== undefined && /[wax+]/i.test(mode)) add(jsPathExpression(args[0] ?? ""));
  }
  return targets;
}

export function bash_changes_files(command: string): boolean {
  const text = String(command || "");
  const heredocs = matches(HEREDOC, text);
  const bodies = heredocs.map((m) => m[3] ?? "");
  const rawCode = text.replace(HEREDOC, "\n");
  const code = unquote(rawCode, "''");
  if (hasInPlaceEdit(code)) return true;
  for (const m of heredocs) {
    const start = m.index ?? 0;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = text.indexOf("\n", start);
    const head = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
    const beforeHeredoc = head.slice(0, head.indexOf("<<"));
    if (INTERPRETER.test(beforeHeredoc) && interpreterWrites(m[3] ?? "")) return true;
    if (staticRedirect(head)) return true;
  }
  if (staticRedirect(rawCode)) return true;
  return Boolean(!bodies.length && INLINE_SCRIPT.test(text) && interpreterWrites(text));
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

/** A linked .pi/workforce is not exempt: the folder it leads to can be any other of the project. */
function ownFolder(project: string): string[] {
  const folder = join(resolve(project), ".pi", "workforce");
  try { return linkedFolder(project, folder) ? [] : [folder]; } catch { return []; }
}

export function exemptRoots(project: string): string[] {
  const roots: string[] = [
    ...ownFolder(project).map(realPath),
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

const PROTECTED_CLAUDE_HOOKS_RX = /(?:^|\/)\.pi\/workforce\/(?:claude-hooks(?:\.last-good)?\.json|last-good\/claude-hooks\.json)(?=$|\/)/;

/** True for the carried Claude hooks manifest and its last-good copies. */
export function isProtectedClaudeHooksPath(path: string): boolean {
  return PROTECTED_CLAUDE_HOOKS_RX.test(String(path || "").replace(/\\/g, "/"));
}

export function path_exempt(path: string, project: string): boolean {
  const raw = String(path || "");
  if (!raw) return true;
  if (basename(raw).startsWith("wf-asks.")) return true;
  const projectReal = realPath(project);
  const full = realPath(isAbsolute(raw) ? raw : join(project, raw));
  if (!under(full, projectReal)) return true;
  if (isProtectedClaudeHooksPath(full)) return false;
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
  if (text.includes("wf-asks.") || (text.includes(".pi/workforce/") && ownFolder(project).length) || text.includes("mktemp")) {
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
