// 6j: an untouched fallback row of the current issue stays open and resumable after a
// side question, whether the question arrives before any write, after an empty write,
// or after items were written. All three paths end with the jobs done.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASKS_RULES } from "../pwf/plugin/checklist.ts";
import { loadIssue, queueForSession } from "../pwf/plugin/issues.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const JOBS = [
  "Add multiplication and division to parse in calc.py",
  "Add a unittest file for calc under tests/",
  "Run python3 long.py and report its printed number",
];

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolated(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION" ||
        key === "WORKFORCE_BG_DIR" || key === "WORKFORCE_SUBAGENTS_DIR") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-untouched-fallback-"));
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

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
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
    registerTool() {},
    registerCommand() {},
    sendUserMessage: async () => {},
    sendMessage(message: any, options: any) { messages.push({ message, options }); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, messages, widgets, statuses, handlers,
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

function loopContent(result: any, event: any): string {
  const entries = result?.entries ?? event.entries ?? [];
  const loop = entries.filter((entry: any) =>
    entry?.type === "custom_message" && entry.customType === "workforce-loop").pop();
  return String(loop?.content ?? "");
}

function asksPath(project: string, session: string, issueId: string): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

async function writeChecklist(host: any, project: string, session: string, issueId: string,
  rows: Array<{ ask: string; status: string }>, toolCallId: string, title?: string): Promise<void> {
  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  if (title !== undefined) asks.title = title;
  asks.items = rows;
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolName: "write", toolCallId, isError: false,
    args: { path, file_path: path }, result: {},
  });
}

function assertFallbackShownOpen(host: any, project: string, session: string, issueId: string): void {
  const rows = queueForSession(project, session, issueId).rows
    .filter((row: any) => row.issue === issueId && !row.session);
  assert.equal(rows.length, 1, "the untouched issue has its fallback row in the queue");
  assert.equal(rows[0].status, "open", "the untouched fallback row is shown as open");
  assert.equal(rows[0].label, "open", "the row label says open");
  assert.equal(rows[0].untouched, true, "the row is marked untouched");
  // widget count is checked below by the open row
  const widget = host.lastWidget();
  assert.doesNotMatch(widget, /tracked(?!  While they work: what is 17 times 23)/i, "the widget shows no tracked row but the question");
  assert.match(widget, /open  /, "the widget shows the fallback row as open");
}

function assertSideTracked(project: string, session: string, sideId = "i2"): void {
  const side = loadIssue(project, session, sideId);
  assert.equal(side.state, "open");
  const rows = queueForSession(project, session).rows.filter((row: any) => row.issue === sideId);
  assert.deepEqual(rows.map((row: any) => row.status), ["tracked"], "the question waits for the mark of the session");
}

async function driveJobsToDone(host: any, project: string, session: string, issueId: string,
  firstResult: any, firstEvent: any): Promise<void> {
  const statuses = new Map<string, string>(JOBS.map((job) => [job, "open"]));
  let written = false;
  let result = firstResult;
  let event = firstEvent;
  for (let step = 0; step < 40; step += 1) {
    if (!result?.continue) return;
    const content = loopContent(result, event);
    let reply = "Working.";
    if (/Your earlier request has not been started:/.test(content)) {
      if (!written) {
        written = true;
        await writeChecklist(host, project, session, issueId,
          JOBS.map((ask) => ({ ask, status: "open" })), "c-resume-open", "Three jobs");
      }
      reply = "Checklist written.";
    } else if (/PLAN THIS ASK AND DO NOT WORK IT YET/.test(content)) {
      const match = /what the user asked for \((.*)\) and what you/.exec(content);
      reply = "Plan: " + (match?.[1] || "the ask") + ".";
    } else if (/The ask you planned is: (.*?)\. Do it now/.test(content)) {
      const row = /The ask you planned is: (.*?)\. Do it now/.exec(content)![1];
      statuses.set(row, "done");
      await writeChecklist(host, project, session, issueId,
        JOBS.map((ask) => ({ ask, status: statuses.get(ask) || "open" })),
        "c-done-" + step);
      reply = "Done: " + row + ".";
    } else {
      assert.fail("unexpected continuation: " + content);
    }
    event = turnEnd(reply);
    result = await host.emit("turn_end", event);
  }
  assert.fail("the work-list loop did not finish the jobs");
}

function assertJobsDone(host: any, project: string, session: string, issueId: string): void {
  const issue = loadIssue(project, session, issueId);
  assert.equal(issue.state, "closed", "the job issue is closed");
  for (const job of JOBS) {
    const item = (issue.items ?? []).find((row: any) => row.ask === job);
    assert.ok(item, "job row survives: " + job);
    assert.equal(item.status, "done", "job is done: " + job);
  }
  assert.deepEqual(queueForSession(project, session, issueId).rows
    .filter((row: any) => row.issue === issueId && !row.session), []);
  assert.equal(host.statuses.some((entry) => entry.name === "workforce"), false);
  const panel = host.lastWidget();
  assert.match(panel, /17 times 23/, "the question is the one row that is left");
  assert.doesNotMatch(panel, /open  /);
}

async function startingSideHost(t: any, session: string) {
  const { project } = isolated(t);
  const host = await createHost(project, session);
  await host.emit("input", {
    source: "interactive",
    text: "Three jobs: 1) add multiplication and division to parse in calc.py and make check.py pass; " +
      "2) add a unittest file for calc under tests/; 3) run python3 long.py and tell me the number it prints.",
  });
  return { project, host };
}

test("6j(a) a side question before any write resumes the untouched request and finishes its jobs", { concurrency: false }, async (t) => {
  assert.match(ASKS_RULES, /never write it with empty "items": \[\]/);
  const session = "ses-6j-before-write";
  const { project, host } = await startingSideHost(t, session);
  await host.emit("input", { source: "interactive", text: "While they work: what is 17 times 23? Just the number." });
  const event = turnEnd("391");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "the loop resumes the untouched earlier request");
  const content = loopContent(result, event);
  assert.match(content, /Your earlier request has not been started: Three jobs: 1\)/);
  assert.match(content, /Write its items and do it\./);
  assert.doesNotMatch(content, /17 times 23/);
  assertSideTracked(project, session);
  assertFallbackShownOpen(host, project, session, "i1");
  await driveJobsToDone(host, project, session, "i1", result, event);
  assertSideTracked(project, session);
  assertJobsDone(host, project, session, "i1");
  await host.shutdown();
});

test("6j(b) a side question after an empty items write resumes the untouched request and finishes its jobs", { concurrency: false }, async (t) => {
  const session = "ses-6j-empty-write";
  const { project, host } = await startingSideHost(t, session);
  await writeChecklist(host, project, session, "i1", [], "c-empty", "Three jobs");
  assert.equal(loadIssue(project, session, "i1").items.some((item: any) => item.fallback),
    true, "an empty items write leaves the fallback row");
  await host.emit("input", { source: "interactive", text: "While they work: what is 17 times 23? Just the number." });
  const event = turnEnd("391");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "the loop resumes after an empty write");
  const content = loopContent(result, event);
  assert.match(content, /Your earlier request has not been started: Three jobs: 1\)/);
  assert.match(content, /Write its items and do it\./);
  assert.doesNotMatch(content, /17 times 23/);
  assertSideTracked(project, session);
  assertFallbackShownOpen(host, project, session, "i1");
  await driveJobsToDone(host, project, session, "i1", result, event);
  assertSideTracked(project, session);
  assertJobsDone(host, project, session, "i1");
  await host.shutdown();
});

test("6j(c) a side question after writing items returns to the earlier issue and finishes its jobs", { concurrency: false }, async (t) => {
  const session = "ses-6j-written-items";
  const { project, host } = await startingSideHost(t, session);
  await writeChecklist(host, project, session, "i1",
    JOBS.map((ask) => ({ ask, status: "open" })), "c-items", "Three jobs");
  await host.emit("input", { source: "interactive", text: "While they work: what is 17 times 23? Just the number." });
  const event = turnEnd("391");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "the loop returns to the written earlier rows");
  const content = loopContent(result, event);
  assert.match(content, /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.match(content, new RegExp(JOBS[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(content, /Your earlier request has not been started/);
  assert.doesNotMatch(content, /17 times 23/);
  assertSideTracked(project, session);
  assert.match(JSON.stringify(host.widgets.at(-1)?.value ?? []), /WORK LIST\s+i1\b/);
  await driveJobsToDone(host, project, session, "i1", result, event);
  assertSideTracked(project, session);
  assertJobsDone(host, project, session, "i1");
  await host.shutdown();
});
