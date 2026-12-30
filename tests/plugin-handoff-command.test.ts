// /handoff with a path, /blueprint load and /workforce as the user types them: also as the first
// thing in a session, and with a wrong path.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { onlyPicksUp } from "../pwf/plugin/checklist.ts";
import { absorbAllSessionChecklists, appendAskItems, loadIssue, loadSessionIssues, markAskRow, queueForSession, writeQueueFile } from "../pwf/plugin/issues.ts";
import { resetReportState } from "../pwf/plugin/report.ts";
import { HANDOFF_ENTRY_TYPE } from "../pwf/plugin/tui-lines.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const S = "ses-command";
const JOB = ".pi/workforce/jobs/handoff-1";
const ROWS = ["Repair the pump: Repair the pump of the well", "Decide: Colour: Which colour for the door (red / blue)"];
const alone = { concurrency: false };

function isolated(t: any): string {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(PI_WORKFORCE_|PWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  const root = mkdtempSync(join(tmpdir(), "pwf-handoff-command-"));
  for (const [key, name] of [["HOME", "home"], ["PI_CODING_AGENT_DIR", "agent"], ["WORKFORCE_SUBAGENTS_DIR", "sub"],
    ["WORKFORCE_BG_DIR", "bg"], ["WORKFORCE_HEAVY_DIR", "heavy"]]) {
    mkdirSync(join(root, name));
    process.env[key] = join(root, name);
  }
  Object.assign(process.env, { PI_WORKFORCE_GATE: "off", PI_WORKFORCE_JURY: "off", PI_WORKFORCE_LOOP: "off" });
  const project = join(root, "project");
  mkdirSync(join(project, JOB), { recursive: true });
  writeFileSync(join(project, JOB, "JOB.md"), "goal: g\nsession: old\naccount: a\nmodel: beta/steps\nhandoff: open\n\n## Committed\n- none\n");
  writeFileSync(join(project, JOB, "items.json"), JSON.stringify({ version: 1, items: [
    { id: "pump", title: "Repair the pump", kind: "open", ask: "Repair the pump of the well", done_when: "it runs" },
    { id: "colour", title: "Colour", kind: "decision", ask: "Which colour for the door", done_when: "it is chosen",
      options: ["red", "blue"] }] }));
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    resetReportState();
    rmSync(root, { recursive: true, force: true });
  });
  return project;
}

async function host(t: any, project: string, mode = "tui") {
  const handlers = new Map<string, any[]>();
  const commands = new Map<string, any>();
  /** What the user sees, in order: notices, lines in the transcript and the work list. */
  const shown: Array<{ kind: string; text: string }> = [];
  /** What the model is sent. */
  const sent: string[] = [];
  const ctx: any = { cwd: project, hasUI: true, mode, model: { provider: "alpha", id: "steps" },
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    sessionManager: { getSessionId: () => S, getEntries: () => [], getBranch: () => [] },
    ui: { select: async () => undefined, notify: (text: string, kind: string) => shown.push({ kind, text }), setStatus() {},
      setWidget: (name: string, value: any) => {
        if (name === "workforce") shown.push({ kind: "list", text: Array.isArray(value) ? value.join("\n") : "" });
      } } };
  const pi: any = {
    on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, options: any) => commands.set(name, options.handler),
    registerTool() {}, registerEntryRenderer() {}, getActiveTools: () => [], sendUserMessage: async (text: string) => { sent.push(text); }, sendMessage() {},
    appendEntry: (kind: string, data: any) => shown.push({ kind, text: String(data?.text ?? "") }),
    getThinkingLevel: () => "medium", setThinkingLevel() {},
    setModel: async (model: any) => { ctx.model = model; return true; },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const emit = async (name: string, event: any = {}) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
  const results = async (name: string, event: any) => {
    const out: any[] = [];
    for (const handler of handlers.get(name) ?? []) out.push(await handler(event, ctx));
    return out;
  };
  await emit("session_start", { reason: "new" });
  t.after(() => emit("session_shutdown"));
  return { ctx, results, shown, sent, emit, commands: [...commands.keys()],
    of: (kind: string) => shown.filter((entry) => entry.kind === kind).map((entry) => entry.text),
    load: (args: string) => commands.get("handoff")(args, ctx),
    blueprint: (args: string) => commands.get("blueprint")(`load ${args}`, ctx),
    plan: (args: string) => commands.get("blueprint")(args, ctx),
    workforce: (args: string) => commands.get("workforce")(args, ctx) };
}
const openRows = (project: string, issue: string): string[] => loadIssue(project, S, issue).items
  .filter((item: any) => item.status === "open" || item.status === "decision").map((item: any) => item.ask);

for (const path of [JOB, JOB + "/", JOB + "/JOB.md", JOB + "/items.json"]) {
  test(`the first input of a session loads ${path}, shows the rows and keeps the result beside the model`, alone, async (t) => {
    const project = isolated(t);
    const h = await host(t, project);
    await h.load(path);
    assert.deepEqual(h.of("warning"), []);
    const issues = loadSessionIssues(project, S);
    assert.deepEqual(issues.map((issue) => [issue.id, issue.state, issue.ask]), [["i1", "open", `Continue from the handoff in ${JOB}`]]);
    assert.deepEqual(openRows(project, "i1"), ROWS, "the request itself is not left as a row");
    assert.match(h.of("list").at(-1)!, /Repair the pump/);
    // A line in the transcript stays; Pi replaces a notice by the next one.
    assert.match(h.of(HANDOFF_ENTRY_TYPE).join(), /^handoff: 2 row\(s\) added/);
    assert.match(h.of("info").join(), /^Model from the handoff: beta\/steps/);
    assert.deepEqual(h.sent, [`/skill:handoff ${path}\n\nIts rows are on the work list already: do not load them again.`]);
    await h.emit("input", { source: "interactive", text: "Now paint the fence as well, and tell me the colour" });
    assert.deepEqual(openRows(project, "i1"), ROWS);
  });
}

test("without a screen the result is a notice", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project, "rpc");
  await h.load(JOB);
  assert.match(h.of("info")[0], /^handoff: 2 row\(s\) added/);
});

test("the rows go into the open request, and into a new one after a finished request", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project);
  await h.emit("input", { source: "interactive", text: "Look at the well and report" });
  await h.load(JOB);
  assert.equal(loadSessionIssues(project, S).length, 1);
  assert.ok(ROWS.every((row) => openRows(project, "i1").includes(row)));

  const other = isolated(t);
  const late = await host(t, other);
  await late.emit("input", { source: "interactive", text: "Look at the well and report" });
  markAskRow(other, S, "i1", { item: "Look at the well and report", status: "done" });
  assert.equal(loadIssue(other, S, "i1").state, "closed");
  await late.load(JOB);
  assert.deepEqual(openRows(other, "i2"), ROWS);
  // A second time there is nothing to add, and no request is left over for it.
  for (const row of ROWS) markAskRow(other, S, "i2", { item: row, status: "done" });
  await late.load(JOB);
  assert.match(late.of(HANDOFF_ENTRY_TYPE).at(-1)!, /^handoff: 0 row\(s\) added, 2 already there/);
  assert.deepEqual(loadSessionIssues(other, S).filter((issue) => issue.state === "open"), []);
});

test("words round the path that ask to go on load the handoff too", alone, async (t) => {
  for (const text of [`continue from ${JOB}`, `Please pick up the work from "${JOB}/JOB.md".`, `resume ${JOB}, then paint the door`]) {
    const project = isolated(t);
    const h = await host(t, project);
    await h.load(text);
    assert.deepEqual(h.of("warning"), [], text);
    // What the text asks for besides is a row of its own.
    assert.deepEqual(openRows(project, "i1"), /paint/.test(text) ? [text, ...ROWS] : ROWS, text);
    assert.match(h.of("info").join(), /^Model from the handoff: beta\/steps/);
    assert.deepEqual(h.sent, [`/skill:handoff ${text}\n\nIts rows are on the work list already: do not load them again.`]);
  }
});

test("any other /handoff goes to the skill as it is", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project);
  const texts = ["", "write one, the plan is in docs/plan.md", `update ${JOB}`, `what is in ${JOB}?`, "docs"];
  for (const text of texts) await h.load(text);
  assert.deepEqual(h.sent, texts.map((text) => `/skill:handoff ${text}`.trim()));
  assert.deepEqual([h.of("warning"), h.of("info"), loadSessionIssues(project, S)], [[], [], []]);
});

test("a handoff without items.json opens a request and is picked up by the skill", alone, async (t) => {
  const project = isolated(t);
  rmSync(join(project, JOB, "items.json"));
  const h = await host(t, project);
  await h.load(JOB);
  assert.deepEqual([h.of("warning"), h.sent], [[], [`/skill:handoff ${JOB}`]]);
  assert.deepEqual(loadSessionIssues(project, S).map((issue) => [issue.state, issue.ask]), [["open", `Continue from the handoff in ${JOB}`]]);
  assert.match(h.of("info").join(), /^Model from the handoff: beta\/steps/);
});

test("a handoff that came with the repository is refused, and loads when the user says so", alone, async (t) => {
  const project = isolated(t);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: project, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A", "-f");
  git("commit", "-qm", "i");
  const h = await host(t, project);
  for (const text of [JOB, `continue from ${JOB}`]) {
    await h.load(text);
    assert.match(h.of("warning").at(-1)!, /^pwf handoff: git tracks this handoff/);
  }
  assert.deepEqual(loadSessionIssues(project, S).filter((issue) => issue.state === "open"), []);
  assert.deepEqual(h.sent, []);
  await h.load(`${JOB} --tracked-ok`);
  assert.deepEqual(openRows(project, "i3"), ROWS);
  assert.match(h.of("info").at(-1)!, /came with the repository, so alpha\/steps stays/);
  assert.equal(h.sent.length, 1);
});

test("the work list goes on with the loaded rows after the first answer", alone, async (t) => {
  const project = isolated(t);
  delete process.env.PI_WORKFORCE_LOOP;
  const h = await host(t, project);
  await h.load(JOB);
  await h.emit("input", { source: "extension", text: h.sent[0] });
  const [answer] = (await h.results("turn_end", { message: { role: "assistant", content: [{ type: "text", text: "Read it." }] },
    toolResults: [], entries: [] })).filter(Boolean);
  assert.equal(answer.continue, true);
  assert.match(JSON.stringify(answer.entries), /Repair the pump/);
});

test("during an answer the rows join the open request, and the skill follows after it", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project);
  await h.emit("input", { source: "interactive", text: WELL });
  h.ctx.isIdle = () => false;
  await h.load(JOB);
  assert.deepEqual(openRows(project, "i1").sort(), [WELL, ...ROWS].sort());
  assert.deepEqual(h.sent, [`Pick this up with the handoff skill: ${JOB}\n\nIts rows are on the work list already: do not load them again.`]);
});

test("the old names of the two commands are gone", alone, async (t) => {
  const h = await host(t, isolated(t));
  assert.deepEqual(h.commands.filter((name) => /handoff|blueprint/.test(name)).sort(), ["blueprint", "handoff"]);
});

test("any other /blueprint goes to the skill as it is", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project);
  const texts = ["", "a new fence", "load testing", "load balancer for docs/api.md", "track the fence", "revise plan/fence.md"];
  for (const text of texts) await h.plan(text);
  assert.deepEqual(h.sent, texts.map((text) => `/skill:blueprint ${text}`.trim()));
  assert.deepEqual(h.of("warning"), []);
});

test("a wrong path is answered with one sentence that says what to type", alone, async (t) => {
  const project = isolated(t);
  mkdirSync(join(project, ".pi/workforce/jobs/empty"));
  mkdirSync(join(project, "docs"));
  const usage = "/handoff and the path of a handoff folder in .pi/workforce/jobs.";
  const missing = (path: string) => `There is no handoff at ${path}; type ${usage}`;
  const cases: Array<[string, string]> = [["continue from .pi/workforce/jobs/handoff-9.", missing(".pi/workforce/jobs/handoff-9")],
    ["resume the handoff in docs/x", missing("docs/x")]];
  for (const path of [".pi/workforce/jobs/handoff-9", ".pi/workforce/jobs/empty", ".pi/workforce/jobs", "docs/", "../x"]) {
    cases.push([path, missing(path)]);
  }
  const h = await host(t, project);
  for (const [path, sentence] of cases) {
    await h.load(path);
    assert.deepEqual(h.of("warning").splice(-1), [sentence]);
  }
  assert.equal(h.of("warning").length, cases.length);
  assert.equal(existsSync(join(project, ".pi/workforce/index.json")), false, "no request was opened");
  assert.deepEqual(h.sent, [], "and the model was asked nothing");
});

test("a handoff that the helper refuses leaves no open request", alone, async (t) => {
  const project = isolated(t);
  writeFileSync(join(project, JOB, "items.json"), JSON.stringify({ version: 1, items: [{ id: "x" }] }));
  const h = await host(t, project);
  await h.load(JOB);
  assert.match(h.of("warning").join(), /^pwf handoff: item 1 \(x\)/);
  assert.deepEqual(loadSessionIssues(project, S).filter((issue) => issue.state === "open"), []);
  assert.deepEqual(h.sent, [], "the skill does not go on with it");
});

test("what the user asks for beside a refused handoff stays on the list and goes to the model", alone, async (t) => {
  for (const [before, busy] of [["", false], [WELL, false], [WELL, true]] as Array<[string, boolean]>) {
    const project = isolated(t);
    writeFileSync(join(project, JOB, "items.json"), JSON.stringify({ version: 1, items: [{ id: "x" }] }));
    const h = await host(t, project);
    if (before) await h.emit("input", { source: "interactive", text: before });
    h.ctx.isIdle = () => !busy;
    const text = `continue from ${JOB} and also fix the login bug`;
    await h.load(text);
    assert.match(h.of("warning").at(-1)!, /^pwf handoff: item 1 \(x\)/, "the refusal is shown");
    assert.deepEqual(queueForSession(project, S, before ? "i2" : "i1").rows.map((row: any) => row.ask).sort(), (before ? [before, text] : [text]).sort());
    assert.match(h.of("list").at(-1)!, /continue from .* and also fix/);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0], /^continue from \S+ and also fix the login bug\n\nThis handoff was not loaded: pwf handoff: item 1 \(x\)[\s\S]*\nDo not load it unless the user says so; do the rest of the request\.$/);
  }
});

test("a blueprint loads as the first input of a session and after a finished request", alone, async (t) => {
  const project = isolated(t);
  mkdirSync(join(project, "plan"));
  writeFileSync(join(project, "plan/fence.md"), "## Now\n- [ ] Order the wood\n- [ ] Set the posts\nHUMAN GATE: look\n- [ ] Paint it\n");
  writeFileSync(join(project, "plan/finished.md"), "## Now\n- [x] Order the wood\n");
  const steps = ["Order the wood", "Set the posts"];
  const h = await host(t, project);
  await h.blueprint("plan/finished.md");
  assert.deepEqual(h.of("info"), ["Workforce blueprint: 0 row(s) added"]);
  assert.deepEqual(loadSessionIssues(project, S).filter((issue) => issue.state === "open"), []);
  await h.blueprint("plan/fence.md");
  assert.deepEqual(h.of("warning"), []);
  assert.equal(h.of("info").at(-1), "Workforce blueprint: 2 row(s) added");
  assert.deepEqual(openRows(project, "i2"), steps);
  assert.match(h.of("list").at(-1)!, /Order the wood[^]*Set the posts/);
  await h.blueprint("plan/fence.md");
  assert.equal(h.of("info").at(-1), "Workforce blueprint: 0 row(s) added");
  assert.deepEqual(openRows(project, "i2"), steps);
});

/** A blueprint with one section; a step with a leading "x " is ticked. */
const plan = (project: string, ...steps: string[]) => writeFileSync(join(project, "fence.md"),
  "## Now\n" + steps.map((step) => step.startsWith("x ") ? `- [x] ${step.slice(2)}\n` : `- [ ] ${step}\n`).join(""));
const everyRow = (project: string) => loadIssue(project, S, "i1").items.map((item: any) => `${item.ask}: ${item.status}`).sort();

test("a blueprint loaded again adds the new step only, also after steps were done, ticked or moved", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project);
  const added = async (...steps: string[]) => {
    plan(project, ...steps);
    await h.blueprint("fence.md");
    return Number(/(\d+) row/.exec(h.of("info").at(-1)!)![1]);
  };
  assert.equal(await added("A", "B", "C", "D"), 4);
  for (const item of ["A", "B"]) markAskRow(project, S, "i1", { item, status: "done" });
  // B is done, but nobody ticked it in the file yet.
  assert.equal(await added("x A", "B", "C", "D", "H"), 1);
  assert.deepEqual(openRows(project, "i1"), ["C", "D", "H"]);
  assert.equal(await added("x A", "B", "New first", "H", "D", "C"), 1);
  assert.deepEqual(everyRow(project), ["A: done", "B: done", "C: open", "D: open", "H: open", "New first: open"]);
  assert.equal(await added("x A", "B", "New first", "H", "D", "C"), 0);
});

test("two equal steps in one section are two rows, and a third one is a third", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project);
  const load = async (...steps: string[]) => { plan(project, ...steps); await h.blueprint("fence.md"); return h.of("info").at(-1)!; };
  assert.match(await load("Oil the gate", "Wait", "Oil the gate"), /: 3 row/);
  assert.match(await load("Oil the gate", "Wait", "Oil the gate"), /: 0 row/);
  absorbAllSessionChecklists(project, S);
  assert.deepEqual(openRows(project, "i1"), ["Oil the gate", "Wait", "(2) Oil the gate"]);
  assert.match(await load("x Oil the gate", "Wait", "Oil the gate"), /: 0 row/);
  assert.match(await load("x Oil the gate", "Wait", "Oil the gate", "Oil the gate"), /: 1 row/);
});

test("rows that an older version loaded, named by position, do not come back", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project);
  await h.emit("input", { source: "interactive", text: "continue from fence.md" });
  const long = "Set the post ".repeat(30).trim();
  const old = ["A", "B", "Twice", "Twice", long];
  appendAskItems(project, S, "i1", old.map((ask, index) => ({ ask, status: "open", from: `fence.md#Now:${index + 1}` })));
  markAskRow(project, S, "i1", { item: "A", status: "done" });
  plan(project, "x A", "B", "Twice", "Twice", long, "Twice", "H");
  await h.blueprint("fence.md");
  assert.equal(h.of("info").at(-1), "Workforce blueprint: 2 row(s) added");
  assert.deepEqual(everyRow(project).filter((row: string) => /^(A|B|H|.*Twice):/.test(row)),
    ["(2) Twice: open", "(3) Twice: open", "A: done", "B: open", "H: open", "Twice: open"]);
  await h.blueprint("fence.md");
  assert.equal(h.of("info").at(-1), "Workforce blueprint: 0 row(s) added");
});

test("a wrong blueprint path is answered with one sentence that says what to type", alone, async (t) => {
  const project = isolated(t);
  mkdirSync(join(project, "plan"));
  const h = await host(t, project);
  const usage = "/blueprint load and the path of a blueprint file in this project.";
  for (const path of ["", "plan/none.md", "plan", "../other.md"]) {
    await h.blueprint(path);
    assert.equal(h.of("warning").at(-1), path ? `There is no blueprint at ${path}; type ${usage}` : `Type ${usage}`);
  }
  assert.equal(h.of("warning").length, 4);
  assert.deepEqual(loadSessionIssues(project, S), []);
  assert.deepEqual(h.sent, []);
});

const WELL = "Look at the well and report";
const asksOf = (project: string) => join(project, ".pi/workforce/asks", `${S}.i1.json`);
/** The three ways rows are loaded into the request that is open. */
const ways: Record<string, { rows: string[]; load: (h: any, project: string) => Promise<void> }> = {
  "/handoff": { rows: ROWS, load: (h) => h.load(JOB) },
  "/blueprint load": { rows: ["Order the wood", "Set the posts"], load: async (h, project) => {
    writeFileSync(join(project, "fence.md"), "## Now\n- [ ] Order the wood\n- [ ] Set the posts\n");
    await h.blueprint("fence.md");
  } },
  "the model's load command": { rows: ROWS, load: async (h, project) => {
    const command = `pwf handoff load ${JOB} --asks ${asksOf(project)}`;
    const text = execFileSync("python3", [join(ROOT, "pwf/bin/handoff_engine.py"), "load", JOB, "--asks", asksOf(project)],
      { cwd: project, encoding: "utf8" });
    await h.emit("tool_execution_end", { toolCallId: "c1", toolName: "bash", isError: false, args: { command },
      result: { content: [{ type: "text", text }], details: { exitCode: 0 } } });
    absorbAllSessionChecklists(project, S);
  } },
};
const listed = (project: string) => queueForSession(project, S, "i1").rows.map((row: any) => [row.ask, row.label]);

for (const [way, { rows, load }] of Object.entries(ways)) {
  test(`${way}: an open request that is not split yet stays a row beside the loaded ones`, alone, async (t) => {
    const project = isolated(t);
    const h = await host(t, project);
    await h.emit("input", { source: "interactive", text: WELL });
    await load(h, project);
    const both = [WELL, ...rows].sort();
    const check = (label: string) => assert.deepEqual(openRows(project, "i1").sort(), both, label);
    check("loaded");
    assert.ok(listed(project).some(([ask, label]) => ask === WELL && label === "open"), JSON.stringify(listed(project)));
    for (let round = 1; round <= 3; round += 1) {
      writeQueueFile(project, S, "i1");
      absorbAllSessionChecklists(project, S);
      check(`round ${round}`);
    }
    // A mark on a loaded row, and a row added with the tool, leave it alone.
    markAskRow(project, S, "i1", { item: rows[0], status: "done" });
    markAskRow(project, S, "i1", { item: "Buy a rope", status: "open" });
    absorbAllSessionChecklists(project, S);
    assert.deepEqual(openRows(project, "i1").sort(), [WELL, rows[1], "Buy a rope"].sort());
    // It is ticked like any other row, and the request then closes with the last one.
    markAskRow(project, S, "i1", { item: WELL, status: "done" });
    assert.equal(loadIssue(project, S, "i1").state, "open");
    for (const item of [rows[1], "Buy a rope"]) markAskRow(project, S, "i1", { item, status: "done" });
    assert.equal(loadIssue(project, S, "i1").state, "closed");
  });

  test(`${way}: a question that had its reply keeps its row`, alone, async (t) => {
    const project = isolated(t);
    const h = await host(t, project);
    await h.emit("input", { source: "interactive", text: "How far are you?" });
    await h.emit("turn_end", { message: { role: "assistant", content: [{ type: "text", text: "Halfway." }] }, entries: [], toolResults: [] });
    await load(h, project);
    // The command opens a request of its own; the model writes to the file it was given.
    const apart = existsSync(asksOf(project).replace(".i1.", ".i2."));
    assert.equal(apart, way.startsWith("/"));
    assert.deepEqual(openRows(project, "i1").sort(), ["How far are you?", ...(apart ? [] : rows)].sort());
    if (apart) assert.deepEqual(openRows(project, "i2").sort(), [...rows].sort());
  });

  test(`${way}: when the session splits the request itself, its own rows take the place of it`, alone, async (t) => {
    const project = isolated(t);
    const h = await host(t, project);
    await h.emit("input", { source: "interactive", text: WELL });
    await load(h, project);
    // The loaded rows written back without where they came from are not a split.
    const write = (items: any[]) => {
      writeFileSync(asksOf(project), JSON.stringify({ ...JSON.parse(readFileSync(asksOf(project), "utf8")), items }) + "\n");
      absorbAllSessionChecklists(project, S);
    };
    write(rows.map((ask) => ({ ask, status: "blocked", proof: "No rope" })));
    assert.ok(openRows(project, "i1").includes(WELL));
    write([{ ask: "Look at the well", status: "open" }, { ask: "Report on the well", status: "open" }]);
    assert.deepEqual(openRows(project, "i1").sort(), ["Look at the well", "Report on the well"]);
  });

  test(`${way}: a request that only asks to go on from there leaves no row`, alone, async (t) => {
    const source = way === "/blueprint load" ? "fence.md" : JOB;
    for (const text of [`continue from ${source}`, `Please pick up the work from "${source}".`]) {
      const project = isolated(t);
      const h = await host(t, project);
      await h.emit("input", { source: "interactive", text });
      await load(h, project);
      assert.deepEqual(openRows(project, "i1").sort(), rows.slice().sort(), text);
    }
  });
}

test("only a request that says nothing but to go on from this source gives way to its rows", () => {
  const gives = ["continue from the handoff in .pi/workforce/jobs/handoff-1", "Continue from .pi/workforce/jobs/handoff-1/JOB.md.",
    "resume from the handoff", "Pick up from the latest handoff, please", "continue where we left off", "where were we?",
    "/skill:handoff .pi/workforce/jobs/handoff-1", "/handoff", "Read the handoff in `/work/p/.pi/workforce/jobs/handoff-1/` and continue",
    "continue with @.pi/workforce/jobs/handoff-1", "continue handoff-1",
    "Please pick up the latest handoff and work through all of it."];
  const stays = ["", "Look at the well and report", "continue", "continue from .pi/workforce/jobs/handoff-1 and paint the door",
    "continue from .pi/workforce/jobs/handoff-2", "continue from .pi/workforce/jobs/handoff-10", "continue with the pump",
    "what is in the handoff?", "Write a handoff", "From peer-a: continue from the handoff, then call me", "handoff"];
  for (const text of gives) assert.equal(onlyPicksUp(text, "handoff-1#pump"), true, text);
  for (const text of stays) assert.equal(onlyPicksUp(text, "handoff-1#pump"), false, text);
  assert.equal(onlyPicksUp("continue from the blueprint in plan/fence.md", "plan/fence.md#Now:1"), true);
  assert.equal(onlyPicksUp("continue from the blueprint in plan/fence.md", "plan/gate.md#Now:1"), false);
});

test("/workforce with a task hands it to the model with the procedure, and the task is on the work list", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project);
  const task = "review the code, and tell me what $1 & `$&` cost";
  await h.workforce(`  ${task} `);
  assert.deepEqual(h.of("warning"), []);
  const procedure = readFileSync(join(ROOT, "pwf/commands/workforce.md"), "utf8");
  assert.deepEqual(h.sent, [procedure.slice(procedure.indexOf("Report the state")).replace("$ARGUMENTS", () => task).trim()]);
  assert.match(h.sent[0], /- code review, dead code, duplication, complexity -> `code-evaluator`/);
  assert.deepEqual(loadSessionIssues(project, S).map((issue) => [issue.id, issue.state, issue.ask]), [["i1", "open", task]]);
  h.ctx.isIdle = () => false;
  await h.workforce("constructor injection, or not? write the copy");
  assert.equal(h.sent.length, 2, "during an answer it follows after it");
  assert.match(h.sent[1], /The request:\n\nconstructor injection, or not\? write the copy$/);
});

test("without a window /workforce with a task waits for the answer, or Pi would end before it", alone, async (t) => {
  const h = await host(t, isolated(t), "print");
  const steps: string[] = [];
  Object.assign(h.ctx, { hasUI: false, isIdle: () => steps.push("starting") < 3, waitForIdle: async () => { steps.push("answered"); } });
  await h.workforce("review the code");
  assert.equal(h.sent.length, 1);
  assert.equal(steps.at(-1), "answered");
});

test("/workforce alone shows the work list, and its known words run their command", alone, async (t) => {
  const project = isolated(t);
  const h = await host(t, project);
  await h.emit("input", { source: "interactive", text: WELL });
  await h.workforce("");
  assert.match(h.of("info").at(-1)!, /Repair the|well/i);
  mkdirSync(join(project, ".pi/agents"), { recursive: true });
  await h.workforce("lint");
  assert.match(h.of("info").at(-1)!, /^lint .*project\nagents  0 checked\nlint: OK$/);
  writeFileSync(join(project, ".pi/agents/own.md"), "---\nname: own\ndescription: d\n---\nWork.\n");
  await h.workforce("lint");
  assert.match(h.of("warning").at(-1)!, /finding +\.pi\/agents\/own\.md +no ## Verification section\nlint: FAILED/);
  assert.deepEqual(h.sent, []);
  await h.workforce("text-eval README.md");
  await h.workforce("wrap minor");
  assert.deepEqual(h.sent, ["/skill:text-eval README.md", "/wrap minor"]);
});

test("a prompt file of the user without a place for the request still gets it", alone, async (t) => {
  const agent = join(isolated(t), "../agent");
  execFileSync("python3", [join(ROOT, "pwf/bin/workforce_install.py"), "--user"], { stdio: ["ignore", "ignore", "inherit"] });
  const { ownPrompt } = await import(join(agent, "extensions/workforce/config.ts"));
  assert.match(ownPrompt("workforce", "review it"), /^Report the state[\s\S]*The request:\n\nreview it$/);
  writeFileSync(join(agent, "prompts/workforce.md"), "My own text.\n");
  assert.equal(ownPrompt("workforce", "review it"), "My own text.\n\nreview it");
});
