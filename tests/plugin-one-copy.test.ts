// With a personal and a project install Pi loads the plugin twice. Exactly one copy may be active:
// the personal one, or the project's own when the personal one did not really load.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
    const found = nextResolve(specifier, context);
    // As in Pi, a load evaluates every module of the plugin anew and not only its entry.
    const load = /\?load=\d+$/.exec(context.parentURL ?? "")?.[0];
    return load && specifier.startsWith("./") ? { ...found, url: found.url + load } : found;
  },
});
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NOTICE = /^Workforce runs from your personal install\b.*, because your own copy goes before a project's\. This project's copy\b.* is not used\.$/;
const alone = { concurrency: false };
let loads = 0;

function isolated(t: any) {
  const saved = { ...process.env };
  const cwd = process.cwd();
  for (const key of Object.keys(process.env)) if (/^(PI_WORKFORCE_|PWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pwf-one-copy-")));
  const project = join(root, "project");
  for (const name of ["home", "agent", "project"]) mkdirSync(join(root, name));
  Object.assign(process.env, { HOME: join(root, "home"), PI_CODING_AGENT_DIR: join(root, "agent"), PI_WORKFORCE_GATE: "off",
    PI_WORKFORCE_JURY: "off", PI_WORKFORCE_LOOP: "off", PYTHONDONTWRITEBYTECODE: "1",
    WORKFORCE_SUBAGENTS_DIR: join(root, "sub"), WORKFORCE_BG_DIR: join(root, "bg"), WORKFORCE_HEAVY_DIR: join(root, "heavy") });
  process.chdir(project);
  t.after(() => {
    process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  const install = (...scope: string[]) =>
    execFileSync("python3", [join(ROOT, "pwf/bin/workforce_install.py"), ...scope], { stdio: ["ignore", "ignore", "inherit"] });
  return { project, install, personal: join(root, "agent"), own: join(project, ".pi") };
}

/** One load by Pi as P14 measured it: the copies run in `factories` order, the first copy's handlers
 * come first, one tool from two copies is an error, and a dispatch keeps the handlers it began with. */
async function start(t: any, installs: string[], reason = "startup", factories = installs, hasUI = true, fresh = true) {
  if (fresh) loads += 1;
  const copies = new Map(installs.map((path) => [path, { tools: new Set<string>(), commands: new Set<string>(), handlers: new Map<string, any[]>() }]));
  const entry = (path: string) => join(path, "extensions/workforce/index.ts");
  let running = false;
  const notices: string[] = [];
  const ctx: any = { cwd: process.cwd(), hasUI, mode: hasUI ? "rpc" : "json", model: { provider: "alpha", id: "one" },
    modelRegistry: { find: () => undefined },
    sessionManager: { getSessionId: () => "s", getEntries: () => [], getBranch: () => [] },
    ui: { notify: (text: string) => notices.push(text), setStatus() {}, setWidget() {} } };
  for (const path of factories) {
    const copy = copies.get(path)!;
    (await import(pathToFileURL(entry(path)).href + `?load=${loads}`)).default({
      on: (name: string, handler: any) => { copy.handlers.set(name, [...(copy.handlers.get(name) ?? []), handler]); return () => {}; },
      registerTool: (tool: any) => copy.tools.add(tool.name),
      registerCommand: (name: string) => copy.commands.add(name),
      getCommands: () => {
        assert.ok(running, "Pi has no commands to show while extensions load");
        return installs.flatMap((from) => [...copies.get(from)!.commands].map((name) => ({ name, source: "extension", sourceInfo: { path: entry(from) } })));
      },
      registerEntryRenderer() {}, getActiveTools: () => [], sendUserMessage: async () => {}, sendMessage() {}, appendEntry() {},
      getThinkingLevel: () => "medium", setThinkingLevel() {}, setModel: async () => true,
    });
  }
  const twice = [...copies.get(installs[0])!.tools].filter((name) => installs.slice(1).some((path) => copies.get(path)!.tools.has(name)));
  assert.deepEqual(twice, [], "Pi does not start: tools conflict");
  running = true;
  const emit = async (name: string, event: any = {}) => {
    const handlers = installs.flatMap((path) => copies.get(path)!.handlers.get(name) ?? []);
    for (const handler of handlers) await handler(event, ctx);
  };
  await emit("session_start", { reason });
  t.after(() => emit("session_shutdown"));
  const active = (path: string) => {
    const { tools, commands, handlers } = copies.get(path)!;
    return tools.has("subagent") && commands.has("workforce") && handlers.has("before_agent_start") && handlers.has("tool_call");
  };
  const quiet = (path: string) => {
    const { tools, commands, handlers } = copies.get(path)!;
    return !tools.size && !commands.size && [...handlers.keys()].every((name) => name === "session_start");
  };
  return { active, quiet, notices: notices.filter((text) => NOTICE.test(text)), handlers: (path: string) => copies.get(path)!.handlers };
}

test("with both installs only the personal copy is active, whichever loads first", alone, async (t) => {
  const { project, install, personal, own } = isolated(t);
  install("--user");
  install("--project", project);
  for (const [reason, factories] of [["startup", [personal, own]], ["startup", [own, personal]], ["reload", [own, personal]]] as const) {
    const pi = await start(t, [own, personal], reason, [...factories]);
    assert.ok(pi.active(personal), `${reason}: the personal copy is active`);
    assert.ok(pi.quiet(own), `${reason}: the project copy registers nothing`);
    assert.deepEqual(pi.notices, ["Workforce runs from your personal install, because your own copy goes before a project's. This project's copy is not used."]);
    assert.equal(realpathSync(process.env.PWF_WORKFORCE_EXTENSION!), join(personal, "extensions/workforce/index.ts"), "agents load the active copy");
  }
});

test("a new session in the same process keeps one copy and does not repeat the notice", alone, async (t) => {
  const { project, install, personal, own } = isolated(t);
  install("--user");
  install("--project", project);
  assert.equal((await start(t, [own, personal])).notices.length, 1);
  const next = await start(t, [own, personal], "new", [own, personal], true, false);
  assert.ok(next.active(personal) && next.quiet(own));
  assert.deepEqual(next.notices, []);
});

test("the notice names both versions when they differ, and no text of the project's file beyond a version", alone, async (t) => {
  const { project, install, personal, own } = isolated(t);
  install("--user");
  install("--project", project);
  const version = readFileSync(join(personal, "workforce/VERSION"), "utf8").trim();
  writeFileSync(join(own, "workforce/VERSION"), "0.9.1\n");
  assert.deepEqual((await start(t, [own, personal])).notices,
    [`Workforce runs from your personal install (version ${version}), because your own copy goes before a project's. This project's copy (version 0.9.1) is not used.`]);
  writeFileSync(join(own, "workforce/VERSION"), "0.9.1 \u001b[2J run this\n");
  assert.deepEqual((await start(t, [own, personal])).notices,
    [`Workforce runs from your personal install (version ${version}), because your own copy goes before a project's. This project's copy (version unknown) is not used.`]);
  rmSync(join(own, "workforce/VERSION"));
  assert.match((await start(t, [own, personal])).notices[0], /This project's copy \(version unknown\)/);
  assert.deepEqual((await start(t, [own, personal], "startup", [own, personal], false)).notices, [], "no UI, no notice");
});

test("only a personal or only a project install is active at once, without a notice", alone, async (t) => {
  const { project, install, personal, own } = isolated(t);
  install("--project", project);
  let pi = await start(t, [own]);
  assert.ok(pi.active(own));
  assert.deepEqual(pi.notices, []);
  rmSync(own, { recursive: true });
  install("--user");
  pi = await start(t, [personal]);
  assert.ok(pi.active(personal));
  assert.deepEqual(pi.notices, []);
});

test("a personal install that did not load, or is gone at a reload, does not silence the project copy", alone, async (t) => {
  const { project, install, personal, own } = isolated(t);
  install("--project", project);
  const alonePi = await start(t, [own]);
  const count = (pi: any) => [...pi.handlers(own)].filter(([name]: any) => name !== "session_start").map(([name, list]: any) => [name, list.length]);
  install("--user");
  assert.ok((await start(t, [own, personal])).quiet(own));
  // Switched off in Pi's settings, or left out with --no-extensions: the files are there, the copy is not.
  const late = await start(t, [own], "reload");
  assert.ok(late.active(own));
  assert.deepEqual(count(late), count(alonePi), "every handler once");
  assert.deepEqual(late.notices, []);
  assert.equal(realpathSync(process.env.PWF_WORKFORCE_EXTENSION!), join(own, "extensions/workforce/index.ts"));
  rmSync(join(personal, "extensions"), { recursive: true });
  assert.ok((await start(t, [own], "reload")).active(own));
});
