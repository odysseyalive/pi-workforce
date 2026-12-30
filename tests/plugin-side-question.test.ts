// A side question typed while an issue has unworked rows gets its reply, the earlier issue and its
// rows stay current/open and the loop returns to them. The question stays on the list until the
// session marks it: words cannot tell a question from a request.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activityCounts } from "../pwf/plugin/activity.ts";
import { absorbSessionChecklist, createIssue, loadAskFile, loadIssue, markAskRow, queueForSession, writeQueueFile } from "../pwf/plugin/issues.ts";
import { heldByAgent } from "../pwf/plugin/queue.ts";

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

/** On the list with its reply, and no row of the session's own. */
function assertQuestionListed(project: string, session: string, id = "i2", status = "tracked"): void {
  const issue = loadIssue(project, session, id);
  assert.equal(issue.state, "open", "no mark of the session, so the request is open");
  assert.ok((issue.items ?? []).length > 0 && issue.items.every((item: any) => item.status === "open" && item.fallback === true));
  const rows = queueForSession(project, session, "i1").rows.filter((row: any) => row.issue === id);
  assert.deepEqual(rows.map((row: any) => row.status), [status]);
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
  assert.ok(!(file.carried ?? []).some((row: any) => row.issue === issueId && row.status === "tracked"),
    "no carried copy of an earlier row is tracked");
}

test("a side question before the first work-list write stays on the list and the loop returns to the earlier issue", { concurrency: false }, async (t) => {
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
  assertQuestionListed(project, session);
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
  assertQuestionListed(project, session);
  assertEarlierRowsOpen(project, session, "i1", rows);
  assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
});

test("a side question during running agents stays listed while held rows stay open and the loop keeps going", { concurrency: false, timeout: 15000 }, async (t) => {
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
    assertQuestionListed(project, session);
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

test("a side question during a background script stays listed and the loop returns to earlier rows", { concurrency: false, timeout: 15000 }, async (t) => {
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
    assertQuestionListed(project, session);
    assertEarlierRowsOpen(project, session, "i1", rows);
    assert.equal(activityCounts(project).background, 1, "the background script is still running");
    assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
  } finally {
    await host.shutdown();
  }
});

test("a side question that the session wrote an open row for keeps that row", { concurrency: false }, async (t) => {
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
  assert.deepEqual(loadIssue(project, session, "i2").items.map((item: any) => [item.ask, item.status]),
    [["what is 17 times 23?", "open"]]);
  assertEarlierRowsOpen(project, session, "i1", rows);
  assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
  assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /17 times 23/, "the panel shows the row");
});

test("a question answered while no earlier work is open does not loop and stays on the list", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-question-first";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "what is 17 times 23? Just the number." });
  const event = turnEnd("391");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, undefined, "an answered question does not loop");
  const continuation = customEntries(result, event).find((entry: any) =>
    ["workforce-loop", "workforce-cap", "workforce-work-list"].includes(entry.customType));
  assert.equal(continuation, undefined, "no loop/cap/settle continuation is sent");
  assertQuestionListed(project, session, "i1", "open");
  assert.equal(loadIssue(project, session, "i1").answerReply, "391");
  assert.equal(host.statuses.some((entry) => entry.name === "workforce"), false);
  assert.match(JSON.stringify(host.widgets.at(-1)), /17 times 23/);
  await host.tools.get("workforce_done").execute("mark", { item: "what is 17 times 23? Just the number.", status: "answered" },
    undefined, undefined, host.ctx);
  assert.equal(loadIssue(project, session, "i1").state, "closed");
  assert.deepEqual(queueForSession(project, session).rows, [], "no row remains after the mark");
  assert.deepEqual(host.widgets.at(-1), { name: "workforce", value: undefined }, "the panel is cleared by the mark");
});

const say = (host: any, text: string) => host.emit("input", { source: "interactive", text });
/** What the model is told to go on with after this reply; "" when the turn ends. */
async function stop(host: any, text: string, extra = {}): Promise<string> {
  const event = { ...turnEnd(text), ...extra };
  const result = await host.emit("turn_end", event);
  if (!result?.continue) return "";
  return String(customEntries(result, event).find((entry: any) => entry.customType === "workforce-loop")?.content ?? "?");
}
const mark = (host: any, item: string, status: string) =>
  host.tools.get("workforce_done").execute("mark", { item, status }, undefined, undefined, host.ctx);
async function turnStart(host: any): Promise<string> {
  const event: any = { systemPromptOptions: { sections: {} } };
  await host.emit("before_agent_start", event);
  return Object.values(event.systemPromptOptions.sections).join("\n");
}

// Requests in the form of a question, plain questions, and other languages.
const ASKED = ["Can you give me a dark mode toggle?", "The login page is broken. Can you fix it?",
  "Is the build red again? Sort it out.", "Why is it slow? Speed it up.", "Do you want to fix the login?",
  "Is main green? If it is, tag a release.", "Kun je de loginpagina repareren?", "Der Build ist rot. Warum?",
  "How far are you?", "What is 17 times 23? Just the number."];

test("no message closes without a mark, alone or beside open work", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  for (const [at, text] of ASKED.entries()) {
    for (const beside of [false, true]) {
      const session = `ses-any-${at}-${beside}`;
      const host = await createHost(project, session);
      if (beside) {
        await say(host, "Implement the first job of the plan.");
        writeRows(project, session, "i1", ["First earlier job"]);
      }
      const id = beside ? "i2" : "i1";
      await say(host, text);
      await stop(host, "I will look at it.");
      assert.equal(loadIssue(project, session, id).state, "open", text);
      await say(host, "Write the release notes for the parser.");
      const row = queueForSession(project, session, `i${beside ? 3 : 2}`).rows.find((entry: any) => entry.issue === id);
      assert.equal(row?.status, "tracked", text);
      await host.shutdown();
    }
  }
});

test("a turn that was stopped leaves its question on the list", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(project, "ses-stopped");
  await say(host, "How far are you?");
  assert.equal(await stop(host, "", { outcome: "aborted" }), "");
  assertQuestionListed(project, "ses-stopped", "i1", "open");
  assert.equal(await stop(host, "A background result arrived."), "", "not continued later in the same user turn");
  await host.shutdown();
});

test("a question without a mark is named in the next turn, and settled once after work", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-unmarked";
  const host = await createHost(project, session);
  await say(host, "what is 17 times 23? Just the number.");
  assert.equal(await stop(host, "391"), "");
  await say(host, "Write the release notes for the parser.");
  assert.match(await turnStart(host), /No status was written for i1/);
  assert.doesNotMatch(await turnStart(host), /No status was written/);
  writeRows(project, session, "i2", ["Write the release notes"]);
  await mark(host, "Write the release notes", "done");
  assert.match(await stop(host, "The notes are written."), /These earlier messages from the user have no status[^]*17 times 23/);
  assert.equal(await stop(host, "It was answered."), "", "named once");
  assert.equal(loadIssue(project, session, "i1").state, "open");
  await host.shutdown();
});

test("beside open work the loop finishes that work and never hands out the question", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-loop-beside";
  const host = await createHost(project, session);
  await say(host, "Implement the first job of the plan.");
  writeRows(project, session, "i1", ["First earlier job"]);
  await say(host, "What is 17 times 23? Just the number.");
  assert.match(await stop(host, "391"), /PLAN THIS ASK[^]*First earlier job/);
  assert.match(await stop(host, "Plan: First earlier job, one edit."), /The ask you planned is: First earlier job/);
  await mark(host, "First earlier job", "done");
  assert.equal(await stop(host, "The first earlier job is finished."), "");
  assertQuestionListed(project, session);
  await host.shutdown();
});

test("after a question the loop settles an earlier message, and does not hand out a blocked row", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(project, "ses-after");
  await say(host, "What is 17 times 23? Just the number.");
  assert.equal(await stop(host, "391"), "");
  await say(host, "What is 8 times 9? Just the number.");
  const settle = await stop(host, "72");
  assert.match(settle, /have no status[^]*17 times 23/);
  assert.doesNotMatch(settle, /8 times 9/);
  assert.equal(await stop(host, "It was answered."), "");
  await host.shutdown();

  const session = "ses-after-blocked";
  const other = await createHost(project, session);
  await say(other, "Implement the first job of the plan.");
  writeRows(project, session, "i1", ["First earlier job"]);
  await mark(other, "First earlier job", "blocked");
  await say(other, "Write the release notes for the parser.");
  writeRows(project, session, "i2", ["Write the release notes"]);
  await mark(other, "Write the release notes", "done");
  await say(other, "What is 17 times 23? Just the number.");
  assert.equal(await stop(other, "391"), "");
  await other.shutdown();
});

test("the next question does not go on with the answered one", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(project, "ses-two");
  await say(host, "What is 17 times 23? Just the number.");
  assert.equal(await stop(host, "391"), "");
  await say(host, "How far are you?");
  assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i2\b/, "the new question is current");
  // Two questions before one reply: neither is held against the turn.
  await say(host, "What is 8 times 9? Just the number.");
  assert.doesNotMatch(await stop(host, "Halfway, and 72."), /has no status yet|How far|8 times 9/);
  await host.shutdown();
});

test("workforce_done finds the question by its words while the earlier work is current", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  for (const item of ["While they work: what is 17 times 23? Just the number.", "what is 17 times 23?"]) {
    const session = "ses-mark-" + item.length;
    const host = await createHost(project, session);
    await say(host, "Implement two jobs of the plan.");
    writeRows(project, session, "i1", ["First earlier job", "Second earlier job"]);
    await say(host, "While they work: what is 17 times 23? Just the number.");
    await mark(host, item, "answered");
    assert.match(await stop(host, "391"), /First earlier job/);
    assert.equal(loadIssue(project, session, "i2").state, "closed", item);
    assert.equal(loadIssue(project, session, "i2").answerReply, "391");
    assertEarlierRowsOpen(project, session, "i1", ["First earlier job", "Second earlier job"]);
    await host.shutdown();
  }
});

test("the rule of a short message marks the question, not the earlier request", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-brief";
  const host = await createHost(project, session);
  await say(host, "Fix the login page.");
  await say(host, "How far are you?");
  assert.match(await turnStart(host), /use workforce_done \{ item: <the user's words>, status: "answered"/);
  await mark(host, "How far are you?", "answered");
  assert.deepEqual(["i1", "i2"].map((id) => loadIssue(project, session, id).state), ["open", "closed"]);
  assert.match(await stop(host, "Halfway."), /has no status yet: Fix the login page/);
  await host.shutdown();
});

test("a question that the session writes rows for goes on as work", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-became-work";
  const host = await createHost(project, session);
  await say(host, "Can you give me a dark mode toggle?");
  writeRows(project, session, "i1", ["Add the dark mode toggle"]);
  assert.match(await stop(host, "I wrote the row."), /PLAN THIS ASK[^]*Add the dark mode toggle/);
  await host.shutdown();

  // The gate looks at it too, as at any work.
  delete process.env.PI_WORKFORCE_GATE;
  const gated = await createHost(project, "ses-gated");
  await say(gated, "Why was the retry limit chosen?");
  writeRows(project, "ses-gated", "i1", ["Look up the retry limit"]);
  assert.match(await stop(gated, "I wrote the row."), /PLAN THIS ASK/);
  const event = turnEnd("Plan: Look up the retry limit. I will read the log.");
  const result = await gated.emit("turn_end", event);
  assert.deepEqual(customEntries(result, event).map((entry: any) => entry.customType), ["workforce-gate-correction"]);
  await gated.shutdown();
});

test("a closed question whose checklist still holds an open row stays off the list", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const session = "ses-side-closed-stale";
  const work = createIssue(project, session, "what is 17 times 23? Just the number.", { carry: false });
  const stale = readFileSync(work.asksPath, "utf8");
  markAskRow(project, session, "i1", { item: "what is 17 times 23?", status: "answered" });
  writeFileSync(work.asksPath, JSON.stringify({ ...JSON.parse(stale),
    items: [{ ask: "what is 17 times 23? Just the number.", status: "open", fallback: true }] }) + "\n");
  absorbSessionChecklist(project, session, "i1");
  assert.equal(loadIssue(project, session, "i1").state, "closed");
  assert.deepEqual(queueForSession(project, session).rows, []);
});
