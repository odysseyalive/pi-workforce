// Closing the final ask must take one checklist write and emit no further loop,
// cap, or settle continuation just because a stale fallback/tracked row survived.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absorbSessionChecklist, loadAskFile, loadIssue, markAskRow, queueForSession } from "../pwf/plugin/issues.ts";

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
        key === "WORKFORCE_BG_DIR" || key === "WORKFORCE_SUBAGENTS_DIR" ||
        key === "WORKFORCE_HEAVY_DIR") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-final-close-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const bg = join(root, "bg");
  const heavy = join(root, "heavy");
  for (const directory of [home, agent, project, subagents, bg, heavy]) mkdirSync(directory, { recursive: true });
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
  return { root, home, agent, project, subagents, bg, heavy };
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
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
    registerTool() {},
    registerCommand() {},
    sendUserMessage: async () => {},
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, widgets, statuses, handlers,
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

function continuationEntries(result: any, event: any): any[] {
  return customEntries(result, event).filter((entry: any) =>
    ["workforce-loop", "workforce-cap", "workforce-work-list"].includes(entry.customType));
}

function asksPath(project: string, session: string, issueId: string): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

function writeRows(project: string, session: string, issueId: string, rows: string[]): void {
  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = rows.map((ask) => ({ ask, status: "open" }));
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, issueId);
}

async function checklistWrite(host: any, project: string, session: string, issueId: string,
  rows: Array<{ ask: string; status: string; proof?: string }>, toolCallId: string): Promise<void> {
  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = rows;
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolName: "write", toolCallId, isError: false,
    args: { path, file_path: path }, result: {},
  });
}

function assertNoTrackedRows(project: string, session: string, issueId: string): void {
  const rows = queueForSession(project, session, issueId).rows
    .filter((row: any) => row.issue === issueId);
  assert.deepEqual(rows, [], "the closed final ask leaves no tracked queue row");
  assert.equal(loadAskFile(project, session, issueId).items.length, 0, "the asks file is pruned");
  assert.equal((loadAskFile(project, session, issueId).carried ?? []).filter((row) => row.status !== "answered").length, 0,
    "no carried tracked row survives in the asks file");
}

test("closing the final row closes the issue and emits no loop, cap, or settle continuation", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-final-single";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Implement the one final job and report back clearly." });
  await checklistWrite(host, project, session, "i1", [{ ask: "the one final job", status: "open" }], "c-open");
  await checklistWrite(host, project, session, "i1",
    [{ ask: "the one final job", status: "done", proof: "one edit" }], "c-done");
  assert.equal(loadIssue(project, session, "i1").state, "closed",
    "the final checklist write closes the issue before turn_end");
  assertNoTrackedRows(project, session, "i1");

  const event = turnEnd("Done.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, undefined, "no continuation after the final closure");
  assert.deepEqual(continuationEntries(result, event), [],
    "no workforce-loop, cap, or settle continuation is emitted");
  assert.equal(loadIssue(project, session, "i1").state, "closed");
  assertNoTrackedRows(project, session, "i1");
  assert.equal(host.statuses.some((entry) => entry.name === "workforce"), false,
    "no bottom status line is written");
  assert.deepEqual(host.widgets.at(-1), { name: "workforce", value: undefined },
    "the panel widget is cleared when the issue is closed and idle");
  const index = JSON.parse(readFileSync(join(project, ".pi", "workforce", "issues", "index.json"), "utf8"));
  const summary = index.sessions[session].issues.find((row: any) => row.id === "i1");
  assert.equal(summary.state, "closed");
  assert.equal(summary.openCount, 0);
  await host.shutdown();
});

test("an earlier answered question and the final issue done leave no settle continuation or tracked rows", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-final-earlier-question";
  const host = await createHost(project, session);
  // Earlier question: open after its reply, closed by the mark of the session.
  await host.emit("input", { source: "interactive", text: "what is 17 times 23? Just the number." });
  const answer = turnEnd("391");
  const answerResult = await host.emit("turn_end", answer);
  assert.notEqual(answerResult?.continue, true, "the question answer does not continue");
  assert.equal(loadIssue(project, session, "i1").state, "open");
  await checklistWrite(host, project, session, "i1",
    [{ ask: "what is 17 times 23? Just the number.", status: "answered" }], "c1-answered");
  assert.equal(loadIssue(project, session, "i1").state, "closed");
  assertNoTrackedRows(project, session, "i1");

  // So does a side question during the final issue.
  await host.emit("input", { source: "interactive", text: "Implement the final tracked job and report back clearly." });
  await checklistWrite(host, project, session, "i2", [{ ask: "the final tracked job", status: "open" }], "c2-open");
  await host.emit("input", { source: "interactive", text: "While that runs, what is 8 times 9? Just the number." });
  const sideEvent = turnEnd("72");
  const sideResult = await host.emit("turn_end", sideEvent);
  assert.equal(sideResult?.continue, true, "the earlier final row is still open and continues");
  assert.equal(loadIssue(project, session, "i3").state, "open");
  markAskRow(project, session, "i2", { item: "While that runs, what is 8 times 9? Just the number.", status: "answered" });
  assert.equal(loadIssue(project, session, "i3").state, "closed");
  assertNoTrackedRows(project, session, "i3");

  await checklistWrite(host, project, session, "i2",
    [{ ask: "the final tracked job", status: "done", proof: "one edit" }], "c2-done");
  const event = turnEnd("Done.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, undefined, "no settle continuation after the final issue closes");
  assert.deepEqual(continuationEntries(result, event), [],
    "stale fallback/question rows do not trigger loop/cap/settle");
  for (const id of ["i1", "i2", "i3"]) {
    assert.equal(loadIssue(project, session, id).state, "closed", `${id} is closed`);
  }
  assert.deepEqual(queueForSession(project, session).rows, [], "no tracked rows remain");
  for (const id of ["i1", "i2", "i3"]) assertNoTrackedRows(project, session, id);
  assert.equal(host.statuses.some((entry) => entry.name === "workforce"), false);
  assert.deepEqual(host.widgets.at(-1), { name: "workforce", value: undefined });
  await host.shutdown();
});

test("a multi-open-row issue still continues and then closes cleanly on the final row", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-final-multi";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Implement two separate jobs and report back clearly." });
  writeRows(project, session, "i1", ["first job", "second job"]);
  await checklistWrite(host, project, session, "i1",
    [{ ask: "first job", status: "done", proof: "edit one" }, { ask: "second job", status: "open" }], "m-first");
  const midEvent = turnEnd("First job is done.");
  const mid = await host.emit("turn_end", midEvent);
  assert.equal(mid?.continue, true, "the second open row still continues");
  const loop = continuationEntries(mid, midEvent).find((entry: any) =>
    entry.customType === "workforce-loop");
  assert.ok(loop, "a work-list loop continuation is emitted");
  assert.match(loop.content, /second job/);
  assert.doesNotMatch(loop.content, /first job/);
  assert.equal(loadIssue(project, session, "i1").state, "open");

  await checklistWrite(host, project, session, "i1",
    [{ ask: "second job", status: "done", proof: "edit two" }], "m-second");
  const endEvent = turnEnd("Second job is done.");
  const end = await host.emit("turn_end", endEvent);
  assert.equal(end?.continue, undefined, "closing the last row stops the loop");
  assert.deepEqual(continuationEntries(end, endEvent), []);
  assert.equal(loadIssue(project, session, "i1").state, "closed");
  assertNoTrackedRows(project, session, "i1");
  assert.equal(host.statuses.some((entry) => entry.name === "workforce"), false);
  assert.deepEqual(host.widgets.at(-1), { name: "workforce", value: undefined });
  await host.shutdown();
});

test("the panel returns while an own-session script runs and hides again once idle", { concurrency: false }, async (t) => {
  const { project, heavy } = isolated(t);
  const session = "ses-final-running";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Implement one short panel job and report back." });
  assert.match(host.widgets.at(-1)?.value?.join("\n") ?? "", /WORK LIST\s+i1\b/,
    "an open row shows the panel");
  await checklistWrite(host, project, session, "i1",
    [{ ask: "the one final job", status: "done", proof: "one edit" }], "c-done");
  assert.equal(loadIssue(project, session, "i1").state, "closed");
  assert.deepEqual(host.widgets.at(-1), { name: "workforce", value: undefined });
  assert.equal(host.statuses.some((entry) => entry.name === "workforce"), false);

  writeFileSync(join(heavy, "state.json"), JSON.stringify({
    version: 1, active: [{ id: "h-own", pid: process.pid, session, state: "active" }],
    queue: [], notices: [],
  }, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolCallId: "refresh-own-script", toolName: "read", isError: false, result: "ok", durationMs: 1,
  });
  assert.match(host.lastWidget(), /Running: 1 script/,
    "the panel returns while this session's own script runs");

  writeFileSync(join(heavy, "state.json"), JSON.stringify({
    version: 1, active: [{ id: "h-other", pid: process.pid, session: "other-session", state: "active" }],
    queue: [], notices: [],
  }, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolCallId: "refresh-other-script", toolName: "read", isError: false, result: "ok", durationMs: 1,
  });
  assert.deepEqual(host.widgets.at(-1), { name: "workforce", value: undefined },
    "another session's script does not keep this panel visible");
  assert.equal(host.statuses.some((entry) => entry.name === "workforce"), false);
  await host.shutdown();
});
