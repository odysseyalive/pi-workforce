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
import { atomicWriteJson, readJsonFile, utcNow } from "./state.ts";

const APPROVALS_NAME = "approved-hooks.json";

export type HookDecision = "yes" | "no";

interface ApprovalFile {
  version: 1;
  projects: Record<string, { sha256: string; decision: HookDecision; date: string }>;
}

function approvalsPath(): string {
  return join(agentDir(), "workforce", APPROVALS_NAME);
}

function projectKey(cwd: string): string {
  try { return realpathSync(cwd); }
  catch { return resolve(cwd); }
}

function load(): ApprovalFile["projects"] {
  try {
    const projects = readJsonFile<ApprovalFile>(approvalsPath()).projects;
    return projects && typeof projects === "object" && !Array.isArray(projects) ? projects : {};
  } catch {
    return {};
  }
}

/** The user's answer for exactly this manifest, or undefined when there is none. */
export function hookDecision(cwd: string, sha256: string): HookDecision | undefined {
  const entry = load()[projectKey(cwd)];
  if (entry?.sha256 !== sha256) return undefined;
  return entry.decision === "yes" || entry.decision === "no" ? entry.decision : undefined;
}

export function storeHookDecision(cwd: string, sha256: string, decision: HookDecision): void {
  atomicWriteJson(approvalsPath(), {
    version: 1, projects: { ...load(), [projectKey(cwd)]: { sha256, decision, date: utcNow() } },
  } satisfies ApprovalFile);
}

/** The command the user types to approve, for a message. */
export function approveCommand(cwd: string): string {
  const installed = join(agentDir(), "workforce", "bin", "pwf");
  return `${existsSync(installed) ? installed : "pwf"} convert --approve-hooks --project ${cwd}`;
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
  const agent = `(?:${[agentDir(), projectKey(agentDir())].map((dir) => dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")}|\\.pi/agent|${AGENT_DIR_VARIABLE})`;
  if (!new RegExp(agent).test(text)) return undefined;
  const folderReason = "the workforce folder of the agent holds the user's approvals; a shell command may only use its bin, references, agents, audit, data and skills";
  for (const [, part] of text.matchAll(/(?<!\.pi\/)(?:(?<=\/)workforce|\bworkforce(?=\/))(?:\/([^\s;|&<>()]*))?/g)) {
    if (!OPEN_PARTS.test(part ?? "") || part.includes("..")) return folderReason;
  }
  // The folder under a pattern or a variable: ~/.pi/agent/w*, ~/.pi/agent/$X.
  return new RegExp(`${agent}\\}?/[^\\s;|&<>()/]*[*?\\[{$]`).test(text) ? folderReason : undefined;
}
