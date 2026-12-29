/** The user's yes or no to the hook commands and to the model choices of a project
 * (approved-hooks.json).
 *
 * The file lies in the Pi agent folder, outside every project: a cloned project cannot bring its
 * own approval. A hook entry holds for the exact bytes of .pi/workforce/claude-hooks.json, a model
 * entry for the choices themselves (model-modes.ts). `pwf convert` writes the same file
 * (pwf/bin/hook_approvals.py).
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./config.ts";
import { realPath } from "./dispatch-guard.ts";
import { shellQuote } from "./guards.ts";
import { atomicWriteJson, readJsonFile, utcNow, withFileLock } from "./state.ts";

const APPROVALS_NAME = "approved-hooks.json";

export type HookDecision = "yes" | "no";
type Answers = Record<string, { sha256: string; decision: HookDecision; date: string }>;

/** What a project is known to have: its deny rules as written and a key for each hook. When one
 * of them is gone, somebody took a guard away. */
export interface GuardRecord {
  deny: string[];
  hooks: string[];
}

interface ApprovalFile {
  version: 1;
  projects: Answers;
  /** `logins`: what the project's agents would use when the user answered. 1.3.1 does not write it. */
  models: Record<string, Answers[string] & { logins?: string[] }>;
  /** `givenUp`: the user said that the project goes on without them. */
  guards: Record<string, Partial<GuardRecord> & { date: string; givenUp?: boolean }>;
}

function approvalsPath(root = agentDir()): string {
  return join(root, "workforce", APPROVALS_NAME);
}

function projectKey(cwd: string): string {
  try { return realpathSync(cwd); }
  catch { return resolve(cwd); }
}

function load(root?: string): ApprovalFile {
  const table = (value: unknown): any => value && typeof value === "object" && !Array.isArray(value) ? value : {};
  let file: any = {};
  try { file = readJsonFile<ApprovalFile>(approvalsPath(root)); }
  catch { /* no answer yet */ }
  return { version: 1, projects: table(file?.projects), models: table(file?.models), guards: table(file?.guards) };
}

/** Change the file while no other Pi and no `pwf convert` does. */
function change(operation: (file: ApprovalFile) => void, root?: string): void {
  withFileLock(`${approvalsPath(root)}.lock`, "approvals", () => {
    const file = load(root);
    operation(file);
    atomicWriteJson(approvalsPath(root), file);
  });
}

function decisionIn(answers: Answers, cwd: string, sha256: string): HookDecision | undefined {
  const entry = answers[projectKey(cwd)];
  if (entry?.sha256 !== sha256) return undefined;
  return entry.decision === "yes" || entry.decision === "no" ? entry.decision : undefined;
}

/** The user's answer for exactly this manifest, or undefined when there is none. */
export function hookDecision(cwd: string, sha256: string): HookDecision | undefined {
  return decisionIn(load().projects, cwd, sha256);
}

/** The user's answer for exactly these model choices of the project, and the logins it was given for. */
export function modelDecision(cwd: string, sha256: string, root?: string): { decision: HookDecision; logins?: string[] } | undefined {
  const { models } = load(root);
  const decision = decisionIn(models, cwd, sha256);
  const logins = models[projectKey(cwd)]?.logins;
  return decision && { decision, ...(Array.isArray(logins) ? { logins: logins.map(String) } : {}) };
}

export function storeModelDecision(cwd: string, sha256: string, decision: HookDecision, logins: string[], root?: string): void {
  change((file) => { file.models[projectKey(cwd)] = { sha256, decision, logins, date: utcNow() }; }, root);
}

/** The record of the user's own settings was gone, and there is a new one: their yes to a project was
 * given beside the old one, so each project asks once more. */
export function forgetModelLogins(root?: string): void {
  if (!Object.values(load(root).models).some((entry) => entry?.logins)) return;
  change((file) => { for (const entry of Object.values(file.models)) delete entry?.logins; }, root);
}

/** Store the user's answer. A yes also records what guards the project has from now on, a no
 * gives them up. */
export function storeHookDecision(cwd: string, sha256: string, decision: HookDecision, guards?: GuardRecord): void {
  const key = projectKey(cwd);
  change((file) => {
    file.projects[key] = { sha256, decision, date: utcNow() };
    if (decision === "no") file.guards[key] = { date: utcNow(), givenUp: true };
    else if (guards) file.guards[key] = { ...guards, date: utcNow() };
  });
}

export function storeGuards(cwd: string, guards: GuardRecord): void {
  change((file) => { file.guards[projectKey(cwd)] = { ...guards, date: utcNow() }; });
}

/** Drop all that is known about this folder, as if no list had ever been here. */
export function forgetProject(cwd: string): void {
  const key = projectKey(cwd);
  change((file) => { delete file.projects[key]; delete file.guards[key]; });
}

/** The guards this project is known to have; "given up" when the user said so. */
export function recordedGuards(cwd: string): GuardRecord | "given up" | undefined {
  const entry = load().guards[projectKey(cwd)];
  if (!entry || typeof entry !== "object") return undefined;
  if (entry.givenUp) return "given up";
  const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  return { deny: texts(entry.deny), hooks: texts(entry.hooks) };
}

/** The installed `pwf`, for a message and for the check of a command. */
export function pwfPath(): string {
  return join(agentDir(), "workforce", "bin", "pwf");
}

/** A `pwf convert` command to type, for a message. */
export function approveCommand(cwd: string, option = "--approve-hooks"): string {
  const program = existsSync(pwfPath()) ? pwfPath() : "pwf";
  return `${/^[\w./-]+$/.test(program) ? program : shellQuote(program)} convert ${option} --project ${shellQuote(cwd)}`;
}

export const APPROVAL_REASON = "only the user decides which hooks and models of a project run";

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
