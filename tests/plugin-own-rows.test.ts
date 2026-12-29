// A session shows and works only its own rows. Work of another session moves here through a handoff only.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  absorbAllSessionChecklists, absorbSessionChecklist, carriedDocket, createIssue, loadIssue, markAskRow,
  queueForSession, writeQueueFile,
} from "../pwf/plugin/issues.ts";
import { withStateLock, writeOwnedJson } from "../pwf/plugin/state.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const ENGINE = join(dirname(dirname(fileURLToPath(import.meta.url))), "pwf/bin/handoff_engine.py");
const S = "ses-own";
const QUIET = "ses-quiet";
const BUSY = "ses-busy";
const alone = { concurrency: false };

const asksPath = (project: string, issue: string, session = S) =>
  join(project, ".pi/workforce/asks", `${session}.${issue}.json`);
const readAsks = (project: string, issue: string, session = S) =>
  JSON.parse(readFileSync(asksPath(project, issue, session), "utf8"));
function editAsks(project: string, issue: string, change: (data: any) => void, session = S): void {
  const data = readAsks(project, issue, session);
  change(data);
  writeFileSync(asksPath(project, issue, session), JSON.stringify(data, null, 2) + "\n");
}
const recordPath = (project: string, session: string, issue: string) =>
  join(project, ".pi/workforce/issues", `${session}.${issue}.json`);
/** The issue records of the other sessions, as they are on disk. */
const records = (project: string) => readdirSync(join(project, ".pi/workforce/issues"))
  .filter((name) => !name.startsWith(S + ".") && name !== "index.json")
  .map((name) => [name, readFileSync(join(project, ".pi/workforce/issues", name), "utf8")]);
const statuses = (project: string, session: string, issue = "i1") =>
  Object.fromEntries(loadIssue(project, session, issue).items.map((item: any) => [item.ask, item.status]));
const asksOf = (rows: any[]) => rows.map((row) => row.ask);

/** A quiet session with an open, a blocked and an unsplit row, and one that is at work. */
function setUp(t: any): string {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(PI_WORKFORCE_|PWF_|OWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  const root = mkdtempSync(join(tmpdir(), "pwf-own-rows-"));
  for (const [key, name] of [["HOME", "home"], ["PI_CODING_AGENT_DIR", "agent"], ["WORKFORCE_SUBAGENTS_DIR", "sub"],
    ["WORKFORCE_BG_DIR", "bg"], ["WORKFORCE_HEAVY_DIR", "heavy"]]) {
    mkdirSync(join(root, name));
    process.env[key] = join(root, name);
  }
  Object.assign(process.env, { PI_WORKFORCE_GATE: "off", PI_WORKFORCE_JURY: "off", PI_WORKFORCE_BG: "off" });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  const project = join(root, "project");
  mkdirSync(project);
  for (const session of [QUIET, BUSY]) {
    createIssue(project, session, `Oil the gate of ${session} and lock it`);
    editAsks(project, "i1", (data) => { data.items = [
      { ask: `Oil the gate of ${session}`, status: "open" }, { ask: `Lock the gate of ${session}`, status: "blocked" },
      { ask: `Oil the hinge of ${session}`, status: "open" }]; }, session);
    absorbSessionChecklist(project, session, "i1");
    createIssue(project, session, `Repair the bell of ${session} without delay`);
  }
  for (const issue of ["i1", "i2"]) {
    const path = recordPath(project, QUIET, issue);
    const record = JSON.parse(readFileSync(path, "utf8"));
    record.createdAt = record.updatedAt = "2026-11-20T00:00:00Z";
    withStateLock(project, () => writeOwnedJson(project, path, record, "test"));
  }
  return project;
}

async function host(t: any, project: string, reason = "new") {
  const handlers = new Map<string, any[]>();
  const tools = new Map<string, any>();
  const lists: string[] = [];
  const ctx: any = { cwd: project, hasUI: true, mode: "rpc", model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => S, getEntries: () => [], getBranch: () => [] }, abort: async () => {},
    ui: { notify() {}, setStatus() {}, select: async () => undefined, input: async () => undefined,
      setWidget: (_name: string, value: any) => { if (Array.isArray(value)) lists.push(value.join("\n")); } } };
  const pi: any = {
    on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {}, getActiveTools: () => [],
    sendUserMessage: async () => {}, sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const emit = async (name: string, event: any = {}) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
    return result;
  };
  await emit("session_start", { reason });
  const stop = () => emit("session_shutdown");
  t.after(stop);
  return { lists, emit, stop,
    say: (text: string) => emit("input", { source: "interactive", text }),
    prompt: async () => {
      const sections: Record<string, string> = {};
      await emit("before_agent_start", { systemPromptOptions: { sections } });
      return sections;
    },
    done: (item: string) => tools.get("workforce_done").execute("c", { item, status: "done", proof: "seen" }, undefined, undefined, ctx),
    turn: async (text: string) => {
      const event: any = { message: { role: "assistant", content: [{ type: "text", text }] }, entries: [], toolResults: [] };
      const result = await emit("turn_end", event);
      return { continue: Boolean(result?.continue), text: JSON.stringify(result?.entries ?? event.entries) };
    } };
}
const FOREIGN = /ses-quiet|ses-busy/;

test("the list, its count, the widget, the system prompt and the file hold own rows only", alone, async (t) => {
  const project = setUp(t);
  const before = records(project);
  const h = await host(t, project);
  await h.say("Paint the fence and the door and the shed");
  const own = ["one", "two", "three", "four", "five", "six", "seven"].map((name) => `Paint part ${name}`);
  editAsks(project, "i1", (data) => { data.items = own.map((ask) => ({ ask, status: "open" })); });
  absorbSessionChecklist(project, S, "i1");
  assert.deepEqual(asksOf(queueForSession(project, S, "i1").rows), own);
  const sections = await h.prompt();
  assert.match(sections["workforce-work-list"], /and 2 more items/);
  assert.match(h.lists.at(-1)!, /and 2 more items/);
  await h.say("Then sweep the yard behind the shed");
  await h.prompt();
  const file = readAsks(project, "i2");
  assert.equal(file.carried.length, 4, "the head is the new message and four earlier rows of this session");
  for (const text of [JSON.stringify(sections), JSON.stringify(await h.prompt()), ...h.lists, JSON.stringify(file)]) {
    assert.doesNotMatch(text, FOREIGN);
  }
  assert.deepEqual(records(project), before);
});

test("rows that an older version carried leave the file and keep their status at home", alone, async (t) => {
  const project = setUp(t);
  const h = await host(t, project);
  await h.say("Paint the fence behind the shed");
  const before = records(project);
  const old = [QUIET, BUSY].flatMap((session) => [
    { issue: "i1", session, ask: `Oil the gate of ${session}`, status: "open" },
    { issue: "i1", session, ask: `Lock the gate of ${session}`, status: "waiting: user" },
    { issue: "i1", session, ask: `Oil the hinge of ${session}`, status: "done" }]);
  editAsks(project, "i1", (data) => { data.carried = old; });
  await h.say("Then sweep the yard");
  for (const issue of ["i1", "i2"]) assert.doesNotMatch(JSON.stringify(readAsks(project, issue)), FOREIGN, issue);
  assert.doesNotMatch(JSON.stringify(await h.prompt()), FOREIGN);
  // Also when the text of such a row is marked before anything has read the file.
  editAsks(project, "i2", (data) => { data.carried.push(...old); });
  const marked = markAskRow(project, S, "i2", { item: `Oil the gate of ${QUIET}`, status: "open" });
  assert.deepEqual([marked.location, marked.targetSession], ["added", S]);
  assert.equal(readAsks(project, "i2").carried.some((row: any) => row.session), false);
  assert.deepEqual(records(project), before);
});

test("workforce_done finds no row of another session by its text", alone, async (t) => {
  const project = setUp(t);
  const before = records(project);
  const h = await host(t, project);
  await h.say("Paint the fence behind the shed");
  for (const [text, part] of [[`Oil the gate of ${QUIET}`, false], [`gate of ${QUIET}`, true], [`Lock the gate of ${BUSY}`, false]] as const) {
    const result = await h.done(text);
    assert.equal(result.isError, undefined);
    assert.equal(loadIssue(project, S, "i1").items.find((row: any) => row.ask === text)?.status, "done", `${part}: added here`);
  }
  assert.deepEqual(records(project), before);
});

test("the loop and the jury's carried work leave the rows of other sessions alone", alone, async (t) => {
  const project = setUp(t);
  const before = records(project);
  const h = await host(t, project);
  await h.say("continue with the work list");
  editAsks(project, "i1", (data) => { data.items = [{ ask: "Paint the fence", status: "open" }]; });
  const plan = await h.turn("Ready.");
  assert.ok(plan.continue);
  assert.match(plan.text, /Paint the fence/);
  assert.doesNotMatch(plan.text, FOREIGN);
  await h.done("Paint the fence");
  for (let round = 1; round <= 3; round += 1) {
    const turn = await h.turn("The fence is painted.");
    assert.equal(turn.continue, false, `round ${round}: ${turn.text}`);
    assert.doesNotMatch(turn.text, FOREIGN);
  }
  assert.equal(carriedDocket(project, S, ["i1"]), undefined);
  assert.deepEqual(records(project), before);
});

test("a handoff moves the work: its entries are rows here and what they replace closes at home", alone, async (t) => {
  const project = setUp(t);
  const job = join(project, ".pi/workforce/jobs/handoff-1");
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, "JOB.md"), `goal: g\nsession: ${QUIET}\nhandoff: open\n\n## Committed\n- none\n`);
  // The same words stand on two issues of the quiet session: one entry replaces both.
  editAsks(project, "i2", (data) => { data.items = [{ ask: `Oil the gate of ${QUIET}`, status: "open" }]; }, QUIET);
  absorbSessionChecklist(project, QUIET, "i2");
  const entry = (id: string, title: string, replaces: any[]) =>
    ({ id, title, kind: "open", ask: `${title} with care`, done_when: "it is seen", replaces });
  const twice = ["i1", "i2"].map((issue) => ({ session: QUIET, issue, ask: `Oil the gate of ${QUIET}` }));
  writeFileSync(join(job, "items.json"), JSON.stringify({ version: 1, items: [entry("gate", "See to the gate", twice),
    entry("hinge", "See to the hinge", [{ session: BUSY, issue: "i1", ask: `Oil the hinge of ${BUSY}` }])] }));
  const h = await host(t, project, "resume");
  assert.match((await (async () => { await h.say("Pick up the handoff"); return h.prompt(); })())["workforce-jobs"], /handoff-1/);
  // A row that an older version carried is the one the handoff now replaces.
  editAsks(project, "i1", (data) => { data.carried.push({ issue: "i1", session: BUSY, ask: `Oil the hinge of ${BUSY}`, status: "open" }); });
  execFileSync("python3", [ENGINE, "load", job, "--asks", asksPath(project, "i1"), "--tracked-ok"], { cwd: project });
  assert.equal(readAsks(project, "i1").carried.filter((row: any) => row.status === "superseded").length, 3);
  assert.doesNotMatch(JSON.stringify(queueForSession(project, S, "i1").rows), FOREIGN);
  assert.doesNotMatch(JSON.stringify((await h.prompt())["workforce-work-list"]), FOREIGN);
  // A mark made before the file was read does not find the replaced row, and does not lose it.
  assert.equal(markAskRow(project, S, "i1", { item: `Oil the hinge of ${BUSY}`, status: "dropped" }).location, "added");
  absorbAllSessionChecklists(project, S);
  assert.deepEqual(statuses(project, QUIET), { [`Oil the gate of ${QUIET}`]: "superseded",
    [`Lock the gate of ${QUIET}`]: "blocked", [`Oil the hinge of ${QUIET}`]: "open" });
  assert.equal(statuses(project, QUIET, "i2")[`Oil the gate of ${QUIET}`], "superseded");
  assert.deepEqual(statuses(project, BUSY), { [`Oil the gate of ${BUSY}`]: "open",
    [`Lock the gate of ${BUSY}`]: "blocked", [`Oil the hinge of ${BUSY}`]: "superseded" });
  const loaded = asksOf(queueForSession(project, S, "i1").rows).filter((ask) => /^See to/.test(ask));
  assert.equal(loaded.length, 2);
  assert.equal(readAsks(project, "i1").carried.length, 0);
  // Reopened in its own session, it is not closed again from here.
  markAskRow(project, BUSY, "i1", { item: `Oil the hinge of ${BUSY}`, status: "open" });
  await h.turn("Loaded.");
  absorbAllSessionChecklists(project, S);
  assert.equal(statuses(project, BUSY)[`Oil the hinge of ${BUSY}`], "open");
});

test("the same session has all its own rows after a reload, a restart and a compaction", alone, async (t) => {
  const project = setUp(t);
  const first = await host(t, project);
  await first.say("Paint the fence and the door");
  const own = [["Paint the fence", "open"], ["Paint the door", "blocked"], ["Paint the roof", "decision"]];
  editAsks(project, "i1", (data) => { data.items = own.map(([ask, status]) => ({ ask, status })); });
  await first.say("Then sweep the yard");
  const rows = () => queueForSession(project, S, "i2").rows.map((row: any) => [row.issue, row.ask, row.status]);
  const before = rows();
  assert.deepEqual(before.map((row) => row[1]).sort(), [...own.map(([ask]) => ask), "Then sweep the yard"].sort());
  await first.stop();
  for (const reason of ["reload", "resume"]) {
    const next = await host(t, project, reason);
    const list = (await next.prompt())["workforce-work-list"];
    for (const [, ask] of before) assert.ok(list.includes(ask), `${reason}: ${ask}\n${list}`);
    assert.doesNotMatch(list, FOREIGN);
    await next.emit("session_compact", {});
    assert.equal((await next.prompt())["workforce-work-list"], list);
    writeQueueFile(project, S, "i2");
    absorbAllSessionChecklists(project, S);
    assert.deepEqual(rows(), before, reason);
    await next.stop();
  }
});
