// Model modes: single default, opt-in Anthropic map, overrides, validation, command, runtime, resume.
import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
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
  updateModelModesOverride, validateAgentModelChoice, validateMappedModels,
} from "../pwf/plugin/model-modes.ts";
import { registerGuards } from "../pwf/plugin/guards.ts";
import { storeModelDecision } from "../pwf/plugin/hook-approval.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
const PI_STUB = `
export class CustomEditor { constructor() {} render() { return []; } invalidate() {} }
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: "data:text/javascript," + encodeURIComponent(PI_STUB), shortCircuit: true };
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
  writeFileSync(paths.user, JSON.stringify({ mode: "anthropic" }, null, 2) + "\n");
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
  writeFileSync(paths.user, JSON.stringify({
    mode: "anthropic",
    provider: "radius",
    agents: {
      coder: { thinking: "low" },
      worker: { model: "claude-opus-5-6" },
      custom: { model: "claude-sonnet-5-6", thinking: "high" },
    },
  }, null, 2) + "\n");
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
  writeFileSync(paths.user, JSON.stringify({ mode: "single", agents: { worker: { thinking: "low" } } }, null, 2) + "\n");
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
    agentNames: ["custom-agent"],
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
    agentNames: ["custom-agent"],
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
  writeFileSync(paths.user, JSON.stringify({ mode: "anthropic" }, null, 2) + "\n");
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
  writeFileSync(paths.user, JSON.stringify({ mode: "anthropic" }, null, 2) + "\n");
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
  writeFileSync(paths.user, JSON.stringify({ mode: "anthropic" }, null, 2) + "\n");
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
  writeFileSync(paths.user, JSON.stringify({ mode: "anthropic" }, null, 2) + "\n");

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
  assert.equal(updateModelModesOverride(modelModesPaths(project, agent).user, {
    agents: { "project-agent": { model: "claude-opus-5-6", thinking: "high" } },
  }).agents["project-agent"].model, "claude-opus-5-6");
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
  writeFileSync(paths.user, JSON.stringify({
    agents: { advisor: { model: "claude-fable-8-8", thinking: "high" } },
  }, null, 2) + "\n");
  const userRefused = await setModelMode({
    cwd: project, agentDir: agent, mode: "anthropic", provider: "radius", scope: "project",
    sessionModel: "stub/session-model", registry: noFable,
  });
  assert.equal(userRefused.ok, false, userRefused.message);
  assert.match(userRefused.message, /advisor/);
  assert.match(userRefused.message, /radius\/claude-fable-8-8/);
  assert.ok(userRefused.message.includes(paths.user), "names the user override file");
  assert.doesNotMatch(userRefused.message, /\/login/);

  writeFileSync(paths.user, JSON.stringify({}, null, 2) + "\n");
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
  writeFileSync(paths.user, JSON.stringify({
    mode: "anthropic", provider: "radius",
  }, null, 2) + "\n");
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

function writeChoice(path: string, value: any): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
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
