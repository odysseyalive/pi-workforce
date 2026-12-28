// 8n: the jury judges only the row the work-list loop handed out, never a plan turn,
// and the jury cap notice is cleared once that ask closes (including on a new ask).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absorbSessionChecklist, loadIssue } from "../pwf/plugin/issues.ts";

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
        key === "PWF_TEST_STARTS" || key === "WORKFORCE_SUBAGENTS_DIR" || key === "WORKFORCE_BG_DIR") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-jury-loop-"));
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
  process.env.PI_WORKFORCE_BG = "off";
  const thresholds = join(root, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({
    version: 1, samples: { blind: 0, audit: 0 }, jury: { enabled: true },
  }));
  process.env.PI_WORKFORCE_THRESHOLDS = thresholds;
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bg };
}

function installAgent(agentDir: string, name: string): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\nspawn: false\nreadonly: true\n---\nJudge.\n`);
}

function installFakePi(root: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "const prompt = mode === 'json' ? (args[args.length - 1] || '') : '';",
    "if (process.env.PWF_TEST_STARTS) fs.appendFileSync(process.env.PWF_TEST_STARTS, JSON.stringify({ mode, prompt }) + '\\n');",
    "emit({ type: 'session', id: 'child-juror' });",
    "const no = /## ask\\nAlpha fixture/.test(prompt);",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: no ? 'ok: no\\nreason: Alpha fixture is not supported' : 'ok: yes\\nreason: supported by the record' }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const notifications: Array<{ message: string; kind: string }> = [];
  const widgets: Array<{ name: string; value: any }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify(message: string, kind: string) { notifications.push({ message, kind }); },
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
    sendMessage(message: any, options: any) { messages.push({ message, options }); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, messages, notifications, widgets, statuses, handlers,
    lastWidget: () => JSON.stringify(widgets[widgets.length - 1]?.value ?? []),
    juryStatus: () => statuses.filter((entry) => entry.name === "workforce-jury").at(-1)?.value,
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

function jurorCalls(path: string): Array<{ mode: string; prompt: string }> {
  let raw = "";
  try { raw = readFileSync(path, "utf8"); } catch { return []; }
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function customEntries(result: any, event: any): any[] {
  const entries = result?.entries ?? event.entries ?? [];
  return entries.filter((entry: any) => entry?.type === "custom_message");
}

function asksPath(project: string, session: string, issueId: string): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

async function writeChecklist(host: any, project: string, session: string, issueId: string,
  rows: Array<{ ask: string; status: string; proof?: string }>, toolCallId: string): Promise<void> {
  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = rows;
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolName: "write", toolCallId, isError: false,
    args: { path, file_path: path }, result: {},
  });
}

test("a loop work turn judges only the handed-out row and a plan turn seats no jury", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-jury-loop-row";
  const host = await createHost(project, session);

  await host.emit("input", { source: "user", text: "Implement two separate jobs and report back clearly." });
  await writeChecklist(host, project, session, "i1", [
    { ask: "Alpha fixture", status: "open" },
    { ask: "Beta fixture", status: "open" },
  ], "c-open");

  const firstEvent = turnEnd("Context noted.");
  const first = await host.emit("turn_end", firstEvent);
  assert.equal(first?.continue, true);
  const planEntry = customEntries(first, firstEvent).find((entry: any) =>
    entry.customType === "workforce-loop");
  assert.match(planEntry?.content ?? "", /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.match(planEntry?.content ?? "", /Alpha fixture/);
  assert.equal(planEntry?.display, false, "loop prompt stays model-only");
  const firstJury = customEntries(first, firstEvent).find((entry: any) =>
    entry.customType === "workforce-jury");
  assert.ok(firstJury, "jury line is handed to the model");
  assert.equal(firstJury.display, false, "jury line stays model-only");
  assert.match(firstJury.content, /Last juror pass/);
  const callsBeforePlan = jurorCalls(starts).length;
  assert.equal(callsBeforePlan, 1, "the initial reply is judged");

  const planEvent = turnEnd("Plan: Alpha fixture. I will implement the Alpha fixture.");
  const plan = await host.emit("turn_end", planEvent);
  assert.equal(plan?.continue, true);
  assert.equal(jurorCalls(starts).length, callsBeforePlan, "a plan turn never seats the jury");
  assert.equal(customEntries(plan, planEvent).some((entry: any) =>
    entry.customType === "workforce-jury" || entry.customType === "workforce-jury-no"), false);
  assert.equal(host.notifications.some((entry) =>
    /^Workforce jury i1: (yes|no)\b/.test(entry.message)), false,
    "routine verdicts are not shown as user warnings");
  const workEntry = customEntries(plan, planEvent).find((entry: any) =>
    entry.customType === "workforce-loop");
  assert.match(workEntry?.content ?? "", /The ask you planned is: Alpha fixture/);
  assert.equal(workEntry?.display, false, "work prompt stays model-only");

  const workEvent = turnEnd("Implemented the Alpha fixture.");
  const work = await host.emit("turn_end", workEvent);
  assert.equal(work?.continue, true);
  const workJuryEntries = customEntries(work, workEvent).filter((entry: any) =>
    entry.customType === "workforce-jury" || entry.customType === "workforce-jury-no");
  assert.ok(workJuryEntries.length > 0, "negative jury verdict is handed to the model");
  assert.ok(workJuryEntries.every((entry: any) => entry.display === false),
    "jury and jury-no lines stay model-only");
  const juryNo = workJuryEntries.find((entry: any) => entry.customType === "workforce-jury-no");
  assert.ok(juryNo, "jury-no continuation is emitted");
  assert.match(juryNo.content, /Stop hook reported a problem/);
  const calls = jurorCalls(starts);
  assert.equal(calls.length, callsBeforePlan + 1, "the work turn is judged");
  const workPrompt = calls[calls.length - 1]!.prompt;
  assert.match(workPrompt, /Alpha fixture/, "the juror receives the handed-out row's ask");
  assert.match(workPrompt, /"status":"(?:open|working)"/, "the juror receives the row's status");
  assert.doesNotMatch(workPrompt, /Beta fixture/, "other open rows of the issue are not judged");

  await host.shutdown();
});

test("the jury cap-3 notice appears and is cleared when the ask closes or a new ask opens", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-jury-cap-clear";
  const host = await createHost(project, session);

  await host.emit("input", { source: "user", text: "Implement the single fixture job and report back clearly." });
  await writeChecklist(host, project, session, "i1", [
    { ask: "Alpha fixture", status: "open" },
  ], "c-open");

  await host.emit("turn_end", turnEnd("Context noted.")); // initial judgment (yes) then plan
  await host.emit("turn_end", turnEnd("Plan: Alpha fixture. I will implement the Alpha fixture.")); // plan skipped, work queued
  const noOne = await host.emit("turn_end", turnEnd("Work one."));
  assert.equal(noOne?.continue, true, "round 1 is continued");
  const noTwo = await host.emit("turn_end", turnEnd("Work two."));
  assert.equal(noTwo?.continue, true, "round 2 is continued");
  await writeChecklist(host, project, session, "i1", [
    { ask: "Alpha fixture", status: "working" },
  ], "c-working");
  const noThree = await host.emit("turn_end", turnEnd("Work three.")); // round 3 no, re-plans row
  assert.equal(noThree?.continue, true);
  const replan = customEntries(noThree, turnEnd("Work three.")).find((entry: any) =>
    entry.customType === "workforce-loop");
  assert.match(replan?.content ?? "", /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.equal(replan?.display, false, "re-plan prompt stays model-only");
  await host.emit("turn_end", turnEnd("Plan again: Alpha fixture. I will implement the Alpha fixture."));
  const callsBeforeCap = jurorCalls(starts).length;
  assert.equal(callsBeforeCap, 4, "one initial yes and three no verdicts ran");
  assert.equal(host.notifications.filter((entry) =>
    /^Workforce jury i1: (yes|no)\b/.test(entry.message)).length, 0,
    "routine yes/no verdicts do not notify the user");

  await host.emit("turn_end", turnEnd("Work four."));
  assert.equal(jurorCalls(starts).length, callsBeforeCap, "the capped attempt does not run another juror");
  const capMessage = "Workforce jury i1: cap 3 reached; ask remains open.";
  assert.equal(host.notifications.filter((entry) =>
    entry.message === capMessage && entry.kind === "warning").length, 1, "the cap notice appears once");
  assert.equal(host.juryStatus(), capMessage, "the clearable status carries the cap notice");
  assert.match(host.lastWidget(), /cap 3 reached; ask remains open/,
    "the widget carries the cap notice while the ask is open");

  await writeChecklist(host, project, session, "i1", [
    { ask: "Alpha fixture", status: "done", proof: "implemented" },
  ], "c-done");
  assert.equal(loadIssue(project, session, "i1").state, "closed");
  assert.equal(host.juryStatus(), undefined, "closing the ask clears the cap status");
  assert.doesNotMatch(host.lastWidget(), /cap 3 reached; ask remains open/,
    "closing the ask removes the cap notice from the widget");

  await host.emit("input", { source: "user", text: "Implement another single fixture job and report back clearly." });
  assert.doesNotMatch(host.lastWidget(), /cap 3 reached; ask remains open/,
    "a new ask does not carry the old cap notice");
  assert.equal(host.juryStatus(), undefined);

  await host.shutdown();
});
