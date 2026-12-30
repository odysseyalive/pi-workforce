/** Optional carried memory notices; absent file is silent, malformed file degrades loudly.
 * A line that `pwf memory applied` (memory_engine.py) recorded is not sent while the project's
 * instructions hold the words of its record. */
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sha256 } from "./state.ts";

const LEDGER = "carried-memory/ledger.json";
/** Pi loads the first of these from a folder. The same list is in memory_engine.py. */
const FILES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const LIMIT = 1024 * 1024;
const MIN_WORDS = 10;

interface Applied { file: string; words: string }

/** One line without control characters, so that it cannot start a section of its own. The same as
 * `sent_line` in memory_engine.py: the hashes in the ledger are taken from it. */
function sentLine(text: string): string {
  return text.replace(/[ \x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, " ")
    .replace(/[\ud800-\udfff]/gu, "\ufffd").replace(/^ | $/g, "");
}

/** A regular file of at most 1 MB. readFileSync also ends when an editor cuts the file short meanwhile. */
function readLimited(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error("not a regular file");
  if (stat.size > LIMIT) throw new Error(`larger than ${LIMIT} bytes`);
  return readFileSync(path, { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
}

function readLedger(cwd: string): Map<string, Applied> {
  const path = join(cwd, ".pi", "workforce", LEDGER);
  if (!lstatSync(path, { throwIfNoEntry: false })) return new Map();
  for (const folder of [".pi", ".pi/workforce", ".pi/workforce/carried-memory"]) {
    if (lstatSync(join(cwd, folder)).isSymbolicLink()) throw new Error(`${folder} is a link`);
  }
  const value = JSON.parse(readLimited(path));
  const applied = value?.applied;
  if (value?.version !== 1 || !applied || typeof applied !== "object" || Array.isArray(applied) ||
      !Object.entries<any>(applied).every(([hash, entry]) => /^[0-9a-f]{64}$/.test(hash) &&
        typeof entry?.date === "string" && /^\d{4}-\d\d-\d\d$/.test(entry.date) && FILES.includes(entry.file) &&
        typeof entry.words === "string" && [...sentLine(entry.words)].length >= MIN_WORDS)) {
    throw new Error("damaged or from a newer version");
  }
  return new Map(Object.entries<Applied>(applied));
}

/** The name of the file that Pi loads from the project's folder now: a folder, a link to nothing and
 * a file that cannot be read are passed over. The same as `rules_file` in memory_engine.py. */
function rulesFile(cwd: string): string | undefined {
  return FILES.find((name) => {
    try {
      accessSync(join(cwd, name), constants.R_OK);
      return statSync(join(cwd, name)).isFile();
    } catch {
      return false;
    }
  });
}

/** Its text. It may be a link to another of these files beside it, and to nothing else. */
function readRules(cwd: string, name: string): string {
  // The native one follows a link before the ".." behind it, as Pi and memory_engine.py do.
  const target = realpathSync.native(join(cwd, name));
  if (dirname(target) !== realpathSync.native(cwd) || !FILES.includes(basename(target))) throw new Error(`${name} is a link`);
  return readLimited(target);
}

/** The text of a file of the project that this session has and the next one will have, each as one line.
 * Pi loads its context files when a session starts or reloads, not again after an edit or a checkout:
 * the loaded text says what the model sees now, the file what is still there. */
function instructions(cwd: string, file: string, contextFiles: unknown): string[] {
  try {
    const path = join(cwd, file);
    const loaded = Array.isArray(contextFiles) ? contextFiles.find((entry) => entry?.path === path)?.content : undefined;
    if (typeof loaded !== "string") return [];
    if (rulesFile(cwd) !== file) return [];
    return [sentLine(loaded), sentLine(readRules(cwd, file))];
  } catch {
    return [];
  }
}

/** The lines to send, and what is wrong: `error` when memory.json could not be read, `entries` when
 * some of it is no text, `ledger` when the record could not be used and every line is sent.
 * `contextFiles` are those of the request; without them every line is sent. */
export function readMemory(cwd: string, contextFiles?: unknown): { lines: string[]; error?: string; entries?: string; ledger?: string } {
  const path = join(cwd, ".pi", "workforce", "memory.json");
  if (!existsSync(path)) return { lines: [] };
  try {
    const value = JSON.parse(readLimited(path));
    const entries: unknown = Array.isArray(value) ? value : value?.lines;
    if (!Array.isArray(entries)) return { lines: [], error: "memory.json must be an array or {lines:[]}" };
    const problems: { entries?: string; ledger?: string } = {};
    const odd = entries.flatMap((entry, at) => typeof entry === "string" ? [] : [at + 1]);
    if (odd.length) problems.entries = `memory.json: not text, not sent: ${odd.join(", ")}`;
    let applied = new Map<string, Applied>();
    try {
      applied = readLedger(cwd);
    } catch (error) {
      problems.ledger = `${LEDGER}: ${error instanceof Error ? error.message : String(error)}; every line is sent`;
    }
    const texts = new Map<string, string[]>();
    const stands = (line: string): boolean => {
      const entry = applied.get(sha256(line));
      if (!entry) return false;
      if (!texts.has(entry.file)) texts.set(entry.file, instructions(cwd, entry.file, contextFiles));
      const found = texts.get(entry.file)!;
      return found.length > 0 && found.every((text) => text.includes(sentLine(entry.words)));
    };
    const lines = [...new Set(entries.filter((entry): entry is string => typeof entry === "string").map(sentLine))]
      .filter((line) => line && !stands(line))
      .map((line) => line.replaceAll("<", "&lt;")); // no line closes its section; the hash is that of the text
    return { lines, ...problems };
  } catch (error) {
    return { lines: [], error: `memory.json: ${error instanceof Error ? error.message : String(error)}` };
  }
}
