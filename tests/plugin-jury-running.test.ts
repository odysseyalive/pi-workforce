// 8q: no jury seats while this session has a live agent or own running script,
// side questions obey the same rule, and routine verdicts do not notify the user.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absorbSessionChecklist, loadIssue, writeQueueFile } from "../pwf/plugin/issues.ts";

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
    "WORKFORCE_SUBAGENTS_DIR", "WORKFORCE_HEAVY_DIR", "WORKFORCE_BG_DIR",
    "PWF_TEST_STARTS", "PWF_TEST_RELEASE",
  ]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-jury-running-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const heavy = join(root, "heavy");
  const bg = join(root, "bg");
  for (const directory of [home, agent, project, subagents, heavy, bg]) {
    mkdirSync(directory, { recursive: true });
  }
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_BG = "off";
  const thresholds = join(root, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({
    version: 1, samples: { blind: 0, audit: 0 }, jury: { enabled: true },
  }));
  process.env.PI_WORKFORCE_THRESHOLDS = thresholds;
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, heavy, bg };
}

function installAgent(agentDir: string, name: string): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n`);
}

function installFakePi(root: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "if (process.env.PWF_TEST_STARTS) fs.appendFileSync(process.env.PWF_TEST_STARTS, JSON.stringify({ mode, prompt: '' }) + '\\n');",
    "const run = async (prompt) => {",
    "  if (process.env.PWF_TEST_STARTS) fs.appendFileSync(process.env.PWF_TEST_STARTS, JSON.stringify({ mode, prompt }) + '\\n');",
    "  if (prompt === 'hold' || prompt.startsWith('hold\\n')) {",
    "    while (!fs.existsSync(process.env.PWF_TEST_RELEASE)) await new Promise((resolve) => setTimeout(resolve, 20));",
    "  }",
    "  emit({ type: 'session', id: 'child-jury-running' });",
    "  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok: yes\\nreason: supported by the record' }] } });",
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

async function waitFor(check: () => boolean, timeoutMs = 5000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const notifications: Array<{ message: string; kind: string }> = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify(message: string, kind: string) { notifications.push({ message, kind }); },
      setWidget() {}, setStatus() {},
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
    sendMessage(message: any, options: any) { messages.push({ message, options }); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, messages, notifications, handlers,
    async emit(name: string, event: any) {
      let result: any;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
    async shutdown() {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    },
  };
}

function turnEnd(text: string): any {
  return {
    message: { role: "assistant", content: [{ type: "text", text }] },
    entries: [], toolResults: [],
  };
}

function jurorCalls(path: string): Array<{ mode: string; prompt: string }> {
  let raw = "";
  try { raw = readFileSync(path, "utf8"); } catch { return []; }
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((entry: any) => entry.mode === "json" && /Judge the reply below/.test(entry.prompt));
}

function customEntries(result: any, event: any): any[] {
  const entries = result?.entries ?? event.entries ?? [];
  return entries.filter((entry: any) => entry?.type === "custom_message");
}

function asksPath(project: string, session: string, issueId: string): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

function writeAnswered(project: string, session: string, issueId: string, ask: string, status: string): void {
  const asks = JSON.parse(readFileSync(asksPath(project, session, issueId), "utf8"));
  asks.items = [{ ask, status }];
  writeFileSync(asksPath(project, session, issueId), JSON.stringify(asks, null, 2) + "\n");
}

function writeRows(project: string, session: string, issueId: string, rows: string[]): void {
  const asks = JSON.parse(readFileSync(asksPath(project, session, issueId), "utf8"));
  asks.items = rows.map((ask) => ({ ask, status: "open" }));
  writeFileSync(asksPath(project, session, issueId), JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, issueId);
  writeQueueFile(project, session, issueId);
}

function writeHeavy(heavy: string, session: string): void {
  writeFileSync(join(heavy, "state.json"), JSON.stringify({
    version: 1, active: [{ id: "h-" + session, pid: process.pid, session, state: "active" }],
    queue: [], notices: [],
  }, null, 2) + "\n");
}

test("a running script of this session suppresses jury seating; another session's script does not; routine verdicts stay silent", { concurrency: false }, async (t) => {
  const { root, agent, project, heavy } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-jury-running-script";
  const host = await createHost(project, session);

  await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
  writeAnswered(project, session, "i1", "what is 17 times 23? Just the number.", "answered");
  writeHeavy(heavy, session);
  const runningEvent = turnEnd("I am waiting for the coder.");
  const runningResult = await host.emit("turn_end", runningEvent);
  assert.equal(jurorCalls(starts).length, 0, "no jury seats while this session's own script runs");
  assert.equal(customEntries(runningResult, runningEvent).some((entry: any) =>
    entry.customType === "workforce-jury" || entry.customType === "workforce-jury-no"), false);
  assert.equal(loadIssue(project, session, "i1").state, "closed");
  assert.equal(host.notifications.some((entry) =>
    /^Workforce jury /.test(entry.message)), false, "no routine jury warning is shown");

  await host.emit("input", { source: "interactive", text: "Check this other question: what is 8 times 9? Just the number." });
  writeAnswered(project, session, "i2", "what is 8 times 9? Just the number.", "answered");
  writeHeavy(heavy, "other-session");
  const idleEvent = turnEnd("72");
  const idleResult = await host.emit("turn_end", idleEvent);
  assert.equal(jurorCalls(starts).length, 2,
    "the deferred busy turn and the idle answering turn are each judged once when idle");
  assert.equal(customEntries(idleResult, idleEvent).some((entry: any) =>
    entry.customType === "workforce-jury"), false,
  "the idle answering turn's routine verdict stays TUI-only");
  assert.equal(host.notifications.filter((entry) =>
    /^Workforce jury i2: yes/.test(entry.message)).length, 0,
    "a routine yes verdict is not notified to the user");
  await host.shutdown();
});

test("a side question answered while this session's script runs does not seat a jury", { concurrency: false }, async (t) => {
  const { root, agent, project, heavy } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-jury-running-side";
  const host = await createHost(project, session);

  await host.emit("input", { source: "interactive", text: "Check this main task: build calc.py with add and subtract." });
  writeRows(project, session, "i1", ["Main row one", "Main row two"]);
  writeHeavy(heavy, session);
  await host.emit("input", { source: "interactive", text: "While they work: test what is 17 times 23? Just the number." });
  const sideEvent = turnEnd("391");
  const sideResult = await host.emit("turn_end", sideEvent);
  assert.equal(jurorCalls(starts).length, 0, "the side answer skips the jury while a script runs");
  assert.equal(customEntries(sideResult, sideEvent).some((entry: any) =>
    entry.customType === "workforce-jury" || entry.customType === "workforce-jury-no"), false);
  assert.equal(loadIssue(project, session, "i2").state, "closed");
  assert.equal(loadIssue(project, session, "i2").answerReply, "391");
  assert.equal(host.notifications.some((entry) =>
    /^Workforce jury /.test(entry.message)), false);
  await host.shutdown();
});

test("an interim reply while a live agent of this session runs does not seat a jury; idle turns still judge", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installAgent(agent, "worker");
  const release = join(root, "release");
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  installFakePi(root);
  const session = "ses-jury-running-agent";
  const host = await createHost(project, session);
  try {
    await host.emit("input", { source: "interactive", text: "Hold a worker for the jury agent test." });
    const started = await host.tools.get("subagent").execute("call-hold",
      { agent: "worker", prompt: "hold", description: "live agent during jury" },
      undefined, undefined, host.ctx);
    assert.equal(started.details.status, "running");
    await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes('"hold"'),
      4000, "live worker started");

    await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
    writeAnswered(project, session, "i2", "what is 17 times 23? Just the number.", "answered");
    const interimEvent = turnEnd("waiting for the coder");
    const interimResult = await host.emit("turn_end", interimEvent);
    assert.equal(jurorCalls(starts).length, 0, "no jury seats while the live agent runs");
    assert.equal(customEntries(interimResult, interimEvent).some((entry: any) =>
      entry.customType === "workforce-jury" || entry.customType === "workforce-jury-no"), false);
    assert.equal(host.notifications.some((entry) =>
      /^Workforce jury /.test(entry.message)), false,
    "no routine verdict warning while the agent runs");

    writeFileSync(release, "go\n");
    await waitFor(() => host.messages.length === 1, 6000, "worker result delivered");
    await host.emit("input", { source: "interactive", text: "Check this other question: what is 8 times 9? Just the number." });
    writeAnswered(project, session, "i3", "what is 8 times 9? Just the number.", "answered");
    const idleEvent = turnEnd("72");
    const idleResult = await host.emit("turn_end", idleEvent);
    assert.equal(jurorCalls(starts).length, 1, "the idle answering turn still seats the jury");
    assert.equal(customEntries(idleResult, idleEvent).some((entry: any) =>
      entry.customType === "workforce-jury"), false,
    "the idle answering turn's routine verdict stays TUI-only");
    assert.equal(host.notifications.some((entry) =>
      /^Workforce jury /.test(entry.message)), false,
    "routine verdicts are not notified");
  } finally {
    writeFileSync(release, "go\n");
    await host.shutdown();
  }
});
