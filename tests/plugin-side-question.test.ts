// A side question typed while an issue has unworked rows is answered and closed, then the
// earlier issue and its rows stay current/open and the loop returns to them.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activityCounts } from "../pwf/plugin/activity.ts";
import { absorbSessionChecklist, answerSideIssue, createIssue, loadAskFile, loadIssue, queueForSession, writeQueueFile } from "../pwf/plugin/issues.ts";
import { heldByAgent } from "../pwf/plugin/queue.ts";
import { writeOwnedJson } from "../pwf/plugin/state.ts";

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
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION" ||
        key === "PWF_TEST_STARTS" || key === "PWF_TEST_RELEASE" ||
        key === "WORKFORCE_BG_DIR" || key === "WORKFORCE_SUBAGENTS_DIR") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-side-question-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const bg = join(root, "bg");
  for (const directory of [home, agent, project, subagents, bg]) mkdirSync(directory, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bg };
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
    "const run = async (prompt) => {",
    "  if (process.env.PWF_TEST_STARTS) fs.appendFileSync(process.env.PWF_TEST_STARTS, prompt + '\\n');",
    "  if (prompt === 'hold' || prompt.startsWith('hold\\n')) {",
    "    while (!fs.existsSync(process.env.PWF_TEST_RELEASE)) await new Promise((resolve) => setTimeout(resolve, 20));",
    "  }",
    "  emit({ type: 'session', id: 'child-side' });",
    "  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'SIDE_OUTPUT:' + prompt }] } });",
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
  const widgets: Array<{ name: string; value: any }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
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
    ctx, tools, messages, widgets, statuses, handlers,
    lastStatus: () => String(statuses[statuses.length - 1]?.value ?? ""),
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

function customEntries(result: any, event: any): any[] {
  const entries = result?.entries ?? event.entries ?? [];
  return entries.filter((entry: any) => entry?.type === "custom_message");
}

function writeRows(project: string, session: string, issueId: string, rows: string[]): void {
  const asksPath = join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = rows.map((ask) => ({ ask, status: "open" }));
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, issueId);
  writeQueueFile(project, session, issueId);
}

function assertSideClosed(project: string, session: string, sideId = "i2"): void {
  const side = loadIssue(project, session, sideId);
  assert.equal(side.state, "closed", "the side-question issue is closed");
  assert.ok((side.items ?? []).length > 0, "the side-question issue keeps its row");
  assert.ok((side.items ?? []).every((item: any) => ["answered", "done"].includes(item.status)),
    "the side-question row is answered");
  assert.equal(side.items.some((item: any) => item.fallback === true), false,
    "the answered side row is not left as a fallback/tracked row");
  const rows = queueForSession(project, session).rows.filter((row: any) => row.issue === sideId);
  assert.deepEqual(rows, [], "the answered side issue leaves no tracked queue row");
  const file = loadAskFile(project, session, sideId);
  const openRows = [...(file.items ?? []), ...(file.carried ?? [])].filter((row: any) =>
    !["done", "answered", "dropped", "complete", "completed", "closed", "fixed", "shipped",
      "withdrawn", "cancelled", "canceled", "n/a", "not needed", "superseded"].includes(
      String(row?.status || "").trim().toLowerCase().replace(/\.+$/, "")) || row?.fallback === true);
  assert.deepEqual(openRows, [], "the side asks file leaves no open/fallback row");
}

function assertEarlierRowsOpen(project: string, session: string, issueId: string, asks: string[]): void {
  const issue = loadIssue(project, session, issueId);
  assert.equal(issue.state, "open");
  const open = (issue.items ?? []).filter((item: any) => !item.channel && item.ask);
  assert.deepEqual(open.map((item: any) => item.ask), asks);
  assert.ok(open.every((item: any) => item.status === "open" && item.fallback !== true),
    "earlier issue rows stay open and are not rewritten as tracked/fallback rows");
  const rows = queueForSession(project, session, issueId).rows.filter((row: any) => row.issue === issueId);
  assert.ok(rows.length >= asks.length, "earlier rows remain in the queue");
  assert.ok(rows.every((row: any) => row.status !== "tracked"), "no earlier row is shown as tracked");
  const file = loadAskFile(project, session, issueId);
  assert.ok((file.items ?? []).length > 0, "the active checklist still carries the earlier rows");
  assert.ok(!(file.carried ?? []).some((row: any) => row.status === "tracked"),
    "no carried copy of an earlier row is tracked");
}

test("a side question before the first work-list write is closed and the loop returns to the earlier issue", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-side-before-write";
  const host = await createHost(project, session);
  const jobs = [
    "Add multiplication and division to parse in calc.py",
    "Add a unittest file for calc under tests/",
    "Run python3 long.py and report its printed number",
  ];
  await host.emit("input", {
    source: "interactive",
    text: "Three jobs: 1) add multiplication and division to parse in calc.py and make check.py pass; " +
      "2) add a unittest file for calc under tests/; 3) run python3 long.py and tell me the number it prints.",
  });
  await host.emit("input", { source: "interactive", text: "While they work: what is 17 times 23? Just the number." });
  assert.ok(existsSync(join(project, ".pi", "workforce", "issues", `${session}.i2.json`)),
    "the side question opens its own issue record");

  const asksPath = join(project, ".pi", "workforce", "asks", `${session}.i1.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.title = "calc, slug, and long run";
  asks.items = jobs.map((ask) => ({ ask, status: "open" }));
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");

  const event = turnEnd("391");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "the loop returns to the earlier issues rows by itself");
  const loop = customEntries(result, event).find((entry: any) => entry.customType === "workforce-loop");
  assert.ok(loop, "a work-list continuation is sent");
  assert.match(loop.content, /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.match(loop.content, /Add multiplication and division to parse in calc\.py/);
  assert.doesNotMatch(loop.content, /17 times 23/);
  assertSideClosed(project, session);
  assertEarlierRowsOpen(project, session, "i1", jobs);
  assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
});

test("a side question before the first dispatch keeps the written earlier issue current", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-side-before-dispatch";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Implement two jobs before dispatching anything." });
  const rows = ["First earlier job", "Second earlier job"];
  writeRows(project, session, "i1", rows);
  await host.emit("input", { source: "interactive", text: "While they work, what is 17 times 23? Just the number." });
  assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);

  const event = turnEnd("391");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true);
  const loop = customEntries(result, event).find((entry: any) => entry.customType === "workforce-loop");
  assert.match(loop?.content ?? "", /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.match(loop?.content ?? "", /First earlier job/);
  assert.doesNotMatch(loop?.content ?? "", /17 times 23/);
  assertSideClosed(project, session);
  assertEarlierRowsOpen(project, session, "i1", rows);
  assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
});

test("a side question during running agents is closed while held rows stay open and the loop keeps going", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "worker");
  installFakePi(root);
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-side-agents";
  const host = await createHost(project, session);
  try {
    await host.emit("input", { source: "interactive", text: "Implement two jobs with a running agent." });
    const rows = ["First held job", "Second open job"];
    writeRows(project, session, "i1", rows);
    const planEvent = turnEnd("Ready.");
    const plan = await host.emit("turn_end", planEvent);
    assert.match(customEntries(plan, planEvent).find((entry: any) => entry.customType === "workforce-loop")?.content ?? "",
      /PLAN THIS ASK AND DO NOT WORK IT YET[^\n]*First held job/);

    const started = await host.tools.get("subagent").execute("call-side-agent",
      { agent: "worker", prompt: "hold", description: "hold the first earlier row" },
      undefined, undefined, host.ctx);
    const spawnId = started.details.spawnId;
    assert.equal(started.details.status, "running");
    await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"), 4000, "held child started");
    assert.deepEqual(loadIssue(project, session, "i1").spawns.find((row) => row.id === spawnId)?.items,
      ["First held job"]);

    await host.emit("input", { source: "interactive", text: "While they work: what is 17 times 23? Just the number." });
    const event = turnEnd("391");
    const result = await host.emit("turn_end", event);
    assert.equal(result?.continue, true, "an unheld earlier row keeps the loop working");
    const loop = customEntries(result, event).find((entry: any) => entry.customType === "workforce-loop");
    assert.match(loop?.content ?? "", /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.match(loop?.content ?? "", /Second open job/);
    assert.doesNotMatch(loop?.content ?? "", /17 times 23/);
    assertSideClosed(project, session);
    assertEarlierRowsOpen(project, session, "i1", rows);

    const live = queueForSession(project, session, "i1", { liveSpawnIds: new Set([spawnId]) }).rows;
    assert.equal(heldByAgent(live.find((row: any) => row.ask === "First held job")!), true,
      "the running agent still holds its row");
    assert.equal(loadIssue(project, session, "i1").spawns.find((row) => row.id === spawnId)?.state,
      "running", "the live agent is not disturbed by the side question");
    assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
  } finally {
    writeFileSync(release, "go\n");
    await waitFor(() => host.messages.length >= 1, 6000, "background child result");
    await host.shutdown();
  }
});

test("a side question during a background script is closed and the loop returns to earlier rows", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, project } = isolated(t);
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  const sidecar = join(bin, "wf-bg-watch");
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-bg-watch"), sidecar);
  chmodSync(sidecar, 0o755);
  const session = "ses-side-background";
  const host = await createHost(project, session);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } });
  try {
    await host.emit("input", { source: "interactive", text: "Run the long job and then finish the report." });
    const rows = ["Run the long script", "Finish the report"];
    writeRows(project, session, "i1", rows);
    const log = join(root, "background.log");
    writeFileSync(log, "");
    execFileSync("python3", [sidecar, "add", "--pid", String(child.pid), "--session", session,
      "--label", "script", "--log", log], { cwd: project, env: process.env, encoding: "utf8" });
    await waitFor(() => activityCounts(project).background === 1, 3000, "background script registered");

    await host.emit("input", { source: "interactive", text: "While that runs: what is 17 times 23? Just the number." });
    const event = turnEnd("391");
    const result = await host.emit("turn_end", event);
    assert.equal(result?.continue, true, "the loop keeps working the earlier rows during a background script");
    const loop = customEntries(result, event).find((entry: any) => entry.customType === "workforce-loop");
    assert.match(loop?.content ?? "", /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.match(loop?.content ?? "", /Run the long script/);
    assert.doesNotMatch(loop?.content ?? "", /17 times 23/);
    assertSideClosed(project, session);
    assertEarlierRowsOpen(project, session, "i1", rows);
    assert.equal(activityCounts(project).background, 1, "the background script is still running");
    assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
  } finally {
    await host.shutdown();
  }
});

test("a side asks file row marked open is normalized and pruned when the answer arrives", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-side-open-file";
  const host = await createHost(project, session);
  const rows = ["First earlier job", "Second earlier job"];
  await host.emit("input", { source: "interactive", text: "Implement two jobs before dispatching anything." });
  writeRows(project, session, "i1", rows);
  await host.emit("input", { source: "interactive", text: "While they work, what is 17 times 23? Just the number." });
  const sideAsksPath = join(project, ".pi", "workforce", "asks", `${session}.i2.json`);
  const sideAsks = JSON.parse(readFileSync(sideAsksPath, "utf8"));
  sideAsks.items = [{ ask: "what is 17 times 23?", status: "open" }];
  writeFileSync(sideAsksPath, JSON.stringify(sideAsks, null, 2) + "\n");

  const event = turnEnd("391");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "the loop returns to the earlier issue");
  assertSideClosed(project, session);
  assertEarlierRowsOpen(project, session, "i1", rows);
  assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
  const widget = JSON.stringify(host.widgets[host.widgets.length - 1]?.value ?? []);
  assert.doesNotMatch(widget, new RegExp(session + "\\.i2|17 times 23"), "the widget has no stale side row");
});

test("a question answered while no earlier work is open closes without a tracked row", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-question-first";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "what is 17 times 23? Just the number." });
  const event = turnEnd("391");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, undefined, "a closed final question does not loop");
  const continuation = customEntries(result, event).find((entry: any) =>
    ["workforce-loop", "workforce-cap", "workforce-work-list"].includes(entry.customType));
  assert.equal(continuation, undefined, "no loop/cap/settle continuation is sent");
  assertSideClosed(project, session, "i1");
  assert.equal(loadIssue(project, session, "i1").answerReply, "391");
  assert.deepEqual(queueForSession(project, session).rows, [], "no tracked row remains");
  assert.equal(host.statuses.some((entry) => entry.name === "workforce"), false);
  assert.deepEqual(host.widgets.at(-1), { name: "workforce", value: undefined },
    "the panel is cleared when the final question is closed and idle");
});

test("an already-closed side issue with an unfinished asks row is normalized", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const session = "ses-side-closed-stale";
  const work = createIssue(project, session, "what is 17 times 23? Just the number.", { carry: false });
  const asks = JSON.parse(readFileSync(work.asksPath, "utf8"));
  asks.items = [{ ask: "what is 17 times 23?", status: "open", fallback: true }];
  writeFileSync(work.asksPath, JSON.stringify(asks, null, 2) + "\n");
  const closed = loadIssue(project, session, work.issue.id);
  closed.state = "closed";
  writeOwnedJson(project, work.issuePath, closed, "test:plugin-side-question");
  assert.equal(answerSideIssue(project, session, work.issue.id, "391"), true);
  assertSideClosed(project, session, work.issue.id);
  assert.deepEqual(queueForSession(project, session).rows, []);
});
