// The main session continues a finished agent (`resume` of the subagent tool), and what it hears of a cut one.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderTranscriptLines } from "../pwf/plugin/agent-view.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: "data:text/javascript,export class CustomEditor {}", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const subagent = await import("../pwf/plugin/subagent.ts");
const { absorbSessionChecklist, appendAskItems, createIssue, loadIssue, markAskRow, releaseUserHeld, queueForSession, updateQueueItem } =
  await import("../pwf/plugin/issues.ts");
const { asksPathFor } = await import("../pwf/plugin/asks-recovery.ts");
const { queueRows, workable } = await import("../pwf/plugin/queue.ts");

const SESSION = "session-main";

// Answers every prompt with DONE:<prompt>. HOLD waits for the release file, CUT is aborted at the
// cap, LEFT answers on the last step after a notice, LAST answers on it without one, FAIL dies. A run that the
// caller waits for (json) is always cut.
const FAKE_PI = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const log = (value) => fs.appendFileSync(process.env.PWF_RECORDS, JSON.stringify(value) + "\\n");
const id = args[args.indexOf("--session-id") + 1];
log({ kind: "start", id, steps: process.env.PI_WORKFORCE_STEPS || "", model: args[args.indexOf("--model") + 1] });
if (args[args.indexOf("--mode") + 1] === "json") {
  process.stderr.write("PWF_STEP_CAP_REACHED: step cap reached\\n");
  emit({ type: "session", id });
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "WAITED" }, { type: "toolCall" }] } });
  process.exit(0);
}
let buffer = ""; let prompted = false;
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buffer += chunk; let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type === "steer") {
      log({ kind: "steer", message: record.message, cap: JSON.parse(fs.readFileSync(process.env.PI_WORKFORCE_STEPS_FILE, "utf8")).cap });
      emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: record.message }] } });
    }
    if (record.type !== "prompt" || prompted) continue;
    prompted = true;
    const text = String(record.message);
    log({ kind: "prompt", id, message: text });
    emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
    emit({ type: "session", id });
    emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
    const finish = () => {
      if (text.includes("FAIL")) process.exit(1);
      if (text.includes("CUT") || text.includes("LEFT")) process.stderr.write("PWF_STEP_CAP_WARNING: sent\\n");
      if (text.includes("CUT")) process.stderr.write("PWF_STEP_CAP_REACHED: step cap reached\\n");
      if (text.includes("LEFT") || text.includes("LAST")) process.stderr.write("PWF_STEP_CAP_COMPLETED: completed on the last allowed step\\n");
      const content = [{ type: "text", text: "DONE:" + text }];
      if (text.includes("CUT")) content.push({ type: "toolCall", id: "t", name: "read", arguments: { path: "x" } });
      emit({ type: "message_end", message: { role: "assistant", content } });
      emit({ type: "agent_settled", aborted: false });
      process.stdin.pause(); process.stdin.destroy();
    };
    const wait = () => (!text.includes("HOLD") || fs.existsSync(process.env.PWF_RELEASE)) ? finish() : setTimeout(wait, 15);
    wait();
  }
});
`;

async function waitFor(check: () => boolean, label: string, timeoutMs = 6000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function boot(t: any, options: { steps?: number } = {}) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(PI_WORKFORCE_|PWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-agent-resume-"));
  const [home, agentDir, project, bin] = ["home", "agent", "project", "bin"].map((name) => join(root, name));
  const agents = join(agentDir, "workforce", "agents");
  for (const directory of [home, agents, project, bin]) mkdirSync(directory, { recursive: true });
  for (const name of ["coder", "writer", "juror"]) {
    writeFileSync(join(agents, `${name}.md`), `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\n` +
      `spawn: false\nreadonly: true\nsteps: ${options.steps ?? 10}\n---\nWork.\n`);
  }
  const records = join(root, "records.jsonl");
  const release = join(root, "release");
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: agentDir, WORKFORCE_SUBAGENTS_DIR: join(root, "slots"),
    PWF_RECORDS: records, PWF_RELEASE: release, PATH: `${bin}:${process.env.PATH}` });
  writeFileSync(join(bin, "pi"), FAKE_PI, { mode: 0o755 });
  const issue = createIssue(project, SESSION, "Resume task").issue.id;
  const tools = new Map<string, any>();
  const handlers = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const runtime = subagent.registerSubagentTool({
    on(name: string, handler: any) { handlers.set(name, handler); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendMessage(message: any, sent: any) { messages.push({ message, options: sent }); },
  } as any);
  let hasUI = true;
  const ctxOf = (session: string): any => ({
    cwd: project, hasUI, mode: "rpc", model: { provider: "stub", id: "model" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
  });
  const ctx = ctxOf(SESSION);
  t.after(async () => {
    writeFileSync(release, "go");
    await handlers.get("session_shutdown")?.({}, ctx);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  const call = (params: any, session = SESSION) => tools.get("subagent").execute("call",
    { agent: "coder", description: "test child", ...params }, undefined, undefined, ctxOf(session));
  const rows = (kind: string): any[] => {
    try {
      return readFileSync(records, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.kind === kind);
    } catch { return []; }
  };
  /** Runs one call to its delivered result. */
  const run = async (params: any) => {
    const count = messages.length;
    const started = await call(params);
    assert.equal(started.details.status, "running", started.content[0].text);
    await waitFor(() => messages.length > count && runtime.liveAgents().length === 0, "result");
    return { id: started.details.spawnId, started, ...messages[messages.length - 1] };
  };
  const spawnRow = (id: string, from = issue) => loadIssue(project, SESSION, from).spawns.find((row: any) => row.id === id);
  const userWrites = async (id: string, text: string) => {
    const count = messages.length;
    const sent = await runtime.sendAgentMessage(ctx, id, text, SESSION);
    assert.equal(sent.ok, true, sent.error);
    if (sent.mode === "resume") await waitFor(() => messages.length > count, "result after the user's message");
    return messages[messages.length - 1];
  };
  return { setUi: (value: boolean) => { hasUI = value; }, project, runtime, ctx, messages, release, issue, call, rows, run, spawnRow, userWrites };
}

const options = { concurrency: false, timeout: 20000 };
const refusedText = (result: any): string => {
  assert.equal(result.details.status, "refused", result.content[0].text);
  assert.notEqual(result.isError, true, "a refusal is an ordinary answer");
  return result.content[0].text;
};

test("the main session continues a finished agent in the same child session", options, async (t) => {
  const h = await boot(t);
  appendAskItems(h.project, SESSION, h.issue, [{ ask: "item one", status: "open" }]);
  const first = await h.run({ prompt: "first order" });
  assert.equal(h.spawnRow(first.id)?.state, "returned");
  const started = await h.call({ resume: first.id, prompt: "HOLD next action\nIssue: i1 items 1" });
  assert.equal(started.details.spawnId, first.id);
  assert.match(started.content[0].text, new RegExp(`^Subagent coder continued in background as ${first.id} `));
  await waitFor(() => h.rows("prompt").length === 2, "second prompt");
  assert.equal(h.spawnRow(first.id)?.state, "running");
  assert.equal(h.runtime.liveAgents().length, 1);
  assert.deepEqual(h.rows("start").map((row) => [row.id, row.steps]), [[first.id, "10"], [first.id, "10"]],
    "one fresh allowance, not the old one on top");
  assert.equal(h.rows("start")[1].model, h.rows("start")[0].model);
  assert.equal(h.rows("prompt")[1].message, "HOLD next action", "the order line is not part of the prompt");
  writeFileSync(h.release, "go");
  await waitFor(() => h.messages.length === 2, "second result");
  assert.equal(h.messages[1].options.triggerTurn, true, "the result starts a turn");
  assert.equal(h.messages[1].message.content, `Subagent coder (${first.id}) completed.\nDONE:HOLD next action`);
  assert.equal(h.spawnRow(first.id)?.state, "returned");
  assert.equal(loadIssue(h.project, SESSION, h.issue).spawns.length, 1, "no second spawn row");
});

test("a resume holds the rows that its order line names, and keeps its rows without a line", options, async (t) => {
  const h = await boot(t);
  const asks = (...names: string[]): any[] => names.map((ask) => ({ ask, status: "open" }));
  appendAskItems(h.project, SESSION, h.issue, asks("item one", "item two"));
  const { id } = await h.run({ prompt: "order\nIssue: i1 items 1" });
  assert.deepEqual(h.spawnRow(id)?.items, ["item one"]);
  const heldDuring = async (prompt: string, from = h.issue) => {
    const count = h.messages.length;
    rmSync(h.release, { force: true });
    await h.call({ resume: id, prompt: `HOLD ${prompt}` });
    const row = h.spawnRow(id, from);
    writeFileSync(h.release, "go");
    await waitFor(() => h.messages.length > count && h.runtime.liveAgents().length === 0, "result");
    return [row?.state, row?.items];
  };
  assert.deepEqual(await heldDuring("two\nIssue: i1 items 2"), ["running", ["item two"]]);
  assert.deepEqual(await heldDuring("no line"), ["running", ["item two"]]);
  assert.deepEqual(await heldDuring("both\nIssue: i1 items 1 and 2"), ["running", ["item one", "item two"]]);

  const other = createIssue(h.project, SESSION, "Other work").issue.id;
  appendAskItems(h.project, SESSION, other, asks("other one", "other two"));
  assert.deepEqual(await heldDuring(`there\nIssue: ${other} items 2`, other), ["running", ["other two"]]);
  assert.equal(h.spawnRow(id)?.state, "returned", "the rows of the first issue are free");
  assert.equal(h.spawnRow(id, other)?.state, "returned");
  assert.deepEqual(await heldDuring("no line", other), ["running", ["other two"]], "it stays with the other issue");
  assert.deepEqual(await heldDuring("back\nIssue: i1 items 1"), ["running", ["item one"]]);
  assert.equal(loadIssue(h.project, SESSION, h.issue).spawns.length, 1);
  assert.ok(h.rows("prompt").every((row) => !row.message.includes("Issue:")));
});

test("a resume whose order line names a row or an issue that does not exist is refused, and nothing changes hands", options, async (t) => {
  const h = await boot(t);
  appendAskItems(h.project, SESSION, h.issue, ["finished", "item one", "item two"].map((ask) => ({ ask, status: "open" })) as any);
  markAskRow(h.project, SESSION, h.issue, { item: "finished", status: "dropped" });
  const { id } = await h.run({ prompt: "order\nIssue: i1 items 2" });
  assert.deepEqual(h.spawnRow(id)?.items, ["item one"], "a closed row keeps its number");
  const before = loadIssue(h.project, SESSION, h.issue);
  const refused = (missing: string) => `Agent ${id} was not continued: ${missing}. It keeps the rows it had. ` +
    "Correct the \"Issue:\" line and call again, or leave that line out to keep those rows.";
  const two = "(open: i1 2 = item one; i1 3 = item two)";
  for (const [line, missing] of [
    ["i1 items 9", `issue i1 has no row 9 ${two}`],
    ["i1 items 2 and 9", `issue i1 has no row 9 ${two}`],
    ["i1 items 1", `row 1 of issue i1 is closed ${two}`],
    ["i1 items 0", `issue i1 has no row 0 ${two}`],
    ["i9 items 1", "this session has no issue i9"],
    ["i9", "this session has no issue i9"],
  ]) {
    assert.equal(refusedText(await h.call({ resume: id, prompt: `go on\nIssue: ${line}` })), refused(missing));
  }
  assert.deepEqual(loadIssue(h.project, SESSION, h.issue), before);
  assert.equal(h.runtime.liveAgents().length, 0);
  assert.equal(h.rows("start").length, 1, "no refused call started a child");

  await h.run({ resume: id, prompt: "without a line" });
  assert.deepEqual(h.spawnRow(id)?.items, ["item one"], "it still has its row");
  const { started } = await h.run({ resume: id, prompt: "corrected\nIssue: i1 items 3" });
  assert.deepEqual(h.spawnRow(id)?.items, ["item two"]);
  assert.ok(started.content[0].text.endsWith(" It holds i1 3 = item two."), started.content[0].text);
});

test("a resume runs when a line is no order, and keeps its rows unless another line is one", options, async (t) => {
  const h = await boot(t);
  appendAskItems(h.project, SESSION, h.issue, ["item one", "item two"].map((ask) => ({ ask, status: "open" })) as any);
  const { id } = await h.run({ prompt: "order\nIssue: i1 items 1" });
  const unread = (line: string) => ` Note: the line "${line}" cannot be read (write it like "Issue: i1 items 2, 3", with every number).`;
  const second = 'Note: only the first of 2 "Issue:" lines counts. It holds';
  for (const [prompt, rows, note] of [
    ["Issue: i1 rows are dropped on load", ["item one"], ""],
    ["Issue: i1, 2 tests fail there", ["item one"], ""],
    ["Issue: i1: items go missing", ["item one"], ""],
    ["Issue: i1 2026-12-29 crash", ["item one"], ""],
    ["Issue: i1 items 1-9", ["item one"], `${unread("Issue: i1 items 1-9")} It keeps the rows it had.`],
    ["Issue: i1 (items 2)", ["item one"], `${unread("Issue: i1 (items 2)")} It keeps the rows it had.`],
    ["Issue: i1 items 2\nThe ticket said:\nIssue: i2", ["item two"], ` ${second} i1 2 = item two.`],
    ["Issue: i1 items 1\nissue: i1 items 1.", ["item one"], " It holds i1 1 = item one."],
    ["Issue: i1\nIssue: i1 items 9", ["item one", "item two"], ` ${second} i1 1 = item one; i1 2 = item two.`],
    ["```\nIssue: i1 items 2\ndo it\n```", ["item two"], " It holds i1 2 = item two."],
  ] as const) {
    const { started } = await h.run({ resume: id, prompt: `${prompt.startsWith("`") ? "" : "go on\n"}${prompt}` });
    assert.equal(started.details.status, "running", prompt);
    assert.equal(started.content[0].text.split(`/subagent-stop ${id} to stop it.`)[1], note, prompt);
    assert.deepEqual(h.spawnRow(id)?.items, rows, prompt);
  }
});

test("a new agent whose order line names a row or an issue that does not exist starts and is told so", options, async (t) => {
  const h = await boot(t);
  appendAskItems(h.project, SESSION, h.issue, ["item one", "item two"].map((ask) => ({ ask, status: "open" })) as any);
  const two = "(open: i1 1 = item one; i1 2 = item two)";
  for (const [line, items, missing, holds] of [
    ["i1 items 1 and 9", ["item one"], `issue i1 has no row 9 ${two}`, "i1 1 = item one"],
    ["i1 items 9", [], `issue i1 has no row 9 ${two}`, "no row of the list"],
    ["i9 items 1", ["item one"], "this session has no issue i9", "i1 1 = item one"],
    ["i1 items #2", ["item one"], 'the line "Issue: i1 items #2" cannot be read (write it like "Issue: i1 items 2, 3", with every number)', "i1 1 = item one"],
  ] as const) {
    const { id, started } = await h.run({ prompt: `order\nIssue: ${line}` });
    assert.ok(started.content[0].text.endsWith(` Note: ${missing}. It holds ${holds}.`), started.content[0].text);
    assert.deepEqual(h.spawnRow(id)?.items, items);
  }
  for (const prompt of ["order", "order\nIssue: i1"]) {
    assert.doesNotMatch((await h.run({ prompt })).started.content[0].text, /Note:|It holds/);
  }
  assert.match((await h.run({ prompt: "order\nIssue: i1 items 1, 2" })).started.content[0].text,
    /stop it\. It holds i1 1 = item one; i1 2 = item two\.$/);
  h.setUi(false);
  const waited = await h.call({ agent: "writer", prompt: "order\nIssue: i1 items 9" });
  assert.match(waited.content[0].text, /WAITED[^]*\n\nNote: issue i1 has no row 9 .*\. It holds no row of the list\.$/);
});

/** An agent that has finished work for i1, a second issue to continue it for, and a row of i1 that waits on it. */
async function waitingOnFinished(t: any) {
  const h = await boot(t);
  const open = (...names: string[]): any[] => names.map((ask) => ({ ask, status: "open" }));
  appendAskItems(h.project, SESSION, h.issue, open("item one", "item two", "waits"));
  const { id } = await h.run({ prompt: "order\nIssue: i1 items 1" });
  const other = createIssue(h.project, SESSION, "Other work").issue.id;
  appendAskItems(h.project, SESSION, other, open("other one"));
  /** What the list says of the row: its label, and whether the session is given it to work on. */
  const shown = (ask = "waits", session = SESSION) => {
    const live = new Set(h.runtime.liveAgents().map((agent) => agent.spawnId));
    const rows = queueForSession(h.project, session, other, { liveSpawnIds: live }).rows;
    return [rows.find((row) => row.ask === ask)?.label,
      workable(rows, { current: other, prompt: "", passed: [], wrote: true }).some((row) => row.ask === ask)];
  };
  const recorded = (from = h.issue, session = SESSION): any =>
    loadIssue(h.project, session, from).items.find((item: any) => item.ask === "waits");
  const wait = (from = h.issue, session = SESSION) =>
    markAskRow(h.project, session, from, { item: "waits", status: "waiting", proof: `waits for ${id}` });
  const resume = async (prompt: string) => {
    const count = h.rows("prompt").length;
    const started = await h.call({ resume: id, prompt: `HOLD ${prompt}` });
    assert.equal(started.details.status, "running", started.content[0].text);
    await waitFor(() => h.rows("prompt").length > count, "the resumed run");
  };
  const ended = async (end: () => unknown = () => writeFileSync(h.release, "go")) => {
    const count = h.messages.length;
    await end();
    await waitFor(() => h.messages.length > count && h.runtime.liveAgents().length === 0, "the end of the run");
  };
  return { ...h, id, other, shown, recorded, wait, resume, ended };
}
const WAITS = ["waiting", false];
const WORKABLE = ["open", true];

for (const [how, prompt, stopped, state] of [
  ["finishes", "there", false, "returned"],
  ["is cut at its step cap", "CUT there", false, "handoff"],
  ["is stopped", "there", true, "handoff"],
] as const) {
  test(`a row waits on an agent that is continued for another issue until that run ${how}`, options, async (t) => {
    const h = await waitingOnFinished(t);
    await h.resume(`${prompt}\nIssue: ${h.other} items 1`);
    assert.deepEqual([h.spawnRow(h.id)?.state, h.spawnRow(h.id, h.other)?.state], ["returned", "running"]);
    h.wait();
    assert.deepEqual([h.recorded().status, h.recorded().waitingOn], ["waiting", h.id], "the record keeps the wait");
    assert.deepEqual(h.shown(), WAITS);
    assert.deepEqual(h.shown("item one"), WORKABLE, "the row of the earlier run is free");
    absorbSessionChecklist(h.project, SESSION, h.issue);
    assert.deepEqual(h.shown(), WAITS, "and after the list is read again");

    await h.ended(stopped ? () => h.runtime.stopAgent(h.ctx, h.id, SESSION) : undefined);
    assert.equal(h.spawnRow(h.id, h.other)?.state, state);
    assert.deepEqual([h.recorded().status, h.recorded().waitingOn], ["open", undefined]);
    assert.deepEqual(h.shown(), WORKABLE);
  });
}

test("a row that waited before the agent is continued for another issue, marked from that issue", options, async (t) => {
  const h = await waitingOnFinished(t);
  h.wait(h.other); // a carried row there; it lives in i1
  assert.equal(h.recorded().status, "waiting");
  assert.deepEqual(h.shown(), WORKABLE, "nothing runs yet");
  await h.resume(`there\nIssue: ${h.other} items 1`);
  assert.deepEqual(h.shown(), WAITS);
  await h.ended();
  assert.equal(h.recorded().status, "open");
  assert.deepEqual(h.shown(), WORKABLE);
});

test("a row that the user holds while the agent it waits on is continued stays held when that run ends", options, async (t) => {
  const h = await waitingOnFinished(t);
  await h.resume(`there\nIssue: ${h.other} items 1`);
  h.wait();
  assert.deepEqual(h.shown(), WAITS);
  const quote = "leave the third one until I say go";
  markAskRow(h.project, SESSION, h.issue, { item: "waits", status: "held", quote, typed: [{ text: quote, at: new Date().toISOString() }] });
  const HELD = ["held, go frees it", false];
  assert.deepEqual([h.recorded().status, h.recorded().quote, h.recorded().waitingOn], ["held", quote, undefined]);
  assert.deepEqual(h.shown(), HELD);
  await h.ended();
  absorbSessionChecklist(h.project, SESSION, h.issue);
  assert.deepEqual(h.shown(), HELD, "the result of the agent is no go");
  releaseUserHeld(h.project, SESSION, "go", { word: true });
  assert.deepEqual(h.shown(), WORKABLE);
});

test("a wait link in the checklist file counts too, and a row that is only open is not held", options, async (t) => {
  const h = await waitingOnFinished(t);
  const path = asksPathFor(h.project, SESSION, h.issue);
  const file = JSON.parse(readFileSync(path, "utf8"));
  file.items.find((item: any) => item.ask === "waits").status = "waiting";
  file.items.find((item: any) => item.ask === "waits").waitingOn = h.id;
  file.items.find((item: any) => item.ask === "item two").proof = `half of it came from ${h.id}`;
  await h.resume(`there\nIssue: ${h.other} items 1`);
  writeFileSync(path, JSON.stringify(file));
  absorbSessionChecklist(h.project, SESSION, h.issue);
  assert.deepEqual(h.shown(), WAITS);
  assert.deepEqual(h.shown("item two"), WORKABLE, "its text names the agent, but it does not wait");
  await h.ended();
  assert.deepEqual(h.shown(), WORKABLE);
});

test("a resume in the same issue that names other rows holds those and the rows that wait on the agent", options, async (t) => {
  const h = await waitingOnFinished(t);
  await h.resume("two\nIssue: i1 items 2");
  h.wait();
  assert.deepEqual(h.shown(), WAITS);
  assert.equal(h.shown("item two")[1], false, "the run holds the row it names");
  assert.deepEqual(h.shown("item one"), WORKABLE, "the row of the earlier run is free");
  await h.ended();
  assert.deepEqual(h.shown(), WORKABLE);
  assert.deepEqual(h.shown("item two"), WORKABLE);
});

test("a row of another session neither changes nor counts when an agent is continued", options, async (t) => {
  const h = await waitingOnFinished(t);
  const foreign = createIssue(h.project, "session-other", "Work elsewhere").issue.id;
  appendAskItems(h.project, "session-other", foreign, [{ ask: "waits", status: "waiting", waitingOn: h.id }] as any);
  const before = JSON.stringify(loadIssue(h.project, "session-other", foreign));
  await h.resume(`there\nIssue: ${h.other} items 1`);
  assert.deepEqual(h.shown(), WORKABLE, "the row of this session does not wait because another one's does");
  await h.ended();
  assert.equal(JSON.stringify(loadIssue(h.project, "session-other", foreign)), before);
});

test("a standing row stays standing while the agent that its proof names works for another issue", options, async (t) => {
  const h = await waitingOnFinished(t);
  for (const status of ["standing", "decision"]) {
    if (status === "standing") markAskRow(h.project, SESSION, h.issue, { item: "waits", status, proof: `rules by ${h.id}` });
    else updateQueueItem(h.project, SESSION, { issue: h.issue, ask: "waits" }, (item) => { item.status = status; });
    rmSync(h.release, { force: true });
    await h.resume(`there\nIssue: ${h.other} items 1`);
    assert.deepEqual(h.shown(), [status, false]);
    await h.ended();
    assert.deepEqual(h.shown(), [status, false]);
  }
});

test("an order line in a fenced block is text: the first one outside it counts", options, async (t) => {
  const h = await boot(t);
  appendAskItems(h.project, SESSION, h.issue, ["item one", "item two"].map((ask) => ({ ask, status: "open" })) as any);
  const { id } = await h.run({ prompt: "order\nIssue: i1 items 1" });
  const quoted = "The ticket said:\n```\nIssue: i42 items 1\n```\nfix that.";
  await h.run({ resume: id, prompt: `${quoted}\nIssue: i1 items 2` });
  assert.deepEqual(h.spawnRow(id)?.items, ["item two"]);
  assert.equal(h.rows("prompt").at(-1).message, quoted, "the quoted line stays in the text");
  await h.run({ resume: id, prompt: quoted });
  assert.deepEqual(h.spawnRow(id)?.items, ["item two"]);
});

test("an issue that holds only its unsplit request is held by its line without items", options, async (t) => {
  const h = await boot(t);
  appendAskItems(h.project, SESSION, h.issue, [{ ask: "item one", status: "open" }] as any);
  const { id } = await h.run({ prompt: "order\nIssue: i1 items 1" });
  const other = createIssue(h.project, SESSION, "Unsplit work").issue.id;
  assert.match(refusedText(await h.call({ resume: id, prompt: `go\nIssue: ${other} items 1` })),
    /issue i2 has no row 1 \(only its unsplit request is open: "Issue: i2" without items names it\)\./);
  await h.run({ resume: id, prompt: `go\nIssue: ${other}` });
  assert.deepEqual(h.spawnRow(id, other)?.items, ["Unsplit work"]);
});

test("the live agents decide, not a record that a crash left at running", () => {
  const issues = [{ id: "i1", state: "open", spawns: [{ id: "wf-1-ab", state: "returned" }],
    items: [{ ask: "Write it", status: "waiting", waitingOn: "wf-1-ab" }] },
  { id: "i2", state: "open", spawns: [{ id: "wf-1-ab", state: "running" }], items: [] }];
  const label = (live: string[]) => queueRows({ issues }, { liveSpawnIds: new Set(live) })[0].label;
  assert.equal(label(["wf-1-ab"]), "waiting");
  assert.equal(label([]), "open");
  issues[1].spawns[0].state = "returned";
  assert.equal(label(["wf-1-ab"]), "open", "its last run is over, the process has not gone yet");
});

test("text of the main session is never shown as the user's, whatever the user typed before and after", options, async (t) => {
  const h = await boot(t);
  const first = await h.run({ prompt: "first order" });
  const { id } = first;
  assert.deepEqual(first.message.details.userMessages, []);
  assert.doesNotMatch(first.message.content, /typed these messages/);
  const before = await h.userWrites(id, "same words");
  assert.deepEqual(before.message.details.userMessages, ["same words"]);
  assert.equal(before.options.triggerTurn, false);
  await waitFor(() => h.runtime.liveAgents().length === 0, "the user's run");

  // The same words from both sides: the data keeps them apart, not the text.
  const main = await h.run({ resume: id, prompt: "same words" });
  assert.deepEqual(main.message.details.userMessages, []);
  assert.doesNotMatch(main.message.content, /User messages to the agent|typed these messages/);
  assert.equal(main.options.triggerTurn, true);

  // The user writes while the run of the main session is going.
  await h.call({ resume: id, prompt: "HOLD main words" });
  await waitFor(() => h.rows("prompt").length === 4, "fourth prompt");
  await h.userWrites(id, "typed meanwhile");
  await waitFor(() => h.rows("steer").length === 1, "steer");
  assert.equal(h.rows("steer")[0].cap, 20, "the allowance of this run, and one more for what the user typed during it");
  const count = h.messages.length;
  writeFileSync(h.release, "go");
  await waitFor(() => h.messages.length > count, "mixed result");
  const mixed = h.messages[h.messages.length - 1];
  assert.deepEqual(mixed.message.details.userMessages, ["typed meanwhile"]);
  assert.ok(mixed.message.content.startsWith(`${subagent.formatAgentUserMessagesSection(["typed meanwhile"])}\n\nSubagent `));
  assert.equal(mixed.options.triggerTurn, true);
  await waitFor(() => h.runtime.liveAgents().length === 0, "the mixed run");

  const after = await h.userWrites(id, "typed after");
  assert.deepEqual(after.message.details.userMessages, ["typed after"]);
  assert.equal(after.options.triggerTurn, false, "a run the user continued starts no turn");

  const transcript = h.runtime.agentTranscript(id)!;
  const shown = transcript.entries.filter((entry) => entry.kind === "user").map((entry) => [entry.from, entry.text]);
  assert.deepEqual(shown, [["main", "first order"], [undefined, "same words"], ["main", "same words"], ["main", "HOLD main words"],
    [undefined, "typed meanwhile"], [undefined, "typed after"]]);
  const theme: any = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const lines = renderTranscriptLines(transcript, { width: 80, theme, name: "coder", spawnId: id });
  assert.ok(lines.some((line) => line.includes("main> first order")));
  assert.ok(lines.some((line) => line.includes("main> HOLD main words")));
  assert.equal(lines.some((line) => line.includes("user> HOLD main words")), false);
  assert.ok(lines.some((line) => line.includes("user> typed meanwhile")));
});

test("a resume that cannot be is refused with one plain sentence", options, async (t) => {
  const h = await boot(t);
  assert.equal(refusedText(await h.call({ resume: "wf-0-none", prompt: "go on" })),
    "No finished agent wf-0-none is kept any more; start a new agent with what is left.");

  const { id } = await h.run({ prompt: "first order" });
  assert.equal(refusedText(await h.call({ agent: "writer", resume: id, prompt: "go on" })),
    `Agent ${id} is a coder, not a writer; name coder to continue it.`);
  assert.equal(refusedText(await h.call({ resume: id, prompt: "go on" }, "session-other")),
    `Agent ${id} belongs to another session and cannot be continued from this one.`);
  assert.equal(refusedText(await h.call({ resume: id, prompt: " \n" })),
    `The prompt is empty; write the next action for agent ${id}.`);

  await h.call({ resume: id, prompt: "HOLD go on" });
  assert.equal(refusedText(await h.call({ resume: id, prompt: "go on" })),
    `Agent ${id} is still running; its result arrives by itself.`);
  await waitFor(() => h.rows("prompt").length === 2, "running again");
  await h.runtime.stopAgent(h.ctx, id, SESSION);
  assert.equal(refusedText(await h.call({ resume: id, prompt: "go on" })),
    `The user stopped agent ${id}, so it is not continued.`);

  const other = await h.run({ prompt: "second order" });
  await h.runtime.stopAllAgents(h.ctx, SESSION); // the user takes the finished agent off the list
  assert.match(refusedText(await h.call({ resume: other.id, prompt: "go on" })), /^The user stopped agent /);

  const juror = await h.run({ agent: "juror", prompt: "judge" });
  assert.equal(refusedText(await h.call({ agent: "juror", resume: juror.id, prompt: "go on" })),
    "A juror is not continued; each one judges once.");
  assert.match(refusedText(await h.call({ resume: juror.id, prompt: "go on" })), /^A juror is not continued/);
  assert.equal(h.rows("start").length, 4, "no refused call started a child");
});

test("a blank resume is a new agent", options, async (t) => {
  const h = await boot(t);
  const first = await h.run({ prompt: "first order" });
  assert.notEqual((await h.run({ resume: "", prompt: "second order" })).id, first.id);
});

const cutNote = (id: string, cap: number): string =>
  `The coder subagent (${id}) used all ${cap} of its steps, so its reply may describe unfinished work. If ` +
  `anything is left, continue that same agent: call \`subagent\` with resume "${id}" and the next action. It ` +
  "keeps its context and gets a fresh allowance. A new agent would start the work over.";
const failedNote = (id: string): string =>
  `The coder subagent (${id}) was cut at its step cap before, and this run did not finish either, so its work may ` +
  `be unfinished. If anything is left, continue that same agent: call \`subagent\` with resume "${id}" and the next ` +
  "action. It keeps its context and gets a fresh allowance. A new agent would start the work over.";
const refusal = (...ids: string[]): string =>
  "Stopped once: a coder subagent used all of its steps on this work and still holds its context " +
  `(${ids.join(", ")}). Continue it by calling \`subagent\` with resume, that id and the next action. If it had ` +
  "finished, or this order is different work, run the same call again; it will pass.";

test("the result of a cut agent ends with one note that names the call to continue it", options, async (t) => {
  const h = await boot(t);
  const aborted = await h.run({ prompt: "CUT order" });
  assert.equal(aborted.message.details.status, "aborted");
  assert.ok(aborted.message.content.endsWith(`\n\n${cutNote(aborted.id, 10)}`), aborted.message.content);
  const again = await h.run({ resume: aborted.id, prompt: "CUT again" });
  assert.ok(again.message.content.endsWith(`\n\n${cutNote(aborted.id, 10)}`));
  assert.equal(again.message.content.split("used all").length, 2);
  const done = await h.run({ resume: aborted.id, prompt: "finish" });
  assert.doesNotMatch(done.message.content, /used all/);
});

test("no note for a run that ended by itself, on its last step, for a juror, or for an agent that is not kept", options, async (t) => {
  const h = await boot(t);
  for (const params of [{ prompt: "order" }, { prompt: "LAST order" }, { prompt: "LEFT order" }, { agent: "juror", prompt: "CUT judge" }]) {
    const result = await h.run(params);
    assert.doesNotMatch(result.message.content, /used all|resume/, params.prompt);
  }
  // Without a window the call waits for the agent, which is gone afterwards.
  h.setUi(false);
  const waited = await h.call({ prompt: "CUT order" });
  assert.equal(waited.details.status, "aborted");
  assert.doesNotMatch(waited.content[0].text, /used all|resume/);
  assert.match(refusedText(await h.call({ resume: waited.details.spawnId, prompt: "go on" })), /^No finished agent /);
});

test("an agent that answered on its last step is not cut: partial, usual time on the list, no refusal", options, async (t) => {
  const h = await boot(t);
  const left = await h.run({ prompt: "LEFT order" });
  assert.equal(left.message.details.status, "partial");
  assert.match(left.message.content, /Partial note: wrapped up at the step cap, may be unfinished, see Left$/);
  await h.run({ prompt: "order" }); // not refused
  assert.deepEqual(h.runtime.listedAgentSnapshots(SESSION, "main", Date.now() + 6 * 60_000), []);
});

test("a cut agent stays cut until a run finishes its work, whoever continues it", options, async (t) => {
  const h = await boot(t);
  const cut = await h.run({ prompt: "CUT order" });
  const failed = await h.run({ resume: cut.id, prompt: "FAIL now" });
  assert.equal(failed.message.details.status, "failed");
  assert.ok(failed.message.content.endsWith(`\n\n${failedNote(cut.id)}`), failed.message.content);
  assert.equal(refusedText(await h.call({ prompt: "order" })), refusal(cut.id), "it was not told before");

  // The 30 minutes begin again with the end of the failed run; what was told once stays told.
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  Date.now = () => realNow() + 20 * 60_000;
  const byUser = await h.userWrites(cut.id, "FAIL again");
  assert.ok(byUser.message.content.endsWith(`\n\n${failedNote(cut.id)}`), byUser.message.content);
  await waitFor(() => h.runtime.liveAgents().length === 0, "the user's run");
  Date.now = realNow;
  const minutes = (count: number) => h.runtime.listedAgentSnapshots(SESSION, "main", realNow() + count * 60_000).length;
  assert.equal(minutes(45), 1);
  await h.run({ agent: "coder", prompt: "order" }); // not refused a second time

  const anew = await h.run({ resume: cut.id, prompt: "CUT again" });
  assert.ok(anew.message.content.endsWith(`\n\n${cutNote(cut.id, 10)}`));
  assert.equal(refusedText(await h.call({ prompt: "order" })), refusal(cut.id), "cut anew by the cap");

  const done = await h.run({ resume: cut.id, prompt: "LEFT order" });
  assert.doesNotMatch(done.message.content, /step cap before|used all/);
  assert.deepEqual(h.runtime.listedAgentSnapshots(SESSION, "main", realNow() + 6 * 60_000), [], "a run that finishes takes the mark away");
});

test("a cut agent is kept for 30 minutes, or longer when the setting asks for it", options, async (t) => {
  const h = await boot(t);
  const cut = await h.run({ prompt: "CUT order" });
  const plain = await h.run({ agent: "writer", prompt: "order" });
  const minutes = (count: number) => h.runtime.listedAgentSnapshots(SESSION, "main", Date.now() + count * 60_000)
    .map((row) => row.spawnId);
  assert.deepEqual(minutes(4), [cut.id, plain.id]);
  assert.deepEqual(minutes(6), [cut.id]);
  process.env.PI_WORKFORCE_FINISHED_TTL_MS = "50";
  assert.deepEqual(minutes(29), [cut.id], "a shorter setting does not shorten it");
  process.env.PI_WORKFORCE_FINISHED_TTL_MS = String(60 * 60_000);
  assert.deepEqual(minutes(59), [cut.id]);
  assert.equal(h.runtime.liveAgents().length + h.runtime.agentSnapshots(SESSION).length, 0, "it counts as no running agent");
  delete process.env.PI_WORKFORCE_FINISHED_TTL_MS;
  assert.deepEqual(minutes(31), []);
});

test("a fresh agent of the cut role is refused once, then the same call passes", options, async (t) => {
  const h = await boot(t);
  const cut = await h.run({ prompt: "CUT order" });
  await h.run({ agent: "writer", prompt: "order" }); // another role passes and spends nothing
  assert.equal(refusedText(await h.call({ prompt: "order" })), refusal(cut.id));
  assert.equal(h.rows("start").length, 2, "nothing was started");
  assert.equal(loadIssue(h.project, SESSION, h.issue).spawns.length, 2);
  await h.run({ prompt: "order" });

  // Every cut agent is named in one refusal, and two calls of one message get one refusal together.
  const second = await h.run({ prompt: "CUT order" });
  const results = await Promise.all([h.call({ prompt: "one" }), h.call({ prompt: "two" })]);
  assert.deepEqual(results.map((result) => result.details.status).sort(), ["refused", "running"]);
  assert.equal(refusedText(results.find((result) => result.details.status === "refused")), refusal(second.id));
});

test("two cut agents are named in one refusal", options, async (t) => {
  const h = await boot(t);
  const started = [await h.call({ prompt: "CUT one" }), await h.call({ prompt: "CUT two" })];
  await waitFor(() => h.messages.length === 2, "both results");
  const text = refusedText(await h.call({ prompt: "order" }));
  for (const { details } of started) assert.ok(text.includes(details.spawnId));
  await h.run({ prompt: "order" });
});

test("no refusal for a resume, another issue, an old cut, a continued, a stopped or a finished agent", options, async (t) => {
  const h = await boot(t);
  const cut = await h.run({ prompt: "CUT order" });
  await h.run({ resume: cut.id, prompt: "finish" });
  await h.run({ prompt: "after it was continued" });
  await h.run({ prompt: "LAST order" });
  await h.run({ prompt: "after a finished one" });

  const old = await h.run({ prompt: "CUT order" });
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  Date.now = () => realNow() + 31 * 60_000;
  await h.run({ prompt: "31 minutes later" });
  Date.now = realNow;
  assert.equal(refusedText(await h.call({ prompt: "order" })), refusal(old.id), "it was not told before");

  await h.call({ prompt: "HOLD CUT order" });
  await waitFor(() => h.runtime.liveAgentPids().length === 1, "held agent");
  const count = h.messages.length;
  await h.runtime.stopAllAgents(h.ctx, SESSION);
  await waitFor(() => h.messages.length > count, "stopped result");
  assert.match(h.messages[count].message.content, /stopped by user\.$/);
  await h.run({ prompt: "after a stopped one" });

  await h.run({ prompt: "CUT order" });
  createIssue(h.project, SESSION, "Other work");
  await h.run({ prompt: "for the other issue" });
});
