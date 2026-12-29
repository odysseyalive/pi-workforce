// W1b: one peer message is one row with a short drawn from the shown request itself.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  absorbSessionChecklist, createIssue, loadAskFile, loadIssue, loadLatestWork,
  markAskRow, peerPlaceholderText, queueForSession, resolvePeerShow,
} from "../pwf/plugin/issues.ts";
import { modelRowName, requestShortText, shortRowText } from "../pwf/plugin/short-text.ts";
import { renderVisibleList } from "../pwf/plugin/worklist.ts";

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

function isolated(t: any, label = "w1b") {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") || key.startsWith("WORKFORCE_")) {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") || key.startsWith("WORKFORCE_")) {
      delete process.env[key];
    }
  }
  const root = mkdtempSync(join(tmpdir(), `pwf-${label}-`));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const bg = join(root, "bg");
  const heavy = join(root, "heavy");
  for (const dir of [home, agent, project, subagents, bg, heavy]) mkdirSync(dir, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project };
}

async function createHost(project: string, session: string) {
  const widgets: Array<{ name: string; value: any }> = [];
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {}, setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus() {}, select: async () => undefined, input: async () => undefined,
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
    getActiveTools: () => ["read", "bash", "web_search"],
    sendUserMessage: async () => {},
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, widgets,
    lastWidget: () => (widgets[widgets.length - 1]?.value ?? []).join("\n"),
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
  return { message: { role: "assistant", content: [{ type: "text", text }] }, entries: [], toolResults: [] };
}

function entries(result: any, event: any): any[] {
  return (result?.entries ?? event.entries ?? []).filter((entry: any) => entry?.type === "custom_message");
}

function loopText(result: any, event: any): string {
  return entries(result, event)
    .filter((entry: any) => entry.customType === "workforce-loop" || entry.customType === "workforce-cap")
    .map((entry: any) => String(entry.content || "")).join("\n");
}

const PEER_ID = "20260101090000-42";
const ENVELOPE = "[agent-msg from=peer-alpha 09:00Z] Long message, read it by running: " +
  `agent-say show ${PEER_ID}. If you answer, run the shell command: agent-say --from pi peer-alpha "<your reply>"`;
const BODY = "Our nightly job runs fetch.py. The log shows an intermittent 403, cause still unknown; " +
  "the retry just repeats the request. Please investigate the intermittent 403 and tell me what causes it. " +
  "Limit: use only the local log and code.";
const SHORT = "Investigate the intermittent 403";

function showOutput(body = BODY): string {
  return `## [peer-alpha -> pi 2026-01-01T09:00:00Z] #${PEER_ID}\n${body}\n\n`;
}

function asksPath(project: string, session: string, issueId: string): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

test("request short comes from the shown request, skipping context and limits", () => {
  assert.equal(requestShortText(BODY), SHORT);
  assert.equal(requestShortText("Read message from ops"), "");
  assert.equal(requestShortText("Read and handle ops message"), "");
  assert.equal(shortRowText(SHORT, "From peer-alpha: " + BODY), SHORT,
    "an explicit short wins over the shown ask");
});

test("peer pointer plus a generic read placeholder becomes one row with the request short", { concurrency: false }, (t) => {
  const { project } = isolated(t, "w1b-merge");
  const session = "ses-w1b-merge";
  const work = createIssue(project, session, ENVELOPE);
  const pointerAsk = work.issue.ask!;
  const path = asksPath(project, session, work.issue.id);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = [
    { ask: pointerAsk, short: "Read message from peer-alpha", status: "open", fallback: true },
    { ask: "Read message from peer-alpha", short: "Read message from peer-alpha", status: "open" },
    { ask: "Read and handle peer-alpha message", short: "Read message from peer-alpha", status: "open" },
  ];
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, work.issue.id);
  assert.equal(loadIssue(project, session, work.issue.id).items.length, 3,
    "the pointer and generic read rows all exist before show");

  const seen: any[] = [];
  assert.equal(resolvePeerShow(project, session, PEER_ID, showOutput(), (resolved) => seen.push(resolved)), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].short, SHORT);
  const issue = loadIssue(project, session, work.issue.id);
  const file = loadAskFile(project, session, work.issue.id);
  assert.equal(issue.items.length, 1, "issue keeps exactly one row");
  assert.equal(file.items.length, 1, "asks keeps exactly one row");
  for (const row of [issue.items[0], file.items[0]]) {
    assert.match(row.ask, /^From peer-alpha: Our nightly job runs fetch\.py\./);
    assert.equal(row.short, SHORT);
    assert.equal(row.status, "open");
    assert.doesNotMatch(row.ask, /not read yet|agent-say show/i);
    assert.doesNotMatch(row.ask, /^Read /i);
  }
  assert.equal(issue.ask, issue.items[0].ask);
  assert.equal(file.prompt, issue.items[0].ask);
  assert.equal(file.promptFull, "From peer-alpha: " + BODY);

  const queue = queueForSession(project, session, work.issue.id);
  assert.equal(queue.rows.length, 1);
  assert.equal(queue.rows[0].short, SHORT);
  assert.match(modelRowName(queue.rows[0]), /short: Investigate the intermittent 403/);
  const visible = renderVisibleList({ issue, asks: file, carried: [], queueRows: queue.rows });
  assert.match(visible, /Investigate the intermittent 403/);
  assert.doesNotMatch(visible, /Read message|Read and handle|not read yet/);

  assert.equal(resolvePeerShow(project, session, PEER_ID, showOutput()), false,
    "repeated show is idempotent");
  assert.equal(loadIssue(project, session, work.issue.id).items.length, 1);
  assert.equal(loadAskFile(project, session, work.issue.id).items.length, 1);
  assert.equal(loadAskFile(project, session, work.issue.id).items[0].short, SHORT);
});

test("a finished pointer placeholder is replaced with the open request row", { concurrency: false }, (t) => {
  const { project } = isolated(t, "w1b-status");
  const session = "ses-w1b-status";
  const work = createIssue(project, session, ENVELOPE);
  const path = asksPath(project, session, work.issue.id);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = [{ ask: "Read and handle peer-alpha message", short: "Read message from peer-alpha", status: "answered" }];
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, work.issue.id);
  assert.equal(loadIssue(project, session, work.issue.id).state, "closed",
    "marking the read placeholder finished closed the issue");

  assert.equal(resolvePeerShow(project, session, PEER_ID, showOutput()), true);
  const issue = loadIssue(project, session, work.issue.id);
  const file = loadAskFile(project, session, work.issue.id);
  assert.equal(issue.state, "open", "the real request row reopens the issue");
  assert.equal(issue.items.length, 1);
  assert.equal(file.items.length, 1);
  assert.equal(issue.items[0].status, "open");
  assert.equal(file.items[0].status, "open");
  assert.equal(issue.items[0].short, SHORT);
  assert.equal(file.items[0].short, SHORT);
  assert.doesNotMatch(issue.items[0].ask, /Read and handle|not read yet/i);
  assert.equal(resolvePeerShow(project, session, PEER_ID, showOutput()), false,
    "no duplicate or reopen on repeated show");
});

test("show replaces a generic row, refreshes the widget, and finished work is not re-planned", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w1b-loop");
  const session = "ses-w1b-loop";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: ENVELOPE });
  const issueId = loadLatestWork(project, session)!.issue.id;
  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = [{ ask: "Read and handle peer-alpha message", short: "Read message from peer-alpha", status: "open" }];
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolName: "write", toolCallId: "call-asks", isError: false,
    args: { path, file_path: path }, result: {},
  });

  await host.emit("tool_call", { toolCallId: "call-show", toolName: "bash",
    input: { command: `agent-say show ${PEER_ID}` } });
  await host.emit("tool_execution_end", {
    toolName: "bash", toolCallId: "call-show", isError: false,
    args: { command: `agent-say show ${PEER_ID}` },
    result: { content: [{ type: "text", text: showOutput() }], details: { exitCode: 0 } },
    durationMs: 1,
  });
  const issue = loadIssue(project, session, issueId);
  const asksAfter = loadAskFile(project, session, issueId);
  assert.equal(issue.items.length, 1);
  assert.equal(asksAfter.items.length, 1);
  assert.equal(issue.items[0].short, SHORT);
  assert.equal(asksAfter.items[0].short, SHORT);
  assert.match(host.lastWidget(), /Investigate the intermittent 403/);
  assert.doesNotMatch(host.lastWidget(), /Read message|Read and handle|not read yet/);

  const planEvent = turnEnd("I will look at the request.");
  const plan = await host.emit("turn_end", planEvent);
  assert.equal(plan?.continue, true);
  assert.match(loopText(plan, planEvent), /PLAN THIS ASK AND DO NOT WORK IT YET/);

  const done = await host.tools.get("workforce_done").execute("call-done",
    { item: "Read and handle peer-alpha message", status: "answered", proof: "investigated the 403" },
    undefined, undefined, host.ctx);
  assert.equal(done.isError, undefined);
  assert.equal(loadIssue(project, session, issueId).state, "closed");
  const doneRow = loadIssue(project, session, issueId).items[0];
  assert.equal(doneRow.ask, issue.items[0].ask);
  assert.equal(doneRow.short, SHORT);
  assert.equal(doneRow.status, "answered");

  const finalEvent = turnEnd("The 403 came from an expired token.");
  const finalResult = await host.emit("turn_end", finalEvent);
  assert.notEqual(finalResult?.continue, true, "finished peer work is not continued");
  assert.doesNotMatch(loopText(finalResult, finalEvent), /PLAN THIS ASK/,
    "finished work is not ordered a second time");
  assert.equal(loadIssue(project, session, issueId).items.length, 1);
  assert.equal(loadAskFile(project, session, issueId).items.length, 0, "the finished row is pruned");
  assert.equal(queueForSession(project, session, issueId).rows.length, 0);
  assert.equal(resolvePeerShow(project, session, PEER_ID, showOutput()), false,
    "a repeated show after finishing restores no open row");
  assert.equal(loadIssue(project, session, issueId).state, "closed");
  assert.equal(loadAskFile(project, session, issueId).items.length, 0);
  await host.shutdown();
});

test("show during the plan updates the planned row instead of planning it again", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w1b-stale-plan");
  const session = "ses-w1b-stale-plan";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: ENVELOPE });
  const issueId = loadLatestWork(project, session)!.issue.id;
  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = [{ ask: "Read and handle peer-alpha message", short: "Read message from peer-alpha", status: "open" }];
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolName: "write", toolCallId: "call-asks", isError: false,
    args: { path, file_path: path }, result: {},
  });
  const planEvent = turnEnd("I will read the message.");
  const plan = await host.emit("turn_end", planEvent);
  assert.match(loopText(plan, planEvent), /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.match(loopText(plan, planEvent), /Read and handle peer-alpha message/);

  await host.emit("tool_execution_end", {
    toolName: "bash", toolCallId: "call-show", isError: false,
    args: { command: `agent-say show ${PEER_ID}` },
    result: { content: [{ type: "text", text: showOutput() }], details: { exitCode: 0 } },
    durationMs: 1,
  });
  const after = loadIssue(project, session, issueId);
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].short, SHORT);

  const workEvent = turnEnd("Working on the 403 now.");
  const work = await host.emit("turn_end", workEvent);
  assert.match(loopText(work, workEvent), /Do it now/);
  assert.doesNotMatch(loopText(work, workEvent), /PLAN THIS ASK/,
    "the stale pointer plan is not re-issued as a second plan");
  assert.match(loopText(work, workEvent), /Investigate the intermittent 403/);

  const finished = markAskRow(project, session, issueId,
    { item: SHORT, status: "done", proof: "expired token" });
  assert.equal(finished.closed, true);
  const finalEvent = turnEnd("Fixed.");
  const finalResult = await host.emit("turn_end", finalEvent);
  assert.notEqual(finalResult?.continue, true);
  assert.equal(loadIssue(project, session, issueId).items.length, 1);
  await host.shutdown();
});

test("multi-request short names the peer and never cuts inside brackets, quotes or code", () => {
  assert.equal(requestShortText(
    "Add a function sub(a, b) to calc.py. Fix the caller in text.py. Update the docs.",
    60, "ops"), "Do 3 jobs from ops");
  assert.equal(requestShortText(
    "1) Add a function sub(a, b)\n2) Fix the \"foo, bar\" parser\n3) Update `baz, qux` docs",
    60, "ops"), "Do 3 jobs from ops");
  assert.equal(requestShortText(
    "Three jobs: 1) add multiplication to calc.py; 2) fix slug in text.py; 3) run the checks.",
    60, "ops"), "Do 3 jobs from ops");
  assert.equal(requestShortText("Add a function sub(a, b) to calc"),
    "Add a function sub(a, b) to calc");
  assert.equal(requestShortText('Add "foo, bar" to config'),
    'Add "foo, bar" to config');
  assert.equal(requestShortText("Update `foo, bar` in parser"),
    "Update `foo, bar` in parser");
  assert.equal(requestShortText("Fix the parser\n```js\nconst a = foo(1, 2);\n```"),
    "Fix the parser");
});

test("a limit beside one request is not a second request in the short name", () => {
  const request = "Fix the parser in calc.ts";
  for (const text of [
    `${request}. Do not touch main.`,
    `${request}. Keep it under 200 words.`,
    `${request}. Use only the standard library.`,
    `${request}. Make no other changes.`,
    `${request}. Answer in under 100 words.`,
    `${request}. Stop after 10 minutes.`,
    `1. ${request}\n2. Do not touch main`,
    `- ${request}\n- No new dependencies`,
    `- ${request}\n- Never push`,
    `${request}. Don't touch main.`,
    `${request}. Never push.`,
    `${request}. Limit: 200 words.`,
    `Keep it under 200 words. ${request}.`,
    `- Do not touch main\n- ${request}`,
  ]) assert.equal(requestShortText(text, 60, "ops"), request, text);
  for (const text of [
    `${request}. Do the tests pass?`,
    `${request}. Keep the changelog current.`,
    `${request}. Use the new loader in main.ts.`,
    `${request}. Stop the old server.`,
    `${request}. Answer the question in notes.md.`,
    `${request}. Do not touch main, update the docs instead.`,
    `- ${request}\n- Do not push alerts to muted users`,
    `- ${request}\n- Don't forget to update the changelog`,
  ]) assert.equal(requestShortText(text, 60, "ops"), "Do 2 jobs from ops", text);
  assert.equal(requestShortText("- Do not touch main\n- Parser bug in calc.ts", 60, "ops"),
    "Parser bug in calc.ts");
  for (const text of ["Do not touch main", "Keep it under 200 words", "No new dependencies", "Never push"]) {
    assert.equal(requestShortText(`${text}.`, 60, "ops"), text);
  }
});

test("peer placeholder predicate needs the peer or show id, not just message words", () => {
  const id = "20260101090000-42";
  assert.equal(peerPlaceholderText("New message type for the worker protocol", id, "ops"), false);
  assert.equal(peerPlaceholderText("Message from the server is not translated, fix it", id, "ops"), false);
  assert.equal(peerPlaceholderText("Read message from another-peer", id, "ops"), false);
  assert.equal(peerPlaceholderText(`Message from ops, not read yet (agent-say show ${id})`, id, "ops"), true);
  assert.equal(peerPlaceholderText("Read message from ops", id, "ops"), true);
  assert.equal(peerPlaceholderText("Read and handle ops message", id, "ops"), true);
  assert.equal(peerPlaceholderText(`Pointer for the unread item (agent-say show ${id})`, id, "ops"), true);
});

const MULTI_ID = "20260101093000-77";
const MULTI_ENVELOPE = "[agent-msg from=ops 09:30Z] Long message, read it by running: " +
  `agent-say show ${MULTI_ID}. If you answer, run the shell command: agent-say --from pi ops "<your reply>"`;
const MULTI_JOBS = [
  "Add a function sub(a, b) to calc.py",
  "Fix the parser in text.py",
  "Update the docs in README.md",
];
const MULTI_OUTPUT = `## [ops -> pi 2026-01-01T09:30:00Z] #${MULTI_ID}\n` +
  "Add a function sub(a, b) to calc.py. Fix the parser in text.py. Update the docs in README.md.\n\n";

test("a multi-request peer message drops the whole-message row once asks rows cover it", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w1b-multi");
  const session = "ses-w1b-multi";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: MULTI_ENVELOPE });
  const issueId = loadLatestWork(project, session)!.issue.id;
  assert.match(loadIssue(project, session, issueId).ask ?? "", /not read yet/);

  await host.emit("tool_execution_end", {
    toolName: "bash", toolCallId: "call-show-multi", isError: false,
    args: { command: `agent-say show ${MULTI_ID}` },
    result: { content: [{ type: "text", text: MULTI_OUTPUT }], details: { exitCode: 0 } },
    durationMs: 1,
  });
  const shown = loadIssue(project, session, issueId);
  assert.equal(shown.items.length, 1);
  assert.equal(shown.items[0].short, "Do 3 jobs from ops");

  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(asks.items.length, 1, "show adds the whole-message row to the asks file");
  asks.items = [
    { ask: shown.ask, short: "Do 3 jobs from ops", status: "open" },
    ...MULTI_JOBS.map((ask) => ({ ask, status: "open" })),
  ];
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolName: "write", toolCallId: "call-write-multi", isError: false,
    args: { path, file_path: path }, result: {},
  });

  const issue = loadIssue(project, session, issueId);
  assert.deepEqual(issue.items.map((row: any) => row.ask), MULTI_JOBS);
  assert.equal(issue.items.some((row: any) => row.fallback === true), false);
  assert.equal(loadAskFile(project, session, issueId).items.length, 3);
  assert.deepEqual(loadAskFile(project, session, issueId).items.map((row: any) => row.ask), MULTI_JOBS);
  assert.deepEqual(queueForSession(project, session, issueId).rows.map((row: any) => row.ask), MULTI_JOBS);

  const planOrders: string[] = [];
  let event = turnEnd("I will start with the add function request.");
  let result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true);
  assert.match(loopText(result, event), /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.doesNotMatch(loopText(result, event), /From ops:/);
  planOrders.push(loopText(result, event));
  const doneTool = host.tools.get("workforce_done");
  for (let index = 0; index < MULTI_JOBS.length; index += 1) {
    const done = await doneTool.execute("done-" + index,
      { item: MULTI_JOBS[index], status: "done", proof: "finished job " + (index + 1) },
      undefined, undefined, host.ctx);
    assert.equal(done.isError, undefined);
    event = turnEnd("Finished job " + (index + 1) + ".");
    result = await host.emit("turn_end", event);
    if (index < MULTI_JOBS.length - 1) {
      assert.equal(result?.continue, true, "the next request is planned");
      assert.match(loopText(result, event), /PLAN THIS ASK AND DO NOT WORK IT YET/);
      assert.doesNotMatch(loopText(result, event), /From ops:/);
      planOrders.push(loopText(result, event));
    } else {
      assert.notEqual(result?.continue, true, "finished rows leave no fourth plan order");
      assert.doesNotMatch(loopText(result, event), /PLAN THIS ASK/);
    }
  }
  assert.equal(planOrders.length, 3, "one plan order per request row");
  assert.equal(loadIssue(project, session, issueId).state, "closed");
  assert.equal(queueForSession(project, session, issueId).rows.length, 0);
  await host.shutdown();
});

test("Q1 keeps the peer whole-message row when only workforce_done acts", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w1b-q1");
  const session = "ses-w1b-q1";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: MULTI_ENVELOPE });
  const issueId = loadLatestWork(project, session)!.issue.id;
  await host.emit("tool_execution_end", {
    toolName: "bash", toolCallId: "call-show-q1", isError: false,
    args: { command: `agent-say show ${MULTI_ID}` },
    result: { content: [{ type: "text", text: MULTI_OUTPUT }], details: { exitCode: 0 } },
    durationMs: 1,
  });
  const wholeAsk = loadIssue(project, session, issueId).ask!;
  const done = await host.tools.get("workforce_done").execute("q1-add",
    { item: MULTI_JOBS[0], status: "done", proof: "did job one" },
    undefined, undefined, host.ctx);
  assert.equal(done.isError, undefined);
  const issue = loadIssue(project, session, issueId);
  assert.equal(issue.state, "open");
  assert.ok(issue.items.some((row: any) => row.ask === wholeAsk && row.status === "open"),
    "workforce_done alone does not remove the whole-message row");
  assert.ok(issue.items.some((row: any) => row.ask === MULTI_JOBS[0] && row.status === "done"));
  await host.shutdown();
});

test("a request after \"please:\" names the row", () => {
  assert.equal(requestShortText("re: 0a1b2c3d/i7\nPlease: start with step 1 only.", 60, "peer-a"), "Start with step 1 only");
  assert.equal(requestShortText("The build is green. When you can, please: update the lantern notes."), "Update the lantern notes");
  assert.equal(requestShortText("The build is green, please: update the lantern notes."), "Update the lantern notes");
});

test("\"please:\" inside a sentence or a quote cuts nothing", () => {
  for (const text of ['Translate "please: read this first" into French.', 'Translate "now, please: read this first" into French.',
    "Translate \u201cnow, please: read this first\u201d into French.", "Translate 'now, please: read this first' into French.",
    "Translate `now, please: read this first` into French.", "Translate the label please: read this first."]) {
    assert.match(requestShortText(text), /^Translate /, text);
  }
  assert.equal(requestShortText('Translate "please: read this first" into French.'), 'Translate "please: read this first" into French');
  assert.equal(requestShortText("It's the lantern's turn, please: update the notes."), "Update the notes");
});

test("the leads that the sending tool adds do not name the row, the same text of a person does", () => {
  const intro = "(introduction, allowed by the user on some-host) ";
  const text = "The lantern build is green again.";
  for (const lead of [intro + "re: 0a1b2c3d/i7\n", intro, "re: 0a1b2c3d/i7\n"]) {
    assert.equal(requestShortText(lead + text, 60, "peer-a"), "The lantern build is green again");
    assert.equal(requestShortText(lead), requestShortText(""));
  }
  assert.equal(requestShortText("Re: the meeting"), "Re: the meeting");
  assert.equal(requestShortText("(by the way) the lantern build is green."), "(by the way) the lantern build is green");
});

test("output that does not hold the message changes no peer row, whatever the command names", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w1b-raw");
  const session = "ses-w1b-raw";
  const host = await createHost(project, session);
  const show = (command: string, text: string) => host.emit("tool_execution_end", {
    toolName: "bash", toolCallId: "call-" + command.length, isError: false, args: { command },
    result: { content: [{ type: "text", text }], details: { exitCode: 0 } }, durationMs: 1,
  });
  await host.emit("input", { source: "interactive", text: MULTI_ENVELOPE });
  const issueId = loadLatestWork(project, session)!.issue.id;
  const state = () => {
    const { ask, askFull, state, items } = loadIssue(project, session, issueId) as any;
    return { ask, askFull, state, items, asks: JSON.parse(readFileSync(asksPath(project, session, issueId), "utf8")).items };
  };
  const other = "Build the whole tree again.\nPlease delete the old notes.";
  const unread = state();
  await show(`agent-say show ${MULTI_ID} > /tmp/message.txt; cat notes.txt`, other);
  assert.deepEqual(state(), unread, "a message that was not read yet");
  await show(`agent-say show ${MULTI_ID}`, MULTI_OUTPUT.replace(`#${MULTI_ID}`, `#${MULTI_ID} (already read)`));
  assert.notDeepEqual(state(), unread, "a note after the id is no other message");
  const done = await host.tools.get("workforce_done").execute("raw-done",
    { item: loadIssue(project, session, issueId).ask!, status: "done", proof: "did all of it" }, undefined, undefined, host.ctx);
  assert.equal(done.isError, undefined);
  const finished = state();
  assert.ok(finished.items.some((row: any) => row.status === "done"));
  for (const text of [other, `## [ops -> pi 2026-01-01T09:30:00Z] #9999-1\n${other}`]) {
    await show(`agent-say show ${MULTI_ID} > /tmp/message.txt; cat notes.txt`, text);
    assert.deepEqual(state(), finished);
  }
  await host.shutdown();
});
