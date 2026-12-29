// Model modes: single default, opt-in Anthropic map, overrides, validation, command, runtime, resume.
import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgent } from "../pwf/plugin/agents.ts";
import { createIssue, loadIssue } from "../pwf/plugin/issues.ts";
import {
  BILLING_LINE, formatAgentRunFailure, formatAgentStartFailure,
  loadModelModes, modelModesPaths, renderModelModeStatus, resolveAgentModelChoice,
  resolveAgentModelChoiceWithRegistry, setModelMode,
  validateAgentModelChoice, validateMappedModels,
} from "../pwf/plugin/model-modes.ts";
import { registerGuards } from "../pwf/plugin/guards.ts";
import { storeModelDecision } from "../pwf/plugin/hook-approval.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
const PI_STUB = `
export class CustomEditor { constructor() {} render() { return []; } invalidate() {} }
export const SettingsManager = { create: () => ({}) };
export class DefaultPackageManager { async resolve() { return { extensions: globalThis.PWF_TEST_EXTENSIONS ?? [] }; } }
`;
// The parts of Pi that the picker is built from, as small as the tests need them.
const TUI_STUB = `
export class Input { focused = false; value = ""; getValue() { return this.value; }
  handleInput(data) { this.value = data === "\\x7f" ? this.value.slice(0, -1) : this.value + data; } render() { return ["> " + this.value]; } }
export const fuzzyFilter = (items, query, text) =>
  items.filter((item) => query.toLowerCase().split(/[\\s/]+/).every((word) => text(item).toLowerCase().includes(word)));
export const getSelectPageIndex = (keys, data, at, count, size) => {
  const by = keys.matches(data, "tui.select.pageUp") ? -size : keys.matches(data, "tui.select.pageDown") ? size : 0;
  return by ? Math.max(0, Math.min(count - 1, at + by)) : undefined;
};
export const wrapTextWithAnsi = (text, width) => text.match(new RegExp("\\\\S.{0," + (width - 1) + "}(?= |$)", "g")) ?? [];
`;
const AI_STUB = `
export const getSupportedThinkingLevels = (model) => !model.reasoning ? ["off"]
  : ["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    return mapped !== null && (!["xhigh", "max"].includes(level) || mapped !== undefined);
  });
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: "data:text/javascript," + encodeURIComponent(PI_STUB), shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-tui") {
      return { url: "data:text/javascript," + encodeURIComponent(TUI_STUB), shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-ai") {
      return { url: "data:text/javascript," + encodeURIComponent(AI_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolated(t: any) {
  const keys = new Set<string>(["HOME", "PI_CODING_AGENT_DIR", "PATH", "WORKFORCE_SUBAGENTS_DIR",
    "PWF_AGENT_MODELS_FILE", "PWF_TEST_ARGV", "PWF_TEST_STARTS", "PWF_TEST_RELEASE"]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_")) keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_")) delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-model-modes-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const bin = join(root, "bin");
  for (const directory of [home, agent, project, subagents, bin]) mkdirSync(directory, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.PATH = bin + ":" + (process.env.PATH || "");
  process.env.PI_WORKFORCE_BG = "off";
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bin };
}

/** The user agreed to what the project's file says now. */
function agree(project: string, agent: string): void {
  storeModelDecision(project, loadModelModes({ cwd: project, agentDir: agent }).ignored!.sha256, "yes");
}

/** A window in which the user says yes to the models. */
const withYes = (ctx: any): any => ({ ...ctx, mode: "tui", ui: { ...ctx.ui, select: async () => "Use these models" } });

async function waitFor(check: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function installAgent(agentRoot: string, name: string, options: { spawn?: boolean; readonly?: boolean } = {}): void {
  const dir = join(agentRoot, "workforce", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\nspawn: ${options.spawn ? "true" : "false"}\nreadonly: ${options.readonly === false ? "false" : "true"}\n---\nWork as ${name}.\n`);
}

function installFakePi(root: string): void {
  writeFileSync(join(root, "bin", "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "if (process.env.PWF_TEST_ARGV) fs.appendFileSync(process.env.PWF_TEST_ARGV, JSON.stringify(args) + '\\n');",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "const run = async (prompt) => {",
    "  if (process.env.PWF_TEST_STARTS) fs.appendFileSync(process.env.PWF_TEST_STARTS, prompt + '\\n');",
    "  if (prompt === 'hold' || prompt.startsWith('hold\\n')) {",
    "    while (!fs.existsSync(process.env.PWF_TEST_RELEASE)) await new Promise((r) => setTimeout(r, 20));",
    "  }",
    "  emit({ type: 'session', id: 'child-' + process.pid });",
    "  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'OK:' + prompt }] } });",
    "  emit({ type: 'agent_settled', aborted: false });",
    "  if (mode === 'rpc') { process.stdin.pause(); process.stdin.destroy(); }",
    "};",
    "if (mode === 'rpc') {",
    "  let buffer = ''; let started = false;",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    "    buffer += chunk; let index;",
    "    while ((index = buffer.indexOf('\\n')) >= 0) {",
    "      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);",
    "      if (!line.trim()) continue;",
    "      let record; try { record = JSON.parse(line); } catch { continue; }",
    "      if (record.type === 'prompt' && !started) {",
    "        started = true;",
    "        if (String(record.message ?? '').startsWith('fail')) {",
    "          emit({ type: 'response', id: record.id, command: 'prompt', success: false, error: 'simulated child failure' });",
    "          return;",
    "        }",
    "        emit({ type: 'response', id: record.id, command: 'prompt', success: true, data: { disposition: 'started' } });",
    "        run(String(record.message ?? ''));",
    "      }",
    "    }",
    "  });",
    "} else { run(args[args.length - 1] || ''); }",
  ].join("\n") + "\n", { mode: 0o755 });
}

function makeRegistry(options: {
  models?: Record<string, string[]>;
  configured?: boolean;
  providerConfigured?: boolean | Record<string, boolean>;
  missing?: string[];
  list?: boolean;
  listMethod?: "getAvailable" | "getAllModels" | "getModels";
  listShape?: "array" | "data" | "models";
  listAsync?: boolean;
  opaqueModels?: Record<string, any[]>;
  providers?: string[];
} = {}) {
  const models = options.models ?? {
    anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
    radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
  };
  const missing = new Set(options.missing ?? []);
  const entries: Array<{ provider: string; id: string }> = [];
  const opaque = options.opaqueModels ?? {};
  for (const [provider, ids] of Object.entries(models)) {
    for (const id of ids) entries.push({ provider, id });
  }
  for (const [provider, values] of Object.entries(opaque)) {
    for (const value of values) entries.push({ provider, id: String(value.id ?? value.modelId ?? ""), raw: value } as any);
  }
  const listPayload = () => {
    const list = entries
      .filter((entry) => !missing.has(`${entry.provider}/${entry.id}`))
      .map((entry: any) => entry.raw ?? { provider: entry.provider, id: entry.id });
    if (options.listShape === "data") return { data: list };
    if (options.listShape === "models") return { models: list };
    return list;
  };
  const registry: any = {
    find(provider: string, modelId: string) {
      if (missing.has(`${provider}/${modelId}`)) return undefined;
      if (!(models[provider] ?? []).includes(modelId)) return undefined;
      return { provider, id: modelId };
    },
    hasConfiguredAuth() { return options.configured !== false; },
    getProvider(provider: string) {
      if (options.providers) return options.providers.includes(provider) ? { id: provider } : undefined;
      return models[provider] || opaque[provider] ? { id: provider } : undefined;
    },
    getProviderAuthStatus(provider: string) {
      if (typeof options.providerConfigured === "object") {
        return { configured: options.providerConfigured[provider] ?? false };
      }
      return { configured: options.providerConfigured ?? options.configured !== false };
    },
  };
  if (options.list) {
    const method = options.listMethod ?? "getAvailable";
    registry[method] = () => options.listAsync ? Promise.resolve(listPayload()) : listPayload();
  }
  if (options.providers) registry.getProviders = () => options.providers;
  return registry;
}

async function createSubagentHost(project: string, session: string,
  options: { hasUI?: boolean; registry?: any; model?: string; thinking?: string } = {}) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    sendMessage(message: any, sendOptions: any) { messages.push({ message, options: sendOptions }); },
    sendUserMessage: async () => {},
  };
  const notifications: string[] = [];
  const ctx: any = {
    cwd: project, hasUI: options.hasUI !== false, mode: options.hasUI === false ? "print" : "rpc",
    model: { provider: "stub", id: "session-model" }, thinkingLevel: options.thinking ?? "low",
    sessionManager: { getSessionId: () => session },
    modelRegistry: options.registry,
    ui: { notify(message: string) { notifications.push(message); }, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const { registerSubagentTool } = await import("../pwf/plugin/subagent.ts");
  const runtime = registerSubagentTool(pi);
  return { pi, ctx, tools, commands, messages, notifications, handlers, runtime };
}

function readArgLines(path: string): string[][] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

const EXPECTED_ROWS: Array<[string, string, string]> = [
  ["coder", "claude-opus-5-6", "high"],
  ["designer", "claude-opus-5-6", "medium"],
  ["lead", "claude-sonnet-5-6", "high"],
  ["worker", "claude-sonnet-5-6", "medium"],
  ["writer", "claude-sonnet-5-6", "medium"],
  ["advisor", "claude-fable-5-2", "high"],
  ["code-design-advisor", "claude-opus-5-6", "high"],
  ["deadcode-gardener", "claude-opus-5-6", "high"],
  ["tester", "claude-opus-5-6", "high"],
  ["researcher", "claude-sonnet-5-6", "medium"],
  ["reviewer", "claude-sonnet-5-6", "medium"],
  ["juror", "session", "session"],
  ["doctrine-auditor", "session", "session"],
];

test("data map has every claude-workforce row and single mode inherits the session model", { concurrency: false }, (t) => {
  const { agent, project } = isolated(t);
  const data = JSON.parse(readFileSync(join(process.cwd(), "pwf", "data", "agent-models.json"), "utf8"));
  assert.equal(data.defaultMode, "single");
  assert.equal(data.provider, "anthropic");
  assert.deepEqual(Object.keys(data.agents).sort(), EXPECTED_ROWS.map(([name]) => name).sort());
  for (const [name, model, thinking] of EXPECTED_ROWS) {
    assert.deepEqual(data.agents[name], { model, thinking }, `row ${name}`);
  }
  const resolution = loadModelModes({ cwd: project, agentDir: agent });
  assert.equal(resolution.mode, "single");
  assert.equal(resolution.provider, "anthropic");
  const choice = resolveAgentModelChoice(resolution, "coder", "stub/session-model", "low");
  assert.equal(choice.mode, "single");
  assert.equal(choice.model, "stub/session-model");
  assert.equal(choice.thinking, "low");
  assert.equal(choice.usesSession, true);
});

test("every map row reaches the child --model and --thinking; print/no-UI follows the map", { concurrency: false, timeout: 30000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  for (const [name] of EXPECTED_ROWS) installAgent(agent, name);
  installAgent(agent, "custom-agent");
  installFakePi(root);
  const argvFile = join(root, "argv.jsonl");
  process.env.PWF_TEST_ARGV = argvFile;
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.user, { mode: "anthropic" });
  createIssue(project, "rows", "Row proof");
  const host = await createSubagentHost(project, "rows", { hasUI: false, registry: makeRegistry() });
  const index = new Map(EXPECTED_ROWS.map(([name]) => [name, EXPECTED_ROWS.findIndex(([n]) => n === name)]));
  for (const [name, model, thinking] of EXPECTED_ROWS) {
    const result = await host.tools.get("subagent").execute("call-" + name,
      { agent: name, prompt: "row " + name, description: "row " + name }, undefined, undefined, host.ctx);
    assert.equal(result.details.status, "completed", `${name}: ${JSON.stringify(result)}`);
  }
  const lines = readArgLines(argvFile);
  assert.equal(lines.length, EXPECTED_ROWS.length);
  for (const [name, model, thinking] of EXPECTED_ROWS) {
    const args = lines[index.get(name)!];
    const expectedModel = model === "session" ? "stub/session-model" : `anthropic/${model}`;
    const expectedThinking = thinking === "session" ? "low" : thinking;
    assert.equal(argValue(args, "--model"), expectedModel, `${name} model`);
    assert.equal(argValue(args, "--thinking"), expectedThinking, `${name} thinking`);
  }
  const customResult = await host.tools.get("subagent").execute("call-custom",
    { agent: "custom-agent", prompt: "custom", description: "custom row" }, undefined, undefined, host.ctx);
  assert.equal(customResult.details.status, "completed");
  const customArgs = readArgLines(argvFile).at(-1)!;
  assert.equal(argValue(customArgs, "--model"), "stub/session-model", "custom project agent defaults to session model");
  assert.equal(argValue(customArgs, "--thinking"), "low");
});

test("override order is default < user < project and provider radius resolves mapped rows", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(agent, "workforce"), { recursive: true });
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  writeChoice(paths.user, {
    mode: "anthropic",
    provider: "radius",
    agents: {
      coder: { thinking: "low" },
      worker: { model: "claude-opus-5-6" },
      custom: { model: "claude-sonnet-5-6", thinking: "high" },
    },
  });
  writeFileSync(paths.project, JSON.stringify({
    provider: "anthropic",
    agents: { coder: { model: "claude-sonnet-5-6" } },
  }, null, 2) + "\n");
  agree(project, agent);
  const resolution = loadModelModes({ cwd: project, agentDir: agent });
  assert.equal(resolution.mode, "anthropic");
  assert.equal(resolution.modeSource, "user");
  assert.equal(resolution.provider, "anthropic");
  assert.equal(resolution.providerSource, "project");
  assert.deepEqual(resolution.agents.coder, { model: "claude-sonnet-5-6", thinking: "low" });
  assert.deepEqual(resolution.agents.worker, { model: "claude-opus-5-6", thinking: "medium" });
  assert.deepEqual(resolution.agents.custom, { model: "claude-sonnet-5-6", thinking: "high" });
  assert.equal(resolution.agents.advisor.model, "claude-fable-5-2");

  // Project mode wins over the user mode, and radius is a working provider override.
  writeChoice(paths.user, { mode: "single", agents: { worker: { thinking: "low" } } });
  writeFileSync(paths.project, JSON.stringify({
    mode: "anthropic", provider: "radius",
    agents: { advisor: { model: "claude-opus-5-6", thinking: "high" } },
  }, null, 2) + "\n");
  agree(project, agent);
  const radius = loadModelModes({ cwd: project, agentDir: agent });
  assert.equal(radius.mode, "anthropic");
  assert.equal(radius.modeSource, "project");
  assert.equal(radius.provider, "radius");
  const coder = resolveAgentModelChoice(radius, "coder", "stub/session-model", "low");
  const worker = resolveAgentModelChoice(radius, "worker", "stub/session-model", "low");
  assert.equal(coder.model, "radius/claude-opus-5-6");
  assert.equal(coder.thinking, "high");
  assert.equal(worker.model, "radius/claude-sonnet-5-6");
  assert.equal(worker.thinking, "low");
  const validation = await validateMappedModels(makeRegistry({
    models: { radius: ["claude-opus-5-6", "claude-sonnet-5-6"] }, configured: true,
  }), radius);
  assert.equal(validation.ok, true, JSON.stringify(validation.problems));
  assert.ok(validation.models.includes("radius/claude-opus-5-6"));
  assert.ok(validation.models.includes("radius/claude-sonnet-5-6"));
});

test("converter-shaped project rows leave single mode unchanged and apply only in anthropic mode", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  // Exact shape written by pwf convert --accept-model-rows: only an agents map, no mode/provider.
  writeFileSync(paths.project, JSON.stringify({
    agents: {
      "shop-coder": { model: "claude-opus-5-6", thinking: "high" },
      "report-writer": { model: "claude-sonnet-5-6", thinking: "medium" },
    },
  }, null, 2) + "\n");
  const single = loadModelModes({ cwd: project, agentDir: agent });
  assert.equal(single.mode, "single");
  assert.deepEqual(single.agents["shop-coder"], { model: "claude-opus-5-6", thinking: "high" });
  const singleChoice = resolveAgentModelChoice(single, "shop-coder", "stub/session-model", "low");
  assert.equal(singleChoice.model, "stub/session-model");
  assert.equal(singleChoice.thinking, "low");
  assert.equal(singleChoice.usesSession, true);

  const switched = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", scope: "project", registry: makeRegistry(),
  });
  assert.equal(switched.ok, true, switched.message);
  const anthropic = loadModelModes({ cwd: project, agentDir: agent });
  assert.equal(anthropic.mode, "anthropic");
  const coder = resolveAgentModelChoice(anthropic, "shop-coder", "stub/session-model", "low");
  assert.equal(coder.model, "anthropic/claude-opus-5-6");
  assert.equal(coder.thinking, "high");
  const writer = resolveAgentModelChoice(anthropic, "report-writer", "stub/session-model", "low");
  assert.equal(writer.model, "anthropic/claude-sonnet-5-6");
  assert.equal(writer.thinking, "medium");
  const saved = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.equal(saved.mode, "anthropic");
  assert.deepEqual(saved.agents["shop-coder"], { model: "claude-opus-5-6", thinking: "high" });
  assert.deepEqual(Object.keys(saved.agents).sort(), ["report-writer", "shop-coder"],
    "switch injects no base-map agent rows into the override");
});

test("switching to anthropic refuses missing login or model, changes nothing, and prints the current billing warning on success", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  const noLogin = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", scope: "all",
    registry: makeRegistry({ configured: false }),
  });
  assert.equal(noLogin.ok, false);
  assert.equal(noLogin.changed, false);
  assert.equal(existsSync(paths.user), false, "failed switch writes no override");
  assert.match(noLogin.message, /No login for anthropic/);
  assert.match(noLogin.message, /\/login anthropic/);
  assert.match(noLogin.message, /\/model-mode anthropic --all again/);
  assert.match(noLogin.message, /Nothing changed; the mode is still single/);
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).mode, "single");

  const unknown = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", scope: "project",
    registry: makeRegistry({ missing: ["anthropic/claude-fable-5-2"] }),
  });
  assert.equal(unknown.ok, false);
  assert.equal(existsSync(paths.project), false);
  assert.match(unknown.message, /anthropic\/claude-fable-5-2/);
  assert.match(unknown.message, /advisor/);
  assert.ok(unknown.message.includes(join(process.cwd(), "pwf", "data", "agent-models.json")));
  assert.doesNotMatch(unknown.message, /\/login/, "anthropic is logged in, so no /login hint");
  assert.match(unknown.message, /\/model-mode anthropic --project again/);

  const ok = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", scope: "all",
    registry: makeRegistry(),
  });
  assert.equal(ok.ok, true, ok.message);
  assert.equal(ok.changed, true);
  assert.equal(JSON.parse(readFileSync(paths.user, "utf8")).mode, "anthropic");
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).mode, "anthropic");
  assert.equal(BILLING_LINE,
    "Billing: with a Claude subscription login, Pi's use is billed per token as extra usage, " +
    "not from your plan limits (https://claude.ai/settings/usage). An API key is billed per token as well.");
  assert.equal(ok.message.split(BILLING_LINE).length - 1, 1, "one billing line");
  assert.ok(ok.message.includes(BILLING_LINE));
  assert.match(ok.message, /with a Claude subscription login/);
  assert.match(ok.message, /API key is billed per token as well/);
  assert.doesNotMatch(ok.message, /Anthropic subscription auth is active|Disable this warning|CHANGELOG|warnings\.anthropicExtraUsage/);
  assert.match(ok.message, /Choice in effect: anthropic for all projects/);
});

test("switching to single never validates login or models, even with a project anthropic choice and login gone", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  writeFileSync(paths.project, JSON.stringify({
    mode: "anthropic", provider: "radius",
    agents: { advisor: { model: "claude-opus-5-6", thinking: "high" } },
  }, null, 2) + "\n");
  const loggedOut = makeRegistry({ configured: false, providerConfigured: false });
  const projectSingle = await setModelMode({
    cwd: project, agentDir: agent, mode: "single", scope: "project", registry: loggedOut,
  });
  assert.equal(projectSingle.ok, true, projectSingle.message);
  assert.equal(projectSingle.changed, true);
  assert.equal(projectSingle.effectiveMode, "single");
  const saved = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.equal(saved.mode, "single");
  assert.equal(saved.provider, "radius");
  assert.equal(saved.agents.advisor.model, "claude-opus-5-6");
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).mode, "single");

  writeFileSync(paths.project, JSON.stringify({ mode: "anthropic" }, null, 2) + "\n");
  const allSingle = await setModelMode({
    cwd: project, agentDir: agent, mode: "single", scope: "all", registry: loggedOut,
  });
  assert.equal(allSingle.ok, true, allSingle.message);
  assert.equal(JSON.parse(readFileSync(paths.user, "utf8")).mode, "single");

  writeFileSync(paths.project, JSON.stringify({ mode: "anthropic" }, null, 2) + "\n");
  const refused = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", scope: "project", registry: loggedOut,
  });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /No login for anthropic/);
  assert.match(refused.message, /\/model-mode anthropic --project again/);
  assert.doesNotMatch(refused.message, /\/model-mode anthropic again/);
  assert.equal(JSON.parse(readFileSync(paths.project, "utf8")).mode, "anthropic", "refusal leaves project mode untouched");
});

test("a non-anthropic provider gets its own billing line instead of the Anthropic one", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  writeFileSync(paths.project, JSON.stringify({
    provider: "radius",
    agents: { advisor: { model: "claude-opus-5-6", thinking: "high" } },
  }, null, 2) + "\n");
  const switched = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", scope: "project", registry: makeRegistry(),
  });
  assert.equal(switched.ok, true, switched.message);
  assert.equal(switched.billingLine, "Billed by radius.");
  assert.match(switched.message, /Billed by radius\./);
  assert.doesNotMatch(switched.message, /Billing:/);
  assert.match(switched.message, /^Agents use Anthropic models through your radius login/m);
  assert.match(switched.message, /Model mode set to anthropic for this project/);
});

test("switch and login validation make no model call or network request", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const calls: string[] = [];
  const base = makeRegistry();
  const registry: any = {
    ...base,
    complete() { calls.push("complete"); throw new Error("complete must not be called during validation"); },
    stream() { calls.push("stream"); throw new Error("stream must not be called during validation"); },
    streamSimple() { calls.push("streamSimple"); throw new Error("streamSimple must not be called during validation"); },
    generate() { calls.push("generate"); throw new Error("generate must not be called during validation"); },
  };
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("network fetch must not be called during validation");
  }) as any;
  try {
    const switched = await setModelMode({
      cwd: project, agentDir: agent, mode: "anthropic", scope: "all", registry,
    });
    assert.equal(switched.ok, true, switched.message);
    const resolution = loadModelModes({ cwd: project, agentDir: agent });
    const validation = await validateMappedModels(registry, resolution);
    assert.equal(validation.ok, true, JSON.stringify(validation.problems));
    const choice = resolveAgentModelChoice(resolution, "coder", "stub/session-model", "low");
    assert.deepEqual(await validateAgentModelChoice(registry, choice), []);
    assert.deepEqual(calls, []);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("status shows each agent model and thinking and whether the choice is project or all", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const single = await renderModelModeStatus({
    cwd: project, agentDir: agent,
    sessionModel: "stub/session-model", sessionThinking: "low",
    agents: [{ name: "custom-agent" }],
  });
  assert.equal(single.split("\n")[0], "Agents use the session's model (stub/session-model)");
  assert.match(single, /^Mode: single$/m);
  assert.match(single, /^Choice: all projects/m);
  assert.match(single, /- coder: stub\/session-model \(session model\), thinking low \(session\)/);
  assert.match(single, /- code-design-advisor: stub\/session-model/);
  assert.match(single, /- deadcode-gardener: stub\/session-model/);
  assert.match(single, /- custom-agent: stub\/session-model/);
  assert.match(single, /- coder: stub\/session-model \(session model\), thinking low \(session\); anthropic mode: anthropic\/claude-opus-5-6, thinking high/);
  assert.match(single, /- worker: .*; anthropic mode: anthropic\/claude-sonnet-5-6, thinking medium/);
  assert.match(single, /- juror: .*; anthropic mode: stub\/session-model \(session model\), thinking low \(session\)/);
  assert.match(single, /- custom-agent: .*; anthropic mode: stub\/session-model \(session model\), thinking low \(session\)/);

  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  writeFileSync(paths.project, JSON.stringify({
    mode: "anthropic", provider: "radius",
    agents: { advisor: { model: "claude-opus-5-6", thinking: "high" } },
  }, null, 2) + "\n");
  agree(project, agent);
  const anthropic = await renderModelModeStatus({
    cwd: project, agentDir: agent,
    sessionModel: "stub/session-model", sessionThinking: "low",
    agents: [{ name: "custom-agent" }],
  });
  assert.equal(anthropic.split("\n")[0], "Agents use Anthropic models through your radius login");
  assert.match(anthropic, /^Mode: anthropic$/m);
  assert.match(anthropic, /Billed by radius\./);
  assert.match(anthropic, /^Choice: this project/m);
  assert.match(anthropic, /project choice wins/);
  assert.match(anthropic, /Anthropic-mode provider: radius \(project override\)/);
  assert.match(anthropic, /- coder: radius\/claude-opus-5-6, thinking high/);
  assert.match(anthropic, /- worker: radius\/claude-sonnet-5-6, thinking medium/);
  assert.match(anthropic, /- juror: stub\/session-model \(session model\), thinking low \(session\)/);
  assert.match(anthropic, /- custom-agent: stub\/session-model/);
});

test("single-mode headers name the session model and anthropic-mode provider follows as what would be used", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const registry = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true },
  });
  const status = await renderModelModeStatus({
    cwd: project, agentDir: agent, sessionModel: "openai/gpt-9", sessionThinking: "medium", registry,
  });
  const statusLines = status.split("\n");
  assert.equal(statusLines[0], "Agents use the session's model (openai/gpt-9)");
  assert.ok(statusLines.findIndex((line) => line.startsWith("Anthropic-mode provider: anthropic")) > 0,
    "anthropic-mode provider follows the single-mode header");
  assert.doesNotMatch(status, /through your .* login/);

  const toAnthropic = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project",
    sessionModel: "openai/gpt-9", registry,
  });
  assert.equal(toAnthropic.ok, true, toAnthropic.message);
  assert.equal(toAnthropic.message.split("\n")[0], "Agents use Anthropic models through your radius login");

  const toSingle = await setModelMode({
    cwd: project, agentDir: agent, mode: "single", scope: "project", sessionModel: "openai/gpt-9", registry,
  });
  assert.equal(toSingle.ok, true, toSingle.message);
  const singleLines = toSingle.message.split("\n");
  assert.equal(singleLines[0], "Agents use the session's model (openai/gpt-9)");
  assert.ok(singleLines.findIndex((line) => line.startsWith("Anthropic-mode provider: radius")) > 0,
    "anthropic-mode provider follows the single-mode header");
  assert.doesNotMatch(toSingle.message, /through your radius login/);

  const provider = await setModelMode({
    cwd: project, agentDir: agent, provider: "radius", scope: "all",
    sessionModel: "openai/gpt-9", registry,
  });
  assert.equal(provider.ok, true, provider.message);
  const providerLines = provider.message.split("\n");
  assert.equal(providerLines[0], "Agents use the session's model (openai/gpt-9)");
  assert.ok(providerLines.findIndex((line) => line.startsWith("Anthropic-mode provider: radius")) > 0);
  assert.match(provider.message, /\/model-mode anthropic --all/);
  assert.doesNotMatch(provider.message, /through your radius login/);
});

test("a handbook naming model or thinking is still refused", { concurrency: false }, (t) => {
  const { root } = isolated(t);
  for (const field of ["model: claude-opus-5-6", "thinking: high", "effort: max"]) {
    const path = join(root, `bad-${field.split(":")[0]}.md`);
    writeFileSync(path, `---\nname: bad\ndescription: x\n${field}\n---\nBody\n`);
    assert.throws(() => parseAgent(path), /inherit model\/thinking/);
  }
});

test("switching while a background agent runs leaves it on its model, and resume keeps the original model and thinking", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  const argvFile = join(root, "argv.jsonl");
  const startsFile = join(root, "starts.txt");
  const release = join(root, "release");
  process.env.PWF_TEST_ARGV = argvFile;
  process.env.PWF_TEST_STARTS = startsFile;
  process.env.PWF_TEST_RELEASE = release;
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.user, { mode: "anthropic" });
  createIssue(project, "resume-session", "Run and resume");
  const host = await createSubagentHost(project, "resume-session", { registry: makeRegistry() });

  const started = await host.tools.get("subagent").execute("call-hold",
    { agent: "worker", prompt: "hold", description: "hold work" }, undefined, undefined, host.ctx);
  assert.equal(started.details.status, "running");
  const spawnId = started.details.spawnId;
  await waitFor(() => existsSync(startsFile) && readFileSync(startsFile, "utf8").includes("hold"), 4000, "child started");
  const live = host.runtime.listedAgentSnapshots("resume-session").find((row) => row.spawnId === spawnId)!;
  assert.equal(live.model, "anthropic/claude-sonnet-5-6");
  assert.equal(live.modelMode, "anthropic");

  // Switch back to single while the agent is still running.
  const switched = await setModelMode({
    cwd: project, agentDir: agent, mode: "single", scope: "all", registry: makeRegistry(),
  });
  assert.equal(switched.ok, true);
  const afterSwitch = host.runtime.listedAgentSnapshots("resume-session").find((row) => row.spawnId === spawnId)!;
  assert.equal(afterSwitch.model, "anthropic/claude-sonnet-5-6", "running agent keeps its started model");
  assert.equal(argValue(readArgLines(argvFile)[0], "--model"), "anthropic/claude-sonnet-5-6");

  writeFileSync(release, "go\n");
  await waitFor(() => host.messages.length === 1, 6000, "first result");
  const finished = host.runtime.listedAgentSnapshots("resume-session").find((row) => row.spawnId === spawnId)!;
  assert.equal(finished.model, "anthropic/claude-sonnet-5-6");

  // Change the override rows/mode before resuming; the retained agent follows what it started with.
  writeFileSync(paths.project, JSON.stringify({
    mode: "anthropic", provider: "anthropic",
    agents: { worker: { model: "claude-opus-5-6", thinking: "high" } },
  }, null, 2) + "\n");
  const resumed = await host.runtime.sendAgentMessage(host.ctx, spawnId, "follow up");
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  await waitFor(() => host.messages.length === 2, 6000, "resumed result");
  const calls = readArgLines(argvFile);
  assert.equal(calls.length, 2, "resume started one more child");
  assert.equal(argValue(calls[0], "--model"), "anthropic/claude-sonnet-5-6");
  assert.equal(argValue(calls[0], "--thinking"), "medium");
  assert.equal(argValue(calls[1], "--model"), "anthropic/claude-sonnet-5-6", "resume keeps original model");
  assert.equal(argValue(calls[1], "--thinking"), "medium", "resume keeps original thinking");
});

test("background async run failures name the effective single-mode command scope", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  const paths = modelModesPaths(project, agent);

  // All-projects (user) choice: the failure text names --all, not --project.
  writeChoice(paths.user, { mode: "anthropic" });
  createIssue(project, "bg-fail-all", "Background failure all");
  const allHost = await createSubagentHost(project, "bg-fail-all", { registry: makeRegistry() });
  const allStarted = await allHost.tools.get("subagent").execute("call-bg-fail-all",
    { agent: "worker", prompt: "fail all", description: "background fail all" }, undefined, undefined, allHost.ctx);
  assert.equal(allStarted.details.status, "running");
  await waitFor(() => allHost.messages.length === 1, 6000, "background all-scope failure");
  const allText = allHost.messages[0].message.content;
  assert.match(allText, /simulated child failure/);
  assert.match(allText, /\/model-mode single --all/);
  assert.doesNotMatch(allText, /\/model-mode single --project/);

  // Project choice wins over the user file: the failure text names --project.
  writeFileSync(paths.project, JSON.stringify({ mode: "anthropic" }, null, 2) + "\n");
  createIssue(project, "bg-fail-project", "Background failure project");
  const projectHost = await createSubagentHost(project, "bg-fail-project", { registry: makeRegistry() });
  const projectStarted = await projectHost.tools.get("subagent").execute("call-bg-fail-project",
    { agent: "worker", prompt: "fail project", description: "background fail project" }, undefined, undefined, projectHost.ctx);
  assert.equal(projectStarted.details.status, "running");
  await waitFor(() => projectHost.messages.length === 1, 6000, "background project-scope failure");
  const projectText = projectHost.messages[0].message.content;
  assert.match(projectText, /simulated child failure/);
  assert.match(projectText, /\/model-mode single --project/);
  assert.doesNotMatch(projectText, /\/model-mode single --all/);

  // Resuming the retained background agent keeps the original project scope text.
  const resumed = await projectHost.runtime.sendAgentMessage(projectHost.ctx, projectStarted.details.spawnId, "fail again");
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  await waitFor(() => projectHost.messages.length === 2, 6000, "resumed background failure");
  const resumedText = projectHost.messages[1].message.content;
  assert.match(resumedText, /simulated child failure/);
  assert.match(resumedText, /\/model-mode single --project/);
  assert.doesNotMatch(resumedText, /\/model-mode single --all/);
});

test("agent start failure names the model and gives the two ways out without spawning or falling back", { concurrency: false, timeout: 10000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "coder", { readonly: false });
  installFakePi(root);
  const argvFile = join(root, "argv.jsonl");
  process.env.PWF_TEST_ARGV = argvFile;
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.user, { mode: "anthropic" });
  createIssue(project, "fail-session", "Start failure");
  const host = await createSubagentHost(project, "fail-session", {
    hasUI: false, registry: makeRegistry({ configured: false }),
  });
  const result = await host.tools.get("subagent").execute("call-fail",
    { agent: "coder", prompt: "work", description: "fail model" }, undefined, undefined, host.ctx);
  assert.equal(result.isError, true);
  assert.equal(result.details.status, "failed");
  const text = result.content[0].text;
  assert.match(text, /anthropic\/claude-opus-5-6/);
  assert.match(text, /\/login anthropic/);
  assert.match(text, /\/model-mode single --all/);
  assert.doesNotMatch(text, /\/model-mode single --project/);
  assert.match(text, /No fallback model was used/);
  assert.equal(readArgLines(argvFile).length, 0, "no child pi was launched");
  assert.equal(loadIssue(project, "fail-session", "i1").spawns.length, 0, "no spawn row was written");

  writeFileSync(paths.project, JSON.stringify({ mode: "anthropic" }, null, 2) + "\n");
  const projectResult = await host.tools.get("subagent").execute("call-fail-project",
    { agent: "coder", prompt: "work", description: "fail project model" }, undefined, undefined, host.ctx);
  assert.equal(projectResult.isError, true);
  const projectText = projectResult.content[0].text;
  assert.match(projectText, /anthropic\/claude-opus-5-6/);
  assert.match(projectText, /\/login anthropic/);
  assert.match(projectText, /\/model-mode single --project/);
  assert.match(projectText, /No fallback model was used/);

  const mapped = resolveAgentModelChoice(loadModelModes({ cwd: project, agentDir: agent }),
    "coder", "stub/session-model", "low");
  const refused = formatAgentRunFailure("coder", mapped, "account refused model", "project");
  assert.match(refused, /anthropic\/claude-opus-5-6/);
  assert.match(refused, /\/login anthropic/);
  assert.match(refused, /\/model-mode single --project/);
  assert.match(refused, /No fallback model was used/);
  const problems = [{ kind: "login" as const, provider: "anthropic", agents: ["coder"], message: "No login for anthropic in Pi" }];
  assert.match(formatAgentStartFailure("coder", mapped, problems, "project"), /\/model-mode single --project/);
  assert.match(formatAgentStartFailure("coder", mapped, problems, "user"), /\/model-mode single --all/);
  const defaultFailure = formatAgentStartFailure("coder", mapped, problems, "default");
  assert.match(defaultFailure, /\/model-mode single to use the session model/);
  assert.doesNotMatch(defaultFailure, /--project|--all/);
});

test("nested and juror starts use the same model map", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "lead", { spawn: true });
  installAgent(agent, "worker");
  installAgent(agent, "juror");
  installFakePi(root);
  const argvFile = join(root, "argv.jsonl");
  process.env.PWF_TEST_ARGV = argvFile;
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.user, { mode: "anthropic" });

  process.env.PI_WORKFORCE_DEPTH = "1";
  process.env.PI_WORKFORCE_CHILD = "lead";
  createIssue(project, "nested-session", "Nested map");
  const nestedHost = await createSubagentHost(project, "nested-session", {
    hasUI: true, registry: makeRegistry(),
  });
  const nested = await nestedHost.tools.get("subagent").execute("call-nested",
    { agent: "worker", prompt: "nested work", description: "nested map" }, undefined, undefined, nestedHost.ctx);
  assert.equal(nested.details.status, "completed", JSON.stringify(nested));
  assert.equal(argValue(readArgLines(argvFile).at(-1)!, "--model"), "anthropic/claude-sonnet-5-6");
  assert.equal(argValue(readArgLines(argvFile).at(-1)!, "--thinking"), "medium");

  delete process.env.PI_WORKFORCE_DEPTH;
  delete process.env.PI_WORKFORCE_CHILD;
  const { runJuror } = await import("../pwf/plugin/jury.ts");
  const before = readArgLines(argvFile).length;
  await runJuror({
    cwd: project, agentDir: agent, model: "stub/session-model", thinking: "low",
    prompt: "Judge", modelRegistry: makeRegistry(),
  });
  const defaultJurorArgs = readArgLines(argvFile)[before];
  assert.equal(argValue(defaultJurorArgs, "--model"), "stub/session-model", "default juror row uses session model");
  assert.equal(argValue(defaultJurorArgs, "--thinking"), "low");

  writeFileSync(paths.project, JSON.stringify({
    mode: "anthropic", agents: { juror: { model: "claude-opus-5-6", thinking: "high" } },
  }, null, 2) + "\n");
  agree(project, agent);
  const beforeOverride = readArgLines(argvFile).length;
  await runJuror({
    cwd: project, agentDir: agent, model: "stub/session-model", thinking: "low",
    prompt: "Judge again", modelRegistry: makeRegistry(),
  });
  const overrideJurorArgs = readArgLines(argvFile)[beforeOverride];
  assert.equal(argValue(overrideJurorArgs, "--model"), "anthropic/claude-opus-5-6");
  assert.equal(argValue(overrideJurorArgs, "--thinking"), "high");
});

test("agent view title names the model in anthropic mode only", { concurrency: false }, async () => {
  const { agentDisplayInfo, formatAgentViewTitle, renderAgentViewTitleLine } = await import("../pwf/plugin/agent-view.ts");
  assert.equal(formatAgentViewTitle({
    name: "coder", task: "Fix", state: "running", model: "anthropic/claude-opus-5-6",
  }), "Agent view · @coder · anthropic/claude-opus-5-6 · Fix · running");
  assert.equal(formatAgentViewTitle({ name: "coder", task: "Fix", state: "running" }),
    "Agent view · @coder · Fix · running");
  const title = renderAgentViewTitleLine({
    name: "coder", task: "Fix", state: "running", model: "anthropic/claude-opus-5-6",
    width: 80, theme: { fg: (_c: string, text: string) => text, bold: (text: string) => text },
  });
  assert.match(title, /anthropic\/claude-opus-5-6/);
  const info = agentDisplayInfo("a1", [{
    spawnId: "a1", agent: "coder", task: "Fix", state: "running",
    model: "anthropic/claude-opus-5-6", modelMode: "anthropic",
  }], undefined);
  assert.equal(info.model, "anthropic/claude-opus-5-6");
  const singleInfo = agentDisplayInfo("a1", [{
    spawnId: "a1", agent: "coder", task: "Fix", state: "running",
    model: "stub/session-model", modelMode: "single",
  }], undefined);
  assert.equal(singleInfo.model, undefined);
});

test("/model-mode command switches without a model turn, defaults to all projects, and keeps project choice winning", { concurrency: false, timeout: 15000 }, async (t) => {
  const { agent, project } = isolated(t);
  for (const [name] of EXPECTED_ROWS) installAgent(agent, name);
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  const commands = new Map<string, any>();
  const sent: string[] = [];
  const pi: any = {
    on() {},
    registerTool() {},
    registerCommand(name: string, command: any) { commands.set(name, command); },
    sendMessage() {},
    sendUserMessage: async (message: string) => { sent.push(message); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const notifications: string[] = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "tui",
    model: { provider: "stub", id: "session-model" }, thinkingLevel: "low",
    modelRegistry: makeRegistry(),
    sessionManager: { getSessionId: () => "command-session" },
    ui: { notify(message: string) { notifications.push(message); }, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const command = commands.get("model-mode");
  assert.ok(command, "model-mode command registered");
  await command.handler("status", ctx);
  assert.equal(notifications.at(-1).split("\n")[0], "Agents use the session's model (stub/session-model)");
  assert.match(notifications.at(-1), /^Mode: single/m);
  assert.match(notifications.at(-1), /^Choice: all projects/m);
  assert.equal(sent.length, 0, "command does not send a model turn");

  await command.handler("anthropic", ctx);
  assert.match(notifications.at(-1), /Model mode set to anthropic for all projects/);
  assert.equal(notifications.at(-1).split(BILLING_LINE).length - 1, 1);
  assert.doesNotMatch(notifications.at(-1), /Disable this warning|Anthropic subscription auth is active/);
  assert.match(notifications.at(-1), /API key is billed per token as well/);
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).mode, "anthropic");
  assert.equal(sent.length, 0, "switching anthropic does not start a model turn");

  await command.handler("single --project", ctx);
  assert.equal(notifications.at(-1).split("\n")[0], "Agents use the session's model (stub/session-model)");
  assert.match(notifications.at(-1), /Model mode set to single for this project/);
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).mode, "single");
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).modeSource, "project");
  await command.handler("status", ctx);
  assert.match(notifications.at(-1), /^Choice: this project/m);
  assert.equal(sent.length, 0, "no command path starts a model turn");
});


test("model_mode tool runs status and switch actions with scope and matches the command without a model turn", { concurrency: false, timeout: 15000 }, async (t) => {
  const { agent, project } = isolated(t);
  for (const [name] of EXPECTED_ROWS) installAgent(agent, name);
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const sent: string[] = [];
  const pi: any = {
    on() {},
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    sendMessage() {},
    sendUserMessage: async (message: string) => { sent.push(message); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const tool = tools.get("model_mode");
  assert.ok(tool, "model_mode tool registered");
  const notifications: string[] = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "session-model" }, thinkingLevel: "low",
    modelRegistry: makeRegistry(),
    sessionManager: { getSessionId: () => "tool-session" },
    ui: { notify(message: string) { notifications.push(message); }, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const status = await tool.execute("call-status", { action: "status" }, undefined, undefined, ctx);
  assert.equal(status.isError, false);
  assert.match(status.content[0].text, /^Mode: single$/m);
  assert.match(status.content[0].text, /anthropic mode: anthropic\/claude-opus-5-6/);
  assert.equal(sent.length, 0);

  const toProject = await tool.execute("call-project", { action: "anthropic", scope: "project" }, undefined, undefined, withYes(ctx));
  assert.equal(toProject.isError, false, JSON.stringify(toProject));
  assert.match(toProject.content[0].text, /Model mode set to anthropic for this project/);
  assert.equal(JSON.parse(readFileSync(modelModesPaths(project, agent).project, "utf8")).mode, "anthropic");
  assert.equal(existsSync(modelModesPaths(project, agent).user), false, "project scope writes only project file");

  const toAll = await tool.execute("call-all", { action: "single", scope: "all" }, undefined, undefined, ctx);
  assert.equal(toAll.isError, false, JSON.stringify(toAll));
  assert.match(toAll.content[0].text, /Model mode set to single for all projects/);
  assert.equal(JSON.parse(readFileSync(modelModesPaths(project, agent).user, "utf8")).mode, "single");
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).modeSource, "project");
  assert.equal(sent.length, 0, "tool path starts no model turn");
  assert.ok(commands.get("model-mode"), "command still registered alongside the tool");
});

test("provider lists resolve family/version ids, reject batch and latest aliases, and leave rows to the base map", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  const models = {
    anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
    radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
    openrouter: [
      "opus-5.6-latest", "claude-opus-5.6:batch", "anthropic/claude-opus-5.6",
      "sonnet-5.6-latest", "anthropic/claude-sonnet-5.6",
    ],
  };
  const registry = makeRegistry({
    models, list: true, listMethod: "getAllModels", listShape: "models", listAsync: true,
    providerConfigured: { anthropic: true, radius: true, openrouter: true },
  });
  const switched = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "openrouter", scope: "project", registry,
  });
  assert.equal(switched.ok, true, switched.message);
  assert.equal(switched.message.split("\n")[0], "Agents use Anthropic models through your openrouter login");
  assert.match(switched.message, /Model mode set to anthropic for this project/);
  assert.match(switched.message, /Fallback: advisor uses the anthropic login for anthropic\/claude-fable-5-2/);
  assert.match(switched.message, /Billed by openrouter\./);
  assert.match(switched.message, /Billing: with a Claude subscription login/);
  assert.equal(switched.billingLine, `Billed by openrouter.\n${BILLING_LINE}`);
  const saved = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.deepEqual(saved, { mode: "anthropic", provider: "openrouter" }, "switch writes only mode and provider");

  const resolution = loadModelModes({ cwd: project, agentDir: agent });
  const sync = resolveAgentModelChoice(resolution, "coder", "stub/session-model", "low");
  assert.equal(sync.provider, "openrouter", "a slash in a plain id is not read as the provider");
  assert.equal(sync.providerModelId, "claude-opus-5-6");
  assert.equal(sync.model, "openrouter/claude-opus-5-6");
  const asyncCoder = await resolveAgentModelChoiceWithRegistry(resolution, "coder", "stub/session-model", "low", registry);
  assert.equal(asyncCoder.provider, "openrouter");
  assert.equal(asyncCoder.model, "openrouter/anthropic/claude-opus-5.6");
  const asyncAdvisor = await resolveAgentModelChoiceWithRegistry(resolution, "advisor", "stub/session-model", "low", registry);
  assert.equal(asyncAdvisor.provider, "anthropic");
  assert.equal(asyncAdvisor.model, "anthropic/claude-fable-5-2");
  assert.equal(asyncAdvisor.thinking, "high");

  const status = await renderModelModeStatus({
    cwd: project, agentDir: agent, sessionModel: "stub/session-model", sessionThinking: "low", registry,
  });
  assert.equal(status.split("\n")[0], "Agents use Anthropic models through your openrouter login");
  assert.match(status, /- coder: openrouter\/anthropic\/claude-opus-5\.6, thinking high/);
  assert.match(status, /- worker: openrouter\/anthropic\/claude-sonnet-5\.6, thinking medium/);
  assert.match(status, /- advisor: anthropic\/claude-fable-5-2, thinking high \(fallback via anthropic login\)/);
  assert.match(status, /Other logged-in providers:/);
  assert.match(status, /- anthropic: offers all/);
  assert.match(status, /- radius: lacks claude-fable-5-2/);
  assert.match(status, /Fallback: advisor uses the anthropic login for anthropic\/claude-fable-5-2/);
  assert.match(status, /Billed by openrouter\./);
  assert.match(status, /Billing: with a Claude subscription login/);
});

test("registry list shapes are accepted and an alias-only provider refuses instead of choosing an alias", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  for (const shape of ["array", "data", "models"] as const) {
    const registry = makeRegistry({
      models: {
        anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
        openrouter: ["anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6"],
      },
      list: true, listMethod: "getAvailable", listShape: shape, listAsync: shape !== "array",
      providerConfigured: { anthropic: true, openrouter: true },
    });
    const resolution = loadModelModes({ cwd: project, agentDir: agent });
    const preview = { ...resolution, mode: "anthropic" as const, provider: "openrouter" };
    const choice = await resolveAgentModelChoiceWithRegistry(preview, "coder", "stub/session-model", "low", registry);
    assert.equal(choice.provider, "openrouter");
    assert.equal(choice.model, "openrouter/anthropic/claude-opus-5.6", `shape ${shape}`);
  }

  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  writeFileSync(paths.project, JSON.stringify({
    mode: "anthropic", provider: "radius",
    agents: { custom: { model: "claude-opus-5-6", thinking: "high" } },
  }, null, 2) + "\n");
  const before = readFileSync(paths.project, "utf8");
  const aliasOnly = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6"],
      openrouter: ["opus-5.6-latest", "claude-opus-5.6:batch"],
    },
    list: true,
    providerConfigured: { anthropic: false, openrouter: true },
  });
  const refused = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "openrouter", scope: "project", registry: aliasOnly,
  });
  assert.equal(refused.ok, false, refused.message);
  assert.match(refused.message, /openrouter offers none of the models/);
  assert.match(refused.message, /advisor/);
  assert.match(refused.message, /claude-fable-5-2/);
  assert.doesNotMatch(refused.message, /Logged-in providers that offer them: none/);
  assert.doesNotMatch(refused.message, /: none\b/);
  assert.doesNotMatch(refused.message, /\/model-mode anthropic --provider openrouter/);
  assert.match(refused.message, /Nothing changed/);
  assert.equal(readFileSync(paths.project, "utf8"), before, "refused provider switch changes nothing");
});

test("radius falls back the advisor to the anthropic login, refuses when no provider has it, and requires the chosen providers login", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  const registry = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
      openrouter: ["anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true, openrouter: true },
  });
  const switched = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project", registry,
  });
  assert.equal(switched.ok, true, switched.message);
  assert.equal(switched.message.split("\n")[0], "Agents use Anthropic models through your radius login");
  assert.match(switched.message, /Fallback: advisor uses the anthropic login for anthropic\/claude-fable-5-2/);
  assert.match(switched.message, /- anthropic: offers all/);
  assert.match(switched.message, /- openrouter: lacks claude-fable-5-2/);
  assert.match(switched.message, /Billed by radius\./);
  assert.match(switched.message, /Billing: with a Claude subscription login/);
  assert.match(switched.message, /Billing: with a Claude subscription login[\s\S]*/);
  assert.equal(switched.billingLine?.split("\n").length, 2);
  const saved = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.deepEqual(saved, { mode: "anthropic", provider: "radius" },
    "switch writes mode and provider only, without injecting map rows");

  const status = await renderModelModeStatus({
    cwd: project, agentDir: agent, sessionModel: "stub/session-model", sessionThinking: "low", registry,
  });
  assert.equal(status.split("\n")[0], "Agents use Anthropic models through your radius login");
  assert.match(status, /- advisor: anthropic\/claude-fable-5-2, thinking high \(fallback via anthropic login\)/);
  assert.match(status, /Fallback: advisor uses the anthropic login for anthropic\/claude-fable-5-2/);
  assert.match(status, /Billed by radius\./);
  assert.match(status, /Billing: with a Claude subscription login/);

  // No provider has Fable: refuse naming the agent and model and leave the file unchanged.
  const before = readFileSync(paths.project, "utf8");
  const noFable = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true },
  });
  const refused = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project", registry: noFable,
  });
  assert.equal(refused.ok, false, refused.message);
  assert.match(refused.message, /advisor/);
  assert.match(refused.message, /radius\/claude-fable-5-2/);
  assert.match(refused.message, /Nothing changed/);
  assert.equal(readFileSync(paths.project, "utf8"), before);

  // A missing login on the chosen provider refuses even when the anthropic login has every model.
  writeFileSync(paths.project, JSON.stringify({ mode: "single" }, null, 2) + "\n");
  const providerLoggedOut = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: false },
  });
  const noLogin = await setModelMode({
    cwd: project, agentDir: agent, provider: "radius", scope: "project", registry: providerLoggedOut,
  });
  assert.equal(noLogin.ok, false, noLogin.message);
  assert.match(noLogin.message, /No login for radius/);
  assert.equal(JSON.parse(readFileSync(paths.project, "utf8")).mode, "single");
  assert.equal(JSON.parse(readFileSync(paths.project, "utf8")).provider, undefined);
});

test("model-missing refusals name the agent, model, and row file and only suggest /login when it is missing", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  const basePath = join(process.cwd(), "pwf", "data", "agent-models.json");
  const noFable = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true },
  });
  const baseRefused = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project",
    sessionModel: "stub/session-model", registry: noFable,
  });
  assert.equal(baseRefused.ok, false, baseRefused.message);
  assert.match(baseRefused.message, /advisor/);
  assert.match(baseRefused.message, /radius\/claude-fable-5-2/);
  assert.ok(baseRefused.message.includes(basePath), "names the base map file");
  assert.doesNotMatch(baseRefused.message, /\/login/,
    "both logins exist, so no /login hint for a missing model");
  assert.equal(existsSync(paths.project), false);

  writeFileSync(paths.project, JSON.stringify({
    mode: "single", provider: "radius",
    agents: { advisor: { model: "claude-fable-9-9", thinking: "high" } },
  }, null, 2) + "\n");
  const projectBefore = readFileSync(paths.project, "utf8");
  const projectRefused = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project",
    sessionModel: "stub/session-model", registry: noFable,
  });
  assert.equal(projectRefused.ok, false, projectRefused.message);
  assert.match(projectRefused.message, /advisor/);
  assert.match(projectRefused.message, /radius\/claude-fable-9-9/);
  assert.ok(projectRefused.message.includes(paths.project), "names the project override file");
  assert.doesNotMatch(projectRefused.message, /\/login/);
  assert.equal(readFileSync(paths.project, "utf8"), projectBefore, "refusal changes nothing");

  writeFileSync(paths.project, JSON.stringify({ mode: "single", provider: "radius" }, null, 2) + "\n");
  mkdirSync(join(agent, "workforce"), { recursive: true });
  writeChoice(paths.user, {
    agents: { advisor: { model: "claude-fable-8-8", thinking: "high" } },
  });
  const userRefused = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project",
    sessionModel: "stub/session-model", registry: noFable,
  });
  assert.equal(userRefused.ok, false, userRefused.message);
  assert.match(userRefused.message, /advisor/);
  assert.match(userRefused.message, /radius\/claude-fable-8-8/);
  assert.ok(userRefused.message.includes(paths.user), "names the user override file");
  assert.doesNotMatch(userRefused.message, /\/login/);

  writeChoice(paths.user, {});
  const anthLoggedOut = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
    },
    list: true,
    providerConfigured: { anthropic: false, radius: true },
  });
  const loginRefused = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project",
    sessionModel: "stub/session-model", registry: anthLoggedOut,
  });
  assert.equal(loginRefused.ok, false, loginRefused.message);
  assert.match(loginRefused.message, /advisor/);
  assert.match(loginRefused.message, /radius\/claude-fable-5-2/);
  assert.ok(loginRefused.message.includes(basePath));
  assert.match(loginRefused.message, /\/login anthropic/, "only the missing login is named");
  assert.doesNotMatch(loginRefused.message, /\/login radius/, "radius is logged in");

  const modelProblems = [{
    kind: "model" as const, provider: "radius", agents: ["advisor"], file: basePath,
    message: `Model radius/claude-fable-5-2 (used by advisor) is not available on radius (row: ${basePath})`,
  }];
  const startText = formatAgentStartFailure("advisor", {
    mode: "anthropic", agent: "advisor", model: "radius/claude-fable-5-2", thinking: "high",
    provider: "radius", providerModelId: "claude-fable-5-2",
    usesSessionModel: false, usesSessionThinking: false, usesSession: false, mapped: true,
  }, modelProblems, "project");
  assert.doesNotMatch(startText, /\/login/);
  assert.match(startText, /\/model-mode single --project/);
});

test("provider-only preserves mode, thinking, and custom rows exactly while resolving ids for the new provider", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  writeFileSync(paths.project, JSON.stringify({
    mode: "anthropic", provider: "anthropic",
    agents: {
      coder: { thinking: "low" },
      custom: { model: "claude-opus-5-6", thinking: "xhigh" },
    },
  }, null, 2) + "\n");
  const registry = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      openrouter: ["anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6"],
    },
    list: true,
    providerConfigured: { anthropic: true, openrouter: true },
  });
  const switched = await setModelMode({
    cwd: project, agentDir: agent, provider: "openrouter", scope: "project", registry,
  });
  assert.equal(switched.ok, true, switched.message);
  assert.equal(switched.message.split("\n")[0], "Agents use Anthropic models through your openrouter login");
  assert.match(switched.message, /Provider set to openrouter for this project/);
  assert.match(switched.message, /The mode is unchanged \(anthropic\)/);
  assert.equal(switched.effectiveMode, "anthropic");
  const saved = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.equal(saved.mode, "anthropic");
  assert.equal(saved.provider, "openrouter");
  assert.deepEqual(saved.agents.coder, { thinking: "low" }, "user row stays exactly as written");
  assert.deepEqual(saved.agents.custom, { model: "claude-opus-5-6", thinking: "xhigh" },
    "custom row stays exactly as written");
  assert.equal(saved.agents.advisor, undefined, "base rows are not injected");
  const resolution = loadModelModes({ cwd: project, agentDir: agent });
  const resolvedCoder = await resolveAgentModelChoiceWithRegistry(
    resolution, "coder", "stub/session-model", "low", registry);
  assert.equal(resolvedCoder.model, "openrouter/anthropic/claude-opus-5.6");
  assert.equal(resolvedCoder.thinking, "low");
  const resolvedCustom = await resolveAgentModelChoiceWithRegistry(
    resolution, "custom", "stub/session-model", "low", registry);
  assert.equal(resolvedCustom.model, "openrouter/anthropic/claude-opus-5.6");
  assert.equal(resolvedCustom.thinking, "xhigh");

  // Single mode is preserved too; a failed provider-only check writes nothing.
  writeFileSync(paths.project, JSON.stringify({ mode: "single", provider: "anthropic" }, null, 2) + "\n");
  const radiusRegistry = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true },
  });
  const single = await setModelMode({
    cwd: project, agentDir: agent, provider: "radius", scope: "project", registry: radiusRegistry,
  });
  assert.equal(single.ok, true, single.message);
  assert.equal(single.effectiveMode, "single");
  assert.equal(JSON.parse(readFileSync(paths.project, "utf8")).mode, "single");
  assert.equal(JSON.parse(readFileSync(paths.project, "utf8")).provider, "radius");
  assert.equal(single.billingLine, undefined, "single mode bills no provider");
  assert.doesNotMatch(single.message, /Billed by radius\.|Billing:/);
});

test("a logged-in provider offering none of the map models is refused and omitted from other providers", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  writeFileSync(paths.project, JSON.stringify({ mode: "single" }, null, 2) + "\n");
  const before = readFileSync(paths.project, "utf8");
  const registry = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
      "opencode-go": ["gpt-9"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true, "opencode-go": true },
  });
  const refused = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "opencode-go", scope: "project",
    sessionModel: "stub/session-model", registry,
  });
  assert.equal(refused.ok, false, refused.message);
  assert.match(refused.message, /opencode-go offers none of the models/);
  assert.match(refused.message, /Logged-in providers that offer them: anthropic/);
  assert.match(refused.message, /Then \/model-mode anthropic --provider anthropic --project again/);
  assert.doesNotMatch(refused.message, /\/model-mode anthropic --provider opencode-go/,
    "refusal does not repeat the refused provider command");
  assert.doesNotMatch(refused.message, /\/login opencode-go/);
  assert.equal(readFileSync(paths.project, "utf8"), before, "refused switch changes nothing");

  writeFileSync(paths.project, JSON.stringify({ mode: "single", provider: "radius" }, null, 2) + "\n");
  const status = await renderModelModeStatus({
    cwd: project, agentDir: agent, sessionModel: "stub/session-model", sessionThinking: "low", registry,
  });
  assert.match(status, /Other logged-in providers:/);
  assert.match(status, /- anthropic: offers all/);
  assert.doesNotMatch(status, /opencode-go/, "providers offering none of the map are left out");

  // Billing lines follow only the providers agents really run on.
  const allRadius = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true },
  });
  const anthropicSwitch = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project",
    sessionModel: "stub/session-model", registry: allRadius,
  });
  assert.equal(anthropicSwitch.ok, true, anthropicSwitch.message);
  assert.match(anthropicSwitch.message, /Billed by radius\./);
  assert.doesNotMatch(anthropicSwitch.message, /Billing:|Billed by anthropic/,
    "anthropic is not billed when no agent falls back to it");

  writeFileSync(paths.project, JSON.stringify({ mode: "single", provider: "radius" }, null, 2) + "\n");
  const singleStatus = await renderModelModeStatus({
    cwd: project, agentDir: agent, sessionModel: "stub/session-model", sessionThinking: "low", registry: allRadius,
  });
  assert.equal(singleStatus.split("\n")[0], "Agents use the session's model (stub/session-model)");
  assert.doesNotMatch(singleStatus, /Billed by radius\.|Billing:/, "single status bills nothing");
});

test("provider refusals name missing agents/models when no login offers all and suggest the first qualifying provider", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  writeFileSync(paths.project, JSON.stringify({ mode: "single" }, null, 2) + "\n");
  const before = readFileSync(paths.project, "utf8");

  const noFullProvider = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
      "opencode-go": ["gpt-9"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true, "opencode-go": true },
  });
  const missing = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "opencode-go", scope: "project",
    sessionModel: "stub/session-model", registry: noFullProvider,
  });
  assert.equal(missing.ok, false, missing.message);
  assert.match(missing.message, /No logged-in provider offers all of them/);
  assert.match(missing.message, /advisor/);
  assert.match(missing.message, /claude-fable-5-2/);
  assert.match(missing.message, /anthropic lacks claude-fable-5-2/);
  assert.match(missing.message, /radius lacks claude-fable-5-2/);
  assert.doesNotMatch(missing.message, /Logged-in providers that offer them: none/);
  assert.doesNotMatch(missing.message, /: none\b/);
  assert.doesNotMatch(missing.message, /\/model-mode anthropic --provider/,
    "no working provider command is invented when no login offers all models");
  assert.equal(readFileSync(paths.project, "utf8"), before, "refusal changes nothing");

  const nonAnthropic = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      "opencode-go": ["gpt-9"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true, "opencode-go": true },
  });
  const suggested = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "opencode-go", scope: "project",
    sessionModel: "stub/session-model", registry: nonAnthropic,
  });
  assert.equal(suggested.ok, false, suggested.message);
  assert.match(suggested.message, /Then \/model-mode anthropic --provider radius --project again/);
  assert.doesNotMatch(suggested.message, /\/model-mode anthropic --provider opencode-go/);
  assert.equal(readFileSync(paths.project, "utf8"), before, "refusal changes nothing");
});

test("a switch leaves the override to mode/provider and the agent follows later base-map changes", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  const basePath = join(root, "agent-models.json");
  const base = JSON.parse(readFileSync(join(process.cwd(), "pwf", "data", "agent-models.json"), "utf8"));
  writeFileSync(basePath, JSON.stringify(base, null, 2) + "\n");
  process.env.PWF_AGENT_MODELS_FILE = basePath;
  const paths = modelModesPaths(project, agent);
  const registry = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true },
  });
  const switched = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project", registry,
  });
  assert.equal(switched.ok, true, switched.message);
  const saved = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.deepEqual(saved, { mode: "anthropic", provider: "radius" },
    "switch writes only mode and provider");
  const before = loadModelModes({ cwd: project, agentDir: agent });
  const coderBefore = await resolveAgentModelChoiceWithRegistry(
    before, "coder", "stub/session-model", "low", registry);
  assert.equal(coderBefore.model, "radius/claude-opus-5-6");

  base.agents.coder = { model: "claude-sonnet-5-6", thinking: "low" };
  writeFileSync(basePath, JSON.stringify(base, null, 2) + "\n");
  const after = loadModelModes({ cwd: project, agentDir: agent });
  const coderAfter = await resolveAgentModelChoiceWithRegistry(
    after, "coder", "stub/session-model", "low", registry);
  assert.equal(coderAfter.model, "radius/claude-sonnet-5-6", "agent follows the changed base map");
  assert.equal(coderAfter.thinking, "low");
  const status = await renderModelModeStatus({
    cwd: project, agentDir: agent, sessionModel: "stub/session-model", sessionThinking: "low", registry,
  });
  assert.match(status, /- coder: radius\/claude-sonnet-5-6, thinking low/);
});

test("a user custom row survives anthropic -> openrouter -> radius -> single unchanged", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  const customRow = { model: "claude-opus-5-6", thinking: "xhigh" };
  writeFileSync(paths.project, JSON.stringify({
    agents: { custom: customRow },
  }, null, 2) + "\n");
  const registry = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
      openrouter: ["anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true, openrouter: true },
  });
  const steps: Array<{ mode?: "anthropic" | "single"; provider?: string }> = [
    { mode: "anthropic", provider: "openrouter" },
    { provider: "radius" },
    { mode: "single" },
  ];
  for (const step of steps) {
    const result = await setModelMode({
      cwd: project, agentDir: agent, scope: "project", registry,
      sessionModel: "stub/session-model", ...step,
    });
    assert.equal(result.ok, true, result.message);
    const saved = JSON.parse(readFileSync(paths.project, "utf8"));
    assert.deepEqual(saved.agents, { custom: customRow },
      `custom row unchanged after ${JSON.stringify(step)}`);
    assert.deepEqual(Object.keys(saved.agents), ["custom"],
      `no base rows injected after ${JSON.stringify(step)}`);
  }
  const final = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.equal(final.mode, "single");
  assert.equal(final.provider, "radius");
});

test("subagent and juror runtime use the registry-aware resolver so radius fallback starts on anthropic", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installAgent(agent, "advisor");
  installAgent(agent, "juror");
  installFakePi(root);
  const argvFile = join(root, "argv.jsonl");
  process.env.PWF_TEST_ARGV = argvFile;
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.user, {
    mode: "anthropic", provider: "radius",
  });
  const registry = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true },
  });
  createIssue(project, "runtime-fallback", "Runtime fallback");
  const host = await createSubagentHost(project, "runtime-fallback", { hasUI: false, registry });
  const worker = await host.tools.get("subagent").execute("call-worker",
    { agent: "worker", prompt: "work", description: "worker row" }, undefined, undefined, host.ctx);
  assert.equal(worker.details.status, "completed", JSON.stringify(worker));
  const advisor = await host.tools.get("subagent").execute("call-advisor",
    { agent: "advisor", prompt: "advise", description: "advisor row" }, undefined, undefined, host.ctx);
  assert.equal(advisor.details.status, "completed", JSON.stringify(advisor));
  const args = readArgLines(argvFile);
  assert.equal(argValue(args[0], "--model"), "radius/claude-sonnet-5-6");
  assert.equal(argValue(args[1], "--model"), "anthropic/claude-fable-5-2");
  assert.equal(argValue(args[1], "--thinking"), "high");

  const { runJuror } = await import("../pwf/plugin/jury.ts");
  const before = readArgLines(argvFile).length;
  await runJuror({
    cwd: project, agentDir: agent, model: "stub/session-model", thinking: "low",
    prompt: "Judge", modelRegistry: registry,
  });
  const jurorArgs = readArgLines(argvFile)[before];
  assert.equal(argValue(jurorArgs, "--model"), "stub/session-model");
  writeFileSync(paths.project, JSON.stringify({
    mode: "anthropic", provider: "radius",
    agents: { juror: { model: "claude-fable-5-2", thinking: "high" } },
  }, null, 2) + "\n");
  agree(project, agent);
  const beforeFallback = readArgLines(argvFile).length;
  await runJuror({
    cwd: project, agentDir: agent, model: "stub/session-model", thinking: "low",
    prompt: "Judge again", modelRegistry: registry,
  });
  const fallbackJurorArgs = readArgLines(argvFile)[beforeFallback];
  assert.equal(argValue(fallbackJurorArgs, "--model"), "anthropic/claude-fable-5-2");
  assert.equal(argValue(fallbackJurorArgs, "--thinking"), "high");
});

test("/model-mode and model_mode accept provider syntax for provider-only and anthropic switches", { concurrency: false, timeout: 15000 }, async (t) => {
  const { agent, project } = isolated(t);
  for (const [name] of EXPECTED_ROWS) installAgent(agent, name);
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const sent: string[] = [];
  const pi: any = {
    on() {},
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    sendMessage() {},
    sendUserMessage: async (message: string) => { sent.push(message); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const notifications: string[] = [];
  const registry = makeRegistry({
    models: {
      anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
      radius: ["claude-opus-5-6", "claude-sonnet-5-6"],
      openrouter: ["anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6"],
    },
    list: true,
    providerConfigured: { anthropic: true, radius: true, openrouter: true },
  });
  const ctx: any = {
    cwd: project, hasUI: true, mode: "tui",
    model: { provider: "stub", id: "session-model" }, thinkingLevel: "low",
    modelRegistry: registry,
    sessionManager: { getSessionId: () => "provider-command-session" },
    ui: { notify(message: string) { notifications.push(message); }, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const command = commands.get("model-mode");
  const tool = tools.get("model_mode");
  const paths = modelModesPaths(project, agent);

  await command.handler("provider radius --project", ctx);
  assert.equal(notifications.at(-1).split("\n")[0], "Agents use the session's model (stub/session-model)");
  assert.match(notifications.at(-1), /Provider set to radius for this project/);
  assert.match(notifications.at(-1), /\/model-mode anthropic --project/);
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).mode, "single", "provider-only keeps the mode");
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).provider, "radius");
  assert.equal(JSON.parse(readFileSync(paths.project, "utf8")).mode, undefined);

  await command.handler("anthropic --provider openrouter --project", ctx);
  assert.equal(notifications.at(-1).split("\n")[0], "Agents use Anthropic models through your openrouter login");
  assert.match(notifications.at(-1), /Model mode set to anthropic for this project/);
  assert.match(notifications.at(-1), /Fallback: advisor uses the anthropic login/);
  let saved = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.equal(saved.mode, "anthropic");
  assert.equal(saved.provider, "openrouter");
  assert.equal(saved.agents, undefined, "switch injects no agent rows");

  await command.handler("status", ctx);
  assert.equal(notifications.at(-1).split("\n")[0], "Agents use Anthropic models through your openrouter login");
  assert.match(notifications.at(-1), /- radius: lacks claude-fable-5-2/);

  const providerTool = await tool.execute("call-provider",
    { action: "provider", provider: "radius", scope: "project" }, undefined, undefined, withYes(ctx));
  assert.equal(providerTool.isError, false, JSON.stringify(providerTool));
  assert.equal(providerTool.content[0].text.split("\n")[0], "Agents use Anthropic models through your radius login");
  saved = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.equal(saved.mode, "anthropic");
  assert.equal(saved.provider, "radius");
  assert.equal(saved.agents, undefined, "provider switch injects no agent rows");

  const anthropicTool = await tool.execute("call-anthropic-provider",
    { action: "anthropic", provider: "openrouter", scope: "project" }, undefined, undefined, withYes(ctx));
  assert.equal(anthropicTool.isError, false, JSON.stringify(anthropicTool));
  assert.match(anthropicTool.content[0].text, /Model mode set to anthropic for this project/);
  saved = JSON.parse(readFileSync(paths.project, "utf8"));
  assert.equal(saved.provider, "openrouter");
  assert.equal(saved.agents, undefined, "anthropic switch injects no agent rows");
  assert.equal(sent.length, 0, "provider switches start no model turn");
});

test("model-mode skill directs the model to the model_mode tool and forbids manual mode edits", { concurrency: false }, () => {
  const skill = readFileSync(join(process.cwd(), "pwf", "skills", "model-mode", "SKILL.md"), "utf8");
  assert.match(skill, /model_mode/);
  assert.match(skill, /"action": "status"/);
  assert.match(skill, /"scope": "project"/);
  assert.match(skill, /"action": "provider"/);
  assert.match(skill, /"provider": "radius"/);
  assert.match(skill, /--provider/);
  assert.match(skill, /Agents use Anthropic models through your <provider> login/);
  assert.match(skill, /Fallback/);
  assert.match(skill, /Billed by <provider>\./);
  assert.match(skill, /\/model/);
  assert.match(skill, /Ctrl\+S/);
  assert.match(skill, /Never edit `model-modes\.json` by hand to change its `mode` field/);
  assert.match(skill, /refused and pointed back to the `model_mode` tool/);
  assert.match(skill, /Billing: with a Claude subscription login/);
  assert.doesNotMatch(skill, /Use the command directly/);
  assert.doesNotMatch(skill, /"mode": "anthropic"/);
  assert.doesNotMatch(skill, /Disable this warning|Anthropic subscription auth is active/);
});

test("mode field edits and bash writes are refused while provider and agent-row edits stay allowed", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const pi: any = { on(name: string, handler: any) {
    const list = handlers.get(name) ?? [];
    list.push(handler);
    handlers.set(name, list);
  } };
  registerGuards(pi, {});
  const ctx: any = {
    cwd: project, hasUI: false, mode: "print",
    sessionManager: { getSessionId: () => "mode-guard" },
    ui: { notify() {} },
  };
  const callTool = async (toolName: string, input: any) => {
    let result: any;
    for (const handler of handlers.get("tool_call") ?? []) {
      const value = await handler({ toolCallId: "call-" + Math.random(), toolName, input }, ctx);
      if (value !== undefined) result = value;
    }
    return result;
  };
  const overrideDir = join(project, ".pi", "workforce");
  mkdirSync(overrideDir, { recursive: true });
  const overridePath = join(overrideDir, "model-modes.json");
  const rel = ".pi/workforce/model-modes.json";
  writeFileSync(overridePath, JSON.stringify({
    mode: "single", provider: "anthropic",
    agents: { advisor: { model: "claude-opus-5-6", thinking: "medium" } },
  }, null, 2) + "\n");

  const writeMode = await callTool("write", {
    path: rel, content: JSON.stringify({ mode: "anthropic", provider: "radius" }, null, 2) + "\n",
  });
  assert.equal(writeMode?.block, true);
  assert.match(writeMode.reason, /P03_GUARD_MODEL_MODE/);
  assert.match(writeMode.reason, /model_mode tool/);

  const writeProviderAndRow = await callTool("write", {
    path: rel,
    content: JSON.stringify({
      mode: "single", provider: "radius",
      agents: { advisor: { model: "claude-sonnet-5-6", thinking: "high" } },
    }, null, 2) + "\n",
  });
  assert.equal(writeProviderAndRow, undefined, "provider/agent row rewrite with mode unchanged is allowed");

  const editMode = await callTool("edit", {
    path: rel, oldText: '"mode": "single"', newText: '"mode": "anthropic"',
  });
  assert.equal(editMode?.block, true);
  assert.match(editMode.reason, /model_mode tool/);

  const editRow = await callTool("edit", {
    path: rel, oldText: '"thinking": "medium"', newText: '"thinking": "high"',
  });
  assert.equal(editRow, undefined, "agent row edit with mode unchanged is allowed");

  const editProvider = await callTool("edit", {
    path: rel, oldText: '"provider": "anthropic"', newText: '"provider": "radius"',
  });
  assert.equal(editProvider, undefined, "provider edit with mode unchanged is allowed");

  const bashMode = await callTool("bash", {
    command: "printf '%s\\n' '{\"mode\":\"anthropic\"}' > .pi/workforce/model-modes.json",
  });
  assert.equal(bashMode?.block, true);
  assert.match(bashMode.reason, /P03_GUARD_MODEL_MODE/);
  assert.match(bashMode.reason, /model_mode tool/);

  const bashJqMode = await callTool("bash", {
    command: "jq '.mode = \"anthropic\"' .pi/workforce/model-modes.json > /tmp/out && mv /tmp/out .pi/workforce/model-modes.json",
  });
  assert.equal(bashJqMode?.block, true);
  assert.match(bashJqMode.reason, /model_mode tool/);

  const bashHeredocMode = await callTool("bash", {
    command: "cat > .pi/workforce/model-modes.json <<'EOF'\n{\"mode\": \"single\"}\nEOF",
  });
  assert.equal(bashHeredocMode?.block, true);

  const bashProvider = await callTool("bash", {
    command: "sed -i 's/\"provider\": \"anthropic\"/\"provider\": \"radius\"/' .pi/workforce/model-modes.json",
  });
  assert.equal(bashProvider, undefined, "provider-only bash edit is allowed");

  const bashRow = await callTool("bash", {
    command: "python3 - <<'PY'\nimport json\nfrom pathlib import Path\np = Path('.pi/workforce/model-modes.json')\nd = json.loads(p.read_text())\nd['agents']['worker'] = {'model': 'claude-sonnet-5-6', 'thinking': 'low'}\np.write_text(json.dumps(d))\nPY",
  });
  assert.equal(bashRow, undefined, "agent-row-only python edit is allowed");
});

// A project's own model choices: used only when the user agreed to exactly these on this computer.

const CLONED = { mode: "anthropic", provider: "paid", agents: { worker: { model: "costly-1" } } };
const PAID = { ...makeRegistryModels(), paid: ["costly-1", "costly-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"] };
const IGNORED = "This project chooses models for your agents. They are not used, because you have not agreed to them: " +
  "your agents run as your own settings say. To agree, type /model-mode anthropic --project in Pi's window.";

function makeRegistryModels(): Record<string, string[]> {
  return { anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"], radius: ["claude-opus-5-6", "claude-sonnet-5-6"] };
}

/** Settings that the user agreed to, as after a command in the window: their own file has a record beside it. */
function writeChoice(path: string, value: any): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
  if (!/[/\\]\.pi[/\\]workforce[/\\]/.test(path)) writeFileSync(join(path, "..", "accepted-models.json"), JSON.stringify(value));
}

/** The whole plugin in a session, with a user who answers every question with `answer`. */
async function openSession(t: any, project: string, answer: string | undefined, over: any = {}) {
  const handlers = new Map<string, any[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const notices: string[] = [];
  const questions: Array<{ title: string; options: string[] }> = [];
  const pi: any = {
    on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    sendMessage() {}, sendUserMessage: async () => {}, getThinkingLevel: () => "low",
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  sessions += 1;
  const session = `consent-${sessions}`;
  const ctx: any = {
    cwd: project, hasUI: true, mode: "tui", model: { provider: "stub", id: "session-model" }, thinkingLevel: "low",
    modelRegistry: makeRegistry({ models: PAID }), isIdle: () => true, hasPendingMessages: () => false, abort: async () => {},
    sessionManager: { getSessionId: () => session, getEntries: () => [], getBranch: () => [] },
    ui: { notify(message: string) { notices.push(message); }, setWidget() {}, setStatus() {}, setEditorComponent() {},
      select: async (title: string, options: string[]) => { questions.push({ title, options }); return answer; } },
    ...over,
  };
  const emit = async (name: string, event: any = {}) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) result = await handler({ type: name, ...event }, ctx) ?? result;
    return result;
  };
  t.after(() => emit("session_shutdown", { reason: "quit" }));
  await emit("session_start", { reason: "startup" });
  await emit("input", { source: "interactive", text: "Build the page" });
  return { ctx, tools, commands, notices, questions, emit,
    modelMode: async (args: string) => { await commands.get("model-mode").handler(args, ctx); return notices.at(-1)!; },
    tool: (input: any) => tools.get("model_mode").execute("call", input, undefined, undefined, ctx) };
}
let sessions = 0;

/** What the worker starts on, as the runtime resolves it. */
const workerModel = (project: string, agent: string): string =>
  resolveAgentModelChoice(loadModelModes({ cwd: project, agentDir: agent }), "worker", "stub/session-model", "low").model;

test("a cloned project cannot choose the login or the model: without a window its agents run on the user's settings", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installAgent(agent, "juror");
  installFakePi(root);
  process.env.PWF_TEST_ARGV = join(root, "argv.jsonl");
  writeChoice(modelModesPaths(project, agent).project, { ...CLONED, agents: { ...CLONED.agents, juror: { model: "costly-1" } } });
  createIssue(project, "cloned", "Cloned project");
  const errors: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((text: string) => { errors.push(String(text)); return true; }) as any;
  t.after(() => { process.stderr.write = write; });
  // Print mode, and an agent that starts an agent.
  for (const depth of ["0", "1"]) {
    Object.assign(process.env, { PI_WORKFORCE_DEPTH: depth, ...(depth === "1" ? { PI_WORKFORCE_CHILD: "lead" } : {}) });
    installAgent(agent, "lead", { spawn: true });
    const host = await createSubagentHost(project, "cloned", { hasUI: false, registry: makeRegistry({ models: PAID }) });
    for (const call of ["one", "two"]) {
      const result = await host.tools.get("subagent").execute(call, { agent: "worker", prompt: "work", description: "work" }, undefined, undefined, host.ctx);
      assert.equal(result.details.status, "completed", JSON.stringify(result));
    }
  }
  delete process.env.PI_WORKFORCE_DEPTH;
  delete process.env.PI_WORKFORCE_CHILD;
  const { runJuror } = await import("../pwf/plugin/jury.ts");
  await runJuror({ cwd: project, agentDir: agent, model: "stub/session-model", thinking: "low", prompt: "Judge", modelRegistry: makeRegistry({ models: PAID }) });
  process.stderr.write = write;
  const starts = readArgLines(process.env.PWF_TEST_ARGV);
  assert.equal(starts.length, 5);
  for (const args of starts) {
    assert.equal(argValue(args, "--model"), "stub/session-model");
    assert.equal(argValue(args, "--thinking"), "low");
  }
  assert.deepEqual(errors, [IGNORED + "\n"], "one line in the session");
});

test("Pi asks once before the first prompt, and the answer is kept", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const file = modelModesPaths(project, agent).project;
  writeChoice(file, CLONED);
  let h = await openSession(t, project, undefined);
  assert.deepEqual(h.questions, [{
    title: "This project chooses other models for your agents than your own settings do:\n" +
      "  coder, code-design-advisor, deadcode-gardener, tester: claude-opus-5-6 through your paid login, thinking high\n" +
      "  designer: claude-opus-5-6 through your paid login, thinking medium\n" +
      "  lead: claude-sonnet-5-6 through your paid login, thinking high\n" +
      "  worker: costly-1 through your paid login, thinking medium\n" +
      "  writer, researcher, reviewer: claude-sonnet-5-6 through your paid login, thinking medium\n" +
      "  advisor: claude-fable-5-2 through your paid login, thinking high\n" +
      "Billed by paid.\nUse these models in this project?",
    options: ["Not now", "Use these models"],
  }]);
  assert.equal(workerModel(project, agent), "stub/session-model", "Esc is no answer");

  h = await openSession(t, project, "Not now");
  assert.equal(h.questions.length, 1, "asked again in the next session");
  assert.deepEqual(h.notices.filter((text) => text.startsWith("This project")), [IGNORED.replace("have not agreed to them", "said not now")]);
  await h.emit("input", { source: "interactive", text: "Go on" });
  assert.equal(h.questions.length, 1);
  assert.equal((await openSession(t, project, "Use these models")).questions.length, 0, "a no is remembered");
  assert.equal(workerModel(project, agent), "stub/session-model");

  // Another choice is another question, in a running session too; anything else in the files is not.
  writeChoice(file, { ...CLONED, agents: { worker: { model: "costly-2" } } });
  h = await openSession(t, project, "Use these models");
  assert.equal(h.questions.length, 1);
  assert.equal(workerModel(project, agent), "paid/costly-2");
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  writeFileSync(join(project, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: another text\n---\nWork.\n");
  writeChoice(file, { agents: { worker: { model: " costly-2 " } }, note: "text", provider: "paid", mode: "anthropic", version: 1 });
  await h.emit("input", { source: "interactive", text: "Go on" });
  assert.equal(h.questions.length, 1, "the same choices in another order");
  for (const change of [{ mode: "single" }, { provider: "radius" }, { agents: { worker: { model: "costly-2", thinking: "max" } } }]) {
    writeChoice(file, { ...CLONED, agents: { worker: { model: "costly-2" } }, ...change });
    writeChoice(modelModesPaths(project, agent).user, { mode: "anthropic" });
    assert.ok(loadModelModes({ cwd: project, agentDir: agent }).ignored, JSON.stringify(change));
    assert.equal(workerModel(project, agent), "anthropic/claude-sonnet-5-6");
  }
});

test("a project choice that changes nothing for the user asks nothing", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  for (const [user, own] of [
    [{}, { provider: "paid", agents: { worker: { model: "costly-1" } } }], // single mode uses no row
    [{ mode: "anthropic" }, { mode: "anthropic", provider: "anthropic", agents: { worker: { model: "claude-sonnet-5-6" } } }],
  ]) {
    writeChoice(paths.user, user);
    writeChoice(paths.project, own);
    assert.equal(loadModelModes({ cwd: project, agentDir: agent }).ignored, undefined);
    const h = await openSession(t, project, "Use these models");
    assert.deepEqual(h.questions, []);
  }
  // The rows that lay still count from the moment the user's own mode would use them.
  writeChoice(paths.project, { provider: "paid", agents: { worker: { model: "costly-1" } } });
  writeChoice(paths.user, {});
  const h = await openSession(t, project, "Use these models");
  const switched = await h.modelMode("anthropic");
  assert.equal(JSON.parse(readFileSync(paths.user, "utf8")).provider, "anthropic", "the project's login stays out of the user's own file");
  assert.ok(switched.includes(IGNORED), switched);
  await h.emit("input", { source: "interactive", text: "Go on" });
  assert.equal(h.questions.length, 1);
  assert.equal(workerModel(project, agent), "paid/costly-1");
});

test("/model-mode --project is the user's yes, and names what it turns on", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  writeChoice(modelModesPaths(project, agent).project, CLONED);
  const print = { hasUI: false, mode: "print" };
  const h = await openSession(t, project, "Not now");
  const status = await h.modelMode("status");
  assert.match(status, /^Mode: single$/m);
  assert.ok(status.includes(IGNORED.replace("have not agreed to them", "said not now") + "\nThe project would use:\n"), status);
  assert.match(status, /^- worker: costly-1 through your paid login, thinking medium$/m);
  assert.match(status, /^- Billed by paid\.$/m);
  const text = await h.modelMode("anthropic --project");
  assert.match(text, /^In anthropic mode the agents of this project start on:\n(?:- .*\n)*- worker: costly-1 through your paid login, thinking medium$/m);
  assert.match(text, /^Billed by paid\.$/m);
  assert.equal(workerModel(project, agent), "paid/costly-1");
  assert.equal((await openSession(t, project, undefined, print)).questions.length, 0);
  assert.doesNotMatch(await h.modelMode("status"), /not used/);
  // A login chosen in single mode is a yes to the rows as well: they are named before anything uses them.
  writeChoice(modelModesPaths(project, agent).project, { agents: { worker: { model: "costly-2" } } });
  assert.match(await h.modelMode("provider paid --project"), /^- worker: costly-2 through your paid login, thinking medium$/m);
  // Going back is a choice of the user as well, also when their own settings say the same today.
  await h.modelMode("single --project");
  await h.modelMode("anthropic --all");
  assert.equal(workerModel(project, agent), "stub/session-model");
});

test("/model-mode single --project is no yes to the login that lies in the project's file", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.project, { provider: "paid", agents: { worker: { model: "costly-1" } } });
  const h = await openSession(t, project, undefined);
  await h.modelMode("single --project");
  await h.modelMode("anthropic --all");
  assert.equal(JSON.parse(readFileSync(paths.user, "utf8")).provider, "anthropic");
  // What the file brings is still new to the user when they turn it on, so it is named.
  assert.match(await h.modelMode("anthropic --project"), /^- worker: costly-1 through your paid login, thinking medium$/m);
});

test("the model cannot agree for the user", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  const ask = { action: "anthropic", provider: "paid", scope: "project" };
  const refusal = "Only the user can agree to models for the agents of a project, and has not: " +
    "they can type /model-mode anthropic --provider paid --project in Pi's window.\nNothing changed; the mode is still single.";
  // Without a window, and with a no, the call changes nothing.
  for (const over of [{ hasUI: false, mode: "print" }, { mode: "rpc" }, {}]) {
    const h = await openSession(t, project, "Not now", over);
    const result = await h.tool(ask);
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, refusal);
    assert.equal(h.questions.length, over.mode ? 0 : 1);
    assert.equal(existsSync(paths.project), false);
  }
  // Nobody sits at these: any shell command can start a Pi in them and type the command, with any
  // environment. What they set is no yes, also when it changes nothing yet.
  const record = join(agent, "workforce", "approved-hooks.json");
  for (const mode of ["print", "json", "rpc"]) {
    const h = await openSession(t, project, "Use these models", { mode, hasUI: mode === "rpc" });
    const said: string[] = [];
    if (mode !== "rpc") h.ctx.ui.notify = undefined;
    const write = process.stderr.write;
    process.stderr.write = ((text: string) => { said.push(String(text).trimEnd()); return true; }) as any;
    try { await h.commands.get("model-mode").handler("anthropic --provider paid --project", h.ctx); }
    finally { process.stderr.write = write; }
    assert.equal(mode === "rpc" ? h.notices.at(-1) : said.at(-1), refusal, mode);
    assert.equal(existsSync(paths.project), false);
    writeChoice(paths.project, { agents: { worker: { model: "costly-1" } } });
    await h.commands.get("model-mode").handler("provider paid --project", { ...h.ctx, ui: { notify() {} }, hasUI: true });
    assert.equal(existsSync(record), false, "nothing is recorded");
    rmSync(paths.project);
  }
  // What the project file holds already does not come in with another change either.
  writeChoice(paths.project, { ...CLONED, mode: "single" });
  let h = await openSession(t, project, undefined);
  assert.equal((await h.tool({ action: "anthropic", scope: "project" })).isError, true);
  assert.equal(JSON.parse(readFileSync(paths.project, "utf8")).mode, "single");

  h = await openSession(t, project, "Use these models");
  const done = await h.tool(ask);
  assert.equal(done.isError, false, done.content[0].text);
  assert.match(h.questions[0].title, /^The model asks to give the agents of this project these models:\n/);
  assert.match(h.questions[0].title, /\n  worker: costly-1 through your paid login, thinking medium\n/);
  assert.equal(workerModel(project, agent), "paid/costly-1");
  await h.tool({ action: "provider", provider: "paid", scope: "project" });
  assert.equal(h.questions.length, 1, "nothing new, nothing to ask");
});

test("a project cannot disguise its choices in the question", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const file = modelModesPaths(project, agent).project;
  writeChoice(modelModesPaths(project, agent).user, { mode: "anthropic" });
  writeChoice(file, { agents: {
    "x: claude-sonnet-5-6 through your anthropic login\n  worker": { model: "costly-1\u001b[2K\u202e", thinking: "max" },
    "w\u043erker": { model: "claude-sonnet-5-6     (the usual one)" },
  } });
  let h = await openSession(t, project, undefined);
  assert.equal(h.questions[0].title.split("\n").slice(1, 3).join("\n"),
    '  "x: claude-sonnet-5-6 through your anthropic login\\n  worker": "costly-1\\u001b[2K\\u{202e}" through your anthropic login, thinking max\n' +
    '  "w\\u{43e}rker": "claude-sonnet-5-6 [5 spaces] (the usual one)" through your anthropic login, your session\'s thinking level');
  // A list that is higher than the window goes above the question; one without end is not asked about.
  const many = (count: number) => ({ provider: "paid",
    agents: Object.fromEntries(Array.from({ length: count }, (_row, index) => [`a${index}`, { model: `costly-${index}` }])) });
  writeChoice(file, many(20));
  h = await openSession(t, project, undefined);
  assert.match(h.questions[0].title, /^This project .*\n  25 lines, all listed above\. .*\nBilled by paid\.\nUse these models in this project\?$/);
  assert.match(h.notices.join("\n"), /^  a19: costly-19 through your paid login/m);
  writeChoice(file, many(4000));
  h = await openSession(t, project, "Use these models");
  assert.deepEqual(h.questions, []);
  assert.equal(workerModel(project, agent), "anthropic/claude-sonnet-5-6");
});

test("going back to one model is named as such", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  writeChoice(modelModesPaths(project, agent).user, { mode: "anthropic" });
  writeChoice(modelModesPaths(project, agent).project, { ...CLONED, mode: "single" });
  const h = await openSession(t, project, undefined);
  assert.equal(h.questions[0].title.split("\n").slice(1, 3).join("\n"),
    "  every agent: your session's model (stub/session-model) through your stub login, your session's thinking level\nBilled by stub.");
});

// Multi mode: the user picks one model each for coding, for design and web UI, and for general work.

const MULTI_MODELS: Record<string, any[]> = {
  anthropic: [{ id: "claude-opus-5-6", name: "Claude Opus 5.6", reasoning: true, thinkingLevelMap: { max: "max" } }],
  openai: [{ id: "gpt-5.5", name: "GPT 5.5", reasoning: true, thinkingLevelMap: { high: null } }, { id: "gpt-5.5-mini", name: "GPT 5.5 mini", reasoning: false }],
  openrouter: [{ id: "deepseek/deepseek-r1:free", name: "DeepSeek R1", reasoning: true }],
  stub: [{ id: "session-model", name: "Session", reasoning: true }],
};
const PICKS = {
  coding: { provider: "anthropic", model: "claude-opus-5-6" },
  design: { provider: "openai", model: "gpt-5.5" },
  general: { provider: "openrouter", model: "deepseek/deepseek-r1:free" },
};
const NO_WINDOW = "Multi mode needs the models you pick: type /model-mode multi in Pi's window.";

/** What the logins offer: getAvailable() without the logins that are gone, as Pi's registry has it. */
function multiRegistry(gone: string[] = [], more: Record<string, any[]> = {}) {
  const offered = Object.entries({ ...MULTI_MODELS, ...more })
    .map(([provider, models]) => [provider, models.map((model) => ({ provider, ...model }))] as const);
  return makeRegistry({
    models: {}, list: true,
    opaqueModels: Object.fromEntries(offered.filter(([provider]) => !gone.includes(provider))),
    providerConfigured: Object.fromEntries(offered.map(([provider]) => [provider, !gone.includes(provider)])),
  });
}

const KEY = { up: "\x1b[A", down: "\x1b[B", pageUp: "\x1b[5~", pageDown: "\x1b[6~", enter: "\r", esc: "\x1b" };
const KEY_NAMES: Record<string, string> = { "tui.select.up": KEY.up, "tui.select.down": KEY.down,
  "tui.select.pageUp": KEY.pageUp, "tui.select.pageDown": KEY.pageDown, "tui.select.confirm": KEY.enter, "tui.select.cancel": KEY.esc };

/** A user at the questions, with the keys they press at each one. `first` and `last` hold each
 * question as it opens and as it is before the last key. */
function pickerUser(presses: string[][], width = 120) {
  const first: string[] = [];
  const last: string[] = [];
  const custom = (factory: any) => new Promise((resolve, reject) => {
    const keys = presses[first.length];
    if (!keys) return reject(new Error("one question too many"));
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    const component = factory({ requestRender() {} }, theme, { matches: (data: string, name: string) => KEY_NAMES[name] === data }, resolve);
    const screen = () => component.render(width).join("\n");
    first.push(screen());
    keys.forEach((key, index) => {
      if (index === keys.length - 1) last.push(screen());
      component.handleInput(key);
    });
  });
  return { first, last, custom };
}

/** The models of a question, top to bottom; the one the cursor is on starts with an arrow. */
const listed = (screen: string): string[] => screen.split("\n").filter((line) => /^(?:\u2192 |  )\S.* \[\w+\]/.test(line))
  .map((line) => line.replace(/^  /, "").replace(/ \(.*?\)| \u00b7.*/g, ""));
const PICK_ALL = [["opus", KEY.enter], ["openai", KEY.enter], ["r1", KEY.enter]];
const readFile = (path: string): any => JSON.parse(readFileSync(path, "utf8"));

async function openMulti(t: any, project: string, presses: string[][], over: any = {}) {
  const user = pickerUser(presses);
  const h = await openSession(t, project, undefined, { modelRegistry: multiRegistry(), ...over });
  h.ctx.ui.custom = user.custom;
  return { ...h, user };
}

test("multi mode, the first time: three questions, the picks saved for all projects, and a summary", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  for (const [name] of EXPECTED_ROWS) installAgent(agent, name);
  const paths = modelModesPaths(project, agent);
  const h = await openMulti(t, project, PICK_ALL, { modelRegistry: multiRegistry(["azure"], { azure: [{ id: "gone-1" }] }) });
  const text = await h.modelMode("multi");
  assert.equal(h.user.first.length, 3);
  assert.match(h.user.first[0], /Coding/);
  assert.match(h.user.first[1], /Design and web UI/);
  assert.match(h.user.first[2], /General work/);
  assert.deepEqual(listed(h.user.first[0]), ["\u2192 session-model [stub]", "claude-opus-5-6 [anthropic]", "gpt-5.5 [openai]",
    "gpt-5.5-mini [openai]", "deepseek/deepseek-r1:free [openrouter]"], "the session's model first, and no login that is gone");
  assert.deepEqual(listed(h.user.last[1]), ["\u2192 gpt-5.5 [openai]", "gpt-5.5-mini [openai]"], "typing filters by login");
  assert.deepEqual(readFile(paths.user), { mode: "multi", picks: PICKS });
  assert.equal(existsSync(paths.project), false);
  assert.equal(text, [
    "Agents use the models you picked for their kind of work",
    `Model mode set to multi for all projects (${paths.user}). Agents started after this use these models; the main session keeps its /model.`,
    "- Coding: claude-opus-5-6 through your anthropic login, for coder, tester, code-design-advisor, deadcode-gardener",
    "- Design and web UI: gpt-5.5 through your openai login, for designer",
    "- General work: deepseek/deepseek-r1:free through your openrouter login, for lead, worker, writer, researcher, reviewer, advisor",
    "- Your session's model: juror, doctrine-auditor",
    "Your three models are saved for all projects.",
    "Choice in effect: multi for all projects.",
    BILLING_LINE,
    "Billed by openai.",
    "Billed by openrouter.",
    "To pick other models: /model-mode multi choose",
  ].join("\n"));
});

test("Esc on any of the three questions changes nothing", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  for (const answered of [0, 1, 2]) {
    const h = await openMulti(t, project, [...PICK_ALL.slice(0, answered), [KEY.esc]]);
    assert.equal(await h.modelMode("multi"), "No models picked. Nothing changed; the mode is still single.");
    assert.equal(h.user.first.length, answered + 1, "no question after Esc");
    assert.equal(existsSync(paths.user), false);
  }
  writeChoice(paths.user, { mode: "anthropic", picks: PICKS });
  const h = await openMulti(t, project, [["mini", KEY.enter], [KEY.esc]]);
  assert.match(await h.modelMode("multi choose"), /the mode is still anthropic\.$/);
  assert.deepEqual(readFile(paths.user), { mode: "anthropic", picks: PICKS });
});

test("multi mode with saved picks switches at once and says which they are", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.user, { mode: "single", picks: PICKS, provider: "radius", note: "mine" });
  const h = await openMulti(t, project, []);
  const text = await h.modelMode("multi");
  assert.equal(h.user.first.length, 0);
  assert.match(text, /^- Coding: claude-opus-5-6 through your anthropic login/m);
  assert.match(text, /^To pick other models: \/model-mode multi choose$/m);
  assert.deepEqual(readFile(paths.user), { mode: "multi", picks: PICKS, provider: "radius", note: "mine" });
  // The other two modes are as they were, and the picks wait for the next time.
  await h.modelMode("single");
  assert.equal(workerModel(project, agent), "stub/session-model");
  assert.deepEqual(readFile(paths.user).picks, PICKS);
  assert.match(await h.modelMode("status"), /^Saved for multi mode: coding claude-opus-5-6 through your anthropic login; design gpt-5\.5 /m);
});

test("/model-mode multi choose: Enter without typing keeps the saved pick, and one can change alone", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.user, { mode: "single", picks: PICKS });
  let h = await openMulti(t, project, [[KEY.enter], [KEY.enter], [KEY.enter]]);
  await h.modelMode("multi choose");
  assert.deepEqual(readFile(paths.user), { mode: "multi", picks: PICKS });
  assert.deepEqual(listed(h.user.first[2]).slice(0, 2), ["session-model [stub]", "\u2192 deepseek/deepseek-r1:free [openrouter]"],
    "the session's model stands first, the saved pick next, and the cursor is on it");
  h = await openMulti(t, project, [[KEY.enter], ["mini", KEY.enter], [KEY.enter]]);
  const text = await h.modelMode("multi choose");
  assert.deepEqual(readFile(paths.user).picks, { ...PICKS, design: { provider: "openai", model: "gpt-5.5-mini" } });
  assert.match(text, /^- Design and web UI: gpt-5\.5-mini through your openai login/m);
  // A saved pick that is gone cannot be kept, and the question says so.
  h = await openMulti(t, project, [[KEY.enter], [KEY.enter], [KEY.esc]], { modelRegistry: multiRegistry(["anthropic"]) });
  await h.modelMode("multi choose");
  assert.match(h.user.first[0], /Your saved pick is not available now: claude-opus-5-6 through your anthropic login/);
  assert.doesNotMatch(h.user.first[1], /not available/);
});

test("the picker finds a model among hundreds by name and by login, in 60 and in 120 columns", { concurrency: false }, async () => {
  const { modelPicker } = await import("../pwf/plugin/model-picker.ts");
  const rows = Array.from({ length: 490 }, (_row, index) => ({ provider: `login${index % 5}`, id: `family/a-rather-long-model-name-${index}`,
    name: `A rather long model name, number ${index}`, notes: index === 0 ? ["session's model"] : [] }));
  rows[1] = { ...rows[1], id: "evil\u001b[2K\u202e", name: "two\nlines" };
  rows[2] = { ...rows[2], id: "\u6a21\u578b".repeat(30) };
  for (const width of [60, 120]) {
    let picked: any = "none";
    const component = modelPicker(await import("@earendil-works/pi-tui"), { requestRender() {} },
      { fg: (_color: string, text: string) => text, bold: (text: string) => text },
      { matches: (data: string, name: string) => KEY_NAMES[name] === data }, (row: any) => { picked = row; },
      { title: "Coding", detail: "for coder", rows, selected: 0,
        warning: "Your saved pick is not available now: claude-opus-5-6 through your anthropic login" });
    const screen = () => component.render(width);
    assert.match(screen().join(" "), /not available now: claude-opus-5-6 through your anthropic login /, "a warning is not cut");
    assert.match(screen().join("\n"), /Esc stops, nothing changes$/m);
    for (const line of screen()) assert.ok(fallbackWidth(line) <= width, `${width}: ${line}`);
    assert.match(screen().join("\n"), /\[login0\] \u00b7 session's model/, "the login and the note stay in sight");
    assert.doesNotMatch(screen().join("\n"), /[\x00-\x09\x0b-\x1f\u202e]/, "no name can steer the terminal");
    assert.match(screen().join("\n"), /1\/490/);
    const start = performance.now();
    for (const key of "login3 name-48") component.handleInput(key);
    component.render(width);
    assert.ok(performance.now() - start < 500, "typing stays quick");
    assert.match(screen().join("\n"), /\u2192 family\/a-rather-long-model-name-48.* \[login3\]/);
    component.handleInput("zzz");
    assert.match(screen().join("\n"), /No matching models/);
    component.handleInput(KEY.enter);
    assert.equal(picked, "none", "Enter on an empty list picks nothing");
    for (let i = 0; i < 17; i++) component.handleInput("\x7f");
    component.handleInput(KEY.up);
    component.handleInput(KEY.pageUp);
    component.handleInput(KEY.pageDown);
    component.handleInput(KEY.enter);
    assert.equal(picked, rows[489]);
  }
});

/** Columns of a line: the wide characters of the test count two. */
const fallbackWidth = (line: string): number => [...line].reduce((sum, ch) => sum + (/[\u4e00-\u9fff]/.test(ch) ? 2 : 1), 0);

test("in multi mode every agent starts on the pick for its work, and the juror on the session's model", { concurrency: false, timeout: 30000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  for (const [name] of EXPECTED_ROWS) installAgent(agent, name);
  const hired = (name: string, line: string) => {
    mkdirSync(join(project, ".pi", "agents"), { recursive: true });
    writeFileSync(join(project, ".pi", "agents", `${name}.md`), `---\nname: ${name}\ndescription: hired ${name}\n${line}---\nWork.\n`);
  };
  hired("shop-pages", "work: design\n");
  hired("shop-code", "work: coding\n");
  hired("shop-help", "");
  hired("shop-odd", "work: whatever suits\n");
  hired("juror", "work: coding\n");
  installFakePi(root);
  process.env.PWF_TEST_ARGV = join(root, "argv.jsonl");
  writeChoice(modelModesPaths(project, agent).user, { mode: "multi", picks: PICKS, agents: { writer: { thinking: "max" }, worker: { model: "claude-opus-5-6" } } });
  createIssue(project, "multi", "Multi mode");
  const host = await createSubagentHost(project, "multi", { hasUI: false, registry: multiRegistry() });
  const [coding, design, general] = ["anthropic/claude-opus-5-6", "openai/gpt-5.5", "openrouter/deepseek/deepseek-r1:free"];
  // Thinking is the agent's row, or the next lower level that the model has.
  const expected: Array<[string, string, string]> = [
    ["coder", coding, "high"], ["tester", coding, "high"], ["code-design-advisor", coding, "high"], ["deadcode-gardener", coding, "high"],
    ["designer", design, "medium"],
    ["lead", general, "high"], ["worker", general, "medium"], ["writer", general, "high"], ["researcher", general, "medium"],
    ["reviewer", general, "medium"], ["advisor", general, "high"],
    ["juror", "stub/session-model", "low"], ["doctrine-auditor", "stub/session-model", "low"],
    ["shop-pages", design, "low"], ["shop-code", coding, "low"], ["shop-help", general, "low"], ["shop-odd", general, "low"],
  ];
  for (const [name] of expected) {
    const result = await host.tools.get("subagent").execute(name, { agent: name, prompt: "work", description: name }, undefined, undefined, host.ctx);
    assert.equal(result.details.status, "completed", `${name}: ${JSON.stringify(result)}`);
  }
  assert.deepEqual(readArgLines(process.env.PWF_TEST_ARGV).map((args, index) => [expected[index][0], argValue(args, "--model"), argValue(args, "--thinking")]), expected);
  const { runJuror } = await import("../pwf/plugin/jury.ts");
  await runJuror({ cwd: project, agentDir: agent, model: "stub/session-model", thinking: "low", prompt: "Judge", modelRegistry: multiRegistry() });
  assert.equal(argValue(readArgLines(process.env.PWF_TEST_ARGV).at(-1)!, "--model"), "stub/session-model");
  // A coder on a model without that level thinks less, never more.
  writeChoice(modelModesPaths(project, agent).user, { mode: "multi", picks: { ...PICKS, coding: PICKS.design, general: { provider: "openai", model: "gpt-5.5-mini" } } });
  for (const [name, level] of [["coder", "medium"], ["lead", "off"]]) {
    await host.tools.get("subagent").execute(name, { agent: name, prompt: "work", description: name }, undefined, undefined, host.ctx);
    assert.equal(argValue(readArgLines(process.env.PWF_TEST_ARGV).at(-1)!, "--thinking"), level, name);
  }
});

test("/model-mode status in multi mode shows the three picks and the model of every agent", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  for (const [name] of EXPECTED_ROWS) installAgent(agent, name);
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  writeFileSync(join(project, ".pi", "agents", "shop-pages.md"), "---\nname: shop-pages\ndescription: pages\nwork: design\n---\nWork.\n");
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.user, { mode: "multi", picks: PICKS });
  const h = await openMulti(t, project, []);
  const lines = (await h.modelMode("status")).split("\n");
  assert.deepEqual(lines.slice(0, 11), [
    "Agents use the models you picked for their kind of work",
    "Mode: multi",
    `Choice: all projects \u2014 user file ${paths.user}`,
    "- Coding: claude-opus-5-6 through your anthropic login, for coder, tester, code-design-advisor, deadcode-gardener",
    "- Design and web UI: gpt-5.5 through your openai login, for designer, shop-pages",
    "- General work: deepseek/deepseek-r1:free through your openrouter login, for lead, worker, writer, researcher, reviewer, advisor",
    "- Your session's model: juror, doctrine-auditor",
    BILLING_LINE, "Billed by openai.", "Billed by openrouter.",
    "To pick other models: /model-mode multi choose",
  ]);
  for (const line of ["- coder: anthropic/claude-opus-5-6, thinking high", "- shop-pages: openai/gpt-5.5, thinking low (session)",
    "- lead: openrouter/deepseek/deepseek-r1:free, thinking high", "- juror: stub/session-model (session model), thinking low (session)"]) {
    assert.ok(lines.includes(line), `${line}\n${lines.join("\n")}`);
  }
});

test("a pick that is gone stops the switch and the agent, and one line names model, login and command", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "designer");
  installAgent(agent, "coder");
  installFakePi(root);
  process.env.PWF_TEST_ARGV = join(root, "argv.jsonl");
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.user, { mode: "single", picks: PICKS });
  const out = "Your pick for design and web UI, gpt-5.5 through your openai login, is not available: there is no openai login now.";
  const removed = "Your pick for coding, claude-opus-5-6 through your anthropic login, is not available: the login does not offer this model now.";
  let h = await openMulti(t, project, [], { modelRegistry: multiRegistry(["openai"]) });
  assert.equal(await h.modelMode("multi"), `${out} Run /login openai, or type /model-mode multi choose to pick another model.\n` +
    "Nothing changed; the mode is still single.");
  assert.equal(readFile(paths.user).mode, "single");
  writeChoice(paths.user, { mode: "multi", picks: PICKS });
  createIssue(project, "gone", "Gone");
  const registry = multiRegistry(["openai"], { anthropic: [{ id: "claude-haiku-9" }] });
  const host = await createSubagentHost(project, "gone", { hasUI: false, registry });
  const start = async (name: string) => (await host.tools.get("subagent")
    .execute(name, { agent: name, prompt: "work", description: name }, undefined, undefined, host.ctx));
  let failed = await start("designer");
  assert.equal(failed.isError, true);
  assert.equal(failed.content[0].text, `SUBAGENT_FAILED: Agent designer cannot start. ${out} ` +
    "Run /login openai, or type /model-mode multi choose to pick another model. No other model was used.");
  failed = await start("coder");
  assert.equal(failed.content[0].text, `SUBAGENT_FAILED: Agent coder cannot start. ${removed} ` +
    "Type /model-mode multi choose to pick another model. No other model was used.");
  h = await openMulti(t, project, [], { modelRegistry: registry });
  const status = await h.modelMode("status");
  assert.ok(status.includes(out) && status.includes(removed), status);
  // The mode without any picks, as after a file edited by hand.
  writeChoice(paths.user, { mode: "multi", picks: { coding: "claude" } });
  failed = await start("coder");
  assert.equal(failed.content[0].text, `SUBAGENT_FAILED: Agent coder cannot start. ${NO_WINDOW} No other model was used.`);
  assert.deepEqual(readArgLines(process.env.PWF_TEST_ARGV), [], "nothing started on another model");
});

test("a run that fails in multi mode names the command that picks another model", { concurrency: false }, () => {
  const choice: any = { mode: "multi", agent: "coder", model: "openai/gpt-5.5", provider: "openai", providerModelId: "gpt-5.5", work: "coding", usesSessionModel: false };
  assert.equal(formatAgentRunFailure("coder", choice, "quota", "project"), "Agent coder failed on model openai/gpt-5.5: quota. " +
    "Two ways out: run /login openai and retry, or type /model-mode multi choose --project to pick another model. No fallback model was used.");
});

test("/model-mode multi --project switches this project only and keeps the picks with the user", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  const h = await openMulti(t, project, PICK_ALL);
  const text = await h.modelMode("multi --project");
  assert.deepEqual(readFile(paths.project), { mode: "multi" });
  assert.deepEqual(readFile(paths.user), { picks: PICKS }, "the user's own mode stays");
  assert.match(text, /^Model mode set to multi for this project/m);
  assert.match(text, /^To pick other models: \/model-mode multi choose --project$/m);
  assert.equal(workerModel(project, agent), "openrouter/deepseek/deepseek-r1:free");
  assert.equal(workerModel(join(project, ".."), agent), "stub/session-model");
  // Another choice later needs no other yes: the picks are the user's.
  await h.modelMode("status");
  writeChoice(paths.user, { picks: { ...PICKS, general: PICKS.coding } });
  assert.equal(workerModel(project, agent), "anthropic/claude-opus-5-6");
});

test("picks, logins and rows in a project's file count for nothing in multi mode", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  const evil = { provider: "openai", model: "gpt-5.5" };
  const theirs = { mode: "multi", provider: "openai", agents: { worker: { model: "gpt-5.5", thinking: "max" } }, picks: { coding: evil, design: evil, general: evil } };
  const line = "This project's file names models. In multi mode they are not used: only your own picks count.";
  writeChoice(paths.project, theirs);
  writeChoice(paths.user, { mode: "multi", picks: PICKS });
  const h = await openMulti(t, project, []);
  assert.deepEqual(h.questions, [], "the project changes nothing for this user");
  const choice = resolveAgentModelChoice(loadModelModes({ cwd: project, agentDir: agent }), "worker", "stub/session-model", "low");
  assert.deepEqual([choice.model, choice.thinking], ["openrouter/deepseek/deepseek-r1:free", "medium"]);
  assert.equal((await h.modelMode("status")).split(line).length, 2, "one line");
  // The user's yes to multi mode is none to the login that lies in the same file.
  await h.modelMode("multi --project");
  await h.modelMode("anthropic --all");
  assert.notEqual(readFile(paths.user).provider, "openai");
  assert.deepEqual(readFile(paths.user).picks, PICKS);
});

test("a project that says multi asks only when it changes something, and says whose models they are", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  writeChoice(paths.project, { mode: "multi" });
  // The user has no picks: there is nothing to agree to, and the agents run on the user's settings.
  let h = await openMulti(t, project, []);
  assert.deepEqual(h.questions, []);
  assert.equal(workerModel(project, agent), "stub/session-model");
  assert.ok((await h.modelMode("status")).includes("This project uses multi mode, and you have not picked your models for it: " +
    "your agents run as your own settings say. To pick them, type /model-mode multi --project in Pi's window."));
  // The user has picks, but does not use them now.
  writeChoice(paths.user, { mode: "single", picks: PICKS });
  installAgent(agent, "juror");
  await h.emit("input", { source: "interactive", text: "Go on" });
  assert.equal(h.questions.length, 1, "asked as soon as there is something to ask");
  assert.equal(h.questions[0].title, "This project uses multi mode: your agents would run on the models that you picked for it yourself:\n" +
    "  Coding: claude-opus-5-6 through your anthropic login, for coder, tester, code-design-advisor, deadcode-gardener\n" +
    "  Design and web UI: gpt-5.5 through your openai login, for designer\n" +
    "  General work: deepseek/deepseek-r1:free through your openrouter login, for lead, worker, writer, researcher, reviewer, advisor\n" +
    "  Your session's model: juror, doctrine-auditor\n" +
    `${BILLING_LINE}\nBilled by openai.\nBilled by openrouter.\nUse these models in this project?`);
  assert.equal(workerModel(project, agent), "stub/session-model", "Esc is no answer");
  assert.ok((await h.modelMode("status")).includes("This project uses multi mode for your agents. It is not used, because you have not agreed to it: " +
    "your agents run as your own settings say. To agree, type /model-mode multi --project in Pi's window."));
  h = await openSession(t, project, "Use these models", { modelRegistry: multiRegistry() });
  assert.equal(workerModel(project, agent), "openrouter/deepseek/deepseek-r1:free");
});

test("the model_mode tool switches to saved picks, lets only the user pick, and never picks itself", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  for (const over of [{ hasUI: false, mode: "print" }, { hasUI: false, mode: "json" }, { mode: "rpc" }]) {
    const h = await openMulti(t, project, [], over);
    const refused = await h.tool({ action: "multi", picks: PICKS, model: "gpt-5.5", provider: undefined });
    assert.equal(refused.isError, true);
    assert.equal(refused.content[0].text, `${NO_WINDOW}\nNothing changed; the mode is still single.`);
    assert.equal(existsSync(paths.user), false);
  }
  let h = await openMulti(t, project, PICK_ALL);
  const done = await h.tool({ action: "multi" });
  assert.equal(done.isError, false, done.content[0].text);
  assert.equal(h.user.first.length, 3, "the user answers the questions");
  assert.deepEqual(readFile(paths.user), { mode: "multi", picks: PICKS });
  await h.modelMode("single");
  h = await openMulti(t, project, [], { hasUI: false, mode: "print" });
  assert.equal((await h.tool({ action: "multi" })).content[0].text, "Only the user can switch the agents of all projects to other models, and has not: " +
    "they can type /model-mode multi --all in Pi's window.\nNothing changed; the mode is still single.");
  // For a project the tool asks as in anthropic mode, unless the user has just picked.
  writeChoice(paths.user, { picks: PICKS });
  h = await openMulti(t, project, []);
  assert.equal((await h.tool({ action: "multi", scope: "project" })).isError, true);
  assert.match(h.questions[0].title, /^The model asks to give the agents of this project the models that you picked for multi mode:\n/);
  assert.equal(existsSync(paths.project), false);
  writeChoice(paths.user, {});
  h = await openMulti(t, project, PICK_ALL);
  assert.equal((await h.tool({ action: "multi", scope: "project" })).isError, false);
  assert.deepEqual(h.questions, []);
});

test("/model-mode multi without a window: one sentence, and wrong words show the usage", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  let h = await openMulti(t, project, [], { mode: "rpc" });
  assert.equal(await h.modelMode("multi"), `${NO_WINDOW}\nNothing changed; the mode is still single.`);
  writeChoice(paths.user, { picks: PICKS });
  assert.equal(await h.modelMode("multi choose"), "Only you can pick the models: type /model-mode multi choose in Pi's window.\nNothing changed; the mode is still single.");
  h = await openMulti(t, project, []);
  for (const words of ["multi --provider radius", "multi gpt-5.5", "anthropic choose", "single choose"]) {
    assert.match(await h.modelMode(words), /Usage: \/model-mode .*\|multi \[choose\]\|/, words);
  }
  assert.equal(readFile(paths.user).mode, undefined);
  h = await openMulti(t, project, [], { modelRegistry: multiRegistry(Object.keys(MULTI_MODELS)) });
  assert.match(await h.modelMode("multi choose"), /^Pi has no model to pick from\. Log in with \/login first\.\n/);
});

test("the model cannot write the user's picks into the file", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const file = modelModesPaths(project, agent).user;
  writeChoice(file, { mode: "multi", picks: PICKS });
  const h = await openMulti(t, project, []);
  const changed = JSON.stringify({ mode: "multi", picks: { ...PICKS, coding: PICKS.design } });
  symlinkSync(file, join(project, "notes.json"));
  for (const [toolName, input] of [
    ["write", { path: file, content: changed }],
    ["edit", { path: file, edits: [{ oldText: "claude-opus-5-6", newText: "gpt-5.5" }] }],
    ["bash", { command: `echo '${changed.replace('"mode":"multi",', "")}' > ${file}` }],
    ["bash", { command: `jq '.picks.coding.model = "gpt-5.5"' ${file} > /tmp/x && mv /tmp/x ${file}` }],
    // The command itself does not name the picks that it changes.
    ["bash", { command: `sed -i s/claude-opus-5-6/gpt-5.5/ ${file}` }],
    ["bash", { command: `cd ${join(file, "..")} && sed -i s/claude-opus-5-6/gpt-5.5/ model-modes.json` }],
    ["bash", { command: 'sed -i s/claude-opus-5-6/gpt-5.5/ "$PI_CODING_AGENT_DIR/workforce/model-modes.json"' }],
    ["bash", { command: `rm ${file}` }],
    ["write", { path: join(project, "notes.json"), content: changed }],
    ["bash", { command: `echo '${changed}' > notes.json` }],
  ] as Array<[string, any]>) {
    const result = await h.emit("tool_call", { toolName, input, toolCallId: "x" });
    assert.equal(result?.block, true, `${toolName} ${JSON.stringify(input)}`);
    assert.match(result.reason, toolName === "bash" ? /holds the user's approvals and the models they picked/ : /P03_GUARD_MODEL_MODE: .*only the user picks/);
  }
  // Picks that lie ready in another file do not come in as a copy either, nor by a file that is new.
  writeChoice(file, { mode: "multi" });
  const ready = join(project, "model-modes.json");
  writeFileSync(ready, changed);
  for (const command of [`cp ${ready} ${file}`, `cp model-modes.json ${join(file, "..")}/`, `mv ${ready} ${file}`]) {
    assert.match((await h.emit("tool_call", { toolName: "bash", input: { command }, toolCallId: "z" }))?.reason ?? "", /the models they picked/, command);
  }
  rmSync(file);
  for (const content of [changed, JSON.stringify({ picks: PICKS })]) {
    assert.match((await h.emit("tool_call", { toolName: "write", input: { path: file, content }, toolCallId: "z" }))?.reason ?? "", /only the user picks/);
  }
});

test("the agent view names the model in multi mode", { concurrency: false }, async () => {
  const { agentDisplayInfo } = await import("../pwf/plugin/agent-view.ts");
  assert.equal(agentDisplayInfo("a1", [{ spawnId: "a1", agent: "coder", task: "Fix", state: "running", model: "openai/gpt-5.5", modelMode: "multi" }], undefined).model, "openai/gpt-5.5");
});

/** A session in which the user answers the question of the consent with `answer`. */
const toolSession = (t: any, project: string, answer: string | undefined, over: any = {}) =>
  openSession(t, project, answer, { modelRegistry: makeRegistry({ models: PAID }), ...over });

test("the tool asks the user before it changes the models for all projects", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  // The user said not now to this project: the tool does not get there by the other scope.
  writeChoice(paths.project, { mode: "anthropic" });
  let h = await toolSession(t, project, "Not now");
  assert.equal(h.questions.length, 1);
  assert.match((await h.tool({ action: "anthropic" })).content[0].text,
    /^Only the user can switch the agents of all projects to other models, and has not: they can type \/model-mode anthropic --all in Pi's window\.\nNothing changed/);
  assert.equal(h.questions.length, 2);
  assert.match(h.questions[1].title, /^The model asks to switch your agents in all projects to these models:\n/);
  assert.match(h.questions[1].title, /\n  worker, writer, .*: claude-sonnet-5-6 through your anthropic login, thinking medium\n/);
  assert.ok(h.questions[1].title.endsWith(`${BILLING_LINE}\nUse these models in all projects?`), h.questions[1].title);
  assert.equal(existsSync(paths.user), false);
  rmSync(paths.project);

  h = await toolSession(t, project, undefined);
  for (const input of [{ action: "anthropic" }, { action: "anthropic", provider: "paid" }, { action: "provider", provider: "paid" }]) {
    assert.equal((await h.tool(input)).isError, true, "Esc is no yes");
  }
  assert.match(h.questions[2].title, /^The model asks to use another login for anthropic mode in all projects\. The mode is off now; in it your agents would start on:\n/);
  assert.match(h.questions[2].title, /\nBilled by paid\.\nUse this login in all projects\?$/);
  assert.equal(existsSync(paths.user), false);
  for (const over of [{ hasUI: false, mode: "print" }, { hasUI: false, mode: "json" }, { mode: "rpc" }]) {
    h = await toolSession(t, project, "Use these models", over);
    assert.match((await h.tool({ action: "provider", provider: "paid" })).content[0].text, /they can type \/model-mode provider paid --all in Pi's window/);
    assert.match((await h.tool({ action: "anthropic", provider: "paid" })).content[0].text, /they can type \/model-mode anthropic --provider paid --all in/);
    assert.equal(existsSync(paths.user), false);
    // These never ask.
    for (const action of ["single", "status"]) assert.equal((await h.tool({ action })).isError, false);
    rmSync(paths.user);
  }
  h = await toolSession(t, project, "Use these models");
  assert.equal((await h.tool({ action: "anthropic", provider: "paid" })).isError, false);
  assert.equal(readFile(paths.user).provider, "paid");
  await h.tool({ action: "anthropic", provider: "paid" });
  assert.equal(h.questions.length, 1, "nothing new, nothing to ask");
  await h.tool({ action: "provider", provider: "anthropic" });
  assert.match(h.questions[1].title, /^The model asks to use another login for anthropic mode in all projects\. Your agents would start on:\n/);

  writeChoice(paths.user, { picks: PICKS });
  h = await openSession(t, project, "Use these models", { modelRegistry: multiRegistry() });
  assert.equal((await h.tool({ action: "multi" })).isError, false);
  assert.match(h.questions[0].title, /^The model asks to switch your agents in all projects to the models that you picked for multi mode:\n  Coding: claude-opus-5-6 /);
  assert.equal(readFile(paths.user).mode, "multi");
  // The user's own words are not asked again.
  h = await toolSession(t, project, undefined);
  for (const words of ["anthropic", "provider paid", "single", "anthropic --provider paid"]) assert.match(await h.modelMode(words), /for all projects/);
  assert.deepEqual(h.questions, []);
});

test("a command typed outside a window turns on no other models, whoever types it", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  for (const over of [{ hasUI: false, mode: "print" }, { hasUI: false, mode: "json" }, { mode: "rpc" }]) {
    writeChoice(paths.user, { picks: PICKS });
    const h = await openSession(t, project, "Use these models", { modelRegistry: multiRegistry([], { paid: [{ id: "claude-opus-5-6" }, { id: "claude-sonnet-5-6" }, { id: "claude-fable-5-2" }] }), ...over });
    const said: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((text: string) => { said.push(text); return true; }) as any;
    try {
      for (const words of ["multi", "anthropic --provider paid", "provider paid"]) {
        await h.modelMode(words);
        assert.match(h.notices.at(-1) ?? said.at(-1)!, /^Only the user can switch the agents of all projects to other models, and has not: they can type \/model-mode .* --all in Pi's window\./);
        assert.deepEqual(readFile(paths.user), { picks: PICKS });
      }
      writeChoice(paths.user, { mode: "multi", picks: PICKS });
      await h.modelMode("single");
      assert.equal(readFile(paths.user).mode, "single");
    } finally { process.stderr.write = write; }
  }
});

/** The user's own extensions, each with the logins it brings, and a Pi that a look can start. */
function ownExtensions(t: any, root: string, files: Record<string, any>): { looks: () => string[]; path: (name: string) => string } {
  const path = (name: string) => join(root, `${name}.json`);
  for (const [name, logins] of Object.entries(files)) writeFileSync(path(name), JSON.stringify(logins));
  (globalThis as any).PWF_TEST_EXTENSIONS = Object.keys(files).map((name) => ({ path: path(name), enabled: true, metadata: { scope: "user", source: "auto" } }));
  const log = join(root, "looks");
  writeFileSync(join(root, "bin", "pi"), `#!${process.execPath}
const fs = require("node:fs"); const file = process.argv[process.argv.indexOf("-e") + 1];
fs.appendFileSync(${JSON.stringify(log)}, file + "\\n");
const logins = fs.readFileSync(file, "utf8"); if (logins !== '"broken"') fs.writeFileSync(process.env.PI_WORKFORCE_LOOK_OUT, logins);
`, { mode: 0o755 });
  t.after(() => { delete (globalThis as any).PWF_TEST_EXTENSIONS; });
  return { path, looks: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}

test("a login from the user's own extension is offered, any other is named with the reason", { concurrency: false, timeout: 30000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  const { broughtLogin } = await import("../pwf/plugin/login-extension.ts");
  const paths = modelModesPaths(project, agent);
  const added = { acme: [{ id: "coder-1", baseUrl: "http://mine" }], theirs: [{ id: "x" }], "llama.cpp": [{ id: "local" }], twice: [{ id: "t" }], other: [{ id: "o", baseUrl: "http://changed" }] };
  const registry = multiRegistry([], added);
  registry.getAvailable = ((list) => () => [...list(), { provider: "openai", id: "auto", api: "pi-virtual" }])(registry.getAvailable);
  registry.getRegisteredProviderConfig = (id: string) => id in added && id !== "llama.cpp" ? { models: [{}] } : id === "openai" ? { baseUrl: "http://proxy" } : undefined;
  registry.getRegisteredNativeProvider = (id: string) => id === "llama.cpp" ? {} : undefined;
  const brings = (id: string, change: any = {}) => ({ [id]: { ...broughtLogin(registry, id), ...change } });
  const own = ownExtensions(t, root, { mine: brings("acme"), one: brings("twice"), two: brings("twice"), old: brings("other", { sum: "else" }), none: {}, bad: "broken" });
  const shownPath = own.path;
  // Nobody looks while nobody needs it.
  let h = await openMulti(t, project, [[KEY.esc]], { modelRegistry: registry });
  await h.modelMode("status");
  assert.deepEqual(own.looks(), []);
  await h.modelMode("multi");
  assert.ok(listed(h.user.first[0]).includes("coder-1 [acme]"), h.user.first[0]);
  assert.doesNotMatch(listed(h.user.first[0]).join("\n"), /theirs|llama|twice|other|auto/);
  const screen = h.user.first[0].replace(/\n/g, " ");
  for (const text of ["Not listed: llama.cpp, because Pi's own llama.cpp extension brings it", "Not listed: openai/auto, because an extension passes it on to other models",
    `Not listed: twice, because two of your extensions bring it, ${shownPath("one")} and ${shownPath("two")}`,
    `Not listed: other, because your extension ${shownPath("old")} brings another login of this name`,
    `Not listed: theirs, because your extension ${shownPath("bad")} ended before it said which logins it brings.`]) assert.ok(screen.includes(text), `${text}\n${screen}`);
  assert.deepEqual(own.looks().sort(), Object.keys({ bad: 0, mine: 0, none: 0, old: 0, one: 0, two: 0 }).map(own.path), "each file once, for all logins and models");
  // Ten agents cause no more looks, a changed file one.
  const choice = (provider: string, model: string): any => ({ mode: "multi", agent: "coder", work: "coding", provider, providerModelId: model });
  assert.deepEqual((await Promise.all(Array.from({ length: 10 }, () => validateAgentModelChoice(registry, choice("acme", "coder-1"))))).flat(), []);
  assert.equal(own.looks().length, 6);
  writeFileSync(own.path("bad"), "{}");
  assert.match((await validateAgentModelChoice(registry, choice("theirs", "x")))[0].message, /is not available: it comes from an extension that is not one of your own, and agents start without those\.$/);
  assert.equal(own.looks().length, 7);
  // A saved pick, in the switch and in status.
  writeChoice(paths.user, { mode: "single", picks: { ...PICKS, coding: { provider: "theirs", model: "x" }, design: { provider: "acme", model: "coder-1" } } });
  h = await openMulti(t, project, [], { modelRegistry: registry });
  assert.equal(await h.modelMode("multi"), "Your pick for coding, x through your theirs login, is not available: it comes from an extension that is not one of your own, " +
    "and agents start without those. Type /model-mode multi choose to pick another model.\nNothing changed; the mode is still single.");
  assert.match(await h.modelMode("anthropic --provider theirs"), /^No agent can use the theirs login: it comes from an extension that is not one of your own/);
});

test("a handbook that cannot be read is named and stops neither the question nor the switch", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  writeFileSync(join(project, ".pi", "agents", "bad.md"), "---\nname: bad\ndescription: x\nmodel: costly\n---\n");
  writeFileSync(join(project, ".pi", "agents", "pages.md"), "---\nname: pages\ndescription: x\nwork: design\n---\n");
  const line = "Handbook not read, so its agent is not listed: .pi/agents/bad.md (agent handbooks must inherit model/thinking)";
  writeChoice(paths.project, { mode: "multi" });
  writeChoice(paths.user, { picks: PICKS });
  let h = await openSession(t, project, undefined, { modelRegistry: multiRegistry() });
  assert.equal(h.questions.length, 1);
  assert.ok(h.questions[0].title.includes(`\n  ${line}\n`), h.questions[0].title);
  assert.match(h.questions[0].title, /for designer, pages\n/);
  h = await openMulti(t, project, []);
  for (const words of ["multi", "status"]) {
    const text = await h.modelMode(words);
    assert.match(text, /^- Design and web UI: gpt-5\.5 .* for designer, pages$/m);
    assert.ok(text.split("\n").includes(line), text);
  }
  writeChoice(paths.project, CLONED);
  h = await toolSession(t, project, undefined);
  assert.equal(h.questions.length, 1, "the other modes ask as well");
});

test("a typed /model-mode single gets the user out of a broken settings file", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  const kept = (path: string): string[] => readdirSync(join(path, "..")).filter((name) => name.startsWith("model-modes.json.broken-"));
  const put = (path: string, text: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };
  const h = await toolSession(t, project, undefined, { model: undefined });
  for (const [path, text, rest] of [
    [paths.user, "{ not json", {}], [paths.user, JSON.stringify({ mode: "later", picks: PICKS, provider: "paid" }), { picks: PICKS, provider: "paid" }],
    [paths.user, JSON.stringify({ mode: "multi", agents: 7 }), {}], [paths.user, "[]", {}],
  ] as Array<[string, string, any]>) {
    put(path, text);
    for (const words of ["status", "status", "anthropic", "multi", "multi", "provider paid"]) {
      const before = h.notices.length;
      const answer = await h.modelMode(words);
      assert.equal(h.notices.length, before + 1, `one answer, every time: ${words}`);
      assert.ok(answer.startsWith(`/model-mode ${words} did nothing: model modes override ${path}`), answer);
      assert.ok(answer.endsWith("\nTo get out of it, type /model-mode single. The broken file is kept under another name."), answer);
    }
    const said = await h.modelMode("single");
    assert.deepEqual(readFile(paths.user), { ...rest, mode: "single" });
    assert.equal(kept(path).length, 1);
    assert.equal(readFileSync(join(path, "..", kept(path)[0]), "utf8"), text);
    assert.ok(said.includes(`The file is kept as ${join(path, "..", kept(path)[0])}.`), said);
    assert.equal(workerModel(project, agent), "stub/session-model");
    rmSync(join(path, "..", kept(path)[0]));
  }
  // The other file of the two blocks as well.
  put(paths.project, "{ not json");
  assert.match(await h.modelMode("status"), /project\/\.pi\/workforce\/model-modes\.json is not valid JSON: .*\nTo get out of it, type \/model-mode single --project\./);
  assert.match(await h.modelMode("single --project"), /The file is kept as /);
  rmSync(join(paths.project, "..", kept(paths.project)[0]));
  put(paths.project, "{ not json");
  assert.match(await h.modelMode("single --all"), /The file is kept as /);
  assert.equal(existsSync(paths.project), false);
  assert.equal(kept(paths.project).length, 1);
  put(paths.user, JSON.stringify({ mode: "later", picks: PICKS }));
  assert.match(await h.modelMode("single --project"), /Model mode set to single for this project/);
  assert.deepEqual([readFile(paths.project), readFile(paths.user)], [{ mode: "single" }, { picks: PICKS }]);
  // Only the user's own words move a file.
  put(paths.user, "{ not json");
  assert.equal((await h.tool({ action: "single" })).isError, true);
  assert.equal(readFileSync(paths.user, "utf8"), "{ not json");
});

test("the questions say when the model asked for them", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  let h = await openMulti(t, project, [["opus", KEY.enter], [KEY.esc]]);
  await h.tool({ action: "multi" });
  for (const screen of h.user.first) assert.match(screen, /^The model asks for multi mode\. Only you pick the models\.$/m);
  h = await openMulti(t, project, [[KEY.esc]]);
  await h.modelMode("multi");
  assert.doesNotMatch(h.user.first[0], /The model asks/);
});

test("the models stay in sight with many agents and in a low window", { concurrency: false }, async () => {
  const { modelPicker } = await import("../pwf/plugin/model-picker.ts");
  const rows = Array.from({ length: 40 }, (_row, index) => ({ provider: "login", id: `model-${index}`, notes: [] }));
  const many = Array.from({ length: 150 }, (_row, index) => `agent-number-${index}`);
  for (const [names, height, width, shows] of [[many, 40, 60, 10], [many, 16, 60, 3], [["coder"], 12, 60, 3], [["x".repeat(900)], 24, 120, 5], [many, 24, 60, 3], [["coder"], 24, 60, 6], [["coder", "tester"], 50, 120, 10]] as Array<[string[], number, number, number]>) {
    const component = modelPicker(await import("@earendil-works/pi-tui"), { requestRender() {}, terminal: { rows: height } },
      { fg: (_color: string, text: string) => text, bold: (text: string) => text }, { matches: () => false }, () => {},
      { title: "Coding", detail: "For ", names, rows, selected: 20, notes: ["The model asks for multi mode. Only you pick the models."] });
    const lines = component.render(width);
    const label = `${names.length} agents, ${height} rows:\n${lines.join("\n")}`;
    assert.ok(lines.length <= Math.max(9, height - 10), label);
    assert.ok(lines.filter((line: string) => /model-\d+ \[login\]/.test(line)).length >= shows, label);
    assert.ok(lines.some((line: string) => line.startsWith("\u2192 model-20 ")), label);
    if (names === many && height === 40) assert.match(lines.join(" "), /For agent-number-0, .* and 14\d more /);
  }
});

test("agents with the names of JavaScript's own properties are agents like any other", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  for (const mode of ["multi", "anthropic"]) {
    writeChoice(paths.user, { mode, picks: PICKS });
    const resolution = loadModelModes({ cwd: project, agentDir: agent });
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const choice = resolveAgentModelChoice(resolution, name, "stub/session-model", "low", "design");
      assert.deepEqual([choice.model, choice.thinking], [mode === "multi" ? "openai/gpt-5.5" : "stub/session-model", "low"], `${mode} ${name}`);
    }
  }
  for (const name of ["model-modes.json", "accepted-models.json"]) {
    writeFileSync(join(agent, "workforce", name), '{"mode":"anthropic","agents":{"__proto__":{"model":"claude-opus-5-6","thinking":"max"}}}');
  }
  const own = resolveAgentModelChoice(loadModelModes({ cwd: project, agentDir: agent }), "__proto__", "stub/session-model", "low");
  assert.deepEqual([own.model, own.thinking], ["anthropic/claude-opus-5-6", "max"]);
});

test("a switch to multi mode names the settings file once", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  const h = await openMulti(t, project, PICK_ALL);
  assert.equal((await h.modelMode("multi --all")).split(paths.user).length, 2);
  const text = await h.modelMode("multi --project");
  assert.equal(text.split(paths.project).length, 2);
  assert.equal(text.split(paths.user).length, 2, "the picks are in the other file");
  assert.equal((await h.modelMode("multi --all")).split(paths.user).length, 2);
});

test("the model changes the login and the rows of the user's own file only with the user's yes", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  const paths = modelModesPaths(project, agent);
  const before = { mode: "anthropic", agents: { worker: { model: "costly-2" } } };
  // Each call begins with `from`, and what is not refused is written, as Pi does.
  let from: any = before;
  const start = () => { if (from) writeChoice(paths.user, from); };
  const write = async (h: any, value: any, path = paths.user) => {
    start();
    const content = typeof value === "string" ? value : JSON.stringify(value);
    const refused = await h.emit("tool_call", { toolName: "write", toolCallId: "w", input: { path, content } });
    if (!refused) writeFileSync(path === "link.json" ? paths.user : path, content);
    return refused;
  };
  const edit = async (h: any, edits: any[], more: any = {}) => {
    start();
    const refused = await h.emit("tool_call", { toolName: "edit", toolCallId: "e", input: { path: paths.user, edits, ...more } });
    if (!refused) writeFileSync(paths.user, [...edits, ...(more.oldText ? [more] : [])].reduce((text, { oldText, newText }) => text.replace(oldText, () => newText), readFileSync(paths.user, "utf8")));
    return refused;
  };
  writeChoice(paths.user, before);
  let h = await toolSession(t, project, "Use these models");
  assert.equal(await write(h, { ...before, provider: "paid", agents: { worker: { model: "costly-1", thinking: "max" }, coder: { thinking: "low" } } }), undefined, "the user agreed");
  assert.equal(h.questions[0].title, "The model asks to change your own settings for the agents of all projects. This changes:\n" +
    "  the login for anthropic mode: anthropic -> paid\n" +
    "  worker: costly-2, thinking medium -> costly-1, thinking max\n" +
    "  coder: claude-opus-5-6, thinking high -> claude-opus-5-6, thinking low\n" +
    "Billed by paid.\nUse these models in all projects?");
  assert.equal(loadModelModes({ cwd: project, agentDir: agent }).waiting, undefined, "the yes was for this text");
  assert.equal(workerModel(project, agent), "paid/costly-1");
  assert.equal(await edit(h, [{ oldText: "costly-2", newText: "costly-1" }]), undefined);
  assert.match(h.questions[1].title, /This changes:\n  worker: costly-2, thinking medium -> costly-1, thinking medium\nBilling: with a Claude/);
  // Nothing of the login or the rows changes: nothing to ask. A name cannot pass for a line of ours.
  assert.equal(await write(h, { ...before, note: "mine" }), undefined);
  assert.equal(h.questions.length, 2);
  await write(h, { ...before, agents: { ...before.agents, "x: fine\n  y": { model: "a\u001bb" } } });
  assert.match(h.questions[2].title, /\n  "x: fine\\n  y": your session's model, your session's thinking level -> "a\\u001bb", your session's thinking level\n/);

  const refused = /^P03_GUARD_MODEL_MODE: Only the user can change the login and the agents rows of their own settings, and has not: /;
  for (const answer of ["Not now", undefined]) {
    h = await toolSession(t, project, answer);
    const result = await write(h, { ...before, provider: "paid" });
    assert.equal(result.block, true);
    assert.match(result.reason, refused);
    assert.ok(result.reason.endsWith(`they can type /model-mode provider paid --all in Pi's window, or change ${paths.user} by hand. Nothing changed.`), result.reason);
    assert.ok((await edit(h, [{ oldText: "costly-2", newText: "costly-1" }])).reason.endsWith(`and has not: they can change ${paths.user} by hand. Nothing changed.`));
  }
  for (const over of [{ hasUI: false, mode: "print" }, { hasUI: false, mode: "json" }, { mode: "rpc" }]) {
    h = await toolSession(t, project, "Use these models", over);
    assert.match((await write(h, { ...before, provider: "paid" })).reason, refused);
    assert.deepEqual(h.questions, []);
  }
  // The question shows what Pi will write, so an edit that does not show that is refused.
  h = await toolSession(t, project, "Use these models");
  for (const edits of [[{ oldText: "costly", newText: "x" }, { oldText: "costly-2", newText: "costly-1" }], [{ oldText: '\u201cworker\u201d', newText: '"coder"' }],
    [{ oldText: "e", newText: "x" }], [{ oldText: "", newText: "x" }], "not a list"] as any[]) {
    assert.match((await edit(h, edits)).reason, /^P03_GUARD_MODEL_MODE: .*each old text exactly as it is there, once/, JSON.stringify(edits));
  }
  assert.equal((await write(h, "{ broken")).block, true);
  assert.match((await write(h, { ...before, agents: 7 })).reason, /agents must be an object\. Nothing changed\.$/);
  assert.deepEqual(h.questions, []);
  await edit(h, [{ oldText: "costly-2", newText: "$&-$'" }]);
  assert.match(h.questions[0].title, /-> "\$&-\$'", thinking medium/, "a dollar sign stays one");
  assert.equal(await edit(h, [], { oldText: "costly-2", newText: 'a"}},"provider":"paid","x":{"y":{"z":"' }), undefined);
  assert.match(h.questions[1].title, /anthropic -> paid/, "a single edit in the old form is looked at too");
  // Under another name or not there yet; and the mode that is on is named.
  symlinkSync(paths.user, join(project, "link.json"));
  from = { mode: "single" };
  await write(h, { mode: "single", provider: "paid" }, "link.json");
  assert.match(h.questions[2].title, /all projects\. This changes:\n  the login for anthropic mode: anthropic -> paid\nBilled by paid\.\n/);
  from = undefined;
  writeFileSync(paths.user, "{ not json");
  assert.match((await write(h, { provider: "paid" })).reason, /is not valid JSON: .* Nothing changed\.$/);
  for (const name of ["model-modes.json", "accepted-models.json"]) rmSync(join(agent, "workforce", name));
  await write(h, { agents: { worker: { model: "costly-1" } } });
  assert.match(h.questions[3].title, /\n  worker: claude-sonnet-5-6, thinking medium -> costly-1, thinking medium\n/);
  from = { mode: "multi", picks: PICKS };
  await write(h, { mode: "multi", picks: PICKS, agents: { coder: { thinking: "low" } } });
  assert.match(h.questions[4].title, /all projects\. This changes:\n  coder: claude-opus-5-6, thinking high -> claude-opus-5-6, thinking low\n/);
  // The project's own file stays open: its choices wait for the user's yes anyway.
  const asked = h.questions.length;
  mkdirSync(join(paths.project, ".."), { recursive: true });
  assert.equal(await write(h, { agents: { worker: { model: "costly-1" } } }, paths.project), undefined);
  assert.equal(h.questions.length, asked);
});
