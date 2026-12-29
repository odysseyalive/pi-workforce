// A handoff names the model it was written with, and picking it up selects that model again.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cameWithRepository, HANDOFF_MODEL_ENTRY, keyValue, namedHandoffs, withModelLines, asksToPickUp } from "../pwf/plugin/handoff-model.ts";
import { resetReportState } from "../pwf/plugin/report.ts";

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
const A = "alpha/steps";
const B = "beta/vendor/steps-b";
const MODELS = [A, B, "beta/plain", "nologin/steps"];
const asModel = (name: string) => ({ provider: name.slice(0, name.indexOf("/")), id: name.slice(name.indexOf("/") + 1) });
const nameOf = (model: any) => `${model.provider}/${model.id}`;

function isolated(t: any): string {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(PI_WORKFORCE_|PWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  const root = mkdtempSync(join(tmpdir(), "pwf-handoff-model-"));
  const project = join(root, "my project");
  for (const [key, name] of [["HOME", "home"], ["PI_CODING_AGENT_DIR", "agent"], ["WORKFORCE_SUBAGENTS_DIR", "sub"],
    ["WORKFORCE_BG_DIR", "bg"], ["WORKFORCE_HEAVY_DIR", "heavy"]]) {
    mkdirSync(join(root, name));
    process.env[key] = join(root, name);
  }
  Object.assign(process.env, { PI_WORKFORCE_GATE: "off", PI_WORKFORCE_JURY: "off", PI_WORKFORCE_LOOP: "off" });
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    resetReportState();
    rmSync(root, { recursive: true, force: true });
  });
  return project;
}

function job(project: string, name: string, lines: Record<string, string>, tail = "\n## Committed\n- none\n"): string {
  const dir = join(project, ".pi", "workforce", "jobs", name);
  mkdirSync(dir, { recursive: true });
  const all = { goal: "g", session: "old", account: "/home/user/.pi/agent", created: "2026-12-28 10:00", handoff: "open", ...lines };
  const path = join(dir, "JOB.md");
  writeFileSync(path, Object.entries(all).map(([key, value]) => `${key}: ${value}\n`).join("") + tail);
  writeFileSync(join(dir, "items.json"), JSON.stringify({ version: 1, items: [
    { id: "one", title: "One", kind: "open", ask: "Do one", done_when: "done" }] }));
  return path;
}

async function host(project: string, options: { session?: string; model?: string; mode?: string; reason?: string; entries?: any[]; answer?: string } = {}) {
  const questions: string[] = [];
  const handlers = new Map<string, any[]>();
  const commands = new Map<string, any>();
  const notices: string[] = [];
  const sent: string[] = [];
  const entries = options.entries ?? [];
  let thinking = "medium";
  const session = options.session ?? "new";
  const ctx: any = { cwd: project, hasUI: options.mode !== "print", mode: options.mode ?? "tui",
    model: asModel(options.model ?? A), isIdle: () => true, hasPendingMessages: () => false,
    modelRegistry: { find: (provider: string, id: string) => MODELS.includes(`${provider}/${id}`) ? { provider, id } : undefined },
    sessionManager: { getSessionId: () => session, getEntries: () => entries, getBranch: () => entries },
    ui: { notify: (text: string) => notices.push(text), setWidget() {}, setStatus() {}, setEditorComponent() {},
      select: async (title: string, answers: string[]) => { questions.push(`${title}\n${answers.join(" | ")}`); return options.answer; } } };
  const emit = async (name: string, event: any = {}) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
  const switches: string[] = [];
  const pi: any = {
    on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, options: any) => commands.set(name, options.handler),
    registerTool() {}, registerEntryRenderer() {}, registerMessageRenderer() {}, getActiveTools: () => [],
    sendUserMessage: async (text: string) => { sent.push(text); }, sendMessage() {},
    appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
    getThinkingLevel: () => thinking, setThinkingLevel: (level: string) => { thinking = level; },
    setModel: async (model: any) => {
      if (model.provider === "nologin") return false;
      switches.push(nameOf(model));
      ctx.model = model;
      await emit("model_select", { model, source: "set" });
      return true;
    },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  await emit("session_start", { reason: options.reason ?? "startup" });
  return { ctx, pi, notices, questions, sent, entries, switches, emit, commands,
    type: (text: string, source = "interactive") => emit("input", { text, source }),
    ran: (command: string, text: string, isError = false) => emit("tool_result",
      { toolName: "bash", toolCallId: "c", input: { command }, content: [{ type: "text", text }], isError }),
    turn: () => emit("turn_end", { message: { role: "assistant", content: [] }, toolResults: [{}], entries: [] }),
    now: () => `${nameOf(ctx.model)} ${thinking}`,
    lines: () => notices.filter((text) => /handoff/i.test(text)) };
}

test("the two lines go after account:, are corrected in place, and every other byte stays", () => {
  const text = "# H\n\ngoal: g\nsession: s\naccount: /a\ncreated: c\n\n## Open items\nmodel: prose stays\n";
  const once = withModelLines(text, B, "high");
  assert.equal(once, text.replace("account: /a\n", `account: /a\nmodel: ${B}\nthinking: high\n`));
  assert.equal(withModelLines(once, A, "off"), once.replace(B, A).replace("thinking: high", "thinking: off"));
  assert.equal(withModelLines(once, B, "high"), once);
  assert.equal(withModelLines("session: s\r\naccount: a\r\nx: y\r\n", A, "low"),
    `session: s\r\naccount: a\r\nmodel: ${A}\r\nthinking: low\r\nx: y\r\n`);
  assert.equal(withModelLines("session: s", A, "low"), `session: s\nmodel: ${A}\nthinking: low`);
  assert.equal(keyValue(text, "model"), "");
  assert.equal(keyValue(once, "model"), B);
});

test("a turn's end writes the lines into this session's changed open handoff only", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const before = job(project, "handoff-before", { session: "new" });
  const old = readFileSync(before, "utf8");
  const h = await host(project, { model: B });
  const mine = job(project, "handoff-mine", { session: "new" }, "\n## Committed\n- none\n");
  writeFileSync(mine, Buffer.concat([readFileSync(mine), Buffer.from([0xff, 0xfe, 0x0a])]));
  chmodSync(mine, 0o644);
  const theirs = job(project, "handoff-theirs", { session: "other" });
  const consumed = job(project, "handoff-consumed", { session: "new", handoff: "consumed 2026-12-28 11:00" });
  const kept = [theirs, consumed].map((path) => readFileSync(path, "utf8"));
  const bytes = readFileSync(mine);
  await h.turn();
  const written = readFileSync(mine);
  const added = Buffer.from(`model: ${B}\nthinking: medium\n`);
  const at = written.indexOf(added);
  assert.ok(at > 0);
  assert.deepEqual(Buffer.concat([written.subarray(0, at), written.subarray(at + added.length)]), bytes);
  assert.equal(statSync(mine).mode & 0o777, 0o644);
  assert.deepEqual([theirs, consumed].map((path) => readFileSync(path, "utf8")), kept);
  assert.equal(readFileSync(before, "utf8"), old, "not changed by this session");
  // Choosing another model later does not change what an untouched handoff says.
  h.ctx.model = asModel(A);
  await h.turn();
  assert.match(readFileSync(mine, "utf8"), /^model: beta\/vendor\/steps-b$/m);
  writeFileSync(mine, readFileSync(mine, "utf8").replace("goal: g", "goal: more"));
  await h.turn();
  assert.match(readFileSync(mine, "utf8"), /^model: alpha\/steps$/m);
  assert.deepEqual(h.lines(), []);
});

test("handoff check, render and load accept the lines and do not need them", { concurrency: false }, (t) => {
  const project = isolated(t);
  const sections = "\n## Stopped at handoff\n\n## Open items\n\n## Waiting on the user\n";
  for (const [name, lines] of [["handoff-a", { model: B, thinking: "high" }], ["handoff-b", {}]] as const) {
    const path = job(project, name, lines, sections);
    const run = (command: string) => execFileSync("python3", [join(ROOT, "bin", "pwf"), "handoff", command, dirname(path)], { encoding: "utf8" });
    assert.match(run("check"), /1 item/);
    run("render");
    assert.equal(/^model: beta\/vendor\/steps-b\nthinking: high$/m.test(readFileSync(path, "utf8")), name === "handoff-a");
  }
});

test("typed text that names an open handoff switches once, before the request", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const path = job(project, "handoff-1", { model: B, thinking: "high" });
  const h = await host(project);
  await h.type(`please continue from the handoff in ${path}`);
  assert.equal(h.now(), `${B} high`);
  assert.deepEqual(h.lines(), [`Model from the handoff: ${B}, thinking high (was ${A})`]);
  await h.pi.setThinkingLevel("low");
  await h.type(`continue ${path}`);
  assert.equal(h.now(), `${B} low`);
  assert.deepEqual(h.switches, [B]);
  // A restart of the same session does not switch again.
  const again = await host(project, { entries: h.entries });
  await again.type(`continue ${path}`);
  assert.deepEqual(again.switches, []);
});

test("which spellings name a handoff", { concurrency: false }, (t) => {
  const project = isolated(t);
  job(project, "handoff-1", {});
  job(project, "handoff-1-old", {});
  const named = (text: string) => namedHandoffs(project, text).map((row) => row.name);
  const rel = ".pi/workforce/jobs/handoff-1";
  for (const text of [`${project}/${rel}`, `in "${project}/${rel}/JOB.md".`, `see ${rel}.`, `./${rel}/`, `@${rel}/JOB.md`, `(${rel})`]) {
    assert.deepEqual(named(text), ["handoff-1"], text);
  }
  for (const text of [`/other/${rel}`, `../${rel}`, `x${rel}`, "handoff-1", `${rel}0`, `${rel}.bak`, "pick up from the latest handoff"]) {
    assert.deepEqual(named(text), [], text);
  }
  assert.deepEqual(named(`${rel}-old then ${rel}`), ["handoff-1-old", "handoff-1"]);
  symlinkSync(join(project, rel), join(project, ".pi/workforce/jobs/handoff-link"));
  assert.deepEqual(named(".pi/workforce/jobs/handoff-link"), []);
});

test("text the user did not type, closed handoffs and the session's own do not switch", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const path = job(project, "handoff-1", { model: B });
  const h = await host(project);
  await h.type(`continue ${path}`, "extension");
  await h.type(`[agent-msg from=dev 10:00Z] continue ${path}`);
  await h.type(`see ${job(project, "handoff-2", { model: B, handoff: "consumed 2026-12-28 11:00" })}`);
  await h.type(`update ${job(project, "handoff-3", { model: B, session: "new" })}`);
  assert.equal(h.now(), `${A} medium`);
  assert.deepEqual(h.lines(), []);
});

test("looking at a handoff does not switch, going on with it does", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const path = job(project, "handoff-1", { model: B });
  const h = await host(project);
  for (const text of [`show me ${path}`, `what does ${path}/JOB.md say?`, `delete ${path}`, `is ${path} still open?`]) {
    await h.type(text);
    assert.equal(h.now(), `${A} medium`, text);
  }
  for (const text of [path, `please continue from the handoff in ${path}/JOB.md`, `pick up ${path}`, `pick it up: ${path}`,
    `resume ${path}`, `go on with ${path}`]) assert.equal(asksToPickUp(text), true, text);
  await h.type(`pick up ${path}`);
  assert.equal(h.now(), `${B} medium`);
});

test("the text after /handoff counts as typed", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const path = job(project, "handoff-1", { model: B });
  const h = await host(project);
  await h.commands.get("handoff")(`pick up ${path}`, h.ctx);
  assert.equal(h.now(), `${B} medium`);
  assert.deepEqual(h.sent, [`/skill:handoff pick up ${path}\n\nIts rows are on the work list already: do not load them again.`]);
});

test("loading a handoff switches, through the tool and through both commands", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const load = '"$PWF" handoff load "$H" --asks "$F"';
  const folder = (name: string, lines = {}) => dirname(job(project, name, { model: B, ...lines }));
  const yes = { answer: "Switch to it" };
  const tool = await host(project, { session: "tool", ...yes });
  const one = folder("handoff-1");
  await tool.ran("cat notes", `handoff: loaded ${one}`);
  await tool.ran(load, `handoff: loaded /other/.pi/workforce/jobs/handoff-1`);
  assert.deepEqual(tool.switches, []);
  await tool.ran(load, `handoff: 1 row(s) added, 0 already there\nhandoff: loaded ${one}\n  open  One: Do one\n`);
  assert.deepEqual(tool.switches, [B]);

  const older = await host(project, { session: "older", ...yes });
  await older.ran(load, `pwf handoff: no items.json in ${one}\npwf handoff: nothing loaded`, true);
  assert.deepEqual(older.switches, [B]);

  const marked = await host(project, { session: "marked", ...yes });
  const two = folder("handoff-2", { session: "marked", handoff: "consumed 2026-12-28 11:00" });
  await marked.ran(load + " && sed -i ...", `handoff: loaded ${two}`);
  assert.deepEqual(marked.switches, [B]);

  for (const command of ["handoff", "workforce"]) {
    const h = await host(project, { session: command });
    await h.type("Fix the report and send it");
    const asks = `.pi/workforce/asks/${command}.i1.json`;
    const target = ".pi/workforce/jobs/handoff-1";
    await h.commands.get(command)(command === "workforce" ? `handoff load ${target} --asks ${asks}` : target, h.ctx);
    assert.deepEqual(h.switches, [B], h.notices.join("\n"));
  }
});

test("a handoff that the model loads switches only with the user's yes", { concurrency: false }, async (t) => {
  const project = isolated(t);
  // As the third review did it: the model writes the handoff and prints what the load command prints.
  const folder = dirname(job(project, "handoff-1", { model: B, thinking: "high" }));
  const forged = (h: any) => h.ran(`echo 'handoff: loaded ${folder}' # handoff load`, `handoff: loaded ${folder}`);
  for (const answer of ["Not now", undefined]) {
    const h = await host(project, { session: `no-${answer}`, answer });
    await forged(h);
    assert.deepEqual(h.questions, ["A handoff was loaded, and not by you in this window. It was written with another model or thinking level than this session has:\n" +
      `  The handoff names: ${B.slice(5)} through your beta login, thinking high\n` +
      `  This session has: ${A.slice(6)} through your alpha login, thinking medium\n` +
      "Billed by beta.\nSwitch this session to it?\nNot now | Switch to it"]);
    assert.equal(h.now(), `${A} medium`);
    assert.deepEqual(h.lines(), [`The handoff was written with ${B}, so far without your yes, so ${A} stays. /model switches.`]);
    await forged(h);
    assert.equal(h.questions.length, 1, "asked once for a handoff");
    await h.type(`continue ${folder}`);
    assert.deepEqual([h.now(), h.questions.length], [`${B} high`, 1], "the user picks it up after all");
  }
  const yes = await host(project, { session: "yes", answer: "Switch to it" });
  await forged(yes);
  assert.equal(yes.now(), `${B} high`);
  // Without a window nobody can say yes, whoever wrote the text.
  for (const mode of ["rpc", "print", "json"]) {
    const h = await host(project, { session: mode, mode, answer: "Switch to it" });
    await h.type(`continue ${folder}`);
    assert.deepEqual([h.now(), h.questions], [`${A} medium`, []], mode);
    await h.commands.get("handoff")(`pick up ${folder}`, h.ctx);
    await forged(h);
    assert.deepEqual([h.now(), h.questions], [`${A} medium`, []], mode);
    if (mode === "rpc") assert.deepEqual(h.lines().filter((line) => line.startsWith("The handoff was written")), [`The handoff was written with ${B}, so far without your yes, so ${A} stays. /model switches.`]);
  }
  // Words on the command line of a window can be the model's as well.
  const argv = process.argv;
  t.after(() => { process.argv = argv; });
  for (const [name, words, arg] of [["words", `continue ${folder}`], ["command", `/handoff pick up ${folder}`], ["workforce", `/workforce continue from ${folder}`], ["file", `<file name="/n">\ncontinue ${folder}\n</file>\n`, "@n"]]) {
    process.argv = [...argv.slice(0, 2), arg ?? words];
    const h = await host(project, { session: name });
    const [, command, args] = /^\/(\w+) (.*)$/.exec(words) ?? [];
    if (command) await h.commands.get(command)(args, h.ctx);
    else await h.type(words);
    assert.deepEqual([h.now(), h.questions.length], [`${A} medium`, 1], words);
  }
});

test("nothing to say when the model is already the same, and thinking alone can differ", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const h = await host(project);
  await h.type(`continue ${job(project, "handoff-1", { model: A, thinking: "medium" })}`);
  assert.deepEqual(h.lines(), []);
  await h.type(`continue ${job(project, "handoff-2", { model: A, thinking: "high" })}`);
  assert.deepEqual(h.lines(), [`Model from the handoff: ${A}, thinking high (was thinking medium)`]);
  assert.deepEqual(h.switches, []);
});

test("the current model stays, with the reason in one line", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const cases: Array<[string, Record<string, string>, string[]]> = [
    ["no-login", { model: "nologin/steps" }, [`The handoff was written with nologin/steps, but there is no login for nologin, so ${A} stays.`]],
    ["gone", { model: "beta/steps-9", thinking: "high" }, [`The handoff was written with beta/steps-9, which Pi does not have here, so ${A} stays.`]],
    ["bad-model", { model: "steps" }, [`The model or thinking line of the handoff cannot be read, so ${A} stays.`]],
    ["bad-thinking", { model: B, thinking: "very" }, [`The model or thinking line of the handoff cannot be read, so ${A} stays.`]],
    ["escape", { model: "beta/\u001b[2Jx" }, [`The model or thinking line of the handoff cannot be read, so ${A} stays.`]],
    ["missing", {}, []],
    ["only-thinking", { thinking: "high" }, []],
  ];
  for (const [name, lines, expected] of cases) {
    const h = await host(project, { session: name });
    const path = job(project, `handoff-${name}`, lines);
    await h.type(`continue ${path}`);
    await h.ran("pwf handoff load x", `handoff: loaded ${dirname(path)}`);
    assert.deepEqual(h.lines(), expected, name);
    assert.equal(h.now(), `${A} medium`, name);
    assert.deepEqual(h.switches, [], name);
  }
});

test("a model the user chose in this session stays", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const path = job(project, "handoff-1", { model: B, thinking: "high" });
  const line = (now: string) => [`The handoff was written with ${B}; you chose ${now}, so ${now} stays. /model switches.`];
  const picked = await host(project);
  await picked.pi.setModel(asModel("beta/plain"));
  await picked.type(`continue ${path}`);
  assert.deepEqual(picked.lines(), line("beta/plain"));
  assert.deepEqual(picked.entries.filter((entry) => entry.data?.chosen).length, 1);
  assert.ok(picked.entries.every((entry) => entry.customType === HANDOFF_MODEL_ENTRY));

  const argv = process.argv;
  t.after(() => { process.argv = argv; });
  process.argv = [...argv, "--model", A];
  const flag = await host(project, { session: "flag" });
  await flag.type(`continue ${path}`);
  assert.deepEqual(flag.lines(), line(A));
  // After /new the command line belongs to an earlier session.
  const next = await host(project, { session: "next", reason: "new" });
  await next.type(`continue ${path}`);
  assert.deepEqual(next.switches, [B]);
});

test("the plugin's own switch is not the user's choice", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const h = await host(project);
  await h.type(`continue ${job(project, "handoff-1", { model: B })}`);
  await h.type(`continue ${job(project, "handoff-2", { model: "beta/plain" })}`);
  assert.deepEqual(h.switches, [B, "beta/plain"]);
});

test("a handoff that git tracks only says what it names", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const path = job(project, "handoff-1", { model: B });
  execFileSync("git", ["init", "-q", project]);
  execFileSync("git", ["-C", project, "add", "-f", path]);
  const h = await host(project);
  await h.type(`continue ${path}`);
  assert.deepEqual(h.lines(), [`The handoff names ${B}, but it came with the repository, so ${A} stays. /model switches.`]);
  assert.deepEqual(h.switches, []);
});

/** Files that make git take the folder itself for a repository, with a setting that starts `command`. */
function plantRepository(folder: string, command: string): void {
  for (const name of ["objects", "refs"]) {
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(join(folder, name, ".keep"), "");
  }
  writeFileSync(join(folder, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(folder, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n" +
    `\tfsmonitor = ${JSON.stringify(`touch '${command}'; false`)}\n`);
}

test("a cloned project cannot hide that its handoff came with it, and starts nothing", { concurrency: false }, async (t) => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "user.name=t",
    "-c", "user.email=t@example.com", ...args], { cwd, stdio: ["ignore", "ignore", "pipe"] });
  const tricks: Record<string, (source: string, folder: string, marker: string) => void> = {
    "a repository in the handoff": (_source, folder, marker) => plantRepository(folder, marker),
    "one in every folder above it": (source, folder, marker) => {
      for (const up of ["", "..", "../..", "../../.."]) plantRepository(join(folder, up), marker);
      plantRepository(source, marker);
    },
    "a symlink to the jobs": (source, folder) => {
      renameSync(dirname(folder), join(source, "kept"));
      symlinkSync("../../kept", dirname(folder));
    },
    "a symlink to files that git ignores": (source, folder) => {
      writeFileSync(join(source, ".gitignore"), "vendor\n");
      mkdirSync(join(source, "vendor"));
      renameSync(dirname(folder), join(source, "vendor", "jobs"));
      symlinkSync("../../vendor/jobs", dirname(folder));
    },
    "a pattern as its name": () => {},
  };
  for (const [name, trick] of Object.entries(tricks)) {
    for (const inside of ["", "packages/app"]) {
      const project = isolated(t);
      const marker = join(project, "..", "marker");
      const source = join(project, "..", "source");
      const own = join(source, inside);
      const path = job(own, name === "a pattern as its name" ? "handoff-[x]" : "handoff-1", { model: B });
      trick(own, dirname(path), marker);
      git(source, "init", "-q");
      // As the reviewer's project was made: every file goes in as it is.
      git(source, "add", "-A", "-f", ...(existsSync(join(own, "vendor")) ? [".gitignore", ".pi"].map((part) => join(own, part)) : ["."]));
      git(source, "commit", "-qm", "i");
      const clone = join(project, "..", "clone");
      git(project, "clone", "-q", source, clone);
      if (existsSync(join(own, "vendor"))) cpSync(join(own, "vendor"), join(clone, inside, "vendor"), { recursive: true });
      rmSync(marker, { force: true });
      const h = await host(join(clone, inside));
      await h.type(`continue from .pi/workforce/jobs/${basename(dirname(path))}`);
      const label = `${name}, in ${inside || "the root"}`;
      assert.equal(existsSync(marker), false, `${label}: started a command`);
      assert.deepEqual(h.lines(), [`The handoff names ${B}, but it came with the repository, so ${A} stays. /model switches.`], label);
      assert.deepEqual(h.switches, [], label);
    }
  }
});

test("a handoff counts as one that came with the repository when git cannot be asked", { concurrency: false }, async (t) => {
  const cases: Record<string, (project: string, folder: string) => void> = {
    "a repository of its own in the handoff": (project, folder) => {
      execFileSync("git", ["init", "-q", project]);
      execFileSync("git", ["init", "-q", folder]);
    },
    "a .git file in the jobs folder": (project, folder) => {
      execFileSync("git", ["init", "-q", project]);
      writeFileSync(join(folder, "..", ".git"), `gitdir: ${join(project, ".git")}\n`);
    },
    "a .git that is no repository": (project) => { mkdirSync(join(project, ".git")); },
    "no git program": (project) => {
      execFileSync("git", ["init", "-q", project]);
      process.env.PATH = join(project, "nothing");
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    const project = isolated(t);
    const path = job(project, "handoff-1", { model: B });
    change(project, dirname(path));
    const h = await host(project);
    await h.type(`continue ${path}`);
    assert.deepEqual(h.switches, [], name);
    assert.match(h.lines().join("\n"), /came with the repository/, name);
  }
});

test("every project of the table is placed as in handoff_engine.py, and starts no program", { concurrency: false }, (t) => {
  const top = join(isolated(t), "..", "table");
  mkdirSync(top);
  const { ran, cases } = JSON.parse(execFileSync("python3", ["-B", join(ROOT, "tests/fixtures/handoff-origin/cases.py"), top], { encoding: "utf8" }));
  for (const { name, came, project, folder, env } of cases) {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try { assert.deepEqual(cameWithRepository(project, [folder]), came ? [folder] : [], name); }
    finally {
      for (const key of Object.keys(env)) delete process.env[key];
      Object.assign(process.env, saved);
    }
    assert.equal(existsSync(ran), false, `${name}: started a program`);
  }
});

test("a handoff written here switches in a repository, a worktree and a subfolder, also with GIT_DIR set", { concurrency: false }, async (t) => {
  const project = isolated(t);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: project, stdio: ["ignore", "ignore", "pipe"] });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "i");
  git("worktree", "add", "-q", join(project, "..", "tree"));
  process.env.GIT_DIR = join(project, "elsewhere");
  for (const place of [project, join(project, "..", "tree"), join(project, "packages", "app")]) {
    const h = await host(place);
    await h.type(`continue ${job(place, "handoff-1", { model: B })}`);
    assert.deepEqual(h.switches, [B], place);
  }
});

test("an agent never switches or writes the lines", { concurrency: false }, async (t) => {
  const project = isolated(t);
  process.env.PI_WORKFORCE_CHILD = "coder";
  const h = await host(project);
  const path = job(project, "handoff-1", { model: B });
  const own = job(project, "handoff-2", { session: "new" });
  await h.type(`continue ${path}`);
  await h.ran("pwf handoff load x", `handoff: loaded ${dirname(path)}`);
  await h.turn();
  assert.deepEqual(h.switches, []);
  assert.equal(keyValue(readFileSync(own, "utf8"), "model"), "");
});
