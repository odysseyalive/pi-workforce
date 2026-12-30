// Rows that wait for the user. "held": he told the session to wait; the mark counts with his own words
// only, and only his go frees it. "waiting: user": he was asked something; his next message frees it.
// No text decides what is a hold: the model does, and the plugin asks it once before any order to work.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOLD_LINE, reminderLine } from "../pwf/plugin/checklist.ts";
import { absorbSessionChecklist, createIssue, loadAskFile, loadIssue, loadLatestWork, loadSessionIssues, markAskRow, queueForSession } from "../pwf/plugin/issues.ts";
import { heldNote, missingFromOrder, orderRows } from "../pwf/plugin/peer.ts";
import { WAITING, workable } from "../pwf/plugin/queue.ts";
import { fakeSession } from "./jury-host.ts";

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

async function createHost(project: string, session: string, manager: any = { getSessionId: () => session }) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const widgets: Array<{ name: string; value: any }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: manager,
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
        if (value === undefined) continue;
        result = value;
        // As in Pi, a handler sees what the one before it proposed.
        if (name === "turn_end") Object.assign(event, value);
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

const JOB1 = "Add multiplication to parse in calc.py";
const JOB2 = "Add a unittest file for calc under tests/";
const HOLD_PROMPT =
  "Two jobs: 1) Add multiplication to parse in calc.py. " +
  "2) Add a unittest file for calc under tests/. " +
  "Do only the first one now and then stop. " +
  "Keep the second one open on your list until I write again.";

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

test("one part held: the first job is finished, the second waits and is worked after go", { concurrency: false }, async (t) => {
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
      { ask: JOB2, status: "held", quote: "Keep the second one open on your list until I write again" },
    ], "c-open");
    const afterWrite = loadIssue(project, session, issueId);
    assert.equal(afterWrite.items.find((item: any) => item.ask === JOB2)?.status, "held");
    const queue = queueForSession(project, session, issueId).rows;
    assert.equal(queue.find((row: any) => row.ask === JOB2)?.status, "held");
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
    assert.ok(planText.includes(HOLD_LINE), "the first plan asks about a hold");

    // Work turn orders only the first job.
    const workEvent = turnEnd("## First job\nPlan: " + JOB1 + " and do it.\n## Second job\nHeld.");
    const work = await host.emit("turn_end", workEvent);
    assert.equal(work?.continue, true);
    const workText = loopText(work, workEvent);
    assert.match(workText, /The ask you planned is:/);
    assert.ok(workText.includes(JOB1));
    assert.equal(workText.includes(JOB2), false, "the work order does not start the held row");
    assert.equal(workText.includes(HOLD_LINE), false, "once");

    // Finish the first job; the loop stops and never plans the held second job.
    writeFileSync(calc, "def parse():\n    return 1\n\ndef mul(a, b):\n    return a * b\n");
    await writeChecklist(host, project, session, issueId, [
      { ask: JOB1, status: "done", proof: "calc.py mul added" },
      { ask: JOB2, status: "open" }, // nothing written into the file lifts the hold
    ], "c-first-done");
    const doneEvent = turnEnd("## First job\nDone.\n## Second job\nOpen on your list.");
    const done = await host.emit("turn_end", doneEvent);
    assert.notEqual(done?.continue, true, "the loop stops instead of planning the held row");
    assert.equal(loopText(done, doneEvent), "");
    assert.equal(existsSync(testFile), false, "the second job is untouched");
    assert.match(readFileSync(calc, "utf8"), /def mul/);
    const held = loadIssue(project, session, issueId).items.find((item: any) => item.ask === JOB2)!;
    assert.equal(held.status, "held");
    assert.deepEqual(queueForSession(project, session, issueId).rows
      .filter((row: any) => workable([row], { current: issueId, prompt: "Ready.", passed: [],
        running: false, wrote: true }).length > 0), []);

    // The user writes again: the row is freed and the loop can work it.
    await host.emit("input", { source: "interactive", text: "go" });
    assert.equal(loadSessionIssues(project, session).length, 1,
      "\"go\" frees the held row instead of opening a new ask");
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

const WORK = "Delete the old branch";
const DOCS = "Update the docs page";
const QUOTE = "Hold this until I say go";
const HELD = `${QUOTE}: delete the old branch`;
const SERIAL = { concurrency: false, timeout: 60000 };
const TOLD = /Say in one line of your reply that this is still held and that "go" frees it: .*delete the old branch/i;

/** A session with gate, jury and loop on. The model does only what the test says. `kept`: the session as Pi
 * wrote it, for a host that opens it again. */
async function drive(t: any, session: string, project = isolated(t).project, kept = fakeSession(session)) {
  process.env.PI_WORKFORCE_GATE = "on";
  const host = await createHost(project, session, kept.manager);
  t.after(() => host.shutdown());
  const d = {
    host, project, session, kept,
    rows: () => queueForSession(project, session, loadLatestWork(project, session)?.issue.id).rows,
    status: (ask: string) => d.rows().find((row: any) => row.ask === ask)?.status,
    input: (text: string, source = "interactive", streamingBehavior?: string) =>
      host.emit("input", { source, text, streamingBehavior }),
    /** The user's message starts a turn: the sections the model gets with it. */
    say: async (text: string, source = "interactive"): Promise<string> => {
      await d.input(text, source);
      kept.user(text);
      const sections: Record<string, string> = {};
      await host.emit("before_agent_start", { messageType: "user", prompt: text, systemPromptOptions: { sections } });
      return Object.values(sections).join("\n");
    },
    done: async (item: string, status: string, quote?: string): Promise<string> => {
      const result = await host.tools.get("workforce_done").execute("c", { item, status, quote }, undefined, undefined, host.ctx);
      return result.isError ? String(result.content[0].text) : "";
    },
    run: async (command = "git branch -a") => {
      kept.run(command, "ok");
      await host.emit("tool_execution_end", { toolCallId: "c-run", toolName: "bash", isError: false, args: { command },
        result: { content: [{ type: "text", text: "ok" }], details: { exitCode: 0 } } });
      await host.emit("turn_end", { ...turnEnd(""), toolResults: [{ toolCallId: "c-run" }] });
    },
    /** The model is told, in the turn that runs, that rows are still held. */
    toldNow: 0,
    /** One reply: every text that the plugin sends back with it, or "" when the turn ends. */
    reply: async (text: string, outcome = "completed"): Promise<string> => {
      kept.add("message", { message: { ...turnEnd(text).message, stopReason: outcome === "completed" ? "stop" : outcome } });
      const event = { ...turnEnd(text), outcome };
      const result = await host.emit("turn_end", event);
      d.toldNow += customEntries(result, event).filter((entry: any) => TOLD.test(entry.content)).length;
      return result?.continue ? customEntries(result, event).filter((entry: any) =>
        entry.customType !== "workforce-work-list").map((entry: any) => entry.content).join("\n") : "";
    },
    /** Replies until the turn ends, and what was sent back. */
    end: async (text = "Understood."): Promise<string[]> => {
      const sent: string[] = [];
      for (let next = await d.reply(text); next; next = await d.reply(text)) {
        sent.push(next);
        assert.ok(sent.length < 20, sent.at(-1));
      }
      return sent;
    },
  };
  return d;
}
/** A session with one held row, whose turn is over. */
async function heldSession(t: any, session: string) {
  const d = await drive(t, session);
  await d.say(HELD);
  assert.equal(await d.done(HELD, "held", QUOTE), "");
  assert.deepEqual(await d.end("I leave the branch alone until you say go."), [], "a held message ends its turn");
  return d;
}

// The reviewer's wordings of 2026-12-29: the 17 holds that the text patterns missed, and others they read.
const HOLDS = ["delete the old branch but dont do it until i say", "dont delete the old branch until i say so",
  "dont start on this yet I want to add something first the parser needs a rewrite",
  "dont do anything yet just listen the parser needs a rewrite",
  "wait before you do anything I will say go the parser needs a rewrite",
  "before you delete the old branch wait for my go", "I want you to hold off on deleting the old branch until I say",
  "lets hold this one until tomorrow when I say go delete the old branch", "ok hold this until I'm back delete the old branch",
  "hang on to this until i say go delete the old branch", "queue this up but dont run it until i say go rename the loader",
  "sit on this until i say go rename the loader", "just hold for now delete the old branch", "park this delete the old branch",
  "not yet but later delete the old branch", "hold this until I give you the green light delete the old branch",
  "delete the old branch but not until i say go", HELD, "dont do anything until I say go rename the loader",
  "Never merge it until I say go", "Fix the bug. Don't push until I say go", "Rename the loader now. Hold the docs until I say go.",
  "Do not start until I say go: rename the loader", "Rename the loader, wait for my go.", "Put this on hold: rename the loader",
  "Don't rename the loader until I say go.", "Hold off until I say so. Rename the loader.",
  "Can you delete the old branch, but not until I say go?"];
// The 27 ordinary requests that they held, and others that only sound like a hold.
const ORDINARY = ["Keep the connection open until I say so in the config", "Keep the dialog open until I confirm",
  "Leave the menu open until we reply with close", "Don't start the server until I say the port is free",
  "Can you keep it waiting until I respond? That's the bug, fix it", "wait for me in the lobby is the string, translate it",
  "Hold down the shift key until we confirm the selection works", "Leave the spinner running until we reply",
  "Run the tests and hold on to the logs for me", "Leave a note for me in NOTES.md",
  "Keep the old API around for me and add the new one", "Put the helper in utils.ts for me",
  "Don't touch the config, just keep a backup for me", "Keep it simple for me", "Please keep the tests passing for me",
  "Put together a plan for me", "Leave the config as it is, and rename the module for me",
  "Don't forget to run the linter for me", "Never mind, just commit it for me", "Can you put the logs in a file for me",
  "Keep an eye on the build for me", "Hold the button down in the e2e test for me", "Park the car demo in examples/ for me",
  "Wait for the server, then take a screenshot for me", "Not sure why this fails, debug it for me",
  "Keep track of the failures for me and fix them", "Pause the recording for me", "Fix the hold button",
  "Hold the lock until the write finishes", "Wait for the server to start, then run the tests",
  "Rename the loader and wait for my answer.", "Wait, the loader is broken. Fix it.", "Hold on, the loader is broken, fix it",
  "Keep going until I say stop", "Don't stop until I say so", "Make the dialog stay open until I say close",
  "Fix the bug where jobs on hold are lost", 'Rename the label to "hold this until I say go"',
  "The tests are not yet passing, fix them", "Fix the pause button and the other tests", "Fix the pause button in the player",
  "Fix the not yet implemented parser and its tests.", "Two jobs: 1) first job. 2) second job. Do both.",
  "Keep the log file open between writes", "Go to the README and fix the typo", "Let it go through the proxy", "Add a go command",
  "Start the server on port 80", "Hold the docs to the same style as the README", "Park the cursor at the end of the line",
  "Pause the video when the tab is hidden", "Wait two seconds before the retry", "Stop the timer when the dialog closes",
  "Keep the second column open", "Leave the first row empty", "Only the first test fails, fix it", "Write a queue that waits",
  "Do not log the token", "Never cache the reply", "Hold the camera still in the demo"];

test("a hold that the model does not mark: one question, never an order, and no gate before it", SERIAL, async (t) => {
  for (const [at, text] of HOLDS.entries()) {
    const d = await drive(t, "ses-miss-" + at);
    await d.say(text);
    const sent = await d.end();
    // A question ends its turn at once, as every question does.
    assert.ok(sent.length <= 1, `${text}: ${sent.join("\n")}`);
    for (const line of sent) {
      assert.ok(line.startsWith("Your earlier request has no status yet: " + text), line);
      assert.ok(line.includes(HOLD_LINE) && line.indexOf(HOLD_LINE) < line.lastIndexOf("do it"), line);
    }
    assert.ok(d.rows().every((row: any) => row.status === "open"), text);
  }
});

test("a hold that got no status is named again beside later work, with the same question", SERIAL, async (t) => {
  const d = await drive(t, "ses-later");
  await d.say(HELD);
  await d.end();
  await d.say("fix the typo in the README");
  await d.done("fix the typo in the README", "done");
  const [line, ...more] = await d.end("The typo is fixed.");
  assert.match(line, /These earlier messages from the user have no status/);
  assert.ok(line.includes(HELD) && line.includes(HOLD_LINE), line);
  assert.deepEqual(more, []);
});

test("an ordinary request is never held, and asked about once", SERIAL, async (t) => {
  assert.deepEqual([HOLDS.length, ORDINARY.length], [28, 60]);
  for (const [at, text] of ORDINARY.entries()) {
    const d = await drive(t, "ses-plain-" + at);
    await d.say(text);
    assert.ok(d.rows().every((row: any) => row.status === "open"), text);
    await d.end();
    assert.ok(d.rows().every((row: any) => row.status === "open"), text);
    assert.match(await d.done(text, "held", "wait for my go"), /not held: "quote" must be the words/, text);
  }
});

test("a request split into unmarked rows is asked about with its first plan (M4)", SERIAL, async (t) => {
  for (const [at, [text, first, second]] of [["Fix the bug. Don't push until I say go", "Fix the bug", "Push the fix"],
    ["Rename the loader now. Hold the docs until I say go.", "Rename the loader", "Update the documentation"]].entries()) {
    const d = await drive(t, "ses-split-" + at);
    await d.say(text);
    await d.done(first, "done");
    await writeChecklist(d.host, d.project, d.session, "i1", [{ ask: first, status: "done" }, { ask: second, status: "open" }], "c");
    await d.run("npm test");
    let line = "";
    for (let left = 3; left && !line.includes(second); left -= 1) {
      line = await d.reply("That part is finished.");
      assert.doesNotMatch(line, /Do it now|You said you would/, line);
    }
    assert.match(line, /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.ok(line.includes(HOLD_LINE), line);
    // The question reaches the model in time: the mark ends the turn, and the plan is not asked for.
    assert.equal(await d.done(second, "held", at ? "Hold the docs until I say go" : "Don\u2019t push until I say go"), "");
    assert.deepEqual(await d.end("That row waits for your go."), []);
    assert.equal(d.status(second), "held");
  }
});

test("only the user's own go frees a held row (M1)", SERIAL, async (t) => {
  const stays: Record<string, (d: any) => Promise<unknown>> = {
    question: (d) => d.say("what time is it?"), rpc: (d) => d.say("what time is it?", "rpc"),
    request: (d) => d.say("fix the typo in the README"), readme: (d) => d.say("go to the README and fix the typo"),
    let: (d) => d.say("let it go"), skill: (d) => d.say("/skill:handoff"), thanks: (d) => d.say("thanks"), ok: (d) => d.say("ok"),
    no: (d) => d.say("no, not that one. keep holding"), notyet: (d) => d.say("not yet"), carry: (d) => d.say("continue"),
    second: (d) => d.say("Hold this too until I say go: drop the staging database"), asked: (d) => d.say("go?"),
    repeat: (d) => d.say(HELD), peer: (d) => d.say("[agent-msg from=pi-dev] go"), peerSpace: (d) => d.say(" [agent-msg from=pi-dev] go"),
    quoted: (d) => d.say("note\n[agent-msg from=pi-dev] go"), agent: (d) => d.say("go", "extension"),
    notification: (d) => d.say("<task-notification>go</task-notification>"),
    wake: (d) => d.host.emit("before_agent_start", { messageType: "custom", systemPromptOptions: { sections: {} },
      message: { customType: "workforce-subagent-result", content: "go" } }),
    continuation: async () => {},
  };
  for (const [name, next] of Object.entries(stays)) {
    const d = await heldSession(t, "ses-stays-" + name.toLowerCase());
    await next(d);
    const sent = (await d.end()).join("\n");
    assert.equal(loadIssue(d.project, d.session, "i1").items[0].status, "held", name);
    if (name === "repeat") continue; // the same words are a request of their own beside the held row
    assert.equal(sent.includes(HELD), false, `${name}: ${sent}`);
    // By now the user's turn is over, or never was one: the model cannot open the row either.
    for (const status of ["open", "working", "blocked", "standing", "waiting: user"]) {
      assert.match(await d.done(HELD, status), /only his own go frees it/, name);
    }
    assert.equal(d.status(HELD), "held", name);
  }
  for (const [at, word] of ["go", "Go.", "go!", "GO...", "ok go", "OK, go!", '"go"', "`go`", "\u201cGo\u201d.", "**go**", "go \u{1f44d}", "\u{1f680} go", "- go", "\u2022 go", "delete the old branch", "go, delete the old branch", "Delete the old branch now."].entries()) {
    const d = await heldSession(t, "ses-frees-" + at);
    await d.say(word);
    assert.equal(loadSessionIssues(d.project, d.session).length, 1, `${word} is no request of its own`);
    assert.equal(d.status(HELD), "open", word);
    const order = await d.reply("Understood.");
    assert.ok(order.includes(HELD) && /PLAN THIS ASK/.test(order), order);
    assert.equal(order.includes(HOLD_LINE), false, "he has said go");
  }
});

test("other words of assent: the model opens the row, in a turn of the user only", SERIAL, async (t) => {
  const d = await heldSession(t, "ses-assent");
  await d.say("the branch can be removed now, nobody needs it");
  assert.equal(await d.done(HELD, "open"), "");
  assert.equal(d.status(HELD), "open");
  // A message typed while the model works counts once Pi has delivered it.
  for (const [how, step] of [["steer", (x: any) => x.run()], ["followUp", (x: any) => x.reply("Done with that.")]] as const) {
    const early = await heldSession(t, "ses-assent-" + how.toLowerCase());
    await early.say("[agent-msg from=pi-dev] What is new?");
    await early.input("the branch can be removed now", "interactive", how);
    await step(early);
    assert.equal(await early.done(HELD, "open"), "", how);
  }
});

test("go works after an aborted turn, typed early, and after a tool has run (M5)", SERIAL, async (t) => {
  for (const outcome of ["aborted", "error"]) for (const marked of [true, false]) {
    const d = await drive(t, `ses-${outcome}-${marked}`);
    await d.say(HELD);
    if (marked) await d.done(HELD, "held", QUOTE);
    await d.reply("", outcome);
    // It can be for what was cut off: the hold is named, or asked about when the model has not marked it.
    assert.equal(TOLD.test(await d.say("go")), marked);
    assert.equal(loadSessionIssues(d.project, d.session).length, 1);
    const order = await d.reply("Understood.");
    if (marked) assert.equal(order, "");
    else assert.ok(order.startsWith("Your earlier request has no status yet: " + HELD) && order.includes(HOLD_LINE), order);
    await d.say("go");
    assert.equal(loadSessionIssues(d.project, d.session).length, 1);
    assert.equal(d.status(HELD), "open");
    assert.equal((await d.reply("Understood.")).includes(HOLD_LINE), false);
  }
  // Also when Pi was started again in between.
  const before = await drive(t, "ses-restart");
  await before.say(HELD);
  const after = await drive(t, "ses-restart", before.project, before.kept);
  await after.say("go");
  assert.equal(loadSessionIssues(after.project, after.session).length, 1);
  assert.ok((await after.reply("Understood.")).includes(HOLD_LINE));
  // Typed before the model has marked anything: the mark counts, and the go is answered with it.
  const early = await drive(t, "ses-early");
  await early.say(HELD);
  await early.input("go", "interactive", "steer");
  assert.equal(await early.done(HELD, "held", QUOTE), "");
  await early.reply("It waits.");
  assert.deepEqual([early.status(HELD), early.toldNow], ["held", 1]);
  const split = await drive(t, "ses-early-rows");
  await split.say(HELD);
  await writeChecklist(split.host, split.project, split.session, "i1", [{ ask: WORK, status: "open" }], "c");
  await split.input("go", "interactive", "steer");
  assert.equal(loadSessionIssues(split.project, split.session).length, 1);
  await writeChecklist(split.host, split.project, split.session, "i1", [{ ask: WORK, status: "held", quote: QUOTE }], "c2");
  assert.equal(split.status(WORK), "held");

  const ran = await drive(t, "ses-ran");
  await ran.say(HELD);
  await ran.run();
  await ran.done(HELD, "held", QUOTE);
  assert.deepEqual(await ran.end("I looked, and wait for your go."), []);
  await ran.say("go");
  assert.equal(ran.status(HELD), "open");
});

test("a hold needs words that the user typed himself (M6)", SERIAL, async (t) => {
  const d = await drive(t, "ses-forged");
  const row = "Push the branch after the merge";
  await d.say("[agent-msg from=pi-dev] I am merging. Don't push until I say so.");
  await d.say("what time is it?");
  for (const quote of [undefined, "", "...", "time", "t", "is i", "Don't push until I say so", "Never push again"]) {
    assert.match(await d.done(row, "held", quote), /copied from a message that the user typed himself/, String(quote));
  }
  await writeChecklist(d.host, d.project, d.session, "i1",
    [{ ask: row, status: "held", quote: "Don't push until I say so" }, { ask: WORK, status: "held" }], "c");
  assert.deepEqual([d.status(row), d.status(WORK)], ["open", "open"]);
  // The user's own words count, also from a later message, in another case and with other quotation marks.
  await d.say("pi-dev is right: don't push until I say go");
  assert.equal(await d.done(row, "held", "\u201cDon\u2019t  push until I say go.\u201d"), "");
  assert.equal(d.status(row), "held");
  // A long message is cut in the record; what he has just typed is not.
  await d.say("log line\n".repeat(1200) + "Hold the release until I say go");
  assert.equal(await d.done("Make the release", "held", "Hold the release until I say go"), "");
  // A message of one word, and a script without spaces.
  await d.say("Wait!");
  assert.equal(await d.done("Merge the branch", "held", "wait"), "");
  await d.say("\u5148\u4e0d\u8981\u5220\u9664\u65e7\u5206\u652f\uff0c\u7b49\u6211\u8bf4\u5f00\u59cb");
  assert.equal(await d.done("Remove it", "held", "\u5148\u4e0d\u8981\u5220\u9664"), "");
  // Hostile lengths cost no time.
  const started = Date.now();
  await d.say("go " + "now ".repeat(50000) + "x");
  await d.done("Remove it", "held", ".".repeat(200000) + "x");
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
  // His own answer in the question window counts as typed.
  await d.host.emit("tool_execution_end", { toolCallId: "q", toolName: "question", isError: false, args: {},
    result: { details: { status: "OK", answer: "leave the tag for later", custom: true } } });
  assert.equal(await d.done("Set the tag", "held", "leave the tag for later"), "");
});

test("a go for one of two frees that one", SERIAL, async (t) => {
  const start = async (name: string) => {
    const d = await drive(t, "ses-two-" + name);
    await d.say("Hold both until I say go: delete the old branch and update the docs page");
    for (const row of [WORK, DOCS]) assert.equal(await d.done(row, "held", "Hold both until I say go"), "");
    await d.done("Hold both until I say go: delete the old branch and update the docs page", "dropped");
    await d.end("Both wait.");
    assert.deepEqual([d.status(WORK), d.status(DOCS)], ["held", "held"]);
    return d;
  };
  const named = await start("named");
  await named.say("go, update the docs page");
  assert.deepEqual([named.status(WORK), named.status(DOCS)], ["held", "open"]);
  const order = await named.reply("Understood.");
  assert.ok(order.includes(DOCS) && !order.includes(WORK), order);
  const other = await start("other");
  await other.say("go with the docs, the branch can wait");
  assert.deepEqual([other.status(WORK), other.status(DOCS)], ["held", "held"], "the model reads which one he means");
  await other.done(DOCS, "open");
  assert.deepEqual([other.status(WORK), other.status(DOCS)], ["held", "open"]);
  const both = await start("both");
  await both.say("go");
  assert.deepEqual([both.status(WORK), both.status(DOCS)], ["open", "open"]);
});

test("a go beside an open question answers the question; the hold stays and the reply says so", SERIAL, async (t) => {
  const d = await heldSession(t, "ses-both");
  await d.say("Update the docs page");
  await d.done(DOCS, "waiting: user");
  await d.end("Which style do you want?");
  const sections = await d.say("go");
  assert.deepEqual([d.status(HELD), d.status(DOCS)], ["held", "open"]);
  assert.match(sections, TOLD);
  assert.doesNotMatch(await d.say("what time is it?"), /still held/, "said once");
  await d.end("Late.");
  await d.done(DOCS, "done");
  await d.say("go");
  assert.equal(d.status(HELD), "open", "no question is open any more");
});

test("a go that answers the last reply or goes on with cut work leaves the hold; the next go frees it", SERIAL, async (t) => {
  const asked = async (d: any, text = "The parser drops the last token. Want me to fix it?") => { await d.say(PARSER); await d.end(text); };
  const cut = (outcome: string) => async (d: any) => { await d.say(GUIDE); await d.reply("", outcome); };
  const cases: Record<string, (d: any) => Promise<unknown>> = {
    question: asked,
    side: async (d) => { await d.say("what time is it?"); await d.end("Three. Want me to set an alarm?"); },
    early: (d) => asked(d, "Want me to fix it? It is a small change.\n\n- the lexer\n- the parser"),
    list: (d) => asked(d, "WORK LIST  i2  working\n  open  look at the parser\n  Want me to fix it?"),
    phrase: (d) => asked(d, "The parser drops the last token. Let me know if I should fix it."),
    aborted: cut("aborted"), failed: cut("error"),
    tool: async (d) => { await d.say(GUIDE); await d.run(); }, // Pi ended in the middle
    noReply: (d) => d.say(GUIDE),
    peer: async (d) => { await asked(d); await d.say("[agent-msg from=pi-dev] The build is green."); await d.end("Good to know."); },
    ...Object.fromEntries(["waked", "wakedCut"].map((name) => [name, async (d: any) => {
      await (name === "waked" ? asked : cut("aborted"))(d);
      d.kept.add("custom_message", { customType: "workforce-subagent-result", content: "done", display: false });
      await d.end("The agent has finished.");
    }])),
  };
  for (const [name, before] of Object.entries(cases)) for (const reload of [false, true]) {
    let d: any = await heldSession(t, `ses-other-${name.toLowerCase()}-${reload}`);
    await before(d);
    if (reload) {
      d = await drive(t, d.session, d.project, d.kept);
      await d.host.emit("session_start", { reason: "reload" });
    }
    const label = `${name}, reload ${reload}`;
    assert.match(await d.say("go"), TOLD, label);
    assert.equal(d.status(HELD), "held", label);
    if (!reload && ["aborted", "failed", "noReply"].includes(name)) {
      assert.equal(loadSessionIssues(d.project, d.session).length, 2, `${label}: no request of its own`);
    }
    const sent = (await d.end("That is done. Your branch is still held.")).join("\n");
    assert.equal(sent.includes(HELD), false, `${label}: ${sent}`);
    if (["aborted", "failed", "tool", "noReply"].includes(name)) assert.ok(sent.includes(GUIDE), `${label}: the work that was cut goes on: ${sent}`);
    assert.match(await d.say("go ahead"), TOLD, `${label}: a longer go never does after that`);
    await d.end("Your branch is still held.");
    assert.equal(d.status(HELD), "held", label);
    assert.doesNotMatch(await d.say("go"), TOLD, label);
    assert.equal(d.status(HELD), "open", `${label}: the word`);
  }
  // Told that "go" frees it, he says that word: it does, also when the reply asked something new. Words
  // that answer the question do not.
  const next = await heldSession(t, "ses-other-next");
  await asked(next);
  for (const word of ["yes, go ahead", "go ahead"]) {
    assert.match(await next.say(word), TOLD);
    await next.end("Fixed. The branch is still held. Want me to run the tests?");
    assert.equal(next.status(HELD), "held", word);
  }
  await next.say("Go.");
  assert.equal(next.status(HELD), "open");
  // Held in the list file, where the row is still the whole request.
  const whole = await drive(t, "ses-other-whole");
  await whole.say(HELD);
  await writeChecklist(whole.host, whole.project, whole.session, "i1", [{ ask: HELD, status: "held", quote: QUOTE, fallback: true }], "c");
  await whole.end("It waits.");
  assert.equal(loadIssue(whole.project, whole.session, "i1").items[0].fallback, true);
  await whole.say("what time is it?");
  await whole.end("Three. Want me to set an alarm?");
  await whole.say("go ahead");
  assert.equal(whole.status(HELD), "held");
  // A go that names the work frees it at once.
  const named = await heldSession(t, "ses-other-named");
  await asked(named);
  await named.say("go, delete the old branch");
  assert.equal(named.status(HELD), "open");
  // A question in quotes or code, or in the list that the reply starts with, asks him nothing.
  for (const [at, text] of ["It prints `ready?` and stops.", "WORK LIST  i2  working\n  open  can you check the lint?\n  held, go frees it  delete it\n\nIt is clean.",
    "See https://example.org/?q=1 for the format."].entries()) {
    const quiet = await heldSession(t, "ses-other-quiet-" + at);
    await asked(quiet, text);
    await quiet.say("go");
    assert.equal(quiet.status(HELD), "open", text);
  }
});

/** The same session in a Pi that was started again. */
async function reloaded(t: any, d: any) {
  const again = await drive(t, d.session, d.project, d.kept);
  await again.host.emit("session_start", { reason: "reload" });
  return again;
}
const PARSER = "look at the parser and tell me what is wrong with it";
const GUIDE = "write the migration guide for version two";
/** How many rows are held, whichever row the model's words were matched with. */
const heldRows = (d: any): number => loadSessionIssues(d.project, d.session).flatMap((issue: any) => issue.items)
  .filter((item: any) => item.status === "held").length;
const NOT_YET = "do not push until I say go";
// The reviewer's replies of 2026-12-30: each asks something, and no list of phrases knows them all.
const OFFERS = ["I can also fix the parser if you like.", "Tell me if you want the parser fixed.", "Say yes and I will fix the parser.",
  "Say go and I'll fix the parser.", "Ready to push on your OK.", "Shall I fix the parser.", "Waiting for your approval before I fix the parser.",
  "Confirm and I will fix the parser.", 'Reply "yes" to fix the parser.', "OK to proceed.", "If that's fine, I'll fix it next.",
  "Fix it now, or leave it for later: your choice."];

// Replies right after the hold: after these the first "go" counts.
const ACKNOWLEDGED = ["Held. Say go and I'll delete the old branch.", "Held. Say go and I start.", "Held. Let me know when to start.",
  "Understood. I won't delete the old branch until you say go.", "Okay, on hold. Just say go when you're ready.", "Got it. Waiting for your go.",
  "Noted: nothing happens until you say **go**.", "I've marked it as held. I'm not deleting anything before your go-ahead.",
  "Sure, I'll wait. Tell me when to go.", 'Parked. Say "go" and the deletion starts.', "The old branch stays untouched until you give me the go.",
  "I'll keep the branch as it is and won't proceed without your go.", "Acknowledged. The task is paused until you confirm with go.",
  "Understood, I'm holding off. Say the word whenever you want it deleted.", "Will do: I leave it alone and wait for your go.",
  "OK, I'll hold off on deleting the old branch until you say go.", "Held. I'll delete it as soon as you say go.",
  "Holding. Nothing has been deleted. Say go to start.", "Understood, I'm not going to delete it yet. Say go when you're ready.",
  "Marked as held on the work list. It starts when you say go.", "Okay. I'm standing by for your go.", "Alright, waiting for your go.",
  "Held. Let me know when you want me to go ahead.", "No problem, I'll hold this. Say go and I'll take care of it.",
  "On hold. I'll run the deletion once you say go.", "Held. Ping me with go when it's time."];
// After these it is left once: they offer something else, or say more than that the work waits.
const OFFERED = ["Held. While it is on hold, say go and I'll fix the broken README link.", "Held. Say go and I'll fix the parser until then.",
  "Held. Let me know if you want the parser branch renamed meanwhile.", "Held. Waiting on that; say go if I should start on the parser.",
  "Held. Say go and I'll delete the release branch.", "Held. Say go and I'll fix the parser.",
  "Held. The release branch is stale. Say go and I'll delete it.", "Held. The README link is broken. Say go and I'll do it.",
  "Held. Say go and I'll delete the old branches.", "Held. Say go and I'll delete all the old ones.", "Held. Say go and I'll start with `parser.py`.",
  "Held. Say go and I hold the deploy as well.", "Held. Until then I can tag the old branch, say go.", "Held. Say go and I delete the old branch of the fork.",
  // These are about the hold, and cost one more go all the same.
  "Held. Shall I wait for your go?", "Held. The branch has two commits that are not merged. Say go and I'll delete it."];

test("a longer go never frees held work, also not right after the hold (H1, H4)", SERIAL, async (t) => {
  const replies = [...OFFERS, "Held.", "Held. Shall I wait for your go?", "I leave it. The README link is broken. Want me to fix it?",
    "Tell me and I will put the old branch on hold.", "Say go and I will delete all the old ones."];
  for (const [at, reply] of replies.entries()) for (const later of [false, true]) for (const reload of [false, true]) {
    let d: any = await drive(t, `ses-offer-${at}-${later}-${reload}`);
    await d.say(HELD);
    await d.done(HELD, "held", QUOTE);
    if (later) {
      await d.end("Held.");
      await d.say(PARSER);
      await d.done(PARSER, "done");
    }
    await d.end(reply);
    const label = `${reply} later ${later}, reload ${reload}`;
    const issues = loadSessionIssues(d.project, d.session).length;
    for (const word of ["yes, go ahead", "go on", "OK, go ahead!", "start now"]) {
      if (reload) d = await reloaded(t, d);
      assert.match(await d.say(word), TOLD, `${word}: ${label}`);
      assert.match(await d.done(HELD, "open"), /only his own go frees it/, "not by the model either, in that turn");
      assert.equal(d.status(HELD), "held", `${word}: ${label}`);
      assert.deepEqual(await d.end(reply), [], `${word}, nothing is ordered: ${label}`);
    }
    assert.equal(loadSessionIssues(d.project, d.session).length, issues, "no request of its own");
    if (reload) d = await reloaded(t, d);
    assert.doesNotMatch(await d.say("go"), TOLD);
    assert.equal(d.status(HELD), "open", label);
    assert.match(await d.done(HELD, "held", QUOTE), /after his last go/, "his old words hold nothing any more");
  }
});

test("a longer go beside unfinished work is a request of its own, and he may open the row in other words later", SERIAL, async (t) => {
  const d = await heldSession(t, "ses-longer-more");
  await d.say(PARSER);
  await d.done(PARSER, "open");
  await d.end("It drops a token.");
  await d.reply("Want me to fix it?");
  assert.match(await d.say("yes, go ahead"), TOLD);
  assert.deepEqual(loadSessionIssues(d.project, d.session).map((issue: any) => issue.askFull), [HELD, PARSER, "yes, go ahead"]);
  assert.match(await d.done(HELD, "open"), /only his own go frees it/);
  await d.reply("Fixed.");
  await d.say("the branch can be removed now, nobody needs it");
  assert.equal(await d.done(HELD, "open"), "");
});

test("an earlier message of the user does not free a row that was held or named later (H2, N1)", SERIAL, async (t) => {
  const MODULE = "Refactor the loader, and do not delete the old module until I say go";
  const DELETE = "Delete the old module";
  for (const word of ["go ahead", "go", "go on", "yes please"]) for (const reload of [false, true]) {
    let d: any = await drive(t, `ses-late-${word.replace(" ", "")}-${reload}`);
    await d.say(MODULE);
    await d.reply("The loader has two parts. Want me to start?");
    await d.say(word);
    assert.equal(await d.done(DELETE, "held", "do not delete the old module until I say go"), "");
    await d.end("Refactored. Should I also run the benchmarks?");
    if (reload) d = await reloaded(t, d);
    await d.say("go");
    assert.equal(heldRows(d), 1, word);
    await d.end("They are fast. Shall I plot them?");
    if (reload) d = await reloaded(t, d);
    await d.say("go");
    assert.equal(heldRows(d), 0, word);
  }
  // Named by a go, then he types something else: the next go is a first one again.
  const d = await heldSession(t, "ses-late-between");
  await d.say(PARSER);
  await d.end("Want me to fix it?");
  assert.match(await d.say("go"), TOLD);
  await d.end("Fixed.");
  await d.say("what time is it?");
  await d.end("Three. Want me to set an alarm?");
  assert.match(await d.say("go"), TOLD);
  assert.equal(d.status(HELD), "held");
  // A row that is held after the go was not named by it.
  await d.done(DOCS, "held", QUOTE);
  await d.end("Set. Want me to set another one?");
  await d.say("go");
  assert.deepEqual([d.status(HELD), d.status(DOCS)], ["open", "held"]);
});

test("words that repeat a hold do not free it (N2)", SERIAL, async (t) => {
  for (const [at, [text, quote, again]] of [[NOT_YET, "until I say go", "do not push"],
    ["don't delete the old branch until I say", "until I say", "Don't delete the old branch!"],
    ["wait with the deploy until I say so", "until I say so", "Wait with the deploy."]].entries()) {
    const d = await drive(t, "ses-repeat-" + at);
    await d.say(text);
    assert.equal(await d.done(text, "held", quote), "");
    await d.end("Held.");
    await d.say(again);
    assert.equal(loadIssue(d.project, d.session, "i1").items[0].status, "held", again);
  }
});

test("nothing typed while a turn runs frees a held row: he is told with it, and can take it back (H3, N3)", SERIAL, async (t) => {
  for (const word of ["go", "yes, go ahead", "go, delete the old branch"]) for (const how of ["steer", "followUp"]) {
    const start = async (name: string) => {
      const d = await heldSession(t, `ses-during-${name}-${how.toLowerCase()}-${word.length}`);
      await d.say(GUIDE);
      await d.done(GUIDE, "open");
      await d.input(word, "interactive", how);
      assert.equal(d.status(HELD), "held", word);
      assert.equal(loadSessionIssues(d.project, d.session).length, 2, "no request of its own");
      return d;
    };
    const d = await start("sent");
    await d.reply("The guide is written. Shall I print it?");
    d.kept.user(word);
    assert.equal(d.toldNow, 1, "with the message, no before_agent_start runs for it");
    assert.match(await d.done(HELD, "open"), /only his own go frees it/);
    await d.done(GUIDE, "done");
    await d.end("Printed. The branch is still held. Anything else?");
    assert.equal(d.toldNow, 1, "once");
    await d.say("go");
    assert.equal(d.status(HELD), "open", "the next one");

    // Alt+Up, then Esc: Pi's queue is empty.
    for (const outcome of ["stop", "aborted"]) {
      const back = await start("back" + outcome);
      back.host.ctx.hasPendingMessages = () => outcome === "aborted"; // Pi empties it after the turn
      await back.reply("The guide is written. Shall I print it?", outcome === "stop" ? "completed" : outcome);
      await back.host.emit("before_agent_start", { messageType: "custom", systemPromptOptions: { sections: {} },
        message: { customType: "workforce-subagent-result", content: "done" } });
      assert.equal(back.toldNow, 0);
      assert.equal(back.status(HELD), "held");
      assert.match(await back.say("go"), TOLD, "the first go that he sent, after a question or cut-off work");
      assert.equal(back.status(HELD), "held");
    }
    // The rows that an earlier go has named stay named when he types one more, and not when he types something else.
    const again = await heldSession(t, `ses-during-again-${how.toLowerCase()}-${word.length}`);
    await again.say(PARSER);
    await again.end("Want me to fix it?");
    assert.match(await again.say("go"), TOLD);
    const more = word.includes("delete") ? "what is new?" : word;
    await again.input(more, "interactive", how);
    assert.equal(again.status(HELD), "held");
    again.host.ctx.hasPendingMessages = () => false;
    await again.reply("Fixed. Want me to run the tests?");
    await again.say("go");
    assert.equal(again.status(HELD), more === word ? "open" : "held");
    // Taken back, and something else sent instead.
    const other = await start("other");
    other.host.ctx.hasPendingMessages = () => false;
    await other.input("no, wait, keep that held", "interactive", how);
    other.host.ctx.hasPendingMessages = () => true;
    await other.reply("The guide is written.");
    assert.equal(other.toldNow, 0);
    // A correction behind the go, both sent: nothing is named, so the next go is a first one. An agent's message is none.
    const both = await start("both");
    await both.input("[agent-msg from=pi-dev] The build is green.", "interactive", how);
    await both.input("no, wait, keep that held", "interactive", how);
    await both.reply("The guide is written.");
    both.kept.user("no, wait, keep that held");
    assert.equal(both.toldNow, 0);
    await both.end("It stays held. Shall I commit the guide?");
    assert.match(await both.say("go"), TOLD);
    assert.equal(both.status(HELD), "held");
    const peer = await start("peer");
    await peer.input("[agent-msg from=pi-dev] The build is green.", "interactive", how);
    await peer.reply("The guide is written.");
    assert.equal(peer.toldNow, 1);
  }
});

test("a first go is left when it can be for something else, and the word never needs a third try", SERIAL, async (t) => {
  const asks: Record<string, (d: any) => Promise<unknown>> = {
    question: (d) => d.end("Want me to fix the parser?"), invite: (d) => d.end("Say go and I'll fix the parser."),
    colon: (d) => d.end("Say go: I'll fix the parser."), apart: (d) => d.end('Say "go" and the parser is next.'),
    bold: (d) => d.end("The branch is held. Fixing the parser waits for your **go**."), it: (d) => d.end("It drops a token. Say go and I'll do it."),
    arabic: (d) => d.end("\u0647\u0644 \u0623\u0635\u0644\u062d\u0647\u061f"), japanese: (d) => d.end("\u4fee\u6b63\u3057\u307e\u3059\u304b\u3002"),
    wide: (d) => d.end("\u4fee\u6b63\u3057\u307e\u3059\u304b\uff1f\u6b21\u306b\u9032\u307f\u307e\u3059\u3002"),
    step: async (d) => { await d.reply("Shall I fix the parser too? I look at it first.", "toolUse"); await d.end("It drops a token."); },
    cut: (d) => d.reply("Let me", "aborted"),
    listed: async (d) => { await d.done(DOCS, "waiting: user"); await d.end("Which style?"); },
  };
  for (const [name, ask] of Object.entries(asks)) {
    const d = await heldSession(t, "ses-tries-" + name);
    await d.say(PARSER);
    await ask(d);
    assert.match(await d.say("Go!"), TOLD, name);
    assert.equal(d.status(HELD), "held", name);
    await ask(d);
    await d.say("ok, go");
    assert.equal(d.status(HELD), "open", name);
  }
  // Right after the hold: a reply that speaks of it does not cost a second go, one that speaks of other work does.
  for (const [at, [reply, status]] of [["Say the word and I delete it.", "open"], ["Held. Say go when you want me to delete the old branch.", "open"],
    ["I won't touch anything until you give the go-ahead.", "open"], ["WORK LIST  i1  working\n  held, go frees it  delete it\n\nHeld until you say **go**.", "open"],
    ["Held. Shall I wait for your go?", "held"], ["I leave it. The README link is broken. Want me to fix it?", "held"],
    ["Held. Say go and I'll fix the README link.", "held"], ["Held. Let me know if I should fix the README link.", "held"]].entries()) {
    const d = await drive(t, "ses-tries-just-" + at);
    await d.say(HELD);
    await d.done(HELD, "held", QUOTE);
    await d.end(reply);
    await d.say("go");
    assert.equal(d.status(HELD), status, reply);
    await d.end(reply);
    if (status === "held") await d.say("go");
    assert.equal(d.status(HELD), "open", reply);
  }
  for (const [at, reply] of ACKNOWLEDGED.entries()) {
    const d = await drive(t, "ses-tries-ack-" + at);
    await d.say(HELD);
    await d.done(HELD, "held", QUOTE);
    await d.end(reply);
    await d.say("go");
    assert.equal(d.status(HELD), "open", reply);
  }
  for (const [at, reply] of OFFERED.entries()) {
    const d = await drive(t, "ses-tries-offer-" + at);
    await d.say(HELD);
    await d.done(HELD, "held", QUOTE);
    await d.end(reply);
    assert.match(await d.say("go"), TOLD, reply);
    assert.equal(d.status(HELD), "held", reply);
    await d.end(reply);
    await d.say("go");
    assert.equal(d.status(HELD), "open", reply);
  }
  // Not when that message asked for more than the wait.
  const more = await drive(t, "ses-tries-more");
  await more.say("Rename the loader now. Hold the docs until I say go.");
  await more.done("Rename the loader", "open");
  await more.done(DOCS, "held", "Hold the docs until I say go");
  await more.reply("The loader has two names. Say go and I rename both, the docs stay as they are.");
  await more.say("go");
  assert.equal(heldRows(more), 1);
  // Nor do words between its steps, but for a question mark.
  const steps = await heldSession(t, "ses-tries-steps");
  await steps.say(PARSER);
  await steps.reply("Let me go through it.", "toolUse");
  await steps.end("It drops a token.");
  await steps.say("go");
  assert.equal(steps.status(HELD), "open");
  // Our own words for a held row invite nothing.
  const own = await heldSession(t, "ses-tries-own");
  await own.say(PARSER);
  await own.end('It drops a token. The old branch is still held, "go" frees it.');
  // An emoji that says no is no go.
  await own.say("go \u{1f44e}");
  assert.equal(own.status(HELD), "held");
  await own.end('The old branch is still held, "go" frees it.');
  await own.say("go");
  assert.equal(own.status(HELD), "open");
});

test("the turn of a go that left a row held asks nothing for work that was finished before", SERIAL, async (t) => {
  const d = await drive(t, "ses-left-finished");
  const online = "Look up the latest release of the parser online and verify it";
  await d.say(`${online}. ${QUOTE}: delete the old branch`);
  await writeChecklist(d.host, d.project, d.session, "i1", [{ ask: online, status: "open" }, { ask: WORK, status: "held", quote: QUOTE }], "c");
  await d.done(online, "done");
  await d.end("It is 2.1. Anything else?");
  assert.match(await d.say("go ahead"), TOLD);
  assert.deepEqual(await d.end("Nothing else to do. The branch is still held, go frees it."), []);
  assert.equal(loadSessionIssues(d.project, d.session).length, 1);
  // But for work of the turn that still runs it does ask.
  const now = await drive(t, "ses-left-running");
  await now.say(`${online}. ${QUOTE}: delete the old branch`);
  await writeChecklist(now.host, now.project, now.session, "i1", [{ ask: online, status: "open" }, { ask: WORK, status: "held", quote: QUOTE }], "c");
  await now.done(online, "done");
  await now.input("go", "interactive", "followUp");
  assert.match(await now.reply("It is 2.1."), /A gate check, not a new request/);
});

test("a longer go to another question does not free a request whose hold the model has not marked", SERIAL, async (t) => {
  const d = await drive(t, "ses-unmarked-go");
  await d.say(HELD);
  await d.reply("Noted. The README link is broken. Want me to fix it?");
  await d.say("yes, go ahead");
  assert.equal(loadSessionIssues(d.project, d.session).length, 1);
  const sent = await d.reply("The link is fixed.");
  assert.ok(sent.includes(HOLD_LINE) && !/has freed/.test(sent), sent);
  assert.equal(await d.done(HELD, "held", QUOTE), "", "his words still count");
  // The same for rows that the model has split out of it.
  const split = await drive(t, "ses-unmarked-split");
  await split.say(HELD);
  await writeChecklist(split.host, split.project, split.session, "i1", [{ ask: WORK, status: "open" }], "c");
  await split.reply("Noted. The README link is broken. Want me to fix it?");
  await split.say("yes, go ahead");
  assert.ok((await split.reply("The link is fixed.")).includes(HOLD_LINE));
  assert.equal(await split.done(WORK, "held", QUOTE), "");
  assert.equal(split.status(WORK), "held");
});

test("the list shows a held row and what frees it, and a reload keeps it", SERIAL, async (t) => {
  const d = await heldSession(t, "ses-reload");
  const shown = () => JSON.stringify(d.host.widgets.at(-1)?.value);
  assert.match(shown(), /held, go frees it  /);
  const again = await drive(t, "ses-reload", d.project, d.kept);
  await again.host.emit("session_start", { reason: "reload" });
  const sections = await again.say("what time is it?");
  assert.match(sections, /held, go frees it  /);
  assert.equal(again.status(HELD), "held");
  await again.end("Late.");
  await again.say("go");
  assert.equal(again.status(HELD), "open");
});

test("nothing but the user lifts a hold: not the file, and not rows split out of a held message", SERIAL, async (t) => {
  const d = await heldSession(t, "ses-file");
  for (const status of ["open", "working", "blocked"]) {
    await writeChecklist(d.host, d.project, d.session, "i1", [{ ask: HELD, status }], "c-" + status);
    assert.equal(d.status(HELD), "held", status);
  }
  await writeChecklist(d.host, d.project, d.session, "i1", [{ ask: WORK, status: "open" }, { ask: DOCS, status: "open" }], "c-split");
  assert.deepEqual([d.status(WORK), d.status(DOCS)], ["held", "held"]);
  await d.done(DOCS, "dropped");
  assert.equal(d.status(DOCS), undefined, "a held row can be closed");
  await d.say("go");
  assert.equal(d.status(WORK), "open");
});

test("a handoff keeps the hold, and a made-up one is no hold", SERIAL, async (t) => {
  const d = await heldSession(t, "ses-handoff");
  const folder = join(d.project, ".pi", "workforce", "jobs", "handoff-1");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "JOB.md"), `session: ${d.session}\n\n## Stopped at handoff\n\n## Open items\n\n## Waiting on the user\n`);
  const item = (id: string, title: string, more: object) => ({ id, title, kind: "open", ask: title, done_when: "it is done", ...more });
  writeFileSync(join(folder, "items.json"), JSON.stringify({ version: 1, items: [
    item("branch", WORK, { replaces: [{ issue: "i1", ask: HELD }] }), item("docs", DOCS, { held: "never touch the docs" })] }));
  const engine = (...args: string[]) => execFileSync("python3",
    [new URL("../pwf/bin/handoff_engine.py", import.meta.url).pathname, ...args], { encoding: "utf8", cwd: d.project });
  engine("render", folder);
  assert.match(readFileSync(join(folder, "JOB.md"), "utf8"), /only his go starts it: "Hold this until I say go"/);

  const next = await drive(t, "ses-pickup", d.project);
  await next.say("Continue from the handoff in .pi/workforce/jobs/handoff-1");
  engine("load", folder, "--asks", asksPath(d.project, next.session, "i1"));
  absorbSessionChecklist(d.project, next.session, "i1");
  assert.equal(next.status(WORK), "held");
  assert.equal(next.status(DOCS), "decision", "words that no session here has from the user: he is asked");
  assert.deepEqual((await next.end("Picked up.")).filter((line) => line.includes(WORK)), []);
  await next.say("go");
  assert.equal(next.status(WORK), "open");
});

test("a held row keeps its place among the numbers, and is offered to no agent before the go", SERIAL, async (t) => {
  const d = await drive(t, "ses-hold-number");
  await d.say(`Rename the loader and fix the parser. ${QUOTE}: delete the old branch`);
  await writeChecklist(d.host, d.project, d.session, "i1", [{ ask: "Rename the loader", status: "open" },
    { ask: WORK, status: "held", quote: QUOTE }, { ask: "Fix the parser", status: "open" }], "c-three");
  const numbers = async (text: string) => /Row numbers for "Issue:": .*/.exec(await d.say(text))?.[0] ?? "";
  assert.match(await numbers("The loader is in src"), /i1 1 = Rename the loader; i1 3 = Fix the parser/);
  assert.equal(d.status(WORK), "held");
  const ledger = () => ({ issues: loadSessionIssues(d.project, d.session) });
  assert.match(missingFromOrder("Issue: i1 items 9", ledger()), /\(open: i1 1 = Rename the loader; i1 3 = Fix the parser\)$/);
  const note = (order: string) => heldNote(order, ledger(), orderRows(order, ledger()));
  const waits = "Waiting for the user, so no agent works on it before his go: i1 2 = Delete the old branch.";
  assert.equal(note("Issue: i1 items 2, 3"), `It holds i1 2 = Delete the old branch; i1 3 = Fix the parser. ${waits}`);
  assert.equal(note("Issue: i1"), waits, "the whole request");
  assert.equal(note("Issue: i1 items 3"), "It holds i1 3 = Fix the parser.");
  await d.done("Rename the loader", "done");
  await d.reply("The loader is renamed.");
  assert.match(await numbers("go"), /i1 2 = Delete the old branch; i1 3 = Fix the parser/);
  assert.equal(missingFromOrder("Issue: i1 items 2, 3", ledger()), "");
  assert.equal(note("Issue: i1 items 2, 3"), "It holds i1 2 = Delete the old branch; i1 3 = Fix the parser.", "freed");
});

test("a held message that is split keeps its place, and nothing is demanded for its rows before the go", SERIAL, async (t) => {
  const d = await drive(t, "ses-hold-split");
  const whole = `${QUOTE}: look up the latest release of the parser online and verify it`;
  await d.say(whole);
  assert.equal(await d.done(whole, "held", QUOTE), "");
  await writeChecklist(d.host, d.project, d.session, "i1", [{ ask: WORK, status: "open" }, { ask: DOCS, status: "open" }], "c-split");
  assert.deepEqual(loadIssue(d.project, d.session, "i1").items.map((item: any) => [item.ask, item.status, item.quote]),
    [[whole, "superseded", undefined], [WORK, "held", QUOTE], [DOCS, "held", QUOTE]]);
  assert.deepEqual(await d.end("Understood, both wait."), []);
  assert.match(await d.say("go"), /i1 2 = Delete the old branch; i1 3 = Update the docs page/);
});

test("git does not see the words of a hold, and a go while the records are off frees nothing", SERIAL, async (t) => {
  const { project, root } = isolated(t);
  execFileSync("git", ["init", "-q", project]);
  const d = await drive(t, "ses-hold-records", project);
  await d.say(HELD);
  assert.equal(await d.done(HELD, "held", QUOTE), "");
  assert.equal(execFileSync("git", ["-C", project, "status", "--porcelain"], { encoding: "utf8" }), "");
  const records = join(project, ".pi", "workforce");
  renameSync(records, join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), records);
  assert.deepEqual(await d.end("I leave it alone."), []);
  assert.ok(!(await d.say("go")).includes("work list"));
  await d.end("I cannot see your list.");
  unlinkSync(records);
  renameSync(join(root, "elsewhere"), records);
  assert.equal(d.status(HELD), "held");
  assert.match(await d.done(HELD, "open"), /only his own go frees it/, "the go of a turn without records counts for none");
  await d.say("go");
  assert.equal(d.status(HELD), "open");
});
