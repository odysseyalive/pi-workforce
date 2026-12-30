// Live work-list UI and continuation context updates, driven through a stub Pi host.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLatestWork } from "../pwf/plugin/issues.ts";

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
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR"]) saved.set(key, process.env[key]);
  const root = mkdtempSync(join(tmpdir(), "pwf-worklist-live-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(agent, { recursive: true });
  mkdirSync(project, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, agent };
}

async function createHost(t: any, project: string, session: string) {
  const widgets: Array<{ name: string; value: any }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const ctx = {
    cwd: project, hasUI: true, mode: "print",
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
  const pi = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(_tool: any) {},
    registerCommand(_name: string, _command: any) {},
    sendUserMessage: async () => {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi as any);
  return {
    widgets,
    statuses,
    async emit(name: string, event: any) {
      let result: any;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
  };
}

test("work-list widget and loop continuation refresh live", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-live";
  const host = await createHost(t, project, session);
  const lastWidget = () => host.widgets[host.widgets.length - 1];
  const lastStatus = () => host.statuses[host.statuses.length - 1];

  await host.emit("input", { source: "interactive", text: "Please implement the live work list UI" });
  const work = loadLatestWork(project, session);
  assert.ok(work);
  const issueId = work.issue.id;
  assert.equal(lastWidget()?.name, "workforce");
  assert.ok(Array.isArray(lastWidget()?.value));
  assert.match(lastWidget().value.join("\n"), /WORK LIST/);
  assert.match(lastWidget().value.join("\n"), new RegExp(`WORK LIST\\s+${issueId}\\b`));

  const sections: Record<string, string> = {};
  const widgetsBeforeStart = host.widgets.length;
  await host.emit("before_agent_start", { systemPromptOptions: { sections }, systemPrompt: "base" });
  assert.match(sections["workforce-work-list"], /WORK LIST/);
  assert.ok(host.widgets.length > widgetsBeforeStart);

  const asksPath = join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.title = "Live asks title";
  asks.items = [
    { ask: "Wire the refreshed widget", status: "open" },
    { ask: "Show updated rows in continuation", status: "open" },
  ];
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");

  const widgetsBeforeTool = host.widgets.length;
  await host.emit("tool_call", {
    toolCallId: "call-asks-write", toolName: "write", input: { path: asksPath, content: "{}" },
  });
  await host.emit("tool_execution_end", {
    toolCallId: "call-asks-write", toolName: "write", isError: false, result: "ok", durationMs: 1,
  });
  assert.ok(host.widgets.length > widgetsBeforeTool, "asks edit refreshed the widget before turn_end");
  assert.match(lastWidget().value.join("\n"), /Live asks title/);
  const openRows = (text: string) => (text.match(/^\s+open\s/gm) ?? []).length;
  assert.equal(openRows(lastWidget().value.join("\n")), 2, "both open rows render in the panel");

  const widgetsBeforeTurn = host.widgets.length;
  const event: any = {
    message: { role: "assistant", content: [{ type: "text", text: "Working on it." }] },
    entries: [], toolResults: [],
  };
  const result = await host.emit("turn_end", event);
  assert.ok(host.widgets.length > widgetsBeforeTurn, "turn_end refreshed the widget");
  assert.match(lastWidget().value.join("\n"), /Live asks title/);
  assert.match(lastWidget().value.join("\n"), /Wire the refreshed widget/);
  assert.match(lastWidget().value.join("\n"), /Show updated rows in continuation/);
  assert.equal(openRows(lastWidget().value.join("\n")), 2, "both open rows still render after turn_end");

  assert.equal(result?.continue, true);
  const entries = result.entries as any[];
  const workListIndex = entries.findIndex((entry) =>
    entry.type === "custom_message" && entry.customType === "workforce-work-list");
  assert.ok(workListIndex >= 0, "loop continuation carries a fresh workforce-work-list entry");
  const workList = entries[workListIndex];
  assert.equal(workList.display, false);
  assert.match(workList.content, /replaces the earlier work list/i);
  assert.match(workList.content, /WORK LIST/);
  assert.match(workList.content, /Live asks title/);
  assert.match(workList.content, /Wire the refreshed widget/);
  assert.match(workList.content, /Show updated rows in continuation/);
  const loopIndex = entries.findIndex((entry) =>
    entry.type === "custom_message" &&
    (entry.customType === "workforce-loop" || entry.customType === "workforce-cap"));
  assert.ok(loopIndex > workListIndex, "fresh work list precedes the loop continuation");
  assert.equal(entries[loopIndex].display, false, "loop prompt stays model-only");
  assert.match(entries[loopIndex].content, /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.match(entries[loopIndex].content, /Wire the refreshed widget/);
  assert.equal(entries.some((entry) => entry.customType === "workforce-stop"), false,
    "Stop lines are TUI-only entries and do not enter model context");
});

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

async function writeChecklistRows(host: any, project: string, session: string, issueId: string,
  rows: Array<{ ask: string; status: string }>, toolCallId: string): Promise<void> {
  const path = join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = rows;
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolName: "write", toolCallId, isError: false,
    args: { path, file_path: path }, result: {},
  });
}

test("promise, asks, plan, and gate continuations stay model-only; Stop lines stay out of model context", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const offHost = await createHost(t, project, "ses-hidden-off");

  await offHost.emit("input", { source: "interactive", text: "Implement two things and report back clearly." });
  // A request without a status: the session is asked for one before anything else.
  await offHost.emit("turn_end", turnEnd("Done."));
  const asksEvent = turnEnd("Done.");
  const asksResult = await offHost.emit("turn_end", asksEvent);
  assert.equal(asksResult?.continue, true);
  assert.equal(customEntries(asksResult, asksEvent).some((entry) => entry.customType === "workforce-stop"), false,
    "Stop lines are TUI-only entries and do not enter model context");
  const asks = customEntries(asksResult, asksEvent).find((entry) => entry.customType === "workforce-asks");
  assert.ok(asks, "asks continuation is handed to the model");
  assert.equal(asks.display, false, "asks continuation is hidden from the user");
  assert.match(asks.content, /Stop hook reported a problem:\nASKS/);

  await offHost.emit("input", { source: "interactive", text: "Implement the promise feature." });
  await offHost.emit("turn_end", turnEnd("Ready."));
  const promiseEvent = turnEnd("I'll now wire the ledger.");
  const promiseResult = await offHost.emit("turn_end", promiseEvent);
  assert.equal(promiseResult?.continue, true);
  const promise = customEntries(promiseResult, promiseEvent)
    .find((entry) => entry.customType === "workforce-promise");
  assert.ok(promise, "promise continuation is handed to the model");
  assert.equal(promise.display, false, "promise continuation is hidden from the user");
  assert.match(promise.content, /You said you would/);

  process.env.PI_WORKFORCE_GATE = "on";
  const planHost = await createHost(t, project, "ses-hidden-plan");
  await planHost.emit("input", { source: "interactive", text: "Implement the plan fixture." });
  const planWork = loadLatestWork(project, "ses-hidden-plan")!;
  await writeChecklistRows(planHost, project, "ses-hidden-plan", planWork.issue.id,
    [{ ask: "Implement the plan fixture", status: "open" }], "hidden-plan-open");
  const planStartEvent = turnEnd("Ready.");
  const planStart = await planHost.emit("turn_end", planStartEvent);
  assert.equal(planStart?.continue, true);
  const loop = customEntries(planStart, planStartEvent).find((entry) => entry.customType === "workforce-loop");
  assert.ok(loop, "loop prompt is handed to the model");
  assert.equal(loop.display, false, "loop prompt is hidden from the user");
  assert.match(loop.content, /PLAN THIS ASK AND DO NOT WORK IT YET/);
  const planBadEvent = turnEnd("Planning the work now.");
  const planBad = await planHost.emit("turn_end", planBadEvent);
  assert.equal(planBad?.continue, true);
  const planCorrection = customEntries(planBad, planBadEvent)
    .find((entry) => entry.customType === "workforce-plan-correction");
  assert.ok(planCorrection, "plan correction is handed to the model");
  assert.equal(planCorrection.display, false, "plan correction is hidden from the user");
  assert.match(planCorrection.content, /did not name the ask/);

  const gateHost = await createHost(t, project, "ses-hidden-gate");
  await gateHost.emit("input", { source: "interactive", text: "Verify the build." });
  await gateHost.emit("turn_end", turnEnd("Ready."));
  const gateEvent = turnEnd("It is done.");
  const gateResult = await gateHost.emit("turn_end", gateEvent);
  assert.equal(gateResult?.continue, true);
  const gateCorrection = customEntries(gateResult, gateEvent)
    .find((entry) => entry.customType === "workforce-gate-correction");
  assert.ok(gateCorrection, "gate correction is handed to the model");
  assert.equal(gateCorrection.display, false, "gate correction is hidden from the user");
  assert.match(gateCorrection.content, /Stop hook reported a problem/);
});

test("the gate waits for the finished reply and does not judge a tool round", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  process.env.PI_WORKFORCE_GATE = "on";
  const host = await createHost(t, project, "ses-tool-round");
  await host.emit("input", { source: "interactive", text: "Verify the build." });
  await host.emit("turn_end", turnEnd("Ready.")); // no status yet: the session is asked for one first
  const gated = async (toolResults: any[]) => {
    const event = { ...turnEnd("It is done."), toolResults };
    const result = await host.emit("turn_end", event);
    return customEntries(result, event).map((entry) => entry.customType);
  };
  assert.deepEqual(await gated([{ toolName: "read", content: [] }]), [], "a tool round is not judged");
  assert.deepEqual(await gated([]), ["workforce-gate-correction"], "the same reply without tools is");
});

test("a row that stays open after its work step is planned again", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-plan-again";
  const host = await createHost(t, project, session);
  await host.emit("input", { source: "interactive", text: "Implement the pump and the valve." });
  const issueId = loadLatestWork(project, session)!.issue.id;
  const rows = [{ ask: "Implement the pump", status: "open" }, { ask: "Implement the valve", status: "open" }];
  await writeChecklistRows(host, project, session, issueId, rows, "rows-first");
  const step = async (text: string) => {
    const event = turnEnd(text);
    const result = await host.emit("turn_end", event);
    return customEntries(result, event).find((entry) => entry.customType === "workforce-loop")?.content ?? "";
  };
  assert.match(await step("Ready."), /PLAN THIS ASK.*Implement the pump/);
  assert.match(await step("Plan: implement the pump."), /The ask you planned is: Implement the pump/);
  // The work step finds another row, so the pump is not passed over and comes first again.
  await writeChecklistRows(host, project, session, issueId,
    [...rows, { ask: "Implement the hose", status: "open" }], "rows-more");
  assert.match(await step("The pump needs a hose."), /PLAN THIS ASK.*Implement the pump/);
});

test("work-list UI clears when there is no tracked work", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(t, project, "ses-empty");
  const sections: Record<string, string> = {};
  await host.emit("before_agent_start", { systemPromptOptions: { sections }, systemPrompt: "base" });
  assert.deepEqual(host.widgets.at(-1), { name: "workforce", value: undefined });
  assert.equal(host.statuses.some((entry) => entry.name === "workforce"), false);
});
