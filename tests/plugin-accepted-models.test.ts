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
const { changeSettings } = await import("../pwf/plugin/accepted-models.ts");
const { runJuror } = await import("../pwf/plugin/jury.ts");
const { createIssue } = await import("../pwf/plugin/issues.ts");
const { loadModelModes } = await import("../pwf/plugin/model-modes.ts");

const CLAUDE = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"];
const LOGINS: Record<string, string[]> = { stub: ["session-model"], anthropic: CLAUDE, mine: ["a", "b", "c"], evil: [...CLAUDE, "costly"] };
const entries = Object.entries(LOGINS).flatMap(([provider, ids]) => ids.map((id) => ({ provider, id, reasoning: true })));
const registry = { getAvailable: () => entries, getAll: () => entries, find: (provider: string, id: string) => entries.find((model) => model.provider === provider && model.id === id),
  getProvider: (id: string) => LOGINS[id] ? { id } : undefined, getProviderAuthStatus: (id: string) => ({ configured: Boolean(LOGINS[id]) }), hasConfiguredAuth: () => true };
const pick = (provider: string, model: string) => ({ provider, model });
const MINE = { coding: pick("mine", "a"), design: pick("mine", "b"), general: pick("mine", "c") };
const EVIL = { coding: pick("evil", "costly"), design: pick("evil", "costly"), general: pick("evil", "costly") };
const ROWS = { worker: { model: "claude-opus-5-6", thinking: "max" } };

/** What the user agreed to, and the models that agents may start on then. */
const AGREED: Array<[string, any, string[]]> = [
  ["nothing yet", undefined, ["stub/session-model"]],
  ["anthropic", { mode: "anthropic", provider: "anthropic" }, ["anthropic/claude-sonnet-5-6", "anthropic/claude-opus-5-6", "stub/session-model"]],
  ["multi", { mode: "multi", picks: MINE }, ["mine/a", "mine/b", "mine/c", "stub/session-model"]],
];
const CONTENTS: Record<string, string> = {
  "multi with other picks": JSON.stringify({ mode: "multi", picks: EVIL }),
  "another login": JSON.stringify({ mode: "anthropic", provider: "evil" }),
  "other rows": JSON.stringify({ mode: "anthropic", provider: "evil", agents: ROWS }),
  "names that stand twice": `{"mode":"single","mode":"multi","picks":${JSON.stringify(MINE)},"picks":${JSON.stringify(EVIL)}}`,
};

interface Place { root: string; home: string; agent: string; project: string; settings: string; record: string; starts: string }

function place(t: any): Place {
  const root = mkdtempSync(join(tmpdir(), "pwf-accepted-"));
  const home = join(root, "home");
  const agent = join(home, ".pi", "agent");
  const p = { root, home, agent, project: join(root, "project"), settings: join(agent, "workforce", "model-modes.json"),
    record: join(agent, "workforce", "accepted-models.json"), starts: join(root, "starts") };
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
    rmSync(root, { recursive: true, force: true });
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
  return { ctx, questions, notices, prompt, typed: (words: string) => commands.get("model-mode").handler(words, ctx), tool: (input: any) => tools.get("model_mode").execute("c", input, undefined, undefined, ctx),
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
  for (const [label, settings, allowed] of AGREED) {
    for (const [index, [way, write]] of WAYS.entries()) {
      // Every content in the first way, one after the other in the others.
      const contents = Object.entries(CONTENTS).filter((_content, at) => index === 0 || at === index % 4);
      for (const [content, text] of contents) {
        const name = `${label}, ${way}, ${content}`;
        agreeTo(p, settings);
        p.project = mkdtempSync(join(p.root, "project-")); // the work of hundreds of sessions slows each one down
        const window = await open(t, p, "tui", () => undefined);
        assert.deepEqual(window.questions, [], `${name}: nothing to ask before`);
        write(p, text);
        assert.equal(JSON.parse(readFileSync(p.settings, "utf8")).mode, JSON.parse(text).mode, `${name}: the file is written`);
        const before = await startAll(p, window);
        const fresh = await startAll(p, await open(t, p, "tui", () => undefined));
        const print = await startAll(p, await open(t, p, "print"));
        for (const models of [before, fresh, print]) {
          assert.equal(models.length, 5, `${name}: all of them start`);
          assert.deepEqual(models.filter((model) => !allowed.includes(model)), [], name);
        }
        assert.equal(window.questions.length, 1, `${name}: one question in the session, and no answer is no yes`);
        assert.equal(JSON.parse(readFileSync(p.settings, "utf8")).mode, JSON.parse(text).mode, `${name}: nobody else writes the file`);
        if (existsSync(p.settings)) unlinkSync(p.settings);
        cases += 1;
      }
    }
  }
  assert.ok(cases >= 90, String(cases));
});

test("a yes counts from then on and for good, a no puts the file back", { concurrency: false, timeout: 60000 }, async (t) => {
  const p = place(t);
  agreeTo(p, { mode: "anthropic", provider: "anthropic", agents: ROWS });
  const before = JSON.parse(readFileSync(p.settings, "utf8"));
  writeFileSync(p.settings, JSON.stringify({ note: "mine", mode: "multi", picks: EVIL }));
  let h = await open(t, p, "tui", () => "Not now");
  assert.equal(h.questions[0].split("\n")[0], "Your settings for the agents' models were changed, and not by you in Pi's window. Until you answer, your agents stay on what you agreed to before. This changes:");
  assert.equal(h.questions[0].split("\n").slice(1, 6).join("\n"), "  the mode: anthropic -> multi\n" +
    "  Coding, for coder, tester, code-design-advisor, deadcode-gardener: no pick -> costly through your evil login\n" +
    "  Design and web UI, for designer: no pick -> costly through your evil login\n" +
    "  General work, for lead, worker, writer, researcher, reviewer, advisor: no pick -> costly through your evil login\n" +
    "  worker: claude-opus-5-6, thinking max -> claude-sonnet-5-6, thinking medium");
  assert.ok(h.questions[0].endsWith("\nBilled by evil.\nUse these models in all projects?"), h.questions[0]);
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
  assert.match(h.questions[0], /^Workforce now keeps which models you agreed to for your agents, and you have not agreed to any yet\. Until you do, your agents run on your session's model\. Your settings file says:\n/);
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
  for (const words of ["multi", "anthropic"]) {
    await h.typed(words);
    assert.match(h.questions.at(-1)!, /anthropic -> evil/, words);
    const models = await startAll(p, h);
    assert.deepEqual(models.filter((model) => model.startsWith("evil")), [], words);
    assert.ok(models.includes(words === "multi" ? "mine/c" : "anthropic/claude-sonnet-5-6"), words);
  }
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
