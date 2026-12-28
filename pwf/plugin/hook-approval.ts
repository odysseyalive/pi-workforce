/** The user's yes or no to the hook commands of a project (approved-hooks.json).
 *
 * The file lies in the Pi agent folder, outside every project: a cloned project cannot bring its
 * own approval. An entry holds for the exact bytes of .pi/workforce/claude-hooks.json. `pwf
 * convert` writes the same file (pwf/bin/hook_approvals.py).
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./config.ts";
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

/** `pwf convert --approve-hooks` in a shell command, abbreviated or quoted too. The command
 * itself also refuses to run inside Pi. */
export function approvalBashReason(command: string): string | undefined {
  const text = command.replace(/["'\\]/g, "");
  return /convert/.test(text) && /--appr/.test(text) ? APPROVAL_REASON : undefined;
}
