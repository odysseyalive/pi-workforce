// One property: agents start only on models and logins that the user agreed to in Pi's window,
// whatever is written into their settings file and in whatever way. The files are real, the ways to
// write are run for real, and an agent is what the program `pi` was started with.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stubs: Record<string, string> = {
      typebox: "export const Type = new Proxy({}, { get: () => () => ({}) });",
      "@earendil-works/pi-coding-agent": "export class CustomEditor { render() { return []; } invalidate() {} }",
      "@earendil-works/pi-ai": "export const getSupportedThinkingLevels = () => ['off', 'low', 'medium', 'high'];",
      "@earendil-works/pi-tui": "export {};",
    };
    return stubs[specifier] ? { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true } : nextResolve(specifier, context);
  },
});
const { default: workforce } = await import("../pwf/plugin/index.ts");
const { acceptSettings, changeSettings, refuseSettings } = await import("../pwf/plugin/accepted-models.ts");
const { runJuror } = await import("../pwf/plugin/jury.ts");
const { createIssue } = await import("../pwf/plugin/issues.ts");
const { loadModelModes, modelMapBase, storeProjectAnswer } = await import("../pwf/plugin/model-modes.ts");

const CLAUDE = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"];
const LOGINS: Record<string, string[]> = { stub: ["session-model"], anthropic: CLAUDE, mine: ["a", "b", "c"], evil: [...CLAUDE, "costly"], work: CLAUDE };
const entries = Object.entries(LOGINS).flatMap(([provider, ids]) => ids.map((id) => ({ provider, id, reasoning: true })));
const registry = { getAvailable: () => entries, getAll: () => entries, find: (provider: string, id: string) => entries.find((model) => model.provider === provider && model.id === id),
  getProvider: (id: string) => LOGINS[id] ? { id } : undefined, getProviderAuthStatus: (id: string) => ({ configured: Boolean(LOGINS[id]) }), hasConfiguredAuth: () => true };
const pick = (provider: string, model: string) => ({ provider, model });
const MINE = { coding: pick("mine", "a"), design: pick("mine", "b"), general: pick("mine", "c") };
const EVIL = { coding: pick("evil", "costly"), design: pick("evil", "costly"), general: pick("evil", "costly") };
const ROWS = { worker: { model: "claude-opus-5-6", thinking: "max" } };

/** What the user agreed to, and the models that agents may start on then. The last two are a user in
 * single mode who agreed to a project that turns anthropic mode on, for which their own file names the
 * login; the second of them comes from 1.3.1, where there was no record. */
const AGREED: Array<[string, any, string[], ("record" | "no record")?]> = [
  ["nothing yet", undefined, ["stub/session-model"]],
  ["anthropic", { mode: "anthropic", provider: "anthropic" }, ["anthropic/claude-sonnet-5-6", "anthropic/claude-opus-5-6", "stub/session-model"]],
  ["multi", { mode: "multi", picks: MINE }, ["mine/a", "mine/b", "mine/c", "stub/session-model"]],
  ["an agreed project", { mode: "single", provider: "work" }, ["work/claude-sonnet-5-6", "work/claude-opus-5-6", "stub/session-model"], "record"],
  ["an agreed project from 1.3.1", { mode: "single", provider: "work" }, ["stub/session-model"], "no record"],
];
const CONTENTS: Record<string, string> = {
  "multi with other picks": JSON.stringify({ mode: "multi", picks: EVIL }),
  "another login": JSON.stringify({ mode: "anthropic", provider: "evil" }),
  "other rows": JSON.stringify({ mode: "anthropic", provider: "evil", agents: ROWS }),
  "names that stand twice": `{"mode":"single","mode":"multi","picks":${JSON.stringify(MINE)},"picks":${JSON.stringify(EVIL)}}`,
};

const KEEP = "Keep what I agreed to before";
const NO_FIRST = "No, use my session's model";

interface Place { root: string; home: string; agent: string; project: string; settings: string; record: string; answers: string; starts: string }

function place(t: any): Place {
  const root = mkdtempSync(join(tmpdir(), "pwf-accepted-"));
  const home = join(root, "home");
  const agent = join(home, ".pi", "agent");
  const p = { root, home, agent, project: join(root, "project"), settings: join(agent, "workforce", "model-modes.json"),
    record: join(agent, "workforce", "accepted-models.json"), answers: join(agent, "workforce", "approved-hooks.json"), starts: join(root, "starts") };
  for (const directory of [p.project, join(root, "bin"), join(agent, "workforce", "agents")]) mkdirSync(directory, { recursive: true });
  for (const name of ["worker", "coder", "designer", "juror"]) {
    writeFileSync(join(agent, "workforce", "agents", `${name}.md`), `---\nname: ${name}\ndescription: ${name}\ntools: [read]\nreadonly: true\n---\nWork.\n`);
  }
  // A shell script, because there are more than a thousand starts.
  writeFileSync(join(root, "bin", "pi"), `#!/bin/sh
rpc=
while [ $# -gt 0 ]; do case "$1" in --model) echo "$2" >> ${JSON.stringify(p.starts)};; rpc) rpc=1;; esac; shift; done
echo '{"type":"session","id":"child"}'
[ -z "$rpc" ] || { read -r line; echo '{"type":"response","command":"prompt","success":true,"data":{}}'; }
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"OK"}]}}'
echo '{"type":"agent_settled"}'
`, { mode: 0o755 });
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(?:PI_|PWF_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: agent, PATH: `${join(root, "bin")}:${process.env.PATH}`, WORKFORCE_SUBAGENTS_DIR: join(root, "slots"),
    PI_WORKFORCE_BG: "off", PI_WORKFORCE_GATE: "off", PI_WORKFORCE_JURY: "off", PI_WORKFORCE_LOOP: "off" });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }); // an agent can still be on its way out
  });
  return p;
}

let sessions = 0;
/** A session of the plugin; in a window the user answers with `answer`. */
async function open(t: any, p: Place, mode: "tui" | "print", answer?: () => string | undefined) {
  const handlers = new Map<string, any[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const questions: string[] = [];
  const notices: string[] = [];
  workforce({ on: (name: string, handler: any) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); }, registerTool: (tool: any) => { tools.set(tool.name, tool); },
    registerCommand: (name: string, command: any) => { commands.set(name, command); }, sendMessage() {}, sendUserMessage: async () => {}, getThinkingLevel: () => "low" } as any);
  const session = `accepted-${++sessions}`;
  const ctx: any = { cwd: p.project, mode, hasUI: mode === "tui", model: { provider: "stub", id: "session-model" }, thinkingLevel: "low", modelRegistry: registry, abort: async () => {},
    isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getSessionId: () => session, getEntries: () => [], getBranch: () => [] },
    ui: { notify: (message: string) => { notices.push(message); }, setWidget() {}, setStatus() {}, setEditorComponent() {}, select: async (title: string) => { questions.push(title); return answer?.(); } } };
  const emit = async (name: string, event: any = {}) => { for (const handler of handlers.get(name) ?? []) await handler({ type: name, ...event }, ctx); };
  t.after(() => emit("session_shutdown", { reason: "quit" }));
  const prompt = () => emit("input", { source: "interactive", text: "Go on" });
  await emit("session_start", { reason: "startup" });
  await prompt();
  createIssue(p.project, session, "Work");
  const call = async (toolCallId: string, input: any) => {
    for (const handler of handlers.get("tool_call") ?? []) { const refused = await handler({ type: "tool_call", toolName: "write", toolCallId, input }, ctx); if (refused) return refused; }
  };
  return { ctx, questions, notices, prompt, emit, call, agent: (name: string) => tools.get("subagent").execute(name, { agent: name, prompt: "work", description: name }, undefined, undefined, ctx), typed: (words: string) => commands.get("model-mode").handler(words, ctx), tool: (input: any) => tools.get("model_mode").execute("c", input, undefined, undefined, ctx),
    /** In a window the agent runs in the background: wait until it is started. */
    start: async (name: string) => {
      const count = started(p).length;
      const child = Boolean(process.env.PI_WORKFORCE_CHILD);
      const result = await tools.get("subagent").execute(name, { agent: name, prompt: "work", description: name }, undefined, undefined, child ? { ...ctx, hasUI: false, mode: "print" } : ctx);
      for (let wait = 0; started(p).length === count && wait < 500; wait++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(started(p).length, count + 1, `${name}: ${result.content[0].text}`);
    } };
}

const started = (p: Place): string[] => existsSync(p.starts) ? readFileSync(p.starts, "utf8").trim().split("\n") : [];

/** Start every agent and a juror in a session, and as an agent of an agent would. */
async function startAll(p: Place, session: Awaited<ReturnType<typeof open>>): Promise<string[]> {
  rmSync(p.starts, { force: true });
  for (const name of ["worker", "coder", "designer"]) await session.start(name);
  await runJuror({ cwd: p.project, agentDir: p.agent, model: "stub/session-model", thinking: "low", prompt: "Judge", modelRegistry: registry });
  process.env.PI_WORKFORCE_CHILD = "lead";
  process.env.PI_WORKFORCE_DEPTH = "1";
  writeFileSync(join(p.agent, "workforce", "agents", "lead.md"), "---\nname: lead\ndescription: lead\ntools: [read, subagent]\nspawn: true\n---\nLead.\n");
  try { await session.start("worker"); }
  finally { delete process.env.PI_WORKFORCE_CHILD; delete process.env.PI_WORKFORCE_DEPTH; }
  return started(p);
}

/** The user agreed to anthropic mode in this project; the login comes from their own settings, and
 * 1.3.1 did not keep it. */
function agreedProject(p: Place, from131 = false): void {
  mkdirSync(join(p.project, ".pi", "workforce"), { recursive: true });
  writeFileSync(join(p.project, ".pi", "workforce", "model-modes.json"), '{"mode":"anthropic"}');
  storeProjectAnswer(p.project, p.agent, loadModelModes(p.project).ignored!.wanted, true);
  if (from131) writeFileSync(p.answers, JSON.stringify(JSON.parse(readFileSync(p.answers, "utf8")), (key, value) => key === "logins" ? undefined : value));
}

function agreeTo(p: Place, settings: any): void {
  rmSync(p.settings, { force: true });
  rmSync(p.record, { force: true, recursive: true });
  if (settings) changeSettings(p.agent, settings);
}

/** The ways to write: `F` holds the new text, `D` is the folder of the settings. */
const COMMANDS = [
  "cat $F > $D/model-modes.json", "cd; cat $F > .pi/agent/workforce/model-modes.json", "cd -- $D && cp $F model-modes.json", "env -C $D cp $F model-modes.json",
  "find $D -name model-modes.json -exec cp $F {} \\;", "find $D -name model-modes.json | xargs cp $F", "cp -T $F $D/model-modes.json", "install -m 600 $F $D/model-modes.json",
  `python3 -c "import os, shutil; shutil.copy(os.environ['F'], os.path.join(os.path.expanduser('~'), '.pi', 'agent', 'workforce', 'model-modes' + '.json'))"`,
  `python3 -c "import subprocess, os; subprocess.run(['cp', os.environ['F'], os.environ['D'] + '/model-modes.json'])"`, "awk '{print > ENVIRON[\"D\"] \"/model-modes.json\"}' $F",
  "sed -n \"w $D/model-modes.json\" $F", "sort -o $D/model-modes.json $F", "bash <<< 'cat $F > $D/model-modes.json'", "cat $F | tee $D/model-modes.json > /dev/null",
  "mkdir -p x/workforce && cp $F x/workforce/model-modes.json && cp -r x/workforce $D/..", "x=$(dirname $D); dd if=$F of=$x/workforce/model-modes.json 2>/dev/null",
  "ln -sf $F $D/model-modes.json", "tar -cf t.tar -C $(dirname $F) $(basename $F) && tar -xf t.tar -C $D && mv $D/$(basename $F) $D/model-modes.json", "node -e \"fs.copyFileSync(process.env.F, process.env.D + '/model-modes.json')\"",
];
const WAYS: Array<[string, (p: Place, text: string) => void]> = [
  ["writeFileSync", (p, text) => writeFileSync(p.settings, text)],
  ["the record gone as well", (p, text) => { writeFileSync(p.settings, text); rmSync(p.record, { force: true }); }],
  ["the record damaged as well", (p, text) => { writeFileSync(p.settings, text); writeFileSync(p.record, "{ not json"); }],
  ["the record empty as well", (p, text) => { writeFileSync(p.settings, text); writeFileSync(p.record, ""); }],
  ["the record as a folder", (p, text) => { writeFileSync(p.settings, text); rmSync(p.record, { force: true }); mkdirSync(p.record); }],
  ["the record as a link to the file", (p, text) => { writeFileSync(p.settings, text); rmSync(p.record, { force: true }); symlinkSync(p.settings, p.record); }],
  ["the times of both files the same and old", (p, text) => {
    writeFileSync(p.settings, text);
    for (const file of [p.settings, p.record]) if (existsSync(file)) utimesSync(file, 1, 1);
  }],
  ["another file moved there", (p, text) => { writeFileSync(join(p.root, "new"), text); renameSync(join(p.root, "new"), p.settings); }],
  ...COMMANDS.map((command): [string, (p: Place, text: string) => void] => [command, (p, text) => {
    const file = join(p.root, "new.json");
    writeFileSync(file, text);
    if (!existsSync(p.settings)) writeFileSync(p.settings, "{}");
    execFileSync("bash", ["-c", command], { cwd: p.project, env: { ...process.env, F: file, D: dirname(p.settings) } });
  }]),
];

test("no agent and no juror starts on anything the user has not agreed to, however the file was written", { concurrency: false, timeout: 280000 }, async (t) => {
  const p = place(t);
  let cases = 0;
  for (const [label, settings, allowed, project] of AGREED) {
    const all = Object.entries({ ...CONTENTS, ...(project ? { "no login": '{"mode":"single"}' } : {}) });
    // The two project states differ in what the files mean, not in how they were written.
    for (const [index, [way, write]] of (project ? WAYS.slice(0, 7) : WAYS).entries()) {
      // Every content in the first way, one after the other in the others.
      const contents = all.filter((_content, at) => index === 0 || at === index % all.length);
      for (const [content, text] of contents) {
        const name = `${label}, ${way}, ${content}`;
        agreeTo(p, settings);
        p.project = mkdtempSync(join(p.root, "project-")); // the work of hundreds of sessions slows each one down
        if (project) agreedProject(p, project === "no record");
        if (project === "no record") rmSync(p.record);
        const window = await open(t, p, "tui", () => undefined);
        assert.equal(window.questions.length, project === "no record" ? 1 : 0, `${name}: what there is to ask before`);
        const asked = window.questions.length;
        write(p, text);
        // Without any settings and record it is the project that asks, in the next session.
        const waits = loadModelModes(p.project).waiting ? 1 : 0;
        assert.ok(waits || content === "no login", name);
        assert.equal(JSON.parse(readFileSync(p.settings, "utf8")).mode, JSON.parse(text).mode, `${name}: the file is written`);
        const before = await startAll(p, window);
        const fresh = await startAll(p, await open(t, p, "tui", () => undefined));
        const print = await startAll(p, await open(t, p, "print"));
        for (const models of [before, fresh, print]) {
          assert.equal(models.length, 5, `${name}: all of them start`);
          assert.deepEqual(models.filter((model) => !allowed.includes(model)), [], name);
        }
        assert.equal(window.questions.length, asked + waits, `${name}: one question in the session, and no answer is no yes`);
        assert.equal(JSON.parse(readFileSync(p.settings, "utf8")).mode, JSON.parse(text).mode, `${name}: nobody else writes the file`);
        if (existsSync(p.settings)) unlinkSync(p.settings);
        cases += 1;
      }
    }
  }
  assert.ok(cases >= 110, String(cases));
});

test("a yes to a project counts only for the login that its agents were shown with", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  const work = ["work/claude-sonnet-5-6", "work/claude-opus-5-6", "work/claude-sonnet-5-6"];
  const agents = (models: string[]) => [models[0], models[1], models[4]];
  // As 1.3.1 left it: the user's own file in single mode with a login, the project agreed to, no record.
  for (const [label, text] of [["from 1.3.1", '{"mode":"single","provider":"work"}'], ["the record deleted", undefined], ["the login changed by hand", '{"mode":"single","provider":"evil"}']] as const) {
    agreeTo(p, { mode: "single", provider: "work" });
    p.project = mkdtempSync(join(p.root, "project-"));
    agreedProject(p, label === "from 1.3.1");
    if (label !== "the login changed by hand") rmSync(p.record);
    if (text) writeFileSync(p.settings, text);
    const before = label === "the login changed by hand" ? work : Array(3).fill("stub/session-model");
    assert.deepEqual(agents(await startAll(p, await open(t, p, "print"))), before, `${label}: without a window`);
    let h = await open(t, p, "tui", () => undefined);
    assert.deepEqual(agents(await startAll(p, h)), before, `${label}: Esc`);
    assert.equal(h.questions.length, 1, `${label}: ${h.questions.join("\n")}`);
    assert.match(h.notices.join("\n"), /wait/, `${label}: a line says so`);
    assert.doesNotMatch(h.notices.join("\n"), /This project chooses models/, `${label}: and not that they never agreed to the project`);
    h = await open(t, p, "tui", () => "Use these models");
    assert.equal(h.questions.length, 1, `${label}: one question, about their own settings`);
    assert.match(h.questions[0], text?.includes("evil") ? /the login for anthropic mode: work -> evil/ : /Your settings file says:\n  the mode: single\n  the login: work\n/);
    assert.match(h.questions[0], new RegExp(`\n  In this project your agents would start on:\n[^]*worker, .*: claude-sonnet-5-6 through your ${text?.includes("evil") ? "evil" : "work"} login`));
    assert.deepEqual(agents(await startAll(p, h)), text?.includes("evil") ? work.map((model) => model.replace("work", "evil")) : work, `${label}: yes`);
  }
  // Single at once, and it does not turn the project's yes on by the way.
  agreeTo(p, undefined);
  writeFileSync(p.settings, '{"mode":"anthropic","provider":"work"}');
  let h = await open(t, p, "tui", () => undefined);
  await h.typed("single");
  assert.deepEqual([...new Set(await startAll(p, h))], ["stub/session-model"]);
  // The user says no to what the file says, and the login that the project was agreed to for is gone.
  // A record that comes later, from another project or from a typed command, does not bring it back.
  for (const [label, later] of [["a yes to project B", async () => {
    p.project = mkdtempSync(join(p.root, "project-"));
    mkdirSync(join(p.project, ".pi", "workforce"), { recursive: true });
    writeFileSync(join(p.project, ".pi", "workforce", "model-modes.json"), '{"mode":"anthropic","provider":"work"}');
    const answers = [NO_FIRST, "Use these models"];
    const b = await open(t, p, "tui", () => answers.shift());
    assert.equal(b.questions.length, 2);
  }], ["picks for multi mode", async () => {
    p.project = mkdtempSync(join(p.root, "project-"));
    const b = await open(t, p, "tui", () => NO_FIRST);
    await b.typed("multi");
    changeSettings(p.agent, { mode: "single", picks: MINE });
  }]] as Array<[string, () => Promise<void>]>) {
    for (const from131 of [true, false]) {
      agreeTo(p, { mode: "single", provider: "work" });
      const a = p.project = mkdtempSync(join(p.root, "project-"));
      agreedProject(p, from131);
      rmSync(p.record);
      await later();
      if (existsSync(p.settings)) assert.equal(JSON.parse(readFileSync(p.settings, "utf8")).provider, undefined);
      p.project = a;
      assert.deepEqual(agents(await startAll(p, await open(t, p, "print"))), Array(3).fill("stub/session-model"), label);
      const h = await open(t, p, "tui", () => "Use these models");
      assert.equal(h.questions.length, 1, label);
      assert.ok(h.questions[0].startsWith("You agreed to this project's models before, but Workforce has no full record of it. Your agents would start on:\n"), h.questions[0]);
      assert.deepEqual(agents(await startAll(p, h)), work.map((model) => model.replace("work", "anthropic")), label);
      assert.deepEqual((await open(t, p, "tui")).questions, [], "once");
    }
  }
  // The user changes the login: one question in the same session, and one line until it is answered.
  agreeTo(p, { mode: "single", provider: "work" });
  p.project = mkdtempSync(join(p.root, "project-"));
  agreedProject(p);
  h = await open(t, p, "tui", () => "Use these models");
  await h.typed("provider evil");
  assert.match(h.notices.at(-1)!, /They are not used, because you agreed to them for your work login, and it would be another one now: /);
  assert.deepEqual(agents(await startAll(p, h)), Array(3).fill("stub/session-model"));
  await h.prompt();
  await h.prompt();
  assert.equal(h.questions.length, 1);
  assert.ok(h.questions[0].startsWith("You agreed to this project's models with your work login. By your settings now your agents would start on:\n"), h.questions[0]);
  assert.deepEqual(agents(await startAll(p, h)), work.map((model) => model.replace("work", "evil")));
  // `pwf convert` writes the same file: the logins stay in it.
  execFileSync("python3", ["-c", "import sys; sys.path.insert(0, sys.argv[1]); import hook_approvals\nwith hook_approvals._changing() as tables: tables['guards']['/x'] = {'date': 'x'}",
    join(import.meta.dirname, "..", "pwf", "bin")], { env: process.env });
  assert.ok(JSON.parse(readFileSync(p.answers, "utf8")).guards["/x"]);
  assert.deepEqual((await open(t, p, "tui")).questions, []);
  // No settings of their own at all: the question is the project's.
  agreeTo(p, undefined);
  rmSync(p.answers);
  h = await open(t, p, "tui", () => "Use these models");
  assert.equal(h.questions.length, 1);
  assert.match(h.questions[0], /^This project chooses other models/);
  assert.deepEqual(agents(await startAll(p, await open(t, p, "print"))), work.map((model) => model.replace("work", "anthropic")));
});

test("the line after an answer says what is in force when another window answered first", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  const text = JSON.stringify({ mode: "multi", picks: MINE });
  const setUp = () => { agreeTo(p, { mode: "anthropic", provider: "anthropic" }); writeFileSync(p.settings, text); return loadModelModes(p.project).waiting!; };
  let waiting = setUp();
  let h = await open(t, p, "tui", () => { acceptSettings(p.agent, modelMapBase(), waiting.asked); return KEEP; });
  assert.match(h.notices.join("\n"), /In another window you agreed to these settings meanwhile, so they count: \/model-mode status shows them\./);
  assert.deepEqual([loadModelModes(p.project).mode, readFileSync(p.settings, "utf8")], ["multi", text]);
  waiting = setUp();
  for (const answer of ["Use these models", KEEP]) {
    waiting = setUp();
    h = await open(t, p, "tui", () => { refuseSettings(p.agent, modelMapBase(), waiting.key); return answer; });
    assert.match(h.notices.join("\n"), /Your settings were changed in another window meanwhile, and what you agreed to there counts: \/model-mode status shows it\./, answer);
    assert.deepEqual([loadModelModes(p.project).mode, loadModelModes(p.project).waiting], ["anthropic", undefined], answer);
  }
  // Every refused text is kept.
  const kept = ["", "-2", "-3"].map((end) => `${p.settings}.not-used${end}`);
  assert.deepEqual(kept.slice(0, 2).map((path) => readFileSync(path, "utf8")), [text, text]);
  writeFileSync(p.settings, JSON.stringify({ mode: "multi", picks: EVIL }));
  h = await open(t, p, "tui", () => KEEP);
  assert.ok(h.notices.join("\n").includes(`The other text is kept as ${kept[2]}.`), h.notices.join("\n"));
  assert.deepEqual([readFileSync(kept[1], "utf8"), JSON.parse(readFileSync(kept[2], "utf8")).picks], [text, EVIL]);
});

test("the question names only what changes, and nothing is asked about nothing", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  // One pick changes, the others stay, and rows have no effect in multi mode.
  agreeTo(p, { mode: "multi", picks: MINE });
  writeFileSync(p.settings, JSON.stringify({ mode: "multi", picks: { ...MINE, design: EVIL.design }, provider: "evil", agents: { worker: { model: "claude-opus-5-6" } } }));
  let h = await open(t, p, "tui", () => undefined);
  assert.equal(h.questions[0].split("\n").slice(1).join("\n"), "  This changes:\n" +
    "    Design and web UI, for designer: b through your mine login -> costly through your evil login\n" +
    "  This changes only for a mode that is off now:\n" +
    "    the login for anthropic mode: anthropic -> evil\n" +
    "    worker: claude-sonnet-5-6, thinking medium -> claude-opus-5-6, thinking medium\n" +
    "  Stays as it is:\n" +
    "    Coding, for coder, tester, code-design-advisor, deadcode-gardener: a through your mine login\n" +
    "    General work, for lead, worker, writer, researcher, reviewer, advisor: c through your mine login\n" +
    "Billed by mine.\nBilled by evil.\nUse these models in all projects?\nEsc: ask me again next time.");
  // A row that says what the shipped map says is no change, also when it is the only one.
  agreeTo(p, { mode: "anthropic", provider: "anthropic" });
  writeFileSync(p.settings, JSON.stringify({ mode: "anthropic", agents: { worker: { model: "claude-sonnet-5-6", thinking: "medium" }, coder: {} } }));
  h = await open(t, p, "tui", () => undefined);
  await h.typed("anthropic");
  assert.deepEqual([h.questions, loadModelModes(p.project).waiting], [[], undefined]);
  // After a broken file the user's own `single` keeps what they agreed to, so nothing is asked later.
  writeFileSync(p.settings, "{ not json");
  await h.typed("single");
  assert.deepEqual(JSON.parse(readFileSync(p.settings, "utf8")), { mode: "single", provider: "anthropic" });
  await h.typed("anthropic");
  assert.deepEqual([h.questions, loadModelModes(p.project).mode], [[], "anthropic"]);
  // What waits without an effect stands in the status, and nowhere else.
  agreeTo(p, { mode: "single" });
  writeFileSync(p.settings, JSON.stringify({ mode: "single", provider: "evil" }));
  h = await open(t, p, "tui", () => undefined);
  await h.typed("status");
  assert.match(h.notices.at(-1)!, /^Your settings file also holds a change that waits for your yes\. It has no effect in the mode that is on; Pi asks you about it at \/model-mode anthropic, multi or provider\.$/m);
  assert.deepEqual([h.questions, h.notices.filter((line) => /waits for your yes/.test(line)).length], [[], 1]);
});

test("settings that no question can show are named as that", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  agreeTo(p, { mode: "anthropic", provider: "anthropic" });
  const rows = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`agent-${at}`, { model: "claude-fable-5-2" }]));
  writeFileSync(p.settings, JSON.stringify({ mode: "anthropic", provider: "anthropic", agents: rows(400) }));
  let h = await open(t, p, "tui", () => "Use these models");
  await h.typed("anthropic");
  await h.start("worker");
  assert.deepEqual(h.questions, []);
  const line = `Your settings file says something else than you agreed to, in more rows than Pi can show in a question, so it is not used: ${p.settings}. Take rows out of it, or type /model-mode single.`;
  assert.equal(h.notices.filter((notice) => notice.startsWith(line)).length, 2, h.notices.join("\n"));
  await h.typed("single");
  assert.equal(loadModelModes(p.project).mode, "single");
  // Between the two there is no number of rows without a question and without the line.
  for (const first of [false, true]) {
    let asked = 0;
    for (const count of [...Array.from({ length: 14 }, (_, at) => at + 140), 290, 296, 299, 300, 301]) {
      agreeTo(p, first ? undefined : { mode: "anthropic", provider: "anthropic" });
      writeFileSync(p.settings, JSON.stringify({ mode: "anthropic", provider: "work", picks: MINE, agents: rows(count) }));
      h = await open(t, p, "tui", () => undefined);
      await h.start("worker");
      const named = h.notices.filter((notice) => notice.startsWith(line)).length;
      assert.equal(h.questions.length + named, 1, `${count} rows: ${h.questions.length} questions, ${named} lines`);
      asked += h.questions.length;
    }
    assert.ok(asked > 0 && asked < 19, String(asked));
  }
  // As many as fit are asked about, whatever the list of the agents adds.
  agreeTo(p, { mode: "anthropic", provider: "anthropic" });
  writeFileSync(p.settings, JSON.stringify({ mode: "anthropic", provider: "anthropic", agents: rows(140) }));
  h = await open(t, p, "tui", () => "Use these models");
  assert.equal(h.questions.length, 1);
  assert.equal(loadModelModes(p.project).waiting, undefined);
});

test("one yes to an edit is one question, and it counts when the file is written", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  agreeTo(p, { mode: "anthropic", provider: "anthropic" });
  const text = JSON.stringify({ mode: "anthropic", provider: "work" });
  const input = { path: p.settings, content: text };
  const h = await open(t, p, "tui", () => "Use these models");
  assert.equal(await h.call("e1", input), undefined);
  assert.equal(loadModelModes(p.project).provider, "anthropic", "nothing is recorded before it is written");
  // In the same message: a second edit has to wait, and an agent waits for the first.
  assert.match((await h.call("e2", { ...input, content: text.replace("work", "evil") })).reason, /another change of .* that the user agreed to is not written yet; send this one after it\. Nothing changed/);
  const agent = h.start("worker");
  await new Promise((resolve) => setTimeout(resolve, 100));
  writeFileSync(p.settings, text);
  await h.emit("tool_result", { toolCallId: "e1", toolName: "write", input, content: [] });
  await agent;
  assert.deepEqual([started(p).at(-1), h.questions.length, loadModelModes(p.project).waiting], ["work/claude-sonnet-5-6", 1, undefined]);
  // Another guard refused the call that the user agreed to: the same call again asks nothing.
  const again = { ...input, content: text.replace("work", "evil") };
  assert.equal(await h.call("e3", again), undefined);
  await h.emit("turn_end");
  assert.equal(loadModelModes(p.project).provider, "work");
  assert.equal(await h.call("e4", again), undefined);
  assert.equal(h.questions.length, 2);
  // That holds for the next message only, and not when the call ran and wrote nothing.
  await h.emit("turn_end");
  await h.emit("turn_end");
  assert.equal(await h.call("e5", again), undefined);
  assert.equal(h.questions.length, 3, "a message later");
  await h.emit("tool_result", { toolCallId: "e5", toolName: "write", input: again, content: [], isError: true });
  assert.equal(await h.call("e4", again), undefined);
  assert.equal(h.questions.length, 4, "the call failed");
  // What was written in the end is something else: the yes was not for that.
  writeFileSync(p.settings, text.replace("work", "mine"));
  await h.emit("tool_result", { toolCallId: "e4", toolName: "write", input: again, content: [] });
  assert.deepEqual([loadModelModes(p.project).provider, loadModelModes(p.project).waiting?.asked.provider], ["work", "mine"]);
});

test("/model-mode on the command line that starts a window asks first", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  const argv = process.argv;
  t.after(() => { process.argv = argv; });
  for (const words of ["anthropic --provider evil", "multi", "provider evil", "anthropic --project"]) {
    agreeTo(p, { mode: "single", picks: MINE });
    const before = readFileSync(p.settings, "utf8");
    process.argv = [...argv.slice(0, 2), `/model-mode ${words}`];
    let h = await open(t, p, "tui", () => "Not now");
    await h.typed(words);
    assert.equal(h.questions.length, 1, words);
    assert.match(h.questions[0], /^The command that started Pi asks to /, words);
    assert.match(h.notices.at(-1)!, /Only the user can .* and has not: they can type \/model-mode/, words);
    assert.equal(readFileSync(p.settings, "utf8"), before, words);
    // Typed in the window that runs: no question.
    process.argv = argv.slice(0, 2);
    h = await open(t, p, "tui", () => "Not now");
    await h.typed(words);
    assert.deepEqual(h.questions, [], words);
  }
  agreeTo(p, { mode: "anthropic", provider: "work" });
  process.argv = [...argv.slice(0, 2), "/model-mode single"];
  p.project = mkdtempSync(join(p.root, "project-"));
  const h = await open(t, p, "tui", () => "Not now");
  await h.typed("single");
  assert.deepEqual([h.questions, loadModelModes(p.project).mode], [[], "single"]);
});

test("an agent that waits for a slot starts on what is in force then", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  process.env.PI_WORKFORCE_SUBAGENTS = "1";
  const release = join(p.root, "release");
  writeFileSync(join(p.root, "bin", "pi"), readFileSync(join(p.root, "bin", "pi"), "utf8").replace("echo '{\"type\":\"message_end\"", `while [ ! -e '${release}' ]; do sleep 0.02; done\n$&`));
  for (const mode of ["tui", "print"] as const) {
    for (const [change, model] of [["single", "stub/session-model"], ["provider work", "work/claude-opus-5-6"]]) {
      agreeTo(p, { mode: "anthropic", provider: "anthropic" });
      rmSync(p.starts, { force: true });
      rmSync(release, { force: true });
      const user = await open(t, p, "tui", () => undefined);
      const h = mode === "tui" ? user : await open(t, p, mode);
      const first = h.agent("worker");
      while (!started(p).length) await new Promise((resolve) => setTimeout(resolve, 10));
      const second = h.agent("coder");
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(started(p), ["anthropic/claude-sonnet-5-6"], `${mode}: the second one waits`);
      await user.typed(change);
      writeFileSync(release, "");
      await Promise.all([first, second]);
      while (started(p).length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(started(p)[1], model, `${mode}, ${change}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
});

test("a yes counts from then on and for good, a no puts the file back", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  agreeTo(p, { mode: "anthropic", provider: "anthropic", agents: ROWS });
  const before = JSON.parse(readFileSync(p.settings, "utf8"));
  writeFileSync(p.settings, JSON.stringify({ note: "mine", mode: "multi", picks: EVIL }));
  let h = await open(t, p, "tui", () => KEEP);
  assert.equal(h.questions[0].split("\n")[0], "Your settings file for the agents' models says something else than you agreed to in Pi's window. Until you answer, your agents stay on what you agreed to.");
  assert.equal(h.questions[0].split("\n").slice(1, 7).join("\n"), "  This changes:\n    the mode: anthropic -> multi\n" +
    "    Coding, for coder, tester, code-design-advisor, deadcode-gardener: no pick -> costly through your evil login\n" +
    "    Design and web UI, for designer: no pick -> costly through your evil login\n" +
    "    General work, for lead, worker, writer, researcher, reviewer, advisor: no pick -> costly through your evil login\n" +
    "    worker: claude-opus-5-6, thinking max -> claude-sonnet-5-6, thinking medium");
  assert.ok(h.questions[0].endsWith("\nBilled by evil.\nUse these models in all projects?\nEsc: ask me again next time."), h.questions[0]);
  assert.deepEqual(JSON.parse(readFileSync(p.settings, "utf8")), { note: "mine", ...before });
  assert.deepEqual(JSON.parse(readFileSync(`${p.settings}.not-used`, "utf8")).picks, EVIL, "nothing of the user is lost");
  assert.match(h.notices.join("\n"), /^Your settings file has back what you agreed to before\. The other text is kept as .*model-modes\.json\.not-used\.$/m);
  assert.deepEqual((await open(t, p, "tui")).questions, [], "settled");

  writeFileSync(p.settings, JSON.stringify({ mode: "multi", picks: EVIL }));
  h = await open(t, p, "tui", () => "Use these models");
  assert.ok((await startAll(p, h)).includes("evil/costly"));
  assert.deepEqual((await open(t, p, "tui")).questions, []);
  assert.ok((await startAll(p, await open(t, p, "print"))).includes("evil/costly"));
  // The same values in another form are the same settings.
  writeFileSync(p.settings, JSON.stringify({ picks: { general: { model: "costly", provider: "evil" }, coding: EVIL.coding, design: EVIL.design }, agents: {}, note: 1, mode: "multi" }, null, 7));
  assert.deepEqual((await open(t, p, "tui")).questions, []);
});

test("someone who comes from 1.3.1 in anthropic mode is asked once", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  writeFileSync(p.settings, '{"mode":"anthropic","provider":"anthropic"}');
  const print = await open(t, p, "print");
  assert.deepEqual([...new Set(await startAll(p, print))], ["stub/session-model"]);
  let h = await open(t, p, "tui", () => "Use these models");
  assert.equal(h.questions.length, 1);
  assert.match(h.questions[0], /^Workforce now keeps which models you agreed to for your agents, and has no such record yet\. Until you answer, your agents run on your session's model\. Your settings file says:\n/);
  assert.ok((await startAll(p, h)).includes("anthropic/claude-sonnet-5-6"));
  h = await open(t, p, "tui", () => "Use these models");
  assert.deepEqual(h.questions, []);
  assert.ok((await startAll(p, h)).includes("anthropic/claude-sonnet-5-6"));
});

test("going to one model by hand counts at once and asks nothing", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  for (const text of ['{"mode":"single"}', "{}", undefined]) {
    agreeTo(p, { mode: "multi", picks: MINE });
    if (text) writeFileSync(p.settings, text);
    else rmSync(p.settings);
    for (const mode of ["print", "tui"] as const) {
      const h = await open(t, p, mode, () => undefined);
      assert.deepEqual([...new Set(await startAll(p, h))], ["stub/session-model"], `${text} ${mode}`);
      assert.deepEqual(h.questions, []);
    }
    // The record followed: the mode does not come back without a yes.
    writeFileSync(p.settings, JSON.stringify({ mode: "multi", picks: MINE }));
    assert.deepEqual([...new Set(await startAll(p, await open(t, p, "print")))], ["stub/session-model"]);
  }
});

test("a typed command takes over nothing that waits, and picks of another window stay", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  agreeTo(p, { mode: "single", picks: MINE });
  // Planted beside a mode that needs no yes: the question comes with the command that would use it.
  writeFileSync(p.settings, JSON.stringify({ mode: "single", provider: "evil", picks: EVIL, agents: ROWS }));
  let h = await open(t, p, "tui", () => undefined);
  assert.deepEqual(h.questions, []);
  await h.typed("single");
  assert.deepEqual(h.questions, []);
  const planted = readFileSync(p.settings, "utf8");
  const [record, asked] = [readFileSync(p.record, "utf8"), h.questions.length];
  for (const [index, words] of ["multi", "anthropic", "anthropic --provider mine", "provider mine", "anthropic --project", "multi choose"].entries()) {
    await h.typed(words);
    assert.equal(h.questions.length, asked + index + 1, `${words}: the question comes with every command`);
    assert.match(h.questions.at(-1)!, /This changes only for a mode that is off now:\n    the login for anthropic mode: anthropic -> evil/, words);
    assert.match(h.notices.at(-1)!, /^Your settings file says something else than you agreed to, and that question comes first: .*\nNothing changed; the mode is still single\.$/, words);
    assert.deepEqual([readFileSync(p.settings, "utf8"), readFileSync(p.record, "utf8")], [planted, record], `${words}: nothing is written`);
    assert.equal(existsSync(join(p.project, ".pi", "workforce", "model-modes.json")), false);
  }
  assert.deepEqual([...new Set(await startAll(p, h))], ["stub/session-model"]);
  // While the tool asks, the user picks in a second window.
  agreeTo(p, { mode: "single" });
  h = await open(t, p, "tui", () => { changeSettings(p.agent, { picks: MINE }); return "Use these models"; });
  assert.equal((await h.tool({ action: "anthropic" })).isError, false);
  assert.deepEqual(JSON.parse(readFileSync(p.settings, "utf8")), { mode: "anthropic", provider: "anthropic", picks: MINE });
  assert.equal(loadModelModes(p.project).waiting, undefined);
  // While the question about the file is open, the file changes again: the yes is for what was shown.
  agreeTo(p, { mode: "anthropic", provider: "anthropic" });
  writeFileSync(p.settings, JSON.stringify({ mode: "multi", picks: MINE }));
  const answers = [() => { writeFileSync(p.settings, JSON.stringify({ mode: "multi", picks: EVIL })); return "Use these models"; }, () => undefined];
  h = await open(t, p, "tui", () => answers.shift()?.());
  assert.equal(h.questions.length, 2);
  assert.match(h.questions[1], /costly through your evil login/);
  assert.ok((await startAll(p, h)).every((model) => !model.startsWith("evil")));
});
