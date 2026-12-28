/** The user's yes or no to the hook commands of a project (approved-hooks.json).
 *
 * The file lies in the Pi agent folder, outside every project: a cloned project cannot bring its
 * own approval. An entry holds for the exact bytes of .pi/workforce/claude-hooks.json. `pwf
 * convert` writes the same file (pwf/bin/hook_approvals.py).
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_DIR_VARIABLE, agentDir } from "./config.ts";
import { realPath } from "./dispatch-guard.ts";
import { shellCommands } from "./shell-words.ts";
import { atomicWriteJson, readJsonFile, utcNow } from "./state.ts";

const APPROVALS_NAME = "approved-hooks.json";

export type HookDecision = "yes" | "no";

/** What a project is known to have: its deny rules as written and a key for each hook. When one
 * of them is gone, somebody took a guard away. */
export interface GuardRecord {
  deny: string[];
  hooks: string[];
}

interface ApprovalFile {
  version: 1;
  projects: Record<string, { sha256: string; decision: HookDecision; date: string }>;
  /** `givenUp`: the user said that the project goes on without them. */
  guards: Record<string, Partial<GuardRecord> & { date: string; givenUp?: boolean }>;
}

function approvalsPath(): string {
  return join(agentDir(), "workforce", APPROVALS_NAME);
}

function projectKey(cwd: string): string {
  try { return realpathSync(cwd); }
  catch { return resolve(cwd); }
}

function load(): ApprovalFile {
  const table = (value: unknown): any => value && typeof value === "object" && !Array.isArray(value) ? value : {};
  let file: any = {};
  try { file = readJsonFile<ApprovalFile>(approvalsPath()); }
  catch { /* no answer yet */ }
  return { version: 1, projects: table(file?.projects), guards: table(file?.guards) };
}

/** The user's answer for exactly this manifest, or undefined when there is none. */
export function hookDecision(cwd: string, sha256: string): HookDecision | undefined {
  const entry = load().projects[projectKey(cwd)];
  if (entry?.sha256 !== sha256) return undefined;
  return entry.decision === "yes" || entry.decision === "no" ? entry.decision : undefined;
}

/** Store the user's answer. A yes also records what guards the project has from now on, a no
 * gives them up. */
export function storeHookDecision(cwd: string, sha256: string, decision: HookDecision, guards?: GuardRecord): void {
  const file = load();
  const key = projectKey(cwd);
  file.projects[key] = { sha256, decision, date: utcNow() };
  if (decision === "no") file.guards[key] = { date: utcNow(), givenUp: true };
  else if (guards) file.guards[key] = { ...guards, date: utcNow() };
  atomicWriteJson(approvalsPath(), file);
}

export function storeGuards(cwd: string, guards: GuardRecord): void {
  const file = load();
  file.guards[projectKey(cwd)] = { ...guards, date: utcNow() };
  atomicWriteJson(approvalsPath(), file);
}

/** The guards this project is known to have; "given up" when the user said so. */
export function recordedGuards(cwd: string): GuardRecord | "given up" | undefined {
  const entry = load().guards[projectKey(cwd)];
  if (!entry || typeof entry !== "object") return undefined;
  if (entry.givenUp) return "given up";
  const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  return { deny: texts(entry.deny), hooks: texts(entry.hooks) };
}

/** The command the user types to approve, for a message. */
export function approveCommand(cwd: string, option = "--approve-hooks"): string {
  const installed = join(agentDir(), "workforce", "bin", "pwf");
  return `${existsSync(installed) ? installed : "pwf"} convert ${option} --project ${cwd}`;
}

const APPROVAL_REASON = "only the user decides which hooks of a project run";

/** A write or edit of the approval file itself, under any name that leads to it. */
export function approvalWriteReason(cwd: string, target: string): string | undefined {
  let path = target;
  if (/^file:\/\//.test(path)) {
    try { path = fileURLToPath(path); }
    catch { return undefined; }
  }
  if (!path.startsWith("~/")) path = resolve(cwd, path);
  return basename(realPath(path)) === APPROVALS_NAME || basename(path) === APPROVALS_NAME ? APPROVAL_REASON : undefined;
}

/** Parts of the workforce agent folder a shell command may name: programs and texts, no state. */
const OPEN_PARTS = /^(?:(?:bin|references|agents|audit|data|skills)(?:\/|$)|(?:model-modes\.json|platform\.md|provenance\.md|installed\.tsv|VERSION)$)/;

/** A shell command that gives the approval, or that names the folder where approvals are kept.
 * A filter on text: it stops the ways a model writes by itself, not every way there is. */
export function approvalBashReason(command: string): string | undefined {
  const text = command.replace(/\\\n/g, "").replace(/["'\\]/g, "").replace(/\/(?:\.?\/)+/g, "/");
  if (/convert/.test(text) && /--appr/.test(text)) return APPROVAL_REASON;
  if (shellCommands(command).some((words) => /convert/.test(words.join(" ").replace(/\$\{?\w+\}?/g, "")) &&
    words.some((word) => word.startsWith("--appr")))) return APPROVAL_REASON;
  const agent = `(?:${[agentDir(), projectKey(agentDir())].map((dir) => dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")}|\\.pi/agent|${AGENT_DIR_VARIABLE})`;
  if (!new RegExp(agent).test(text)) return undefined;
  const folderReason = "the workforce folder of the agent holds the user's approvals; a shell command may only use its bin, references, agents, audit, data and skills";
  for (const [, part] of text.matchAll(/(?<!\.pi\/)(?:(?<=\/)workforce|\bworkforce(?=\/))(?:\/([^\s;|&<>()]*))?/g)) {
    if (!OPEN_PARTS.test(part ?? "") || part.includes("..")) return folderReason;
  }
  // The folder under a pattern or a variable: ~/.pi/agent/w*, ~/.pi/agent/$X.
  return new RegExp(`${agent}\\}?/[^\\s;|&<>()/]*[*?\\[{$]`).test(text) ? folderReason : undefined;
}
