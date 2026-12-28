// A mark on a carried row stays. Copies of the row in other checklist files count only when the
// session edits them, and the loop does not hand out a row again after a round without news.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  absorbAllSessionChecklists, absorbSessionChecklist, createIssue, finishSpawn, loadIssue, loadLatestWork,
  markAskRow, queueForSession, releaseUserHeld, startSpawn, writeQueueFile,
} from "../pwf/plugin/issues.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const S = "ses-mark";
const PUMP = "Repair the pump";
const DOOR = "Paint the door";
const OLD_PROOF = "waitingOn the reviewer of the pump";

function isolated(t: any): { project: string; bg: string } {
  const root = mkdtempSync(join(tmpdir(), "pwf-mark-kept-"));
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("PI_WORKFORCE_")) delete process.env[key];
  for (const name of ["home", "agent", "project", "subagents", "bg"]) mkdirSync(join(root, name));
  Object.assign(process.env, { HOME: join(root, "home"), PI_CODING_AGENT_DIR: join(root, "agent"),
    WORKFORCE_SUBAGENTS_DIR: join(root, "subagents"), WORKFORCE_BG_DIR: join(root, "bg"),
    PI_WORKFORCE_GATE: "off", PI_WORKFORCE_JURY: "off", PI_WORKFORCE_BG: "off" });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  return { project: join(root, "project"), bg: join(root, "bg") };
}

const asksPath = (project: string, issue: string, session = S) =>
  join(project, ".pi", "workforce", "asks", `${session}.${issue}.json`);
const readAsks = (project: string, issue: string, session = S) =>
  JSON.parse(readFileSync(asksPath(project, issue, session), "utf8"));
function editAsks(project: string, issue: string, change: (data: any) => void, session = S): void {
  const data = readAsks(project, issue, session);
  change(data);
  writeFileSync(asksPath(project, issue, session), JSON.stringify(data, null, 2) + "\n");
}
const rowOf = (project: string, issue: string, ask = PUMP, session = S): any =>
  loadIssue(project, session, issue).items.find((item: any) => item.ask === ask);
const copyIn = (project: string, issue: string, ask = PUMP): any =>
  readAsks(project, issue).carried.find((row: any) => row.ask === ask);

/** One issue with two open rows, then four more whose files each carry a copy of both. */
function fiveIssues(project: string): void {
  createIssue(project, S, "Repair the pump and paint the door");
  editAsks(project, "i1", (data) => {
    data.items = [{ ask: PUMP, status: "open", proof: OLD_PROOF }, { ask: DOOR, status: "open" }];
  });
  absorbSessionChecklist(project, S, "i1");
  for (const name of ["two", "three", "four", "five"]) createIssue(project, S, `Look at part ${name}`);
  absorbAllSessionChecklists(project, S);
  for (const issue of ["i2", "i3", "i4", "i5"]) assert.equal(copyIn(project, issue)?.status, "open");
}

function round(project: string): void {
  absorbAllSessionChecklists(project, S);
  writeQueueFile(project, S, "i5");
}

for (const status of ["blocked", "waiting", "waiting: user", "standing", "working", "done", "answered", "dropped"]) {
  test(`a carried row marked ${status} keeps the mark while older files hold copies of it`, { concurrency: false }, (t) => {
    const { project } = isolated(t);
    fiveIssues(project);
    const proof = "The valve arrives next week";
    assert.equal(markAskRow(project, S, "i5", { item: PUMP, status, proof }).targetIssue, "i1");
    for (let n = 1; n <= 5; n += 1) {
      const home = readAsks(project, "i1").items.find((row: any) => row.ask === PUMP);
      if (["done", "answered", "dropped"].includes(status)) assert.equal(home, undefined, `round ${n}: finished rows leave the file`);
      else assert.deepEqual([home.status, home.proof], [status, proof], `round ${n}: the home file agrees`);
      round(project);
      const row = rowOf(project, "i1");
      assert.deepEqual([row.status, row.proof], [status, proof], `round ${n}`);
      assert.equal(rowOf(project, "i1", DOOR).status, "open", `round ${n}: the other row is untouched`);
    }
  });
}

test("a direct edit of a carried copy counts, in the current file and in an older one", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  fiveIssues(project);
  editAsks(project, "i5", (data) => Object.assign(data.carried.find((row: any) => row.ask === PUMP),
    { status: "blocked", proof: "No valve" }));
  editAsks(project, "i3", (data) => { data.carried.find((row: any) => row.ask === DOOR).status = "standing"; });
  for (let n = 1; n <= 4; n += 1) {
    round(project);
    assert.deepEqual([rowOf(project, "i1").status, rowOf(project, "i1").proof], ["blocked", "No valve"], `round ${n}`);
    assert.equal(rowOf(project, "i1", DOOR).status, "standing", `round ${n}`);
  }
});

for (const status of ["done", "answered", "dropped", "waiting: user"]) {
  test(`an old copy of the list written back does not undo ${status}`, { concurrency: false }, (t) => {
    const { project } = isolated(t);
    fiveIssues(project);
    const [home, copy] = ["i1", "i5"].map((issue) => readAsks(project, issue));
    markAskRow(project, S, "i5", { item: PUMP, status, proof: "Seen to" });
    round(project);
    for (let n = 1; n <= 3; n += 1) {
      // As the file was, and as the model remembers it: without the fields the plugin adds.
      editAsks(project, "i1", (data) => { data.items = n === 1 ? home.items
        : home.items.map(({ ask, status, proof }: any) => ({ ask, status, ...(proof ? { proof } : {}) })); });
      editAsks(project, "i5", (data) => { data.carried = copy.carried; });
      round(project);
      const row = rowOf(project, "i1");
      assert.deepEqual([row.status, row.proof], [status, "Seen to"], `round ${n}`);
      assert.equal(rowOf(project, "i1", DOOR).status, "open", `round ${n}`);
      const left = readAsks(project, "i1").items.find((item: any) => item.ask === PUMP);
      assert.equal(left?.status, status === "waiting: user" ? status : undefined, `round ${n}: the file agrees`);
    }
  });
}

test("an edit that says something new still reopens a finished row, and so does workforce_done", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  fiveIssues(project);
  const finish = () => { markAskRow(project, S, "i1", { item: PUMP, status: "done", proof: "Repaired" }); round(project); };
  finish();
  editAsks(project, "i1", (data) => { data.items.push({ ask: PUMP, status: "open", proof: "It leaks again" }); });
  round(project);
  assert.deepEqual([rowOf(project, "i1").status, rowOf(project, "i1").proof], ["open", "It leaks again"]);
  finish();
  editAsks(project, "i1", (data) => { data.items.push({ ask: PUMP, status: "blocked" }); });
  round(project);
  assert.equal(rowOf(project, "i1").status, "blocked");
  finish();
  markAskRow(project, S, "i1", { item: PUMP, status: "open" });
  round(project);
  assert.equal(rowOf(project, "i1").status, "open");
});

test("a whole message that was marked done through a copy stays done", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const message = "Repair the pump and paint the door";
  createIssue(project, S, message);
  markAskRow(project, S, "i1", { item: DOOR, status: "open" });
  createIssue(project, S, "Look at part two");
  absorbAllSessionChecklists(project, S);
  markAskRow(project, S, "i2", { item: message, status: "done", proof: "Split up" });
  for (let n = 1; n <= 4; n += 1) {
    absorbAllSessionChecklists(project, S);
    writeQueueFile(project, S, "i2");
    assert.equal(rowOf(project, "i1", message)?.status ?? "done", "done", `round ${n}`);
    assert.equal(rowOf(project, "i1", DOOR).status, "open", `round ${n}`);
  }
});

test("a carried mark made with the write tool counts", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(project);
  await host.emit("input", { source: "interactive", text: "Repair the pump and then paint the door of the house" });
  editAsks(project, "i1", (data) => { data.items = [{ ask: PUMP, status: "open" }, { ask: DOOR, status: "open" }]; });
  await host.emit("input", { source: "interactive", text: "Look at the second part of the house and report" });
  const path = asksPath(project, "i2");
  const call = { toolName: "write", toolCallId: "w1", input: { path }, args: { path } };
  await host.emit("tool_call", call);
  editAsks(project, "i2", (data) => { data.carried.find((row: any) => row.ask === PUMP).status = "blocked"; });
  await host.emit("tool_result", { ...call, content: [], isError: false });
  await host.emit("tool_execution_end", { ...call, isError: false, result: {} });
  for (let n = 1; n <= 4; n += 1) {
    assert.equal(rowOf(project, "i1").status, "blocked", `round ${n}`);
    absorbAllSessionChecklists(project, S);
    writeQueueFile(project, S, "i2");
  }
  await host.shutdown();
});

test("a later edit of the home file wins over the mark and over every copy", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  fiveIssues(project);
  markAskRow(project, S, "i5", { item: PUMP, status: "blocked", proof: "No valve" });
  round(project);
  editAsks(project, "i1", (data) => Object.assign(data.items.find((row: any) => row.ask === PUMP),
    { status: "open", proof: "The valve is here" }));
  for (let n = 1; n <= 4; n += 1) {
    round(project);
    assert.deepEqual([rowOf(project, "i1").status, rowOf(project, "i1").proof], ["open", "The valve is here"], `round ${n}`);
  }
});

test("a second mark with the same status brings its new proof along", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  fiveIssues(project);
  markAskRow(project, S, "i5", { item: PUMP, status: "blocked", proof: "No valve" });
  markAskRow(project, S, "i5", { item: PUMP, status: "blocked", proof: "No valve and no key" });
  round(project);
  assert.equal(rowOf(project, "i1").proof, "No valve and no key");
});

test("the next user message frees a held row, and a mark made after that stays", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(project);
  fiveIssues(project);
  markAskRow(project, S, "i5", { item: PUMP, status: "waiting: user", proof: "Ask first" });
  round(project);
  await host.emit("input", { source: "interactive", text: "The colour of the door is blue, see the plan for it" });
  assert.equal(rowOf(project, "i1").status, "open");
  const current = loadLatestWork(project, S)!.issue.id;
  markAskRow(project, S, current, { item: PUMP, status: "blocked", proof: "No valve" });
  for (let n = 1; n <= 4; n += 1) {
    absorbAllSessionChecklists(project, S);
    writeQueueFile(project, S, current);
    assert.equal(rowOf(project, "i1").status, "blocked", `round ${n}`);
  }
  await host.shutdown();
});

test("a mark on another session's row holds against both sessions' files", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  createIssue(project, "ses-other", "Oil the gate and lock it");
  editAsks(project, "i1", (data) => { data.items = [{ ask: "Oil the gate", status: "open" }, { ask: "Lock it", status: "open" }]; }, "ses-other");
  absorbSessionChecklist(project, "ses-other", "i1");
  const carried = { issue: "i1", session: "ses-other", ask: "Oil the gate", status: "open" };
  for (const name of ["one", "two", "three"]) {
    const { issue } = createIssue(project, S, `Look at part ${name}`);
    editAsks(project, issue.id, (data) => { data.carried.push({ ...carried }); });
  }
  absorbAllSessionChecklists(project, S);
  markAskRow(project, S, "i3", { item: "Oil the gate", status: "blocked", proof: "No oil" });
  for (let n = 1; n <= 4; n += 1) {
    const home = readAsks(project, "i1", "ses-other").items.find((row: any) => row.ask === "Oil the gate");
    assert.deepEqual([home.status, home.proof], ["blocked", "No oil"], `round ${n}: home file`);
    absorbAllSessionChecklists(project, S);
    absorbAllSessionChecklists(project, "ses-other");
    const row = rowOf(project, "i1", "Oil the gate", "ses-other");
    assert.deepEqual([row.status, row.proof], ["blocked", "No oil"], `round ${n}`);
  }
});

test("a returned agent's write does not undo a later mark, nor lose an edit that was still unread", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  fiveIssues(project);
  startSpawn(project, S, "i1", { id: "wf-1", agent: "coder", description: "pump", state: "running", childSession: "wf-1" });
  editAsks(project, "i1", (data) => { data.items[0] = { ask: PUMP, status: "waiting", waitingOn: "wf-1" }; });
  round(project);
  assert.deepEqual([rowOf(project, "i1").status, rowOf(project, "i1").waitingOn], ["waiting", "wf-1"]);
  editAsks(project, "i1", (data) => { data.items[1].status = "standing"; });
  finishSpawn(project, S, "i1", "wf-1", "returned");
  markAskRow(project, S, "i5", { item: PUMP, status: "blocked", proof: "No valve" });
  for (let n = 1; n <= 4; n += 1) {
    round(project);
    assert.equal(rowOf(project, "i1").status, "blocked", `round ${n}`);
    assert.equal(rowOf(project, "i1", DOOR).status, "standing", `round ${n}`);
  }
});

test("a new proof is judged without the old text or link of an agent that has returned", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  createIssue(project, S, "Repair the pump and paint the door");
  startSpawn(project, S, "i1", { id: "wf-1", agent: "reviewer", description: "pump", state: "running", childSession: "wf-1" });
  editAsks(project, "i1", (data) => { data.items = [
    { ask: PUMP, status: "waiting", waitingOn: "wf-1", reason: "waiting for the reviewer agent", proof: OLD_PROOF },
    { ask: DOOR, status: "waiting", waitingOn: "wf-1", reason: "waiting for the reviewer agent", proof: OLD_PROOF }]; });
  absorbSessionChecklist(project, S, "i1");
  createIssue(project, S, "Look at part two");
  absorbAllSessionChecklists(project, S);
  // One mark on the row's own file, one through a carried copy, both while the agent still runs.
  markAskRow(project, S, "i1", { item: PUMP, status: "blocked", proof: "The valve arrives next week" });
  markAskRow(project, S, "i2", { item: DOOR, status: "blocked", proof: "The paint arrives next week" });
  finishSpawn(project, S, "i1", "wf-1", "returned");
  for (let n = 1; n <= 4; n += 1) {
    absorbAllSessionChecklists(project, S);
    writeQueueFile(project, S, "i2");
    for (const ask of [PUMP, DOOR]) {
      assert.equal(rowOf(project, "i1", ask).status, "blocked", `round ${n}: ${ask}`);
      assert.equal(queueForSession(project, S, "i2").rows.find((row: any) => row.ask === ask)?.status, "blocked", `round ${n}: ${ask}`);
    }
  }
});

async function createHost(project: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc", model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => S },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {}, sendUserMessage: async () => {}, sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const emit = async (name: string, event: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
    return result;
  };
  return { emit, shutdown: () => emit("session_shutdown", {}),
    mark: (item: string, status: string, proof?: string) => tools.get("workforce_done")
      .execute("call", { item, status, ...(proof ? { proof } : {}) }, undefined, undefined, ctx) };
}
type Host = Awaited<ReturnType<typeof createHost>>;

/** Start one message with these rows. */
async function startList(host: Host, project: string, asks: string[]): Promise<void> {
  await host.emit("input", { source: "interactive", text: "Please work through the whole list of repairs in the house" });
  editAsks(project, "i1", (data) => { data.items = asks.map((ask) => ({ ask, status: "open" })); });
  absorbAllSessionChecklists(project, S);
}

/** Play turns until the loop ends or gives the user the choice; returns what each hand-out said. */
async function play(host: Host, turn: (handOut: string, n: number) => unknown): Promise<string[]> {
  const handOuts: string[] = [];
  for (let n = 0; n < 40; n += 1) {
    const event = { message: { role: "assistant", content: [{ type: "text", text: "Repair, paint and oil: noted." }] },
      entries: [], toolResults: [] };
    const result = await host.emit("turn_end", event);
    const text = (result?.entries ?? []).filter((entry: any) => /^workforce-(?:loop|cap)$/.test(entry?.customType)).at(-1)?.content;
    if (!result?.continue || !text) return handOuts;
    handOuts.push(text);
    await turn(text, n);
  }
  return handOuts;
}
const count = (handOuts: string[], pattern: RegExp) => handOuts.filter((text) => pattern.test(text)).length;
const reopen = (project: string, ask: string) => editAsks(project, "i1", (data) => {
  data.items = data.items.filter((row: any) => row.ask !== ask).concat({ ask, status: "open", proof: "old text" });
});

for (const busy of [false, true]) {
  test(`rows whose marks keep flipping back are not handed out again${busy ? " while a script runs" : ""}`, { concurrency: false }, async (t) => {
    const { project, bg } = isolated(t);
    const host = await createHost(project);
    await startList(host, project, [PUMP, DOOR]);
    if (busy) {
      writeFileSync(join(bg, "state.json"), JSON.stringify({ version: 1, notices: [],
        jobs: [{ id: "own", pid: process.pid, startTime: null, state: "running", session: S }] }));
    }
    const handOuts = await play(host, async (text) => {
      for (const ask of [PUMP, DOOR]) if (rowOf(project, "i1", ask).status === "blocked") reopen(project, ask);
      if (/PLAN THIS ASK/.test(text)) return;
      for (const ask of [PUMP, DOOR]) if (text.includes(ask)) await host.mark(ask, "blocked", "Waits for the shop");
    });
    for (const ask of [PUMP, DOOR]) {
      assert.equal(count(handOuts, new RegExp("The ask you planned is: " + ask)), 1, handOuts.join("\n--\n"));
      assert.ok(count(handOuts, new RegExp(ask + ".*once more", "s")) <= 1);
    }
    assert.ok(handOuts.length <= 6, `${handOuts.length} hand-outs`);
    await host.shutdown();
  });
}

test("two rows marked while they are only planned do not take turns forever when the marks flip back", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(project);
  await startList(host, project, [PUMP, DOOR]);
  const handOuts = await play(host, async (text) => {
    for (const ask of [PUMP, DOOR]) if (rowOf(project, "i1", ask).status === "blocked") reopen(project, ask);
    for (const ask of [PUMP, DOOR]) if (text.includes(ask)) await host.mark(ask, "blocked", "Waits for the shop");
  });
  assert.equal(count(handOuts, /PLAN THIS ASK/), 2, handOuts.join("\n--\n"));
  assert.ok(handOuts.length <= 6, `${handOuts.length} hand-outs`);
  await host.shutdown();
});

test("a row marked waiting on something outside is worked once", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(project);
  await startList(host, project, [PUMP, DOOR]);
  const handOuts = await play(host, async (text) => {
    if (/PLAN THIS ASK/.test(text)) return;
    for (const ask of [PUMP, DOOR]) if (text.includes(ask)) await host.mark(ask, "waiting", "Waits for the shop");
  });
  for (const ask of [PUMP, DOOR]) assert.equal(count(handOuts, new RegExp("The ask you planned is: " + ask)), 1);
  assert.ok(handOuts.length <= 6, handOuts.join("\n--\n"));
  await host.shutdown();
});

test("a healthy list is worked to the end, with a row split and one blocked on the way", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(project);
  const asks = ["Repair one", "Repair two", "Repair three", "Repair four", "Repair five", "Repair six"];
  await startList(host, project, asks);
  const worked: string[] = [];
  await play(host, async (text) => {
    const ask = /The ask you planned is: (Repair \w+|Order a part)/.exec(text)?.[1];
    if (!ask) return;
    worked.push(ask);
    if (ask === "Repair two" && !worked.includes("Order a part")) {
      if (worked.filter((name) => name === ask).length === 1) await host.mark("Order a part", "open");
      else await host.mark(ask, "done", "Repaired");
    } else await host.mark(ask, ask === "Repair three" ? "blocked" : "done", "Seen to");
  });
  const left = loadIssue(project, S, "i1").items.filter((item: any) => item.status !== "done").map((item: any) => item.ask);
  assert.deepEqual(left, ["Repair three"], worked.join(", "));
  assert.equal(worked.filter((ask) => ask === "Repair two").length, 2, "a row that was split comes back");
  await host.shutdown();
});
