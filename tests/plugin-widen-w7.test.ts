// W7: Stop lines, jury verdicts, and continuation reasons are dimmed TUI-only entries,
// outside LLM context, while print/RPC/JSON modes stay unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "../pwf/plugin/worklist.ts";
import { createIssue } from "../pwf/plugin/issues.ts";
import { STOP_ENTRY_TYPE, JURY_ENTRY_TYPE, WHY_ENTRY_TYPE, renderDimEntry, verdictEntryData } from "../pwf/plugin/tui-lines.ts";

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

function isolated(t: any, label = "w7") {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") ||
        key.startsWith("WORKFORCE_")) {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") ||
        key.startsWith("WORKFORCE_")) {
      delete process.env[key];
    }
  }
  const root = mkdtempSync(join(tmpdir(), `pwf-${label}-`));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const bg = join(root, "bg");
  const heavy = join(root, "heavy");
  for (const dir of [home, agent, project, subagents, bg, heavy]) mkdirSync(dir, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bg, heavy };
}

function installJuror(agentDir: string): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "juror.md"),
    "---\nname: juror\ndescription: test juror\ntools: [read]\nspawn: false\nreadonly: true\n---\nJudge.\n");
}

function installFakePi(root: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "if (process.env.PWF_TEST_STARTS) fs.appendFileSync(process.env.PWF_TEST_STARTS, JSON.stringify({ prompt: args[args.length - 1] || '' }) + '\\n');",
    "emit({ type: 'session', id: 'child-w7-juror' });",
    "const mode = process.env.PWF_JUROR_MODE || 'yes';",
    "let text = 'ok: yes\\nreason: supported by the record\\nnotes: none\\ncategory: other';",
    "if (mode === 'no') text = 'ok: no\\nreason: the record contradicts the claim\\nnotes: none\\ncategory: contradicting-claim';",
    "else if (mode === 'long-no') text = 'ok: no\\nreason: ' + 'R'.repeat(240) + '\\nnotes: none\\ncategory: other';",
    "else if (mode === 'noverdict') text = 'plain prose with no verdict';",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

function enableJury(root: string): void {
  process.env.PI_WORKFORCE_JURY = "on";
  const thresholds = join(root, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({
    version: 1, samples: { blind: 0, audit: 0 }, jury: { enabled: true },
  }));
  process.env.PI_WORKFORCE_THRESHOLDS = thresholds;
}

async function createHost(project: string, session: string, options: {
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  activeTools?: string[];
} = {}) {
  const mode = options.mode ?? "tui";
  const hasUI = options.hasUI ?? (mode === "tui" || mode === "rpc");
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const notifications: Array<{ message: string; kind: string }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const appended: Array<{ customType: string; data: any }> = [];
  const renderers = new Map<string, Function>();
  const ctx: any = {
    cwd: project, hasUI, mode,
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify(message: string, kind: string) { notifications.push({ message, kind }); },
      setWidget() {},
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
    registerEntryRenderer(customType: string, renderer: Function) { renderers.set(customType, renderer); },
    appendEntry(customType: string, data: any) { appended.push({ customType, data }); },
    getActiveTools: () => options.activeTools ?? ["read", "bash", "web_search", "web_fetch"],
    sendUserMessage: async () => {},
    sendMessage(message: any, sendOptions: any) { messages.push({ message, options: sendOptions }); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, messages, notifications, statuses, appended, renderers,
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
  return { message: { role: "assistant", content: [{ type: "text", text }] }, entries: [], toolResults: [] };
}

function customEntries(result: any, event: any): any[] {
  return (result?.entries ?? event.entries ?? []).filter((entry: any) => entry?.type === "custom_message");
}

function renderEntry(host: any, customType: string, data: any, width = 80) {
  const renderer = host.renderers.get(customType) ?? renderDimEntry;
  const calls: Array<{ color: string; text: string }> = [];
  const theme = {
    fg(color: string, text: string) {
      calls.push({ color, text });
      return text;
    },
  };
  const component = renderer({ type: "custom", customType, data }, { expanded: false }, theme);
  const lines = component.render(width) as string[];
  return { lines, calls };
}

function readTool(callId: string, path: string): any {
  return {
    toolName: "read", toolCallId: callId, isError: false,
    args: { path }, result: { content: [{ type: "text", text: "file text" }] }, durationMs: 1,
  };
}

test("a finished turn appends both dimmed Stop lines and keeps them out of model context", { concurrency: false }, async (t) => {
  const { root, project, agent } = isolated(t, "w7-stop");
  installJuror(agent);
  enableJury(root);
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  const session = "ses-w7-stop-lines";
  const host = await createHost(project, session);
  assert.ok(host.renderers.has(STOP_ENTRY_TYPE), "Stop renderer is registered on init");
  assert.ok(host.renderers.has(JURY_ENTRY_TYPE), "jury renderer is registered on init");
  assert.ok(host.renderers.has(WHY_ENTRY_TYPE), "why renderer is registered on init");

  await host.emit("input", { source: "interactive", text: "Implement one short job and report back clearly." });
  await host.emit("tool_execution_end", readTool("c-read-1", "a.ts"));
  await host.emit("tool_execution_end", readTool("c-read-2", "a.ts"));
  const event = turnEnd("The file says hello.");
  const result = await host.emit("turn_end", event);
  assert.notEqual(result?.continue, true);
  const entries = result?.entries ?? event.entries;
  assert.equal(entries.some((entry: any) => entry?.type === "custom_message"), false,
    "no Stop custom_message is added to model context");
  assert.equal(entries.some((entry: any) => /Stop says:|GROUNDING|WIDEN|Judge says:/.test(JSON.stringify(entry))), false,
    "Stop lines never enter event.entries/model context");

  const stops = host.appended.filter((entry) => entry.customType === STOP_ENTRY_TYPE);
  assert.equal(stops.length, 1, "one Stop entry per finished turn");
  const data = stops[0].data;
  assert.equal(data.grounding, "Stop says: GROUNDING 2 reads · 1 distinct");
  assert.match(data.widen, /^Stop says: WIDEN /);
  assert.match(String(data.text), /Stop says: GROUNDING 2 reads · 1 distinct\nStop says: WIDEN /);

  const rendered = renderEntry(host, STOP_ENTRY_TYPE, data, 80);
  assert.deepEqual(rendered.calls.map((call) => call.color), ["dim", "dim"],
    "both Stop lines render through theme.fg(\"dim\", ...)");
  assert.equal(rendered.lines.length, 2, "both GROUNDING and WIDEN lines are visible");
  assert.match(rendered.lines[0], /^Stop says: GROUNDING 2 reads · 1 distinct$/);
  assert.match(rendered.lines[1], /^Stop says: WIDEN /);
  for (const line of rendered.lines) assert.ok(visibleWidth(line) <= 80);
  await host.shutdown();
});

test("print, rpc, and json modes add no TUI entries and no Stop/verdict model lines", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w7-modes");
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  for (const mode of ["print", "rpc", "json"] as const) {
    const host = await createHost(project, `ses-w7-${mode}`, { mode });
    await host.emit("input", { source: "interactive", text: `Implement mode ${mode} clearly.` });
    const event = turnEnd("Done.");
    const result = await host.emit("turn_end", event);
    assert.notEqual(result?.continue, true);
    assert.equal(host.appended.length, 0, `${mode} mode gets no TUI-only appendEntry lines`);
    const entries = result?.entries ?? event.entries;
    assert.equal(entries.some((entry: any) => entry?.type === "custom_message"), false,
      `${mode} mode adds no trailing custom_message after the final answer`);
    assert.equal(entries.some((entry: any) => /Stop says:|GROUNDING|WIDEN|Judge says:/.test(JSON.stringify(entry))), false,
      `${mode} mode keeps Stop/verdict lines out of model context`);
    await host.shutdown();
  }
});

test("a gate continuation shows one short Gate says why line while the full correction stays hidden", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w7-gate");
  process.env.PI_WORKFORCE_GATE = "on";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  const session = "ses-w7-gate";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Verify the build." });
  const event = turnEnd("It is done.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "the gate sends the turn on");
  const correction = customEntries(result, event).find((entry: any) =>
    entry.customType === "workforce-gate-correction");
  assert.ok(correction, "the full gate correction still reaches the model");
  assert.equal(correction.display, false, "the full correction stays hidden");
  assert.match(correction.content, /Stop hook reported a problem:\nA gate check/);

  const whys = host.appended.filter((entry) => entry.customType === WHY_ENTRY_TYPE);
  assert.equal(whys.length, 1, "one visible why line for the gate continuation");
  assert.equal(whys[0].data.kind, "gate");
  assert.match(String(whys[0].data.text), /^Gate says: blocked on /);
  assert.equal(String(whys[0].data.text).includes("\n"), false, "the why reason is one line");
  assert.equal(String(whys[0].data.text).includes("A gate check, not a new request"), false,
    "the full correction text stays hidden");
  const rendered = renderEntry(host, WHY_ENTRY_TYPE, whys[0].data, 60);
  assert.deepEqual(rendered.calls.map((call) => call.color), ["dim"]);
  assert.match(rendered.lines[0], /^Gate says: /);
  assert.ok(visibleWidth(rendered.lines[0]) <= 60);
  await host.shutdown();
});

test("a stuck continuation shows one short Stuck says why line while the full correction stays hidden", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w7-stuck");
  process.env.PI_WORKFORCE_GATE = "on";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  const session = "ses-w7-stuck";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive",
    text: "Investigate the intermittent 403 on the gateway and explain the cause." });
  const event = turnEnd("The cause is unknown.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "stuck sends the turn on");
  const correction = customEntries(result, event).find((entry: any) =>
    entry.customType === "workforce-stuck-correction");
  assert.ok(correction, "the full stuck correction still reaches the model");
  assert.equal(correction.display, false, "the full correction stays hidden");
  assert.match(correction.content, /Stop hook reported a problem:\n/);

  const whys = host.appended.filter((entry) => entry.customType === WHY_ENTRY_TYPE);
  assert.equal(whys.length, 1, "one visible why line for the stuck continuation");
  assert.equal(whys[0].data.kind, "stuck");
  assert.match(String(whys[0].data.text), /^Stuck says: /);
  assert.match(String(whys[0].data.text), /hearing/);
  assert.match(String(whys[0].data.text), /no hearing source opened/);
  assert.equal(String(whys[0].data.text).includes("A widen check, not a new request"), false,
    "the full correction text stays hidden");
  const rendered = renderEntry(host, WHY_ENTRY_TYPE, whys[0].data, 50);
  assert.match(rendered.lines[0], /^Stuck says: /);
  assert.ok(visibleWidth(rendered.lines[0]) <= 50);
  await host.shutdown();
});

test("a yes verdict is a dimmed TUI line and Judge is reading status is transient", { concurrency: false }, async (t) => {
  const { root, project, agent } = isolated(t, "w7-jury-yes");
  installJuror(agent);
  installFakePi(root);
  enableJury(root);
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  process.env.PWF_JUROR_MODE = "yes";
  const session = "ses-w7-jury-yes";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Test the widget now." });
  const event = turnEnd("The widget passes the test.");
  const result = await host.emit("turn_end", event);
  assert.notEqual(result?.continue, true);

  const statuses = host.statuses.filter((entry) => entry.name === "workforce-jury").map((entry) => entry.value);
  assert.ok(statuses.some((value) => value === "Judge is reading: touch"),
    `judge status names the seated sense: ${JSON.stringify(statuses)}`);
  assert.equal(statuses.at(-1), undefined, "the transient Judge is reading status is cleared after judging");

  const verdicts = host.appended.filter((entry) => entry.customType === JURY_ENTRY_TYPE);
  assert.equal(verdicts.length, 1, "one visible line per verdict");
  assert.equal(verdicts[0].data.verdict, "yes");
  assert.match(verdicts[0].data.reason, /supported by the record/);
  assert.match(String(verdicts[0].data.text), /^Judge says: yes — supported by the record/);
  const rendered = renderEntry(host, JURY_ENTRY_TYPE, verdicts[0].data, 80);
  assert.deepEqual(rendered.calls.map((call) => call.color), ["dim"]);
  assert.match(rendered.lines[0], /^Judge says: yes — /);
  assert.equal(customEntries(result, event).some((entry: any) => entry.customType === "workforce-jury"), false,
    "the routine verdict is not a model custom_message");
  await host.shutdown();
});

test("a no verdict is a dimmed TUI line while the hidden correction reaches the model", { concurrency: false }, async (t) => {
  const { root, project, agent } = isolated(t, "w7-jury-no");
  installJuror(agent);
  installFakePi(root);
  enableJury(root);
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  process.env.PWF_JUROR_MODE = "no";
  const session = "ses-w7-jury-no";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Test the widget now." });
  const event = turnEnd("The widget works.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "a no sends the turn on");

  const verdicts = host.appended.filter((entry) => entry.customType === JURY_ENTRY_TYPE);
  assert.equal(verdicts.length, 1, "one visible verdict line");
  assert.equal(verdicts[0].data.verdict, "no");
  assert.match(verdicts[0].data.reason, /the record contradicts the claim/);
  assert.match(String(verdicts[0].data.text), /^Judge says: no — the record contradicts the claim/);

  const entries = customEntries(result, event);
  const juryNo = entries.find((entry: any) => entry.customType === "workforce-jury-no");
  assert.ok(juryNo, "the hidden jury-no continuation still reaches the model");
  assert.equal(juryNo.display, false, "the full correction stays hidden");
  assert.match(juryNo.content, /Stop hook reported a problem:\nA jury check/);
  assert.equal(entries.some((entry: any) => entry.customType === "workforce-jury"), false,
    "the routine no verdict is not a model custom_message");
  assert.equal(entries.some((entry: any) => /Stop says:|Judge says:/.test(JSON.stringify(entry))), false,
    "Stop and verdict lines stay out of model context");
  const statuses = host.statuses.filter((entry) => entry.name === "workforce-jury").map((entry) => entry.value);
  assert.ok(statuses.some((value) => /^Judge is reading: /.test(String(value ?? ""))));
  assert.equal(statuses.at(-1), undefined, "transient judge status cleared after the no verdict");
  await host.shutdown();
});

test("a no-verdict judge result shows a dimmed no verdict line with its diagnostic", { concurrency: false }, async (t) => {
  const { root, project, agent } = isolated(t, "w7-jury-noverdict");
  installJuror(agent);
  installFakePi(root);
  enableJury(root);
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  process.env.PWF_JUROR_MODE = "noverdict";
  const session = "ses-w7-jury-noverdict";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Test the widget now." });
  const event = turnEnd("The widget works.");
  const result = await host.emit("turn_end", event);
  assert.notEqual(result?.continue, true, "an unjudged result does not continue the turn");

  const verdicts = host.appended.filter((entry) => entry.customType === JURY_ENTRY_TYPE);
  assert.equal(verdicts.length, 1, "one visible no-verdict line");
  assert.equal(verdicts[0].data.verdict, "no verdict");
  assert.match(verdicts[0].data.reason, /out-of-contract verdict/);
  assert.match(String(verdicts[0].data.text), /^Judge says: no verdict — /);
  const rendered = renderEntry(host, JURY_ENTRY_TYPE, verdicts[0].data, 80);
  assert.deepEqual(rendered.calls.map((call) => call.color), ["dim"]);
  assert.match(rendered.lines[0], /^Judge says: no verdict — /);

  const statuses = host.statuses.filter((entry) => entry.name === "workforce-jury").map((entry) => entry.value);
  assert.ok(statuses.some((value) => /^Judge is reading: /.test(String(value ?? ""))));
  assert.ok(statuses.some((value) => /unjudged/.test(String(value ?? ""))),
    "status is updated to the unjudged notice after judging");
  await host.shutdown();
});

test("worked-row and carried Stop WIDEN lines carry their senses in the dimmed TUI entry", { concurrency: false, timeout: 30000 }, async (t) => {
  const worked = isolated(t, "w7-worked-line");
  installJuror(worked.agent);
  installFakePi(worked.root);
  enableJury(worked.root);
  process.env.PI_WORKFORCE_LOOP = "on";
  const workedSession = "ses-w7-worked-line";
  const workedHost = await createHost(worked.project, workedSession);
  await workedHost.emit("input", { source: "interactive", text: "Run the gateway tests now." });
  await workedHost.emit("turn_end", turnEnd("Plan the gateway tests now."));
  await workedHost.emit("before_agent_start", {
    messageType: "custom",
    message: { customType: "workforce-loop",
      content: "The ask you planned is: Run the gateway tests now. Do it now." },
    systemPromptOptions: { sections: {} },
  });
  await workedHost.emit("turn_end", turnEnd("The ask is to run the gateway tests now."));
  await workedHost.emit("before_agent_start", {
    messageType: "custom",
    message: { customType: "workforce-loop",
      content: "The ask you planned is: Run the gateway tests now. Do it now." },
    systemPromptOptions: { sections: {} },
  });
  await workedHost.emit("tool_execution_end", {
    toolCallId: "c-touch", toolName: "bash", isError: false,
    args: { command: "pytest -q tests/test_gateway.py" },
    result: { content: [{ type: "text", text: "1 passed" }], details: { exitCode: 0 } },
  });
  await workedHost.emit("turn_end", turnEnd("The gateway tests pass."));
  const workedStops = workedHost.appended.filter((entry) => entry.customType === STOP_ENTRY_TYPE);
  assert.equal(String(workedStops.at(-1).data.widen),
    "Stop says: WIDEN work claim · needed touch · opened");
  const workedRender = renderEntry(workedHost, STOP_ENTRY_TYPE, workedStops.at(-1).data, 120);
  assert.equal(workedRender.lines.find((line) => /^Stop says: WIDEN /.test(line)),
    "Stop says: WIDEN work claim · needed touch · opened");
  assert.ok(workedRender.calls.some((call) => call.color === "dim"));
  await workedHost.shutdown();

  const carried = isolated(t, "w7-carried-line");
  installJuror(carried.agent);
  installFakePi(carried.root);
  enableJury(carried.root);
  process.env.PI_WORKFORCE_LOOP = "off";
  const carriedSession = "ses-w7-carried-line";
  createIssue(carried.project, carriedSession, "Investigate intermittent 403 errors on the gateway.");
  createIssue(carried.project, carriedSession, "acknowledged");
  const carriedHost = await createHost(carried.project, carriedSession);
  await carriedHost.emit("input", { source: "interactive", text: "continue" });
  await carriedHost.emit("turn_end", turnEnd("The third run is still on the pod."));
  const carriedStops = carriedHost.appended.filter((entry) => entry.customType === STOP_ENTRY_TYPE);
  assert.equal(String(carriedStops.at(-1).data.widen),
    "Stop says: WIDEN carried work claim · needed touch · opened");
  const carriedRender = renderEntry(carriedHost, STOP_ENTRY_TYPE, carriedStops.at(-1).data, 80);
  assert.equal(carriedRender.lines.find((line) => /^Stop says: WIDEN /.test(line)),
    "Stop says: WIDEN carried work claim · needed touch · opened");
  assert.ok(carriedRender.calls.some((call) => call.color === "dim"));
  await carriedHost.shutdown();
});

test("long verdict reasons are cut to renderer width without cutting the Judge label", async () => {
  const longReason = "R".repeat(300) + " TAIL";
  const data = verdictEntryData({ turn: 2, verdict: { ok: "no", reason: longReason } });
  const calls: Array<{ color: string; text: string }> = [];
  const theme = { fg(color: string, text: string) { calls.push({ color, text }); return text; } };
  const component = renderDimEntry({ type: "custom", customType: JURY_ENTRY_TYPE, data }, { expanded: false }, theme);
  const lines = component.render(44) as string[];
  assert.equal(lines.length, 1);
  assert.ok(visibleWidth(lines[0]) <= 44, `line fits width: ${visibleWidth(lines[0])}`);
  assert.ok(lines[0].startsWith("Judge says: no — "), "the label is never cut");
  assert.match(lines[0], /\.\.\.$/, "the reason is cut with an ellipsis");
  assert.equal(lines[0].includes(longReason), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].color, "dim");

  const dataStop = {
    lines: [
      "Stop says: GROUNDING 2 reads · 1 distinct",
      "Stop says: WIDEN carried work claim · needed touch · opened - sampled for audit",
    ],
  };
  const stopCalls: Array<{ color: string; text: string }> = [];
  const stopTheme = { fg(color: string, text: string) { stopCalls.push({ color, text }); return text; } };
  const stopComponent = renderDimEntry({ type: "custom", customType: STOP_ENTRY_TYPE, data: dataStop },
    { expanded: false }, stopTheme);
  const stopLines = stopComponent.render(30) as string[];
  assert.equal(stopLines.length, 2);
  assert.ok(stopLines[0].startsWith("Stop says: GROUNDING"), "GROUNDING label stays intact");
  assert.ok(stopLines[1].startsWith("Stop says: WIDEN"), "WIDEN label stays intact");
  for (const line of stopLines) assert.ok(visibleWidth(line) <= 30, `Stop line fits width: ${visibleWidth(line)}`);
  assert.deepEqual(stopCalls.map((call) => call.color), ["dim", "dim"]);
});
