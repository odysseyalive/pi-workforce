// Rows the user held ("waiting: user") and released by a message: when such a row is finished, its
// own kinds and senses decide the WIDEN line, the channel gate and the juror, whatever was typed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absorbFile } from "../pwf/plugin/checklist.ts";
import { appendAskItems, closeWithGate, createIssue, loadIssue, loadSessionIssues, markAskRow, queueForSession, releaseUserHeld, resolvePeerShow } from "../pwf/plugin/issues.ts";
import { STOP_ENTRY_TYPE } from "../pwf/plugin/tui-lines.ts";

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

function isolated(t: any, label = "freed") {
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
    "const verdict = process.env.PWF_TEST_VERDICT || 'yes';",
    "if (verdict === 'crash') process.exit(3);",
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.PWF_TEST_DELAY || 0));",
    "emit({ type: 'session', id: 'child-freed-juror' });",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: verdict === 'none' ? 'no verdict here' : 'ok: ' + verdict + '\\nreason: read the record\\nnotes: none\\ncategory: other' }] } });",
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
  const widgets = new Map<string, any>();
  const sent: any[] = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "tui",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify(message: string, kind: string) { notifications.push({ message, kind }); },
      setWidget(name: string, value: any) { widgets.set(name, value); },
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
    registerEntryRenderer() {},
    appendEntry(customType: string, data: any) { appended.push({ customType, data }); },
    getActiveTools: () => ["read", "bash", "web_search", "web_fetch"],
    sendUserMessage: async () => {},
    sendMessage(message: any) { sent.push(message); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, notifications, statuses, appended, widgets, sent,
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

const TOUCH_ROW = "Run the gateway tests now";
const WHY_ROW = "Why was the retry limit chosen";
const TOUCH_LINE = "Stop says: WIDEN work claim · needed touch · opened";
const EMPTY_LINE = "Stop says: WIDEN claim · no channel required";
const HELD_ONE = TOUCH_ROW + ". Do not start yet, wait until I write again.";
const HELD_TWO = `Two jobs: 1. ${TOUCH_ROW}. 2. ${WHY_ROW}. Do not start yet, wait until I write again.`;
const REPLY = "## Tests\nThe gateway tests pass.\n## Limit\nThe log names the reason.";
const SLOW = { concurrency: false, timeout: 60000 };

const docketOf = (prompt: string) => (/^senses: (.*)$/m.exec(prompt)?.[1] ?? "").split(", ");
const judges = (row: string) => (prompt: string) => askOf(prompt).trim() === "## ask\n" + row;
const askOf = (prompt: string) => prompt.slice(prompt.indexOf("## ask"), prompt.indexOf("\nkinds: "));

function seatsFiled(project: string, session: string, issue: string): string[][] {
  try {
    return readFileSync(join(project, ".pi", "workforce", "jury", `${session}.${issue}.jsonl`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line).seats);
  } catch { return []; }
}

function driver(host: any, project: string, session: string) {
  const calls = () => jurorCalls(process.env.PWF_TEST_STARTS!);
  const drive = {
    host, project, session, calls,
    mark: async (item: string, status: string, quote?: string) => {
      const result = await host.tools.get("workforce_done").execute("c-mark",
        { item, status, quote }, undefined, undefined, host.ctx);
      assert.equal(result.isError, undefined, result.content?.[0]?.text);
    },
    say: async (text: string, source = "interactive") => {
      await host.emit("input", { source, text });
      await host.emit("before_agent_start", {
        messageType: "user", prompt: text, systemPromptOptions: { sections: {} },
      });
    },
    notice: (customType: string, content: string) => host.emit("before_agent_start", {
      messageType: "custom", message: { customType, content }, systemPromptOptions: { sections: {} },
    }),
    run: async (command = "pytest -q tests/test_gateway.py") => {
      await host.emit("tool_execution_end", {
        toolCallId: "c-run", toolName: "bash", isError: false, args: { command },
        result: { content: [{ type: "text", text: "1 passed" }], details: { exitCode: 0 } },
      });
      // Pi fires turn_end after each tool step too; that must not use up the check.
      await host.emit("turn_end", { ...turnEnd(""), toolResults: [{ toolCallId: "c-run" }] });
    },
    /** The model writes the checklist itself; the marks are not in what it writes. */
    rewrite: async (rows: any[], issue = "i1") => {
      const path = join(project, ".pi", "workforce", "asks", `${session}.${issue}.json`);
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), items: rows }) + "\n");
      await host.emit("tool_execution_end", { toolName: "write", toolCallId: "c-asks", isError: false,
        args: { path }, result: {} });
    },
    /** End one reply: its WIDEN line, the jurors it seated and the messages it added. */
    stop: async (reply = REPLY, outcome = "completed") => {
      const before = host.appended.length;
      const seen = calls().length;
      const event = { ...turnEnd(reply), outcome };
      const result = await host.emit("turn_end", event);
      const stops = host.appended.slice(before).filter((entry: any) => entry.customType === STOP_ENTRY_TYPE);
      const entries = customEntries(result, event);
      return { line: String(stops[0]?.data.widen), jurors: calls().slice(seen).map((call) => call.prompt),
        again: Boolean(result?.continue), types: entries.map((entry) => entry.customType),
        text: entries.map((entry) => String(entry.content)).join("\n") };
    },
    /** Every stop until the plugin stops continuing the turn. */
    finish: async (reply = REPLY) => {
      const stops = [await drive.stop(reply)];
      while (stops.at(-1)!.again) {
        assert.ok(stops.length < 40, "the turn ends");
        stops.push(await drive.stop(reply));
      }
      return { stops, jurors: stops.flatMap((stop) => stop.jurors) };
    },
    row: (ask: string, issue = "i1"): any => (loadIssue(project, session, issue).items ?? [])
      .find((item: any) => item.ask === ask),
  };
  return drive;
}

/** A session whose first message opens i1 and whose listed rows then wait for the user. */
async function heldSession(t: any, label: string, ask = "acknowledged", held = [TOUCH_ROW], ended = true) {
  const { root, agent, project } = isolated(t, label);
  installJuror(agent);
  installFakePi(root);
  enableJury(root);
  process.env.PI_WORKFORCE_LOOP = "on";
  process.env.PWF_TEST_STARTS = join(root, "starts.jsonl");
  const session = `ses-${label}`;
  const drive = driver(await createHost(project, session), project, session);
  t.after(() => drive.host.shutdown());
  await drive.say(ask);
  for (const row of held) await drive.mark(row, "waiting: user");
  if (ended) await drive.finish("Held until you write.");
  return drive;
}

function heavyJob(session: string, on: boolean): void {
  writeFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), JSON.stringify({ version: 1,
    queue: [], notices: [], active: on ? [{ id: "h-1", pid: process.pid, session, state: "active" }] : [] }) + "\n");
}

const BUILD_NOTE = "<task-notification>The build ended.</task-notification>";
/** The notices that a row's check could not be made. */
const interrupted = (drive: any): string[] => drive.host.notifications
  .map((notice: any) => notice.message).filter((message: string) => /could not be checked/.test(message));
const demands = (stops: any[]): string[] => stops.flatMap((stop) => stop.types)
  .filter((type) => /gate|jury|stuck|asks/.test(type));

for (const word of ["continue", "go on", "yes", "Fine, that is all right with me."]) {
  const label = "freed-" + word.replace(/\W+/g, "-").toLowerCase();

  test(`"${word}": one released row, finished, gets its line and one juror`, SLOW, async (t) => {
    const held = await heldSession(t, label + "1", HELD_ONE);
    await held.say(word);
    await held.run();
    await held.mark(TOUCH_ROW, "done");
    const { stops, jurors } = await held.finish();
    assert.equal(stops[0].line, TOUCH_LINE);
    assert.equal(stops[0].jurors.length, 1);
    assert.deepEqual(docketOf(jurors[0]), ["touch"]);
    assert.ok(judges(TOUCH_ROW)(jurors[0]), askOf(jurors[0]));
    assert.equal(jurors.filter(judges(TOUCH_ROW)).length, 1, "later stops of the turn do not judge it again");
    assert.deepEqual(seatsFiled(held.project, held.session, "i1")[0], ["touch"]);
    assert.equal(held.row(TOUCH_ROW).status, "done");
  });

  test(`"${word}": two released rows, finished, get both senses and a juror each`, SLOW, async (t) => {
    const held = await heldSession(t, label + "2", HELD_TWO, [TOUCH_ROW, WHY_ROW]);
    await held.say(word);
    await held.run();
    await held.run("git log --oneline");
    await held.mark(TOUCH_ROW, "done");
    await held.mark(WHY_ROW, "done");
    const { stops, jurors } = await held.finish();
    assert.match(stops[0].line, /^Stop says: WIDEN (work \+ history claim · needed touch\/hearing|history \+ work claim · needed hearing\/touch) · opened$/);
    assert.deepEqual(stops[0].jurors.map(docketOf), [["touch"], ["hearing"]]);
    assert.ok(judges(TOUCH_ROW)(jurors[0]) && judges(WHY_ROW)(jurors[1]));
    for (const row of [TOUCH_ROW, WHY_ROW]) assert.equal(jurors.filter(judges(row)).length, 1, "and none again");
  });

  test(`"${word}": a released row finished without evidence is stopped, planned or dropped ones are not`, SLOW, async (t) => {
    const gate = await heldSession(t, label + "-gate", "acknowledged", [WHY_ROW]);
    await gate.say(word);
    await gate.mark(WHY_ROW, "done");
    const first = await gate.stop("The log names the reason.");
    assert.ok(first.line.includes("NOT opened: ") && first.line.includes("hearing"), first.line);
    assert.deepEqual(first.types, ["workforce-gate-correction"]);
    assert.equal(first.jurors.length, 0, "the gate comes first");
    const second = await gate.stop("The log names the reason.");
    assert.equal(second.jurors.length, 1);
    assert.match(second.jurors[0], /unopened channels: .*hearing/);

    const work = await heldSession(t, label + "-work");
    await work.say(word);
    await work.mark(TOUCH_ROW, "done");
    const only = await work.stop();
    assert.equal(only.line, "Stop says: WIDEN work claim · needed touch · NOT opened: touch");
    assert.match(only.jurors[0], /unopened channels: touch/);

    for (const status of ["open", "dropped"]) {
      const kept = await heldSession(t, `${label}-${status}`);
      await kept.say(word);
      if (status === "dropped") await kept.mark(TOUCH_ROW, "dropped");
      const next = await kept.stop("Plan: " + TOUCH_ROW + ".");
      assert.equal(next.line, EMPTY_LINE, status);
      assert.equal(next.jurors.length, 0, status);
    }
  });
}

test("only typed and rpc messages release; a row that was never held is not checked", SLOW, async (t) => {
  for (const source of ["interactive", "rpc"]) {
    const held = await heldSession(t, "freed-source-" + source);
    await held.say("go on", source);
    assert.equal(held.row(TOUCH_ROW).status, "open", source);
    assert.equal(loadSessionIssues(held.project, held.session).length, 1, "\"go on\" opens no new issue");
  }
  const held = await heldSession(t, "freed-source-other");
  await held.say("go on", "extension");
  await held.say("[agent-msg from=peer-a re=x] go on");
  await held.say("[agent-msg from=peer-a] (no reply) peer-a finished the turn");
  await held.say("<task-notification>go on</task-notification>");
  assert.equal(held.row(TOUCH_ROW).status, "waiting: user");
  assert.equal(held.row(TOUCH_ROW).freed, undefined);

  const free = await heldSession(t, "freed-source-open", "acknowledged", []);
  await free.mark(TOUCH_ROW, "open");
  await free.say("yes");
  await free.run();
  await free.mark(TOUCH_ROW, "done");
  const next = await free.stop();
  assert.equal(next.line, EMPTY_LINE);
  assert.equal(next.jurors.length, 0);
});

test("a message that clears the evidence does not end the check of a done row: one juror, on all its work", SLOW, async (t) => {
  const messages: Record<string, string> = {
    typed: "acknowledged",
    peer: "[agent-msg from=peer-a re=x] Thanks for the note.",
    note: BUILD_NOTE,
  };
  for (const [name, text] of Object.entries(messages)) {
    // The row's own message stays the current one after the build note.
    for (const ask of ["acknowledged", HELD_ONE]) {
      const row = ask === HELD_ONE ? HELD_ONE : TOUCH_ROW;
      const held = await heldSession(t, `freed-ended-${name}-${ask.length}`, ask, [row]);
      await held.say("yes");
      await held.run();
      await held.mark(row, "done");
      const mark = held.row(row).freed;
      await held.say(text);
      // A second message before the turn ends, and work that belongs to neither.
      await held.run("git status");
      await held.say(text);
      assert.equal(held.row(row).freed, mark, name);
      const { stops, jurors } = await held.finish("Noted.");
      assert.equal(stops[0].line, EMPTY_LINE, name);
      const own = jurors.filter((prompt) => askOf(prompt).trim() === "## ask\n" + row);
      assert.equal(own.length, 1, name);
      assert.match(own[0], /tests\/test_gateway\.py/, "the work from before the message");
      assert.doesNotMatch(own[0], /unopened channels: .*touch/, name);
      // A peer's message has its own juror.
      assert.equal(jurors.length, name === "peer" ? 2 : 1, name);
      assert.deepEqual(demands(stops), [], name);
      assert.equal(held.row(row).freed, "checked", name);
      await held.say("acknowledged");
      assert.equal((await held.finish("Noted.")).jurors.length, 0, name);
      assert.deepEqual(interrupted(held), [], name);
    }
  }
});

test("a released row that is not done yet keeps its mark over a message and is checked when done", SLOW, async (t) => {
  for (const text of ["acknowledged", "[agent-msg from=peer-a re=x] Thanks for the note.", BUILD_NOTE]) {
    const held = await heldSession(t, "freed-open-" + text.length);
    await held.say("yes");
    await held.run("pytest -q tests/test_before.py");
    const mark = held.row(TOUCH_ROW).freed;
    await held.say(text);
    assert.equal(held.row(TOUCH_ROW).freed, mark, text);
    await held.run();
    await held.mark(TOUCH_ROW, "done");
    const { stops, jurors } = await held.finish();
    assert.equal(stops[0].line, TOUCH_LINE, text);
    const own = jurors.filter(judges(TOUCH_ROW));
    assert.equal(own.length, 1, text);
    assert.match(own[0], /tests\/test_gateway\.py/);
    assert.doesNotMatch(own[0], /test_before/, "the evidence starts again with the message");
    assert.equal(held.row(TOUCH_ROW).freed, "checked");
    assert.deepEqual(interrupted(held), []);
  }
});

test("an input that does not clear the evidence ends no check", SLOW, async (t) => {
  const between: Record<string, (held: any) => Promise<any>> = {
    background: (held) => held.notice("workforce-background", "Workforce background: done."),
    subagent: (held) => held.notice("workforce-subagent-result", "Subagent worker (wf-1) completed"),
    extension: (held) => held.say("The build is ready.", "extension"),
  };
  for (const [name, wake] of Object.entries(between)) {
    const held = await heldSession(t, "freed-wake-" + name);
    await held.say("yes");
    await held.run();
    await held.mark(TOUCH_ROW, "done");
    await wake(held);
    const { stops, jurors } = await held.finish();
    assert.equal(stops[0].line, TOUCH_LINE, name);
    assert.equal(jurors.length, 1, name);
    assert.match(jurors[0], /tests\/test_gateway\.py/, name);
    assert.equal(held.row(TOUCH_ROW).freed, "checked", name);
    assert.deepEqual(interrupted(held), [], name);
  }
});

test("while our own agent or script runs a done row waits, also over a message in that time", SLOW, async (t) => {
  for (const kind of ["agent", "script"]) {
    for (const message of [false, true]) {
      const held = await heldSession(t, `freed-running-${kind}-${message}`);
      await held.say("yes");
      await held.run();
      if (kind === "script") heavyJob(held.session, true);
      else {
        writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, "workforce", "agents", "worker.md"),
          "---\nname: worker\ndescription: test worker\ntools: [read]\nspawn: false\n---\nWork.\n");
        process.env.PWF_TEST_DELAY = "500";
        const started = await held.host.tools.get("subagent").execute("c-agent",
          { agent: "worker", prompt: "wait", description: "slow worker" }, undefined, undefined, held.host.ctx);
        assert.equal(started.details.status, "running");
        while (!held.calls().length) await new Promise((resolve) => setTimeout(resolve, 5));
        process.env.PWF_TEST_DELAY = "0";
      }
      await held.mark(TOUCH_ROW, "done");
      const mark = held.row(TOUCH_ROW).freed;
      const busy = await held.stop("The gateway tests pass; the other job still runs.");
      assert.deepEqual([busy.jurors.length, held.row(TOUCH_ROW).freed], [0, mark], kind);
      if (message) await held.say("acknowledged");
      if (kind === "script") heavyJob(held.session, false);
      else {
        while (!held.host.sent.length) await new Promise((resolve) => setTimeout(resolve, 10));
        // Our notices are custom messages: Pi raises no input event for them.
        assert.equal(held.host.sent[0].customType, "workforce-subagent-result");
      }
      await held.notice(kind === "script" ? "workforce-background" : "workforce-subagent-result", "It completed.");
      const { jurors } = await held.finish();
      const own = jurors.filter(judges(TOUCH_ROW));
      assert.equal(own.length, 1, kind);
      assert.match(own[0], /tests\/test_gateway\.py/, kind);
      assert.equal(held.row(TOUCH_ROW).freed, "checked", kind);
      assert.deepEqual(interrupted(held), [], kind);
    }
  }
});

test("after a restart the first finished turn or message ends the check of a done row only", SLOW, async (t) => {
  for (const wake of ["message", "notice"]) {
    const held = await heldSession(t, "freed-restart-" + wake, "acknowledged", [TOUCH_ROW, WHY_ROW]);
    await held.say("yes");
    await held.run();
    await held.mark(TOUCH_ROW, "done");
    await held.host.shutdown();
    const again = driver(await createHost(held.project, held.session), held.project, held.session);
    t.after(() => again.host.shutdown());
    if (wake === "message") await again.say("acknowledged");
    else {
      await again.notice("workforce-background", "Workforce background: done.");
      await again.run("git status");
      assert.deepEqual(interrupted(again), [], "a tool step is not a finished turn");
    }
    const first = await again.stop("Noted.");
    assert.equal(first.line, EMPTY_LINE, wake);
    assert.equal(first.jurors.length, 0, wake);
    assert.deepEqual(demands([first]), [], wake);
    assert.equal(again.row(TOUCH_ROW).freed, "unchecked", wake);
    assert.equal(interrupted(again).length, 1, wake);
    assert.ok(interrupted(again)[0].includes(TOUCH_ROW));
    // The row that was still open is checked when it is done, on what was done after the restart.
    await again.run("git log --oneline");
    await again.mark(WHY_ROW, "done");
    const own = (await again.finish("The log names the reason.")).jurors.filter(judges(WHY_ROW));
    assert.equal(own.length, 1, wake);
    assert.match(own[0], /git log --oneline/, wake);
    assert.equal(interrupted(again).length, 1, wake);
  }
});

test("only its own juror asks for a done row after a message, while its request stays the current one", SLOW, async (t) => {
  // The other row of the message was never held: it alone is still asked for and judged.
  const third = "Say hello to the team";
  const mixed = await heldSession(t, "freed-current-mixed", `Three jobs: 1. ${TOUCH_ROW}. 2. ${WHY_ROW}. 3. ${third}.`, [], false);
  await mixed.rewrite([{ ask: TOUCH_ROW, status: "waiting: user" }, { ask: WHY_ROW, status: "open" },
    { ask: third, status: "open" }]);
  await mixed.finish("Held.");
  await mixed.say("go on");
  await mixed.run();
  await mixed.mark(TOUCH_ROW, "done");
  await mixed.say(BUILD_NOTE);
  const first = await mixed.stop("Noted.");
  assert.equal(first.line, "Stop says: WIDEN history claim · needed hearing · NOT opened: hearing");
  const { stops, jurors } = await mixed.finish("## Reason\nNoted.\n## Team\nHello.");
  assert.ok([first, ...stops].every((stop) => !/closed by touch|3 request/.test(stop.text)));
  const whole = jurors.filter((prompt) => askOf(prompt).includes(WHY_ROW));
  assert.ok(whole.length > 0);
  assert.equal([...first.jurors, ...jurors].filter(judges(TOUCH_ROW)).length, 1);
  assert.ok(jurors.every((prompt) => judges(TOUCH_ROW)(prompt) || !askOf(prompt).includes(TOUCH_ROW)));

  // A question about a cause outside the project asks for a web source, during the turn and at its end.
  const cause = "Why does example.org return 403";
  const asked = await heldSession(t, "freed-current-cause", `Two jobs: 1. ${cause}. 2. ${third}.`, [], false);
  await asked.rewrite([cause, third].map((ask) => ({ ask, status: "waiting: user" })));
  // A web source was opened in the first turn, so the question has not been asked for one yet.
  const search = () => asked.host.emit("tool_execution_end", { toolCallId: "c-web", toolName: "web_search", isError: false,
    args: { query: "example.org 403" }, result: { content: [{ type: "text", text: "https://example.org/status" }] } });
  await search();
  await asked.stop("## Held\nHeld until you write.\n## Both\nNothing started.");
  await asked.say("go on");
  await search();
  await asked.mark(cause, "done");
  await asked.say(BUILD_NOTE);
  for (let count = 0; count < 26; count += 1) {
    const step = await asked.host.emit("tool_result", { toolCallId: "c-" + count, toolName: "read",
      input: { path: "README.md" }, content: [], isError: false });
    assert.doesNotMatch(JSON.stringify(step ?? null), /Stop hook/);
  }
  assert.deepEqual(demands((await asked.finish("Noted.")).stops), []);

  // A side question arrives while the work list has the done row in hand.
  const side = await heldSession(t, "freed-current-side", HELD_TWO, [TOUCH_ROW, WHY_ROW]);
  await side.say("go on");
  for (let count = 0; count < 4; count += 1) await side.stop("Plan: " + TOUCH_ROW + ".");
  await side.run();
  await side.mark(TOUCH_ROW, "done");
  await side.mark(WHY_ROW, "open");
  await side.say("What is 17 times 23?");
  const { stops: after, jurors: asides } = await side.finish("391.");
  // Later the loop works the whole message, which is still open, and that asks for touch itself.
  assert.ok(after.slice(0, 3).every((stop) => !/touch/.test(stop.line)), JSON.stringify(after.map((stop) => stop.line)));
  assert.equal(asides.filter(judges(TOUCH_ROW)).length, 1);
  assert.ok(asides.every((prompt) => judges(TOUCH_ROW)(prompt) || !askOf(prompt).includes(TOUCH_ROW)));
});

test("a message that arrives while the juror reads starts no second juror and keeps the count of its no", SLOW, async (t) => {
  const held = await heldSession(t, "freed-reading", "acknowledged", [TOUCH_ROW, WHY_ROW]);
  await held.say("yes");
  await held.run();
  await held.run("git log --oneline");
  await held.mark(TOUCH_ROW, "done");
  await held.mark(WHY_ROW, "done");
  process.env.PWF_TEST_VERDICT = "no";
  process.env.PWF_TEST_DELAY = "300";
  const seen = held.calls().length;
  const judging = held.stop();
  while (held.calls().length === seen) await new Promise((resolve) => setTimeout(resolve, 10));
  await held.say("acknowledged");
  process.env.PWF_TEST_DELAY = "0";
  const stop = await judging;
  assert.deepEqual(demands([stop]), ["workforce-jury-no"]);
  assert.equal(stop.jurors.length, 1);
  // Two more rounds for the first row, not three; then the other row gets its own.
  const { jurors } = await held.finish("Noted.");
  assert.deepEqual([TOUCH_ROW, WHY_ROW].map((row) => jurors.filter(judges(row)).length), [2, 3]);
  for (const row of [TOUCH_ROW, WHY_ROW]) assert.equal(held.row(row).freed, "capped");
  assert.deepEqual(interrupted(held), []);
});

test("messages do not give a juror that keeps failing more than its 3 tries", SLOW, async (t) => {
  const held = await heldSession(t, "freed-failing");
  await held.say("yes");
  await held.run();
  await held.mark(TOUCH_ROW, "done");
  process.env.PWF_TEST_VERDICT = "crash";
  let starts = 0;
  for (let count = 0; count < 5; count += 1) {
    await held.say("acknowledged");
    starts += (await held.stop("Noted.")).jurors.length;
  }
  assert.equal(starts, 6, "3 tries of 2 starts each");
  assert.equal(held.row(TOUCH_ROW).freed, "unchecked");
  assert.equal(interrupted(held).length, 1);
});

test("a row finished without evidence is still sent back after a message", SLOW, async (t) => {
  const held = await heldSession(t, "freed-late-gate", "acknowledged", [WHY_ROW]);
  await held.say("yes");
  await held.mark(WHY_ROW, "done");
  await held.say("acknowledged");
  const first = await held.stop("Noted.");
  assert.ok(first.line.includes("NOT opened: ") && first.line.includes("hearing"), first.line);
  assert.deepEqual(first.types, ["workforce-gate-correction"]);
  await held.run("git log --oneline");
  const own = (await held.finish("The log names the reason.")).jurors.filter(judges(WHY_ROW));
  assert.equal(own.length, 1);
  assert.match(own[0], /git log --oneline/);
});

test("2: rows split out of a held whole message inherit its check", SLOW, async (t) => {
  // By rewriting the checklist, as the model does.
  const file = await heldSession(t, "freed-split-file", HELD_TWO, []);
  await file.say("go on");
  await file.rewrite([{ ask: TOUCH_ROW, status: "open" }, { ask: WHY_ROW, status: "open" }]);
  assert.equal(file.row(TOUCH_ROW).status, "open");
  await file.rewrite([{ ask: TOUCH_ROW, status: "done" }, { ask: WHY_ROW, status: "done" }]);
  await file.run();
  await file.run("git log --oneline");
  assert.deepEqual((await file.finish()).jurors.map(docketOf), [["touch"], ["hearing"]]);

  // With workforce_done, one row at a time, and the whole message itself.
  const tool = await heldSession(t, "freed-split-tool", HELD_ONE, []);
  await tool.say("go on");
  await tool.run();
  await tool.mark(TOUCH_ROW, "done");
  const first = await tool.stop();
  assert.equal(first.line, TOUCH_LINE);
  assert.equal(first.jurors.filter(judges(TOUCH_ROW)).length, 1);

  const whole = await heldSession(t, "freed-split-whole", HELD_ONE, [HELD_ONE]);
  await whole.say("yes");
  await whole.run();
  await whole.mark(HELD_ONE, "done");
  const judged = await whole.finish();
  assert.equal(judged.stops[0].line, TOUCH_LINE);
  assert.equal(judged.jurors.length, 1);
  assert.ok(askOf(judged.jurors[0]).includes(HELD_ONE));
});

test("4: a no keeps the check up to 3 rounds and the cap notice then stays visible", SLOW, async (t) => {
  for (const word of ["go on", "yes"]) {
    const held = await heldSession(t, "freed-cap-" + word.replace(" ", "-"));
    process.env.PWF_TEST_VERDICT = "no";
    await held.say(word);
    await held.run();
    await held.mark(TOUCH_ROW, "done");
    for (const round of [1, 2]) {
      const next = await held.stop();
      assert.equal(next.jurors.length, 1, "round " + round);
      assert.deepEqual(next.types, ["workforce-jury-no"]);
      assert.equal(next.line, TOUCH_LINE);
    }
    const notice = () => JSON.stringify(held.host.widgets.get("workforce") ?? null);
    assert.doesNotMatch(notice(), /cap 3 reached/);
    const third = await held.finish();
    assert.equal(third.jurors.length, 1, "the third no is the last juror");
    assert.match(notice(), /Workforce jury i1: cap 3 reached; ask remains open\./);
    assert.equal(held.row(TOUCH_ROW).freed, "capped", "a third no is not a passed check");
    assert.ok(held.host.statuses.some((status: any) => /cap 3 reached/.test(String(status.value))));
    await held.say("acknowledged");
    assert.doesNotMatch(notice(), /cap 3 reached/, "the next message takes it away");
    assert.equal((await held.finish("Noted.")).jurors.length, 0);
    await held.mark(WHY_ROW, "waiting: user");
    await held.say("go on");
    assert.equal(held.row(TOUCH_ROW).freed, "capped");
  }
});

test("5: a crashed or unjudged juror keeps the check, with 3 tries per message", SLOW, async (t) => {
  for (const verdict of ["crash", "none"]) {
    const held = await heldSession(t, "freed-unjudged-" + verdict);
    process.env.PWF_TEST_VERDICT = verdict;
    await held.say("yes");
    await held.run();
    await held.mark(TOUCH_ROW, "done");
    const first = await held.stop();
    // judgeAndRecord starts a failed juror a second time by itself.
    assert.equal(first.jurors.length, 2);
    process.env.PWF_TEST_VERDICT = "yes";
    const later = await held.stop();
    assert.equal(later.line, TOUCH_LINE);
    assert.equal(later.jurors.length, 1, "tried again at a later stop");
    assert.equal((await held.stop()).jurors.length, 0);
  }
  // The verdict cannot be filed: a file nobody owns is in its place.
  const failed = await heldSession(t, "freed-unjudged-error");
  await failed.say("yes");
  await failed.run();
  await failed.mark(TOUCH_ROW, "done");
  const verdicts = join(failed.project, ".pi", "workforce", "jury", failed.session + ".i1.jsonl");
  mkdirSync(join(verdicts, ".."), { recursive: true });
  writeFileSync(verdicts, "not ours\n");
  await failed.stop();
  assert.notEqual(failed.row(TOUCH_ROW).freed, "checked");
  rmSync(verdicts);
  await failed.stop();
  assert.deepEqual(seatsFiled(failed.project, failed.session, "i1"), [["touch"]]);

  const broken = await heldSession(t, "freed-unjudged-limit");
  process.env.PWF_TEST_VERDICT = "crash";
  await broken.say("yes");
  await broken.run();
  await broken.mark(TOUCH_ROW, "done");
  let starts = 0;
  for (let count = 0; count < 6; count += 1) starts += (await broken.stop()).jurors.length;
  assert.equal(starts, 6, "3 tries of 2 starts each");
  process.env.PWF_TEST_VERDICT = "yes";
  await broken.say("acknowledged");
  assert.equal(broken.row(TOUCH_ROW).freed, "unchecked", "the next message ends the check");
  assert.equal(interrupted(broken).length, 1);
  assert.equal((await broken.finish()).jurors.length, 0);
});

test("6: hold words in a message that held nothing release nothing", SLOW, async (t) => {
  const asks: Array<[string, boolean]> = [["Fix the pause button", true], ["Fix the pause button", false],
    ["Keep the log file open between writes", false], [HELD_ONE, true]];
  for (const [at, [ask, worked]] of asks.entries()) {
    const held = await heldSession(t, "freed-word-" + at, ask, []);
    if (worked) await held.run();
    await held.say("continue");
    assert.equal(loadSessionIssues(held.project, held.session).length, 2, `${ask}: "continue" is a new message`);
    assert.equal(loadIssue(held.project, held.session, "i1").items.some((item: any) => item.freed), false);
    await held.run();
    await held.mark(ask, "done");
    assert.equal((await held.stop()).jurors.length, 0, ask);
  }
  // Looking around is not starting the work.
  const looked = await heldSession(t, "freed-word-looked", HELD_ONE, []);
  await looked.host.emit("tool_execution_end", { toolCallId: "c-read", toolName: "read", isError: false,
    args: { path: "README.md" }, result: {} });
  await looked.say("go on");
  assert.ok(looked.row(HELD_ONE).freed);
});

test("8: while a script runs the row waits, then it is judged once; a verdict never clears a newer release", SLOW, async (t) => {
  const held = await heldSession(t, "freed-busy");
  await held.say("yes");
  await held.run();
  await held.mark(TOUCH_ROW, "done");
  heavyJob(held.session, true);
  const busy = await held.stop();
  assert.equal(busy.jurors.length, 0);
  assert.equal(busy.line, TOUCH_LINE);
  assert.notEqual(held.row(TOUCH_ROW).freed, "checked");
  heavyJob(held.session, false);
  assert.equal((await held.finish()).jurors.length, 1);
  await held.host.shutdown();
  const again = driver(await createHost(held.project, held.session), held.project, held.session);
  await again.say("acknowledged");
  assert.equal((await again.finish("Noted.")).jurors.length, 0, "a real verdict also holds after a restart");
  await again.host.shutdown();

  // The row is held and released again while its juror still reads the earlier work.
  const late = await heldSession(t, "freed-late");
  await late.say("go on");
  await late.run();
  await late.mark(TOUCH_ROW, "done");
  process.env.PWF_TEST_DELAY = "400";
  const started = late.calls().length;
  const judging = late.stop();
  while (late.calls().length === started) await new Promise((resolve) => setTimeout(resolve, 10));
  await late.mark(TOUCH_ROW, "waiting: user");
  releaseUserHeld(late.project, late.session);
  await late.mark(TOUCH_ROW, "done");
  const mark = late.row(TOUCH_ROW).freed;
  await judging;
  assert.equal(late.row(TOUCH_ROW).freed, mark, "the older verdict leaves the newer mark");
  // The session ends while the next juror reads: its verdict still counts, and only once.
  const seen = late.calls().length;
  const last = late.stop();
  while (late.calls().length === seen) await new Promise((resolve) => setTimeout(resolve, 10));
  await late.host.shutdown();
  await last;
  assert.equal(late.row(TOUCH_ROW).freed, "checked");
  const resumed = driver(await createHost(late.project, late.session), late.project, late.session);
  await resumed.say("acknowledged");
  assert.equal((await resumed.finish("Noted.")).jurors.length, 0);
  await resumed.host.shutdown();
});

test("9: the current request keeps its own juror, and each verdict goes to its own issue", SLOW, async (t) => {
  const request = "Fine, begin. Also run the parser tests.";
  const held = await heldSession(t, "freed-request", "acknowledged", [WHY_ROW]);
  await held.say(request);
  await held.run("git log --oneline");
  await held.mark(WHY_ROW, "done");
  process.env.PWF_TEST_VERDICT = "yes";
  const first = await held.stop("The log names the reason.");
  // The request has no status yet, so the session is asked for one before anything is judged about it.
  assert.equal(first.line, "Stop says: WIDEN history claim · needed hearing · opened");
  const next = await held.stop("The parser tests were not run.");
  assert.equal(next.line, "Stop says: WIDEN work claim · needed touch · NOT opened: touch");
  assert.deepEqual([first, next].map((stop) => stop.jurors.map(docketOf)), [[["hearing"]], [["touch"]]]);
  assert.ok(askOf(first.jurors[0]).includes(WHY_ROW) && !askOf(first.jurors[0]).includes(request));
  assert.ok(askOf(next.jurors[0]).includes(request) && !askOf(next.jurors[0]).includes(WHY_ROW));
  assert.deepEqual(seatsFiled(held.project, held.session, "i1"), [["hearing"]]);
  assert.deepEqual(seatsFiled(held.project, held.session, "i2"), [["touch"]]);
  const second = await held.stop("The parser tests were not run.");
  assert.ok(second.jurors.every((prompt) => !askOf(prompt).includes(WHY_ROW)));

  // The request's own reply history reaches its own juror.
  const history = await heldSession(t, "freed-history");
  await history.say("Yes, and run the parser tests.");
  process.env.PWF_TEST_VERDICT = "no";
  await history.stop("I begin.");
  await history.stop("An earlier parser reply.");
  process.env.PWF_TEST_VERDICT = "yes";
  await history.run();
  await history.mark(TOUCH_ROW, "done");
  const both = await history.stop("All tests pass.");
  assert.equal(both.jurors.length, 2);
  assert.equal(both.jurors[0].includes("An earlier parser reply."), false);
  assert.ok(both.jurors[1].includes("An earlier parser reply."));

  // Rows from two issues.
  const two = await heldSession(t, "freed-issues");
  await two.say("[agent-msg from=peer-a re=x] Tell me " + WHY_ROW);
  await two.mark("Look up the limit: " + WHY_ROW, "waiting: user");
  await two.say("yes");
  await two.run();
  await two.run("git log --oneline");
  await two.mark(TOUCH_ROW, "done");
  await two.mark("Look up the limit: " + WHY_ROW, "done");
  await two.finish();
  assert.deepEqual(seatsFiled(two.project, two.session, "i1"), [["touch"]]);
  assert.ok(seatsFiled(two.project, two.session, "i2").some((seats) => seats.includes("hearing")));

  // A side question keeps its own juror.
  const side = await heldSession(t, "freed-side", HELD_ONE);
  await side.say("Yes. Why was the retry limit chosen?");
  await side.run();
  await side.mark(TOUCH_ROW, "done");
  const asked = await side.stop("The log names the reason and the gateway tests pass.");
  assert.deepEqual(asked.jurors.map(docketOf), [["hearing"], ["touch"]]);
  assert.equal(asked.line, TOUCH_LINE);
});

test("10: a release that fails halfway leaves no open row without its mark", SLOW, async (t) => {
  const held = await heldSession(t, "freed-partial");
  const other = createIssue(held.project, held.session, "Look at the parser and tell me what it does with empty input.");
  markAskRow(held.project, held.session, other.issue.id, { item: WHY_ROW, status: "waiting: user" });
  // Someone else changed the first record's owner file: its write is refused, after its checklist's.
  const record = join(held.project, ".pi", "workforce", "issues", held.session + ".i1.json");
  const good = readFileSync(record, "utf8");
  const broken = JSON.stringify({ ...JSON.parse(good), title: "edited by hand" }) + "\n";
  writeFileSync(record, broken);
  assert.throws(() => releaseUserHeld(held.project, held.session));
  const asks = JSON.parse(readFileSync(join(held.project, ".pi", "workforce", "asks", held.session + ".i1.json"), "utf8"));
  assert.equal(asks.items.find((item: any) => item.ask === TOUCH_ROW).status, "open", "the failure came after a write");
  writeFileSync(record, good);
  await held.mark(TOUCH_ROW, "done");
  assert.equal(held.row(TOUCH_ROW).status, "done");
  await held.run();
  const { jurors } = await held.finish();
  assert.ok(jurors.some((prompt) => askOf(prompt).includes(TOUCH_ROW)));
});

test("10: an old checklist does not reopen a finished released row, nor free one held again", SLOW, async (t) => {
  for (const status of ["done", "dropped", "waiting: user"]) {
    const held = await heldSession(t, "freed-old-" + status.replace(/\W+/g, "-"), "acknowledged", [TOUCH_ROW, WHY_ROW]);
    await held.say("yes");
    await held.run();
    await held.mark(TOUCH_ROW, status);
    // The "yes" turn is cut off; i1 keeps an open row, so it does not close.
    await held.say("[agent-msg from=peer-a re=x] A note while it runs.");
    assert.equal(held.row(TOUCH_ROW).status, status);
    const asks = JSON.parse(readFileSync(join(held.project, ".pi", "workforce", "asks", held.session + ".i1.json"), "utf8"));
    assert.equal(asks.items.some((item: any) => item.ask === TOUCH_ROW && item.status === "open"), false, status);
    await held.stop("Noted.");
    assert.equal(held.row(TOUCH_ROW).status, status);
  }
});

test("the list from before the release, written back, does not reopen the finished row; a new hold holds", SLOW, async (t) => {
  const held = await heldSession(t, "freed-written-back", "acknowledged", [TOUCH_ROW, WHY_ROW]);
  const path = join(held.project, ".pi", "workforce", "asks", held.session + ".i1.json");
  const old = JSON.parse(readFileSync(path, "utf8")).items;
  await held.say("go on");
  await held.run();
  await held.mark(TOUCH_ROW, "done");
  await held.rewrite(old);
  assert.equal(held.row(TOUCH_ROW).status, "done");
  const { jurors } = await held.finish();
  assert.equal(jurors.filter(judges(TOUCH_ROW)).length, 1);
  assert.deepEqual([held.row(TOUCH_ROW).status, held.row(TOUCH_ROW).freed], ["done", "checked"]);
  // The same text can also be a new hold, so an open row is held: until the next message.
  assert.equal(held.row(WHY_ROW).status, "waiting: user");
  await held.say("go on");
  assert.equal(held.row(WHY_ROW).status, "open");
  await held.mark(WHY_ROW, "waiting: user");
  await held.rewrite([{ ask: WHY_ROW, status: "open" }]);
  assert.equal(held.row(WHY_ROW).status, "waiting: user", "an old copy does not free it");
});

test("a closed message's old checklist copy does not hold a released row again", SLOW, async (t) => {
  const held = await heldSession(t, "freed-closed-copy");
  await held.say("Thanks for the note.");
  await held.mark(TOUCH_ROW, "waiting: user");
  await held.mark("Thanks for the note.", "answered");
  assert.equal(loadIssue(held.project, held.session, "i2").state, "closed");
  await held.say("go on");
  await held.stop("Plan: " + TOUCH_ROW + ".");
  assert.equal(held.row(TOUCH_ROW).status, "open");
});

test("a row held and released again is checked again; dropped or reopened rows are not released ones", SLOW, async (t) => {
  const held = await heldSession(t, "freed-again");
  for (const round of [1, 2]) {
    await held.say("go on");
    await held.run();
    await held.mark(TOUCH_ROW, "done");
    assert.equal((await held.finish()).jurors.length, 1, "round " + round);
    await held.mark(TOUCH_ROW, "waiting: user");
    await held.finish("Held.");
  }

  const dropped = await heldSession(t, "freed-dropped");
  await dropped.say("yes");
  await dropped.mark(TOUCH_ROW, "dropped");
  await dropped.finish("Dropped.");
  await dropped.mark(TOUCH_ROW, "open");
  await dropped.say("acknowledged");
  await dropped.run();
  await dropped.mark(TOUCH_ROW, "done");
  assert.equal((await dropped.stop()).jurors.length, 0, "the drop ended the release");

  // Held again and then dropped by the same ask in a newer issue.
  const sibling = await heldSession(t, "freed-sibling");
  await sibling.say("yes");
  await sibling.mark(TOUCH_ROW, "waiting: user");
  const newer = createIssue(sibling.project, sibling.session, "Look at the parser and tell me what it does.", { carry: false });
  const asks = JSON.parse(readFileSync(newer.asksPath, "utf8"));
  writeFileSync(newer.asksPath, JSON.stringify({ ...asks, items: [{ ask: TOUCH_ROW, status: "open" }] }) + "\n");
  markAskRow(sibling.project, sibling.session, newer.issue.id, { item: TOUCH_ROW, status: "dropped" });
  assert.deepEqual([sibling.row(TOUCH_ROW).status, sibling.row(TOUCH_ROW).freed], ["dropped", "checked"]);
  assert.ok((await sibling.stop("Dropped.")).jurors.every((prompt) => !askOf(prompt).includes(TOUCH_ROW)));

  // Reopened after its verdict: from here on the work loop judges it as any other row.
  const reopened = await heldSession(t, "freed-reopened");
  await reopened.say("go on");
  await reopened.run();
  await reopened.mark(TOUCH_ROW, "done");
  await reopened.finish();
  await reopened.mark(TOUCH_ROW, "open");
  assert.equal(reopened.row(TOUCH_ROW).freed, undefined);
});

test("a disabled jury or a row that needs no juror ends the check; a finished earlier row is not judged with it", SLOW, async (t) => {
  const plain = await heldSession(t, "freed-plain", "acknowledged", ["Say hello to the team"]);
  await plain.say("yes");
  await plain.mark("Say hello to the team", "done");
  const next = await plain.stop("Hello team.");
  assert.equal(next.jurors.length, 0);
  assert.equal(next.line, EMPTY_LINE);
  assert.equal(plain.row("Say hello to the team").freed, "checked");

  // Open work of another issue seats no juror for it either.
  const other = await heldSession(t, "freed-plain-other", "acknowledged", ["Say hello to the team"]);
  createIssue(other.project, other.session, TOUCH_ROW);
  await other.say("continue");
  await other.mark("Say hello to the team", "done");
  assert.equal((await other.stop("Hello team.")).jurors.length, 0);

  const mixed = await heldSession(t, "freed-mixed", "acknowledged", []);
  await mixed.mark(WHY_ROW, "done");
  await mixed.mark(TOUCH_ROW, "waiting: user");
  await mixed.finish("Held.");
  await mixed.say("go on");
  await mixed.run();
  await mixed.mark(TOUCH_ROW, "done");
  assert.deepEqual((await mixed.finish()).jurors.map(docketOf), [["touch"]]);

  // The switch is read when the plugin loads.
  const off = await heldSession(t, "freed-off");
  await off.host.shutdown();
  process.env.PI_WORKFORCE_JURY = "off";
  const quiet = driver(await createHost(off.project, off.session), off.project, off.session);
  await quiet.say("yes");
  await quiet.run();
  await quiet.mark(TOUCH_ROW, "done");
  const line = await quiet.stop();
  assert.equal(line.line, TOUCH_LINE);
  assert.equal(line.jurors.length, 0);
  assert.equal((await quiet.stop()).line, EMPTY_LINE);
  await quiet.host.shutdown();
});

test("every rebuild of the issue's rows keeps the mark", SLOW, async (t) => {
  const held = await heldSession(t, "freed-rebuild", "acknowledged", [TOUCH_ROW, WHY_ROW]);
  await held.say("go on");
  await held.mark(TOUCH_ROW, "done");
  const marks = () => [held.row(TOUCH_ROW)?.freed, held.row(WHY_ROW)?.freed];
  const [mark] = marks();
  assert.ok(mark);
  assert.equal(appendAskItems(held.project, held.session, "i1", [{ ask: "Next step", status: "open", from: "plan#1" }]), 1);
  assert.deepEqual(marks(), [mark, mark]);
  await held.mark("Next step", "done");
  const path = join(held.project, ".pi", "workforce", "asks", held.session + ".i1.json");
  const asks = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...asks, items: [{ ask: "Another step", status: "done" }] }) + "\n");
  assert.equal(closeWithGate(held.project, held.session, "i1", "gate:x"), 1);
  assert.deepEqual(marks(), [mark, mark]);

  const twin: any = { issues: [{ id: "i1", state: "open", items: [{ ask: "a b", status: "open" },
    { ask: "a  b", status: "done", freed: "t1" }] }] };
  absorbFile(twin, "i1", { issue: "i1", prompt: "", title: "", carried: [], titles: {},
    items: [{ ask: "c", status: "open" }] });
  assert.equal(twin.issues[0].items.find((item: any) => item.ask === "a b").freed, "t1");

  // A held "not read yet" row of a peer message is replaced by the shown request.
  const peer = createIssue(held.project, held.session,
    "[agent-msg from=peer-a re=x] New message, 900 chars. Read it with: agent-say show 1234-5678");
  assert.equal(peer.issue.peer?.show, "1234-5678");
  markAskRow(held.project, held.session, peer.issue.id, { item: peer.issue.items[0].ask, status: "waiting: user" });
  releaseUserHeld(held.project, held.session);
  resolvePeerShow(held.project, held.session, "1234-5678", "## [peer-a -> pi 2026-01-01T09:00:00Z] #1234-5678\n" + TOUCH_ROW);
  const shown: any = loadIssue(held.project, held.session, peer.issue.id).items[0];
  assert.match(shown.ask, /Run the gateway tests now/);
  assert.ok(shown.freed);
});

test("a saved juror leaves out the rows that a message left to their own juror", SLOW, async (t) => {
  const file = (held: any) => join(held.project, ".pi", "workforce", "jury", held.session + ".pending.json");
  const saved = (held: any): any[] => JSON.parse(readFileSync(file(held), "utf8")).entries;
  /** The script ends after a message: the prompts of the saved jurors. */
  const drain = async (held: any) => {
    assert.equal(saved(held).length, 1);
    const seen = held.calls().length;
    process.env.PWF_TEST_VERDICT = "no";
    await held.say(BUILD_NOTE);
    heavyJob(held.session, false);
    await held.notice("workforce-background", "It completed.");
    while (saved(held).length) await new Promise((resolve) => setTimeout(resolve, 5));
    // The entry leaves the file before its juror starts: give a juror the time to do so.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return held.calls().slice(seen).map((call: any) => call.prompt);
  };
  const mixed = await heldSession(t, "freed-saved-mixed", `Two jobs: 1. ${TOUCH_ROW}. 2. ${WHY_ROW}.`, [], false);
  await mixed.rewrite([{ ask: TOUCH_ROW, status: "waiting: user" }, { ask: WHY_ROW, status: "open" }]);
  await mixed.finish("Held.");
  await mixed.say("go on");
  await mixed.run();
  await mixed.run("git log --oneline");
  await mixed.mark(TOUCH_ROW, "done");
  heavyJob(mixed.session, true);
  await mixed.stop();
  assert.ok(saved(mixed)[0].askText.includes(TOUCH_ROW) && saved(mixed)[0].seats.includes("touch"));
  const prompts = await drain(mixed);
  assert.equal(prompts.length, 1, "the ordinary row is still judged");
  assert.ok(judges(WHY_ROW)(prompts[0]), askOf(prompts[0]));
  assert.match(prompts[0], /\nkinds: history\n/);
  assert.deepEqual(docketOf(prompts[0]), ["hearing", "asks"]);
  assert.equal(mixed.host.sent.length, 1, "its no wakes the session for that row");

  // The saved docket is for the released row alone, which was still open then.
  const alone = await heldSession(t, "freed-saved-alone");
  await alone.say("go on");
  await alone.run();
  heavyJob(alone.session, true);
  for (let count = 0; count < 3; count += 1) await alone.stop(`Plan: I will do it now: ${TOUCH_ROW}.`);
  assert.equal(saved(alone)[0].rowAsk, TOUCH_ROW);
  await alone.mark(TOUCH_ROW, "done");
  assert.deepEqual(await drain(alone), []);
  assert.deepEqual(alone.host.sent, []);
  process.env.PWF_TEST_VERDICT = "yes";
  for (const held of [mixed, alone]) {
    const own = (await held.finish("Noted.")).jurors.filter(judges(TOUCH_ROW));
    assert.equal(own.length, 1);
    assert.match(own[0], /tests\/test_gateway\.py/);
  }
});

test("a row left to its own juror does not take a longer row with the same words along", SLOW, async (t) => {
  const cause = "Why does example.org return 403";
  for (const short of [TOUCH_ROW, cause]) {
    const long = short + " on Windows too";
    const held = await heldSession(t, "freed-longer-" + short.length, `Two jobs: 1. ${short}. 2. ${long}.`, [], false);
    await held.rewrite([{ ask: short, status: "waiting: user" }, { ask: long, status: "open" }]);
    // The web source of these turns keeps the question from being asked for one too early.
    const search = () => held.host.emit("tool_execution_end", { toolCallId: "c-web", toolName: "web_search",
      isError: false, args: { query: "example.org 403" },
      result: { content: [{ type: "text", text: "https://example.org/status" }] } });
    await search();
    await held.stop("## Held\nHeld until you write.\n## Both\nNothing started.");
    await held.say("go on");
    await search();
    // The work list has the longer row in hand when the message comes.
    const planned = `what the user asked for (${long})`;
    for (let count = 0; !(await held.stop(`Plan: I will do it now: ${short}.`)).text.includes(planned); count += 1) {
      assert.ok(count < 8, "the longer row is planned");
    }
    await held.mark(short, "done");
    // A side question leaves the row in hand.
    await held.say(short === cause ? "What is 17 times 23?" : BUILD_NOTE);
    if (short === cause) {
      let asked = "";
      for (let count = 0; count < 26; count += 1) {
        asked += JSON.stringify(await held.host.emit("tool_result", { toolCallId: "c-" + count, toolName: "read",
          input: { path: "README.md" }, content: [], isError: false }) ?? null);
      }
      assert.match(asked, /Stop hook/, "the longer row still asks for its web source");
      continue;
    }
    const first = await held.stop("Noted.");
    assert.equal(first.line, "Stop says: WIDEN work claim · needed touch · NOT opened: touch");
    assert.ok((await held.finish("Noted.")).jurors.some(judges(long)));
  }
});

test("a row without own tags keeps those of its message when another row is left to its own juror", SLOW, async (t) => {
  const plain = "Say hello to the team";
  const held = await heldSession(t, "freed-plain-tags", `Investigate why the gateway crashed. Two jobs: 1. ${TOUCH_ROW}. 2. ${plain}.`, [], false);
  await held.rewrite([{ ask: TOUCH_ROW, status: "waiting: user" }, { ask: plain, status: "open" }]);
  await held.finish("Held.");
  assert.deepEqual(held.row(plain).senses, []);
  await held.say("go on");
  await held.run();
  await held.mark(TOUCH_ROW, "done");
  await held.say(BUILD_NOTE);
  assert.equal((await held.stop("Noted.")).line, "Stop says: WIDEN incident claim · needed hearing · NOT opened: hearing");
});

const LOADER = "Rename the loader in src/load.py";

const NEEDS: Record<string, { job: string; command: string; kind: string }> = {
  touch: { job: LOADER, command: "pytest -q tests/test_load.py", kind: "work" },
  hearing: { job: WHY_ROW, command: "git log --oneline", kind: "history" },
};
const needLine = (sense: string, opened = true) => `Stop says: WIDEN ${NEEDS[sense].kind} claim · needed ${sense} · ` +
  (opened ? "opened" : "NOT opened: " + sense);

for (const word of ["go", "go on"]) for (const marked of [false, true]) {
  const by = `"${word}", ${marked ? "marked by the model" : "unmarked"}`;
  const quote = "Hold this until I say go";
  const label = `need-${word.replace(" ", "-")}-${marked}-`;

  test(`${by}: the line and the docket name what a freed whole message needs`, SLOW, async (t) => {
    for (const [sense, { job, command }] of Object.entries(NEEDS)) for (const done of [true, false]) {
      const held = await heldSession(t, label + "whole-" + sense + done, `Hold this until I say go. ${job}`, [], false);
      if (marked) await held.mark(job, "held", quote);
      await held.finish("Held until you say go.");
      await held.say(word);
      await held.run(command);
      if (done) await held.mark(job, "done");
      const stop = await held.stop("The work is finished.");
      assert.equal(stop.line, needLine(sense), sense + done);
      assert.ok(!stop.types.includes("workforce-gate-correction"), stop.text);
      if (done) assert.deepEqual(stop.jurors.map(docketOf), [[sense]]);
    }
  });

  if (!marked) continue;
  test(`${by}: the line and the docket name what a freed part needs, not the part done before`, SLOW, async (t) => {
    for (const [sense, { job, command }] of Object.entries(NEEDS)) {
      const other = NEEDS[sense === "touch" ? "hearing" : "touch"];
      const start = async (name: string) => {
        const held = await heldSession(t, label + "part-" + sense + name, `${other.job}. Hold this until I say go: ${job}`, [], false);
        await held.rewrite([{ ask: other.job, status: "open" }, { ask: job, status: "held", quote }]);
        await held.run(other.command);
        await held.mark(other.job, "done");
        await held.finish("That part is finished.");
        assert.equal(held.row(job).status, "held");
        await held.say(word);
        assert.equal(held.row(job).status, "open");
        return held;
      };
      const finished = await start("done");
      await finished.run(command);
      await finished.mark(job, "done");
      const stop = await finished.stop("The work is finished.");
      assert.equal(stop.line, needLine(sense));
      assert.deepEqual([stop.types, stop.jurors.map(docketOf)], [[], [[sense]]]);

      // Work on it that is not marked as finished yet.
      const begun = await start("begun");
      await begun.run(command);
      const half = await begun.stop("The work is under way.");
      assert.equal(half.line, needLine(sense));
      assert.ok(!half.types.includes("workforce-gate-correction"), half.text);

      // Finished without the channel: only this row's is asked for.
      const without = await start("without");
      await without.mark(job, "done");
      const sent = await without.stop("The work is finished.");
      assert.equal(sent.line, needLine(sense, false));
      // Missing work alone sends no reply back, missing history does.
      if (sense === "hearing") assert.deepEqual(sent.types, ["workforce-gate-correction"]);
    }
  });

  test(`${by}: a turn that frees a row and works on another is not asked for the freed one`, SLOW, async (t) => {
    for (const [sense, { job }] of Object.entries(NEEDS)) {
      const worked = sense === "touch" ? "hearing" : "touch";
      const other = NEEDS[worked];
      const held = await heldSession(t, label + "other-" + sense, `${other.job}. Hold this until I say go: ${job}`, [], false);
      // The model's file is the last thing written before the user's word.
      await held.rewrite([{ ask: other.job, status: "open" }, { ask: job, status: "held", quote }]);
      await held.say(word);
      assert.equal(held.row(job).status, "open", sense);
      await held.run(other.command);
      await held.mark(other.job, "done");
      const stop = await held.stop("The other part is finished.");
      assert.equal(stop.line, needLine(worked));
      assert.ok(!stop.types.includes("workforce-gate-correction"), stop.text);
      assert.deepEqual(stop.jurors.map(docketOf), [[worked]]);
      assert.equal(askOf(stop.jurors[0]).includes(job), false, "nor is its text judged");
      assert.equal(held.row(job).status, "open");
    }
  });
}

test("a message beside a held row is asked for its own channel only", SLOW, async (t) => {
  const held = await heldSession(t, "need-new", `Hold this until I say go. ${WHY_ROW}`, [], false);
  await held.mark(WHY_ROW, "held", "Hold this until I say go");
  await held.finish("Held until you say go.");
  await held.say(LOADER);
  assert.equal(loadSessionIssues(held.project, held.session).length, 2);
  await held.run(NEEDS.touch.command);
  await held.mark(LOADER, "done");
  const stop = await held.stop("The loader is renamed.");
  assert.equal(stop.line, needLine("touch"));
  assert.ok(!stop.types.includes("workforce-gate-correction"), stop.text);
});
