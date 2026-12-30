// The jury judges the reply that answered an ask once, and after a "no" the corrected one. Later
// replies on the same answered issue (agent result turns, follow-up chatter, side-question
// turns) must not re-seat a jury against the old ask for not restating its answer.
// New/unanswered asks still seat.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carriedDocket, absorbSessionChecklist, loadIssue } from "../pwf/plugin/issues.ts";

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
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH", "PWF_TEST_VERDICT", "WORKFORCE_HEAVY_DIR"]) {
    saved.set(key, process.env[key]);
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-jury-answer-"));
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
  process.env.WORKFORCE_HEAVY_DIR = bg;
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
    "const ok = process.env.PWF_TEST_VERDICT || 'yes';",
    "const text = ok === 'none' ? 'prose without a verdict' : 'ok: ' + ok + '\\nreason: this is what the record shows';",
    "emit({ type: 'session', id: 'child-juror' });",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const notes: string[] = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify(message: string) { notes.push(message); },
      setWidget() {}, setStatus() {},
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
    ctx, tools, messages, notes, handlers,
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

function writeAnswered(project: string, session: string, issueId: string, ask: string, status: string): void {
  const asksPath = join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = [{ ask, status }];
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
}

function writeRows(project: string, session: string, issueId: string, rows: string[]): void {
  const asksPath = join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = rows.map((ask) => ({ ask, status: "open" }));
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, issueId);
}

test("the answering reply is judged once; later replies on the answered issue do not re-seat the jury", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-jury-answer";
  const host = await createHost(project, session);

  await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
  writeAnswered(project, session, "i1", "what is 17 times 23? Just the number.", "answered");
  const answerEvent = turnEnd("391");
  const answerResult = await host.emit("turn_end", answerEvent);
  assert.equal(jurorCalls(starts).length, 1, "the answering turn seats and is judged");
  assert.equal(customEntries(answerResult, answerEvent).some((entry: any) =>
    entry.customType === "workforce-jury" || entry.customType === "workforce-jury-no"), false,
  "the routine verdict is a TUI-only entry, not a model custom_message");
  assert.match(jurorCalls(starts)[0].prompt, /17 times 23/);
  assert.match(jurorCalls(starts)[0].prompt, /391/);
  const answered = loadIssue(project, session, "i1");
  assert.equal(answered.state, "closed");
  assert.equal(answered.answerReply, "391");
  assert.ok(answered.answerDigest, "the answering reply digest is recorded on the issue");

  const laterTwo = turnEnd("Agent result arrived: tests pass.");
  const resultTwo = await host.emit("turn_end", laterTwo);
  assert.equal(jurorCalls(starts).length, 1, "a later reply without 391 does not seat the jury");
  assert.equal(customEntries(resultTwo, laterTwo).some((entry: any) =>
    entry.customType === "workforce-jury" || entry.customType === "workforce-jury-no"), false);

  const laterThree = turnEnd("Follow-up chatter without repeating the number.");
  const resultThree = await host.emit("turn_end", laterThree);
  assert.equal(jurorCalls(starts).length, 1, "a third later reply on the same issue does not seat the jury");
  assert.equal(customEntries(resultThree, laterThree).some((entry: any) =>
    entry.customType === "workforce-jury" || entry.customType === "workforce-jury-no"), false);

  await host.emit("input", { source: "interactive", text: "Check this other question: what is 8 times 9? Just the number." });
  await host.emit("turn_end", turnEnd("72")); // no status yet: the session is asked for one first
  await host.emit("turn_end", turnEnd("72"));
  assert.equal(jurorCalls(starts).length, 2, "a genuinely new unanswered ask still seats the jury");
  assert.match(jurorCalls(starts)[1].prompt, /8 times 9/);

  await host.shutdown();
});

test("a later work item reopened on the same issue still seats the jury", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-jury-reopen";
  const host = await createHost(project, session);

  await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
  writeAnswered(project, session, "i1", "what is 17 times 23? Just the number.", "answered");
  await host.emit("turn_end", turnEnd("391"));
  assert.equal(jurorCalls(starts).length, 1);
  assert.equal(loadIssue(project, session, "i1").state, "closed");

  writeAnswered(project, session, "i1", "run the test suite for calc", "open");
  await host.emit("turn_end", turnEnd("I will run the test suite now.")); // the plan of the open row comes first
  await host.emit("turn_end", turnEnd("Plan: run the test suite for calc."));
  await host.emit("turn_end", turnEnd("The test suite for calc ran."));
  assert.equal(loadIssue(project, session, "i1").state, "open");
  assert.equal(jurorCalls(starts).length, 2, "new open work on a reopened issue is judged");
  assert.match(jurorCalls(starts)[1].prompt, /run the test suite for calc|17 times 23/);

  await host.shutdown();
});

test("a side-question reply turn judges the side ask, not the earlier issue, and later replies do not re-judge it", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-jury-side";
  const host = await createHost(project, session);

  await host.emit("input", { source: "interactive", text: "Check this main task: build calc.py with add and subtract." });
  writeRows(project, session, "i1", ["Main row one", "Main row two"]);
  await host.emit("input", { source: "interactive", text: "While they work: test what is 17 times 23? Just the number." });
  assert.equal(loadIssue(project, session, "i2").ask, "While they work: test what is 17 times 23? Just the number.".replace(/\s+/g, " ").slice(0, 200));

  const sideEvent = turnEnd("391");
  const sideResult = await host.emit("turn_end", sideEvent);
  assert.equal(sideResult?.continue, true, "the loop returns to the earlier issue");
  assert.equal(loadIssue(project, session, "i2").state, "open");
  assert.equal(loadIssue(project, session, "i2").answerReply, "391");
  assert.equal(jurorCalls(starts).length, 1, "the side answer turn is judged against the side ask");
  assert.match(jurorCalls(starts)[0].prompt, /17 times 23/);
  assert.match(jurorCalls(starts)[0].prompt, /391/);
  assert.doesNotMatch(jurorCalls(starts)[0].prompt, /build calc\.py/,
    "the side answer turn does not re-judge the earlier issue ask");

  await host.emit("turn_end", turnEnd("I will work main row one now."));
  for (const call of jurorCalls(starts).slice(1)) {
    assert.doesNotMatch(call.prompt, /17 times 23/,
      "later replies are not judged against the already-answered side ask");
  }

  await host.shutdown();
});

const QUESTION = "Why was the retry limit chosen?";

/** A host whose juror writes down what it is asked, and says what `verdict` says. */
async function judged(t: any, session: string) {
  const { root, agent, project, bg } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const host = await createHost(project, session);
  t.after(() => host.shutdown());
  return { project, host, session,
    say: (text: string, source = "interactive") => host.emit("input", { source, text }),
    verdict: (ok: "yes" | "no" | "none") => { process.env.PWF_TEST_VERDICT = ok; },
    /** A script of this session runs, or has ended. */
    busy: (active: boolean) => writeFileSync(join(bg, "state.json"), JSON.stringify({ version: 1,
      active: active ? [{ id: "h-1", pid: process.pid, session, state: "active" }] : [], queue: [], notices: [] })),
    /** The end of a turn; true when a juror's "no" sends it back. */
    stop: async (text: string): Promise<boolean> => {
      const event = turnEnd(text);
      const result = await host.emit("turn_end", event);
      return Boolean(result?.continue) && customEntries(result, event).some((entry) => entry.customType === "workforce-jury-no");
    },
    mark: (item: string, status: string) => host.tools.get("workforce_done").execute("mark", { item, status },
      undefined, undefined, host.ctx),
    about: (words: string) => jurorCalls(starts).filter((call) => call.prompt.includes(words)).length,
    jurors: () => jurorCalls(starts).length };
}

test("the reply to a question is judged once, whatever comes after it in the same request", { concurrency: false }, async (t) => {
  const run = await judged(t, "ses-question-once");
  await run.say(QUESTION);
  await run.stop("The gateway drops slow calls.");
  assert.equal(run.jurors(), 1);
  assert.equal(loadIssue(run.project, run.session, "i1").state, "open");
  // An agent's result, a background notice and a continuation.
  for (const customType of ["workforce-subagent-result", "workforce-background", "workforce-loop"]) {
    const event = { ...turnEnd("Noted."), entries: [{ type: "custom_message", customType, content: "It ended." }] };
    await run.host.emit("turn_end", event);
  }
  await run.stop("The gateway drops slow calls.");
  // The mark, and the reply after it.
  await run.mark(QUESTION, "answered");
  await run.stop("Marked.");
  assert.equal(run.jurors(), 1);
  const issue = loadIssue(run.project, run.session, "i1");
  assert.deepEqual([issue.state, issue.answerReply], ["closed", "The gateway drops slow calls."]);
});

test("a question beside open work is judged once too, also when a result comes in", { concurrency: false }, async (t) => {
  const run = await judged(t, "ses-question-once-beside");
  await run.say("Implement the first job of the plan.");
  writeRows(run.project, run.session, "i1", ["Main row one"]);
  await run.say(QUESTION);
  await run.stop("The gateway drops slow calls.");
  assert.equal(run.about(QUESTION), 1);
  await run.host.emit("turn_end", { ...turnEnd("Noted."),
    entries: [{ type: "custom_message", customType: "workforce-subagent-result", content: "It ended." }] });
  await run.mark(QUESTION, "answered");
  await run.stop("Marked.");
  assert.equal(run.about(QUESTION), 1);
  // Nor does it bring its senses to the juror of other work.
  await run.say(QUESTION);
  const brings = () => carriedDocket(run.project, run.session)?.hits.some((hit) => hit.issue === "i3");
  assert.equal(brings(), true);
  await run.stop("The gateway drops slow calls.");
  assert.equal(brings(), false);
});

test("a question that the session writes rows for is judged as work", { concurrency: false }, async (t) => {
  const run = await judged(t, "ses-question-work");
  await run.say(QUESTION);
  await run.stop("I will look for it.");
  assert.equal(run.jurors(), 1);
  await run.mark("Look up the retry limit", "open");
  await run.mark("Look up the retry limit", "done");
  await run.mark(QUESTION, "done");
  await run.stop("The log names the reason.");
  assert.equal(run.jurors(), 2, "rows of its own are judged when they are finished");

  // Opened again with its own words, and finished later.
  await run.say(QUESTION);
  await run.stop("I will look for it.");
  assert.equal(run.jurors(), 3);
  await run.mark(QUESTION, "open");
  await run.mark(QUESTION, "done");
  await run.stop("The log names the reason.");
  assert.equal(run.jurors(), 4);
});

const CAP = /^Workforce jury i\d: cap 3 reached; ask remains open\.$/;

test("after a no the corrected reply to a question is judged again, and a passed one is not", { concurrency: false }, async (t) => {
  for (const beside of [false, true]) {
    const run = await judged(t, "ses-question-corrected-" + beside);
    const id = beside ? "i2" : "i1";
    if (beside) {
      await run.say("Implement the first job of the plan.");
      writeRows(run.project, run.session, "i1", ["Main row one"]);
    }
    await run.say(QUESTION);
    run.verdict("no");
    assert.equal(await run.stop("The gateway drops slow calls."), true);
    run.verdict("yes");
    await run.mark(QUESTION, "answered");
    assert.equal(await run.stop("The log names the gateway limit."), false);
    assert.equal(run.about(QUESTION), 2, "the corrected reply gets its juror");
    assert.equal(run.about("The log names the gateway limit."), 1);
    assert.equal(run.jurors(), 2, "and only the question is judged");
    assert.equal(loadIssue(run.project, run.session, id).answerReply, "The log names the gateway limit.");
    await run.stop("Noted.");
    await run.stop("The log names the gateway limit.");
    assert.equal(run.about(QUESTION), 2, "it passed: nothing judges it again");
    assert.equal(run.host.notes.some((note) => CAP.test(note)), false);
  }
});

test("three times no ends the check of a question with a notice", { concurrency: false }, async (t) => {
  for (const marked of [false, true]) {
    const run = await judged(t, "ses-question-cap-" + marked);
    await run.say(QUESTION);
    run.verdict("no");
    assert.equal(await run.stop("The gateway drops slow calls."), true);
    if (marked) await run.mark(QUESTION, "answered");
    assert.equal(await run.stop("The proxy drops slow calls."), true);
    assert.equal(run.host.notes.some((note) => CAP.test(note)), false);
    assert.equal(await run.stop("The server drops slow calls."), false);
    assert.equal(run.jurors(), 3);
    assert.equal(run.host.notes.filter((note) => CAP.test(note)).length, 1);
    assert.equal(run.host.notes.some((note) => /notice cleared/.test(note)), false, "the notice stays");
    await run.stop("Noted.");
    assert.equal(run.jurors(), 3);
    assert.equal(run.host.notes.filter((note) => CAP.test(note)).length, 1);
  }
});

test("a no brings no juror to a reply that is not the corrected one", { concurrency: false }, async (t) => {
  // The user's next message ends the check of the refused reply.
  const next = await judged(t, "ses-question-next");
  await next.say(QUESTION);
  next.verdict("no");
  assert.equal(await next.stop("The gateway drops slow calls."), true);
  next.verdict("yes");
  await next.say("Thanks, that is all.");
  await next.stop("Good.");
  assert.equal(next.about(QUESTION), 1);

  // The same when that message comes while the juror reads.
  const during = await judged(t, "ses-question-during");
  await during.say(QUESTION);
  during.verdict("no");
  const end = during.stop("The gateway drops slow calls.");
  while (!during.jurors()) await new Promise((resolve) => setTimeout(resolve, 1));
  await during.say("Thanks, that is all.");
  await end;
  await during.stop("Good.");
  assert.equal(during.about(QUESTION), 1);

  // A stopped correction, and a juror that gives no verdict.
  const stopped = await judged(t, "ses-question-stopped");
  await stopped.say(QUESTION);
  stopped.verdict("no");
  await stopped.stop("The gateway drops slow calls.");
  await stopped.stop("");
  await stopped.stop("Noted.");
  assert.equal(stopped.jurors(), 1);

  const silent = await judged(t, "ses-question-silent");
  await silent.say(QUESTION);
  silent.verdict("no");
  await silent.stop("The gateway drops slow calls.");
  silent.verdict("none");
  assert.equal(await silent.stop("The log names the gateway limit."), false);
  const asked = silent.jurors();
  assert.ok(asked > 1);
  await silent.stop("Noted.");
  assert.equal(silent.jurors(), asked);
});

test("the corrected reply is judged when it comes, also while or after something runs", { concurrency: false }, async (t) => {
  // A reply that only says what runs is not the corrected one.
  const waits = await judged(t, "ses-question-waits");
  await waits.say(QUESTION);
  waits.verdict("no");
  await waits.stop("The gateway drops slow calls.");
  waits.verdict("yes");
  waits.busy(true);
  await waits.stop("I am waiting for the coder.");
  assert.equal(waits.jurors(), 1);
  waits.busy(false);
  await waits.stop("The log names the gateway limit.");
  assert.equal(waits.jurors(), 2);
  await waits.stop("Noted.");
  assert.equal(waits.jurors(), 2);

  // A check that was held until the script ended says no.
  const held = await judged(t, "ses-question-held");
  await held.say("Implement the first job of the plan.");
  writeRows(held.project, held.session, "i1", ["Main row one"]);
  await held.say(QUESTION);
  held.busy(true);
  await held.stop("The gateway drops slow calls.");
  assert.equal(held.jurors(), 0);
  held.busy(false);
  held.verdict("no");
  assert.equal(await held.stop("Noted."), true);
  assert.equal(await held.stop("The proxy drops slow calls."), true);
  assert.equal(await held.stop("The server drops slow calls."), false);
  assert.equal(held.about(QUESTION), 3);
  assert.equal(held.host.notes.filter((note) => CAP.test(note)).length, 1);
});
