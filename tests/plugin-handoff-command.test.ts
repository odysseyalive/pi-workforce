// /workforce-handoff and /workforce-blueprint as the user types them: also as the first thing in a
// session, and with a wrong path.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadIssue, loadSessionIssues, markAskRow } from "../pwf/plugin/issues.ts";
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
  mkdirSync(join(project, ".pi", "workforce", "bin"), { recursive: true });
  writeFileSync(join(project, ".pi", "workforce", "bin", "handoff_engine.py"),
    `import runpy, sys\nsys.path.insert(0, ${JSON.stringify(ROOT)})\nsys.path.insert(0, ${JSON.stringify(join(ROOT, "pwf"))})\n` +
    `runpy.run_path(${JSON.stringify(join(ROOT, "pwf", "bin", "handoff_engine.py"))}, run_name="__main__")\n`);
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
  const ctx: any = { cwd: project, hasUI: true, mode, model: { provider: "alpha", id: "steps" },
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    sessionManager: { getSessionId: () => S, getEntries: () => [], getBranch: () => [] },
    ui: { notify: (text: string, kind: string) => shown.push({ kind, text }), setStatus() {},
      setWidget: (name: string, value: any) => {
        if (name === "workforce") shown.push({ kind: "list", text: Array.isArray(value) ? value.join("\n") : "" });
      } } };
  const pi: any = {
    on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, options: any) => commands.set(name, options.handler),
    registerTool() {}, registerEntryRenderer() {}, getActiveTools: () => [], sendUserMessage: async () => {}, sendMessage() {},
    appendEntry: (kind: string, data: any) => shown.push({ kind, text: String(data?.text ?? "") }),
    getThinkingLevel: () => "medium", setThinkingLevel() {},
    setModel: async (model: any) => { ctx.model = model; return true; },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const emit = async (name: string, event: any = {}) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
  await emit("session_start", { reason: "new" });
  t.after(() => emit("session_shutdown"));
  return { shown, emit,
    of: (kind: string) => shown.filter((entry) => entry.kind === kind).map((entry) => entry.text),
    load: (args: string) => commands.get("workforce-handoff")(args, ctx),
    blueprint: (args: string) => commands.get("workforce-blueprint")(args, ctx) };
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

test("a wrong path is answered with one sentence that says what to type", alone, async (t) => {
  const project = isolated(t);
  mkdirSync(join(project, ".pi/workforce/jobs/handoff-old"));
  writeFileSync(join(project, ".pi/workforce/jobs/handoff-old/JOB.md"), "goal: g\n");
  mkdirSync(join(project, ".pi/workforce/jobs/empty"));
  mkdirSync(join(project, "docs"));
  const usage = "/workforce-handoff and the path of a handoff folder in .pi/workforce/jobs.";
  const missing = (path: string) => `There is no handoff at ${path}; type ${usage}`;
  const cases: Array<[string, string]> = [["", `Type ${usage}`]];
  for (const path of [".pi/workforce/jobs/handoff-9", ".pi/workforce/jobs/empty", ".pi/workforce/jobs", "docs", "../x"]) {
    cases.push([path, missing(path)]);
  }
  for (const path of ["handoff-old", "handoff-old/JOB.md", "handoff-old/items.json"]) {
    cases.push([`.pi/workforce/jobs/${path}`, "The handoff in .pi/workforce/jobs/handoff-old has no items.json to load; " +
      'type "continue from the handoff in .pi/workforce/jobs/handoff-old" to pick it up.']);
  }
  const h = await host(t, project);
  for (const [path, sentence] of cases) {
    await h.load(path);
    assert.deepEqual(h.of("warning").splice(-1), [sentence]);
  }
  assert.equal(h.of("warning").length, cases.length);
  assert.equal(existsSync(join(project, ".pi/workforce/index.json")), false, "no request was opened");
});

test("a handoff that the helper refuses leaves no open request", alone, async (t) => {
  const project = isolated(t);
  writeFileSync(join(project, JOB, "items.json"), JSON.stringify({ version: 1, items: [{ id: "x" }] }));
  const h = await host(t, project);
  await h.load(JOB);
  assert.match(h.of("warning").join(), /^pwf handoff: item 1 \(x\)/);
  assert.deepEqual(loadSessionIssues(project, S).filter((issue) => issue.state === "open"), []);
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

test("a wrong blueprint path is answered with one sentence that says what to type", alone, async (t) => {
  const project = isolated(t);
  mkdirSync(join(project, "plan"));
  const h = await host(t, project);
  const usage = "/workforce-blueprint and the path of a blueprint file in this project.";
  for (const path of ["", "plan/none.md", "plan", "../other.md"]) {
    await h.blueprint(path);
    assert.equal(h.of("warning").at(-1), path ? `There is no blueprint at ${path}; type ${usage}` : `Type ${usage}`);
  }
  assert.equal(h.of("warning").length, 4);
  assert.deepEqual(loadSessionIssues(project, S), []);
});
