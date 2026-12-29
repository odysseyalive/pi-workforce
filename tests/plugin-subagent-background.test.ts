// UI background subagents: immediate return, result delivery, slot queueing, stop, shutdown, quiet turn_end.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  absorbSessionChecklist, createIssue, loadIssue, loadLatestWork, queueForSession, startSpawn, writeQueueFile,
} from "../pwf/plugin/issues.ts";
import { heldByAgent, workable } from "../pwf/plugin/queue.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolated(t: any) {
  const keys = new Set<string>([
    "HOME", "PI_CODING_AGENT_DIR", "PATH",
    "WORKFORCE_SUBAGENTS_DIR", "PWF_TEST_STARTS", "PWF_TEST_RELEASE",
    "PWF_TEST_PID_DIR", "PWF_TEST_ARGV",
  ]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-subagent-bg-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  for (const directory of [home, agent, project, subagents]) mkdirSync(directory, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents };
}

async function waitFor(check: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function installAgent(agentDir: string, name: string, extra = ""): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\nspawn: false\nreadonly: true\n${extra}---\nWork.\n`);
}

function installFakePi(root: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "if (process.env.PWF_TEST_ARGV) fs.appendFileSync(process.env.PWF_TEST_ARGV, args.join(' ') + '\\n');",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "const run = async (prompt) => {",
    "  if (process.env.PWF_TEST_STARTS) fs.appendFileSync(process.env.PWF_TEST_STARTS, prompt + '\\n');",
    "  if (process.env.PWF_TEST_PID_DIR) fs.writeFileSync(process.env.PWF_TEST_PID_DIR + '/' + process.pid + '.pid', String(process.pid));",
    "  if (prompt === 'hold' || prompt.startsWith('hold\\n')) {",
    "    while (!fs.existsSync(process.env.PWF_TEST_RELEASE)) await new Promise((resolve) => setTimeout(resolve, 20));",
    "  }",
    "  if (prompt === 'sleep') await new Promise((resolve) => setTimeout(resolve, 350));",
    "  emit({ type: 'session', id: 'child-bg' });",
    "  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'BG_OUTPUT:' + prompt }] } });",
    "  emit({ type: 'agent_settled', aborted: false });",
    "  if (mode === 'rpc') { process.stdin.pause(); process.stdin.destroy(); }",
    "};",
    "if (mode === 'rpc') {",
    "  let buffer = '';",
    "  let started = false;",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    "    buffer += chunk;",
    "    let index;",
    "    while ((index = buffer.indexOf('\\n')) >= 0) {",
    "      const line = buffer.slice(0, index);",
    "      buffer = buffer.slice(index + 1);",
    "      if (!line.trim()) continue;",
    "      let record; try { record = JSON.parse(line); } catch { continue; }",
    "      if (record.type === 'prompt' && !started) { started = true; run(String(record.message ?? '')); }",
    "    }",
    "  });",
    "} else {",
    "  run(args[args.length - 1] || '');",
    "}",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

function installSlotSidecar(project: string): void {
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-agents"), join(bin, "wf-agents"));
  chmodSync(join(bin, "wf-agents"), 0o755);
}

async function createSubagentHost(project: string, session: string, options: { hasUI?: boolean; sendMessage?: boolean } = {}) {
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
    sendUserMessage: async () => {},
  };
  if (options.sendMessage !== false) {
    pi.sendMessage = (message: any, sendOptions: any) => {
      messages.push({ message, options: sendOptions });
    };
  }
  const notifications: string[] = [];
  const ctx: any = {
    cwd: project, hasUI: options.hasUI !== false, mode: "rpc",
    model: { provider: "stub", id: "model" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify(message: string) { notifications.push(message); }, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const { registerSubagentTool } = await import("../pwf/plugin/subagent.ts");
  registerSubagentTool(pi);
  return { pi, ctx, tools, commands, messages, notifications, handlers };
}

test("background subagent returns promptly, delivers result with steer, returns row, releases slot", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project, subagents } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  installSlotSidecar(project);
  createIssue(project, "session-bg", "Delegate background work");
  const host = await createSubagentHost(project, "session-bg");
  const started = Date.now();
  const result = await host.tools.get("subagent").execute("call-bg",
    { agent: "worker", prompt: "sleep", description: "background sleep" },
    undefined, undefined, host.ctx);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 250, `background tool returned promptly, took ${elapsed}ms`);
  assert.equal(result.details.status, "running");
  assert.ok(result.details.spawnId);
  assert.equal(result.details.id, result.details.spawnId);
  assert.match(result.content[0].text, new RegExp(result.details.spawnId));
  assert.match(result.content[0].text, /\/subagent-stop/);
  assert.match(result.content[0].text, /do not check on this subagent/i);
  assert.match(result.content[0].text, /result arrives by itself/i);
  assert.match(result.content[0].text, /do other work or end your turn/i);
  assert.match(result.content[0].text, /no polling, sleep, pgrep/i);
  assert.match(String(result.details.guidance), /result arrives by itself/i);
  const spawnId = result.details.spawnId;

  await waitFor(() => host.messages.length === 1, 6000, "background result delivery");
  const delivered = host.messages[0];
  assert.equal(delivered.message.customType, "workforce-subagent-result");
  assert.equal(delivered.message.display, false, "full subagent result stays model-only");
  assert.match(delivered.message.content, /worker/);
  assert.match(delivered.message.content, new RegExp(spawnId));
  assert.match(delivered.message.content, /completed/);
  assert.match(delivered.message.content, /BG_OUTPUT:sleep/);
  assert.equal(delivered.message.details.status, "completed");
  assert.equal(delivered.message.details.spawnId, spawnId);
  assert.equal(delivered.message.details.agent, "worker");
  assert.equal(delivered.options.triggerTurn, true);
  assert.equal(delivered.options.deliverAs, "steer");
  assert.equal(host.notifications.some((line) => /BG_OUTPUT/.test(line)), false,
    "background result output is not dumped to user notifications");

  const row = loadIssue(project, "session-bg", "i1").spawns.find((spawn) => spawn.id === spawnId);
  assert.equal(row?.state, "returned");
  const slotState = JSON.parse(readFileSync(join(subagents, "state.json"), "utf8"));
  assert.equal(slotState.active.length, 0, "slot is released after the background child ends");
});

test("no-UI and depth>0 subagent calls stay blocking and never send a message", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installAgent(agent, "lead", "spawn: true\n");
  installFakePi(root);
  createIssue(project, "session-block", "Blocking behavior");

  const noUi = await createSubagentHost(project, "session-block", { hasUI: false });
  const noUiResult = await noUi.tools.get("subagent").execute("call-noui",
    { agent: "worker", prompt: "no-ui", description: "blocking no ui" },
    undefined, undefined, noUi.ctx);
  assert.equal(noUiResult.details.status, "completed");
  assert.match(noUiResult.content[0].text, /BG_OUTPUT:no-ui/);
  assert.equal(noUi.messages.length, 0);

  process.env.PI_WORKFORCE_CHILD = "lead";
  process.env.PI_WORKFORCE_DEPTH = "1";
  const nested = await createSubagentHost(project, "session-block", { hasUI: true });
  const nestedResult = await nested.tools.get("subagent").execute("call-nested",
    { agent: "worker", prompt: "nested", description: "blocking depth" },
    undefined, undefined, nested.ctx);
  assert.equal(nestedResult.details.status, "completed");
  assert.match(nestedResult.content[0].text, /BG_OUTPUT:nested/);
  assert.equal(nested.messages.length, 0);
});

test("background call returns while queued for a slot, then completes after the first", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  process.env.PI_WORKFORCE_SUBAGENTS = "1";
  const starts = join(root, "starts.txt");
  const release = join(root, "release");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_TEST_RELEASE = release;
  createIssue(project, "session-queue", "Queue background children");
  const host = await createSubagentHost(project, "session-queue");
  const run = (prompt: string) => host.tools.get("subagent").execute("call-" + prompt,
    { agent: "worker", prompt, description: "queue " + prompt }, undefined, undefined, host.ctx);

  const first = await run("hold");
  assert.equal(first.details.status, "running");
  await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"), 4000, "first child started");
  const beforeSecond = Date.now();
  const second = await run("second");
  const secondElapsed = Date.now() - beforeSecond;
  assert.ok(secondElapsed < 250, `queued background call returned promptly, took ${secondElapsed}ms`);
  assert.equal(second.details.status, "running");
  assert.match(second.content[0].text, /do not check on this subagent/i);
  assert.match(second.content[0].text, /result arrives by itself/i);
  assert.match(second.content[0].text, /do other work or end your turn/i);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(readFileSync(starts, "utf8").trim().split("\n"), ["hold"]);
  const queuedRows = loadIssue(project, "session-queue", "i1").spawns;
  assert.equal(queuedRows.length, 2);
  assert.ok(queuedRows.every((row) => row.state === "running"));

  writeFileSync(release, "go\n");
  await waitFor(() => host.messages.length === 2, 6000, "both background results");
  const contents = host.messages.map((entry) => entry.message.content).join("\n");
  assert.match(contents, /BG_OUTPUT:hold/);
  assert.match(contents, /BG_OUTPUT:second/);
  assert.deepEqual(readFileSync(starts, "utf8").trim().split("\n"), ["hold", "second"]);
  const rows = loadIssue(project, "session-queue", "i1").spawns;
  assert.ok(rows.every((row) => row.state === "returned"));
});

test("/subagent-stop lists and stops one child, and session_shutdown stops running background children", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  const pids = join(root, "pids");
  mkdirSync(pids, { recursive: true });
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_TEST_PID_DIR = pids;
  createIssue(project, "session-stop", "Stop background children");
  const host = await createSubagentHost(project, "session-stop");
  const notifications: string[] = [];
  host.ctx.ui.notify = (message: string) => { notifications.push(message); };
  const run = (prompt: string) => host.tools.get("subagent").execute("call-" + prompt,
    { agent: "worker", prompt, description: "stop " + prompt }, undefined, undefined, host.ctx);

  const first = await run("hold");
  const id = first.details.spawnId;
  await waitFor(() => listPids(pids).length > 0, 4000, "stopped child pid");
  const childPid = listPids(pids)[0];
  assert.ok(childPid > 0);
  await host.commands.get("subagent-stop").handler("", host.ctx);
  assert.match(notifications.at(-1) ?? "", new RegExp(id));
  await host.commands.get("subagent-stop").handler(id, host.ctx);
  assert.match(notifications.at(-1) ?? "", /Stopped/);
  const stoppedRow = loadIssue(project, "session-stop", "i1").spawns.find((row) => row.id === id);
  assert.equal(stoppedRow?.state, "handoff");
  assert.throws(() => process.kill(childPid, 0));
  assert.equal(host.messages.length, 1, "a stopped child delivers at most a short notice");
  assert.equal(host.messages[0].message.display, false, "stopped result stays model-only");
  assert.equal(host.messages[0].options.triggerTurn, false);
  assert.match(host.messages[0].message.content, /stopped/i);

  // Two running background children are all stopped by session_shutdown without messages.
  host.messages.length = 0;
  const beforeShutdownMessages = host.messages.length;
  const shutdownIds: string[] = [];
  for (const prompt of ["hold", "hold"]) {
    // fresh fake pids are captured under the same directory
    const started = await run(prompt);
    shutdownIds.push(started.details.spawnId);
  }
  await waitFor(() => readdirCount(pids) >= 3, 5000, "two shutdown children started");
  const shutdownPids = listPids(pids).filter((pid) => pid !== childPid);
  assert.equal(shutdownPids.length, 2);
  const shutdown = host.handlers.get("session_shutdown") ?? [];
  for (const handler of shutdown) await handler({}, host.ctx);
  for (const pid of shutdownPids) assert.throws(() => process.kill(pid, 0));
  for (const stoppedId of shutdownIds) {
    const row = loadIssue(project, "session-stop", "i1").spawns.find((entry) => entry.id === stoppedId);
    assert.ok(row && row.state !== "running");
  }
  assert.equal(host.messages.length, beforeShutdownMessages, "no message is sent during session_shutdown");
});

function listPids(dir: string): number[] {
  return readdirNames(dir).map((name) => Number(name.replace(/\.pid$/, ""))).filter((pid) => pid > 0);
}
function readdirNames(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}
function readdirCount(dir: string): number {
  return readdirNames(dir).length;
}

test("stale running spawn row still runs normal turn_end promise/gate/loop handling", { concurrency: false, timeout: 10000 }, async (t) => {
  const { agent, project } = isolated(t);
  installAgent(agent, "worker");
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const widgets: Array<{ name: string; value: any }> = [];
  const session = "session-stale";
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {},
      setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus() {},
      select: async () => undefined, input: async () => undefined,
    },
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool() {},
    registerCommand() {},
    sendUserMessage: async () => {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const emit = async (name: string, event: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, ctx);
      if (value !== undefined) result = value;
    }
    return result;
  };

  await emit("input", { source: "interactive", text: "Implement the stale turn feature" });
  const work = loadLatestWork(project, session)!;
  const asksPath = join(project, ".pi", "workforce", "asks", `${session}.${work.issue.id}.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = [{ ask: "Wire the stale turn", status: "open" }];
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, work.issue.id);
  writeQueueFile(project, session, work.issue.id);
  startSpawn(project, session, work.issue.id, { id: "bg-stale", agent: "worker",
    description: "from a dead session", state: "running", childSession: "bg-stale" });

  const widgetsBefore = widgets.length;
  const event: any = {
    message: { role: "assistant", content: [{ type: "text", text: "Working on it." }] },
    entries: [], toolResults: [],
  };
  const result = await emit("turn_end", event);
  assert.ok(widgets.length > widgetsBefore, "turn_end refreshed the UI");
  assert.equal(result?.continue, true, "a stale disk row must not suppress normal turn_end continuation");
  const entries = result?.entries ?? event.entries;
  const custom = (entries as any[]).filter((entry) => entry?.type === "custom_message");
  assert.ok(custom.some((entry) => entry.customType === "workforce-loop"),
    "normal work-list loop continuation runs when no live agent exists");
});

test("turn_end with a live background agent ends quietly and refreshes the UI", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const widgets: Array<{ name: string; value: any }> = [];
  const session = "session-quiet";
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {},
      setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus() {},
      select: async () => undefined, input: async () => undefined,
    },
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
    sendMessage(message: any) { messages.push(message); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const emit = async (name: string, event: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, ctx);
      if (value !== undefined) result = value;
    }
    return result;
  };

  try {
    await emit("input", { source: "interactive", text: "Implement the quiet turn feature" });
    const started = await tools.get("subagent").execute("call-quiet",
      { agent: "worker", prompt: "hold", description: "live quiet child" },
      undefined, undefined, ctx);
    assert.equal(started.details.status, "running");
    await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"), 4000, "live child started");
    await waitFor(() => widgets.some((entry) => String(entry.value).includes("live quiet child")), 4000, "live child row");

    const widgetsBefore = widgets.length;
    const event: any = {
      message: { role: "assistant", content: [{ type: "text", text: "I'll do it now." }] },
      entries: [], toolResults: [],
    };
    const result = await emit("turn_end", event);
    assert.ok(widgets.length > widgetsBefore, "turn_end refreshed the UI");
    assert.notEqual(result?.continue, true);
    const entries = result?.entries ?? event.entries;
    const custom = (entries as any[]).filter((entry) => entry?.type === "custom_message");
    assert.deepEqual(custom, [], "no promise, gate, jury, or work-list continuation while a child runs");

    writeFileSync(release, "go\n");
    await waitFor(() => messages.length === 1, 6000, "live background result delivered");
    assert.equal(messages[0].details.status, "completed");
  } finally {
    writeFileSync(release, "go\n");
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  }
});

test("a held row is skipped while its agent runs, another row is worked, and the row is released on result", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const widgets: Array<{ name: string; value: any }> = [];
  const session = "session-row-hold";
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {},
      setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus() {},
      select: async () => undefined, input: async () => undefined,
    },
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
    sendMessage(message: any) { messages.push(message); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const emit = async (name: string, event: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, ctx);
      if (value !== undefined) result = value;
    }
    return result;
  };

  try {
    await emit("input", { source: "interactive", text: "Implement two rows with a held agent" });
    const work = loadLatestWork(project, session)!;
    const issueId = work.issue.id;
    const asksPath = join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
    const asks = JSON.parse(readFileSync(asksPath, "utf8"));
    asks.items = [
      { ask: "First held row", status: "open" },
      { ask: "Second open row", status: "open" },
    ];
    writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
    absorbSessionChecklist(project, session, issueId);
    writeQueueFile(project, session, issueId);

    const started = await tools.get("subagent").execute("call-held",
      { agent: "worker", prompt: "hold\nIssue: i1 items 1\n", description: "hold first row" },
      undefined, undefined, ctx);
    const spawnId = started.details.spawnId;
    assert.equal(started.details.status, "running");
    await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"), 4000, "held child started");
    assert.equal(readFileSync(starts, "utf8").trim(), "hold",
      "child RPC prompt drops the internal Issue order line and keeps the rest of the task text");
    assert.equal(readFileSync(starts, "utf8").includes("Issue:"), false,
      "child prompt has no Issue: i1 items 1 line");
    const spawnRow = loadIssue(project, session, issueId).spawns.find((row) => row.id === spawnId);
    assert.deepEqual(spawnRow?.items, ["First held row"], "agent holds only the ordered row");

    const live = queueForSession(project, session, issueId, { liveSpawnIds: new Set([spawnId]) }).rows;
    const held = live.find((row) => row.ask === "First held row");
    const open = live.find((row) => row.ask === "Second open row");
    assert.ok(held && heldByAgent(held), "ordered row is ranked as held by the running agent");
    assert.ok(open && !heldByAgent(open), "second row is not held");
    const workableLive = workable(live, { current: issueId, prompt: "Ready.", passed: [],
      running: false, wrote: true });
    assert.deepEqual(workableLive.map((row) => row.ask), ["Second open row"]);

    const event: any = {
      message: { role: "assistant", content: [{ type: "text", text: "Ready." }] },
      entries: [], toolResults: [],
    };
    const result = await emit("turn_end", event);
    assert.equal(result?.continue, true, "a non-held row keeps the work-list loop going");
    const entries = (result?.entries ?? event.entries).filter((entry: any) => entry?.type === "custom_message");
    const loopEntry = entries.find((entry: any) => entry.customType === "workforce-loop");
    assert.ok(loopEntry, "workforce-loop continuation emitted");
    assert.match(loopEntry.content, /Second open row/);
    assert.doesNotMatch(loopEntry.content, /First held row/);

    writeFileSync(release, "go\n");
    await waitFor(() => messages.length === 1, 6000, "held agent result delivered");
    assert.equal(messages[0].details.status, "completed");
    const finished = loadIssue(project, session, issueId).spawns.find((row) => row.id === spawnId);
    assert.equal(finished?.state, "returned");
    const after = queueForSession(project, session, issueId, { liveSpawnIds: new Set() }).rows;
    const released = after.find((row) => row.ask === "First held row");
    assert.ok(released && !heldByAgent(released), "row is no longer held after the result");
    const workableAfter = workable(after, { current: issueId, prompt: "Ready.", passed: [],
      running: false, wrote: true });
    assert.ok(workableAfter.some((row) => row.ask === "First held row"), "released row is workable again");
  } finally {
    writeFileSync(release, "go\n");
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  }
});

test("an agent of this session holds the parent's row, by its order line and without one", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installAgent(agent, "lead", "spawn: true\n");
  installFakePi(root);
  createIssue(project, "ses-parent", "Implement two rows");
  setRows(project, "ses-parent", "i1", ["First row", "Second row"]);
  createIssue(project, "ses-other", "Oil the gate");
  Object.assign(process.env, { PI_WORKFORCE_CHILD: "lead", PI_WORKFORCE_DEPTH: "1", PI_WORKFORCE_PARENT: "ses-parent" });
  const child = await createSubagentHost(project, "ses-child", { hasUI: false });
  for (const [prompt, held] of [["work\nIssue: i1 items 2\n", "Second row"], ["work", "First row"]]) {
    const result = await child.tools.get("subagent").execute("call-child",
      { agent: "worker", prompt, description: held }, undefined, undefined, child.ctx);
    assert.equal(result.details.status, "completed", JSON.stringify(result));
    assert.deepEqual(loadIssue(project, "ses-parent", "i1").spawns.at(-1)?.items, [held]);
  }
  assert.equal(loadIssue(project, "ses-other", "i1").spawns.length, 0);
});

function setRows(project: string, session: string, issueId: string, rows: string[]): void {
  const asksPath = join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = rows.map((ask) => ({ ask, status: "open" }));
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, issueId);
  writeQueueFile(project, session, issueId);
}

async function createWorkforceHost(project: string, session: string, hasUI = true) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const widgets: Array<{ name: string; value: any }> = [];
  const ctx: any = {
    cwd: project, hasUI, mode: hasUI ? "rpc" : "print",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {},
      setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus() {},
      select: async () => undefined, input: async () => undefined,
    },
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
    sendMessage(message: any) { messages.push(message); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const emit = async (name: string, event: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, ctx);
      if (value !== undefined) result = value;
    }
    return result;
  };
  return { ctx, tools, messages, widgets, emit, handlers };
}

function customEntries(result: any, event: any): any[] {
  const entries = result?.entries ?? event.entries ?? [];
  return entries.filter((entry: any) => entry?.type === "custom_message");
}

test("stale running spawn rows do not hold a row without a live spawn id", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t);
  installAgent(agent, "worker");
  const session = "session-stale-hold";
  const work = createIssue(project, session, "Stale hold check");
  setRows(project, session, work.issue.id, ["Stale held row"]);
  startSpawn(project, session, work.issue.id, { id: "bg-stale-only", agent: "worker",
    description: "dead child", state: "running", childSession: "bg-stale-only", items: ["Stale held row"] });

  const diskOnly = queueForSession(project, session, work.issue.id).rows;
  const stale = diskOnly.find((row) => row.ask === "Stale held row");
  assert.ok(stale, "row is present");
  assert.equal(heldByAgent(stale), false, "an on-disk running row with no live id does not hold");
  const live = queueForSession(project, session, work.issue.id,
    { liveSpawnIds: new Set(["bg-stale-only"]) }).rows;
  const held = live.find((row) => row.ask === "Stale held row");
  assert.ok(held && heldByAgent(held), "the same row is held when its spawn id is live");
});

test("Issue order on an earlier issue binds the exact item and does not hold unrelated rows", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  const session = "session-order-earlier";
  const host = await createWorkforceHost(project, session);

  try {
    const earlier = createIssue(project, session, "Earlier issue");
    assert.equal(earlier.issue.id, "i1");
    setRows(project, session, "i1", ["Earlier one", "Earlier two", "Earlier three"]);
    await host.emit("input", { source: "interactive", text: "Current issue" });
    const current = loadLatestWork(project, session)!.issue.id;
    assert.equal(current, "i2");
    setRows(project, session, current, ["Current one", "Current two"]);

    const started = await host.tools.get("subagent").execute("call-order-earlier",
      { agent: "worker", prompt: "hold\nIssue: i1 items 2\n", description: "do earlier item two" },
      undefined, undefined, host.ctx);
    const spawnId = started.details.spawnId;
    assert.equal(started.details.status, "running");
    await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"),
      4000, "ordered child started");
    assert.equal(readFileSync(starts, "utf8").trim(), "hold",
      "child prompt strips Issue: i1 items 2 while keeping the task text");
    assert.equal(readFileSync(starts, "utf8").includes("Issue:"), false);
    assert.deepEqual(loadIssue(project, session, "i1").spawns.find((row) => row.id === spawnId)?.items,
      ["Earlier two"], "spawn lives on the named earlier issue with the exact ordered row");
    assert.equal(loadIssue(project, session, current).spawns.length, 0,
      "spawn is not attached to the later issue");
    const rows = queueForSession(project, session, current, { liveSpawnIds: new Set([spawnId]) }).rows;
    assert.equal(heldByAgent(rows.find((row) => row.ask === "Earlier two")!), true);
    for (const ask of ["Earlier one", "Earlier three", "Current one", "Current two"]) {
      assert.equal(heldByAgent(rows.find((row) => row.ask === ask)!), false, `${ask} is not held`);
    }

    const event: any = {
      message: { role: "assistant", content: [{ type: "text", text: "Ready." }] },
      entries: [], toolResults: [],
    };
    const result = await host.emit("turn_end", event);
    assert.equal(result?.continue, true, "another non-held row keeps the loop working");
    const loop = customEntries(result, event).find((entry) => entry.customType === "workforce-loop");
    assert.ok(loop, "work-force loop continuation present");
    assert.doesNotMatch(loop.content, /PLAN THIS ASK[^\n]*Earlier two/);
    assert.match(loop.content, /Current one|Earlier one/);

    writeFileSync(release, "go\n");
    await waitFor(() => host.messages.length === 1, 6000, "ordered child result");
    assert.equal(loadIssue(project, session, "i1").spawns.find((row) => row.id === spawnId)?.state, "returned");
    const after = queueForSession(project, session, current, { liveSpawnIds: new Set() }).rows;
    assert.equal(heldByAgent(after.find((row) => row.ask === "Earlier two")!), false);
  } finally {
    writeFileSync(release, "go\n");
    for (const handler of host.handlers.get("session_shutdown") ?? []) await handler({}, host.ctx);
  }
});

test("no order holds the planned row only, skips it while live, and releases it after result", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  const session = "session-no-order";
  const host = await createWorkforceHost(project, session);

  try {
    await host.emit("input", { source: "interactive", text: "Plan two rows" });
    const issueId = loadLatestWork(project, session)!.issue.id;
    setRows(project, session, issueId, ["Planned row", "Other row"]);
    const planEvent: any = {
      message: { role: "assistant", content: [{ type: "text", text: "Ready." }] },
      entries: [], toolResults: [],
    };
    const planResult = await host.emit("turn_end", planEvent);
    assert.match(customEntries(planResult, planEvent).find((entry) => entry.customType === "workforce-loop")?.content ?? "",
      /PLAN THIS ASK AND DO NOT WORK IT YET[^\n]*Planned row/);

    const started = await host.tools.get("subagent").execute("call-no-order",
      { agent: "worker", prompt: "hold", description: "work the planned row" },
      undefined, undefined, host.ctx);
    const spawnId = started.details.spawnId;
    await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"),
      4000, "no-order child started");
    const spawnRow = loadIssue(project, session, issueId).spawns.find((row) => row.id === spawnId);
    assert.deepEqual(spawnRow?.items, ["Planned row"], "without an order only the current planned row is held");

    const rows = queueForSession(project, session, issueId, { liveSpawnIds: new Set([spawnId]) }).rows;
    assert.equal(heldByAgent(rows.find((row) => row.ask === "Planned row")!), true);
    assert.equal(heldByAgent(rows.find((row) => row.ask === "Other row")!), false);

    const liveEvent: any = {
      message: { role: "assistant", content: [{ type: "text", text: "Working." }] },
      entries: [], toolResults: [],
    };
    const liveResult = await host.emit("turn_end", liveEvent);
    const liveLoop = customEntries(liveResult, liveEvent).find((entry) => entry.customType === "workforce-loop");
    assert.ok(liveLoop, "non-held row continues while the held row is skipped");
    assert.match(liveLoop.content, /Other row/);
    assert.doesNotMatch(liveLoop.content, /PLAN THIS ASK[^\n]*Planned row/);

    writeFileSync(release, "go\n");
    await waitFor(() => host.messages.length === 1, 6000, "no-order child result");
    assert.equal(loadIssue(project, session, issueId).spawns.find((row) => row.id === spawnId)?.state, "returned");

    const after = queueForSession(project, session, issueId, { liveSpawnIds: new Set() }).rows;
    assert.equal(heldByAgent(after.find((row) => row.ask === "Planned row")!), false);
    const releasedEvent: any = {
      message: { role: "assistant", content: [{ type: "text", text: "Ready." }] },
      entries: [], toolResults: [],
    };
    const releasedResult = await host.emit("turn_end", releasedEvent);
    assert.equal(releasedResult?.continue, true, "released row makes the loop workable again");
    const releasedLoop = customEntries(releasedResult, releasedEvent)
      .find((entry) => entry.customType === "workforce-loop");
    assert.match(releasedLoop?.content ?? "", /PLAN THIS ASK AND DO NOT WORK IT YET[^\n]*Planned row/);
  } finally {
    writeFileSync(release, "go\n");
    for (const handler of host.handlers.get("session_shutdown") ?? []) await handler({}, host.ctx);
  }
});

test("sync dispatch holds its row while running and releases it on finish", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  const session = "session-sync-hold";
  const host = await createWorkforceHost(project, session, false);

  try {
    await host.emit("input", { source: "interactive", text: "Sync hold row" });
    const issueId = loadLatestWork(project, session)!.issue.id;
    setRows(project, session, issueId, ["Sync held row"]);
    const pending = host.tools.get("subagent").execute("call-sync-hold",
      { agent: "worker", prompt: "hold\nIssue: i1 items 1\n", description: "sync child" },
      undefined, undefined, host.ctx);
    await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"),
      4000, "sync child started");
    assert.equal(readFileSync(starts, "utf8").trim(), "hold",
      "sync child prompt strips the Issue order line and keeps the task text");
    assert.equal(readFileSync(starts, "utf8").includes("Issue:"), false);
    const spawn = loadIssue(project, session, issueId).spawns[0];
    assert.equal(spawn.state, "running");
    assert.deepEqual(spawn.items, ["Sync held row"]);
    const liveRows = queueForSession(project, session, issueId,
      { liveSpawnIds: new Set([spawn.id]) }).rows;
    assert.equal(heldByAgent(liveRows.find((row) => row.ask === "Sync held row")!), true);

    const liveEvent: any = {
      message: { role: "assistant", content: [{ type: "text", text: "Waiting." }] },
      entries: [], toolResults: [],
    };
    const liveResult = await host.emit("turn_end", liveEvent);
    assert.notEqual(liveResult?.continue, true, "a sync child holding the only row ends the turn quietly");
    assert.equal(customEntries(liveResult, liveEvent).some((entry) => entry.customType === "workforce-loop"), false);

    writeFileSync(release, "go\n");
    const result = await pending;
    assert.equal(result.details.status, "completed");
    assert.equal(loadIssue(project, session, issueId).spawns[0].state, "returned");

    const afterEvent: any = {
      message: { role: "assistant", content: [{ type: "text", text: "Ready." }] },
      entries: [], toolResults: [],
    };
    const afterResult = await host.emit("turn_end", afterEvent);
    assert.equal(afterResult?.continue, true, "released sync row continues the loop");
    const loop = customEntries(afterResult, afterEvent).find((entry) => entry.customType === "workforce-loop");
    assert.match(loop?.content ?? "", /PLAN THIS ASK AND DO NOT WORK IT YET[^\n]*Sync held row/);
  } finally {
    writeFileSync(release, "go\n");
    for (const handler of host.handlers.get("session_shutdown") ?? []) await handler({}, host.ctx);
  }
});
