// L1: a row that waited on a subagent result has moved even when the result arrives
// before turn_end; result arrival releases passed rows; a row that still does not move
// is handed out and named to the user once, without an endless loop.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIssue, loadLatestWork, queueForSession } from "../pwf/plugin/issues.ts";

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
        key === "WORKFORCE_SUBAGENTS_DIR" || key === "WORKFORCE_BG_DIR") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-stalled-row-"));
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
    "  emit({ type: 'session', id: 'child-stalled' });",
    "  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'AGENT_OUTPUT:' + prompt }] } });",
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
    sendMessage(message: any, options?: any) { messages.push({ message, options }); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, messages, widgets, statuses, handlers,
    lastStatus: () => String(statuses[statuses.length - 1]?.value ?? ""),
    lastWidget: () => JSON.stringify(widgets[widgets.length - 1]?.value ?? []),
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

async function toolBoundary(host: any, toolName: string, text = "Calling a tool."): Promise<void> {
  const event = { ...turnEnd(text), toolResults: [{ toolName, content: [] }], entries: [] };
  await host.emit("turn_end", event);
  await host.emit("turn_start", {});
}

function customEntries(result: any, event: any): any[] {
  const entries = result?.entries ?? event.entries ?? [];
  return entries.filter((entry: any) => entry?.type === "custom_message");
}

function asksPath(project: string, session: string, issueId: string): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

async function writeChecklist(host: any, project: string, session: string, issueId: string,
  rows: Array<Record<string, unknown>>, toolCallId: string): Promise<void> {
  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = rows;
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolName: "write", toolCallId, isError: false,
    args: { path, file_path: path }, result: {},
  });
}

const ROW = "Add a unittest file for calc.py under tests/";

async function armWorkTurn(host: any, project: string, session: string): Promise<string> {
  await host.emit("input", { source: "interactive", text: "Implement calc and add its unittest file." });
  const issueId = loadLatestWork(project, session)!.issue.id;
  await writeChecklist(host, project, session, issueId,
    [{ ask: ROW, status: "open" }], "c-open");
  const planEvent = turnEnd("Plan the calc unittest row.");
  const plan = await host.emit("turn_end", planEvent);
  assert.equal(plan?.continue, true);
  assert.match(customEntries(plan, planEvent)
    .find((entry: any) => entry.customType === "workforce-loop")?.content ?? "",
    /PLAN THIS ASK AND DO NOT WORK IT YET/);
  const workEvent = turnEnd("Doing the calc unittest row.");
  const work = await host.emit("turn_end", workEvent);
  assert.equal(work?.continue, true);
  assert.match(customEntries(work, workEvent)
    .find((entry: any) => entry.customType === "workforce-loop")?.content ?? "",
    /Do it now/);
  return issueId;
}

async function startHeldChild(host: any, project: string, session: string, issueId: string,
  root: string, callId: string): Promise<string> {
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  const started = await host.tools.get("subagent").execute(callId,
    { agent: "coder", prompt: "hold\nIssue: i1 items 1\n", description: "implement calc" },
    undefined, undefined, host.ctx);
  const spawnId = started.details.spawnId;
  assert.equal(started.details.status, "running");
  await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"),
    4000, "child started");
  assert.ok(loadIssue(project, session, issueId).spawns.find((row: any) => row.id === spawnId));
  return spawnId;
}

async function releaseChild(host: any, project: string, session: string, issueId: string,
  spawnId: string, root: string): Promise<void> {
  const release = join(root, "release");
  const before = host.messages.length;
  writeFileSync(release, "go\n");
  await waitFor(() => host.messages.length > before, 6000, "child result delivered");
  await waitFor(() => loadIssue(project, session, issueId).spawns
    .find((row: any) => row.id === spawnId)?.state === "returned", 4000, "spawn returned");
}

test("L1(a) result arrives before the row is marked waiting; the waiting intent still counts as moved", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "coder");
  installFakePi(root);
  const session = "ses-l1-a";
  const host = await createHost(project, session);
  try {
    const issueId = await armWorkTurn(host, project, session);
    const spawnId = await startHeldChild(host, project, session, issueId, root, "call-l1-a");
    await releaseChild(host, project, session, issueId, spawnId, root);

    const done = await host.tools.get("workforce_done").execute("call-wait-a",
      { item: ROW, status: "waiting",
        proof: `waitingOn ${spawnId} — calc.py parse update must land` },
      undefined, undefined, host.ctx);
    assert.equal(done.details.ask, ROW);
    assert.equal(done.details.status, "waiting");
    const afterMark = loadIssue(project, session, issueId).items.find((item: any) => item.ask === ROW)!;
    assert.equal(afterMark.status, "open", "a waiting mark after the spawn finished normalizes to open");
    assert.equal(afterMark.waitingOn, undefined);

    await toolBoundary(host, "workforce_done");
    const event = turnEnd("Waiting for the calc unittest.");
    const result = await host.emit("turn_end", event);
    const row = loadIssue(project, session, issueId).items.find((item: any) => item.ask === ROW)!;
    assert.equal(row.tries ?? 0, 0, "a row marked waiting during the turn never raises tries");
    const loop = customEntries(result, event).find((entry: any) => entry.customType === "workforce-loop");
    assert.ok(loop, "the row stays workable after a result-then-wait turn");
    assert.match(loop.content, /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.match(loop.content, new RegExp(ROW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    writeFileSync(join(root, "release"), "go\n");
    await host.shutdown();
  }
});

test("L1(b) result arrives between the waiting mark and turn_end; the row has moved", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "coder");
  installFakePi(root);
  const session = "ses-l1-b";
  const host = await createHost(project, session);
  try {
    const issueId = await armWorkTurn(host, project, session);
    const spawnId = await startHeldChild(host, project, session, issueId, root, "call-l1-b");

    const done = await host.tools.get("workforce_done").execute("call-wait-b",
      { item: ROW, status: "waiting",
        proof: `waitingOn ${spawnId} — calc.py parse update must land` },
      undefined, undefined, host.ctx);
    assert.equal(done.details.ask, ROW);
    assert.equal(done.details.status, "waiting");
    const waiting = loadIssue(project, session, issueId).items.find((item: any) => item.ask === ROW)!;
    assert.equal(waiting.status, "waiting");
    assert.equal(waiting.waitingOn, spawnId);

    await releaseChild(host, project, session, issueId, spawnId, root);
    const released = loadIssue(project, session, issueId).items.find((item: any) => item.ask === ROW)!;
    assert.equal(released.status, "open");
    assert.equal(released.waitingOn, undefined);

    await toolBoundary(host, "workforce_done");
    const event = turnEnd("Waiting for the coder result.");
    const result = await host.emit("turn_end", event);
    const row = loadIssue(project, session, issueId).items.find((item: any) => item.ask === ROW)!;
    assert.equal(row.status, "open");
    assert.equal(row.tries ?? 0, 0, "a row released before turn_end never raises tries");
    const loop = customEntries(result, event).find((entry: any) => entry.customType === "workforce-loop");
    assert.ok(loop, "the released row answers the turn as workable, not passed");
    assert.match(loop.content, /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.match(loop.content, new RegExp(ROW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(loop.content, /handed out once more/);
  } finally {
    writeFileSync(join(root, "release"), "go\n");
    await host.shutdown();
  }
});

test("L1(c) result arriving after turn_end clears passed so the row is workable again", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "coder");
  installFakePi(root);
  const session = "ses-l1-c";
  const host = await createHost(project, session);
  try {
    const issueId = await armWorkTurn(host, project, session);
    const staleEvent = turnEnd("Not moved yet.");
    const stale = await host.emit("turn_end", staleEvent);
    assert.equal(stale?.continue, true);
    assert.match(customEntries(stale, staleEvent)
      .find((entry: any) => entry.customType === "workforce-loop")?.content ?? "",
      /handed out once more/);

    const spawnId = await startHeldChild(host, project, session, issueId, root, "call-l1-c");
    await toolBoundary(host, "subagent");
    await releaseChild(host, project, session, issueId, spawnId, root);

    const event = turnEnd("Result arrived.");
    const result = await host.emit("turn_end", event);
    assert.equal(result?.continue, true, "clearing passed makes the row workable again");
    assert.doesNotMatch(customEntries(result, event)
      .find((entry: any) => entry.customType === "workforce-loop")?.content ?? "",
      /handed out once more/);
    const loop = customEntries(result, event).find((entry: any) => entry.customType === "workforce-loop");
    assert.ok(loop, "the work loop continues on the released row");
    assert.match(loop.content, /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.match(loop.content, new RegExp(ROW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    writeFileSync(join(root, "release"), "go\n");
    await host.shutdown();
  }
});

test("a row that does not move when the cap is reached: the user has the choice, and no row is handed out", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t);
  process.env.PI_WORKFORCE_LOOP_CAP = "2";
  const session = "ses-capped";
  try {
    const host = await createHost(project, session);
    await armWorkTurn(host, project, session); // the plan and the work order: two continuations
    const event = turnEnd("Finished without moving the row.");
    const result = await host.emit("turn_end", event);
    assert.equal(result?.continue, true);
    const sent = customEntries(result, event).filter((entry: any) => entry.customType !== "workforce-work-list");
    assert.deepEqual(sent.map((entry: any) => entry.customType), ["workforce-cap"]);
    assert.match(sent[0].content, /still has 1 open item.*present the user with the choice now: continue with the list, or stop/);
    const last = await host.emit("turn_end", turnEnd("Go on, or stop here?"));
    assert.notEqual(last?.continue, true, "once");
    await host.shutdown();
  } finally {
    delete process.env.PI_WORKFORCE_LOOP_CAP;
  }
});

test("one row did not move and the next is done when the cap is reached: the user has the choice all the same", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t);
  process.env.PI_WORKFORCE_LOOP_CAP = "4"; // the plan and the work order of both rows
  const session = "ses-capped-moved";
  try {
    const host = await createHost(project, session);
    await host.emit("input", { source: "interactive", text: "Implement calc and add its unittest file." });
    await writeChecklist(host, project, session, "i1", [{ ask: ROW, status: "open" }, { ask: "Write calc.py", status: "open" }], "c-two");
    for (const text of ["Plan the unittest.", "Doing the unittest.", "Plan calc.", "Doing calc."]) {
      const event = turnEnd(text);
      const result = await host.emit("turn_end", event);
      assert.deepEqual(customEntries(result, event).map((entry: any) => entry.customType).filter((type: string) => type !== "workforce-work-list"),
        ["workforce-loop"], text);
    }
    await writeChecklist(host, project, session, "i1", [{ ask: ROW, status: "open" }, { ask: "Write calc.py", status: "done" }], "c-done");
    const event = turnEnd("calc.py is written.");
    const result = await host.emit("turn_end", event);
    assert.equal(result?.continue, true);
    assert.deepEqual(customEntries(result, event).map((entry: any) => entry.customType).filter((type: string) => type !== "workforce-work-list"),
      ["workforce-cap"]);
    await host.shutdown();
  } finally {
    delete process.env.PI_WORKFORCE_LOOP_CAP;
  }
});

test("L1(d) a row that still does not move is handed out and named once, then the loop stops", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "coder");
  installFakePi(root);
  const session = "ses-l1-d";
  const host = await createHost(project, session);
  try {
    const issueId = await armWorkTurn(host, project, session);
    const firstEvent = turnEnd("Finished without moving the row.");
    const first = await host.emit("turn_end", firstEvent);
    assert.equal(first?.continue, true, "the passed row is handed out once more");
    const handOut = customEntries(first, firstEvent).find((entry: any) => entry.customType === "workforce-loop");
    assert.ok(handOut);
    assert.match(handOut.content, /handed out once more/);
    assert.match(handOut.content, new RegExp(ROW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(handOut.content, /workforce_done/);
    assert.match(handOut.content, /say so plainly to the user/);
    const afterFirst = loadIssue(project, session, issueId).items.find((item: any) => item.ask === ROW)!;
    assert.equal(afterFirst.status, "open", "the hand-out does not mark the row done");
    assert.equal(afterFirst.tries, 1);

    const finalReply = "Still open: Add a unittest file for calc.py under tests/ did not move because no work was done.";
    await host.emit("turn_start", {});
    const secondEvent = turnEnd(finalReply);
    const second = await host.emit("turn_end", secondEvent);
    assert.notEqual(second?.continue, true, "the loop stops after the one extra hand-out");
    assert.equal(customEntries(second, secondEvent).some((entry: any) =>
      entry.customType === "workforce-loop"), false);
    const afterSecond = loadIssue(project, session, issueId).items.find((item: any) => item.ask === ROW)!;
    assert.equal(afterSecond.status, "open");
    assert.equal(afterSecond.tries, 1, "the second turn_end does not raise tries again");
    assert.match(finalReply, /Add a unittest file for calc\.py under tests\//);
    assert.match(host.lastWidget(), /open\s+Add a unittest file for calc\.py under tests\//);
    assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), new RegExp(`WORK LIST\\s+${issueId}\\b`));
    const rows = queueForSession(project, session, issueId).rows;
    assert.equal(rows.length, 1, "the open row remains visible");
  } finally {
    writeFileSync(join(root, "release"), "go\n");
    await host.shutdown();
  }
});
