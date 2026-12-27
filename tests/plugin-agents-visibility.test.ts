// Live agent visibility: snapshots, widget rows, tool call/result rendering.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssue } from "../pwf/plugin/issues.ts";
import { renderAgentLines, renderStatusLine, renderSystemSection, renderWidget } from "../pwf/plugin/worklist.ts";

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
    "WORKFORCE_SUBAGENTS_DIR", "WORKFORCE_HEAVY_DIR", "PWF_TEST_STARTS", "PWF_TEST_RELEASE",
  ]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-agents-visibility-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const heavy = join(root, "heavy");
  for (const directory of [home, agent, project, subagents, heavy]) mkdirSync(directory, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, heavy };
}

async function waitFor(check: () => boolean, timeoutMs = 5000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function installAgent(agentDir: string, name: string): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n`);
}

function installSlowPi(root: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "let started = false;",
    "const start = (prompt) => {",
    "  if (started) return;",
    "  started = true;",
    "  const finish = () => {",
    "    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'DONE:' + prompt }] } });",
    "    emit({ type: 'agent_settled', aborted: false });",
    "    if (mode === 'rpc') { process.stdin.pause(); process.stdin.destroy(); }",
    "  };",
    "  emit({ type: 'session', id: 'child-' + prompt });",
    "  if (prompt === 'hold') {",
    "    emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/app.ts' } });",
    "    const wait = () => {",
    "      if (!process.env.PWF_TEST_RELEASE || fs.existsSync(process.env.PWF_TEST_RELEASE)) {",
    "        emit({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'bash', args: { command: 'printf done' } });",
    "        finish();",
    "      } else setTimeout(wait, 20);",
    "    };",
    "    wait();",
    "  } else if (prompt === 'second') {",
    "    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 't3', name: 'bash', arguments: { command: 'npm test' } }] } });",
    "    setTimeout(finish, 350);",
    "  } else {",
    "    finish();",
    "  }",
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
    "      if (record.type === 'prompt') start(String(record.message ?? ''));",
    "    }",
    "  });",
    "} else {",
    "  start(args[args.length - 1] || '');",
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

async function createSubagentHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const snapshots: Array<{ session: string; agents: any[] }> = [];
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendMessage() {},
  };
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "model" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const { registerSubagentTool } = await import("../pwf/plugin/subagent.ts");
  const runtime = registerSubagentTool(pi, {
    onAgentsChange(_ctx: any, changedSession: string, agents: any[]) {
      snapshots.push({ session: changedSession, agents: agents.map((agent) => ({ ...agent })) });
    },
  });
  return { pi, ctx, tools, snapshots, handlers, runtime };
}

test("live agent snapshots move queued -> running -> finished/removed and update elapsed/latest tool", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installSlowPi(root);
  process.env.PI_WORKFORCE_SUBAGENTS = "1";
  installSlotSidecar(project);
  const release = join(root, "release");
  process.env.PWF_TEST_RELEASE = release;
  createIssue(project, "session-agents", "Show live agents");

  const host = await createSubagentHost(project, "session-agents");
  const run = (prompt: string, description: string) => host.tools.get("subagent").execute("call-" + prompt,
    { agent: "worker", prompt, description }, undefined, undefined, host.ctx);

  const first = await run("hold", "hold row");
  const firstId = first.details.spawnId;
  assert.equal(first.details.status, "running");

  const hasFirst = (check: (agent: any) => boolean) => host.snapshots.some((entry) =>
    entry.session === "session-agents" && entry.agents.some((agent) => agent.spawnId === firstId && check(agent)));
  assert.equal(host.snapshots.some((entry) => entry.agents.some((agent) =>
    agent.spawnId === firstId && agent.state === "queued" && agent.task === "hold row")), true,
  "initial snapshot is queued with the task description");
  await waitFor(() => hasFirst((agent) => agent.state === "running" && agent.latestTool === "read src/app.ts"),
    4000, "first agent running with read tool");
  await waitFor(() => hasFirst((agent) => typeof agent.pid === "number" && agent.pid > 0),
    4000, "first agent child pid in snapshot");
  const firstPid = host.snapshots
    .flatMap((entry) => entry.agents)
    .find((agent) => agent.spawnId === firstId && typeof agent.pid === "number")!.pid;
  assert.ok(host.runtime.liveAgentPids().includes(firstPid), "live agent pid exposed to guards");

  const second = await run("second", "second task");
  const secondId = second.details.spawnId;
  assert.equal(second.details.status, "running");
  await waitFor(() => hasFirst((agent) =>
    agent.state === "running" && host.snapshots.some((entry) =>
      entry.agents.some((item) => item.spawnId === secondId && item.state === "queued"
        && item.task === "second task" && item.latestTool === undefined))),
  4000, "second agent queued behind the first");

  await new Promise((resolve) => setTimeout(resolve, 1100));
  writeFileSync(release, "go\n");

  await waitFor(() => hasFirst((agent) =>
    agent.state === "running" && agent.latestTool === "bash printf done" && agent.elapsedSeconds >= 1),
  4000, "first agent tool and elapsed update after release");
  await waitFor(() => host.snapshots.some((entry) =>
    entry.agents.some((agent) => agent.spawnId === secondId && agent.state === "running"
      && agent.latestTool === "bash npm test")),
  4000, "second agent running with assistant toolCall update");
  await waitFor(() => host.snapshots.length > 0 && host.snapshots.at(-1)!.agents.length === 0,
    4000, "finished agents removed from live snapshots");
  assert.equal(host.snapshots.every((entry) => entry.session === "session-agents"), true);
  assert.deepEqual(host.runtime.liveAgentPids(), [], "pid removed from live agents after finish");
  const finalAgents = host.snapshots.at(-1)?.agents ?? [];
  assert.equal(finalAgents.some((agent) => agent.spawnId === firstId || agent.spawnId === secondId), false);
  assert.equal(finalAgents.some((agent) => agent.pid !== undefined), false, "finished pids are cleared");
});

test("waiting for the heavy queue is a live snapshot state and renders in widget and system section", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project, heavy } = isolated(t);
  installAgent(agent, "worker");
  installSlowPi(root);
  installSlotSidecar(project);
  const release = join(root, "release");
  process.env.PWF_TEST_RELEASE = release;
  const work = createIssue(project, "session-heavy-wait", "Wait in the heavy queue");
  const host = await createSubagentHost(project, "session-heavy-wait");
  const started = await host.tools.get("subagent").execute("call-heavy-wait",
    { agent: "worker", prompt: "hold", description: "wait for heavy slot" }, undefined, undefined, host.ctx);
  const spawnId = started.details.spawnId;
  try {
    await waitFor(() => host.snapshots.some((entry) =>
      entry.agents.some((item) => item.spawnId === spawnId && item.state === "running"
        && typeof item.pid === "number" && item.pid > 0)), 4000, "agent running with pid");
    const running = host.runtime.agentSnapshots("session-heavy-wait").find((item) => item.spawnId === spawnId)!;
    assert.ok(running.pid && running.pid > 0);
    writeFileSync(join(heavy, "state.json"), JSON.stringify({
      version: 1, active: [], notices: [],
      queue: [{ id: "h-test", session: spawnId, state: "queued", pid: running.pid, lane: "cpu" }],
    }, null, 2) + "\n");
    host.runtime.refreshAgents(host.ctx, "session-heavy-wait", "test");
    const waiting = host.runtime.agentSnapshots("session-heavy-wait").find((item) => item.spawnId === spawnId)!;
    assert.equal(waiting.state, "waiting-heavy");
    assert.equal(waiting.pid, running.pid);
    const waitingSnapshot = host.snapshots.at(-1)!.agents.find((item) => item.spawnId === spawnId);
    assert.equal(waitingSnapshot?.state, "waiting-heavy");

    const widget = renderWidget({ ...work, agents: [waiting] }).join("\n");
    assert.match(widget, /agent\s+worker\s+waiting for the heavy queue/);
    const section = renderSystemSection({ ...work, agents: [waiting] });
    assert.match(section, /agent\s+worker\s+waiting for the heavy queue/);

    writeFileSync(join(heavy, "state.json"), JSON.stringify({ version: 1, active: [], queue: [], notices: [] }));
    host.runtime.refreshAgents(host.ctx, "session-heavy-wait", "test");
    const resumed = host.runtime.agentSnapshots("session-heavy-wait").find((item) => item.spawnId === spawnId)!;
    assert.equal(resumed.state, "running");
  } finally {
    writeFileSync(release, "go\n");
    await waitFor(() => host.runtime.liveAgents().length === 0, 4000, "agent finished cleanup");
  }
});

test("renderWidget renders one row per live agent and keeps activity/status lines", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const work = createIssue(project, "session-widget", "Render live agents");
  const now = Date.now();
  const agents = [
    { spawnId: "a1", agent: "coder", task: "Implement feature X", state: "running" as const,
      startedAt: now - 12_000, latestTool: "read src/app.ts", elapsedSeconds: 12 },
    { spawnId: "a2", agent: "tester", task: "Run the test suite", state: "queued" as const,
      startedAt: now - 2_000, latestTool: undefined, elapsedSeconds: 2 },
  ];
  const activity = { runningSubagents: 2, runningScripts: 1, heavy: 1, background: 0 };
  const view = { ...work, agents, activity };
  const lines = renderWidget(view);
  const text = lines.join("\n");
  const coder = lines.filter((line) => line.includes("agent  coder"));
  const tester = lines.filter((line) => line.includes("agent  tester"));
  assert.equal(coder.length, 1, "one row for coder");
  assert.equal(tester.length, 1, "one row for tester");
  assert.match(coder[0], /agent  coder  running  (?:12|13)s  task: Implement feature X  ·  last: read src\/app\.ts/);
  assert.match(tester[0], /agent  tester  queued  [23]s  task: Run the test suite  ·  last: no tool yet/);
  assert.ok(lines.includes("Running: 2 subagents, 1 script (1 heavy, 0 background)"));
  assert.equal(renderStatusLine(work.issue.id, 0, activity), `${work.issue.id}: 0 open · 2 agents · 1 script`);

  const queueLines = renderWidget({ ...view, queueRows: [] });
  assert.equal(queueLines.filter((line) => line.includes("agent  coder")).length, 1);
  assert.equal(queueLines.filter((line) => line.includes("agent  tester")).length, 1);
  const section = renderSystemSection(view);
  assert.match(section, /agent  coder  running/);
  assert.match(section, /agent  tester  queued/);
  assert.match(section, /Running: 2 subagents, 1 script/);
  assert.match(text, /WORK LIST|Workforce /);

  const waitingView = { ...view, agents: [
    { spawnId: "a3", agent: "coder", task: "Wait for the heavy queue", state: "waiting-heavy" as const,
      startedAt: now - 4_000, latestTool: "bash npm test", elapsedSeconds: 4 },
  ] };
  assert.match(renderWidget(waitingView).join("\n"), /agent\s+coder\s+waiting for the heavy queue/);
  assert.match(renderSystemSection(waitingView), /agent\s+coder\s+waiting for the heavy queue/);
});

test("subagent renderCall and renderResult show agent/task, background hints, and completed/failed output", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createSubagentHost(project, "session-render");
  const tool = host.tools.get("subagent");
  assert.equal(typeof tool.renderCall, "function");
  assert.equal(typeof tool.renderResult, "function");
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

  const call = tool.renderCall({ agent: "coder", description: "Fix widget bug", prompt: "Implement the visible agent row" },
    theme, {});
  assert.equal(typeof call.render, "function");
  assert.equal(typeof call.invalidate, "function");
  const callText = call.render(80).join("\n");
  assert.match(callText, /subagent coder/);
  assert.match(callText, /Fix widget bug/);
  assert.match(callText, /Implement the visible agent row/);
  call.invalidate();

  const running = tool.renderResult({
    content: [{ type: "text", text: "Subagent coder started in background as wf-bg-1 (status: running)." }],
    details: { status: "running", spawnId: "wf-bg-1", id: "wf-bg-1", agent: "coder", background: true, limit: 4 },
  }, { expanded: false }, theme, {});
  const runningText = running.render(80).join("\n");
  assert.match(runningText, /running/i);
  assert.match(runningText, /wf-bg-1/);
  assert.match(runningText, /\/subagent-stop wf-bg-1/);

  const completed = tool.renderResult({
    content: [{ type: "text", text: "Implemented the widget row." }],
    details: {
      status: "completed", agent: "coder", spawnId: "wf-done-1", exitCode: 0,
      finalText: "Implemented the widget row.\nTests pass.", transcriptPath: "/tmp/child.jsonl", limit: 4,
    },
  }, { expanded: false }, theme, {});
  const completedText = completed.render(80).join("\n");
  assert.match(completedText, /completed/);
  assert.match(completedText, /Implemented the widget row/);
  assert.doesNotMatch(completedText, /\/tmp\/child\.jsonl/, "collapsed view stays compact");
  const expandedText = tool.renderResult({
    content: [{ type: "text", text: "Implemented the widget row." }],
    details: {
      status: "completed", agent: "coder", spawnId: "wf-done-1", exitCode: 0,
      finalText: "Implemented the widget row.\nTests pass.", transcriptPath: "/tmp/child.jsonl", limit: 4,
    },
  }, { expanded: true }, undefined, {}).render(80).join("\n");
  assert.match(expandedText, /exitCode: 0/);
  assert.match(expandedText, /\/tmp\/child\.jsonl/);
  assert.match(expandedText, /Tests pass/);

  const failed = tool.renderResult({
    content: [{ type: "text", text: "failed: child exited 1" }],
    details: { status: "failed", agent: "tester", spawnId: "wf-fail-1", error: "child exited 1", exitCode: 1 },
    isError: true,
  }, { expanded: false }, theme, {});
  const failedText = failed.render(80).join("\n");
  assert.match(failedText, /failed/);
  assert.match(failedText, /child exited 1/);
});

test("bash latest-tool labels strip leading cd and env setup prefixes and keep the actual command", { concurrency: false }, async () => {
  const { formatToolActivity, latestToolFromEvent } = await import("../pwf/plugin/subagent.ts");
  const label = (command: string) => formatToolActivity("bash", { command });
  assert.equal(label("cd /repo && FOO=1 npm test"), "bash npm test");
  assert.equal(label("cd src && env NODE_ENV=test node --test"), "bash node --test");
  assert.equal(label("cd /repo; pushd src && export FOO=1 BAR=2 && npm test"), "bash npm test");
  assert.equal(label("env -u OLD NODE_ENV=test node --test"), "bash node --test");
  assert.equal(label("printf done"), "bash printf done");
  assert.equal(label("echo FOO=1"), "bash echo FOO=1");
  assert.equal(label("node script.js \"FOO=1\""), "bash node script.js \"FOO=1\"");
  assert.equal(label("printf 'FOO=bar'"), "bash printf 'FOO=bar'");
  assert.equal(label("FOO=1 node -e \"console.log('FOO=1')\""),
    "bash node -e \"console.log('FOO=1')\"");
  assert.equal(formatToolActivity("Shell", { cmd: "cd /repo && npm test" }), "Shell npm test");
  assert.equal(latestToolFromEvent({ type: "tool_execution_start", toolName: "bash",
    args: { command: "cd /repo && FOO=1 npm test" } }), "bash npm test");
  assert.equal(latestToolFromEvent({ type: "message_end", message: { role: "assistant", content: [
    { type: "toolCall", name: "bash", arguments: { command: "cd src && env NODE_ENV=test node --test" } },
  ] } }), "bash node --test");
  const long = label("cd /repo && " + "a".repeat(40) + " " + "b".repeat(40));
  assert.equal(long, "bash " + ("a".repeat(40) + " " + "b".repeat(40)).slice(0, 57) + "...");
});

function visibleLineWidth(line: string): number {
  const plain = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-_]/g, "");
  let width = 0;
  for (const char of Array.from(plain)) {
    const cp = char.codePointAt(0)!;
    if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) continue;
    if (cp >= 0x300 && cp <= 0x36f) continue;
    if ((cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
    const wide = cp >= 0x1100 && (
      cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
    );
    width += wide ? 2 : 1;
  }
  return width;
}

test("live agent rows are cut to the terminal width including long name, task, and latest tool call", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const work = createIssue(project, "session-agent-width", "Bound live agent rows");
  const now = Date.now();
  const longName = "agent-" + "n".repeat(80);
  const longTask = "task " + "t".repeat(220);
  const longTool = "bash " + "x".repeat(120) + " TOOL_TAIL_SENTINEL";
  const agents = [
    { spawnId: "a1", agent: longName, task: longTask, state: "running" as const,
      startedAt: now - 12_000, latestTool: longTool, elapsedSeconds: 12 },
    { spawnId: "a2", agent: "coder", task: "short task", state: "running" as const,
      startedAt: now - 3_000, latestTool: "\x1b[32m" + longTool + "\x1b[0m", elapsedSeconds: 3 },
  ];
  for (const width of [60, 80]) {
    const rows = renderAgentLines(agents, width);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.ok(visibleLineWidth(row) <= width, `row fits width ${width}: ${JSON.stringify(row)}`);
      assert.match(row, /^  agent  /);
      if (width >= 80) assert.ok(row.includes("running"), "state stays in the leading prefix");
      assert.ok(row.includes("..."), "truncated tail carries an ellipsis");
      assert.equal(row.includes("TOOL_TAIL_SENTINEL"), false, "long tool call tail is cut");
    }
    const view = { ...work, agents, activity: { runningSubagents: 2, runningScripts: 0, heavy: 0, background: 0 } };
    for (const lines of [renderWidget(view, width), renderWidget({ ...view, queueRows: [] }, width)]) {
      const agentRows = lines.filter((line) => /^  agent  /.test(line));
      assert.equal(agentRows.length, 2);
      for (const row of agentRows) {
        assert.ok(visibleLineWidth(row) <= width);
        assert.equal(row.includes("TOOL_TAIL_SENTINEL"), false);
      }
      assert.ok(lines.some((line) => line.startsWith("Running: 2 subagents")));
    }
    for (const section of [renderSystemSection(view, width), renderSystemSection({ ...view, queueRows: [] }, width)]) {
      const agentRows = section.split("\n").filter((line) => /^  agent  /.test(line));
      assert.equal(agentRows.length, 2);
      for (const row of agentRows) {
        assert.ok(visibleLineWidth(row) <= width);
        assert.equal(row.includes("TOOL_TAIL_SENTINEL"), false);
      }
      assert.match(section, /agent\s+.*running/);
    }
  }
  const columns = Number((process.stdout as any)?.columns);
  const expectedDefault = Number.isFinite(columns) && columns > 0 ? Math.floor(columns) : 120;
  for (const row of renderAgentLines(agents)) {
    assert.ok(visibleLineWidth(row) <= expectedDefault,
      `default row fits ${expectedDefault}: ${JSON.stringify(row)}`);
  }
});

test("agent row cutting is ANSI-aware and wide-character-aware", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const work = createIssue(project, "session-agent-wide", "Wide live rows");
  const agents = [
    { spawnId: "w1", agent: "coder", task: "task", state: "running" as const,
      elapsedSeconds: 1, latestTool: "\x1b[36m" + "工具调用".repeat(20) + "\x1b[0m" },
  ];
  for (const width of [60, 80]) {
    const row = renderAgentLines(agents, width)[0];
    assert.ok(visibleLineWidth(row) <= width, `wide row fits ${width}: ${JSON.stringify(row)}`);
    assert.ok(row.includes("\x1b["), "keeps ANSI escape sequences intact");
    assert.ok(row.includes("\x1b[0m"), "resets styling after cutting");
    const widgetRow = renderWidget({ ...work, agents }, width).find((line) => /^  agent  /.test(line));
    assert.ok(widgetRow && visibleLineWidth(widgetRow) <= width);
    const sectionRow = renderSystemSection({ ...work, agents }, width).split("\n")
      .find((line) => /^  agent  /.test(line));
    assert.ok(sectionRow && visibleLineWidth(sectionRow) <= width);
  }
});
