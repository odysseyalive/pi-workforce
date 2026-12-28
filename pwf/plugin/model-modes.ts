/** Model modes: single inherited session model (default) or the opt-in Anthropic agent map. */
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./config.ts";

export type ModelMode = "single" | "anthropic";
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

export interface ModelModesOverride {
  version?: number;
  mode?: ModelMode;
  provider?: string;
  agents?: Record<string, AgentModelRow>;
}

export interface AgentModelBase {
  version: number;
  defaultMode: ModelMode;
  provider: string;
  defaultAgent: { model: string; thinking: string };
  agents: Record<string, { model: string; thinking: string }>;
}

export interface ModelModesResolution {
  mode: ModelMode;
  modeSource: ModelModeSource;
  provider: string;
  providerSource: ModelProviderSource;
  agents: Record<string, { model: string; thinking: string }>;
  defaultAgent: { model: string; thinking: string };
  dataPath: string;
  userPath: string;
  projectPath: string;
  userOverride: ModelModesOverride;
  projectOverride: ModelModesOverride;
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
}

export interface ModelValidationProblem {
  kind: "provider" | "login" | "model";
  provider: string;
  model?: string;
  agents: string[];
  message: string;
}

export interface ModelRegistryLike {
  find?: (provider: string, modelId: string) => any;
  hasConfiguredAuth?: (model: any) => boolean;
  getProvider?: (id: string) => any;
  getProviderAuth?: (id: string) => any;
  getProviderAuthStatus?: (id: string) => any;
  getAvailable?: () => any;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validThinking(value: string): boolean {
  return value === SESSION_CHOICE || (THINKING_LEVELS as readonly string[]).includes(value);
}

function parseMode(value: unknown, where: string): ModelMode {
  if (value === "single" || value === "anthropic") return value;
  throw new Error(`${where}: mode must be "single" or "anthropic"`);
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
  const rows: Record<string, { model?: string; thinking?: string }> = {};
  for (const [name, row] of Object.entries(value)) {
    if (!name.trim()) throw new Error(`${where}: agent name must not be empty`);
    rows[name.trim()] = parseAgentRow(row, `${where}: agents.${name}`, requireBoth);
  }
  return rows;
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
  return { version, defaultMode, provider, defaultAgent, agents };
}

function parseOverrideObject(value: unknown, path: string): ModelModesOverride {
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

function readOverrideRaw(path: string): { raw: Record<string, any>; override: ModelModesOverride } {
  if (!existsSync(path)) return { raw: {}, override: {} };
  const raw = readJson(path, "model modes override");
  const override = parseOverrideObject(raw, path);
  return { raw: isRecord(raw) ? raw : {}, override };
}

function readOverride(path: string): ModelModesOverride {
  return readOverrideRaw(path).override;
}

function writeOverrideRaw(path: string, value: Record<string, any>): void {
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

export function agentModelsDataPath(cwd: string, agentRoot = agentDir(), env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PWF_AGENT_MODELS_FILE;
  if (explicit) return resolve(explicit);
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(moduleDir, "..", "data", AGENT_MODELS_FILE),
    join(moduleDir, "..", "..", "workforce", "data", AGENT_MODELS_FILE),
    join(resolve(cwd), ".pi", "workforce", "data", AGENT_MODELS_FILE),
    join(agentRoot, "workforce", "data", AGENT_MODELS_FILE),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function mergeOverrides(base: AgentModelBase, user: ModelModesOverride, project: ModelModesOverride): Pick<ModelModesResolution,
  "mode" | "modeSource" | "provider" | "providerSource" | "agents" | "defaultAgent"> {
  let mode = base.defaultMode;
  let modeSource: ModelModeSource = "default";
  let provider = base.provider;
  let providerSource: ModelProviderSource = "data";
  const agents: Record<string, { model: string; thinking: string }> = {};
  for (const [name, row] of Object.entries(base.agents)) agents[name] = { model: row.model, thinking: row.thinking };
  for (const [scope, override] of [["user", user], ["project", project]] as Array<[ModelModeSource, ModelModesOverride]>) {
    if (override.mode !== undefined) { mode = override.mode; modeSource = scope; }
    if (override.provider !== undefined) { provider = override.provider; providerSource = scope as ModelProviderSource; }
    for (const [name, row] of Object.entries(override.agents ?? {})) {
      const previous = agents[name] ?? base.defaultAgent;
      agents[name] = {
        model: row.model ?? previous.model,
        thinking: row.thinking ?? previous.thinking,
      };
    }
  }
  return { mode, modeSource, provider, providerSource, agents, defaultAgent: { ...base.defaultAgent } };
}

function loadBase(cwd: string, agentRoot: string, env: NodeJS.ProcessEnv): { base: AgentModelBase; dataPath: string } {
  const dataPath = agentModelsDataPath(cwd, agentRoot, env);
  if (!existsSync(dataPath)) {
    throw new Error(`agent model map ${dataPath} is missing; reinstall Pi Workforce or set PWF_AGENT_MODELS_FILE`);
  }
  const base = parseBase(readJson(dataPath, "agent model map"), dataPath);
  return { base, dataPath };
}

function buildResolution(cwd: string, agentRoot: string, env: NodeJS.ProcessEnv,
  userOverride?: ModelModesOverride, projectOverride?: ModelModesOverride): ModelModesResolution {
  const paths = modelModesPaths(cwd, agentRoot);
  const { base, dataPath } = loadBase(cwd, agentRoot, env);
  const user = userOverride ?? readOverride(paths.user);
  const project = projectOverride ?? readOverride(paths.project);
  const merged = mergeOverrides(base, user, project);
  return { ...merged, dataPath, userPath: paths.user, projectPath: paths.project, userOverride: user, projectOverride: project };
}

export function loadModelModes(input: string | { cwd: string; agentDir?: string; env?: NodeJS.ProcessEnv }): ModelModesResolution {
  const cwd = typeof input === "string" ? input : input.cwd;
  const agentRoot = typeof input === "string" ? agentDir() : (input.agentDir ?? agentDir());
  const env = typeof input === "string" ? process.env : (input.env ?? process.env);
  return buildResolution(cwd, agentRoot, env);
}

function splitModel(provider: string, model: string): { provider: string; modelId: string; full: string } {
  const slash = model.indexOf("/");
  if (slash > 0 && slash < model.length - 1) {
    const rowProvider = model.slice(0, slash);
    const modelId = model.slice(slash + 1);
    return { provider: rowProvider, modelId, full: `${rowProvider}/${modelId}` };
  }
  return { provider, modelId: model, full: `${provider}/${model}` };
}

function providerFromSession(sessionModel: string): string | undefined {
  const slash = String(sessionModel ?? "").indexOf("/");
  return slash > 0 ? sessionModel.slice(0, slash) : undefined;
}

export function resolveAgentModelChoice(resolution: ModelModesResolution, agentName: string,
  sessionModel: string, sessionThinking: string): ResolvedModelChoice {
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
  const usesSessionModel = row.model === SESSION_CHOICE;
  const usesSessionThinking = row.thinking === SESSION_CHOICE;
  if (usesSessionModel) {
    return {
      mode: "anthropic", agent: agentName,
      model: session,
      thinking: usesSessionThinking ? thinkingSession : row.thinking,
      provider: providerFromSession(session),
      usesSessionModel: true, usesSessionThinking, usesSession: usesSessionModel && usesSessionThinking,
      mapped: Boolean(resolution.agents[agentName]),
    };
  }
  const chosen = splitModel(resolution.provider, row.model);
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
    const chosen = splitModel(resolution.provider, row.model);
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

export async function validateMappedModels(registry: ModelRegistryLike | undefined, resolution: ModelModesResolution):
  Promise<{ ok: boolean; problems: ModelValidationProblem[]; models: string[] }> {
  const rows = collectMappedModelRows(resolution);
  const problems: ModelValidationProblem[] = [];
  if (!registry) {
    problems.push({
      kind: "login", provider: resolution.provider, agents: rows.flatMap((row) => row.agents),
      message: "Pi's model registry is unavailable",
    });
    return { ok: false, problems, models: rows.map((row) => `${row.provider}/${row.modelId}`) };
  }
  const byProvider = new Map<string, MappedModelRow[]>();
  for (const row of rows) {
    const list = byProvider.get(row.provider) ?? [];
    list.push(row);
    byProvider.set(row.provider, list);
  }
  for (const [provider, providerRows] of byProvider) {
    const exists = await providerExists(registry, provider);
    if (exists === false) {
      problems.push({
        kind: "provider", provider, agents: providerRows.flatMap((row) => row.agents),
        message: `Provider ${provider} is not available in Pi`,
      });
    }
    let providerAuth = await providerAuthState(registry, provider);
    let anyFound = false;
    let authKnown = false;
    let authAnyFalse = false;
    for (const row of providerRows) {
      const found = registryFind(registry, provider, row.modelId);
      const matches = found && (found.id === undefined || found.id === row.modelId)
        && (found.provider === undefined || found.provider === provider);
      if (!matches) {
        problems.push({
          kind: "model", provider, model: `${provider}/${row.modelId}`, agents: [...row.agents],
          message: `Model ${provider}/${row.modelId} (used by ${row.agents.join(", ")}) does not exist on ${provider} in Pi`,
        });
        continue;
      }
      anyFound = true;
      const auth = modelAuthState(registry, found);
      if (auth !== undefined) {
        authKnown = true;
        if (!auth) authAnyFalse = true;
      }
    }
    if (providerAuth === undefined && authKnown) providerAuth = authAnyFalse ? false : true;
    if (providerAuth === undefined && anyFound && typeof registry.hasConfiguredAuth !== "function"
      && typeof registry.getProviderAuth !== "function" && typeof registry.getProviderAuthStatus !== "function") {
      providerAuth = false;
    }
    if (providerAuth === false) {
      problems.push({
        kind: "login", provider, agents: providerRows.flatMap((row) => row.agents),
        message: `No login for ${provider} in Pi`,
      });
    }
  }
  return { ok: problems.length === 0, problems, models: rows.map((row) => `${row.provider}/${row.modelId}`) };
}

export async function validateAgentModelChoice(registry: ModelRegistryLike | undefined,
  choice: ResolvedModelChoice): Promise<ModelValidationProblem[]> {
  if (choice.mode !== "anthropic" || choice.usesSessionModel || !choice.provider || !choice.providerModelId) return [];
  const minimal: ModelModesResolution = {
    mode: "anthropic", modeSource: "user", provider: choice.provider, providerSource: "data",
    agents: { [choice.agent]: { model: choice.model, thinking: choice.thinking } },
    defaultAgent: { model: SESSION_CHOICE, thinking: SESSION_CHOICE },
    dataPath: "", userPath: "", projectPath: "", userOverride: {}, projectOverride: {},
  };
  const result = await validateMappedModels(registry, minimal);
  return result.problems;
}

export function scopedModeCommand(mode: ModelMode, scope?: ModelModeScope | ModelModeSource | "default"): string {
  if (scope === "project") return `/model-mode ${mode} --project`;
  if (scope === "user" || scope === "all") return `/model-mode ${mode} --all`;
  return `/model-mode ${mode}`;
}

export function formatValidationErrors(problems: ModelValidationProblem[], targetMode: ModelMode = "anthropic",
  scope?: ModelModeScope | "default"): string {
  const target = scopedModeCommand(targetMode, scope);
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const problem of problems) {
    let line: string;
    if (problem.kind === "login") {
      line = `No login for ${problem.provider} in Pi. Run /login ${problem.provider}, then ${target} again.`;
    } else if (problem.kind === "provider") {
      line = `Provider ${problem.provider} is not available in Pi. Run /login ${problem.provider}, then ${target} again, or set "provider" in model-modes.json.`;
    } else {
      line = `${problem.message}. Run /login ${problem.provider} and check the model name or override it in model-modes.json, then ${target} again.`;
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
  const provider = choice.provider || (choice.providerModelId ? "" : providerFromSession(choice.model)) || "anthropic";
  const why = problems.length
    ? problems.map((problem) => problem.message).join("; ")
    : `model ${choice.model} was refused`;
  return `Agent ${agentName} cannot start on model ${choice.model}: ${why}. ` +
    `Two ways out: run /login ${provider} and retry, or run ${singleModeCommand(modeSource)} to use the session model. ` +
    "No fallback model was used.";
}

export function formatAgentRunFailure(agentName: string, choice: ResolvedModelChoice,
  reason: string, modeSource?: ModelModeSource): string {
  const provider = choice.provider || providerFromSession(choice.model) || "anthropic";
  const detail = String(reason ?? "").trim() || "the model was refused";
  if (detail.includes("/login") && detail.includes("/model-mode single")) return detail;
  return `Agent ${agentName} failed on model ${choice.model}: ${detail}. ` +
    `Two ways out: run /login ${provider} and retry, or run ${singleModeCommand(modeSource)} to use the session model. ` +
    "No fallback model was used.";
}

export interface SetModelModeOptions {
  cwd: string;
  agentDir?: string;
  scope?: ModelModeScope;
  mode: ModelMode;
  registry?: ModelRegistryLike;
  env?: NodeJS.ProcessEnv;
}

export interface SetModelModeResult {
  ok: boolean;
  changed: boolean;
  mode: ModelMode;
  scope: ModelModeScope;
  path: string;
  effectiveMode: ModelMode;
  effectiveModeSource: ModelModeSource;
  effectiveScope: "project" | "all";
  errors: string[];
  billingLine?: string;
  message: string;
}

export async function setModelMode(options: SetModelModeOptions): Promise<SetModelModeResult> {
  const cwd = resolve(options.cwd);
  const agentRoot = options.agentDir ?? agentDir();
  const env = options.env ?? process.env;
  const scope: ModelModeScope = options.scope === "project" ? "project" : "all";
  const paths = modelModesPaths(cwd, agentRoot);
  const { base, dataPath } = loadBase(cwd, agentRoot, env);
  const userRead = readOverrideRaw(paths.user);
  const projectRead = readOverrideRaw(paths.project);
  const targetPath = scope === "project" ? paths.project : paths.user;
  const raw = scope === "project" ? projectRead.raw : userRead.raw;
  const existingMode = (scope === "project" ? projectRead.override.mode : userRead.override.mode);
  const prospectiveRaw: Record<string, any> = { ...raw, mode: options.mode };
  const prospectiveOverride = parseOverrideObject(prospectiveRaw, targetPath);
  const validationResolution: ModelModesResolution = {
    ...mergeOverrides(base,
      scope === "all" ? prospectiveOverride : userRead.override,
      scope === "all" ? {} : prospectiveOverride),
    dataPath, userPath: paths.user, projectPath: paths.project,
    userOverride: scope === "all" ? prospectiveOverride : userRead.override,
    projectOverride: scope === "all" ? {} : prospectiveOverride,
  };
  const errors: string[] = [];
  // Going back to single never needs a login or model lookup; only switching to anthropic validates.
  if (options.mode === "anthropic") {
    const validation = await validateMappedModels(options.registry, validationResolution);
    if (!validation.ok) {
      errors.push(formatValidationErrors(validation.problems, "anthropic", scope));
    }
  }
  if (errors.length) {
    const current = buildResolution(cwd, agentRoot, env, userRead.override, projectRead.override);
    return {
      ok: false, changed: false, mode: options.mode, scope, path: targetPath,
      effectiveMode: current.mode, effectiveModeSource: current.modeSource,
      effectiveScope: current.modeSource === "project" ? "project" : "all",
      errors, message: `${errors.join("\n")}\nNothing changed; the mode is still ${current.mode}.`,
    };
  }
  let changed = false;
  if (existingMode !== options.mode || !existsSync(targetPath)) {
    writeOverrideRaw(targetPath, prospectiveRaw);
    changed = true;
  }
  const final = buildResolution(cwd, agentRoot, env);
  const effectiveScope: "project" | "all" = final.modeSource === "project" ? "project" : "all";
  const where = scope === "project"
    ? `for this project (${targetPath})`
    : `for all projects (${targetPath})`;
  let message = options.mode === "anthropic"
    ? `Model mode set to anthropic ${where}. Agents started after this use the Anthropic model map; the main session keeps its /model.`
    : `Model mode set to single ${where}. Every agent uses the session model and thinking level.`;
  if (final.modeSource === "project") {
    message += `\nChoice in effect: ${final.mode} for this project (project choice wins; ${paths.project}).`;
    if (scope === "all" && final.mode !== options.mode) {
      message += ` This project keeps ${final.mode} until you run /model-mode ${options.mode} --project.`;
    }
  } else if (final.modeSource === "user") {
    message += `\nChoice in effect: ${final.mode} for all projects (${paths.user}).`;
  } else {
    message += `\nChoice in effect: ${final.mode} for all projects (default; no mode override file yet).`;
  }
  const billingLine = options.mode === "anthropic" && final.provider === "anthropic" ? BILLING_LINE : undefined;
  if (billingLine) message += `\n${billingLine}`;
  return {
    ok: true, changed, mode: options.mode, scope, path: targetPath,
    effectiveMode: final.mode, effectiveModeSource: final.modeSource, effectiveScope,
    errors: [], ...(billingLine ? { billingLine } : {}), message,
  };
}

export function updateModelModesOverride(path: string, patch: ModelModesOverride): ModelModesOverride {
  const existing = readOverrideRaw(path);
  const mergedRaw: Record<string, any> = { ...existing.raw };
  if (patch.version !== undefined) mergedRaw.version = patch.version;
  if (patch.mode !== undefined) mergedRaw.mode = patch.mode;
  if (patch.provider !== undefined) mergedRaw.provider = patch.provider;
  if (patch.agents !== undefined) {
    const current = isRecord(existing.raw.agents) ? existing.raw.agents : {};
    mergedRaw.agents = { ...current, ...patch.agents };
  }
  const parsed = parseOverrideObject(mergedRaw, path);
  writeOverrideRaw(path, mergedRaw);
  return parsed;
}

export function renderModelModeStatus(options: {
  cwd: string;
  agentDir?: string;
  sessionModel: string;
  sessionThinking: string;
  agentNames?: string[];
  env?: NodeJS.ProcessEnv;
}): string {
  const agentRoot = options.agentDir ?? agentDir();
  const resolution = loadModelModes({ cwd: options.cwd, agentDir: agentRoot, env: options.env });
  const scopeLabel = resolution.modeSource === "project" ? "this project" : "all projects";
  const scopeDetail = resolution.modeSource === "project"
    ? `project choice wins over all projects (${resolution.projectPath})`
    : resolution.modeSource === "user"
      ? `user file ${resolution.userPath}`
      : `default single; user file ${resolution.userPath}; project file ${resolution.projectPath}`;
  const lines = [
    `Mode: ${resolution.mode}`,
    `Choice: ${scopeLabel} — ${scopeDetail}`,
    `Anthropic-mode provider: ${resolution.provider}${resolution.providerSource === "data" ? " (map default)" : ` (${resolution.providerSource} override)`}`,
    "Running and resumed agents keep the model they started with; changes apply to agents started after the switch.",
    "Agents:",
  ];
  const names: string[] = [];
  const addName = (name: string) => { if (name && !names.includes(name)) names.push(name); };
  for (const name of Object.keys(resolution.agents)) addName(name);
  for (const name of options.agentNames ?? []) addName(name);
  const anthropicPreview = resolution.mode === "single"
    ? { ...resolution, mode: "anthropic" as ModelMode }
    : resolution;
  for (const name of names) {
    const choice = resolveAgentModelChoice(resolution, name, options.sessionModel, options.sessionThinking);
    const modelNote = choice.usesSessionModel ? " (session model)" : "";
    const thinkingNote = choice.usesSessionThinking ? " (session)" : "";
    let line = `- ${name}: ${choice.model}${modelNote}, thinking ${choice.thinking}${thinkingNote}`;
    if (resolution.mode === "single") {
      const preview = resolveAgentModelChoice(anthropicPreview, name, options.sessionModel, options.sessionThinking);
      const previewModelNote = preview.usesSessionModel ? " (session model)" : "";
      const previewThinkingNote = preview.usesSessionThinking ? " (session)" : "";
      line += `; anthropic mode: ${preview.model}${previewModelNote}, thinking ${preview.thinking}${previewThinkingNote}`;
    }
    lines.push(line);
  }
  return lines.join("\n");
}
