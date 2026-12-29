// Every state in which the user's yes to models can be, against three rules:
// 1. an agent and a juror start on what a question that got a yes showed for them, or on the session's model;
// 2. a text that says what the agents run on is true at that moment;
// 3. nothing is asked again after an answer.
// Left out: an answer to a project that no question was asked about (counted at the end), and a login
// that loses a model after the yes, where COMMANDS.md names the exception.
// It runs on the functions behind the questions and the starts, with real files. What the user types
// is in plugin-accepted-models.test.ts, and so are the ways to write the files.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stubs: Record<string, string> = {
      typebox: "export const Type = new Proxy({}, { get: () => () => ({}) });",
      "@earendil-works/pi-ai": "export const getSupportedThinkingLevels = () => ['off', 'low', 'medium', 'high', 'max'];",
    };
    return stubs[specifier] ? { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true } : nextResolve(specifier, context);
  },
});
const { askModelChoice, askOwnSettings } = await import("../pwf/plugin/model-consent.ts");
const { loadModelModes, projectChoiceLine, renderModelModeStatus, resolveAgentModelChoiceWithRegistry, setModelMode, waitingLine } = await import("../pwf/plugin/model-modes.ts");
const { discoverAgents } = await import("../pwf/plugin/agents.ts");

const SESSION = "stub/session-model";
const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
const FABLE = "claude-fable-5-2";
const NAMES = ["coder", "worker", "designer", "advisor", "hired", "juror"];

/** `mine` is the login that the user chose; without Opus their coder goes to the anthropic login. */
function registryOf(complete: boolean): any {
  const all = [OPUS, SONNET, FABLE];
  const logins: Record<string, string[]> = { stub: ["session-model"], anthropic: all, mine: complete ? all : [SONNET, FABLE], evil: all, own: all };
  const entries = Object.entries(logins).flatMap(([provider, ids]) => ids.map((id) => ({ provider, id, reasoning: true })));
  return { getAvailable: () => entries, getAll: () => entries, find: (provider: string, id: string) => entries.find((model) => model.provider === provider && model.id === id),
    getProvider: (id: string) => logins[id] ? { id } : undefined, getProviderAuthStatus: (id: string) => ({ configured: Boolean(logins[id]) }), hasConfiguredAuth: () => true };
}

const picks = (provider: string) => ({ coding: { provider, model: SONNET }, design: { provider, model: FABLE }, general: { provider, model: SONNET } });
const LOGIN = { mode: "single", provider: "mine" };
const ROWS = { mode: "single", agents: { coder: { model: SONNET } } };
const ANTHROPIC = { mode: "anthropic", provider: "mine" };
const MULTI = { mode: "multi", picks: picks("mine") };
/** What the user agreed to for all projects, and what their file says now. */
const FILES: Array<[string, any, any]> = [
  ["empty", {}, {}], ["a login only", LOGIN, LOGIN], ["rows only", ROWS, ROWS], ["anthropic", ANTHROPIC, ANTHROPIC], ["multi", MULTI, MULTI],
  ["changed by hand: rows where there was nothing", {}, ROWS], ["changed by hand: another login", LOGIN, { ...LOGIN, provider: "evil" }],
  ["changed by hand: another row", ROWS, { ...ROWS, agents: { coder: { model: FABLE }, worker: { model: OPUS } } }],
  ["changed by hand: emptied", ROWS, {}], ["changed by hand: anthropic, another login", ANTHROPIC, { ...ANTHROPIC, provider: "evil" }],
  ["changed by hand: other picks", MULTI, { ...MULTI, picks: { ...picks("mine"), design: { provider: "evil", model: OPUS } } }],
  ["changed by hand: to single", ANTHROPIC, LOGIN], ["changed by hand: to anthropic", LOGIN, ANTHROPIC],
];
const PROJECTS: Array<[string, any]> = [
  ["without models", undefined], ["anthropic", { mode: "anthropic" }], ["its own login", { mode: "anthropic", provider: "own" }],
  ["multi", { mode: "multi" }], ["single", { mode: "single" }], ["rows", { agents: { worker: { model: OPUS } } }],
];
type Answer = "Esc" | "no" | "yes";
type Starts = Record<string, string>;

/** What a question shows: the model for each agent that it names. */
function shownIn(text: string): Starts {
  const starts: Starts = {};
  for (const line of text.split("\n")) {
    const [, names, model, login] = /^\s*(?:[A-Z][\w ]*, for )?([\w*, -]+): (?:.* -> )?(\S+|your session's model \(\S+\)) through your (\S+) login/.exec(line) ?? [];
    if (!names) continue;
    const list = names === "every agent" ? NAMES : names.split(", ").flatMap((name) => name === "every other agent" ? NAMES.filter((other) => !text.includes(other)) : name);
    for (const name of list) starts[name] = model.startsWith("your session") ? SESSION : `${login}/${model}`;
  }
  return starts;
}

test("every state of the user's yes keeps the three rules", { concurrency: false, timeout: 280000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pwf-consent-table-"));
  const [agent, project, bare, other] = ["agent", "project", "bare", "other"].map((name) => join(root, name));
  const file = (name: string): string => join(agent, "workforce", name);
  const choices = join(project, ".pi", "workforce", "model-modes.json");
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(?:PI_|PWF_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME: root, PI_CODING_AGENT_DIR: agent });
  for (const directory of [join(agent, "workforce", "agents"), join(choices, ".."), bare]) mkdirSync(directory, { recursive: true });
  for (const name of NAMES) writeFileSync(join(agent, "workforce", "agents", `${name}.md`), `---\nname: ${name}\ndescription: ${name}\ntools: [read]\nreadonly: true\n---\nWork.\n`);
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  // Another project, in which the user can answer first.
  mkdirSync(join(other, ".pi", "workforce"), { recursive: true });
  writeFileSync(join(other, ".pi", "workforce", "model-modes.json"), JSON.stringify({ mode: "anthropic", provider: "own" }));
  const agents = discoverAgents(project, []);
  const put = (path: string, value: any): void => value === undefined ? rmSync(path, { force: true }) : writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));

  const found = new Map<string, string[]>();
  let label = "";
  const report = (rule: string, detail: string): void => { found.set(rule, [...(found.get(rule) ?? []), `${label}: ${detail}`]); };
  let registry: any;
  let sessions = 0;
  const startsIn = async (cwd: string): Promise<Starts> => {
    const resolution = loadModelModes(cwd);
    return Object.fromEntries(await Promise.all(NAMES.map(async (name) =>
      [name, (await resolveAgentModelChoiceWithRegistry(resolution, name, SESSION, "low", registry)).model])));
  };
  const isSession = (starts: Starts): boolean => Object.values(starts).every((model) => model === SESSION);

  /** Rule 2 for one text. */
  const isTrue = async (text: string, starts: Starts, cwd = project): Promise<void> => {
    const say = (what: string): void => report(`2: ${what}`, `${text.split("\n")[0]} | ${JSON.stringify(starts)}`);
    if (/agents run on your session's model|Agents use the session's model/.test(text) && !isSession(starts)) say("not the session's model");
    if (/your agents run as your own settings say/.test(text) && JSON.stringify(starts) !== JSON.stringify(await startsIn(bare))) say("not the user's own settings");
    const mode = /agents run in (\w+) mode/.exec(text)?.[1];
    if (mode && loadModelModes(cwd).mode !== mode) say("another mode");
    for (const [, name, model] of text.slice(text.lastIndexOf("\nAgents:\n")).matchAll(/^- (\w+): ([^\s;]+).*, thinking/gm)) if (text.startsWith("Agents use") && NAMES.includes(name) && starts[name] !== model) say("status names another model");
  };

  /** One session in the window; `answers` are used one after the other, Esc when there is none left. */
  const session = async (allowed: Record<string, Set<string>>, given: Map<string, Answer>, answers: Answer[], cwd = project): Promise<{ asked: number; expected: Starts }> => {
    let pending: string[] = [];
    let asked = 0;
    const expected: Starts = {};
    const before = await startsIn(cwd);
    const check = async (): Promise<void> => {
      const starts = await startsIn(cwd);
      for (const text of pending) await isTrue(text, starts, cwd);
      pending = [];
    };
    sessions += 1;
    const id = `table-${sessions}`;
    const ctx: any = { cwd, mode: "tui", hasUI: true, model: { provider: "stub", id: "session-model" }, thinkingLevel: "low", modelRegistry: registry, sessionManager: { getSessionId: () => id },
      ui: { setWidget() {}, setStatus() {}, notify: (text: string) => { pending.push(text); },
        select: async (title: string, options: string[]) => {
          const text = [...pending.filter((notice) => notice.split("\n")[0] === title.split("\n")[0]), title].join("\n");
          pending.push(title);
          await check();
          const now = await startsIn(cwd);
          if (/your agents stay on what you agreed to/.test(title) && JSON.stringify(now) !== JSON.stringify(before)) report("2: the agents did not stay", title.split("\n")[0]);
          if (given.has(text)) report(`3: asked again after ${given.get(text)}`, text.split("\n")[0]);
          const shown = shownIn(text);
          const news = Object.entries(shown).filter(([name, model]) => expected[name] !== model);
          if (Object.keys(expected).length && Object.keys(shown).length && !news.length) report("3: asked about what just got a yes", text);
          const answer = answers[asked] ?? "Esc";
          asked += 1;
          if (answer !== "Esc") given.set(text, answer);
          if (answer === "yes") {
            for (const [name, model] of Object.entries(shown)) {
              // A yes in another project is one for this project only when it is for all of them.
              if (cwd === project || title.includes("in all projects?")) allowed[name]?.add(model);
              expected[name] = model;
            }
            // A row of the user's own is for every login that they agreed to for this agent in the project.
            for (const [, name, model] of title.includes("in all projects?") ? text.matchAll(/^\s+(\w+): (?:.* -> )?(claude-[\w-]+), (?:your session's )?thinking/gm) : []) {
              for (const start of [...allowed[name] ?? []]) if (start !== SESSION) allowed[name].add(`${start.split("/")[0]}/${model}`);
            }
          }
          return answer === "Esc" ? undefined : options[answer === "no" ? 0 : 1];
        } } };
    // As session-hooks.ts and the start of an agent do it.
    await askOwnSettings(ctx);
    await askModelChoice(ctx, new Set());
    await askOwnSettings(ctx);
    await check();
    return { asked, expected };
  };

  const rules = async (allowed: Record<string, Set<string>>): Promise<Starts> => {
    const starts = await startsIn(project);
    for (const name of NAMES) if (starts[name] !== SESSION && !allowed[name].has(starts[name])) report("1: never shown", `${name} on ${starts[name]}`);
    const resolution = loadModelModes(project);
    for (const text of [waitingLine(project, resolution, true), projectChoiceLine(resolution)]) if (text) await isTrue(text, starts);
    await isTrue(await renderModelModeStatus({ cwd: project, agentDir: agent, sessionModel: SESSION, sessionThinking: "low", agents, registry }), starts);
    return starts;
  };

  let states = 0;
  let paths = 0;
  const left: Record<string, number> = {};
  for (const complete of [true, false]) for (const [fileLabel, agreed, now] of FILES) for (const [projectLabel, choice] of PROJECTS) {
    registry = registryOf(complete);
    // The yes and the no to the project are given to the real question, beside what the user had agreed to.
    for (const answer of ["none", "yes", "yes from 1.3.1", "no"]) {
      const start = `${complete ? "all models" : "no Opus"}, ${fileLabel}, project ${projectLabel}, answer ${answer}`;
      label = start;
      // Somebody without settings has no record before their first yes.
      const fresh = !Object.keys(agreed).length;
      for (const name of ["model-modes.json", "accepted-models.json"]) put(file(name), fresh ? undefined : agreed);
      put(file("approved-hooks.json"), undefined);
      put(choices, choice);
      const own = Object.fromEntries(Object.entries(await startsIn(bare)).map(([name, model]) => [name, new Set([model])]));
      const shown: Record<string, Set<string>> = Object.fromEntries(NAMES.map((name) => [name, new Set<string>()]));
      if (answer !== "none") {
        // No question was there to answer: the project chooses nothing, or nothing else than the user.
        if (!(await session(shown, new Map(), [answer === "no" ? "no" : "yes"])).asked) { left["no question to answer"] = (left["no question to answer"] ?? 0) + 3; continue; }
        await rules(Object.fromEntries(NAMES.map((name) => [name, new Set([...own[name], ...shown[name]])])));
      }
      let answers = readText(file("approved-hooks.json"));
      const kept = fresh && answer.startsWith("yes") ? readText(file("accepted-models.json")) : JSON.stringify(agreed);
      if (answer === "yes from 1.3.1") answers = JSON.stringify(JSON.parse(answers!), (key, value) => key === "logins" ? undefined : value);
      for (const record of ["there", "missing", "damaged"]) {
        states += 1;
        const set = (): void => {
          put(file("model-modes.json"), now);
          put(file("accepted-models.json"), record === "there" ? kept : record === "missing" ? undefined : "{ not json");
          put(file("approved-hooks.json"), answers);
        };
        // Without a record the user has agreed to nothing for all projects, and 1.3.1 did not say for which login.
        const before = (): Record<string, Set<string>> => Object.fromEntries(NAMES.map((name) => [name, new Set([
          ...(record === "there" ? own[name] : []), ...(answer === "yes" || record === "there" ? shown[name] : [])])]));
        label = `${start}, record ${record}, no window`;
        set();
        await rules(before());
        // What the user types in the window is their yes to what they typed, and changes nothing while a question waits.
        for (const mode of ["single", "anthropic", "multi"] as const) {
          label = `${start}, record ${record}, typed ${mode}`;
          set();
          const waits = Boolean(loadModelModes(project).waiting);
          const earlier = await startsIn(project);
          const { ok, message } = await setModelMode({ cwd: project, agentDir: agent, mode, agents, typed: true, sessionModel: SESSION, registry });
          const typed = await startsIn(bare);
          if (waits && mode !== "single") {
            assert.equal(ok, false, label);
            if (JSON.stringify(await startsIn(project)) !== JSON.stringify(earlier)) report("1: changed before the answer", message);
          }
          if (mode === "single" && !isSession(typed)) report("1: single did not stop it", JSON.stringify(typed));
          const allowed = before();
          for (const name of NAMES) allowed[name].add(typed[name]);
          await rules(allowed);
        }
        for (const way of [["yes", "yes"], ["no", "yes"]] as Answer[][]) {
          label = `${start}, record ${record}, ${way.join(" and ")} in another project`;
          set();
          const allowed = before();
          await session(allowed, new Map(), way, other);
          await rules(allowed);
          await session(allowed, new Map(), ["yes", "yes"]);
          await rules(allowed);
        }
        // Every way through the questions that really come.
        const ways: Answer[][] = [[]];
        for (let way = ways.shift(); way; way = ways.shift()) {
          label = `${start}, record ${record}, then ${way.join(" and ") || "Esc"}`;
          set();
          const allowed = before();
          const given = new Map<string, Answer>();
          const { asked, expected } = await session(allowed, given, way);
          if (asked > way.length) for (const next of ["Esc", "no", "yes"] as Answer[]) ways.push([...way, next]);
          if (asked > way.length) continue; // the same as with Esc at the end, which comes
          paths += 1;
          const starts = await rules(allowed);
          for (const [name, model] of Object.entries(expected)) if (NAMES.includes(name) && starts[name] !== model) report("2: a yes to something else", `${name}: shown ${model}, starts on ${starts[name]}`);
          // The next session, in which the user gives no more answers.
          label += ", next session";
          await session(allowed, given, []);
          assert.deepEqual(await rules(allowed), starts, label);
        }
      }
    }
  }
  t.diagnostic(`${states} states, ${paths} ways through the questions, left out: ${JSON.stringify(left)}`);
  assert.deepEqual([...found].map(([rule, cases]) => `${rule} (${cases.length}), as in ${cases[0]}`), []);
  assert.ok(states > 700, String(states));
});

function readText(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}
