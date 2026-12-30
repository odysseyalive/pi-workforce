// W1: tag peer bodies and work-list rows by their own words, keep those tags through
// status/proof updates, inherit senses on explicit continuations, and judge/gate by the
// worked row's own tags when it has any.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyPrompt } from "../pwf/plugin/classify.ts";
import { absorbFile, readFile, restoreCarried, tagRow } from "../pwf/plugin/checklist.ts";
import { writeOwnedJson } from "../pwf/plugin/state.ts";
import {
  absorbSessionChecklist, createIssue, loadAskFile, loadIssue, markAskRow, resolvePeerShow,
} from "../pwf/plugin/issues.ts";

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

function isolated(t: any, label = "w1") {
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
  const root = mkdtempSync(join(tmpdir(), `pwf-${label}-`));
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
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok: yes\\nreason: supported by the record' }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {}, setWidget() {}, setStatus() {},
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
    registerTool() {},
    registerCommand() {},
    sendUserMessage: async () => {},
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx,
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

test("a shown peer body tags the issue and its pointer rows by the body's words", { concurrency: false }, (t) => {
  const { project } = isolated(t, "w1-peer");
  const session = "ses-w1-peer";
  const id = "20260101090000-42";
  const envelope = "[agent-msg from=peer-z 09:00Z] Long message, read it by running: " +
    "agent-say show " + id + ". If you answer, run the shell command: " +
    "agent-say --from pi peer-z \"<your reply>\"";
  const work = createIssue(project, session, envelope);
  assert.deepEqual(work.issue.senses, [], "the pointer line itself has no senses");
  const asks = JSON.parse(readFileSync(work.asksPath, "utf8"));
  asks.items = [{ ask: work.issue.ask, status: "open" }];
  writeFileSync(work.asksPath, JSON.stringify(asks, null, 2) + "\n");

  const body = "Why did the lantern widget crash when the batch runs?";
  const output = "## [peer-z -> pi 2026-01-01T09:00:00Z] #" + id + "\n" + body + "\n";
  assert.equal(resolvePeerShow(project, session, id, output), true);
  const expected = classifyPrompt(body);
  assert.ok(expected.senses.includes("hearing"));
  const issue = loadIssue(project, session, work.issue.id);
  assert.deepEqual(issue.senses, expected.senses);
  assert.deepEqual(issue.kinds, expected.kinds.map((hit) => hit.kind));
  assert.match(issue.ask || "", /lantern widget crash/);
  const issueRow = (issue.items || []).find((item: any) => /lantern widget crash/.test(item.ask));
  assert.ok(issueRow, "the replaced issue row exists");
  assert.deepEqual(issueRow.senses, expected.senses);
  assert.deepEqual(issueRow.kinds, expected.kinds.map((hit) => hit.kind));
  const file = loadAskFile(project, session, work.issue.id);
  const askRow = file.items.find((item: any) => /lantern widget crash/.test(item.ask));
  assert.ok(askRow, "the replaced asks row exists");
  assert.deepEqual(askRow.senses, expected.senses);
  assert.deepEqual(askRow.kinds, expected.kinds.map((hit) => hit.kind));
});

test("the peer repeat branch re-tags an existing peer issue and keeps resolved body tags", { concurrency: false }, (t) => {
  const { project } = isolated(t, "w1-repeat");
  const session = "ses-w1-repeat";
  const prompt = "[agent-msg from=peer-y 09:01Z] Why did the lantern crash when the batch runs?";
  const first = createIssue(project, session, prompt);
  assert.ok(first.issue.senses.includes("hearing"));
  const raw = JSON.parse(readFileSync(first.issuePath, "utf8"));
  raw.kinds = [];
  raw.senses = [];
  raw.items = raw.items.map((item: any) => ({ ...item, kinds: [], senses: [] }));
  writeOwnedJson(project, first.issuePath, raw, "tests/plugin-widen-w1.test.ts");
  const repeated = createIssue(project, session, prompt);
  assert.equal(repeated.issue.id, first.issue.id);
  assert.equal(repeated.issue.repeats, 1);
  assert.ok(repeated.issue.senses.includes("hearing"), "repeat re-tags from its words");
  assert.ok(repeated.issue.kinds.includes("history"));
  assert.ok((repeated.issue.items[0] as any).senses.includes("hearing"));

  const id = "20260101090200-43";
  const pointer = "[agent-msg from=peer-w 09:02Z] Long message, read it by running: " +
    "agent-say show " + id + ". If you answer, run the shell command: agent-say --from pi peer-w \"<your reply>\"";
  const pointerIssue = createIssue(project, session, pointer);
  const body = "Why did the lantern crash when the batch runs?";
  resolvePeerShow(project, session, id, "## [peer-w -> pi 2026-01-01T09:02:00Z] #" + id + "\n" + body + "\n");
  const resolved = loadIssue(project, session, pointerIssue.issue.id);
  const expected = classifyPrompt(body);
  createIssue(project, session, pointer);
  assert.deepEqual(loadIssue(project, session, pointerIssue.issue.id).senses, expected.senses,
    "a repeated pointer does not wipe the resolved body's tags");
  assert.deepEqual(resolved.senses, expected.senses);
});

test("each asks row is tagged by its own words and updates keep its tags", { concurrency: false }, (t) => {
  const { project } = isolated(t, "w1-rows");
  const session = "ses-w1-rows";
  const work = createIssue(project, session, "Add a button to the page.");
  const asks = JSON.parse(readFileSync(work.asksPath, "utf8"));
  asks.items = [
    { ask: "Investigate intermittent 403 errors on the gateway", status: "open" },
    { ask: "Why was the lantern removed on purpose?", status: "open" },
  ];
  writeFileSync(work.asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, work.issue.id);
  const issue = loadIssue(project, session, work.issue.id);
  const first = issue.items.find((item: any) => /Intermittent/i.test(item.ask) || /intermittent 403/.test(item.ask));
  const second = issue.items.find((item: any) => /lantern removed/.test(item.ask));
  assert.ok(first && second);
  assert.deepEqual(first.kinds, ["work"]);
  assert.deepEqual(first.senses, ["touch"]);
  assert.ok(second.kinds.includes("history"));
  assert.deepEqual(second.senses, ["hearing"]);
  assert.notDeepEqual(first.senses, second.senses, "rows carry their own different tags");
  const read = readFile(readFileSync(work.asksPath, "utf8"))!;
  assert.deepEqual(read.items.find((row) => /lantern removed/.test(row.ask))!.senses, ["hearing"]);

  const beforeKinds = [...second.kinds!];
  const beforeSenses = [...second.senses!];
  markAskRow(project, session, work.issue.id, {
    item: second.ask, status: "done", proof: "read the record",
  });
  const updated = loadIssue(project, session, work.issue.id).items
    .find((item: any) => /lantern removed/.test(item.ask))!;
  assert.equal(updated.status, "done");
  assert.equal(updated.proof, "read the record");
  assert.deepEqual(updated.kinds, beforeKinds, "status update does not overwrite kinds");
  assert.deepEqual(updated.senses, beforeSenses, "proof update does not overwrite senses");
});

test("old files without tags still load, tag by own words, and keep explicit tags", { concurrency: false }, () => {
  const old = JSON.stringify({
    version: 1, issue: "i1", prompt: "", title: "",
    items: [{ ask: "Why was the lantern removed on purpose?", status: "open" }],
    carried: [{ issue: "i0", ask: "Investigate intermittent 403 errors", status: "open" }],
  });
  const parsed = readFile(old)!;
  assert.deepEqual(parsed.items[0].senses, ["hearing"]);
  assert.deepEqual(parsed.carried[0].senses, ["touch"]);

  const explicit = { ask: "anything", status: "open", kinds: ["judgment"], senses: ["hearing"] };
  assert.deepEqual(tagRow({ ...explicit }), explicit, "existing tags are preserved");

  const ledger: any = { version: 1, sessionID: "s", issues: [{ id: "i1", state: "open", items: [] }] };
  assert.equal(absorbFile(ledger, "i1", {
    issue: "i1", prompt: "", title: "",
    items: [{ ask: "Investigate intermittent 403 errors", status: "open" }],
    carried: [], titles: {},
  }), true);
  assert.deepEqual(ledger.issues[0].items[0].senses, ["touch"]);
  absorbFile(ledger, "i1", {
    issue: "i1", prompt: "", title: "",
    items: [{ ask: "Investigate intermittent 403 errors", status: "done", proof: "ran it" }],
    carried: [], titles: {},
  });
  assert.equal(ledger.issues[0].items[0].status, "done");
  assert.deepEqual(ledger.issues[0].items[0].senses, ["touch"], "old-file row keeps tags on update");
  const restored = restoreCarried({ carried: [] }, [{
    issue: "i0", ask: "Investigate intermittent 403 errors", status: "open", kinds: ["work"], senses: ["touch"],
  }]);
  assert.deepEqual(restored.carried[0].senses, ["touch"]);
});

test("a follow-up with no own tag inherits the continued issue's senses; an unrelated prompt does not", { concurrency: false }, (t) => {
  const { project } = isolated(t, "w1-follow");
  const session = "ses-w1-follow";
  const first = createIssue(project, session, "Why did the lantern crash when the batch runs?");
  assert.ok(first.issue.senses.includes("hearing"));
  const followText = "feel free to research the notes and report back";
  assert.deepEqual(classifyPrompt(followText).senses, [], "the follow-up has no tag of its own");

  const second = createIssue(project, session, followText);
  const secondFile = JSON.parse(readFileSync(second.asksPath, "utf8"));
  secondFile.items = [{ ask: followText, status: "open", issue: first.issue.id }];
  writeFileSync(second.asksPath, JSON.stringify(secondFile, null, 2) + "\n");
  absorbSessionChecklist(project, session, second.issue.id);
  const continued = loadIssue(project, session, second.issue.id);
  const continuedRow = continued.items.find((item: any) => item.ask === followText)!;
  assert.equal(continuedRow.continues, first.issue.id);
  assert.deepEqual(continuedRow.senses, first.issue.senses, "the continued row keeps the issue's senses");
  assert.deepEqual(continuedRow.kinds, first.issue.kinds);
  assert.deepEqual(continued.senses, first.issue.senses, "the continuing issue keeps those senses");

  const third = createIssue(project, session, followText);
  const thirdFile = JSON.parse(readFileSync(third.asksPath, "utf8"));
  thirdFile.items = [{ ask: followText, status: "open" }];
  writeFileSync(third.asksPath, JSON.stringify(thirdFile, null, 2) + "\n");
  absorbSessionChecklist(project, session, third.issue.id);
  const fresh = loadIssue(project, session, third.issue.id);
  const freshRow = fresh.items.find((item: any) => item.ask === followText)!;
  assert.equal(freshRow.continues, undefined);
  assert.deepEqual(freshRow.senses, [], "an unrelated fresh prompt does not inherit");
  assert.deepEqual(fresh.senses, []);
});

test("the jury judges the worked row by its own tags, not only the first prompt's", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t, "w1-jury");
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const thresholds = join(root, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({
    version: 1, samples: { blind: 0, audit: 0 }, jury: { enabled: true },
  }));
  process.env.PI_WORKFORCE_THRESHOLDS = thresholds;
  process.env.PI_WORKFORCE_JURY = "on";
  process.env.PI_WORKFORCE_GATE = "off";
  const session = "ses-w1-jury";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Add a button to the page." });
  const asksPath = join(project, ".pi", "workforce", "asks", `${session}.i1.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = [
    { ask: "Why did the lantern crash when the batch runs?", status: "open" },
    { ask: "Investigate intermittent 403 errors on the gateway", status: "open" },
  ];
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, "i1");

  await host.emit("turn_end", turnEnd("Context noted."));
  assert.equal(jurorCalls(starts).length, 0, "nothing is judged before the session was asked about a hold");
  await host.emit("turn_end", turnEnd("Plan: Why did the lantern crash when the batch runs? I will check the lantern crash."));
  const workTurn = turnEnd("Checked the lantern crash and fixed it.");
  await host.emit("turn_end", workTurn);
  const calls = jurorCalls(starts);
  assert.equal(calls.length, 1, "the work turn is judged");
  const prompt = calls[calls.length - 1]!.prompt;
  assert.match(prompt, /Why did the lantern crash when the batch runs\?/);
  assert.match(prompt, /kinds: [^\n]*history/);
  assert.match(prompt, /## docket\nsenses: hearing/);
  assert.doesNotMatch(prompt, /## docket\nsenses: [^\n]*touch/,
    "the issue's first-prompt touch sense is not used for this row");
  await host.shutdown();
});

test("the gate uses the worked row's own tags, not only the first prompt's", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t, "w1-gate");
  installAgent(agent, "juror");
  const session = "ses-w1-gate";
  process.env.PI_WORKFORCE_GATE = "on";
  process.env.PI_WORKFORCE_JURY = "off";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Add a button to the page." });
  const asksPath = join(project, ".pi", "workforce", "asks", `${session}.i1.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = [{ ask: "Why did the lantern crash when the batch runs?", status: "open" }];
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, session, "i1");

  await host.emit("turn_end", turnEnd("Context noted."));
  await host.emit("turn_end", turnEnd("Plan: Why did the lantern crash when the batch runs? I will check the lantern crash."));
  const workEvent = turnEnd("Checked the lantern crash and fixed it.");
  const workResult = await host.emit("turn_end", workEvent);
  assert.equal(workResult?.continue, true);
  const gateEntry = customEntries(workResult, workEvent).find((entry: any) =>
    entry.customType === "workforce-gate-correction");
  assert.ok(gateEntry, "the row's hearing tag opens the gate even though the first prompt was work/touch");
  assert.match(gateEntry.content, /tagged [^\n]*history/);
  assert.match(gateEntry.content, /hearing \(/);
  await host.shutdown();
});
