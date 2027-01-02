/** Model modes: single inherited session model (default), the opt-in Anthropic agent map, or multi:
 * one model each for coding, for design and web UI, and for general work, picked by the user.
 *
 * A project can bring choices of its own (.pi/workforce/model-modes.json), and a cloned one can
 * bring anybody's. They count only when the user agreed to exactly these on this computer
 * (approved-hooks.json, hook-approval.ts); until then they are in `ignored` and change nothing.
 * The picks of multi mode come only from the user's own file: a project can choose the mode, and
 * nothing else in its file counts then.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { acceptedSettings, acceptSettings, changeSettings, readRecord, type WaitingSettings } from "./accepted-models.ts";
import { WORK_KINDS, type AgentDefinition, type BrokenHandbook, type WorkKind } from "./agents.ts";
import { agentDir, ownPath } from "./config.ts";
import { modelDecision, storeModelDecision } from "./hook-approval.ts";
import { notStarted } from "./child-model.ts";
import { listRows, MAX_LIST_ROWS, visible } from "./hooks.ts";
import { extensionLogin } from "./login-extension.ts";
import { screenText } from "./short-text.ts";
import { assertNoLinkedFolder, linkedFolder, sha256, utcNow } from "./state.ts";

export type ModelMode = "single" | "anthropic" | "multi";
export type ModelModeSource = "default" | "user" | "project";
export type ModelProviderSource = "data" | "user" | "project";
export type ModelModeScope = "all" | "project";

export const SESSION_CHOICE = "session";
export const MODEL_MODE_FILE = "model-modes.json";
export const AGENT_MODELS_FILE = "agent-models.json";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** One-line billing notice, shown only when the effective Anthropic-mode provider is anthropic. */
export const BILLING_LINE =
  "Billing: with a Claude subscription login, Pi's use is billed per token as extra usage, " +
  "not from your plan limits (https://claude.ai/settings/usage). An API key is billed per token as well.";

export interface AgentModelRow {
  model?: string;
  thinking?: string;
}

export interface ModelPick {
  provider: string;
  model: string;
}
export type ModelPicks = Record<WorkKind, ModelPick>;
/** An agent as its handbook names it. */
export type AgentRef = Pick<AgentDefinition, "name" | "work">;

export const WORK_LABELS: Record<WorkKind, string> = { coding: "Coding", design: "Design and web UI", general: "General work" };

export interface ModelModesOverride {
  version?: number;
  mode?: ModelMode;
  provider?: string;
  agents?: Record<string, AgentModelRow>;
  /** Set but undefined when the file has picks that are not complete: they count as none. */
  picks?: ModelPicks;
}

export interface AgentModelBase {
  version: number;
  defaultMode: ModelMode;
  provider: string;
  defaultAgent: { model: string; thinking: string };
  agents: Record<string, { model: string; thinking: string }>;
  work: Record<string, WorkKind | "session">;
}

export interface ModelModesResolution {
  mode: ModelMode;
  modeSource: ModelModeSource;
  provider: string;
  providerSource: ModelProviderSource;
  agents: Record<string, { model: string; thinking: string }>;
  defaultAgent: { model: string; thinking: string };
  agentRowPaths: Record<string, string>;
  /** Multi mode: which pick the default agents run on, and the user's picks. */
  work: Record<string, WorkKind | "session">;
  picks?: ModelPicks;
  dataPath: string;
  userPath: string;
  projectPath: string;
  userOverride: ModelModesOverride;
  projectOverride: ModelModesOverride;
  /** The project's choices that are not in effect, because the user has not agreed to them, or
   * because it says multi mode and the user has no picks (`unpicked`: nothing to agree to yet). */
  ignored?: { sha256: string; refused: boolean; unpicked?: boolean; wanted: ModelModesResolution;
    /** The user agreed to these choices, but for these logins and not for the ones of `wanted`. Empty:
     * the answer is from 1.3.1, which did not keep them, or the record of their own settings is gone. */
    earlier?: string[] };
  /** The user's own file says something else than they agreed to (accepted-models.ts), so it is not
   * used. `wanted`: what a yes to it would turn on here, `matters`: agents would start on something
   * else then. */
  waiting?: WaitingSettings & { wanted: ModelModesResolution; matters: boolean };
}

export interface ResolvedModelChoice {
  mode: ModelMode;
  agent: string;
  model: string;
  thinking: string;
  provider?: string;
  providerModelId?: string;
  usesSessionModel: boolean;
  usesSessionThinking: boolean;
  usesSession: boolean;
  mapped: boolean;
  /** Multi mode: the pick this is. */
  work?: WorkKind;
}

export interface ModelValidationProblem {
  kind: "provider" | "login" | "model" | "models" | "pick" | "picks";
  provider: string;
  model?: string;
  agents: string[];
  message: string;
  file?: string;
  loginMissing?: string;
  suggestedProvider?: string;
}

export interface ModelRegistryLike {
  find?: (provider: string, modelId: string) => any;
  hasConfiguredAuth?: (model: any) => boolean;
  getProvider?: (id: string) => any;
  getProviderAuth?: (id: string) => any;
  getProviderAuthStatus?: (id: string) => any;
  getAvailable?: () => any;
  getAllModels?: () => any;
  getAllAvailable?: () => any;
  getModels?: (...args: any[]) => any;
  listModels?: (...args: any[]) => any;
  getProviders?: () => any;
  getRegisteredNativeProvider?: (id: string) => any;
  getRegisteredProviderConfig?: (id: string) => any;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validThinking(value: string): boolean {
  return value === SESSION_CHOICE || (THINKING_LEVELS as readonly string[]).includes(value);
}

function parseMode(value: unknown, where: string): ModelMode {
  if (value === "single" || value === "anthropic" || value === "multi") return value;
  throw new Error(`${where}: mode must be "single", "anthropic" or "multi"`);
}

function parseProvider(value: unknown, where: string): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  throw new Error(`${where}: provider must be a non-empty string`);
}

function parseAgentRow(value: unknown, where: string, requireBoth: boolean): { model?: string; thinking?: string } {
  if (!isRecord(value)) throw new Error(`${where}: agent row must be an object`);
  const row: { model?: string; thinking?: string } = {};
  if (value.model !== undefined) {
    if (typeof value.model !== "string" || !value.model.trim()) {
      throw new Error(`${where}: model must be a non-empty string`);
    }
    row.model = value.model.trim();
  }
  if (value.thinking !== undefined) {
    if (typeof value.thinking !== "string" || !validThinking(value.thinking.trim())) {
      throw new Error(`${where}: thinking must be one of ${THINKING_LEVELS.join(", ")} or session`);
    }
    row.thinking = value.thinking.trim();
  }
  if (requireBoth && (!row.model || !row.thinking)) {
    throw new Error(`${where}: base map row requires model and thinking`);
  }
  return row;
}

function parseAgentsMap(value: unknown, where: string, requireBoth: boolean): Record<string, { model?: string; thinking?: string }> {
  if (!isRecord(value)) throw new Error(`${where}: agents must be an object`);
  const rows: Record<string, { model?: string; thinking?: string }> = Object.create(null); // looked up by names from handbooks
  for (const [name, row] of Object.entries(value)) {
    if (!name.trim()) throw new Error(`${where}: agent name must not be empty`);
    rows[name.trim()] = parseAgentRow(row, `${where}: agents.${name}`, requireBoth);
  }
  return rows;
}

function parseWork(value: unknown, where: string): Record<string, WorkKind | "session"> {
  if (!isRecord(value)) throw new Error(`${where}: work must be an object`);
  const work: Record<string, WorkKind | "session"> = Object.create(null);
  for (const kind of [...WORK_KINDS, SESSION_CHOICE] as const) {
    for (const name of Array.isArray(value[kind]) ? value[kind] : []) work[String(name)] = kind;
  }
  return work;
}

/** The three picks, or undefined when one is missing or broken: /model-mode multi then asks again. */
function parsePicks(value: unknown): ModelPicks | undefined {
  const text = (word: unknown): string => typeof word === "string" ? word.trim() : "";
  const picks = WORK_KINDS.map((kind) => {
    const pick = isRecord(value) && isRecord(value[kind]) ? value[kind] : {};
    return [kind, { provider: text(pick.provider), model: text(pick.model) }] as const;
  });
  return picks.every(([, pick]) => pick.provider && pick.model) ? Object.fromEntries(picks) as ModelPicks : undefined;
}

function parseBase(value: unknown, path: string): AgentModelBase {
  if (!isRecord(value)) throw new Error(`agent model map ${path}: expected a JSON object`);
  const version = value.version === undefined ? 1 : Number(value.version);
  if (version !== 1) throw new Error(`agent model map ${path}: unsupported version ${value.version}`);
  const defaultMode = parseMode(value.defaultMode ?? "single", `agent model map ${path}`);
  const provider = parseProvider(value.provider ?? "anthropic", `agent model map ${path}`);
  const defaultAgent = parseAgentRow(value.defaultAgent ?? { model: SESSION_CHOICE, thinking: SESSION_CHOICE },
    `agent model map ${path}: defaultAgent`, true) as { model: string; thinking: string };
  const agents = parseAgentsMap(value.agents ?? {}, `agent model map ${path}`, true) as Record<string, { model: string; thinking: string }>;
  const work = parseWork(value.work ?? {}, `agent model map ${path}`);
  return { version, defaultMode, provider, defaultAgent, agents, work };
}

export function parseOverrideObject(value: unknown, path: string): ModelModesOverride {
  if (!isRecord(value)) throw new Error(`model modes override ${path}: expected a JSON object`);
  const out: ModelModesOverride = {};
  if (value.version !== undefined) {
    const version = Number(value.version);
    if (version !== 1) throw new Error(`model modes override ${path}: unsupported version ${value.version}`);
    out.version = 1;
  }
  if (value.mode !== undefined) out.mode = parseMode(value.mode, `model modes override ${path}`);
  if (value.provider !== undefined) out.provider = parseProvider(value.provider, `model modes override ${path}`);
  if (value.agents !== undefined) {
    out.agents = parseAgentsMap(value.agents, `model modes override ${path}`, false) as Record<string, AgentModelRow>;
  }
  if (value.picks !== undefined) out.picks = parsePicks(value.picks);
  return out;
}

function readJson(path: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} ${path} is unreadable: ${reason}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} ${path} is not valid JSON: ${reason}`);
  }
}

export function readOverrideRaw(path: string): { raw: Record<string, any>; override: ModelModesOverride } {
  if (!existsSync(path)) return { raw: {}, override: {} };
  const raw = readJson(path, "model modes override");
  const override = parseOverrideObject(raw, path);
  return { raw: isRecord(raw) ? raw : {}, override };
}

function readOverride(path: string): ModelModesOverride {
  return readOverrideRaw(path).override;
}

export function writeOverrideRaw(path: string, value: Record<string, any>): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`refusing symlink override file: ${path}`);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    if (existsSync(temp)) {
      try { unlinkSync(temp); } catch { /* best effort cleanup */ }
    }
    throw error;
  }
}

export function modelModesPaths(cwd: string, agentRoot = agentDir()): { user: string; project: string } {
  return {
    user: join(agentRoot, "workforce", MODEL_MODE_FILE),
    project: join(resolve(cwd), ".pi", "workforce", MODEL_MODE_FILE),
  };
}

export function agentModelsDataPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PWF_AGENT_MODELS_FILE;
  return explicit ? resolve(explicit) : ownPath("data", AGENT_MODELS_FILE);
}

function mergeOverrides(base: AgentModelBase, user: ModelModesOverride, project: ModelModesOverride,
  paths: { user: string; project: string }, dataPath: string): Pick<ModelModesResolution,
  "mode" | "modeSource" | "provider" | "providerSource" | "agents" | "defaultAgent" | "agentRowPaths" | "work" | "picks"> {
  // In multi mode only the mode of a project counts, never a login, model or thinking level it names.
  if ((project.mode ?? user.mode ?? base.defaultMode) === "multi") project = { mode: project.mode };
  let mode = base.defaultMode;
  let modeSource: ModelModeSource = "default";
  let provider = base.provider;
  let providerSource: ModelProviderSource = "data";
  const agents: Record<string, { model: string; thinking: string }> = Object.create(null);
  const agentRowPaths: Record<string, string> = Object.create(null);
  for (const [name, row] of Object.entries(base.agents)) {
    agents[name] = { model: row.model, thinking: row.thinking };
    agentRowPaths[name] = dataPath;
  }
  for (const [scope, override] of [["user", user], ["project", project]] as Array<[ModelModeSource, ModelModesOverride]>) {
    if (override.mode !== undefined) { mode = override.mode; modeSource = scope; }
    if (override.provider !== undefined) { provider = override.provider; providerSource = scope as ModelProviderSource; }
    const overridePath = scope === "user" ? paths.user : paths.project;
    for (const [name, row] of Object.entries(override.agents ?? {})) {
      const previous = agents[name] ?? base.defaultAgent;
      agents[name] = {
        model: row.model ?? previous.model,
        thinking: row.thinking ?? previous.thinking,
      };
      if (row.model !== undefined || !agentRowPaths[name]) agentRowPaths[name] = overridePath;
    }
  }
  return { mode, modeSource, provider, providerSource, agents, defaultAgent: { ...base.defaultAgent }, agentRowPaths,
    work: base.work, picks: user.picks };
}

function loadBase(env: NodeJS.ProcessEnv): { base: AgentModelBase; dataPath: string } {
  const dataPath = agentModelsDataPath(env);
  if (!existsSync(dataPath)) {
    throw new Error(`agent model map ${dataPath} is missing; reinstall Pi Workforce or set PWF_AGENT_MODELS_FILE`);
  }
  const base = parseBase(readJson(dataPath, "agent model map"), dataPath);
  return { base, dataPath };
}

function buildResolution(cwd: string, agentRoot: string, env: NodeJS.ProcessEnv,
  userOverride?: ModelModesOverride, projectOverride?: ModelModesOverride): ModelModesResolution {
  const paths = modelModesPaths(cwd, agentRoot);
  const { base, dataPath } = loadBase(env);
  const { user, waiting } = userOverride ? { user: userOverride } : acceptedSettings(agentRoot, base);
  const project = projectOverride ?? readOverride(paths.project);
  const withProject = (settings: ModelModesOverride, anyLogin = false): ModelModesResolution => agreedResolution(cwd, agentRoot,
    assembleResolution(base, settings, project, paths, dataPath), assembleResolution(base, settings, {}, paths, dataPath), anyLogin);
  const resolution = withProject(user);
  if (!waiting) return resolution;
  const wanted = withProject(waiting.asked, true);
  return { ...resolution, waiting: { ...waiting, wanted, matters: changedAgents(wanted, resolution).length > 0 } };
}

/** `wanted` with the project's choices when they count, else `own`, the user's settings alone. With
 * `anyLogin` a yes counts that was given for another login. */
function agreedResolution(cwd: string, agentRoot: string, wanted: ModelModesResolution,
  own: ModelModesResolution, anyLogin: boolean): ModelModesResolution {
  const key = projectChoiceKey(wanted.projectOverride);
  if (wanted.mode === "multi" && own.mode !== "multi" && !wanted.picks) {
    return { ...own, ignored: { sha256: key, refused: false, unpicked: true, wanted } };
  }
  if (!changedAgents(wanted, own).length) return wanted;
  const { counts, refused, earlier } = projectAnswer(cwd, agentRoot, wanted);
  return counts || anyLogin && earlier ? wanted : { ...own, ignored: { sha256: key, refused, wanted, ...(earlier && { earlier }) } };
}

/** The logins that agents start on by the map or the picks. */
function agentLogins({ mode, provider, picks }: ModelModesResolution): string[] {
  return mode === "anthropic" ? [provider] : mode === "multi" ? [...new Set(WORK_KINDS.flatMap((kind) => picks?.[kind].provider ?? []))] : [];
}

/** The user's answer to the choices of the project in `wanted`. The login can come from their own
 * settings, so a yes counts only for the logins that the question showed; and so can rows, so it counts
 * only while there is a record of those settings. */
function projectAnswer(cwd: string, agentRoot: string, wanted: ModelModesResolution): { counts: boolean; refused: boolean; earlier?: string[] } {
  const answer = modelDecision(cwd, projectChoiceKey(wanted.projectOverride), agentRoot);
  const agreed = answer?.decision === "yes";
  const recorded = agreed && readRecord(agentRoot).found;
  const counts = recorded && agentLogins(wanted).every((login) => answer.logins?.includes(login));
  return { counts, refused: answer?.decision === "no", ...(agreed && !counts ? { earlier: recorded && answer.logins || [] } : {}) };
}

/** Keep the user's answer to the choices of the project, with the logins that they were shown; in
 * single mode with the one that anthropic mode would use. A yes needs a record beside it, and when the
 * user's own settings are empty nothing else writes one. */
export function storeProjectAnswer(cwd: string, agentRoot: string, wanted: ModelModesResolution, yes: boolean): void {
  if (yes && !readRecord(agentRoot).found) acceptSettings(agentRoot, modelMapBase(), {});
  storeModelDecision(cwd, projectChoiceKey(wanted.projectOverride), yes ? "yes" : "no",
    agentLogins({ ...wanted, mode: wanted.mode === "multi" ? "multi" : "anthropic" }), agentRoot);
}

/** After a yes to settings that waited: the question showed what the agents of this project start on
 * by them, so it renews an earlier yes to the project. */
export function renewProjectAnswer(cwd: string, agentRoot: string, wanted: ModelModesResolution): void {
  if (!wanted.ignored && projectAnswer(cwd, agentRoot, wanted).earlier) storeProjectAnswer(cwd, agentRoot, wanted, true);
}

/** What the user agrees to: mode, provider and the rows as the project writes them, and for multi
 * the mode alone, as nothing else counts. The rest of the file, and what the shipped map or the
 * user's own settings make of it, is not part of it. */
function projectChoiceKey(project: ModelModesOverride): string {
  if (project.mode === "multi") project = { mode: "multi" };
  const rows = Object.entries(project.agents ?? {}).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([name, row]) => [name, row.model ?? null, row.thinking ?? null]);
  return sha256(JSON.stringify([project.mode ?? null, project.provider ?? null, rows]));
}

/** The agents that start on another model or thinking level; "*" stands for those without a row. */
function changedAgents(a: ModelModesResolution, b: ModelModesResolution): string[] {
  const start = (resolution: ModelModesResolution, name: string): string => {
    const choice = resolveAgentModelChoice(resolution, name, SESSION_CHOICE, SESSION_CHOICE);
    return `${choice.model} ${choice.thinking}`;
  };
  return [...new Set([...Object.keys(a.agents), ...Object.keys(b.agents), "*"])].filter((name) => start(a, name) !== start(b, name));
}

/** Whether settings that wait are too much for a question in the window. */
export function tooLongToAsk(cwd: string, { waiting, userOverride }: ModelModesResolution): boolean {
  return Boolean(waiting && settingsQuestion(cwd, userOverride, waiting.asked, { first: waiting.first }).tooLong);
}

/** The lists of a question about other settings of the user, each under its own line. */
export function changeLines({ changes, dormant, stays, first }: ModelConsentQuestion): string[] {
  if (first) return changes ?? [];
  const parts: Array<[string, string[] | undefined]> = [["This changes:", changes],
    ["This changes only for a mode that is off now:", dormant], ["Stays as it is:", stays]];
  return parts.flatMap(([title, lines]) => lines?.length ? [title, ...lines.map((line) => `  ${line}`)] : []);
}

/** Why no command changes anything but to single while the user's settings wait for their answer. */
export function questionFirst(cwd: string, resolution: ModelModesResolution): string | undefined {
  if (!resolution.waiting) return undefined;
  const reason = tooLongToAsk(cwd, resolution) ? waitingLine(cwd, resolution, true)
    : "Your settings file says something else than you agreed to, and that question comes first: Pi asks it in its window, again with each command.";
  return `${reason}\nNothing changed; the mode is still ${resolution.mode}.`;
}

/** The one line for the user's own settings that wait for their yes. With `all` also when they have
 * no effect in the mode that is on. */
export function waitingLine(cwd: string, resolution: ModelModesResolution, all = false): string | undefined {
  const { waiting, mode: now, userPath } = resolution;
  if (!waiting || !waiting.matters && !all) return undefined;
  if (tooLongToAsk(cwd, resolution)) {
    return `Your settings file says something else than you agreed to, in more rows than Pi can show in a question, so it is not used: ${userPath}. ` +
      "Take rows out of it, or type /model-mode single.";
  }
  if (!waiting.matters) {
    return "Your settings file also holds a change that waits for your yes. It has no effect in the mode that is on; " +
      "Pi asks you about it at /model-mode anthropic, multi or provider.";
  }
  return `Your settings for the agents' models ${waiting.first ? "wait for your first yes" : "were changed, and the change waits for your yes"}. ` +
    `Until then your agents run ${now === "single" ? "on your session's model" : `in ${now} mode, as you agreed to before`}. ` +
    "Pi asks you about it in its window, once in a session.";
}

/** The one line for a project whose choices are not in effect, or not all of them. */
export function projectChoiceLine({ mode, ignored, waiting, projectOverride }: ModelModesResolution): string | undefined {
  if (ignored && waiting && !waiting.wanted.ignored) return undefined; // agreed to, and waits for the user's own settings
  if (ignored) return ignoredChoiceLine(ignored);
  return mode === "multi" && (projectOverride.provider || projectOverride.agents || "picks" in projectOverride)
    ? "This project's file names models. In multi mode they are not used: only your own picks count." : undefined;
}

function ignoredChoiceLine({ refused, unpicked, wanted, earlier }: NonNullable<ModelModesResolution["ignored"]>): string {
  if (unpicked) {
    return "This project uses multi mode, and you have not picked your models for it: your agents run as your own settings say. " +
      "To pick them, type /model-mode multi --project in Pi's window.";
  }
  const why = (them: string): string => refused ? "you said not now" : !earlier ? `you have not agreed to ${them}`
    : earlier.length ? `you agreed to ${them} for your ${earlier.map((login) => shown(login)).join(" and ")} login, and it would be another one now`
      : `Workforce has no full record of your yes to ${them}`;
  if (wanted.mode === "multi") {
    return `This project uses multi mode for your agents. It is not used, because ${why("it")}: ` +
      "your agents run as your own settings say. To agree, type /model-mode multi --project in Pi's window.";
  }
  return `This project chooses models for your agents. They are not used, because ${why("them")}: ` +
    `your agents run as your own settings say. To agree, type ${scopedModeCommand(wanted.mode, "project")} in Pi's window.`;
}

/** Whatever stands out as no plain name is quoted, so that a name cannot pass for a line of ours. */
function shown(word: string, plain = /^[\w./:@+-]+$/): string {
  return plain.test(word) ? word : visible(JSON.stringify(word));
}

/** The names of the agents that run on each pick: the default ones and those with a handbook here. */
export function agentsByWork(resolution: ModelModesResolution, agents: AgentRef[]): Record<WorkKind | "session", string[]> {
  const names: Record<WorkKind | "session", string[]> = { coding: [], design: [], general: [], session: [] };
  for (const [name, kind] of Object.entries(resolution.work)) names[kind].push(name);
  for (const { name, work } of agents) if (!resolution.work[name]) names[work ?? "general"].push(shown(name, /^[\w.-]+$/));
  return names;
}

export function pickText(pick: ModelPick): string {
  return `${shown(pick.model)} through your ${shown(pick.provider)} login`;
}

/** One line for each handbook that keeps its agent out of the lists. */
export function brokenHandbookLines(cwd: string, broken: BrokenHandbook[]): string[] {
  return broken.map(({ file, reason }) =>
    `Handbook not read, so its agent is not listed: ${shown(file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file)} (${visible(screenText(reason))})`);
}

/** The picks, one line each, with the agents that run on them. */
function pickLines(resolution: ModelModesResolution, agents: AgentRef[]): string[] {
  const names = agentsByWork(resolution, agents);
  return [
    ...WORK_KINDS.map((kind) => `${WORK_LABELS[kind]}: ${pickText(resolution.picks![kind])}, for ${names[kind].join(", ") || "no agent"}`),
    ...(names.session.length ? [`Your session's model: ${names.session.join(", ")}`] : []),
  ];
}

function pickBilling({ picks }: ModelModesResolution): string[] {
  return billingLinesForProviders(WORK_KINDS.map((kind) => shown(picks![kind].provider)));
}

/** What the project's choices make of the agents, for the question and for status: one line for
 * the agents with the same model, thinking level and login, and who bills it. */
export async function describeProjectChoice(wanted: ModelModesResolution, own: ModelModesResolution, sessionModel: string,
  registry?: ModelRegistryLike, agents: AgentRef[] = []): Promise<{ lines: string[]; billing: string[] }> {
  if (wanted.mode === "multi") return { lines: pickLines(wanted, agents), billing: pickBilling(wanted) };
  const names = wanted.mode === "single" ? ["*"]
    : [...new Set([...changedAgents(wanted, own), ...Object.keys(wanted.projectOverride.agents ?? {})])];
  const plan = await buildProviderModelPlan(wanted, wanted.provider, await createRegistryContext(registry), { allowNoRegistry: true });
  const groups = new Map<string, string[]>();
  const providers: string[] = [];
  for (const name of names) {
    const choice = withPlan(resolveAgentModelChoice(wanted, name, sessionModel, ""), plan);
    const provider = shown(choice.provider ?? "");
    const model = choice.usesSessionModel ? `your session's model (${shown(sessionModel)})` : shown(choice.providerModelId!);
    const text = `${model} through your ${provider} login, ${choice.usesSessionThinking ? "your session's thinking level" : `thinking ${choice.thinking}`}`;
    const label = name !== "*" ? shown(name, /^[\w.-]+$/) : names.length > 1 ? "every other agent" : "every agent";
    groups.set(text, [...(groups.get(text) ?? []), label]);
    providers.push(provider);
  }
  return { lines: [...groups].map(([text, agents]) => `${agents.join(", ")}: ${text}`), billing: billingLinesForProviders(providers) };
}

export function loadModelModes(input: string | { cwd: string; agentDir?: string; env?: NodeJS.ProcessEnv }): ModelModesResolution {
  const cwd = typeof input === "string" ? input : input.cwd;
  const agentRoot = typeof input === "string" ? agentDir() : (input.agentDir ?? agentDir());
  const env = typeof input === "string" ? process.env : (input.env ?? process.env);
  return buildResolution(cwd, agentRoot, env);
}

function providerFromSession(sessionModel: string): string | undefined {
  const slash = String(sessionModel ?? "").indexOf("/");
  return slash > 0 ? sessionModel.slice(0, slash) : undefined;
}

function plainChoice(provider: string, modelId: string): { provider: string; modelId: string; full: string } {
  return { provider, modelId, full: `${provider}/${modelId}` };
}

/** Sync resolver: row models are plain ids under resolution.provider, even when the id contains a slash.
 * `work` is what the agent's handbook says; the table of the default agents wins over it. */
export function resolveAgentModelChoice(resolution: ModelModesResolution, agentName: string,
  sessionModel: string, sessionThinking: string, work?: WorkKind): ResolvedModelChoice {
  const session = String(sessionModel ?? "");
  const thinkingSession = String(sessionThinking ?? "");
  if (resolution.mode === "single") {
    return {
      mode: "single", agent: agentName, model: session, thinking: thinkingSession,
      provider: providerFromSession(session), usesSessionModel: true, usesSessionThinking: true,
      usesSession: true, mapped: false,
    };
  }
  const row = resolution.agents[agentName] ?? resolution.defaultAgent;
  const multi = resolution.mode === "multi";
  const kind = resolution.work[agentName] ?? work ?? "general";
  const usesSessionModel = multi ? kind === SESSION_CHOICE : row.model === SESSION_CHOICE;
  const usesSessionThinking = row.thinking === SESSION_CHOICE;
  if (multi && kind !== SESSION_CHOICE) {
    const pick = resolution.picks?.[kind];
    return {
      mode: "multi", agent: agentName, work: kind,
      model: pick ? `${pick.provider}/${pick.model}` : "",
      thinking: usesSessionThinking ? thinkingSession : row.thinking,
      provider: pick?.provider, providerModelId: pick?.model,
      usesSessionModel, usesSessionThinking, usesSession: false, mapped: true,
    };
  }
  if (usesSessionModel) {
    return {
      mode: resolution.mode, agent: agentName,
      model: session,
      thinking: usesSessionThinking ? thinkingSession : row.thinking,
      provider: providerFromSession(session),
      usesSessionModel: true, usesSessionThinking, usesSession: usesSessionModel && usesSessionThinking,
      mapped: Boolean(resolution.agents[agentName]),
    };
  }
  const chosen = plainChoice(resolution.provider, row.model);
  return {
    mode: "anthropic", agent: agentName,
    model: chosen.full,
    thinking: usesSessionThinking ? thinkingSession : row.thinking,
    provider: chosen.provider,
    providerModelId: chosen.modelId,
    usesSessionModel: false, usesSessionThinking, usesSession: false,
    mapped: true,
  };
}

export interface MappedModelRow {
  provider: string;
  modelId: string;
  agents: string[];
}

export function collectMappedModelRows(resolution: ModelModesResolution): MappedModelRow[] {
  const rows = new Map<string, MappedModelRow>();
  const sourceRows: Array<[string, { model: string; thinking: string }]> = Object.entries(resolution.agents);
  if (resolution.defaultAgent.model !== SESSION_CHOICE) sourceRows.push(["*", resolution.defaultAgent]);
  for (const [agent, row] of sourceRows) {
    if (row.model === SESSION_CHOICE) continue;
    const chosen = plainChoice(resolution.provider, row.model);
    const key = `${chosen.provider}/${chosen.modelId}`;
    const existing = rows.get(key);
    if (existing) {
      if (!existing.agents.includes(agent)) existing.agents.push(agent);
    } else {
      rows.set(key, { provider: chosen.provider, modelId: chosen.modelId, agents: [agent] });
    }
  }
  return [...rows.values()];
}

function registryFind(registry: ModelRegistryLike | undefined, provider: string, modelId: string): any | undefined {
  if (!registry || typeof registry.find !== "function") return undefined;
  try { return registry.find(provider, modelId); } catch { return undefined; }
}

async function providerExists(registry: ModelRegistryLike | undefined, provider: string): Promise<boolean | undefined> {
  if (!registry || typeof registry.getProvider !== "function") return undefined;
  try { return Boolean(await registry.getProvider(provider)); } catch { return false; }
}

async function providerAuthState(registry: ModelRegistryLike | undefined, provider: string): Promise<boolean | undefined> {
  if (!registry) return undefined;
  if (typeof registry.getProviderAuthStatus === "function") {
    try {
      const status = await registry.getProviderAuthStatus(provider);
      if (typeof status === "boolean") return status;
      if (isRecord(status) && typeof status.configured === "boolean") return status.configured;
    } catch { /* fall through to getProviderAuth/models */ }
  }
  if (typeof registry.getProviderAuth === "function") {
    try {
      const auth = await registry.getProviderAuth(provider);
      if (typeof auth === "boolean") return auth;
      if (typeof auth === "string") return auth.trim().length > 0;
      if (isRecord(auth)) {
        if (typeof auth.configured === "boolean") return auth.configured;
        const values = Object.values(auth);
        return values.some((value) => {
          if (value === undefined || value === null || value === "") return false;
          if (isRecord(value)) return Object.keys(value).length > 0;
          return true;
        });
      }
      return Boolean(auth);
    } catch { /* fall through to model auth */ }
  }
  return undefined;
}

function modelAuthState(registry: ModelRegistryLike | undefined, model: any): boolean | undefined {
  if (!registry || typeof registry.hasConfiguredAuth !== "function") return undefined;
  try { return Boolean(registry.hasConfiguredAuth(model)); } catch { return undefined; }
}

interface RegistryModelEntry {
  provider: string;
  id: string;
  raw: any;
}

interface RegistryContext {
  registry?: ModelRegistryLike;
  catalog?: RegistryModelEntry[];
  catalogSource?: string;
  providers: string[];
  auth: Map<string, boolean | undefined>;
}

function extractArray(value: unknown): any[] | undefined {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return undefined;
  if (Array.isArray(value.data)) return value.data;
  if (Array.isArray(value.models)) return value.models;
  if (Array.isArray(value.providers)) return value.providers;
  if (isRecord(value.data)) {
    if (Array.isArray(value.data.models)) return value.data.models;
    if (Array.isArray(value.data.data)) return value.data.data;
    if (Array.isArray(value.data.providers)) return value.data.providers;
  }
  if (value instanceof Map) return [...value.values()];
  return undefined;
}

function normalizeRegistryModel(value: any, fallbackProvider?: string): RegistryModelEntry | undefined {
  if (typeof value === "string") {
    return { provider: fallbackProvider ?? "", id: value, raw: { id: value, provider: fallbackProvider } };
  }
  if (!isRecord(value)) return undefined;
  const type = value.type;
  if (typeof type === "string" && ["image", "classifier", "embedding"].includes(type)) return undefined;
  let id = "";
  if (typeof value.id === "string") id = value.id;
  else if (typeof value.modelId === "string") id = value.modelId;
  else if (typeof value.model === "string") id = value.model;
  if (!id) return undefined;
  let provider = fallbackProvider ?? "";
  if (typeof value.provider === "string") provider = value.provider;
  else if (isRecord(value.provider) && typeof value.provider.id === "string") provider = value.provider.id;
  return { provider, id, raw: value };
}

async function callRegistryList(registry: ModelRegistryLike, method: string): Promise<any[] | undefined> {
  const fn = (registry as any)[method];
  if (typeof fn !== "function") return undefined;
  try {
    return extractArray(await fn.call(registry));
  } catch {
    return undefined;
  }
}

async function loadRegistryCatalog(registry: ModelRegistryLike): Promise<{ entries: RegistryModelEntry[]; source: string } | undefined> {
  for (const method of ["getAllModels", "getAvailable", "getAllAvailable", "getModels", "listModels"]) {
    const raw = await callRegistryList(registry, method);
    if (raw) {
      const entries: RegistryModelEntry[] = [];
      for (const value of raw) {
        const entry = normalizeRegistryModel(value);
        if (entry) entries.push(entry);
      }
      return { entries, source: method };
    }
  }
  try {
    const direct = extractArray((registry as any).models);
    if (direct) {
      const entries: RegistryModelEntry[] = [];
      for (const value of direct) {
        const entry = normalizeRegistryModel(value);
        if (entry) entries.push(entry);
      }
      return { entries, source: "models" };
    }
  } catch { /* ignore */ }
  return undefined;
}

async function loadRegistryProviders(registry: ModelRegistryLike): Promise<string[]> {
  const out: string[] = [];
  const fn = registry.getProviders;
  if (typeof fn !== "function") return out;
  try {
    const raw = extractArray(await fn.call(registry));
    for (const value of raw ?? []) {
      if (typeof value === "string" && value) out.push(value);
      else if (isRecord(value)) {
        const id = value.id ?? value.provider ?? value.name;
        if (typeof id === "string" && id) out.push(id);
      }
    }
  } catch { /* ignore */ }
  return out;
}

async function createRegistryContext(registry?: ModelRegistryLike): Promise<RegistryContext> {
  const context: RegistryContext = { registry, providers: [], auth: new Map() };
  if (!registry) return context;
  const catalog = await loadRegistryCatalog(registry);
  if (catalog) {
    context.catalog = catalog.entries;
    context.catalogSource = catalog.source;
  }
  const providers = new Set<string>();
  for (const entry of context.catalog ?? []) if (entry.provider) providers.add(entry.provider);
  for (const provider of await loadRegistryProviders(registry)) providers.add(provider);
  context.providers = [...providers].sort();
  return context;
}

async function contextProviderAuth(context: RegistryContext, provider: string): Promise<boolean | undefined> {
  if (context.auth.has(provider)) return context.auth.get(provider);
  let state = await providerAuthState(context.registry, provider);
  if (state === undefined && context.catalog
    && (context.catalogSource === "getAvailable" || context.catalogSource === "getAllAvailable")
    && context.catalog.some((entry) => entry.provider === provider)) {
    state = true;
  }
  if (state === undefined && context.catalog && context.registry && typeof context.registry.hasConfiguredAuth === "function") {
    const entries = context.catalog.filter((entry) => entry.provider === provider);
    let known = false;
    let any = false;
    for (const entry of entries) {
      const auth = modelAuthState(context.registry, entry.raw);
      if (auth !== undefined) {
        known = true;
        if (auth) any = true;
      }
    }
    if (known) state = any;
  }
  context.auth.set(provider, state);
  return state;
}

async function providerLoggedIn(context: RegistryContext, provider: string): Promise<boolean> {
  if (!context.registry) return false;
  const exists = await providerExists(context.registry, provider);
  if (exists === false) return false;
  const auth = await contextProviderAuth(context, provider);
  if (auth === true) return true;
  if (auth === false) return false;
  const entries = (context.catalog ?? []).filter((entry) => entry.provider === provider);
  for (const entry of entries) {
    if (modelAuthState(context.registry, entry.raw) === true) return true;
  }
  return false;
}

function isAliasModelId(id: string): boolean {
  return /:batch\b/i.test(id) || /-latest$/i.test(id);
}

function parseModelFamilyVersion(id: string): { family: string; version: string } | undefined {
  const text = String(id ?? "");
  const match = /(opus|sonnet|fable)(?:[^a-zA-Z0-9]*)(\d+(?:[._-]\d+)?)/i.exec(text);
  if (!match) return undefined;
  const family = match[1].toLowerCase();
  const version = match[2].split(/[._-]/).filter(Boolean).map((part) => String(Number(part))).join(".");
  if (!version) return undefined;
  return { family, version };
}

function canonicalModelLabel(modelId: string): string {
  const parsed = parseModelFamilyVersion(modelId);
  if (!parsed) return modelId;
  return `claude-${parsed.family}-${parsed.version.replace(/\./g, "-")}`;
}

function compareModelIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveModelOnProvider(context: RegistryContext, provider: string,
  requestedModel: string): { modelId: string; raw: any } | undefined {
  if (context.catalog) {
    const candidates = context.catalog
      .filter((entry) => entry.provider === provider && !isAliasModelId(entry.id))
      .map((entry) => entry.id)
      .sort(compareModelIds);
    if (!candidates.length) return undefined;
    const exact = candidates.find((id) => id === requestedModel);
    if (exact) return { modelId: exact, raw: context.catalog.find((entry) => entry.provider === provider && entry.id === exact)?.raw };
    const wanted = parseModelFamilyVersion(requestedModel);
    if (wanted) {
      const familyMatch = candidates.find((id) => {
        const parsed = parseModelFamilyVersion(id);
        return Boolean(parsed && parsed.family === wanted.family && parsed.version === wanted.version);
      });
      if (familyMatch) {
        return {
          modelId: familyMatch,
          raw: context.catalog.find((entry) => entry.provider === provider && entry.id === familyMatch)?.raw,
        };
      }
    }
    return undefined;
  }
  const found = registryFind(context.registry, provider, requestedModel);
  if (!found) return undefined;
  const id = typeof found.id === "string" ? found.id : requestedModel;
  if (isAliasModelId(id) || id !== requestedModel) return undefined;
  if (found.provider !== undefined && found.provider !== provider) return undefined;
  return { modelId: requestedModel, raw: found };
}

function resolutionRows(resolution: ModelModesResolution):
  Array<{ agent: string; row: { model: string; thinking: string }; path: string }> {
  const rows = Object.entries(resolution.agents)
    .filter(([, row]) => row.model !== SESSION_CHOICE)
    .map(([agent, row]) => ({ agent, row, path: resolution.agentRowPaths[agent] ?? resolution.dataPath }));
  if (resolution.defaultAgent.model !== SESSION_CHOICE) {
    rows.push({ agent: "*", row: resolution.defaultAgent, path: resolution.dataPath });
  }
  return rows;
}

interface PlannedAgentModel {
  agent: string;
  requestedModel: string;
  label: string;
  thinking: string;
  provider: string;
  modelId: string;
  model: string;
  fallback: boolean;
}

interface ProviderModelPlan {
  targetProvider: string;
  choices: Map<string, PlannedAgentModel>;
  agentRows: Record<string, { model: string; thinking: string }>;
  fallbacks: Array<{ agent: string; model: string; modelId: string; label: string }>;
  problems: ModelValidationProblem[];
  models: string[];
  providersInUse: string[];
  requirements: Array<{ requestedModel: string; label: string }>;
}

async function buildProviderModelPlan(resolution: ModelModesResolution, targetProvider: string,
  context: RegistryContext, options: { allowNoRegistry?: boolean } = {}): Promise<ProviderModelPlan> {
  const plan: ProviderModelPlan = {
    targetProvider, choices: new Map(), agentRows: {}, fallbacks: [], problems: [], models: [],
    providersInUse: [], requirements: [],
  };
  const rows = resolutionRows(resolution);
  const seenRequirements = new Set<string>();
  for (const { row } of rows) {
    const label = canonicalModelLabel(row.model);
    if (!seenRequirements.has(label)) {
      seenRequirements.add(label);
      plan.requirements.push({ requestedModel: row.model, label });
    }
  }
  if (!context.registry) {
    if (!options.allowNoRegistry) {
      plan.problems.push({
        kind: "login", provider: targetProvider, agents: rows.map(({ agent }) => agent),
        message: "Pi's model registry is unavailable",
      });
    }
    for (const { agent, row } of rows) {
      const chosen = plainChoice(targetProvider, row.model);
      plan.choices.set(agent, {
        agent, requestedModel: row.model, label: canonicalModelLabel(row.model), thinking: row.thinking,
        provider: chosen.provider, modelId: chosen.modelId, model: chosen.full, fallback: false,
      });
      plan.models.push(chosen.full);
      if (!plan.providersInUse.includes(targetProvider)) plan.providersInUse.push(targetProvider);
      if (agent !== "*") plan.agentRows[agent] = { model: chosen.modelId, thinking: row.thinking };
    }
    return plan;
  }

  const registry = context.registry;
  const allAgents = rows.map(({ agent }) => agent);
  const exists = await providerExists(registry, targetProvider);
  if (exists === false) {
    plan.problems.push({
      kind: "provider", provider: targetProvider, agents: allAgents,
      message: `Provider ${targetProvider} is not available in Pi`,
    });
  }
  let auth = await contextProviderAuth(context, targetProvider);
  if (auth === undefined && exists !== false) {
    const noAuthMethods = typeof registry.hasConfiguredAuth !== "function"
      && typeof registry.getProviderAuth !== "function" && typeof registry.getProviderAuthStatus !== "function";
    if (noAuthMethods) auth = false;
  }
  if (auth === false) {
    plan.problems.push({
      kind: "login", provider: targetProvider, agents: allAgents,
      message: `No login for ${targetProvider} in Pi`,
    });
  }
  let targetOffersNone = false;
  if (!plan.problems.some((problem) => problem.provider === targetProvider)
    && plan.requirements.length
    && !plan.requirements.some((requirement) =>
      resolveModelOnProvider(context, targetProvider, requirement.requestedModel))) {
    targetOffersNone = true;
    const loggedInProviders: string[] = [];
    const candidates = new Set<string>([...context.providers, ...(context.catalog ?? []).map((entry) => entry.provider)]);
    for (const provider of [...candidates].sort()) {
      if (!provider || provider === targetProvider) continue;
      if (await providerLoggedIn(context, provider)) loggedInProviders.push(provider);
    }
    const offering = loggedInProviders.filter((provider) =>
      plan.requirements.every((requirement) =>
        resolveModelOnProvider(context, provider, requirement.requestedModel)));
    let message: string;
    let suggestedProvider: string | undefined;
    if (offering.length) {
      const preferred = offering.includes("anthropic") ? "anthropic" : offering[0];
      suggestedProvider = preferred;
      message = `Provider ${targetProvider} offers none of the models in the agent model map. ` +
        `Logged-in providers that offer them: ${offering.join(", ")}`;
    } else {
      const agentsFor = (requirement: { requestedModel: string; label: string }): string[] => {
        const names: string[] = [];
        for (const { agent, row } of rows) {
          if (canonicalModelLabel(row.model) === requirement.label && !names.includes(agent)) names.push(agent);
        }
        return names;
      };
      const describeRequirement = (requirement: { requestedModel: string; label: string }): string => {
        const names = agentsFor(requirement);
        return names.length ? `${requirement.label} (used by ${names.join(", ")})` : requirement.label;
      };
      const parts = [
        `Provider ${targetProvider} offers none of the models in the agent model map.`,
        "No logged-in provider offers all of them.",
      ];
      const nobodyHas = plan.requirements.filter((requirement) =>
        !loggedInProviders.some((provider) =>
          resolveModelOnProvider(context, provider, requirement.requestedModel)));
      if (nobodyHas.length) {
        parts.push(`No logged-in provider offers ${nobodyHas.map(describeRequirement).join(", ")}.`);
      }
      const lackParts: string[] = [];
      for (const provider of loggedInProviders) {
        const lacks = plan.requirements.filter((requirement) =>
          !resolveModelOnProvider(context, provider, requirement.requestedModel));
        if (lacks.length) lackParts.push(`${provider} lacks ${lacks.map(describeRequirement).join(", ")}`);
      }
      if (lackParts.length) parts.push(`${lackParts.join("; ")}.`);
      message = parts.join(" ");
    }
    plan.problems.push({
      kind: "models", provider: targetProvider, agents: allAgents,
      message,
      ...(suggestedProvider ? { suggestedProvider } : {}),
    });
  }
  const targetBlocked = targetOffersNone
    || plan.problems.some((problem) => problem.provider === targetProvider
      && (problem.kind === "login" || problem.kind === "provider"));

  for (const { agent, row, path } of rows) {
    const label = canonicalModelLabel(row.model);
    let targetMatch = resolveModelOnProvider(context, targetProvider, row.model);
    if (targetBlocked && !targetMatch) {
      // A missing login/provider already refuses the switch; do not invent a model error from a filtered list.
      const chosen = plainChoice(targetProvider, row.model);
      plan.choices.set(agent, {
        agent, requestedModel: row.model, label, thinking: row.thinking,
        provider: chosen.provider, modelId: chosen.modelId, model: chosen.full, fallback: false,
      });
      plan.models.push(chosen.full);
      if (agent !== "*") plan.agentRows[agent] = { model: chosen.modelId, thinking: row.thinking };
      continue;
    }
    if (targetMatch) {
      const chosen = plainChoice(targetProvider, targetMatch.modelId);
      plan.choices.set(agent, {
        agent, requestedModel: row.model, label, thinking: row.thinking,
        provider: chosen.provider, modelId: chosen.modelId, model: chosen.full, fallback: false,
      });
      plan.models.push(chosen.full);
      if (!plan.providersInUse.includes(targetProvider)) plan.providersInUse.push(targetProvider);
      if (agent !== "*") plan.agentRows[agent] = { model: chosen.modelId, thinking: row.thinking };
      continue;
    }
    let fallbackMatch: { modelId: string; raw: any } | undefined;
    if (targetProvider !== "anthropic" && !targetBlocked && await providerLoggedIn(context, "anthropic")) {
      fallbackMatch = resolveModelOnProvider(context, "anthropic", row.model);
    }
    if (fallbackMatch) {
      const chosen = plainChoice("anthropic", fallbackMatch.modelId);
      plan.choices.set(agent, {
        agent, requestedModel: row.model, label, thinking: row.thinking,
        provider: chosen.provider, modelId: chosen.modelId, model: chosen.full, fallback: true,
      });
      plan.fallbacks.push({ agent, model: chosen.full, modelId: chosen.modelId, label });
      if (!plan.providersInUse.includes("anthropic")) plan.providersInUse.push("anthropic");
      plan.models.push(chosen.full);
      if (agent !== "*") plan.agentRows[agent] = { model: chosen.modelId, thinking: row.thinking };
      continue;
    }
    const full = `${targetProvider}/${row.model}`;
    let fallbackNote = "";
    let loginMissing: string | undefined;
    if (targetProvider !== "anthropic") {
      if (await providerLoggedIn(context, "anthropic")) {
        fallbackNote = " and the anthropic login does not offer it";
      } else {
        fallbackNote = " and no anthropic login is configured to provide it";
        loginMissing = "anthropic";
      }
    }
    const rowNote = path ? ` (row: ${path})` : "";
    plan.problems.push({
      kind: "model", provider: targetProvider, model: full, agents: [agent],
      message: `Model ${full} (used by ${agent}) is not available on ${targetProvider}${fallbackNote}${rowNote}`,
      ...(path ? { file: path } : {}),
      ...(loginMissing ? { loginMissing } : {}),
    });
    const chosen = plainChoice(targetProvider, row.model);
    plan.choices.set(agent, {
      agent, requestedModel: row.model, label, thinking: row.thinking,
      provider: chosen.provider, modelId: chosen.modelId, model: chosen.full, fallback: false,
    });
  }
  return plan;
}

function formatFallbackLines(plan: ProviderModelPlan): string[] {
  return plan.fallbacks.map((fallback) =>
    `Fallback: ${fallback.agent} uses the anthropic login for ${fallback.model} (${plan.targetProvider} lacks it).`);
}

export function billingLinesForProviders(providers: string[]): string[] {
  const unique: string[] = [];
  for (const provider of providers) {
    if (provider && !unique.includes(provider)) unique.push(provider);
  }
  return unique.map((provider) => provider === "anthropic" ? BILLING_LINE : `Billed by ${provider}.`);
}

async function describeOtherProviders(context: RegistryContext, targetProvider: string,
  requirements: Array<{ requestedModel: string; label: string }>): Promise<string[]> {
  if (!context.registry || !requirements.length) return [];
  const candidates = new Set<string>(context.providers);
  for (const entry of context.catalog ?? []) if (entry.provider) candidates.add(entry.provider);
  const lines: string[] = [];
  for (const provider of [...candidates].sort()) {
    if (!provider || provider === targetProvider) continue;
    if (!(await providerLoggedIn(context, provider))) continue;
    const lacks: string[] = [];
    for (const requirement of requirements) {
      if (!resolveModelOnProvider(context, provider, requirement.requestedModel)) lacks.push(requirement.label);
    }
    if (lacks.length === requirements.length) continue;
    lines.push(`- ${provider}: ${lacks.length ? `lacks ${lacks.join(", ")}` : "offers all"}`);
  }
  return lines.length ? ["Other logged-in providers:", ...lines] : [];
}

export async function validateMappedModels(registry: ModelRegistryLike | undefined, resolution: ModelModesResolution):
  Promise<{ ok: boolean; problems: ModelValidationProblem[]; models: string[] }> {
  if (!registry) {
    const rows = resolutionRows(resolution);
    return {
      ok: false,
      problems: [{
        kind: "login", provider: resolution.provider, agents: rows.map(({ agent }) => agent),
        message: "Pi's model registry is unavailable",
      }],
      models: rows.map(({ row }) => `${resolution.provider}/${row.model}`),
    };
  }
  const context = await createRegistryContext(registry);
  const plan = await buildProviderModelPlan(resolution, resolution.provider, context);
  return { ok: plan.problems.length === 0, problems: plan.problems, models: plan.models };
}

/** The models that the user's logins offer now, as Pi has them; no network request. */
export async function offeredModels(registry: ModelRegistryLike | undefined): Promise<RegistryModelEntry[]> {
  const list = registry ? await callRegistryList(registry, "getAvailable") : undefined;
  return (list ?? []).flatMap((value) => normalizeRegistryModel(value) ?? []);
}

/** Why no agent can run on this model of an extension; undefined when one can, or when no extension
 * brings it. With `look` false only what is known already counts. */
export async function extensionProblem(registry: ModelRegistryLike | undefined, { provider, raw }: RegistryModelEntry, look = true): Promise<string | undefined> {
  if (raw?.api === "pi-virtual") return "an extension passes it on to other models, and agents start without that"; // docs/virtual-models.md
  return (await extensionLogin(registry, provider, look))?.reason;
}

/** The logins that agents may run on by these settings, for an agent that starts others. */
export function loginsOfAgents(resolution: ModelModesResolution): string[] {
  return resolution.mode === "multi" ? Object.values(resolution.picks ?? {}).map(({ provider }) => provider)
    : resolution.mode === "anthropic" ? [resolution.provider, "anthropic"] : [];
}

/** What keeps agents from their picks; `kinds` are the picks to look at. */
async function pickProblems(registry: ModelRegistryLike | undefined, picks: ModelPicks,
  kinds: readonly WorkKind[] = WORK_KINDS, look = true): Promise<ModelValidationProblem[]> {
  const offered = await offeredModels(registry);
  const problems: ModelValidationProblem[] = [];
  for (const kind of kinds) {
    const { provider, model } = picks[kind];
    const entry = offered.find((entry) => entry.provider === provider && entry.id === model);
    const added = await extensionProblem(registry, entry ?? { provider, id: model, raw: undefined }, look);
    if (entry && !added) continue;
    const login = added || await providerLoggedIn(await createRegistryContext(registry), provider);
    problems.push({
      kind: "pick", provider, model, agents: [],
      message: `Your pick for ${WORK_LABELS[kind].replace(/^./, (first) => first.toLowerCase())}, ${pickText(picks[kind])}, is not available: ` +
        (added ? `${added}.` : login ? "the login does not offer this model now." : `there is no ${shown(provider)} login now.`),
      ...(login ? {} : { loginMissing: provider }),
    });
  }
  return problems;
}

function noPicksProblem(scope?: ModelModeScope): ModelValidationProblem {
  return { kind: "picks", provider: "", agents: [],
    message: `Multi mode needs the models you pick: type /model-mode multi${scope === "project" ? " --project" : ""} in Pi's window.` };
}

/** The command that asks the three questions again, for the place the mode is chosen in. */
export function choosePicksCommand(scope?: ModelModeScope | ModelModeSource): string {
  return `/model-mode multi choose${scope === "project" ? " --project" : ""}`;
}

/** A problem with a pick, and the ways out of it. */
function pickProblemLine(problem: ModelValidationProblem, scope?: ModelModeScope | ModelModeSource): string {
  if (problem.kind === "picks") return problem.message;
  const choose = `${choosePicksCommand(scope)} to pick another model.`;
  return `${problem.message} ${problem.loginMissing ? `Run /login ${shown(problem.loginMissing)}, or type ${choose}` : `Type ${choose}`}`;
}

export async function validateAgentModelChoice(registry: ModelRegistryLike | undefined,
  choice: ResolvedModelChoice): Promise<ModelValidationProblem[]> {
  if (choice.work) {
    if (!choice.provider || !choice.providerModelId) return [noPicksProblem()];
    const pick = { provider: choice.provider, model: choice.providerModelId };
    return pickProblems(registry, { [choice.work]: pick } as ModelPicks, [choice.work]);
  }
  if (choice.mode !== "anthropic" || choice.usesSessionModel || !choice.provider || !choice.providerModelId) return [];
  const modelId = choice.providerModelId;
  const minimal: ModelModesResolution = {
    mode: "anthropic", modeSource: "user", provider: choice.provider, providerSource: "data",
    agents: { [choice.agent]: { model: modelId, thinking: choice.thinking } },
    defaultAgent: { model: SESSION_CHOICE, thinking: SESSION_CHOICE }, agentRowPaths: {}, work: {},
    dataPath: "", userPath: "", projectPath: "", userOverride: {}, projectOverride: {},
  };
  const result = await validateMappedModels(registry, minimal);
  return result.problems;
}

/** Registry-aware async resolver used by status, switch, and runtime so fallback is known before starting. */
export async function resolveAgentModelChoiceWithRegistry(resolution: ModelModesResolution,
  agentName: string, sessionModel: string, sessionThinking: string,
  registry: ModelRegistryLike | undefined, work?: WorkKind): Promise<ResolvedModelChoice> {
  const sync = resolveAgentModelChoice(resolution, agentName, sessionModel, sessionThinking, work);
  if (sync.work) return withOfferedThinking(sync, await offeredModels(registry));
  if (sync.mode !== "anthropic" || sync.usesSessionModel || !registry) return sync;
  const context = await createRegistryContext(registry);
  const plan = await buildProviderModelPlan(resolution, resolution.provider, context, { allowNoRegistry: true });
  return withPlan(sync, plan);
}

/** The thinking levels a model supports, following Pi's model metadata: reasoning off has only off,
 * thinkingLevelMap null hides a level, and xhigh/max must be mapped to a string to be offered. */
function supportedThinkingLevelsOf(model: any): string[] {
  if (!model || !model.reasoning) return ["off"];
  const map = model.thinkingLevelMap && typeof model.thinkingLevelMap === "object" ? model.thinkingLevelMap : {};
  return (THINKING_LEVELS as readonly string[]).filter((level) => {
    const mapped = map[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

async function modelRawFor(registry: ModelRegistryLike | undefined, provider: string, modelId: string): Promise<any> {
  const direct = registryFind(registry, provider, modelId);
  if (direct) return direct;
  if (!registry) return undefined;
  const catalog = await loadRegistryCatalog(registry);
  return catalog?.entries.find((entry) => entry.provider === provider && entry.id === modelId)?.raw;
}

/** A fixed thinking level for a child: `wanted` when the chosen model has it, else the model's lowest
 * supported level that still thinks (off when it has no thinking level, or when the model is unknown). */
export async function resolveFixedThinking(registry: ModelRegistryLike | undefined,
  provider: string, modelId: string, wanted: string): Promise<string> {
  if (!provider || !modelId) return wanted;
  const model = await modelRawFor(registry, provider, modelId);
  if (!model) return wanted;
  const levels = supportedThinkingLevelsOf(model);
  if (levels.includes(wanted)) return wanted;
  const rank = (level: string): number => (THINKING_LEVELS as readonly string[]).indexOf(level);
  const thinking = levels
    .filter((level) => level !== "off" && rank(level) >= 0)
    .sort((a, b) => rank(a) - rank(b));
  return thinking[0] ?? "off";
}

/** The choice with a thinking level that its model has: the same one, else the next lower one. */
async function withOfferedThinking(choice: ResolvedModelChoice, offered: RegistryModelEntry[]): Promise<ResolvedModelChoice> {
  const model = offered.find((entry) => entry.provider === choice.provider && entry.id === choice.providerModelId)?.raw;
  const levels: string[] = model ? (await import("@earendil-works/pi-ai") as any).getSupportedThinkingLevels(model) : [];
  if (!levels.length || levels.includes(choice.thinking)) return choice;
  const rank = (level: string): number => (THINKING_LEVELS as readonly string[]).indexOf(level);
  return { ...choice, thinking: levels.filter((level) => rank(level) < rank(choice.thinking)).at(-1) ?? levels[0] };
}

/** The choice with the login and model id that the registry has for it. */
function withPlan(sync: ResolvedModelChoice, plan: ProviderModelPlan): ResolvedModelChoice {
  const planned = sync.mode === "anthropic" && !sync.usesSessionModel ? plan.choices.get(sync.agent) : undefined;
  return planned ? { ...sync, model: planned.model, provider: planned.provider, providerModelId: planned.modelId } : sync;
}

export const resolveAgentModelChoiceAsync = resolveAgentModelChoiceWithRegistry;

function scopeSuffix(scope?: ModelModeScope | ModelModeSource | "default"): string {
  if (scope === "project") return " --project";
  if (scope === "user" || scope === "all") return " --all";
  return "";
}

export function scopedModeCommand(mode: ModelMode, scope?: ModelModeScope | ModelModeSource | "default"): string {
  return `/model-mode ${mode}${scopeSuffix(scope)}`;
}

function scopedProviderCommand(provider: string, scope?: ModelModeScope | ModelModeSource | "default",
  mode?: ModelMode): string {
  if (mode === "anthropic") return `/model-mode anthropic --provider ${provider}${scopeSuffix(scope)}`;
  return `/model-mode provider ${provider}${scopeSuffix(scope)}`;
}

function modelModeHeaderLine(mode: ModelMode, provider: string, sessionModel?: string): string {
  if (mode === "anthropic") return `Agents use Anthropic models through your ${provider} login`;
  if (mode === "multi") return "Agents use the models you picked for their kind of work";
  const session = String(sessionModel ?? "").trim();
  return session
    ? `Agents use the session's model (${session})`
    : "Agents use the session's model";
}

export function formatValidationErrors(problems: ModelValidationProblem[], targetMode: ModelMode = "anthropic",
  scope?: ModelModeScope | "default", targetProvider?: string, providerCommand = false): string {
  const target = targetProvider
    ? scopedProviderCommand(targetProvider, scope, providerCommand ? "anthropic" : undefined)
    : scopedModeCommand(targetMode, scope);
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const problem of problems) {
    let line: string;
    if (problem.kind === "login") {
      line = `No login for ${problem.provider} in Pi. Run /login ${problem.provider}, then ${target} again.`;
    } else if (problem.kind === "provider") {
      line = `Provider ${problem.provider} is not available in Pi. Run /login ${problem.provider}, then ${target} again, or set "provider" in model-modes.json.`;
    } else if (problem.kind === "models") {
      if (problem.suggestedProvider) {
        const commandMode = (targetProvider ? providerCommand : targetMode === "anthropic") ? "anthropic" : undefined;
        const suggestion = scopedProviderCommand(problem.suggestedProvider, scope, commandMode);
        line = `${problem.message}. Then ${suggestion} again.`;
      } else {
        line = problem.message;
      }
    } else {
      const hint = problem.loginMissing
        ? `Run /login ${problem.loginMissing} to provide that login, then ${target} again.`
        : `Check the model name or override that row, then ${target} again.`;
      line = `${problem.message}. ${hint}`;
    }
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join("\n");
}

export function singleModeCommand(modeSource?: ModelModeSource): string {
  return scopedModeCommand("single", modeSource);
}

export function formatAgentStartFailure(agentName: string, choice: ResolvedModelChoice,
  problems: ModelValidationProblem[], modeSource?: ModelModeSource): string {
  if (choice.mode === "multi") {
    return `Agent ${agentName} cannot start. ${problems.map((problem) => pickProblemLine(problem, modeSource)).join(" ")} No other model was used.`;
  }
  const why = problems.length
    ? problems.map((problem) => problem.message).join("; ")
    : `model ${choice.model} was refused`;
  const missingProvider = problems.find((problem) => problem.kind === "login" || problem.kind === "provider")?.provider
    ?? problems.find((problem) => problem.loginMissing)?.loginMissing;
  const waysOut = missingProvider
    ? `run /login ${missingProvider} and retry, or run ${singleModeCommand(modeSource)} to use the session model.`
    : `check the model name or override its row, or run ${singleModeCommand(modeSource)} to use the session model.`;
  return `Agent ${agentName} cannot start on model ${choice.model}: ${why}. ` +
    `Two ways out: ${waysOut} No fallback model was used.`;
}

export function formatAgentRunFailure(agentName: string, choice: ResolvedModelChoice,
  reason: string, modeSource?: ModelModeSource): string {
  if ([notStarted(agentName), `Agent ${agentName} cannot start`].some((start) => String(reason ?? "").startsWith(start))) return reason;
  const provider = choice.provider || providerFromSession(choice.model) || "anthropic";
  const detail = String(reason ?? "").trim() || "the model was refused";
  const other = choice.mode === "multi" ? `type ${choosePicksCommand(modeSource)} to pick another model`
    : `run ${singleModeCommand(modeSource)} to use the session model`;
  if (detail.includes("/login") && detail.includes(choice.mode === "multi" ? "/model-mode multi choose" : "/model-mode single")) return detail;
  return `Agent ${agentName} failed on model ${choice.model}: ${detail}. ` +
    `Two ways out: run /login ${provider} and retry, or ${other}. ` +
    "No fallback model was used.";
}

export interface SetModelModeOptions {
  cwd: string;
  agentDir?: string;
  scope?: ModelModeScope;
  mode?: ModelMode;
  provider?: string;
  /** Mode multi: what the user just picked in the window, for all projects from now on. That is
   * their yes for this project too. Without it the saved picks count. */
  picks?: ModelPicks;
  /** Mode multi: the agents with a handbook here, for the summary. */
  agents?: AgentRef[];
  sessionModel?: string;
  registry?: ModelRegistryLike;
  env?: NodeJS.ProcessEnv;
  /** Set unless the user typed this: whether they agree to other models for their agents, in all
   * projects or by choices of this one that are not in effect yet. Without it the call itself is
   * the user's yes. */
  confirm?: (question: ModelConsentQuestion) => Promise<boolean>;
  /** The user typed this. Going to single then always works: a settings file that cannot be read is
   * kept under another name. */
  typed?: boolean;
}

/** What the user is asked to agree to: `wanted` instead of `own`, and whether only the login changes. */
export interface ModelConsentQuestion {
  scope: ModelModeScope;
  wanted: ModelModesResolution;
  own: ModelModesResolution;
  loginOnly?: boolean;
  /** Other settings of the user: each value that changes, before and after; what changes only for modes
   * that are off; and the picks that stay. */
  changes?: string[];
  dormant?: string[];
  stays?: string[];
  /** There is no record to compare with: `changes` is what the settings file says. */
  first?: boolean;
  /** More agents rows than a question in the window can show. */
  tooLong?: boolean;
}

/** The question for other settings of the user than those they agreed to: each value before and after,
 * or for the `first` one what the file says. With `agents` the picks of multi mode name the agents that
 * run on them. Agents run in `mode` by the new settings, which a project can choose. */
export function settingsQuestion(cwd: string, before: ModelModesOverride, after: ModelModesOverride,
  { agents, mode, first = false }: { agents?: AgentRef[]; mode?: ModelMode; first?: boolean } = {}): ModelConsentQuestion {
  const { base, dataPath } = loadBase(process.env);
  const [own, wanted] = [before, after].map((user) => assembleResolution(base, user, {}, modelModesPaths(cwd), dataPath));
  const row = ({ agents, defaultAgent }: ModelModesResolution, name: string): string => {
    const { model, thinking } = agents[name] ?? defaultAgent;
    return `${model === SESSION_CHOICE ? "your session's model" : shown(model)}, ` +
      (thinking === SESSION_CHOICE ? "your session's thinking level" : `thinking ${thinking}`);
  };
  const pick = ({ picks }: ModelModesResolution, kind: WorkKind): string => picks ? pickText(picks[kind]) : "no pick";
  const now = mode ?? wanted.mode;
  const names = agents && now === "multi" ? agentsByWork(wanted, agents) : undefined;
  const change = (name: string, value: (resolution: ModelModesResolution) => string): string[] =>
    first ? [`${name}: ${value(wanted)}`] : value(own) === value(wanted) ? [] : [`${name}: ${value(own)} -> ${value(wanted)}`];
  const label = (kind: WorkKind): string => `${WORK_LABELS[kind]}, for ${names ? names[kind].join(", ") : "multi mode"}`;
  const login = first && !after.provider && now !== "anthropic" ? [] : change(first && now === "anthropic" ? "the login" : "the login for anthropic mode", ({ provider }) => shown(provider));
  const picks = first && !after.picks ? [] : WORK_KINDS.flatMap((kind) => change(label(kind), (resolution) => pick(resolution, kind)));
  const theMode = change("the mode", ({ mode }) => mode);
  const rows: Array<{ counts: boolean; lines: string[] }> = [];
  for (const name of new Set([...Object.keys(after.agents ?? {}), ...Object.keys(before.agents ?? {})])) {
    // In multi mode only the thinking level of a row counts.
    const thinks = ({ agents, defaultAgent }: ModelModesResolution): string => (agents[name] ?? defaultAgent).thinking;
    const counts = now === "anthropic" || now === "multi" && thinks(own) !== thinks(wanted);
    rows.push({ counts, lines: change(shown(name, /^[\w.-]+$/), (resolution) => row(resolution, name)) });
  }
  const lines = (counts: boolean): string[] => [...((now === "anthropic") === counts ? login : []), ...((now === "multi") === counts ? picks : []),
    ...rows.flatMap((row) => row.counts === counts ? row.lines : [])];
  // Only the rows can be any number; the other lines have room for themselves.
  const tooLong = listRows(rows.flatMap((row) => row.lines)) > MAX_LIST_ROWS;
  if (first) return { scope: "all", own, wanted, first, tooLong, changes: [...theMode, ...login, ...picks, ...rows.flatMap((row) => row.lines)] };
  return { scope: "all", own, wanted, tooLong, changes: [...theMode, ...lines(true)], dormant: lines(false),
    ...(names ? { stays: WORK_KINDS.filter((kind) => pick(own, kind) === pick(wanted, kind)).map((kind) => `${label(kind)}: ${pick(wanted, kind)}`) } : {}) };
}

/** Settings from the text of a file; throws when it is none. */
export function settingsFromText(path: string, text: string): ModelModesOverride {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch (error) { throw new Error(`model modes override ${path} is not valid JSON: ${error instanceof Error ? error.message : error}`); }
  return parseOverrideObject(value, path);
}

/** What the shipped map says, for the values that count when the user's file says nothing. */
export function modelMapBase(): AgentModelBase {
  return loadBase(process.env).base;
}

export interface SetModelModeResult {
  ok: boolean;
  changed: boolean;
  mode: ModelMode;
  provider?: string;
  scope: ModelModeScope;
  path: string;
  effectiveMode: ModelMode;
  effectiveModeSource: ModelModeSource;
  effectiveScope: "project" | "all";
  errors: string[];
  billingLine?: string;
  message: string;
}

function deepEqualJson(a: any, b: any): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => deepEqualJson(value, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a).filter((key) => a[key] !== undefined);
    const keysB = Object.keys(b).filter((key) => b[key] !== undefined);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqualJson(a[key], b[key]));
  }
  return false;
}

function assembleResolution(base: AgentModelBase, user: ModelModesOverride, project: ModelModesOverride,
  paths: { user: string; project: string }, dataPath: string): ModelModesResolution {
  return {
    ...mergeOverrides(base, user, project, paths, dataPath),
    dataPath, userPath: paths.user, projectPath: paths.project,
    userOverride: user, projectOverride: project,
  };
}

/** The question for a change of the user's own file, or undefined when the mode and the login stay. */
function changeForAll(base: AgentModelBase, before: ModelModesOverride, after: ModelModesOverride,
  paths: { user: string; project: string }, dataPath: string, loginOnly: boolean): ModelConsentQuestion | undefined {
  const [own, wanted] = [before, after].map((user) => assembleResolution(base, user, {}, paths, dataPath));
  return own.mode === wanted.mode && own.provider === wanted.provider ? undefined : { scope: "all", wanted, own, loginOnly };
}

/** Keep a settings file that cannot be read under another name, and go on with what is sound in it,
 * else with `agreed`. */
function withoutBrokenFile(path: string, error: unknown, setAside: string[], agreed: Record<string, any>): { raw: Record<string, any>; override: ModelModesOverride } {
  let sound = agreed;
  try {
    const { mode: _mode, ...rest } = JSON.parse(readFileSync(path, "utf8"));
    parseOverrideObject(rest, path);
    sound = rest;
  } catch { /* nothing of the file can be used */ }
  const kept = `${path}.broken-${utcNow().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
  renameSync(path, kept);
  setAside.push(`${screenText(error instanceof Error ? error.message : error)}. The file is kept as ${kept}.`);
  if (Object.keys(sound).length) writeOverrideRaw(path, sound);
  return { raw: sound, override: parseOverrideObject(sound, path) };
}

export async function setModelMode(options: SetModelModeOptions): Promise<SetModelModeResult> {
  const cwd = resolve(options.cwd);
  const agentRoot = options.agentDir ?? agentDir();
  const env = options.env ?? process.env;
  const scope: ModelModeScope = options.scope === "project" ? "project" : "all";
  const paths = modelModesPaths(cwd, agentRoot);
  if (scope === "project") assertNoLinkedFolder(cwd, paths.project);
  const { base, dataPath } = loadBase(env);
  const setAside: string[] = [];
  const read = (path: string): ReturnType<typeof readOverrideRaw> => {
    try { return readOverrideRaw(path); }
    catch (error) {
      if (!options.typed || options.mode !== "single") throw error;
      const link = path === paths.project ? linkedFolder(cwd, dirname(path)) : undefined;
      if (link) throw new Error(`${link} is a link, so the settings file of the project stays as it is; repair or remove it by hand: ${error instanceof Error ? error.message : error}`);
      return withoutBrokenFile(path, error, setAside, path === paths.user ? readRecord(agentRoot).values : {});
    }
  };
  const userRead = read(paths.user);
  const projectRead = read(paths.project);
  // What the user's file says without their yes is no ground for anything here.
  const own = acceptedSettings(agentRoot, base).user;
  const user = options.picks ? { ...own, picks: options.picks } : own;
  const confirm = options.picks ? undefined : options.confirm;
  const targetPath = scope === "project" ? paths.project : paths.user;
  const raw = scope === "project" ? projectRead.raw : userRead.raw;
  const requestedMode = options.mode;
  let requestedProvider: string | undefined;
  if (options.provider !== undefined) {
    try { requestedProvider = parseProvider(options.provider, "provider"); }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const current = buildResolution(cwd, agentRoot, env, own, projectRead.override);
      return {
        ok: false, changed: false, mode: requestedMode ?? current.mode, scope, path: targetPath,
        effectiveMode: current.mode, effectiveModeSource: current.modeSource,
        effectiveScope: current.modeSource === "project" ? "project" : "all",
        errors: [reason], message: `${reason}\nNothing changed; the mode is still ${current.mode}.`,
      };
    }
  }
  if (requestedMode === undefined && requestedProvider === undefined) {
    const current = buildResolution(cwd, agentRoot, env, own, projectRead.override);
    const reason = "nothing to change: choose single, anthropic, multi, or a provider";
    return {
      ok: false, changed: false, mode: current.mode, scope, path: targetPath,
      effectiveMode: current.mode, effectiveModeSource: current.modeSource,
      effectiveScope: current.modeSource === "project" ? "project" : "all",
      errors: [reason], message: `${reason}\nNothing changed; the mode is still ${current.mode}.`,
    };
  }
  const now = requestedMode === "single" ? undefined : buildResolution(cwd, agentRoot, env);
  const first = now && questionFirst(cwd, now);
  if (now && first) {
    return {
      ok: false, changed: false, mode: requestedMode ?? now.mode, scope, path: targetPath,
      effectiveMode: now.mode, effectiveModeSource: now.modeSource,
      effectiveScope: now.modeSource === "project" ? "project" : "all",
      errors: [first], message: first,
    };
  }
  const prospectiveRaw: Record<string, any> = scope === "project" ? { ...raw } : { ...own };
  if (requestedMode !== undefined) prospectiveRaw.mode = requestedMode;
  if (requestedProvider !== undefined) prospectiveRaw.provider = requestedProvider;
  if (options.picks && scope === "all") prospectiveRaw.picks = options.picks;
  const prospectiveOverride = parseOverrideObject(prospectiveRaw, targetPath);
  const provisionalUser = scope === "all" ? prospectiveOverride : own;
  // The user's own file never takes over a provider of a project they have not agreed to.
  // A yes to one model or to multi mode is none to the provider and the rows that lie in the same file.
  const agreedBefore = !["single", "multi"].includes(projectRead.override.mode ?? "")
    && projectAnswer(cwd, agentRoot, assembleResolution(base, own, projectRead.override, paths, dataPath)).counts;
  const provisionalProject = scope === "project" ? prospectiveOverride : agreedBefore ? projectRead.override : {};
  const provisional = assembleResolution(base, provisionalUser, provisionalProject, paths, dataPath);
  const targetProvider = requestedProvider ?? provisional.provider;
  const rewriteRows = requestedMode === "anthropic" || requestedProvider !== undefined;
  if (rewriteRows) prospectiveRaw.provider = targetProvider;

  let plan: ProviderModelPlan | undefined;
  let registryContext: RegistryContext | undefined;
  const errors: string[] = [];
  if (rewriteRows) {
    const added = (await extensionLogin(options.registry, targetProvider))?.reason;
    if (added) errors.push(`No agent can use the ${shown(targetProvider)} login: ${added}.`);
    registryContext = await createRegistryContext(options.registry);
    plan = await buildProviderModelPlan(provisional, targetProvider, registryContext);
    if (plan.problems.length) {
      const providerPlace = requestedProvider !== undefined ? requestedProvider : undefined;
      const providerModeFlag = requestedMode === "anthropic";
      errors.push(formatValidationErrors(plan.problems, requestedMode ?? provisional.mode, scope,
        providerPlace, providerModeFlag));
    }
  }
  if (requestedMode === "multi") {
    const problems = user.picks ? await pickProblems(options.registry, user.picks) : [noPicksProblem(scope)];
    errors.push(...problems.map((problem) => pickProblemLine(problem, scope)));
  }
  const nextOverride = parseOverrideObject(prospectiveRaw, targetPath);
  const next = scope === "project" ? buildResolution(cwd, agentRoot, env, user, nextOverride) : undefined;
  const question = next?.ignored ? { scope, wanted: next.ignored.wanted, own: next }
    : scope === "all" && requestedMode !== "single" ? changeForAll(base, own, nextOverride, paths, dataPath, requestedMode === undefined) : undefined;
  if (!errors.length && question && confirm && !await confirm(question)) {
    const command = requestedProvider !== undefined ? scopedProviderCommand(requestedProvider, scope, requestedMode)
      : scopedModeCommand(requestedMode!, scope);
    errors.push(`Only the user can ${scope === "all" ? "switch the agents of all projects to other models" : "agree to models for the agents of a project"}, ` +
      `and has not: they can type ${command} in Pi's window.`);
  }
  if (errors.length) {
    const current = buildResolution(cwd, agentRoot, env, own, projectRead.override);
    return {
      ok: false, changed: false, mode: requestedMode ?? current.mode, scope, path: targetPath,
      effectiveMode: current.mode, effectiveModeSource: current.modeSource,
      effectiveScope: current.modeSource === "project" ? "project" : "all",
      errors, message: `${errors.join("\n")}\nNothing changed; the mode is still ${current.mode}.`,
    };
  }
  const change: ModelModesOverride = {
    ...(scope === "all" && requestedMode !== undefined ? { mode: requestedMode } : {}),
    ...(scope === "all" && rewriteRows ? { provider: targetProvider } : {}),
    ...(options.picks ? { picks: options.picks } : {}),
  };
  const changed = !existsSync(targetPath) || !deepEqualJson(raw, scope === "project" ? prospectiveRaw : { ...raw, ...change });
  if (Object.keys(change).length) changeSettings(agentRoot, change);
  if (scope === "project" && changed) {
    assertNoLinkedFolder(cwd, targetPath); // the user may have been asked in between
    writeOverrideRaw(targetPath, prospectiveRaw);
  }
  if (next && (next.ignored || !confirm)) storeProjectAnswer(cwd, agentRoot, next.ignored?.wanted ?? next, true);
  const final = buildResolution(cwd, agentRoot, env);
  const effectiveScope: "project" | "all" = final.modeSource === "project" ? "project" : "all";
  const where = scope === "project"
    ? `for this project (${targetPath})`
    : `for all projects (${targetPath})`;
  const lines: string[] = [modelModeHeaderLine(final.mode, final.provider, options.sessionModel)];
  if (requestedMode === "anthropic") {
    lines.push(`Model mode set to anthropic ${where}. Agents started after this use the Anthropic model map; the main session keeps its /model.`);
  } else if (requestedMode === "multi") {
    lines.push(`Model mode set to multi ${where}. Agents started after this use these models; the main session keeps its /model.`);
  } else if (requestedMode === "single") {
    lines.push(`Model mode set to single ${where}. Every agent uses the session model and thinking level.`);
  } else {
    lines.push(`Provider set to ${requestedProvider ?? final.provider} ${where}. The mode is unchanged (${final.mode}).`);
    if (final.mode !== "anthropic" && requestedProvider !== undefined) {
      lines.push(`Anthropic mode is off (${final.mode}). Run ${scopedModeCommand("anthropic", scope)} to turn it on.`);
    }
  }
  lines.push(...setAside);
  const multi = requestedMode === "multi" || final.mode === "multi";
  if (multi && final.picks) lines.push(...pickLines(final, options.agents ?? []).map((line) => `- ${line}`));
  if (requestedMode === "multi") {
    lines.push((options.picks ? "Your three models are saved for all projects" : "These are the models you saved for all projects") +
      `${scope === "project" ? ` (${paths.user})` : ""}.`);
  }
  // In multi mode the file that was just named is not named again.
  const file = (path: string): string => requestedMode === "multi" && path === targetPath ? "" : path;
  if (final.modeSource === "project") {
    let effect = `Choice in effect: ${final.mode} for this project (project choice wins${file(paths.project) && `; ${paths.project}`}).`;
    if (requestedMode && scope === "all" && final.mode !== requestedMode) {
      effect += ` This project keeps ${final.mode} until you run /model-mode ${requestedMode} --project.`;
    }
    lines.push(effect);
  } else if (final.modeSource === "user") {
    lines.push(`Choice in effect: ${final.mode} for all projects${file(paths.user) && ` (${paths.user})`}.`);
  } else {
    lines.push(`Choice in effect: ${final.mode} for all projects (default; no mode override file yet).`);
  }
  if (requestedMode !== "multi") {
    lines.push(`Anthropic-mode provider: ${final.provider}${final.providerSource === "data" ? " (map default)" : ` (${final.providerSource} override)`}`);
  }
  if (plan) {
    if (registryContext) {
      const otherLines = await describeOtherProviders(registryContext, targetProvider, plan.requirements);
      if (otherLines.length) lines.push(...otherLines);
    }
    lines.push(...formatFallbackLines(plan));
  }
  lines.push(...[waitingLine(cwd, final), projectChoiceLine(final)].flatMap((line) => line ?? []));
  if (next && !confirm && !agreedBefore && nextOverride.agents && !["single", "multi"].includes(nextOverride.mode ?? "")) {
    // The user's yes covers rows the project already had: name them, also when single mode uses none yet.
    const before = assembleResolution(base, own, {}, paths, dataPath);
    const wanted = assembleResolution(base, own, { ...nextOverride, mode: "anthropic" }, paths, dataPath);
    lines.push("In anthropic mode the agents of this project start on:",
      ...(await describeProjectChoice(wanted, before, options.sessionModel ?? "", options.registry)).lines.map((line) => `- ${line}`));
  }
  const billingLines = final.mode === "anthropic"
    ? billingLinesForProviders(plan?.providersInUse ?? [final.provider])
    : final.mode === "multi" && final.picks ? pickBilling(final) : [];
  const billingLine = billingLines.length ? billingLines.join("\n") : undefined;
  if (billingLines.length) lines.push(...billingLines);
  if (multi) lines.push(`To pick other models: ${choosePicksCommand(scope)}`);
  const message = lines.join("\n");
  return {
    ok: true, changed, mode: requestedMode ?? final.mode, provider: final.provider, scope, path: targetPath,
    effectiveMode: final.mode, effectiveModeSource: final.modeSource, effectiveScope,
    errors: [], ...(billingLine ? { billingLine } : {}), message,
  };
}

/** The picks, who bills them, and what is wrong with them. */
async function multiStatus(resolution: ModelModesResolution, agents: AgentRef[], registry?: ModelRegistryLike): Promise<string[]> {
  if (!resolution.picks) return [noPicksProblem().message];
  const problems = await pickProblems(registry, resolution.picks, WORK_KINDS, false);
  return [...pickLines(resolution, agents).map((line) => `- ${line}`), ...pickBilling(resolution),
    ...(problems.length ? [] : [`To pick other models: ${choosePicksCommand(resolution.modeSource)}`]),
    ...problems.map((problem) => pickProblemLine(problem, resolution.modeSource))];
}

export async function renderModelModeStatus(options: {
  cwd: string;
  agentDir?: string;
  sessionModel: string;
  sessionThinking: string;
  agents?: AgentRef[];
  registry?: ModelRegistryLike;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const agentRoot = options.agentDir ?? agentDir();
  const resolution = loadModelModes({ cwd: options.cwd, agentDir: agentRoot, env: options.env });
  const scopeLabel = resolution.modeSource === "project" ? "this project" : "all projects";
  const scopeDetail = resolution.modeSource === "project"
    ? `project choice wins over all projects (${resolution.projectPath})`
    : resolution.modeSource === "user"
      ? `user file ${resolution.userPath}`
      : `default single; user file ${resolution.userPath}; project file ${resolution.projectPath}`;
  const agents = options.agents ?? [];
  const multi = resolution.mode === "multi";
  const anthropicResolution: ModelModesResolution = resolution.mode === "anthropic"
    ? resolution
    : { ...resolution, mode: "anthropic" as ModelMode };
  const context = await createRegistryContext(options.registry);
  const plan = await buildProviderModelPlan(anthropicResolution, resolution.provider, context, { allowNoRegistry: true });
  const lines = [
    modelModeHeaderLine(resolution.mode, resolution.provider, options.sessionModel),
    `Mode: ${resolution.mode}`,
    `Choice: ${scopeLabel} — ${scopeDetail}`,
    ...(multi ? await multiStatus(resolution, agents, options.registry) : [
      `Anthropic-mode provider: ${resolution.provider}${resolution.providerSource === "data" ? " (map default)" : ` (${resolution.providerSource} override)`}`,
      ...(await describeOtherProviders(context, resolution.provider, plan.requirements)),
      ...formatFallbackLines(plan),
    ]),
  ];
  if (resolution.mode === "anthropic") {
    lines.push(...billingLinesForProviders(plan.providersInUse));
  }
  if (!multi && resolution.picks) {
    lines.push(`Saved for multi mode: ${WORK_KINDS.map((kind) => `${kind} ${pickText(resolution.picks![kind])}`).join("; ")}`);
  }
  lines.push(...[waitingLine(options.cwd, resolution, true), projectChoiceLine(resolution)].flatMap((line) => line ?? []));
  if (resolution.ignored && !resolution.ignored.unpicked) {
    const project = await describeProjectChoice(resolution.ignored.wanted, resolution, options.sessionModel, options.registry, agents);
    lines.push("The project would use:", ...[...project.lines, ...project.billing].map((line) => `- ${line}`));
  }
  lines.push(
    "Running and resumed agents keep the model they started with; changes apply to agents started after the switch.",
    "Agents:",
  );
  const names: string[] = [];
  const addName = (name: string) => { if (name && !names.includes(name)) names.push(name); };
  for (const name of Object.keys(resolution.agents)) addName(name);
  for (const { name } of agents) addName(name);
  const offered = multi ? await offeredModels(options.registry) : [];
  for (const name of names) {
    const work = agents.find((agent) => agent.name === name)?.work;
    let choice = resolveAgentModelChoice(resolution, name, options.sessionModel, options.sessionThinking, work);
    if (choice.work) choice = await withOfferedThinking(choice, offered);
    const planned = plan.choices.get(name);
    const effective = resolution.mode === "anthropic" && planned
      ? { ...choice, model: planned.model, provider: planned.provider, providerModelId: planned.modelId }
      : choice;
    const fallbackNote = resolution.mode === "anthropic" && planned?.fallback ? " (fallback via anthropic login)" : "";
    const modelNote = effective.usesSessionModel ? " (session model)" : "";
    const thinkingNote = effective.usesSessionThinking ? " (session)" : "";
    let line = `- ${name}: ${effective.model || "no model picked"}${modelNote}, thinking ${effective.thinking}${thinkingNote}${fallbackNote}`;
    if (resolution.mode === "single") {
      const preview = resolveAgentModelChoice(anthropicResolution, name, options.sessionModel, options.sessionThinking);
      const previewPlanned = plan.choices.get(name);
      const previewChoice = previewPlanned
        ? { ...preview, model: previewPlanned.model, provider: previewPlanned.provider, providerModelId: previewPlanned.modelId }
        : preview;
      const previewModelNote = previewChoice.usesSessionModel ? " (session model)" : "";
      const previewThinkingNote = previewChoice.usesSessionThinking ? " (session)" : "";
      const previewFallback = previewPlanned?.fallback ? " (fallback via anthropic login)" : "";
      line += `; anthropic mode: ${previewChoice.model}${previewModelNote}, thinking ${previewChoice.thinking}${previewThinkingNote}${previewFallback}`;
    }
    lines.push(line);
  }
  return lines.join("\n");
}
