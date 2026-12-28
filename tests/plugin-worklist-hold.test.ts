// W8 point 3: a user hold in the full prompt ("do only the first ... then stop",
// "keep the second open until I write again") and status "waiting: user" stop the
// loop, plan order, queue and reminder from starting held rows until the next
// message of the user.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASKS_RULES, promptHoldSpec, promptHoldsRow, reminderLine } from "../pwf/plugin/checklist.ts";
import { absorbSessionChecklist, createIssue, loadAskFile, loadIssue, loadLatestWork, loadSessionIssues, markAskRow, queueForSession } from "../pwf/plugin/issues.ts";
import { WAITING, workable } from "../pwf/plugin/queue.ts";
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
  const root = mkdtempSync(join(tmpdir(), "pwf-worklist-hold-"));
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

function loopText(result: any, event: any): string {
  return String(customEntries(result, event)
    .find((entry: any) => entry.customType === "workforce-loop")?.content ?? "");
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

const HOLD_SENTENCE = "If the user asked to hold this, mark it waiting: user and stop.";
const JOB1 = "Add multiplication to parse in calc.py";
const JOB2 = "Add a unittest file for calc under tests/";
const HOLD_PROMPT =
  "Two jobs: 1) Add multiplication to parse in calc.py. " +
  "2) Add a unittest file for calc under tests/. " +
  "Do only the first one now and then stop. " +
  "Keep the second one open on your list until I write again.";

test("model hold text names waiting: user and both loop texts carry the hold instruction", () => {
  assert.match(ASKS_RULES, /waiting: user/);
  assert.match(ASKS_RULES, /skipped until the next message of the user/);
  assert.match(ASKS_RULES, /"waiting".*"waitingOn".*spawn id/);
  const plan = shouldContinue({ issue: { items: [{ ask: JOB1, status: "open" }] }, reply: "" });
  assert.equal(plan.phase, "plan");
  assert.ok(plan.reason!.includes(HOLD_SENTENCE));
  const work = shouldContinue({ issue: { items: [{ ask: JOB1, status: "open" }] }, reply: "", planned: JOB1 });
  assert.equal(work.phase, "work");
  assert.ok(work.reason!.includes(HOLD_SENTENCE));
});

test("full-prompt hold detection follows rephrased examples and leaves ordinary multi-step prompts alone", () => {
  const held = (prompt: string, count = 3) => {
    const spec = promptHoldSpec(prompt);
    return Array.from({ length: count }, (_, index) => promptHoldsRow(spec, index, count));
  };
  assert.deepEqual(held(HOLD_PROMPT), [false, true, true]);
  assert.deepEqual(held("Only do job one; leave the second open until I say go."), [false, true, false]);
  assert.deepEqual(held("Do the first job now, wait for me before the second."), [false, true, false]);
  assert.deepEqual(held("Do job one now and not job two yet."), [false, true, false]);
  assert.deepEqual(held("Do the first job now. Leave the rest open until I answer."), [false, true, true]);
  assert.deepEqual(held("Do the first one now and then stop."), [false, true, true]);
  assert.deepEqual(held("Wait for me."), [true, true, true]);
  assert.deepEqual(held("Two jobs: 1) first job. 2) second job. Do both."), [false, false, false]);
  assert.deepEqual(held("Fix the not yet implemented parser and its tests."), [false, false, false]);
});

test("waiting: user and waitingOn user rows are held in the queue, plan order, workforce_done and reminders", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-hold-status";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Two jobs with enough words to use the checklist: first and second." });
  const issueId = loadLatestWork(project, session)!.issue.id;
  await writeChecklist(host, project, session, issueId, [
    { ask: JOB1, status: "open" },
    { ask: JOB2, status: "waiting", waitingOn: "user" },
  ], "c-wait-state");
  const issue = loadIssue(project, session, issueId);
  const second = issue.items.find((item: any) => item.ask === JOB2)!;
  assert.equal(second.status, "waiting: user", "waitingOn user canonicalizes to waiting: user");
  assert.equal(second.waitingOn, undefined);
  assert.equal(loadAskFile(project, session, issueId).items.find((item: any) => item.ask === JOB2)?.status,
    "waiting: user", "the asks file carries the same status");

  const rows = queueForSession(project, session, issueId).rows;
  const heldRow = rows.find((row: any) => row.ask === JOB2)!;
  assert.equal(heldRow.status, "waiting: user");
  assert.equal(heldRow.label, "waiting: user");
  assert.equal(heldRow.rank, WAITING, "a user-held row holds the waiting rank");
  assert.deepEqual(workable(rows, { current: issueId, prompt: "Ready.", passed: [], running: false, wrote: true })
    .map((row: any) => row.ask), [JOB1], "only the first row is workable");
  assert.equal(loadIssue(project, session, issueId).items.find((item: any) => item.ask === JOB2)?.status,
    "waiting: user");

  // The workforce_done tool accepts the exact status string end to end.
  const marked = await host.tools.get("workforce_done").execute("c-mark-hold",
    { item: JOB2, status: "waiting: user" }, undefined, undefined, host.ctx);
  assert.equal(marked.isError, undefined);
  assert.equal(marked.details.status, "waiting: user");
  assert.equal(loadIssue(project, session, issueId).items.find((item: any) => item.ask === JOB2)?.status,
    "waiting: user");

  // A hold on a fallback row suppresses the lifecycle reminder too.
  const due = (status: string) => ({
    sessionID: session,
    issues: [{ id: "i1", state: "open", reminder: "due", items: [{ ask: "held prompt", status, fallback: true }] }],
  });
  assert.equal(reminderLine(due("waiting: user")), "", "held fallback row is skipped by the reminder");
  assert.match(reminderLine(due("open")), /No status was written for i1:/);

  // The next user message opens the row again (and removes waitingOn user).
  const explicit = createIssue(project, session, "A separate held request with enough words.");
  const explicitRow = markAskRow(project, session, explicit.issue.id, {
    item: "Do the held follow up later", status: "waiting: user",
  });
  assert.equal(explicitRow.status, "waiting: user");
  const rawPath = explicit.asksPath;
  const raw = JSON.parse(readFileSync(rawPath, "utf8"));
  raw.items = [{ ask: "Do the held follow up later", status: "waiting", waitingOn: "user" }];
  writeFileSync(rawPath, JSON.stringify(raw, null, 2) + "\n");
  absorbSessionChecklist(project, session, explicit.issue.id);
  assert.equal(loadIssue(project, session, explicit.issue.id).items[0].status, "waiting: user");
  await host.emit("input", { source: "interactive", text: "Something else entirely with enough words." });
  const released = loadIssue(project, session, explicit.issue.id).items[0];
  assert.equal(released.status, "open", "next user message frees the held row");
  assert.equal(released.waitingOn, undefined);
  assert.equal(loadIssue(project, session, issueId).items.find((item: any) => item.ask === JOB2)?.status,
    "open", "the earlier held row is freed by the next user message");
  await host.shutdown();
});

test("the exact hold prompt finishes the first job, leaves the second waiting, then works it after go on", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-hold-prompt";
  const host = await createHost(project, session);
  try {
    const calc = join(project, "calc.py");
    const testFile = join(project, "tests", "test_calc.py");
    writeFileSync(calc, "def parse():\n    return 1\n");
    await host.emit("input", { source: "interactive", text: HOLD_PROMPT });
    const issueId = loadLatestWork(project, session)!.issue.id;
    assert.equal(loadIssue(project, session, issueId).askFull, HOLD_PROMPT,
      "the issue record carries the full prompt for the hold check");
    await writeChecklist(host, project, session, issueId, [
      { ask: JOB1, status: "open" },
      { ask: JOB2, status: "open" },
    ], "c-open");
    const afterWrite = loadIssue(project, session, issueId);
    assert.equal(afterWrite.items.find((item: any) => item.ask === JOB2)?.status, "waiting: user",
      "the held row is marked waiting: user from the full prompt");
    const queue = queueForSession(project, session, issueId).rows;
    assert.equal(queue.find((row: any) => row.ask === JOB2)?.status, "waiting: user");
    assert.deepEqual(workable(queue, { current: issueId, prompt: HOLD_PROMPT, passed: [], running: false, wrote: true })
      .map((row: any) => row.ask), [JOB1], "the held second row is not workable");

    // Plan turn names only the first job.
    const planEvent = turnEnd("## First job\nPlan: " + JOB1 + ".\n## Second job\nHeld until you write.");
    const plan = await host.emit("turn_end", planEvent);
    assert.equal(plan?.continue, true);
    const planText = loopText(plan, planEvent);
    assert.match(planText, /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.ok(planText.includes(JOB1));
    assert.equal(planText.includes(JOB2), false, "the plan does not name or order the held row");
    assert.ok(planText.includes(HOLD_SENTENCE));

    // Work turn orders only the first job.
    const workEvent = turnEnd("## First job\nPlan: " + JOB1 + " and do it.\n## Second job\nHeld.");
    const work = await host.emit("turn_end", workEvent);
    assert.equal(work?.continue, true);
    const workText = loopText(work, workEvent);
    assert.match(workText, /The ask you planned is:/);
    assert.ok(workText.includes(JOB1));
    assert.equal(workText.includes(JOB2), false, "the work order does not start the held row");
    assert.ok(workText.includes(HOLD_SENTENCE));

    // Finish the first job; the loop stops and never plans the held second job.
    writeFileSync(calc, "def parse():\n    return 1\n\ndef mul(a, b):\n    return a * b\n");
    await writeChecklist(host, project, session, issueId, [
      { ask: JOB1, status: "done", proof: "calc.py mul added" },
      { ask: JOB2, status: "open" },
    ], "c-first-done");
    const doneEvent = turnEnd("## First job\nDone.\n## Second job\nOpen on your list.");
    const done = await host.emit("turn_end", doneEvent);
    assert.notEqual(done?.continue, true, "the loop stops instead of planning the held row");
    assert.equal(loopText(done, doneEvent), "");
    assert.equal(existsSync(testFile), false, "the second job is untouched");
    assert.match(readFileSync(calc, "utf8"), /def mul/);
    const held = loadIssue(project, session, issueId).items.find((item: any) => item.ask === JOB2)!;
    assert.equal(held.status, "waiting: user");
    assert.deepEqual(queueForSession(project, session, issueId).rows
      .filter((row: any) => workable([row], { current: issueId, prompt: "Ready.", passed: [],
        running: false, wrote: true }).length > 0), []);

    // The user writes again: the row is freed and the loop can work it.
    await host.emit("input", { source: "interactive", text: "go on" });
    assert.equal(loadSessionIssues(project, session).length, 1,
      "\"go on\" frees the held row instead of opening a new ask");
    const freed = loadIssue(project, session, issueId).items.find((item: any) => item.ask === JOB2)!;
    assert.equal(freed.status, "open");
    assert.equal(freed.waitingOn, undefined);
    assert.equal(loadAskFile(project, session, issueId).items
      .find((item: any) => item.ask === JOB2)?.status, "open");

    const plan2Event = turnEnd("## First job\nDone.\n## Second job\nPlan: " + JOB2 + ".");
    const plan2 = await host.emit("turn_end", plan2Event);
    assert.equal(plan2?.continue, true);
    const plan2Text = loopText(plan2, plan2Event);
    assert.match(plan2Text, /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.ok(plan2Text.includes(JOB2), "the released second job is now planned");
    assert.equal(plan2Text.includes(JOB1), false, "the finished first job is not planned again");

    const work2Event = turnEnd("## First job\nDone.\n## Second job\nPlan: " + JOB2 + " and do it.");
    const work2 = await host.emit("turn_end", work2Event);
    assert.equal(work2?.continue, true);
    assert.ok(loopText(work2, work2Event).includes(JOB2));

    mkdirSync(join(project, "tests"), { recursive: true });
    writeFileSync(testFile, "import calc\n\ndef test_mul():\n    assert calc.mul(2, 3) == 6\n");
    const secondDone = await host.tools.get("workforce_done").execute("c-second-done",
      { item: JOB2, status: "done", proof: "tests/test_calc.py passes" }, undefined, undefined, host.ctx);
    assert.equal(secondDone.isError, undefined);
    const finalEvent = turnEnd("## First job\nDone.\n## Second job\nDone.");
    const finalResult = await host.emit("turn_end", finalEvent);
    assert.notEqual(finalResult?.continue, true);
    const closed = loadIssue(project, session, issueId);
    assert.equal(closed.items.find((item: any) => item.ask === JOB1)?.status, "done");
    assert.equal(closed.items.find((item: any) => item.ask === JOB2)?.status, "done");
  } finally {
    await host.shutdown();
  }
});
