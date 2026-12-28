// Q1: workforce_done before the asks file is split must never replace the fallback row
// that holds the whole prompt; the request stays open and the tool says it still needs splitting.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  absorbAllSessionChecklists, absorbSessionChecklist, closeWithGate, createIssue,
  loadAskFile, loadIssue, markAskRow, queueForSession, writeQueueFile,
} from "../pwf/plugin/issues.ts";
import { writeOwnedJsonAdopting } from "../pwf/plugin/state.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const PROMPT = "Three jobs: 1) add multiplication to calc.py; 2) fix slug in text.py; " +
  "3) run python3 long.py and tell me the number.";
const JOB1 = "1) add multiplication to calc.py";
const JOB2 = "2) fix slug in text.py";
const JOB3 = "3) run python3 long.py and tell me the number.";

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
  const root = mkdtempSync(join(tmpdir(), "pwf-dropped-jobs-"));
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
  return { root, project };
}

function asksPath(project: string, session: string, issueId = "i1"): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

function indexRow(project: string, session: string, issueId = "i1"): any {
  const index = JSON.parse(readFileSync(join(project, ".pi", "workforce", "issues", "index.json"), "utf8"));
  return index.sessions[session].issues.find((row: any) => row.id === issueId);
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

function turnEnd(text: string): any {
  return {
    message: { role: "assistant", content: [{ type: "text", text }] },
    entries: [], toolResults: [],
  };
}

function assertFallbackOpen(issue: any, prompt = PROMPT): void {
  const fallback = (issue.items ?? []).find((item: any) => item && item.fallback === true);
  assert.ok(fallback, "the fallback row survives");
  assert.equal(fallback.status, "open", "the fallback row stays open");
  assert.match(String(fallback.ask), /Three jobs: 1\) add multiplication/);
  if (prompt) assert.ok(String(fallback.ask).includes(prompt.slice(0, 20)));
}

test("Q1 dropped jobs: workforce_done before the asks write keeps the fallback row open", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const session = "ses-dropped";
  const { issue } = createIssue(project, session, PROMPT);
  assert.equal(issue.id, "i1");

  let result = markAskRow(project, session, issue.id, { item: JOB1, status: "open" });
  assert.equal(result.location, "added");
  assert.equal(result.closed, false);
  assert.equal(result.fallbackPending, true, "the tool result reports the unsplit request");
  assert.equal(result.openCount, 2, "both the fallback and the added row are open");
  let current = loadIssue(project, session, issue.id);
  assert.equal(current.state, "open");
  assertFallbackOpen(current);
  assert.ok((current.items ?? []).some((row: any) => !row.fallback && row.ask === JOB1 && row.status === "open"));

  result = markAskRow(project, session, issue.id, { item: JOB1, status: "done", proof: "x" });
  assert.equal(result.closed, false, "finishing one early row must not close the issue");
  assert.equal(result.fallbackPending, true);
  assert.equal(result.openCount, 1, "the prompt fallback is still open");
  current = loadIssue(project, session, issue.id);
  assert.equal(current.state, "open");
  assertFallbackOpen(current);
  assert.ok((current.items ?? []).some((row: any) => !row.fallback && row.ask === JOB1 && row.status === "done"));
  assert.equal(indexRow(project, session, issue.id).state, "open");
  assert.equal(indexRow(project, session, issue.id).openCount, 1);

  // The model later writes the asks file with the real split items; the fallback is replaced.
  const file = JSON.parse(readFileSync(asksPath(project, session), "utf8"));
  file.title = "Three jobs";
  file.items = [
    { ask: JOB1, status: "done" },
    { ask: JOB2, status: "open" },
    { ask: JOB3, status: "open" },
  ];
  writeFileSync(asksPath(project, session), JSON.stringify(file, null, 2) + "\n");
  absorbSessionChecklist(project, session, issue.id);
  current = loadIssue(project, session, issue.id);
  assert.equal((current.items ?? []).some((row: any) => row.fallback === true), false,
    "writing the asks items replaces the fallback row");
  assert.deepEqual((current.items ?? []).map((row: any) => row.ask), [JOB1, JOB2, JOB3]);
  assert.equal(current.state, "open");

  result = markAskRow(project, session, issue.id, { item: JOB2, status: "done", proof: "y" });
  assert.equal(result.closed, false);
  assert.equal(result.fallbackPending, false);
  result = markAskRow(project, session, issue.id, { item: JOB3, status: "done", proof: "z" });
  assert.equal(result.closed, true);
  assert.equal(loadIssue(project, session, issue.id).state, "closed");
});

test("Q1 tool answer says the request still has to be split until asks items are written", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-tool-split";
  const host = await createHost(project, session);
  try {
    await host.emit("input", { source: "interactive", text: PROMPT });
    const tool = host.tools.get("workforce_done");
    assert.ok(tool);
    const done = await tool.execute("q1-done", { item: JOB1, status: "done", proof: "x" },
      undefined, undefined, host.ctx);
    assert.equal(done.isError, undefined);
    assert.match(done.content[0].text, /still has to be split/i);
    assert.equal(done.details.fallbackPending, true);
    assert.equal(done.details.closed, false);
    const issue = loadIssue(project, session, "i1");
    assert.equal(issue.state, "open");
    assertFallbackOpen(issue);

    // The turn still loops on the unsplit prompt instead of stopping.
    const event = turnEnd("Finished job one.");
    const result = await host.emit("turn_end", event);
    assert.equal(result?.continue, true, "the prompt fallback keeps the work-list loop alive");
    const entries = result?.entries ?? event.entries ?? [];
    const loop = entries.find((entry: any) => entry?.type === "custom_message" &&
      entry.customType === "workforce-loop");
    assert.match(String(loop?.content ?? ""), /Your earlier request has not been started/);

    const path = asksPath(project, session);
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.items = [
      { ask: JOB1, status: "done" },
      { ask: JOB2, status: "open" },
      { ask: JOB3, status: "open" },
    ];
    writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
    await host.emit("tool_execution_end", {
      toolName: "write", toolCallId: "q1-write", isError: false,
      args: { path, file_path: path }, result: {},
    });

    const second = await tool.execute("q1-done-2", { item: JOB2, status: "done", proof: "y" },
      undefined, undefined, host.ctx);
    assert.doesNotMatch(second.content[0].text, /still has to be split/i);
    const third = await tool.execute("q1-done-3", { item: JOB3, status: "done", proof: "z" },
      undefined, undefined, host.ctx);
    assert.match(third.content[0].text, /Issue i1 closed\./);
    assert.doesNotMatch(third.content[0].text, /still has to be split/i);
    assert.equal(loadIssue(project, session, "i1").state, "closed");
  } finally {
    await host.shutdown();
  }
});

test("Q1 settling the fallback row itself with done, answered or dropped closes the issue", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  for (const status of ["done", "answered", "dropped"]) {
    const session = "ses-settle-" + status;
    const { issue } = createIssue(project, session, PROMPT);
    const result = markAskRow(project, session, issue.id, { item: PROMPT, status, proof: "settled" });
    assert.equal(result.location, "items", status + " targets the fallback row itself");
    assert.equal(result.closed, true, status + " closes the issue");
    assert.equal(result.fallbackPending, false, status + " leaves no fallback row");
    const current = loadIssue(project, session, issue.id);
    assert.equal(current.state, "closed");
    assert.equal((current.items ?? []).some((row: any) => row.fallback === true), false);
    assert.ok((current.items ?? []).some((row: any) => row.ask === PROMPT && row.status === status));
  }
});

test("Q1 closeWithGate keeps an unsplit prompt open even when only an added row is done", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const session = "ses-gate";
  const { issue } = createIssue(project, session, PROMPT);
  markAskRow(project, session, issue.id, { item: JOB1, status: "done", proof: "x" });
  const splitFile = JSON.parse(readFileSync(asksPath(project, session), "utf8"));
  splitFile.items = [...splitFile.items, { ask: JOB1, status: "done", proof: "x" }];
  writeOwnedJsonAdopting(project, asksPath(project, session), splitFile, "test:dropped-jobs");
  assert.equal(closeWithGate(project, session, issue.id, "gate/ses-gate.i1.jsonl#g-1"), 1);
  let current = loadIssue(project, session, issue.id);
  assert.equal(current.state, "open", "gate evidence on one row must not close the unsplit issue");
  assertFallbackOpen(current);
  assert.equal(loadAskFile(project, session, issue.id).items.some((row: any) =>
    row.fallback === true && row.status === "open"), true, "the asks file keeps the fallback");

  // Even if the asks file lost the fallback row, the issue's fallback is restored before closing.
  const other = createIssue(project, session, PROMPT);
  const file = JSON.parse(readFileSync(other.asksPath, "utf8"));
  file.items = [{ ask: JOB1, status: "done", proof: "x" }];
  writeOwnedJsonAdopting(project, other.asksPath, file, "test:dropped-jobs");
  assert.equal(closeWithGate(project, session, other.issue.id, "gate/ses-gate.i2.jsonl#g-2"), 1);
  current = loadIssue(project, session, other.issue.id);
  assert.equal(current.state, "open");
  assertFallbackOpen(current);
});

test("Q1 missing asks file and queue write both keep the fallback row", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const session = "ses-missing-file";
  const { issue } = createIssue(project, session, PROMPT);
  rmSync(asksPath(project, session), { force: true });
  assert.equal(existsSync(asksPath(project, session)), false);
  let result = markAskRow(project, session, issue.id, { item: JOB1, status: "open" });
  assert.equal(result.location, "added");
  assert.equal(result.fallbackPending, true);
  let current = loadIssue(project, session, issue.id);
  assertFallbackOpen(current);
  assert.ok((current.items ?? []).some((row: any) => row.ask === JOB1 && !row.fallback));

  // Queue file rewrites and later absorbs must not erase the preserved fallback.
  writeQueueFile(project, session, issue.id);
  absorbAllSessionChecklists(project, session);
  current = loadIssue(project, session, issue.id);
  assertFallbackOpen(current);
  assert.ok((current.items ?? []).some((row: any) => row.ask === JOB1 && !row.fallback));
  const rows = queueForSession(project, session, issue.id).rows;
  const fallbackRow = rows.find((row: any) => row.ask === PROMPT || /Three jobs: 1\)/.test(row.ask));
  assert.ok(fallbackRow, "the fallback row stays in the queue");
  assert.equal(fallbackRow.status, "open", "the queue shows the fallback as open, not tracked");
});
