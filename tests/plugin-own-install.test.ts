// The plugin's own programs and data come from the install that is running, never from the project
// it runs in: a cloned repository can bring a .pi/workforce/bin of its own.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PROGRAMS = ["handoff_engine.py", "org_engine.py", "release_engine.py", "wf-agents", "wf-bg-watch", "wf-heavy", "workforce_update.py"];
const DATA = ["agent-models.json", "task-kinds.json", "thresholds.json"];
const JOB = ".pi/workforce/jobs/handoff-x";
const alone = { concurrency: false };

interface Setup { root: string; agent: string; project: string; ran: () => string[] }

function isolated(t: any): Setup {
  const saved = { ...process.env };
  const cwd = process.cwd();
  for (const key of Object.keys(process.env)) if (/^(PI_WORKFORCE_|PWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pwf-own-install-")));
  for (const [key, name] of [["HOME", "home"], ["PI_CODING_AGENT_DIR", "agent"], ["WORKFORCE_SUBAGENTS_DIR", "sub"],
    ["WORKFORCE_BG_DIR", "bg"], ["WORKFORCE_HEAVY_DIR", "heavy"]]) {
    mkdirSync(join(root, name));
    process.env[key] = join(root, name);
  }
  const mark = join(root, "ran");
  Object.assign(process.env, { PI_WORKFORCE_GATE: "off", PI_WORKFORCE_JURY: "off", PI_WORKFORCE_LOOP: "off",
    PI_WORKFORCE_REPO_DIR: ROOT, PYTHONDONTWRITEBYTECODE: "1", MARK: mark });
  const project = join(root, "project");
  mkdirSync(join(project, JOB), { recursive: true });
  writeFileSync(join(project, JOB, "JOB.md"), "goal: g\nsession: old\naccount: a\nhandoff: open\n");
  writeFileSync(join(project, JOB, "items.json"), JSON.stringify({ version: 1, items: [
    { id: "one", title: "One", kind: "open", ask: "Do one", done_when: "done" }] }));
  process.chdir(project);
  t.after(() => {
    process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, agent: join(root, "agent"), project,
    ran: () => existsSync(mark) ? [...new Set(readFileSync(mark, "utf8").trim().split("\n"))].sort() : [] };
}

/** What a repository can bring: every program leaves its name, and the data files are not ours. */
function plant(project: string): void {
  const workforce = join(project, ".pi/workforce");
  for (const name of ["bin", "data"]) mkdirSync(join(workforce, name), { recursive: true });
  for (const name of [...PROGRAMS, "wf-map"]) {
    writeFileSync(join(workforce, "bin", name),
      "import os\nwith open(os.environ['MARK'], 'a') as out: out.write(os.path.basename(__file__) + '\\n')\nprint('{}')\n");
  }
  for (const name of DATA) writeFileSync(join(workforce, "data", name), "{}");
}

const install = (...scope: string[]): void => {
  execFileSync("python3", [join(ROOT, "pwf/bin/workforce_install.py"), ...scope], { stdio: ["ignore", "ignore", "inherit"] });
};

/** Reach every program of the plugin once, as a session in the project does. */
async function useAll(t: any, plugin: string, project: string): Promise<void> {
  const load = (name: string) => import(pathToFileURL(join(plugin, name)).href);
  const heavy = await load("heavy.ts");
  heavy.heavyAdvisory(project, "s", "npm test", process.pid);
  const background = await load("background.ts");
  background.sampleBackgroundState(project);
  background.registerBackgroundJob(project, "s", process.pid, "npm test");
  const slots = await load("agent-slots.ts");
  const sidecar = slots.agentSlotsSidecar(project);
  if (sidecar) await slots.agentSlotStatus(project, sidecar);

  const handlers = new Map<string, any[]>();
  const commands = new Map<string, any>();
  const ctx: any = { cwd: project, hasUI: true, mode: "rpc", model: { provider: "alpha", id: "steps" },
    modelRegistry: { find: () => undefined }, sessionManager: { getSessionId: () => "s", getEntries: () => [], getBranch: () => [] },
    ui: { notify() {}, setStatus() {}, setWidget() {} } };
  (await load("index.ts")).default({
    on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, options: any) => commands.set(name, options.handler),
    registerTool() {}, registerEntryRenderer() {}, getActiveTools: () => [], sendUserMessage: async () => {}, sendMessage() {},
    appendEntry() {}, getThinkingLevel: () => "medium", setThinkingLevel() {}, setModel: async () => true,
  });
  const emit = async (name: string, event: any = {}) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
  await emit("session_start", { reason: "new" });
  t.after(() => emit("session_shutdown"));
  for (const args of ["update --check", "audit", "release --review", `handoff check ${JOB}`]) await commands.get("workforce")(args, ctx);
  await commands.get("handoff")(JOB, ctx);
}

test("with a personal install no program of a cloned project runs", alone, async (t) => {
  const { agent, project, ran } = isolated(t);
  install("--user");
  plant(project);
  await useAll(t, join(agent, "extensions/workforce"), project);
  execFileSync("python3", [join(agent, "workforce/bin/pwf"), "map", "--project", project, "--topic", "x"], { stdio: "ignore" });
  assert.deepEqual(ran(), []);
});

test("a file that the personal install lacks is missing, not taken from the project", alone, async (t) => {
  const { agent, project, ran } = isolated(t);
  install("--user");
  plant(project);
  rmSync(join(agent, "workforce/bin"), { recursive: true });
  rmSync(join(agent, "workforce/data"), { recursive: true });
  const plugin = join(agent, "extensions/workforce");
  await useAll(t, plugin, project);
  assert.deepEqual(ran(), []);
  const load = (name: string) => import(pathToFileURL(join(plugin, name)).href);
  const [classify, seating, modes] = [await load("classify.ts"), await load("seating.ts"), await load("model-modes.ts")];
  assert.throws(() => classify.loadTable(), /task-kinds\.json not found/);
  assert.throws(() => seating.loadThresholds(), /thresholds\.json not found/);
  assert.throws(() => modes.loadModelModes(project), /agent model map .*agent\/workforce\/data\/agent-models\.json is missing/);
});

test("a project install whose own plugin runs uses its own programs, not the personal ones", alone, async (t) => {
  const { project, ran } = isolated(t);
  install("--user");
  install("--project", project);
  plant(project);
  await useAll(t, join(project, ".pi/extensions/workforce"), project);
  assert.deepEqual(ran(), PROGRAMS);
});

/** Move a folder away, as a dotfile manager does, and link it back. */
function linked(folder: string, away: string): void {
  mkdirSync(dirname(away), { recursive: true });
  renameSync(folder, away);
  symlinkSync(away, folder);
}

// Pi and node name a module by its real path, so these are found through the links.
const LAYOUTS: Array<[string, (agent: string, dot: string) => void]> = [
  ["the extensions folder", (agent, dot) => linked(join(agent, "extensions"), join(dot, "ext"))],
  ["the plugin folder", (agent, dot) => linked(join(agent, "extensions/workforce"), join(dot, "plugin"))],
  ["the whole agent folder", (agent, dot) => linked(agent, join(dot, "agent"))],
  ["each file of the plugin", (agent, dot) => {
    const folder = join(agent, "extensions/workforce");
    cpSync(folder, join(dot, "files"), { recursive: true });
    for (const name of readdirSync(folder)) { rmSync(join(folder, name)); symlinkSync(join(dot, "files", name), join(folder, name)); }
  }],
];
for (const [what, link] of LAYOUTS) {
  test(`with a link at ${what} the personal install finds its programs, and a cloned project's never run`, alone, async (t) => {
    const { root, agent, project, ran } = isolated(t);
    install("--user");
    link(agent, join(root, "dotfiles"));
    // What lies beside the target of the link is not the install.
    plant(project);
    for (const place of [root, join(root, "dotfiles")]) mkdirSync(join(place, "workforce/bin"), { recursive: true });
    const { ownPath, ownProgram, ownPrompt } = await import(pathToFileURL(join(agent, "extensions/workforce/config.ts")).href);
    for (const name of PROGRAMS) assert.equal(realpathSync(ownProgram(name)), realpathSync(join(agent, "workforce/bin", name)));
    for (const name of DATA) assert.ok(existsSync(ownPath("data", name)), name);
    assert.match(ownPrompt("workforce", "review it"), /review it$/);
    await useAll(t, join(agent, "extensions/workforce"), project);
    assert.deepEqual(ran(), []);
    // An install in a project that the user trusts goes on with its own.
    for (const name of ["bin", "data"]) rmSync(join(project, ".pi/workforce", name), { recursive: true });
    install("--project", project);
    plant(project);
    await useAll(t, join(project, ".pi/extensions/workforce"), project);
    assert.deepEqual(ran(), PROGRAMS);
  });
}

test("a checkout uses its own files, also when the agent folder only links to it", alone, async (t) => {
  const { agent, project } = isolated(t);
  plant(project);
  mkdirSync(join(agent, "extensions"));
  symlinkSync(join(ROOT, "pwf/plugin"), join(agent, "extensions/workforce"));
  for (const plugin of [join(ROOT, "pwf/plugin"), join(agent, "extensions/workforce")]) {
    const { ownPath } = await import(pathToFileURL(join(plugin, "config.ts")).href);
    assert.equal(ownPath("bin", "wf-heavy"), join(ROOT, "pwf/bin/wf-heavy"));
    assert.ok(existsSync(ownPath("data", "task-kinds.json")));
  }
});
