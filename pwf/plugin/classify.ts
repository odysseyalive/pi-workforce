/** Deterministic task and tool-channel classification, ported from opencode-workforce. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./config.ts";
import { currentReportContext, reportDegrade } from "./report.ts";

export const SENSES = ["sight", "hearing", "taste", "touch"] as const;
export type Sense = typeof SENSES[number];
export type TaskKind = string;

export interface KindHit {
  kind: string;
  sense: Sense;
  why: string;
  juryOnly: boolean;
}
export interface Classification {
  injected: boolean;
  kinds: KindHit[];
  senses: Sense[];
}

export interface CompiledKind {
  name: string;
  sense: Sense;
  why: string;
  juryOnly: boolean;
  headOnly: boolean;
  re: RegExp;
}
export interface CompiledTable {
  head: number;
  kinds: CompiledKind[];
  filters: Record<string, RegExp>;
}

function flagsOf(letters: string): string {
  return Array.from(String(letters || "")).filter((c) => "ism".includes(c)).join("");
}

export function compileTable(table: any): CompiledTable {
  if (!table || !Array.isArray(table.kinds)) throw new Error("classify: task-kind table has no kinds");
  const compiled = table.kinds.map((kind: any) => ({
    name: String(kind.name),
    sense: String(kind.sense) as Sense,
    why: String(kind.why ?? ""),
    juryOnly: (table.jury_only ?? []).includes(kind.name),
    headOnly: (table.head_only ?? []).includes(kind.name),
    re: new RegExp(kind.pattern, flagsOf(kind.flags)),
  }));
  const filters: Record<string, RegExp> = {};
  for (const [name, block] of Object.entries(table.filters ?? {})) {
    const b = block as any;
    filters[name] = new RegExp(b.pattern, flagsOf(b.flags));
  }
  return { head: typeof table.head === "number" ? table.head : 400, kinds: compiled, filters };
}

let defaultTable: CompiledTable | undefined;

export function loadTable(): CompiledTable {
  if (defaultTable) return defaultTable;
  const candidates: string[] = [];
  if (process.env.PI_WORKFORCE_TASK_KINDS) candidates.push(process.env.PI_WORKFORCE_TASK_KINDS);
  candidates.push(fileURLToPath(new URL("../data/task-kinds.json", import.meta.url)));
  candidates.push(fileURLToPath(new URL("../../workforce/data/task-kinds.json", import.meta.url)));
  if (process.cwd()) candidates.push(join(process.cwd(), ".pi", "workforce", "data", "task-kinds.json"));
  candidates.push(join(agentDir(), "workforce", "data", "task-kinds.json"));
  for (const path of candidates) {
    try {
      if (existsSync(path)) {
        defaultTable = compileTable(JSON.parse(readFileSync(path, "utf8")));
        return defaultTable;
      }
    } catch (error) {
      reportDegrade({ ctx: currentReportContext(), where: "classify",
        message: `classify: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  throw new Error(`classify: task-kinds.json not found (tried ${candidates.join(", ")})`);
}

export function classifyPrompt(prompt: string, table: CompiledTable = loadTable()): Classification {
  const text = typeof prompt === "string" ? prompt : "";
  if (table.filters.injected && table.filters.injected.test(text)) {
    return { injected: true, kinds: [], senses: [] };
  }
  const asking = table.filters.asking ? table.filters.asking.test(text) : false;
  const head = Array.from(text).slice(0, table.head).join("");
  const hits: KindHit[] = [];
  for (const kind of table.kinds) {
    const subject = kind.headOnly ? head : text;
    if (!kind.re.test(subject)) continue;
    if (kind.name === "world" && !asking) continue;
    hits.push({ kind: kind.name, sense: kind.sense, why: kind.why, juryOnly: kind.juryOnly });
  }
  const senses: Sense[] = [];
  for (const hit of hits) {
    if (hit.sense && !senses.includes(hit.sense)) senses.push(hit.sense);
  }
  return { injected: false, kinds: hits, senses };
}

export function kindsOf(classification: Classification): string[] {
  return classification.kinds.map((hit) => hit.kind);
}

export function hitForKind(kind: string, table: CompiledTable = loadTable()): KindHit | undefined {
  const found = table.kinds.find((item) => item.name === kind);
  if (!found) return undefined;
  return { kind: found.name, sense: found.sense, why: found.why, juryOnly: found.juryOnly };
}

// Tool-channel accounting, ported from ledger.js classify with Pi's tool spellings.
const RECORD_CMD = /\bgit\s+(?:log|show|blame|diff)\b|\bchanges\/|\bchangelog\b/i;
const SET_CMD = new RegExp(
  "\\b(?:find|ls|tree|comm|diff)\\b" +
  "|\\bgit\\s+ls-files\\b" +
  "|\\bgrep\\b[^|;\\n]*?\\s-[A-Za-z]*[lcnro]" +
  "|\\brg\\b[^|;\\n]*?\\s-[A-Za-z]*[lc]" +
  "|\\bwc\\s+-l\\b", "i");
const WRITE_CMD = new RegExp(
  "\\bgit\\s+(?:commit|apply|checkout|reset|rm|mv|add)\\b" +
  "|\\b(?:sed|perl)\\b[^|;\\n]*\\s-i\\b" +
  "|\\b(?:tee|mv|rm|cp|mkdir|touch|chmod)\\b" +
  "|>\\s*[\\w./-]+" +
  "|<<\\s*.?[A-Z]{2,}", "i");
const RECORD_PATH = /(?:^|\/)(?:changelog|changes|decisions?|adr)(?:\/|\.|$)/i;

export function channelsForTool(toolName: string, args: unknown): Sense[] {
  const name = String(toolName || "").toLowerCase();
  const a = (args && typeof args === "object" ? args : {}) as any;
  const senses: Sense[] = [];
  const push = (sense: Sense) => { if (!senses.includes(sense)) senses.push(sense); };
  if (name === "read") {
    push("sight");
    if (typeof a.path === "string" && RECORD_PATH.test(a.path)) push("hearing");
  } else if (name === "grep" || name === "find") {
    push("taste");
  } else if (name === "glob" || name === "list" || name === "ls") {
    push("taste");
  } else if (name === "webfetch" || name === "web_fetch" || name === "fetch") {
    push("hearing");
  } else if (name === "websearch" || name === "web_search" || name === "search") {
    push("hearing");
  } else if (name === "task" || name === "subagent" || name === "agent") {
    push("hearing");
  } else if (name === "shell" || name === "bash" || name === "powershell") {
    const command = typeof a.command === "string" ? a.command : "";
    push("touch");
    if (RECORD_CMD.test(command)) push("hearing");
    if (SET_CMD.test(command)) push("taste");
  } else if (name === "edit" || name === "write" || name === "patch") {
    // A write is not a sense; it is recorded apart from channel counts.
  } else if (name.startsWith("mcp__e2e_proof_mcp__") || name.startsWith("e2e-proof")) {
    if (/web_fetch|fetch|browser|page/.test(name)) push("hearing");
    if (/read|snapshot|screenshot|browser/.test(name)) push("sight");
  }
  return SENSES.filter((sense) => senses.includes(sense));
}

export function isWriteTool(toolName: string): boolean {
  const name = String(toolName || "").toLowerCase();
  if (name === "edit" || name === "write" || name === "patch") return true;
  if (name === "shell" || name === "bash" || name === "powershell") return true;
  return false;
}
