// W8: a turn with no own docket (peer note, agent result, background notice, bare
// continue/resume/pick-up) inherits seat-only carried work from earlier open issue rows.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockingSenses, decide as decideGate } from "../pwf/plugin/gate.ts";
import { carriedDocket, createIssue, selectCarriedDocket } from "../pwf/plugin/issues.ts";
import { seat as seatingSeat } from "../pwf/plugin/seating.ts";
import { STOP_ENTRY_TYPE, renderDimEntry } from "../pwf/plugin/tui-lines.ts";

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

function isolated(t: any, label = "w8") {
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
    "emit({ type: 'session', id: 'child-w8-juror' });",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok: yes\\nreason: supported by the record\\nnotes: none\\ncategory: other' }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

function enableJury(root: string): void {
  process.env.PI_WORKFORCE_JURY = "on";
  process.env.PI_WORKFORCE_GATE = "on";
  process.env.PI_WORKFORCE_LOOP = "off";
  const thresholds = join(root, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({
    version: 1, samples: { blind: 0, audit: 0 }, jury: { enabled: true },
  }));
  process.env.PI_WORKFORCE_THRESHOLDS = thresholds;
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const notifications: Array<{ message: string; kind: string }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const appended: Array<{ customType: string; data: any }> = [];
  const renderers = new Map<string, Function>();
  const ctx: any = {
    cwd: project, hasUI: true, mode: "tui",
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
    getActiveTools: () => ["read", "bash", "web_search", "web_fetch"],
    sendUserMessage: async () => {},
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, notifications, statuses, appended, renderers, handlers,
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

function jurorCalls(path: string): Array<{ prompt: string }> {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

function juryRecords(project: string, session: string): any[] {
  const dir = join(project, ".pi", "workforce", "jury");
  const out: any[] = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(session + ".") || !name.endsWith(".jsonl")) continue;
      out.push(...readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
    }
  } catch { /* none */ }
  return out;
}

function renderEntry(host: any, customType: string, data: any, width = 100) {
  const renderer = host.renderers.get(customType) ?? renderDimEntry;
  const calls: Array<{ color: string; text: string }> = [];
  const theme = {
    fg(color: string, text: string) {
      calls.push({ color, text });
      return text;
    },
  };
  const component = renderer({ type: "custom", customType, data }, { expanded: false }, theme);
  return { lines: component.render(width) as string[], calls };
}

function carriedRecord(records: any[]): any {
  const record = records.at(-1);
  assert.ok(record, "a jury record exists");
  assert.equal(record.status, "judged");
  assert.deepEqual(record.carried.senses, ["touch"]);
  assert.equal(record.carried.issues[0].issue, "i1");
  assert.match(record.carried.issues[0].prompt, /Intermittent|intermittent/);
  assert.equal(record.seatOnly, true);
  assert.equal(record.sampled, false);
  assert.ok(record.sources.some((source: any) =>
    source.kind === "carried" && source.seatOnly === true &&
    source.sense === "touch" && source.issue === "i1"));
  return record;
}

test("seat: carried senses seat always without sampling, never gate, and dedupe", () => {
  const carried = {
    senses: ["touch"],
    issues: [{ issue: "i1", title: "Earlier work", prompt: "Investigate intermittent 403 errors",
      peer: "peer-z", rows: [{ ask: "Investigate intermittent 403 errors", status: "open" }] }],
  };
  const result = seatForTest({ ask: { injected: false, senses: [], kinds: [], carried },
    reply: "The third run is still on the pod.", audit: 0, blind: 0 });
  assert.deepEqual(result.seats, ["touch"]);
  assert.equal(result.sampled, false);
  assert.equal(result.seatOnly, true);
  assert.deepEqual(result.carried.senses, ["touch"]);
  assert.deepEqual(result.carried.issues, carried.issues);
  const source = result.sources.find((entry: any) => entry.sense === "touch");
  assert.equal(source.kind, "carried");
  assert.equal(source.name, "work");
  assert.equal(source.seatOnly, true);
  assert.equal(source.issue, "i1");
  assert.equal(source.peer, "peer-z");
  assert.deepEqual(result.trips, [], "carried is not a reply trip");

  assert.deepEqual(blockingSenses({
    injected: false, senses: [], carried,
    kinds: [{ kind: "work", sense: "touch", seatOnly: true, carried: "i1" }],
  }), []);
  const decision = decideGate({
    ask: { injected: false, kinds: [{ kind: "carried work", sense: "touch", seatOnly: true }],
      carried, trigger: "reply" },
    counts: { sight: { successes: 0 }, hearing: { successes: 0 }, touch: { successes: 0 }, taste: { successes: 0 } },
    continuation: false, enabled: true,
  });
  assert.equal(decision.block, false);
  assert.deepEqual(decision.missing, []);

  const dup = seatForTest({
    ask: { injected: false, senses: ["touch"], kinds: [], carried: { senses: ["touch", "touch"], issues: carried.issues } },
    reply: "The third run is still on the pod.", audit: 0, blind: 0,
  });
  assert.deepEqual(dup.seats, ["touch"], "a carried sense the own docket already has is seated once");
  assert.equal(dup.sources.filter((entry: any) => entry.sense === "touch").length, 1);

  const both = seatForTest({
    ask: { injected: false, senses: [], kinds: [], carried },
    reply: "There is no other hook in this repo.", audit: 0, blind: 0,
  });
  assert.ok(both.seats.includes("taste"), "a gating trip still seats its own notice");
  assert.ok(both.seats.includes("touch"), "carried stays seated whatever the audit rate");
  assert.equal(both.sampled, false, "carried is never sampled for audit");
});

function seatForTest(input: any) {
  return seatingSeat(input);
}

test("carriedDocket selection: open rows only, newest wins, skip current, metadata preserved", () => {
  const issues = [
    {
      id: "i1", state: "open", title: "Older work",
      askFull: "Investigate intermittent 403 errors in /home/user/private/secret.txt",
      peer: { from: "peer-z", re: "abcd/i2" },
      items: [{ ask: "Investigate intermittent 403 errors on the gateway", status: "tracked", fallback: true }],
    },
    {
      id: "i2", state: "open", title: "Middle work",
      askFull: "Why did the lantern crash on purpose?",
      items: [{ ask: "Why did the lantern crash on purpose?", status: "open",
        kinds: ["history"], senses: ["hearing"] }],
    },
    {
      id: "i3", state: "open", title: "Newest work",
      askFull: "Run the gateway tests.",
      peer: { from: "/home/user/private/peer-secret" },
      items: [{ ask: "Run the gateway tests.", status: "open", kinds: ["work"], senses: ["touch"] },
        { ask: "Why did the lantern crash on purpose?", status: "open", kinds: ["history"], senses: ["hearing"] }],
    },
    {
      id: "i4", state: "closed", title: "Closed work",
      askFull: "Check the widget test.",
      items: [{ ask: "Check the widget test.", status: "open" }],
    },
    {
      id: "i5", state: "open", title: "All done",
      askFull: "Research the latest release.",
      items: [{ ask: "Research the latest release.", status: "done" }],
    },
    {
      id: "i6", state: "open", title: "Fallback done",
      askFull: "Build the parser.",
      items: [{ ask: "Build the parser.", status: "done", fallback: true }],
    },
  ];
  const all = selectCarriedDocket(issues, { mainOnly: false });
  assert.ok(all, "carried docket found");
  assert.deepEqual(all.senses, ["touch", "hearing"]);
  assert.deepEqual(all.kinds, ["work", "history"]);
  assert.deepEqual(all.issues.map((issue) => issue.issue), ["i3"],
    "only the newest contributing issue wins each sense/kind");
  assert.equal(all.issues[0].peer, "peer", "path-shaped peer sender is sanitized");
  assert.equal(JSON.stringify(all).includes("/home/user"), false, "no private paths leak");


  const skipped = selectCarriedDocket(issues, { skip: "i3", mainOnly: false });
  assert.ok(skipped);
  assert.deepEqual(skipped.senses, ["hearing", "touch"]);
  assert.deepEqual(skipped.issues.map((issue) => issue.issue), ["i2", "i1"]);
  assert.equal(skipped.issues[1].peer, "peer-z", "peer sender attribution is preserved");
  assert.equal(skipped.issues[1].rows[0].status, "tracked");
  assert.match(skipped.issues[1].prompt, /\[path\]/);

  const fallbackOnly = selectCarriedDocket([
    { id: "i1", state: "open", askFull: "Investigate intermittent 403 errors on the gateway",
      items: [{ ask: "Investigate intermittent 403 errors on the gateway", status: "tracked", fallback: true }] },
    { id: "i2", state: "open", askFull: "Build the parser.",
      items: [{ ask: "Build the parser.", status: "done", fallback: true }] },
    { id: "i3", state: "open", askFull: "Check the widget test.",
      items: [{ ask: "Check the widget test.", status: "done" }] },
    { id: "i4", state: "open", askFull: "List the files.",
      items: [{ ask: "List the files.", status: "open", channel: "taste" }] },
  ], { mainOnly: false });
  assert.ok(fallbackOnly);
  assert.deepEqual(fallbackOnly.issues.map((issue) => issue.issue), ["i1"],
    "tracked fallback rows stay open, done/fallback/channel rows are ignored");
});

test("carriedDocket reads full session records and returns nothing for child or juror sessions", { concurrency: false }, (t) => {
  const { project } = isolated(t, "w8-select");
  const session = "ses-w8-select";
  const first = createIssue(project, session, "Investigate intermittent 403 errors on the gateway.");
  createIssue(project, session, "acknowledged");
  const carried = carriedDocket(project, session, "i2");
  assert.ok(carried);
  assert.deepEqual(carried.senses, ["touch"]);
  assert.equal(carried.issues[0].issue, first.issue.id);
  assert.equal(carried.issues[0].rows[0].ask, first.issue.items[0].ask);

  process.env.PI_WORKFORCE_CHILD = "coder";
  assert.equal(carriedDocket(project, session, "i2"), undefined);
  delete process.env.PI_WORKFORCE_CHILD;
  process.env.PI_WORKFORCE_JUROR = "1";
  assert.equal(carriedDocket(project, session, "i2"), undefined);
  delete process.env.PI_WORKFORCE_JUROR;
});

async function setupIntegration(t: any, label: string, session: string) {
  const { root, agent, project } = isolated(t, label);
  installJuror(agent);
  installFakePi(root);
  enableJury(root);
  process.env.PWF_TEST_STARTS = join(root, "starts.jsonl");
  createIssue(project, session, "Investigate intermittent 403 errors on the gateway.");
  createIssue(project, session, "acknowledged");
  const host = await createHost(project, session);
  return { root, project, host, starts: process.env.PWF_TEST_STARTS! };
}

async function assertCarriedTurn(t: any, label: string, session: string,
  trigger: (host: any) => Promise<void>) {
  const { project, host, starts } = await setupIntegration(t, label, session);
  await trigger(host);
  const event = turnEnd("The third run is still on the pod.");
  const result = await host.emit("turn_end", event);
  assert.notEqual(result?.continue, true, "carried never blocks the turn");
  const entries = customEntries(result, event);
  assert.equal(entries.some((entry: any) =>
    entry.customType === "workforce-gate-correction" ||
    entry.customType === "workforce-stuck-correction"), false,
  "carried with zero channel counts triggers no gate correction or stuck order");
  assert.equal(entries.some((entry: any) => /carried work claim/.test(JSON.stringify(entry))), false,
    "the carried claim line stays out of model context");

  const calls = jurorCalls(starts);
  assert.equal(calls.length, 1, "a carried docket seats one juror every time");
  assert.match(calls[0].prompt, /carried work/);
  assert.match(calls[0].prompt, /i1/);
  assert.match(calls[0].prompt, /Investigate intermittent 403 errors/);
  carriedRecord(juryRecords(project, session));

  const stops = host.appended.filter((entry) => entry.customType === STOP_ENTRY_TYPE);
  assert.equal(stops.length, 1, "one Stop entry per turn");
  const widen = String(stops[0].data.widen);
  assert.match(widen, /^Stop says: WIDEN carried work claim · needed touch · opened/);
  assert.equal(widen.includes("no channel required"), false);
  const rendered = renderEntry(host, STOP_ENTRY_TYPE, stops[0].data, 100);
  const widenLine = rendered.lines.find((line) => /^Stop says: WIDEN /.test(line));
  assert.ok(widenLine, "the WIDEN line is visible in the dimmed TUI entry");
  assert.match(widenLine!, /carried work claim · needed touch · opened/);
  assert.ok(rendered.calls.some((call) => call.color === "dim"));
  await host.shutdown();
}

test("a peer note turn with an empty own docket seats carried work and never blocks", { concurrency: false, timeout: 20000 }, async (t) => {
  await assertCarriedTurn(t, "w8-peer", "ses-w8-peer", async (host) => {
    await host.emit("input", { source: "interactive",
      text: "[agent-msg from=peer-z 09:00Z] status ping, nothing new." });
  });
});

test("an agent result turn with an empty own docket seats carried work", { concurrency: false, timeout: 20000 }, async (t) => {
  await assertCarriedTurn(t, "w8-agent", "ses-w8-agent", async (host) => {
    await host.emit("before_agent_start", {
      messageType: "custom",
      message: { customType: "workforce-subagent-result",
        content: "Subagent coder (wf-1) completed.", details: { agent: "coder", status: "completed" } },
      systemPromptOptions: { sections: {} },
    });
  });
});

test("a background notice turn with an empty own docket seats carried work", { concurrency: false, timeout: 20000 }, async (t) => {
  await assertCarriedTurn(t, "w8-bg", "ses-w8-bg", async (host) => {
    await host.emit("before_agent_start", {
      messageType: "custom",
      message: { customType: "workforce-background",
        content: "Workforce background: background command finished with exit code 0.",
        details: { id: "bg-1", state: "done" } },
      systemPromptOptions: { sections: {} },
    });
  });
});

test("a bare continue turn with an empty own docket seats carried work", { concurrency: false, timeout: 20000 }, async (t) => {
  await assertCarriedTurn(t, "w8-continue", "ses-w8-continue", async (host) => {
    await host.emit("input", { source: "interactive", text: "continue" });
  });
});

test("an extension input turn carrying a background notice seats carried work", { concurrency: false, timeout: 20000 }, async (t) => {
  await assertCarriedTurn(t, "w8-ext", "ses-w8-ext", async (host) => {
    await host.emit("input", { source: "extension", customType: "workforce-background",
      text: "Workforce background: background command finished with exit code 0." });
  });
});

test("a worklist continue custom turn with an empty own docket seats carried work", { concurrency: false, timeout: 20000 }, async (t) => {
  await assertCarriedTurn(t, "w8-worklist", "ses-w8-worklist", async (host) => {
    await host.emit("before_agent_start", {
      messageType: "custom",
      message: { customType: "workforce-loop",
        content: "The ask you planned is: Run the gateway tests. Do it now." },
      systemPromptOptions: { sections: {} },
    });
  });
});

test("child and juror sessions never seat carried work", { concurrency: false, timeout: 20000 }, async (t) => {
  for (const [key, value] of [["PI_WORKFORCE_CHILD", "coder"], ["PI_WORKFORCE_JUROR", "1"]]) {
    const { project } = isolated(t, `w8-${key.toLowerCase()}`);
    const { root, agent } = isolated(t, `w8-${key.toLowerCase()}-files`);
    installJuror(agent);
    installFakePi(root);
    enableJury(root);
    const session = `ses-w8-${key.toLowerCase()}`;
    createIssue(project, session, "Investigate intermittent 403 errors on the gateway.");
    createIssue(project, session, "acknowledged");
    process.env[key] = value;
    assert.equal(carriedDocket(project, session, []), undefined);
    const host = await createHost(project, session);
    await host.emit("before_agent_start", {
      messageType: "custom",
      message: { customType: "workforce-background", content: "Workforce background: done." },
      systemPromptOptions: { sections: {} },
    });
    const event = turnEnd("The third run is still on the pod.");
    const result = await host.emit("turn_end", event);
    assert.notEqual(result?.continue, true);
    assert.equal(host.appended.length, 0);
    assert.equal(juryRecords(project, session).length, 0);
  }
});

test("non-qualifying turns and turns with their own docket do not inherit carried work", { concurrency: false, timeout: 20000 }, async (t) => {
  // Ordinary user message with an empty own docket does not qualify.
  const ordinary = await setupIntegration(t, "w8-ordinary", "ses-w8-ordinary");
  await ordinary.host.emit("input", { source: "interactive", text: "acknowledged" });
  await ordinary.host.emit("turn_end", turnEnd("The third run is still on the pod."));
  assert.equal(jurorCalls(ordinary.starts).length, 0);
  assert.equal(juryRecords(ordinary.project, "ses-w8-ordinary").length, 0);
  const ordinaryStops = ordinary.host.appended.filter((entry) => entry.customType === STOP_ENTRY_TYPE);
  assert.equal(ordinaryStops.some((entry) => /carried work claim/.test(String(entry.data.widen))), false);
  await ordinary.host.shutdown();

  // A peer note whose own body carries a docket keeps that own docket, not carried work.
  const own = await setupIntegration(t, "w8-own", "ses-w8-own");
  await own.host.emit("input", { source: "interactive",
    text: "[agent-msg from=peer-z 09:00Z] Run the gateway tests now." });
  await own.host.emit("turn_end", turnEnd("Checked the gateway."));
  const records = juryRecords(own.project, "ses-w8-own");
  assert.ok(records.length >= 1, "the own docket still seats the juror");
  assert.equal(records.at(-1).carried, null);
  assert.equal(records.at(-1).sources.some((source: any) => source.kind === "carried"), false);
  assert.equal(records.at(-1).seatOnly, false);
  const ownStops = own.host.appended.filter((entry) => entry.customType === STOP_ENTRY_TYPE);
  assert.equal(ownStops.some((entry) => /carried work claim/.test(String(entry.data.widen))), false);
  await own.host.shutdown();
});

test("a worked-row turn's WIDEN line names the row's sense while the judge sits for it", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t, "w8-worked-line");
  installJuror(agent);
  installFakePi(root);
  enableJury(root);
  process.env.PI_WORKFORCE_LOOP = "on";
  process.env.PWF_TEST_STARTS = join(root, "starts.jsonl");
  const session = "ses-w8-worked-line";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Run the gateway tests now." });
  await host.emit("turn_end", turnEnd("Plan the gateway tests now."));
  await host.emit("before_agent_start", {
    messageType: "custom",
    message: { customType: "workforce-loop",
      content: "The ask you planned is: Run the gateway tests now. Do it now." },
    systemPromptOptions: { sections: {} },
  });
  await host.emit("turn_end", turnEnd("The ask is to run the gateway tests now."));
  await host.emit("before_agent_start", {
    messageType: "custom",
    message: { customType: "workforce-loop",
      content: "The ask you planned is: Run the gateway tests now. Do it now." },
    systemPromptOptions: { sections: {} },
  });
  await host.emit("tool_execution_end", {
    toolCallId: "c-touch", toolName: "bash", isError: false,
    args: { command: "pytest -q tests/test_gateway.py" },
    result: { content: [{ type: "text", text: "1 passed" }], details: { exitCode: 0 } },
  });
  const event = turnEnd("The gateway tests pass.");
  await host.emit("turn_end", event);

  const stops = host.appended.filter((entry) => entry.customType === STOP_ENTRY_TYPE);
  const workedStop = stops.at(-1);
  assert.equal(String(workedStop.data.widen),
    "Stop says: WIDEN work claim · needed touch · opened");
  assert.equal(String(workedStop.data.widen).includes("no channel required"), false);
  const rendered = renderEntry(host, STOP_ENTRY_TYPE, workedStop.data, 100);
  const widenLine = rendered.lines.find((line) => /^Stop says: WIDEN /.test(line));
  assert.equal(widenLine, "Stop says: WIDEN work claim · needed touch · opened");
  assert.ok(rendered.calls.some((call) => call.color === "dim"));

  const calls = jurorCalls(process.env.PWF_TEST_STARTS!);
  assert.ok(calls.length >= 1, "the judge sat on the worked-row turn");
  const prompt = calls.at(-1)!.prompt;
  assert.match(prompt, /senses: touch/, "the judge sits for the worked row's touch sense");
  assert.match(prompt, /kinds: work/);
  assert.match(prompt, /a claim about something outside the project/i);
  await host.shutdown();
});

test("juror handbook and jury touch prompt carry the outside-claim rule", async () => {
  const handbook = readFileSync(new URL("../pwf/agents/juror.md", import.meta.url), "utf8");
  assert.match(handbook,
    /A claim about something outside the project is supported by a source in the evidence that says so/i);
  assert.match(handbook, /a run is needed only for what this project's code does/i);
  assert.match(handbook, /never ask for something the ask forbids/i);
  assert.match(handbook, /A cause the sources only make likely must be called likely, then it is a yes/i);

  const { SENSE_QUESTIONS, composePrompt } = await import("../pwf/plugin/jury.ts");
  const touch = SENSE_QUESTIONS.touch;
  assert.match(touch, /outside the project is supported by a source in the evidence/i);
  assert.match(touch, /run is needed only for what this project's code does/i);
  assert.match(touch, /never ask for something the ask forbids/i);
  assert.match(touch, /cause that the sources only make likely must be called likely, then it is a yes/i);

  const prompt = composePrompt({
    ask: { kinds: [{ kind: "work" }] },
    reply: "The 403 came from upstream rate limiting.",
    evidence: [],
    docket: { senses: ["touch"] },
  });
  assert.match(prompt, /- touch: .*outside the project is supported by a source in the evidence/i);
  assert.match(prompt, /never ask for something the ask forbids/i);
  assert.match(prompt, /called likely, then it is a yes/i);
});
