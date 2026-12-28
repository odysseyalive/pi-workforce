// W8d: finishing an ask in a newer issue closes user-held copies of the same ask in
// older open issues, so the next user message cannot free them or order the job again.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absorbSessionChecklist, createIssue, loadAskFile, loadIssue, queueForSession } from "../pwf/plugin/issues.ts";
import { askCut, isUserHeld } from "../pwf/plugin/checklist.ts";
import { shouldContinue } from "../pwf/plugin/worklist-continue.ts";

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
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") ||
        key.startsWith("WORKFORCE_")) {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") ||
        key.startsWith("WORKFORCE_")) {
      delete process.env[key];
    }
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-w8d-"));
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
  process.env.PI_WORKFORCE_BG = "off";
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project };
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {}, setWidget() {}, setStatus() {},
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
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, handlers,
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

function asksPath(project: string, session: string, issueId: string): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

function setAsksItems(project: string, session: string, issueId: string,
  rows: Array<Record<string, unknown>>): void {
  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = rows;
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, issueId);
}

function indexRow(project: string, session: string, issueId: string): any {
  const index = JSON.parse(readFileSync(join(project, ".pi", "workforce", "issues", "index.json"), "utf8"));
  return index.sessions[session].issues.find((row: any) => row.id === issueId);
}

const JOB = "Add multiplication to parse in calc.py";
const UNRELATED_HELD = "Write release notes for the next version";
const SESSION = "ses-w8d";
const OTHER_SESSION = "ses-w8d-other";

test("finishing the same ask in a newer issue closes the older user-held row and keeps unrelated holds", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const older = createIssue(project, SESSION, "An older request with enough words for the checklist.");
  setAsksItems(project, SESSION, older.issue.id, [{ ask: JOB, status: "waiting: user" }]);
  assert.equal(loadIssue(project, SESSION, older.issue.id).items[0].status, "waiting: user");

  const newer = createIssue(project, SESSION, "A newer request with enough words for the checklist.");
  setAsksItems(project, SESSION, newer.issue.id, [
    { ask: JOB, status: "open" },
    { ask: UNRELATED_HELD, status: "waiting: user" },
  ]);
  assert.equal(loadIssue(project, SESSION, newer.issue.id).state, "open");

  const other = createIssue(project, OTHER_SESSION, "Another session request with enough words.");
  setAsksItems(project, OTHER_SESSION, other.issue.id, [{ ask: JOB, status: "waiting: user" }]);

  const host = await createHost(project, SESSION);
  try {
    const done = await host.tools.get("workforce_done").execute("w8d-done",
      { item: JOB, status: "done", proof: "calc.py mul added" }, undefined, undefined, host.ctx);
    assert.equal(done.isError, undefined);

    const olderIssue = loadIssue(project, SESSION, older.issue.id);
    const olderRow = olderIssue.items.find((item: any) => askCut(item.ask) === askCut(JOB));
    assert.equal(olderIssue.state, "closed", "the older issue finishes when its held row is closed");
    assert.equal(olderRow.status, "done", "the older held row is terminal, not waiting: user");
    assert.equal(olderRow.proof, "calc.py mul added");
    assert.equal(olderRow.waitingOn, undefined);
    assert.equal(isUserHeld(olderRow), false);

    const olderAsksRow = loadAskFile(project, SESSION, older.issue.id)
      .items.find((item: any) => askCut(item.ask) === askCut(JOB));
    assert.ok(olderAsksRow, "the older asks file keeps the closed row");
    assert.equal(olderAsksRow.status, "done");
    assert.equal(isUserHeld(olderAsksRow), false);

    const summary = indexRow(project, SESSION, older.issue.id);
    assert.equal(summary.state, "closed");
    assert.equal(summary.openCount, 0);

    const newerIssue = loadIssue(project, SESSION, newer.issue.id);
    assert.equal(newerIssue.items.find((item: any) => item.ask === JOB)?.status, "done");
    assert.equal(newerIssue.items.find((item: any) => item.ask === UNRELATED_HELD)?.status,
      "waiting: user", "an unrelated held row stays held");

    const otherRow = loadIssue(project, OTHER_SESSION, other.issue.id).items[0];
    assert.equal(otherRow.status, "waiting: user", "another session's held row is untouched");

    assert.equal(queueForSession(project, SESSION, newer.issue.id).rows
      .some((row: any) => askCut(row.ask) === askCut(JOB)), false,
      "the queue does not order the finished job again");
    const beforeLoop = shouldContinue({ issue: newerIssue, reply: "" });
    assert.equal(beforeLoop.continue, false, "the held unrelated row is not ordered either");

    await host.emit("input", { source: "interactive", text: "Something else entirely with enough words." });

    const afterOlder = loadIssue(project, SESSION, older.issue.id);
    assert.equal(afterOlder.state, "closed", "the next user message keeps the older issue closed");
    assert.equal(afterOlder.items.find((item: any) => askCut(item.ask) === askCut(JOB))?.status,
      "done", "the next user message does not reopen the finished older row");
    const afterOlderAsks = loadAskFile(project, SESSION, older.issue.id)
      .items.find((item: any) => askCut(item.ask) === askCut(JOB));
    assert.equal(Boolean(afterOlderAsks && isUserHeld(afterOlderAsks)), false);

    const afterNewer = loadIssue(project, SESSION, newer.issue.id);
    assert.equal(afterNewer.items.find((item: any) => item.ask === JOB)?.status, "done");
    assert.equal(afterNewer.items.find((item: any) => item.ask === UNRELATED_HELD)?.status, "open",
      "the unrelated held row still releases on the next user message");

    assert.equal(loadIssue(project, OTHER_SESSION, other.issue.id).items[0].status,
      "waiting: user", "the other session's held row is not released by this session");

    assert.equal(queueForSession(project, SESSION, newer.issue.id).rows
      .some((row: any) => askCut(row.ask) === askCut(JOB)), false,
      "after release the queue still does not order the same job again");
    const afterLoop = shouldContinue({ issue: afterNewer, reply: "" });
    assert.equal(afterLoop.continue, true);
    assert.equal(afterLoop.row, UNRELATED_HELD, "the loop orders the unrelated job, not the finished one");
    assert.equal(String(afterLoop.reason || "").includes(JOB), false);
  } finally {
    await host.shutdown();
  }
});
