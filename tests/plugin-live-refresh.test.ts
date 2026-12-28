// Live running-count UI refresh: immediate activity triggers and periodic timer.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIssue, loadLatestWork } from "../pwf/plugin/issues.ts";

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
    "WORKFORCE_HEAVY_DIR", "WORKFORCE_HEAVY_JOBS",
    "WORKFORCE_BG_DIR", "WORKFORCE_SUBAGENTS_DIR",
    "PWF_TEST_STARTS", "PWF_TEST_RELEASE", "PWF_TEST_PID_FILE",
  ]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-live-refresh-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const heavy = join(root, "heavy");
  const bg = join(root, "bg");
  const subagents = join(root, "subagents");
  for (const directory of [home, agent, project, heavy, bg, subagents]) {
    mkdirSync(directory, { recursive: true });
  }
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.WORKFORCE_HEAVY_JOBS = "1";
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, heavy, bg, subagents };
}

async function waitFor(check: () => boolean, timeoutMs = 3000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function createHost(project: string, session: string) {
  const widgets: Array<{ name: string; value: any }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const ctx = {
    cwd: project, hasUI: true, mode: "print",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {},
      setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus(name: string, value: any) { statuses.push({ name, value }); },
      select: async () => undefined, input: async () => undefined,
    },
    abort: async () => {},
  };
  const pi = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(_name: string, _command: any) {},
    sendUserMessage: async () => {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi as any);
  return {
    ctx,
    widgets,
    statuses,
    tools,
    async emit(name: string, event: any) {
      let result: any;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
  };
}

function widgetText(host: { widgets: Array<{ name: string; value: any }> }, name = "workforce", width = 80): string {
  let value: any;
  for (let index = host.widgets.length - 1; index >= 0; index--) {
    if (host.widgets[index].name === name) {
      value = host.widgets[index].value;
      break;
    }
  }
  if (typeof value === "function") {
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    const component = value({ terminal: { rows: 24, columns: width }, requestRender() {} }, theme);
    return component?.render?.(width)?.join("\n") ?? "";
  }
  return Array.isArray(value) ? value.join("\n") : String(value ?? "");
}

function agentWidgetText(host: { widgets: Array<{ name: string; value: any }> }): string {
  return widgetText(host, "workforce-agents");
}

function statusText(host: { statuses: Array<{ value: any }> }): string {
  return String(host.statuses.at(-1)?.value ?? "");
}

test("subagent slot acquire/release refreshes running counts while the child is alive", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  const agents = join(agent, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "worker.md"),
    "---\nname: worker\ndescription: live test\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-agents"), join(bin, "wf-agents"));
  chmodSync(join(bin, "wf-agents"), 0o755);

  const starts = join(root, "starts.txt");
  const release = join(root, "release");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_TEST_RELEASE = release;
  const fakeBin = join(root, "bin");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "const run = async (prompt) => {",
    "  fs.appendFileSync(process.env.PWF_TEST_STARTS, prompt + '\\n');",
    "  if (prompt === 'hold') {",
    "    while (!fs.existsSync(process.env.PWF_TEST_RELEASE)) await new Promise((resolve) => setTimeout(resolve, 20));",
    "  }",
    "  emit({ type: 'session', id: 'child-1' });",
    "  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });",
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
  process.env.PATH = fakeBin + ":" + (process.env.PATH || "");

  const host = await createHost(project, "ses-live-subagent");
  await host.emit("input", { source: "user", text: "Please implement live subagent counts" });

  let completed = false;
  try {
    const result = await host.tools.get("subagent").execute(
      "call-hold", { agent: "worker", prompt: "hold", description: "hold test" },
      undefined, undefined, host.ctx);
    assert.equal(result.details.status, "running", "UI subagent returns at once in the background");
    assert.ok(result.details.spawnId);
    assert.equal(result.details.id, result.details.spawnId);
    assert.match(result.content[0].text, new RegExp(result.details.spawnId));
    assert.match(result.content[0].text, /\/subagent-stop/);

    await waitFor(() => existsSync(starts) && widgetText(host).includes("Running: 1 subagent, 0 scripts")
      && /· 1 agent ·/.test(statusText(host)), 4000, "1 running subagent in widget/status");
    assert.equal(existsSync(release), false);

    writeFileSync(release, "go\n");
    await waitFor(() => {
      const work = loadLatestWork(project, "ses-live-subagent");
      const row = work && loadIssue(project, "ses-live-subagent", work.issue.id).spawns
        .find((spawn) => spawn.id === result.details.spawnId);
      return Boolean(row && row.state === "returned");
    }, 4000, "background subagent returned");
    await waitFor(() => widgetText(host).includes("Running: 0 subagents, 0 scripts")
      && /· 0 agents · 0 scripts$/.test(statusText(host)), 4000, "background subagent released");
    completed = true;
  } finally {
    if (!completed && existsSync(root)) {
      writeFileSync(release, "go\n");
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
});

test("periodic refresh runs only while a tool/background is active and clears on shutdown", { concurrency: false, timeout: 10000 }, async (t) => {
  const { project } = isolated(t);
  process.env.PI_WORKFORCE_ACTIVITY_REFRESH_MS = "40";
  const host = await createHost(project, "ses-timer");
  await host.emit("input", { source: "user", text: "Please implement timer refresh" });

  const beforeCall = host.widgets.length;
  const beforeStatuses = host.statuses.length;
  await host.emit("tool_call", {
    toolCallId: "call-timer", toolName: "read", input: { path: "README.md" },
  });
  await waitFor(() => host.widgets.length >= beforeCall + 3
    && host.statuses.length >= beforeStatuses + 3, 1500, "periodic widget and status ticks");
  assert.ok(host.statuses.length >= beforeStatuses + 3, "periodic status ticks");

  await host.emit("tool_execution_end", {
    toolCallId: "call-timer", toolName: "read", isError: false, result: "ok", durationMs: 1,
  });
  const widgetsAfterEnd = host.widgets.length;
  const statusesAfterEnd = host.statuses.length;
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(host.widgets.length, widgetsAfterEnd, "timer stopped after the last tool finished");
  assert.equal(host.statuses.length, statusesAfterEnd, "no status ticks after the last tool finished");

  await host.emit("tool_call", {
    toolCallId: "call-before-shutdown", toolName: "read", input: { path: "README.md" },
  });
  await waitFor(() => host.widgets.length >= widgetsAfterEnd + 2, 1500, "ticks before shutdown");
  await host.emit("session_shutdown", {});
  const widgetsAfterShutdown = host.widgets.length;
  const statusesAfterShutdown = host.statuses.length;
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(host.widgets.length, widgetsAfterShutdown, "session_shutdown cleared the timer");
  assert.equal(host.statuses.length, statusesAfterShutdown, "session_shutdown cleared status ticks");
});

test("heavy acquire/release and background register/end refresh immediately and live", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, project } = isolated(t);
  process.env.PI_WORKFORCE_BG = "off";
  process.env.PI_WORKFORCE_ACTIVITY_REFRESH_MS = "40";
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["wf-heavy", "wf-bg-watch"]) {
    copyFileSync(join(process.cwd(), "pwf", "bin", name), join(bin, name));
    chmodSync(join(bin, name), 0o755);
  }
  const host = await createHost(project, "ses-heavy-bg");
  await host.emit("input", { source: "user", text: "Please implement heavy and background refresh" });

  writeFileSync(join(project, "heavy-refresh.sh"), "#!/bin/sh\nsleep 0.6\nffmpeg -version >/dev/null 2>&1 || true\n");
  const heavyInput: any = { command: "sh heavy-refresh.sh" };
  await host.emit("tool_call", {
    toolCallId: "call-heavy", toolName: "bash", input: heavyInput,
  });
  assert.match(heavyInput.command, /wf-heavy/);
  const heavyRun = spawn("bash", ["-c", heavyInput.command], {
    cwd: project, env: { ...process.env }, stdio: "ignore",
  });
  const heavyExited = new Promise<void>((resolve, reject) => {
    heavyRun.on("error", reject);
    heavyRun.on("close", () => resolve());
  });
  await waitFor(() => widgetText(host).includes("Running: 0 subagents, 1 script (1 heavy, 0 background)")
    && /· 0 agents · 1 script$/.test(statusText(host)), 3000, "heavy active refresh");
  await heavyExited;
  await host.emit("tool_execution_end", {
    toolCallId: "call-heavy", toolName: "bash", isError: false, result: "ok", durationMs: 1,
  });
  assert.match(widgetText(host), /Running: 0 subagents, 0 scripts \(0 heavy, 0 background\)/);
  assert.match(statusText(host), /· 0 agents · 0 scripts$/);

  const sleeper = spawn("python3", ["-c", "import time; time.sleep(10)"], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => {
    if (sleeper.exitCode !== null || sleeper.signalCode !== null) resolve();
    else sleeper.once("exit", () => resolve());
  });
  t.after(async () => {
    if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill("SIGKILL");
    await exited;
  });
  process.env.PI_WORKFORCE_BG = "on";
  const input: any = { command: "sleep 10 &" };
  await host.emit("tool_call", { toolCallId: "call-bg", toolName: "bash", input });
  await host.emit("tool_result", {
    toolCallId: "call-bg", input,
    content: [{ type: "text", text: `\nPWF_BG_PID=${sleeper.pid}\n` }],
  });
  assert.match(widgetText(host), /Running: 0 subagents, 1 script \(0 heavy, 1 background\)/);
  assert.match(statusText(host), /· 0 agents · 1 script$/);

  await host.emit("tool_execution_end", {
    toolCallId: "call-bg", toolName: "bash", isError: false, result: "ok", durationMs: 1,
  });
  assert.match(widgetText(host), /Running: 0 subagents, 1 script \(0 heavy, 1 background\)/);

  sleeper.kill("SIGKILL");
  await exited;
  await waitFor(() => widgetText(host).includes("Running: 0 subagents, 0 scripts (0 heavy, 0 background)")
    && /· 0 agents · 0 scripts$/.test(statusText(host)), 2000, "background end refresh");
  const widgetsAfterEnd = host.widgets.length;
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(host.widgets.length, widgetsAfterEnd, "timer stopped after background ended");
  await host.emit("session_shutdown", {});
});

test("index widget shows a live agent row and timer updates elapsed while running", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  process.env.PI_WORKFORCE_FINISHED_TTL_MS = "0";
  const agents = join(agent, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "worker.md"),
    "---\nname: worker\ndescription: live agent row test\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");
  process.env.PI_WORKFORCE_ACTIVITY_REFRESH_MS = "40";
  const release = join(root, "release");
  process.env.PWF_TEST_RELEASE = release;
  const pidFile = join(root, "child.pid");
  process.env.PWF_TEST_PID_FILE = pidFile;
  const fakeBin = join(root, "bin");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "if (process.env.PWF_TEST_PID_FILE) fs.writeFileSync(process.env.PWF_TEST_PID_FILE, String(process.pid));",
    "const args = process.argv.slice(2);",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "let started = false;",
    "const start = () => {",
    "  if (started) return;",
    "  started = true;",
    "  emit({ type: 'session', id: 'child-live-row' });",
    "  emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/app.ts' } });",
    "  const wait = () => {",
    "    if (fs.existsSync(process.env.PWF_TEST_RELEASE)) {",
    "      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ROW_DONE' }] } });",
    "      emit({ type: 'agent_settled', aborted: false });",
    "      if (mode === 'rpc') { process.stdin.pause(); process.stdin.destroy(); }",
    "    } else setTimeout(wait, 20);",
    "  };",
    "  wait();",
    "};",
    "if (mode === 'rpc') {",
    "  let buffer = '';",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    "    buffer += chunk;",
    "    let index;",
    "    while ((index = buffer.indexOf('\\n')) >= 0) {",
    "      const line = buffer.slice(0, index);",
    "      buffer = buffer.slice(index + 1);",
    "      if (!line.trim()) continue;",
    "      let record; try { record = JSON.parse(line); } catch { continue; }",
    "      if (record.type === 'prompt') start();",
    "    }",
    "  });",
    "} else {",
    "  start();",
    "}",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = fakeBin + ":" + (process.env.PATH || "");

  const host = await createHost(project, "ses-live-agent-row");
  await host.emit("input", { source: "user", text: "Please implement live agent rows" });
  const result = await host.tools.get("subagent").execute("call-live-row",
    { agent: "worker", prompt: "hold row", description: "hold row task" },
    undefined, undefined, host.ctx);
  assert.equal(result.details.status, "running");

  await waitFor(() => {
    const text = agentWidgetText(host);
    return /^↓ to select an agent$/m.test(text)
      && /^  ● main$/m.test(text)
      && /worker\s+hold row task\s+read src\/app\.ts\s+\d+s\s+·\s+↓\s+0 tokens/.test(text);
  }, 4000, "live agent row in below-editor list");
  const beforeTicks = host.widgets.length;
  await waitFor(() => host.widgets.length >= beforeTicks + 2, 1500, "timer ticks while agent runs");
  await waitFor(() => /worker\s+hold row task\s+read src\/app\.ts\s+[1-9]\d*s\s+·\s+↓\s+0 tokens/.test(agentWidgetText(host)),
    4000, "timer updates elapsed seconds on the live agent row");

  await waitFor(() => existsSync(pidFile), 4000, "live child pid captured");
  const childPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(childPid > 0);
  const killInput: any = { command: `kill -9 ${childPid}` };
  const killResult = await host.emit("tool_call", { toolCallId: "call-kill-agent", toolName: "bash", input: killInput });
  assert.equal(killResult?.block, true, "killing a live agent pid is blocked");
  assert.match(killResult?.reason ?? "", /P03_AGENT_STOP_GUARD/);
  assert.match(killResult?.reason ?? "", /\/subagent-stop/);
  assert.equal(killInput.command, `kill -9 ${childPid}`, "blocked kill command is not rewritten or executed");
  assert.doesNotThrow(() => process.kill(childPid, 0), "agent child process stays alive after blocked kill");

  const unrelatedInput: any = { command: "kill 99999999" };
  const unrelated = await host.emit("tool_call", { toolCallId: "call-kill-other", toolName: "bash", input: unrelatedInput });
  assert.equal(unrelated, undefined, "kill of an unrelated pid passes the guard");
  const quotedInput: any = { command: `echo "kill -9 ${childPid}"` };
  const quoted = await host.emit("tool_call", { toolCallId: "call-kill-quoted", toolName: "bash", input: quotedInput });
  assert.equal(quoted, undefined, "quoted kill mention passes the guard");
  for (const toolCallId of ["call-kill-agent", "call-kill-other", "call-kill-quoted"]) {
    await host.emit("tool_execution_end", {
      toolCallId, toolName: "bash", isError: false, result: "ok", durationMs: 1,
    });
  }

  const spawnId = result.details.spawnId;
  const heavyStatePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  writeFileSync(heavyStatePath, JSON.stringify({
    version: 1, active: [], notices: [],
    queue: [{ id: "h-live", session: spawnId, state: "queued", pid: childPid, lane: "cpu" }],
  }, null, 2) + "\n");
  await waitFor(() => /worker\s+hold row task\s+waiting for the heavy queue\s+\d+s\s+·\s+↓\s+0 tokens/.test(agentWidgetText(host)),
    4000, "timer refreshes waiting-heavy state in list widget");
  const startEvent: any = { systemPromptOptions: { sections: {} } };
  await host.emit("before_agent_start", startEvent);
  assert.match(startEvent.systemPromptOptions.sections["workforce"] ?? "",
    /agent\s+worker\s+waiting for the heavy queue/, "system section to main shows waiting-heavy");

  writeFileSync(heavyStatePath, JSON.stringify({ version: 1, active: [], queue: [], notices: [] }));
  await waitFor(() => /worker\s+hold row task\s+read src\/app\.ts\s+\d+s/.test(agentWidgetText(host))
    && !agentWidgetText(host).includes("waiting for the heavy queue"),
  4000, "timer refreshes running state after queue clears");

  writeFileSync(release, "go\n");
  await waitFor(() => !agentWidgetText(host).includes("worker"), 4000, "live agent list cleared on finish");
  const afterFinish = host.widgets.length;
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(host.widgets.length, afterFinish, "timer stops after the live agent finishes");
  await host.emit("session_shutdown", {});
});
