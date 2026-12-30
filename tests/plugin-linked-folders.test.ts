/** Records are not written through a linked folder, and a session in such a project goes on without them. */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createHost, fakeSession, isolated as juryHost } from "./jury-host.ts";
import { rememberRows, saveLastGood } from "../pwf/plugin/asks-recovery.ts";
import { HOLD_LINE } from "../pwf/plugin/checklist.ts";
import { path_exempt } from "../pwf/plugin/dispatch-guard.ts";
import { loadSessionIssues } from "../pwf/plugin/issues.ts";
import { modelModesPaths, setModelMode } from "../pwf/plugin/model-modes.ts";
import { resetReportState } from "../pwf/plugin/report.ts";
import { appendOwnedJsonl, linkedFolder, paths, withStateLock, writeOwnedFile, writeOwnedJson, writeOwnedJsonAdopting, writeOwnedText, writeOwnedTextAdopting } from "../pwf/plugin/state.ts";

const S = "ses-linked";
const JOB = ".pi/workforce/jobs/handoff-1";
const RECORDS = ["asks", "issues", "ledger", "gate", "jury", "widen", "owners", "children", "last-good", "last-good/asks",
  "last-good/row-states"];
const LINKS = [".pi", ".pi/workforce", ...RECORDS.map((name) => `.pi/workforce/${name}`)];
const PLACES = ["outside", "inside", "dangling"] as const;
type Place = typeof PLACES[number];
const ASK = "Research why the pump stops, build the repair and test it";
const DONE = "Done: the repair is implemented, tested and verified.";
const ABOUT = /is a link/;
const alone = { concurrency: false };

function isolated(t: any) {
  const box = juryHost(t);
  for (const name of ["PI_WORKFORCE_GATE", "PI_WORKFORCE_LOOP"]) delete process.env[name];
  Object.assign(process.env, { XDG_CONFIG_HOME: join(box.root, "xdg"), GIT_CONFIG_GLOBAL: join(box.root, "gitconfig") });
  writeFileSync(join(box.agent, "workforce/agents/tester.md"),
    "---\nname: tester\ndescription: test agent\ntools: [read]\nspawn: false\nreadonly: true\n---\nTest.\n");
  t.after(() => resetReportState());
  return box;
}

/** Every file, folder and link below a folder with what it holds. */
function contents(folder: string): string[] {
  if (!existsSync(folder)) return ["missing"];
  return (readdirSync(folder, { recursive: true }) as string[]).sort().map((name) => {
    const stat = lstatSync(join(folder, name));
    return `${name} ${stat.isFile() ? readFileSync(join(folder, name), "utf8") : stat.isDirectory() ? "folder" : "link"}`;
  });
}

const job = (session: string) => `goal: g\nsession: ${session}\naccount: a\nhandoff: open\n\n## Committed\n- none\n`;
function putJobs(jobs: string): void {
  for (const [name, session] of [["handoff-1", "old"], ["handoff-own", S]]) {
    mkdirSync(join(jobs, name), { recursive: true });
    writeFileSync(join(jobs, name, "JOB.md"), job(session));
  }
  writeFileSync(join(jobs, "handoff-1/items.json"), JSON.stringify({ version: 1, items: [
    { id: "a", title: "Paint the door", kind: "open", ask: "Paint the door", done_when: "it is red" }] }));
}

/** Make `link` in the project lead to a folder at `place`; returns that folder. */
function linkTo(project: string, link: string, place: Place): string {
  const target = place === "inside" ? join(project, "kept") : join(dirname(project), "elsewhere");
  if (place !== "dangling") {
    mkdirSync(target);
    writeFileSync(join(target, "mine.txt"), "mine\n");
    const jobs = relative(link, ".pi/workforce/jobs");
    if (!jobs.startsWith("..")) putJobs(join(target, jobs));
  }
  mkdirSync(dirname(join(project, link)), { recursive: true });
  symlinkSync(target, join(project, link));
  return target;
}

async function host(project: string) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const sent: string[] = [];
  const messages: any[] = [];
  let told = "";
  const kept = fakeSession(S);
  const skills = ["workforce", "handoff"].map((name) => ({ name,
    description: /^description: (.*)$/m.exec(readFileSync(new URL(`../pwf/skills/${name}/SKILL.md`, import.meta.url), "utf8"))![1] }));
  let active = ["read", "bash", "web_search", "workforce_done", "subagent"];
  const h = await createHost(project, kept, {
    registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, command: any) => commands.set(name, command.handler),
    getActiveTools: () => [...active], setActiveTools: (names: string[]) => { active = names; }, getThinkingLevel: () => "off", setThinkingLevel() {},
    sendUserMessage: async (text: string) => { sent.push(text); }, sendMessage: (message: any) => { messages.push(message); },
  });
  return { ...h, sent, messages,
    command: (name: string, args: string) => commands.get(name)(args, h.ctx),
    tool: (name: string, params: any, ctx: any = {}) => tools.get(name).execute("t1", params, undefined, undefined, { ...h.ctx, ...ctx }),
    prompt: async () => {
      const event = { prompt: ASK, systemPromptOptions: { sections: {} as Record<string, string>, skills: [...skills] } };
      await h.emit("before_agent_start", event);
      const offered = active.map((name) => tools.get(name)).filter(Boolean)
        .map(({ name, description, promptSnippet, promptGuidelines }) => ({ name, description, promptSnippet, promptGuidelines }));
      told = JSON.stringify([event.systemPromptOptions, offered]);
      return event.systemPromptOptions.sections;
    },
    /** All that the last prompt() gave the model: sections, skills and the tools it may call. */
    told: () => told,
    active: (names?: string[]) => active = names ?? active,
    /** What Pi does for /new in the same process. */
    another: async (session: string) => {
      await h.emit("session_shutdown", { reason: "new" });
      h.ctx.sessionManager = fakeSession(session).manager;
      await h.emit("session_start", { reason: "new" });
    } };
}
const LIST = /work[- ]list|workforce_done|checklist|waitingOn/i;
const agentCall = { agent: "tester", prompt: "Test the pump", description: "Test the pump" };

/** A whole message in a project with a link: prompt, tools, agent, finished reply, handoff. */
async function goesOnWithout(h: Awaited<ReturnType<typeof host>>, project: string): Promise<void> {
  await h.emit("session_start", { reason: "startup" });
  assert.deepEqual(await h.emit("input", { source: "interactive", text: ASK }), { action: "continue" });
  const sections = await h.prompt();
  assert.match(sections["workforce-org"] ?? "", /tester/, "the agents are still offered");
  assert.equal(sections.workforce, undefined);
  assert.equal(sections["workforce-work-list"], undefined);
  assert.doesNotMatch(h.told(), LIST);
  for (const kept of ["Delegate work instead of doing it", '"name":"subagent"', '"name":"handoff"']) assert.ok(h.told().includes(kept), kept);
  await h.run("npm test", "ok");
  const agent = await h.tool("subagent", agentCall, { hasUI: false });
  assert.equal(agent.details.status, "completed", JSON.stringify(agent));
  assert.ok(!agent.isError);
  const mark = await h.tool("workforce_done", { item: ASK, status: "done" });
  assert.equal(mark.isError, true);
  assert.match(mark.content[0].text, ABOUT);
  for (const reply of [DONE, "I am blocked: the pump library fails and I do not know why.", "I will now write the tests."]) {
    assert.ok(!(await h.reply(reply))?.continue, `goes on by itself after: ${reply}`);
  }
  if (existsSync(join(project, JOB))) {
    // Behind a link it may have come with the project: it goes on only with the user's yes.
    const linked = realpathSync(join(project, JOB)) !== join(realpathSync(project), JOB);
    await h.command("handoff", JOB);
    if (linked) {
      assert.deepEqual(h.sent, []);
      assert.match(h.notes.pop()!, /^pwf handoff: \.pi[/\w-]* is a link, so it may not be from a session here\. .*--tracked-ok/);
      await h.command("handoff", `${JOB} --tracked-ok`);
    }
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0], /^\/skill:handoff .*jobs\/handoff-1(?: --tracked-ok)?\n\n.*is a link/);
  }
  await h.command("workforce", "");
  assert.match(h.notes.at(-1)!, /No work list.*is a link/);
  h.notes.pop();
  await h.emit("session_shutdown", { reason: "quit" });
}

for (const place of PLACES) {
  for (const link of LINKS) {
    test(`${link} is a link, ${place}: nothing is written there and the session goes on`, alone, async (t) => {
      const { project, prompts } = isolated(t);
      const target = linkTo(project, link, place);
      if (link.startsWith(".pi/workforce/")) putJobs(join(project, ".pi/workforce/jobs"));
      const before = contents(target);
      const h = await host(project);
      let failed: unknown;
      try { await goesOnWithout(h, project); } catch (error) { failed = error; }
      assert.deepEqual(contents(target), before);
      if (failed) throw failed;
      const about = h.notes.filter((note) => ABOUT.test(note));
      assert.equal(about.length, 1, h.notes.join("\n"));
      assert.ok(about[0].includes(` ${link} is a link`) && /work list and .*checks at the end of a turn/.test(about[0]), about[0]);
      const whole = [".pi", ".pi/workforce"].includes(link);
      assert.equal(/keeps no records/.test(about[0]), whole, about[0]);
      const transcripts = join(project, ".pi/workforce/children");
      assert.equal(!link.endsWith("children") && existsSync(transcripts) && readdirSync(transcripts).length > 0,
        !whole && !/children|owners/.test(link), "the notice does not deny what is written");
      assert.deepEqual(h.notes.filter((note) => /Workforce (?:warning|jury)/.test(note)), []);
      assert.equal(prompts().length, 1, "only the agent was started, no juror");
    });
  }
}

test("a normal project: records, work list and gate as before, no notice", alone, async (t) => {
  const { project } = isolated(t);
  putJobs(join(project, ".pi/workforce/jobs"));
  await normal(await host(project), project);
});

async function normal(h: Awaited<ReturnType<typeof host>>, project: string): Promise<void> {
  const own = join(project, ".pi/workforce/jobs/handoff-own/JOB.md");
  await h.emit("session_start", { reason: "startup" });
  await h.ask(ASK);
  const sections = await h.prompt();
  assert.match(sections["workforce-work-list"], /pump/);
  assert.match(sections["workforce-org"], /tester/);
  assert.match(sections["workforce-org"], /A work-list row waiting on one of our own agents is not blocked/);
  assert.match(h.told(), /Use only workforce_done/);
  assert.match(h.told(), /"name":"workforce"/);
  await h.run("npm test", "ok");
  const agent = await h.tool("subagent", agentCall, { hasUI: false });
  assert.equal(agent.details.status, "completed", JSON.stringify(agent));
  assert.ok(existsSync(agent.details.transcriptPath));
  if (existsSync(own)) writeFileSync(own, job(S) + "- more\n");
  assert.equal((await h.reply(DONE))?.continue, true, "a finished claim without evidence is not let through");
  const [issue] = loadSessionIssues(project, S);
  assert.equal(issue.ask.includes("pump"), true);
  assert.equal(issue.spawns[0].state, "returned");
  for (const name of ["asks", "issues", "ledger", "owners", "children", "last-good"]) {
    assert.ok(readdirSync(join(project, ".pi/workforce", name)).length, name);
  }
  if (existsSync(own)) assert.match(readFileSync(own, "utf8"), /^model: stub\/stub$/m);
  assert.deepEqual(h.notes.filter((note) => ABOUT.test(note)), []);
  assert.deepEqual(h.notes.filter((note) => /Workforce warning/.test(note)), []);
}

test("the project folder and what lies above it may be links", alone, async (t) => {
  const { root, project } = isolated(t);
  mkdirSync(join(root, "disk"));
  renameSync(project, join(root, "disk/real"));
  symlinkSync(join(root, "disk/real"), project);
  await normal(await host(project), project);
  mkdirSync(join(root, "disk/other"));
  symlinkSync(join(root, "disk"), join(root, "above"));
  await normal(await host(join(root, "above/other")), join(root, "above/other"));
});

test("home as the project, with an agent folder that is a link", alone, async (t) => {
  const { root, project, agent } = isolated(t);
  mkdirSync(join(project, ".pi"));
  renameSync(agent, join(root, "dotfiles"));
  symlinkSync(join(root, "dotfiles"), join(project, ".pi/agent"));
  Object.assign(process.env, { HOME: project, PI_CODING_AGENT_DIR: join(project, ".pi/agent") });
  await normal(await host(project), project);
  const result = await setModelMode({ cwd: project, mode: "single", typed: true } as any);
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(readFileSync(modelModesPaths(project).user, "utf8")).mode, "single");
});

for (const link of [".pi", ".pi/workforce/children"]) {
  test(`${link} is a link: an agent in the background brings its result, and goes on when asked`, alone, async (t) => {
    const { project } = isolated(t);
    const target = linkTo(project, link, "outside");
    const before = contents(target);
    const h = await host(project);
    await h.emit("input", { source: "interactive", text: ASK });
    const arrived = async (count: number) => {
      for (let waited = 0; waited < 10_000 && h.messages.length < count; waited += 20) await new Promise((done) => setTimeout(done, 20));
      assert.equal(h.messages.length, count, h.notes.join("\n"));
      assert.match(JSON.stringify(h.messages.at(-1)), /ok: yes/);
    };
    const started = await h.tool("subagent", agentCall);
    assert.ok(!started.isError, JSON.stringify(started));
    await arrived(1);
    const again = await h.tool("subagent", { ...agentCall, prompt: "Go on", resume: started.details.spawnId });
    assert.ok(!again.isError, JSON.stringify(again));
    await arrived(2);
    assert.deepEqual(contents(target), before);
    assert.equal(h.notes.filter((note) => /Workforce/.test(note)).length, 1, h.notes.join("\n"));
    await h.emit("session_shutdown", { reason: "quit" });
  });
}

test("without a work list an \"Issue:\" line holds no row, refuses no resume and is not talked about", alone, async (t) => {
  const { project } = isolated(t);
  linkTo(project, ".pi/workforce/issues", "outside");
  const h = await host(project);
  await h.emit("input", { source: "interactive", text: ASK });
  const order = { ...agentCall, prompt: "Issue: i1 items 7\nTest the pump" };
  const started = await h.tool("subagent", order);
  for (let waited = 0; waited < 10_000 && !h.messages.length; waited += 20) await new Promise((done) => setTimeout(done, 20));
  const again = await h.tool("subagent", { ...order, resume: started.details.spawnId });
  for (const answer of [started, again]) {
    assert.equal(answer.details.status, "running", JSON.stringify(answer));
    assert.doesNotMatch(answer.content[0].text, /issue i1|It (?:holds|keeps)|Issue:/);
  }
  await h.emit("session_shutdown", { reason: "quit" });
});

for (const place of ["outside", "inside"] as const) {
  test(`.pi/workforce/jobs is a link, ${place}: only the handoffs there stay as they are`, alone, async (t) => {
    const { project } = isolated(t);
    const target = linkTo(project, ".pi/workforce/jobs", place);
    const h = await host(project);
    await h.emit("session_start", { reason: "startup" });
    await h.ask(ASK);
    await h.prompt();
    await h.run("npm test", "ok");
    writeFileSync(join(target, "handoff-own/JOB.md"), job(S) + "- more\n");
    const before = contents(target);
    assert.equal((await h.reply(DONE))?.continue, true, "work list and gate are on");
    await h.reply(DONE);
    assert.deepEqual(contents(target), before);
    const about = h.notes.filter((note) => ABOUT.test(note));
    assert.equal(about.length, 1, h.notes.join("\n"));
    assert.match(about[0], /writes nothing in \.pi\/workforce\/jobs, because it is a link/);
  });
}

test("a folder that becomes a link during a session, and a real one again", alone, async (t) => {
  const { root, project, prompts } = isolated(t);
  const h = await host(project);
  await h.ask(ASK);
  await h.prompt();
  await h.run("npm test", "ok");
  const records = join(project, ".pi/workforce");
  renameSync(records, join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), records);
  const before = contents(join(root, "elsewhere"));
  await h.run("npm test", "ok");
  for (let turn = 0; turn < 3; turn += 1) assert.ok(!(await h.reply(DONE))?.continue);
  await h.ask("And now paint the door");
  assert.equal((await h.prompt()).workforce, undefined);
  assert.doesNotMatch(h.told(), LIST);
  assert.ok(!(await h.reply(DONE))?.continue);
  assert.deepEqual(contents(join(root, "elsewhere")), before);
  assert.deepEqual(prompts(), []);
  assert.equal(h.notes.filter((note) => ABOUT.test(note)).length, 1, h.notes.join("\n"));
  unlinkSync(records);
  cpSync(join(root, "elsewhere"), records, { recursive: true });
  await h.ask("Now build the fence and test it");
  assert.match((await h.prompt())["workforce-work-list"], /fence/);
  assert.match(h.told(), /Use only workforce_done/, "the tool is back with the work list");
  assert.equal(loadSessionIssues(project, S).length, 2);
});

test("a request to wait: without a work list nothing asks about it or judges it", alone, async (t) => {
  const { project, prompts } = isolated(t);
  linkTo(project, ".pi/workforce", "outside");
  const h = await host(project);
  await h.ask("Fix the pump and test it. Wait with the door until I say go");
  await h.prompt();
  assert.doesNotMatch(h.told(), /\bheld\b|frees it/);
  for (const reply of ["I wait with the door.", DONE]) {
    const result = await h.reply(reply);
    assert.ok(!result?.continue && !JSON.stringify(result ?? "").includes(HOLD_LINE), JSON.stringify(result));
  }
  await h.ask("go");
  assert.deepEqual(h.sent, []);
  assert.deepEqual(prompts(), []);
});

test("workforce_done stays away when it was the user who switched it off", alone, async (t) => {
  const { project } = isolated(t);
  const h = await host(project);
  h.active(["read"]);
  await h.ask(ASK);
  await h.prompt();
  assert.deepEqual(h.active(), ["read"]);
});

test("the notice comes once in each session of one process", alone, async (t) => {
  for (const link of [".pi", ".pi/workforce/ledger", ".pi/workforce/jobs"]) {
    const { project } = isolated(t);
    const target = linkTo(project, link, "outside");
    const h = await host(project);
    const about = () => h.notes.filter((note) => ABOUT.test(note)).length;
    const turns = async (session: string) => {
      for (let turn = 0; turn < 2; turn += 1) {
        await h.ask(ASK);
        await h.prompt();
        await h.run("npm test", "ok");
        if (link.endsWith("jobs")) {
          mkdirSync(join(target, `handoff-${session}`), { recursive: true });
          writeFileSync(join(target, `handoff-${session}/JOB.md`), job(session) + `- ${turn}\n`);
        }
        await h.reply(DONE);
      }
    };
    await h.emit("session_start", { reason: "startup" });
    await turns(S);
    assert.equal(about(), 1, h.notes.join("\n"));
    await h.another("ses-second");
    await turns("ses-second");
    assert.equal(about(), 2, h.notes.join("\n"));
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a handoff that git tracks: the user is asked first, as in a project with real folders", alone, async (t) => {
  const { root, project } = isolated(t);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: project, stdio: "ignore" });
  putJobs(join(project, ".pi/workforce/jobs"));
  git("init", "-q");
  git("add", "-A", "-f");
  git("commit", "-qm", "one");
  const said = spawnSync(fileURLToPath(new URL("../bin/pwf", import.meta.url)), ["handoff", "load", join(project, JOB), "--asks", join(root, "asks.json")], { encoding: "utf8" });
  assert.equal(said.status, 3);
  linkTo(project, ".pi/workforce/asks", "outside");
  const h = await host(project);
  await h.command("handoff", JOB);
  assert.deepEqual(h.sent, []);
  assert.equal(h.notes.at(-1), said.stderr.trim(), "in the words of the program");
  await h.command("handoff", `continue from ${JOB} and also paint the fence`);
  assert.equal(h.notes.at(-1), said.stderr.trim());
  assert.match(h.sent.pop()!, /^continue from \S+ and also paint the fence\n\nThis handoff was not loaded: [\s\S]*Do not load it unless the user says so; do the rest/);
  await h.command("handoff", `${JOB} --tracked-ok`);
  assert.match(h.sent.pop()!, /^\/skill:handoff .*handoff-1 --tracked-ok\n\nNo work list here/);
  // Without rows the skill asks, there as here: nothing tells the model to read on.
  rmSync(join(project, JOB, "items.json"));
  await h.command("handoff", JOB);
  assert.doesNotMatch(h.sent.pop()!, /JOB\.md|go on from/);
  // One that was written here is picked up at once.
  putJobs(join(project, ".pi/workforce/jobs"));
  git("rm", "-r", "-q", "--cached", ".pi/workforce/jobs");
  await h.command("handoff", JOB);
  assert.match(h.sent.pop()!, /^\/skill:handoff .*handoff-1\n\nNo work list here/);
});

test("one record folder that becomes a link just before the reply: the turn ends, nothing is judged", alone, async (t) => {
  for (const name of ["gate", "jury", "widen", "children"]) {
    const { project, prompts } = isolated(t);
    const h = await host(project);
    await h.ask(ASK);
    await h.prompt();
    await h.run("npm test", "ok");
    rmSync(join(paths(project).root, name), { recursive: true, force: true });
    const target = linkTo(project, `.pi/workforce/${name}`, "outside");
    const before = contents(target);
    assert.ok(!(await h.reply(DONE))?.continue, name);
    assert.deepEqual(contents(target), before);
    assert.deepEqual(prompts(), []);
    assert.equal(h.notes.filter((note) => ABOUT.test(note)).length, 1, h.notes.join("\n"));
  }
});

test("a handoff with more words, a blueprint and a request behind /workforce", alone, async (t) => {
  const { project } = isolated(t);
  const target = linkTo(project, ".pi", "outside");
  const before = contents(target);
  writeFileSync(join(project, "plan.md"), "# Plan\n\n## Steps\n\n- [ ] Build the fence\n");
  const h = await host(project);
  await h.command("handoff", `${JOB} and then paint the fence`);
  assert.match(h.sent[0], /paint the fence/);
  await h.command("blueprint", "load plan.md");
  assert.match(h.notes.at(-1)!, /plan\.md.*is a link/);
  await h.command("workforce", "paint the fence as well");
  assert.match(h.sent.at(-1)!, /paint the fence as well/);
  assert.deepEqual(contents(target), before);
});

test("the model mode of a project is not written through a link, the user's own one is", alone, async (t) => {
  for (const [link, broken] of [[".pi", false], [".pi/workforce", false], [".pi", true]] as const) {
    const { project } = isolated(t);
    const target = linkTo(project, link, "outside");
    mkdirSync(paths(project).root, { recursive: true });
    if (broken) writeFileSync(modelModesPaths(project).project, "{ broken");
    const before = contents(target);
    for (const typed of [true, false]) {
      await assert.rejects(setModelMode({ cwd: project, scope: "project", mode: "single", typed } as any), ABOUT);
    }
    assert.deepEqual(contents(target), before);
    const h = await host(project);
    await h.command("model-mode", "single --project");
    await h.command("model-mode", "single --project");
    assert.equal(h.notes.filter((note) => /did nothing: .*is a link/.test(note)).length, 2, "a command is answered each time");
    const all = setModelMode({ cwd: project, mode: "single", typed: true } as any);
    if (broken) await assert.rejects(all, /is a link.*not valid JSON/s);
    else {
      assert.equal((await all).ok, true);
      assert.ok(existsSync(modelModesPaths(project).user));
    }
    assert.deepEqual(contents(target), before);
  }
});

test("a linked .pi/workforce frees no other folder of the project from the delegation rule", alone, (t) => {
  const { project } = isolated(t);
  // The temp folder is exempt too, unless the project lies in it.
  mkdirSync(join(project, "src"));
  mkdirSync(join(project, ".pi/workforce"), { recursive: true });
  assert.equal(path_exempt(".pi/workforce/note.md", project), true);
  rmSync(join(project, ".pi/workforce"), { recursive: true });
  for (const to of ["../src", ".."]) {
    symlinkSync(to, join(project, ".pi/workforce"));
    assert.equal(path_exempt("src/a.ts", project), false, to);
    assert.equal(path_exempt(".pi/workforce/a.ts", project), false, to);
    unlinkSync(join(project, ".pi/workforce"));
  }
});

test("each way to write stops before it makes anything", alone, (t) => {
  const { root, project } = isolated(t);
  const ways: Array<[string, (file: string) => unknown]> = [
    ["writeOwnedJson", (file) => writeOwnedJson(project, file, {}, "test")],
    ["writeOwnedText", (file) => writeOwnedText(project, file, "", "test")],
    ["writeOwnedFile", (file) => writeOwnedFile(project, file, join(root, "thresholds.json"), "test")],
    ["writeOwnedJsonAdopting", (file) => writeOwnedJsonAdopting(project, file, {}, "test")],
    ["writeOwnedTextAdopting", (file) => writeOwnedTextAdopting(project, file, "", "test")],
    ["appendOwnedJsonl", (file) => appendOwnedJsonl(project, file, {}, "test")],
  ];
  for (const link of [".pi", ".pi/workforce", ".pi/workforce/ledger", ".pi/workforce/ledger/deep", ".pi/workforce/owners"]) {
    const target = linkTo(project, link, "outside");
    const before = [contents(target), contents(project)];
    for (const [name, write] of ways) {
      assert.throws(() => write(join(paths(project).ledger, "deep/a.jsonl")), ABOUT, `${name} ${link}`);
      assert.deepEqual([contents(target), contents(project)], before, `${name} ${link}`);
    }
    if (!/ledger|owners/.test(link)) assert.throws(() => withStateLock(project, () => assert.fail("ran")), ABOUT);
    assert.deepEqual([contents(target), contents(project)], before);
    rmSync(target, { recursive: true });
    rmSync(join(project, ".pi"), { recursive: true });
  }
  const target = linkTo(project, ".pi/workforce/last-good", "outside");
  const before = contents(target);
  const asks = join(paths(project).asks, "s.i1.json");
  const list = '{"version":1,"issue":"i1","title":"","items":[{"ask":"a","status":"open"}]}';
  assert.equal(saveLastGood(project, asks, list), false);
  rememberRows(project, asks, list);
  assert.deepEqual(contents(target), before);
});

test("the check looks at the folders below the project only, and anew each time", alone, (t) => {
  const { root, project } = isolated(t);
  const ledger = paths(project).ledger;
  assert.equal(linkedFolder(project, ledger), undefined);
  mkdirSync(join(project, ".pi/workforce"), { recursive: true });
  symlinkSync(root, ledger);
  assert.equal(linkedFolder(project, ledger), ledger);
  assert.equal(linkedFolder(project, paths(project).asks, ledger), ledger);
  assert.equal(linkedFolder(ledger, join(ledger, "agent")), undefined);
  unlinkSync(ledger);
  assert.equal(linkedFolder(project, ledger), undefined);
});
