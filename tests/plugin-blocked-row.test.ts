// 6k: a row waiting on one of our own agents is not blocked; it waits and becomes
// workable when the agent's result arrives. A row blocked on the user is handed out
// once more before the session ends and, if still blocked, is named to the user.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASKS_RULES } from "../pwf/plugin/checklist.ts";
import { absorbSessionChecklist, createIssue, loadIssue, loadLatestWork, queueForSession, startSpawn, writeQueueFile } from "../pwf/plugin/issues.ts";
import { heldByAgent, queueRows, workable } from "../pwf/plugin/queue.ts";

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
  const root = mkdtempSync(join(tmpdir(), "pwf-blocked-row-"));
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
    "  emit({ type: 'session', id: 'child-blocked' });",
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

test("6k model text says blocked is only for the user or outside world and waitingOn tracks an agent", () => {
  assert.match(ASKS_RULES, /Use "blocked" only for things the user or the outside world must settle/);
  assert.match(ASKS_RULES, /never for a row waiting on our own running agent/);
  assert.match(ASKS_RULES, /"waiting".*"waitingOn".*spawn id/);
  assert.match(ASKS_RULES, /never write it with empty "items": \[\]/);
  assert.match(ASKS_RULES, /never edit owner or issue files/);
});

test("6k(a) a row blocked on our own agent waits while it runs and is worked after its result arrives", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "coder");
  installFakePi(root);
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-6k-agent-blocked";
  const host = await createHost(project, session);
  try {
    await host.emit("input", { source: "interactive", text: "Implement calc and add its unittest file." });
    const issueId = loadLatestWork(project, session)!.issue.id;
    await writeChecklist(host, project, session, issueId, [
      { ask: "Implement calc", status: "open" },
      { ask: "Add calc unittest", status: "open" },
    ], "c-open");

    const started = await host.tools.get("subagent").execute("call-6k-agent",
      { agent: "coder", prompt: "hold\nIssue: i1 items 1\n", description: "implement calc" },
      undefined, undefined, host.ctx);
    const spawnId = started.details.spawnId;
    assert.equal(started.details.status, "running");
    await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"), 4000, "child started");

    // Main marks the dependent row blocked while the coder is running (the live 6k case).
    await writeChecklist(host, project, session, issueId, [
      { ask: "Implement calc", status: "open" },
      { ask: "Add calc unittest", status: "blocked",
        proof: "Waiting for the running coder subagent to finish implementing calc" },
    ], "c-blocked");
    const waitingIssue = loadIssue(project, session, issueId);
    const waitingRow = waitingIssue.items.find((item: any) => item.ask === "Add calc unittest")!;
    assert.equal(waitingRow.status, "waiting", "blocked-on-agent becomes waiting, not blocked");
    assert.equal(waitingRow.waitingOn, spawnId, "the waiting state is tied to the spawn id");

    const live = queueForSession(project, session, issueId, { liveSpawnIds: new Set([spawnId]) }).rows;
    const liveWaiting = live.find((row: any) => row.ask === "Add calc unittest")!;
    assert.equal(liveWaiting.status, "waiting");
    assert.equal(heldByAgent(liveWaiting), true, "the waiting row is held while the agent runs");
    assert.deepEqual(workable(live, { current: issueId, prompt: "Ready.", passed: [], running: false, wrote: true }),
      [], "no row is workable while the agent still holds or waits on the result");

    const liveEvent = turnEnd("Waiting for the coder.");
    const liveResult = await host.emit("turn_end", liveEvent);
    assert.notEqual(liveResult?.continue, true, "the turn ends quietly while the agent runs");
    assert.equal(customEntries(liveResult, liveEvent).some((entry: any) =>
      entry.customType === "workforce-loop"), false);

    writeFileSync(release, "go\n");
    await waitFor(() => host.messages.length >= 1, 6000, "agent result delivered");
    await waitFor(() => loadIssue(project, session, issueId).spawns.find((row: any) => row.id === spawnId)?.state === "returned",
      4000, "spawn returned");
    const released = loadIssue(project, session, issueId).items
      .find((item: any) => item.ask === "Add calc unittest")!;
    assert.equal(released.status, "open", "the waiting row opens as soon as the result arrives");
    assert.equal(released.waitingOn, undefined, "the wait link is cleared after the result");

    // Mark the coder's own row done as main would after reading the result.
    await writeChecklist(host, project, session, issueId, [
      { ask: "Implement calc", status: "done", proof: "coder implemented calc.py" },
      { ask: "Add calc unittest", status: "open" },
    ], "c-done-first");
    const resultEvent = turnEnd("Coder result received.");
    const result = await host.emit("turn_end", resultEvent);
    assert.equal(result?.continue, true, "the released row keeps the loop working after the result");
    const loop = customEntries(result, resultEvent).find((entry: any) => entry.customType === "workforce-loop");
    assert.match(loop?.content ?? "", /Add calc unittest/);
    assert.match(loop?.content ?? "", /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.doesNotMatch(loop?.content ?? "", /blocked/i);

    await writeChecklist(host, project, session, issueId, [
      { ask: "Implement calc", status: "done", proof: "coder implemented calc.py" },
      { ask: "Add calc unittest", status: "done", proof: "tests/test_calc.py passes" },
    ], "c-done-second");
    const endEvent = turnEnd("Added the calc unittest.");
    const end = await host.emit("turn_end", endEvent);
    assert.notEqual(end?.continue, true);
    assert.equal(loadIssue(project, session, issueId).state, "closed");
    assert.equal(loadIssue(project, session, issueId).items
      .find((item: any) => item.ask === "Add calc unittest")?.status, "done");
  } finally {
    writeFileSync(release, "go\n");
    await host.shutdown();
  }
});

test("a row of a later message waits on an agent of an earlier one until that agent ends", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "coder");
  installFakePi(root);
  const release = join(root, "release");
  const starts = join(root, "starts.txt");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-other-issue";
  const host = await createHost(project, session);
  const ROW = "Write the release note for calc";
  const rowNow = (live: string[]) => queueForSession(project, session, "i2", { liveSpawnIds: new Set(live) }).rows
    .find((row: any) => row.ask === ROW)!;
  const handedOut = async (text: string) => {
    const event = turnEnd(text);
    const result = await host.emit("turn_end", event);
    return customEntries(result, event).filter((entry: any) => entry.customType === "workforce-loop")
      .map((entry: any) => entry.content).join("\n");
  };
  try {
    await host.emit("input", { source: "interactive", text: "Implement calc." });
    await writeChecklist(host, project, session, "i1", [{ ask: "Implement calc", status: "open" }], "c-first");
    const started = await host.tools.get("subagent").execute("call-other-issue",
      { agent: "coder", prompt: "hold\nIssue: i1 items 1\n", description: "implement calc" }, undefined, undefined, host.ctx);
    const spawnId = started.details.spawnId;
    await waitFor(() => existsSync(starts) && readFileSync(starts, "utf8").includes("hold\n"), 4000, "child started");

    await host.emit("input", { source: "interactive", text: "Write the release note for calc." });
    assert.equal(loadLatestWork(project, session)!.issue.id, "i2");
    await writeChecklist(host, project, session, "i2", [{ ask: ROW, status: "open" }], "c-second");
    await host.tools.get("workforce_done").execute("call-wait",
      { item: ROW, status: "waiting", proof: `waits for the result of ${spawnId}` }, undefined, undefined, host.ctx);
    assert.equal(loadIssue(project, session, "i2").items.find((item: any) => item.ask === ROW)!.status, "waiting");
    for (const step of ["marked", "after the next message is prepared"]) {
      assert.equal(rowNow([spawnId]).label, "waiting", step);
      assert.equal(heldByAgent(rowNow([spawnId])), true, step);
      assert.doesNotMatch(await handedOut("Waiting for the coder."), /release note/, step);
      await host.emit("before_agent_start", { prompt: "", systemPromptOptions: { sections: {} } });
    }

    writeFileSync(release, "go\n");
    await waitFor(() => host.messages.length >= 1, 6000, "agent result delivered");
    await waitFor(() => loadIssue(project, session, "i1").spawns[0]?.state === "returned", 4000, "spawn returned");
    const freed = loadIssue(project, session, "i2").items.find((item: any) => item.ask === ROW)!;
    assert.equal(freed.status, "open");
    assert.equal((freed as any).waitingOn, undefined);
    const asked = JSON.parse(readFileSync(asksPath(project, session, "i2"), "utf8")).items.find((item: any) => item.ask === ROW);
    assert.equal(asked.status, "open");
    assert.equal(rowNow([]).label, "open");
    await writeChecklist(host, project, session, "i1", [{ ask: "Implement calc", status: "done", proof: "calc.py" }], "c-done");
    assert.match(await handedOut("Coder result received."), /release note/);
  } finally {
    writeFileSync(release, "go\n");
    await host.shutdown();
  }
});

test("only a live agent that is named holds a row of another issue", { concurrency: false }, (t) => {
  const issue = { id: "i2", state: "open", spawns: [], items: [] as any[] };
  const label = (item: any, live: string[]) => queueRows({ issues: [{ ...issue, items: [{ ask: "Write it", ...item }] }] },
    { liveSpawnIds: new Set(live) })[0].label;
  const named = { status: "waiting", proof: "waits for wf-1-ab" };
  assert.equal(label(named, ["wf-1-ab"]), "waiting");
  assert.equal(label({ status: "blocked", waitingOn: "the agent wf-1-ab" }, ["wf-1-ab"]), "waiting");
  assert.equal(label(named, []), "open");
  assert.equal(label(named, ["wf-1-abc", "wf-2"]), "open", "another agent runs");
  assert.equal(label({ status: "waiting", proof: "waits for the coder" }, ["wf-1-ab"]), "open");
  assert.equal(label({ status: "blocked", proof: "needs the key" }, ["wf-1-ab"]), "blocked");
  assert.equal(label({ ...named, waitingOn: "user" }, ["wf-1-ab"]), "waiting: user");
});

test("6k(b) a structured waitingOn row is held while live and workable once its agent ends", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const session = "ses-6k-waitingOn";
  const work = createIssue(project, session, "Wait for agent", { carry: false });
  const issueId = work.issue.id;
  const asks = asksPath(project, session, issueId);
  startSpawn(project, session, issueId, { id: "wf-test-spawn", agent: "coder", description: "calc",
    state: "running", childSession: "wf-test-spawn", items: ["Implement calc"] });
  writeFileSync(asks, JSON.stringify({ version: 1, issue: issueId, prompt: "Wait for agent", title: "Wait",
    items: [{ ask: "Add calc unittest", status: "blocked",
      proof: "Waiting for the running coder subagent" }], carried: [], titles: {} }, null, 2));
  absorbSessionChecklist(project, session, issueId);
  const normalized = loadIssue(project, session, issueId).items[0];
  assert.equal(normalized.status, "waiting");
  assert.equal(normalized.waitingOn, "wf-test-spawn");
  const held = queueForSession(project, session, issueId, { liveSpawnIds: new Set(["wf-test-spawn"]) }).rows;
  assert.equal(heldByAgent(held[0]), true);
  assert.deepEqual(workable(held, { current: issueId, prompt: "Ready.", passed: [],
    running: false, wrote: true }), []);
  const released = queueForSession(project, session, issueId, { liveSpawnIds: new Set() }).rows;
  assert.equal(released[0].status, "open");
  assert.equal(workable(released, { current: issueId, prompt: "Ready.", passed: [],
    running: false, wrote: true })[0]?.ask, "Add calc unittest");
  writeQueueFile(project, session, issueId);
});

test("6k(c) a row blocked on the user is handed out once, not worked, and named to the user", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-6k-user-blocked";
  const host = await createHost(project, session);
  try {
    await host.emit("input", { source: "interactive", text: "Deploy the service to production." });
    const issueId = loadLatestWork(project, session)!.issue.id;
    await writeChecklist(host, project, session, issueId, [
      { ask: "Deploy to production", status: "blocked",
        proof: "Waiting for the user to provide the production token; the outside world must settle it" },
    ], "u-blocked");
    const issue = loadIssue(project, session, issueId);
    const row = issue.items.find((item: any) => item.ask === "Deploy to production")!;
    assert.equal(row.status, "blocked", "a blocked-on-user row stays blocked");
    assert.equal(row.waitingOn, undefined, "a user-blocked row is not tied to an agent");
    const rows = queueForSession(project, session, issueId).rows;
    assert.equal(rows[0].status, "blocked");
    assert.equal(heldByAgent(rows[0]), false);
    assert.deepEqual(workable(rows, { current: issueId, prompt: "Ready.", passed: [],
      running: false, wrote: true }), [], "a user-blocked row is not worked");

    const firstReply = "Blocked: Deploy to production needs the production token from you.";
    const firstEvent = turnEnd(firstReply);
    const first = await host.emit("turn_end", firstEvent);
    assert.equal(first?.continue, true, "the loop hands the blocked row out once more");
    const handOut = customEntries(first, firstEvent).find((entry: any) => entry.customType === "workforce-loop");
    assert.match(handOut?.content ?? "", /Deploy to production/);
    assert.match(handOut?.content ?? "", /handed out once more/);
    assert.match(handOut?.content ?? "", /say so plainly to the user/);
    assert.equal(loadIssue(project, session, issueId).items
      .find((item: any) => item.ask === "Deploy to production")?.status, "blocked",
      "the hand-out does not mark the blocked row done");

    const finalReply = "Still blocked: Deploy to production needs the user to provide the production token.";
    const secondEvent = turnEnd(finalReply);
    const second = await host.emit("turn_end", secondEvent);
    assert.notEqual(second?.continue, true, "the loop stops after the one extra hand-out");
    assert.equal(customEntries(second, secondEvent).some((entry: any) =>
      entry.customType === "workforce-loop"), false);
    const still = loadIssue(project, session, issueId).items
      .find((item: any) => item.ask === "Deploy to production")!;
    assert.equal(still.status, "blocked", "the row is still blocked, not worked as done");
    assert.match(finalReply, /Deploy to production/, "the final reply names the blocked row");
    assert.match(host.lastWidget(), /blocked\s+Deploy to production/,
      "the final work-list status names the blocked row");
    assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
  } finally {
    await host.shutdown();
  }
});
