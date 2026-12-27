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

  await host.emit("input", { source: "user", text: "Please implement the live work list UI" });
  const work = loadLatestWork(project, session);
  assert.ok(work);
  const issueId = work.issue.id;
  assert.equal(lastWidget()?.name, "workforce");
  assert.ok(Array.isArray(lastWidget()?.value));
  assert.match(lastWidget().value.join("\n"), /WORK LIST/);
  assert.match(String(lastStatus()?.value), new RegExp(`^${issueId}: 1 open`));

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
  const statusesBeforeTool = host.statuses.length;
  await host.emit("tool_call", {
    toolCallId: "call-asks-write", toolName: "write", input: { path: asksPath, content: "{}" },
  });
  await host.emit("tool_execution_end", {
    toolCallId: "call-asks-write", toolName: "write", isError: false, result: "ok", durationMs: 1,
  });
  assert.ok(host.widgets.length > widgetsBeforeTool, "asks edit refreshed the widget before turn_end");
  assert.ok(host.statuses.length > statusesBeforeTool, "asks edit refreshed the status before turn_end");
  assert.match(lastWidget().value.join("\n"), /Live asks title/);
  assert.match(String(lastStatus().value), /2 open/);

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
  assert.match(String(lastStatus().value), /2 open/);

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
  assert.match(entries[loopIndex].content, /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.match(entries[loopIndex].content, /Wire the refreshed widget/);
});

test("work-list UI clears when there is no tracked work", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const host = await createHost(t, project, "ses-empty");
  const sections: Record<string, string> = {};
  await host.emit("before_agent_start", { systemPromptOptions: { sections }, systemPrompt: "base" });
  assert.deepEqual(host.widgets.at(-1), { name: "workforce", value: undefined });
  assert.deepEqual(host.statuses.at(-1), { name: "workforce", value: undefined });
});
