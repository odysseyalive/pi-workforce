// 6l: invalid asks JSON is undone/restored in the same tool result, turn_end/UI/before_agent_start
// never die on parse errors, and workforce_done updates rows without hand-editing JSON.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASKS_RULES } from "../pwf/plugin/checklist.ts";
import {
  absorbSessionChecklist, createIssue, loadAskFile, loadIssue, loadLatestWork,
} from "../pwf/plugin/issues.ts";
import { assertOwnedWritable, paths } from "../pwf/plugin/state.ts";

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
        key === "WORKFORCE_BG_DIR" || key === "WORKFORCE_SUBAGENTS_DIR") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-asks-repair-"));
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
  return { root, home, agent, project };
}

async function createHost(project: string, session: string, hasUI = true) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const widgets: Array<{ name: string; value: any }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const ctx: any = {
    cwd: project, hasUI, mode: hasUI ? "rpc" : "print",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: hasUI ? {
      notify() {},
      setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus(name: string, value: any) { statuses.push({ name, value }); },
      select: async () => undefined, input: async () => undefined,
    } : undefined,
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
    ctx, tools, widgets, statuses, handlers,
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

function asksPath(project: string, session: string, issueId = "i1"): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

function writeValidAsks(project: string, session: string, issueId: string, rows: any[]): any {
  const path = asksPath(project, session, issueId);
  const data = JSON.parse(readFileSync(path, "utf8"));
  data.items = rows;
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
  absorbSessionChecklist(project, session, issueId);
  return JSON.parse(JSON.stringify(data));
}

async function editTool(host: any, path: string, content: string, callId: string): Promise<any> {
  await host.emit("tool_call", {
    toolCallId: callId, toolName: "edit", input: { path, oldText: "x", newText: "y" },
  });
  writeFileSync(path, content);
  return host.emit("tool_result", {
    toolCallId: callId, toolName: "edit", isError: false,
    input: { path, oldText: "x", newText: "y" },
    content: [{ type: "text", text: "edited" }],
  });
}

const INVALID_FORMS: Array<[string, string]> = [
  ["truncated file", '{\n  "version": 1,\n  "issue": "i1",\n  "items": [\n    { "ask": "task one", "stat'],
  ["missing bracket", '{\n  "version": 1,\n  "issue": "i1",\n  "items": [\n    { "ask": "task one", "status": "open" }\n  ],\n  "carried": []\n'],
  ["stray comma", '{\n  "version": 1,\n  "issue": "i1",\n  "items": [\n    { "ask": "task one", "status": "open", }\n  ],\n  "carried": []\n}\n'],
  ["empty file", ""],
];

for (const [label, bad] of INVALID_FORMS) {
  test(`6l invalid write (${label}) is undone in tool_result and the loop continues after repair`, { concurrency: false }, async (t) => {
    const { project } = isolated(t);
    const session = "ses-repair-" + label.replace(/\W+/g, "-");
    const host = await createHost(project, session);
    await host.emit("input", { source: "interactive", text: "Implement two separate jobs and report back clearly." });
    const goodRows = [{ ask: "task one", status: "open" }, { ask: "task two", status: "open" }];
    const good = writeValidAsks(project, session, "i1", goodRows);
    const path = asksPath(project, session);

    const toolResult = await editTool(host, path, bad, "bad-edit");
    const resultText = JSON.stringify(toolResult?.content ?? []);
    assert.match(resultText, /the file was not valid JSON, your change was undone; write the whole file/);
    const restored = readFileSync(path, "utf8");
    assert.deepEqual(JSON.parse(restored).items, good.items, "the last good content is restored");
    assert.doesNotThrow(() => assertOwnedWritable(project, path), "ownership stays consistent after restore");

    // Main repairs in the same turn: a valid whole-file write marks task one done.
    const repaired = { ...good, items: [{ ask: "task one", status: "done", proof: "repair proof" }, { ask: "task two", status: "open" }] };
    const repairResult = await editTool(host, path, JSON.stringify(repaired, null, 2) + "\n", "good-edit");
    assert.equal(JSON.stringify(repairResult?.content ?? []).includes("not valid JSON"), false);
    const event = turnEnd("Task one is done.");
    const outcome = await host.emit("turn_end", event);
    assert.equal(outcome?.continue, true, "the loop continues on the remaining row");
    const entries = (outcome?.entries ?? event.entries).filter((entry: any) => entry?.type === "custom_message");
    assert.equal(entries.some((entry: any) => entry.customType === "workforce-repair"), false,
      "a repaired file emits no repair continuation");
    const loop = entries.find((entry: any) => entry.customType === "workforce-loop");
    assert.ok(loop, "loop continuation is emitted");
    assert.equal(loop.display, false, "loop continuation stays model-only");
    assert.match(loop.content, /task two/);
    assert.equal(loadIssue(project, session, "i1").items.find((row: any) => row.ask === "task one")?.status, "done");
    await host.shutdown();
  });

  test(`6l direct invalid asks (${label}) never kills turn_end or the widget and hands main a repair step`, { concurrency: false }, async (t) => {
    const { project } = isolated(t);
    const session = "ses-direct-" + label.replace(/\W+/g, "-");
    const host = await createHost(project, session);
    await host.emit("input", { source: "interactive", text: "Implement two separate jobs and report back clearly." });
    writeValidAsks(project, session, "i1", [
      { ask: "task one", status: "open" }, { ask: "task two", status: "open" },
    ]);
    const path = asksPath(project, session);
    // Remove the last-good copy for the first form to prove issue-record reconstruction works too.
    if (label === "truncated file") {
      rmSync(join(paths(project).root, "last-good"), { recursive: true, force: true });
    }
    writeFileSync(path, bad);

    // before_agent_start and the UI refresh must survive the parse error and recover.
    const sections: Record<string, string> = {};
    await host.emit("before_agent_start", { systemPromptOptions: { sections }, systemPrompt: "base" });
    assert.doesNotThrow(() => JSON.parse(readFileSync(path, "utf8")));
    assert.ok(sections["workforce-repair"], "before_agent_start carries the repair instruction");
    assert.match(sections["workforce-repair"], /not valid JSON/);
    assert.equal(loadAskFile(project, session, "i1").items.length, 2, "rows survive the parse error");

    // Even if the file breaks again before turn_end, turn_end keeps the loop going with a repair step.
    writeFileSync(path, bad);
    const event = turnEnd("Working on it.");
    const outcome = await host.emit("turn_end", event);
    assert.equal(outcome?.continue, true, "turn_end does not die and no longer degrades away the loop");
    const entries = (outcome?.entries ?? event.entries).filter((entry: any) => entry?.type === "custom_message");
    const repair = entries.find((entry: any) => entry.customType === "workforce-repair");
    assert.ok(repair, "the repair step is handed to main");
    assert.equal(repair.display, false, "repair step stays model-only");
    assert.match(repair.content, /not valid JSON/);
    assert.match(repair.content, /write the whole file/);
    assert.doesNotThrow(() => JSON.parse(readFileSync(path, "utf8")));
    assert.equal(loadAskFile(project, session, "i1").items.length, 2);

    // Main repairs with workforce_done and the normal loop resumes on the remaining row.
    const done = await host.tools.get("workforce_done").execute("call-done",
      { item: "task one", status: "done", proof: "repaired" }, undefined, undefined, host.ctx);
    assert.equal(done.isError, undefined);
    const next = turnEnd("Task one is done.");
    const resumed = await host.emit("turn_end", next);
    assert.equal(resumed?.continue, true);
    const resumedEntries = (resumed?.entries ?? next.entries).filter((entry: any) => entry?.type === "custom_message");
    const resumedLoop = resumedEntries.find((entry: any) => entry.customType === "workforce-loop");
    assert.ok(resumedLoop);
    assert.equal(resumedLoop.display, false, "resumed loop stays model-only");
    assert.match(resumedLoop.content, /task two/);
    await host.shutdown();
  });
}

test("workers can tick rows with workforce_done in UI and non-UI hosts, including carried and added rows", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-tool";
  const host = await createHost(project, session, true);
  await host.emit("input", { source: "interactive", text: "Implement the first tracked job and a follow up." });
  writeValidAsks(project, session, "i1", [
    { ask: "first job", status: "open" },
    { ask: "second job", status: "open" },
  ]);
  const tool = host.tools.get("workforce_done");
  assert.ok(tool, "workforce_done is registered");
  assert.equal(tool.name, "workforce_done");

  const path = asksPath(project, session);
  const one = await tool.execute("done-1",
    { item: "first job", status: "done", proof: "check.py passes" }, undefined, undefined, host.ctx);
  assert.equal(one.isError, undefined);
  assert.match(one.content[0].text, /Marked "first job" done/);
  assert.match(one.content[0].text, /1 open/);
  assert.equal(readFileSync(path, "utf8").includes("first job"), false, "finished row is pruned from the live file");
  assert.equal(loadIssue(project, session, "i1").items.find((row: any) => row.ask === "first job")?.proof, "check.py passes");
  assert.doesNotThrow(() => assertOwnedWritable(project, path));
  assert.doesNotThrow(() => assertOwnedWritable(project, paths(project).index));

  // A missing row is added rather than silently lost, then can be blocked with a reason.
  const added = await tool.execute("add-1",
    { item: "newly discovered job", status: "open" }, undefined, undefined, host.ctx);
  assert.equal(added.isError, undefined);
  assert.match(added.content[0].text, /Marked "newly discovered job" open/);
  assert.ok(loadIssue(project, session, "i1").items.some((row: any) => row.ask === "newly discovered job"));
  const blocked = await tool.execute("block-1",
    { item: "newly discovered job", status: "blocked", proof: "user must pick a region" },
    undefined, undefined, host.ctx);
  assert.equal(blocked.isError, undefined);
  assert.equal(loadIssue(project, session, "i1").items.find((row: any) => row.ask === "newly discovered job")?.reason ||
    loadIssue(project, session, "i1").items.find((row: any) => row.ask === "newly discovered job")?.proof,
    "user must pick a region");

  // Unknown statuses are refused without breaking the file.
  const before = readFileSync(path, "utf8");
  const bad = await tool.execute("bad-status",
    { item: "second job", status: "nonsense" }, undefined, undefined, host.ctx);
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /unknown ask status/);
  assert.equal(readFileSync(path, "utf8"), before);

  // Closing the last row closes the issue immediately.
  await tool.execute("done-2", { item: "second job", status: "done", proof: "second" },
    undefined, undefined, host.ctx);
  await tool.execute("drop-new", { item: "newly discovered job", status: "dropped" },
    undefined, undefined, host.ctx);
  const closed = loadIssue(project, session, "i1");
  assert.equal(closed.state, "closed", "closing the last row closes the issue at once");

  // Carried rows are updated on the issue they name.
  await host.emit("input", { source: "interactive", text: "Implement another tracked request with enough words." });
  const second = loadLatestWork(project, session)!;
  assert.equal(second.issue.id, "i2");
  writeValidAsks(project, session, "i2", [{ ask: "carried row", status: "open" }]);
  await tool.execute("i2-open",
    { item: "carried row", status: "open" }, undefined, undefined, host.ctx);
  await host.emit("input", { source: "interactive", text: "Please carry this earlier work forward and track it." });
  const third = loadLatestWork(project, session)!;
  assert.equal(third.issue.id, "i3");
  const carriedFile = JSON.parse(readFileSync(asksPath(project, session, third.issue.id), "utf8"));
  assert.ok(carriedFile.carried.some((row: any) => row.issue === "i2" && row.ask === "carried row"));
  const carried = await tool.execute("carried-done",
    { item: "carried row", status: "done", proof: "finished earlier" }, undefined, undefined, host.ctx);
  assert.equal(carried.isError, undefined);
  assert.match(carried.content[0].text, /carried row from i2/);
  assert.equal(loadIssue(project, session, "i2").state, "closed");
  assert.equal(loadIssue(project, session, "i2").items.find((row: any) => row.ask === "carried row")?.status, "done");
  await host.shutdown();

  // Non-UI host still exposes and runs the tool.
  const printHost = await createHost(project, "ses-print", false);
  await printHost.emit("input", { source: "interactive", text: "Implement one short non-ui request with enough words." });
  const printTool = printHost.tools.get("workforce_done");
  assert.ok(printTool, "workforce_done is available without a UI");
  const printIssue = loadLatestWork(project, "ses-print")!.issue.id;
  writeValidAsks(project, "ses-print", printIssue, [{ ask: "print job", status: "open" }]);
  const printDone = await printTool.execute("print-done",
    { item: "print job", status: "done", proof: "ran" }, undefined, undefined, printHost.ctx);
  assert.equal(printDone.isError, undefined);
  assert.equal(loadIssue(project, "ses-print", printIssue).state, "closed");
  await printHost.shutdown();
});

test("6l guidance directs status changes only through workforce_done while keeping evidence wording", () => {
  assert.match(ASKS_RULES, /use only the workforce_done tool \{ item, status, proof \}/);
  assert.match(ASKS_RULES, /do not edit the asks checklist by hand/);
  assert.equal(ASKS_RULES.includes("valid whole-file writes of the asks checklist are still allowed"), false,
    "hand edits are no longer advertised");
  assert.match(ASKS_RULES, /give status "done" and an optional one-line "proof"; the plugin attaches evidence itself; never edit owner or issue files/);
});
