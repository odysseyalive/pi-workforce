import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activityCounts, listSessionScripts } from "../pwf/plugin/activity.ts";
import { heavyRunCommand, registerBackgroundJob, wrapHeavyBackgroundCommand, wrapHeavyForegroundCommand } from "../pwf/plugin/background.ts";
import { registerGuards } from "../pwf/plugin/guards.ts";
import { deriveScriptDescription, describeScriptCommand, extractScriptDescription, heavyAdvisory, scriptDescriptionFromStored, SCRIPT_DESCRIPTION_GUIDANCE } from "../pwf/plugin/heavy.ts";
import { renderActivityLine } from "../pwf/plugin/worklist.ts";

const DEAD_PID = 999999999;
const LONG_DESC = "Run the long analysis script over all project fixture files carefully now";

function isolated(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "WORKFORCE_HEAVY_DIR" || key === "WORKFORCE_BG_DIR" ||
        key === "WORKFORCE_HEAVY_JOBS" || key === "HOME" || key === "PI_CODING_AGENT_DIR") {
      saved.set(key, process.env[key]);
    }
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-scripts-test-"));
  const project = join(root, "project");
  const heavy = join(root, "heavy");
  const bg = join(root, "bg");
  mkdirSync(project, { recursive: true });
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.WORKFORCE_HEAVY_JOBS = "1";
  delete process.env.PI_WORKFORCE_BG;
  delete process.env.PI_WORKFORCE_DEPTH;
  delete process.env.PI_WORKFORCE_CHILD;
  delete process.env.PI_WORKFORCE_JUROR;
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, heavy, bg };
}

function writeState(dir: string, state: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
}

function processStartTime(pid: number): number {
  const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = raw.lastIndexOf(")");
  return Number(raw.slice(close + 2).trim().split(/\s+/)[19]);
}

test("script descriptions parse first-line comments and fall back without showing raw commands", () => {
  assert.equal(extractScriptDescription("# Build the docs\npython3 build_docs.py"), "Build the docs");
  assert.equal(extractScriptDescription("#!/bin/sh\npytest -q"), "");
  assert.equal(describeScriptCommand("# Run the parser tests\npytest -q"), "Run the parser tests");
  assert.equal(describeScriptCommand(`# ${LONG_DESC}\npytest`).endsWith("..."), true);
  assert.ok(describeScriptCommand(`# ${LONG_DESC}\npytest`).length <= 50);
  assert.equal(extractScriptDescription("# I1 fix the tests\npytest"), "fix the tests");
  assert.equal(deriveScriptDescription("pytest -q tests/test_a.py"), "Run the tests");
  assert.equal(deriveScriptDescription("npm test"), "Run the tests");
  assert.equal(deriveScriptDescription("python3 long.py --flag"), "Run long.py");
  assert.equal(deriveScriptDescription("./long.py"), "Run long.py");
  assert.equal(deriveScriptDescription("bash scripts/build.sh"), "Run build.sh");
  assert.equal(deriveScriptDescription("npm run build"), "Build the project");
  assert.equal(deriveScriptDescription("cargo build"), "Build the project");
  assert.equal(deriveScriptDescription("git status"), "Run a git command");
  assert.equal(deriveScriptDescription("python3 -c 'print(1)'"), "Run a python3 command");
  assert.equal(describeScriptCommand("cd /tmp && sleep 5"), "Run a sleep command");
  assert.equal(/long\.py/.test(deriveScriptDescription("git status")), false);
  assert.equal(scriptDescriptionFromStored({ label: "test" }), "Run the tests");
  assert.equal(scriptDescriptionFromStored({ label: "long.py" }), "Run long.py");
  assert.equal(scriptDescriptionFromStored({ label: "bash-abcdef1234" }), "Run a command");
  assert.equal(scriptDescriptionFromStored({ command: "pytest -q", label: "x" }), "Run the tests");
  assert.equal(scriptDescriptionFromStored({ description: "  Compile shaders  " }), "Compile shaders");
});

test("script description guidance asks for a first-line verb comment", () => {
  assert.match(SCRIPT_DESCRIPTION_GUIDANCE, /first line/i);
  assert.match(SCRIPT_DESCRIPTION_GUIDANCE, /# <three to six plain words starting with a verb>/);
  assert.match(SCRIPT_DESCRIPTION_GUIDANCE, /No codes, ids, hashes, paths or flags/i);
});

test("shared session script list matches the Running count across background jobs and heavy tickets", { concurrency: false }, (t) => {
  const { project, heavy, bg } = isolated(t);
  const started = processStartTime(process.pid);
  const now = new Date().toISOString();
  writeState(heavy, {
    version: 1,
    active: [
      { id: "active-own", pid: process.pid, state: "active", session: "own", label: "heavy", description: "Compile shaders", started: now },
      { id: "active-dead", pid: DEAD_PID, state: "active", session: "own", label: "heavy", started: now },
      { id: "active-other", pid: process.pid, state: "active", session: "other", label: "heavy", started: now },
    ],
    queue: [
      { id: "queued-own", pid: process.pid, state: "queued", session: "own", label: "test", started: now },
      { id: "queued-dead", pid: DEAD_PID, state: "queued", session: "own", label: "test", started: now },
      { id: "queued-other", pid: process.pid, state: "queued", session: "other", label: "test", started: now },
    ],
    notices: [],
  });
  writeState(bg, {
    version: 1,
    jobs: [
      { id: "bg-own", pid: process.pid, startTime: started, state: "running", session: "own", label: "bash-abcdef1234", started: now },
      { id: "bg-done", pid: process.pid, startTime: started, state: "done", session: "own", label: "test", started: now },
      { id: "bg-dead", pid: DEAD_PID, startTime: 1, state: "running", session: "own", label: "test", started: now },
      { id: "bg-other", pid: process.pid, startTime: started, state: "running", session: "other", label: "test", started: now },
    ],
    notices: [],
  });
  const scripts = listSessionScripts(project, "own");
  assert.equal(scripts.length, 3);
  assert.deepEqual(scripts.map((row) => row.id).sort(), ["active-own", "bg-own", "queued-own"]);
  const byId = new Map(scripts.map((row) => [row.id, row]));
  assert.equal(byId.get("active-own")!.description, "Compile shaders");
  assert.equal(byId.get("active-own")!.state, "running");
  assert.equal(byId.get("queued-own")!.description, "Run the tests");
  assert.equal(byId.get("queued-own")!.state, "waiting-heavy");
  assert.equal(byId.get("bg-own")!.description, "Run a command");
  assert.notEqual(byId.get("bg-own")!.description, "bash-abcdef1234");
  for (const row of scripts) {
    assert.equal(row.live, true);
    assert.ok(row.elapsedSeconds >= 0);
  }
  const counts = activityCounts(project, "own");
  assert.equal(counts.runningScripts, scripts.length);
  assert.equal(counts.waitingHeavy, 1);
  assert.equal(renderActivityLine(counts), "Running: 3 scripts (1 waiting for the heavy queue)");
  assert.equal(listSessionScripts(project, "other").length, 3);
  assert.equal(activityCounts(project, "missing").runningScripts, 0);
  // Finished scripts leave the list.
  writeState(bg, { version: 1, jobs: [], notices: [] });
  writeState(heavy, { version: 1, active: [], queue: [], notices: [] });
  assert.deepEqual(listSessionScripts(project, "own"), []);
  assert.equal(activityCounts(project, "own").runningScripts, 0);
});

test("background and heavy wrappers pass --description from the command comment or fallback", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const options = {
    command: "# Build the release bundle\nnpm run build",
    sidecar: join(project, ".pi", "workforce", "bin", "wf-heavy"),
    logPath: join(project, "logs", "heavy.log"),
    session: "ses-desc",
    digest: "digest",
    label: "heavy",
    lane: "cpu" as const,
    requestId: "req-desc",
  };
  assert.match(heavyRunCommand(options), /--description 'Build the release bundle'/);
  assert.match(wrapHeavyForegroundCommand(options), /--description 'Build the release bundle'/);
  assert.match(wrapHeavyBackgroundCommand(options), /--description 'Build the release bundle'/);
  assert.match(heavyRunCommand({ ...options, command: "pytest -q", description: undefined }), /--description 'Run the tests'/);
  assert.match(wrapHeavyForegroundCommand({ ...options, command: "pytest -q", description: undefined, timeoutSeconds: 5 }),
    /--description 'Run the tests'/);

  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["wf-heavy", "wf-bg-watch"]) {
    copyFileSync(join(process.cwd(), "pwf", "bin", name), join(bin, name));
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(project, "load"), "0.0 0.0 0.0 1/1 1\n");
  process.env.WORKFORCE_LOADAVG_FILE = join(project, "load");
  const advisory = heavyAdvisory(project, "ses-desc", "# Compile shaders\nmake", process.pid, undefined);
  assert.equal(advisory.degraded, undefined);
  const heavyState = JSON.parse(readFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), "utf8"));
  assert.equal(heavyState.active[0].description, "Compile shaders");

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    const started = processStartTime(child.pid!);
    const message = registerBackgroundJob(project, "ses-desc", child.pid!, "pytest -q", undefined, undefined);
    assert.match(message, /tracked background pid/);
    const bgState = JSON.parse(readFileSync(join(process.env.WORKFORCE_BG_DIR!, "state.json"), "utf8"));
    assert.equal(bgState.jobs[0].description, "Run the tests");
    const cleanup = JSON.parse(readFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), "utf8"));
    assert.equal(cleanup.active[0].startTime === undefined || typeof cleanup.active[0].startTime === "number", true);
    assert.ok(started > 0);
  } finally {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
});

function installScriptSidecars(project: string): void {
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["wf-heavy", "wf-bg-watch"]) {
    copyFileSync(join(process.cwd(), "pwf", "bin", name), join(bin, name));
    chmodSync(join(bin, name), 0o755);
  }
}

function scriptGuardHarness(project: string, session: string) {
  const handlers = new Map<string, any>();
  const messages: any[] = [];
  const pi: any = {
    on(event: string, handler: any) { handlers.set(event, handler); },
    sendMessage(message: any, options: any) { messages.push({ message, options }); return Promise.resolve(); },
  };
  registerGuards(pi, {});
  const ctx = {
    cwd: project, hasUI: true,
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {} },
  };
  return { handlers, ctx, messages };
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error: any) { return error?.code === "EPERM"; }
}

function bgJobs(): any[] {
  try {
    const state = JSON.parse(readFileSync(join(process.env.WORKFORCE_BG_DIR!, "state.json"), "utf8"));
    return Array.isArray(state.jobs) ? state.jobs : [];
  } catch { return []; }
}

function resetBgState(): void {
  writeState(process.env.WORKFORCE_BG_DIR!, { version: 1, jobs: [], notices: [] });
}

async function stopJobs(pids: number[]): Promise<void> {
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  const start = Date.now();
  while (pids.some((pid) => processAlive(pid)) && Date.now() - start < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function runObservedCommand(harness: any, project: string, callId: string, command: string) {
  const input: any = { command };
  await harness.handlers.get("tool_call")({ toolName: "bash", toolCallId: callId, input }, harness.ctx);
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: project, env: process.env, encoding: "utf8", timeout: 15000,
  });
  const toolResult = await harness.handlers.get("tool_result")({
    toolName: "bash", toolCallId: callId, input,
    content: [{ type: "text", text: run.stdout }],
  }, harness.ctx);
  const visible = toolResult ? toolResult.content.map((b: any) => b.text).join("") : run.stdout;
  return { input, run, toolResult, visible };
}

function writeSlowScript(project: string, name: string): void {
  writeFileSync(join(project, name), "import time\ntime.sleep(30)\n");
}

test("S2 real leftover scripts are tracked for & mid-command, two jobs, nohup, setsid, and trailing & with per-job descriptions", { concurrency: false, timeout: 30000 }, async (t) => {
  const { project } = isolated(t);
  installScriptSidecars(project);
  writeSlowScript(project, "slow_report.py");
  writeSlowScript(project, "slow_summary.py");
  const session = "ses-s2-real";
  const harness = scriptGuardHarness(project, session);
  try {
    const scenarios: Array<{ name: string; command: string; expectCount: number; expectDescriptions: string[]; log?: string }> = [
      { name: "amp-middle", command: "python3 slow_report.py & echo started", expectCount: 1, expectDescriptions: ["Run slow_report.py"] },
      { name: "two-jobs", command: "python3 slow_report.py & python3 slow_summary.py & echo started", expectCount: 2, expectDescriptions: ["Run slow_report.py", "Run slow_summary.py"] },
      { name: "nohup", command: "nohup python3 slow_report.py > slow_report.log 2>&1 & echo \"pid $!\"", expectCount: 1, expectDescriptions: ["Run slow_report.py"], log: "slow_report.log" },
      { name: "setsid", command: "setsid python3 slow_report.py & echo started", expectCount: 1, expectDescriptions: ["Run slow_report.py"] },
      { name: "trailing", command: "python3 slow_report.py &", expectCount: 1, expectDescriptions: ["Run slow_report.py"] },
    ];
    for (const scenario of scenarios) {
      resetBgState();
      const result = await runObservedCommand(harness, project, `call-${scenario.name}`, scenario.command);
      assert.equal(result.run.status, 0, `${scenario.name}: ${result.run.stderr}`);
      const scripts = listSessionScripts(project, session);
      assert.equal(scripts.length, scenario.expectCount, scenario.name);
      assert.deepEqual(scripts.map((row) => row.description).sort(), scenario.expectDescriptions.slice().sort(), scenario.name);
      const counts = activityCounts(project, session);
      assert.equal(counts.runningScripts, scenario.expectCount, scenario.name);
      assert.equal(counts.background, scenario.expectCount, scenario.name);
      const jobs = bgJobs();
      assert.equal(jobs.length, scenario.expectCount, scenario.name);
      assert.deepEqual(jobs.map((job) => job.description).sort(), scenario.expectDescriptions.slice().sort(), scenario.name);
      for (const job of jobs) assert.equal(processAlive(job.pid), true, `${scenario.name}: job pid stays alive`);
      if (scenario.name === "nohup") {
        assert.match(result.visible.trim(), /^pid \d+$/);
        assert.ok(String(jobs[0].log).endsWith(scenario.log!));
      } else if (scenario.name === "trailing") {
        assert.match(result.visible.trim(), /^Running in background \(pid \d+\)\.$/);
      } else {
        assert.equal(result.visible.trim(), "started", `${scenario.name}: normal output is preserved`);
        assert.equal(result.visible.includes("PWF_"), false, `${scenario.name}: internal markers stay hidden`);
      }
      await stopJobs(jobs.map((job) => job.pid));
    }
  } finally {
    await stopJobs(bgJobs().map((job) => job.pid));
  }
});

test("S2 non-auto-wrapped commands are observed, silent commands register nothing, and exit status is preserved", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t);
  installScriptSidecars(project);
  const session = "ses-s2-light";
  const harness = scriptGuardHarness(project, session);
  try {
    resetBgState();
    const light = await runObservedCommand(harness, project, "call-light-leftover", "tail -f /dev/null & echo ready");
    assert.equal(light.run.status, 0);
    assert.equal(light.visible.trim(), "ready", "marker lines are stripped from normal output");
    const scripts = listSessionScripts(project, session);
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].description, "Run a tail command");
    assert.equal(activityCounts(project, session).runningScripts, 1);
    assert.equal(bgJobs().length, 1);
    await stopJobs(bgJobs().map((job) => job.pid));

    resetBgState();
    const none = await runObservedCommand(harness, project, "call-nothing", "printf nothing-left");
    assert.equal(none.run.status, 0);
    assert.equal(none.run.stdout, "nothing-left");
    assert.equal(listSessionScripts(project, session).length, 0);
    assert.equal(activityCounts(project, session).runningScripts, 0);
    assert.equal(bgJobs().length, 0);

    const failed = await runObservedCommand(harness, project, "call-exit", "sh -c 'printf out; exit 7'");
    assert.equal(failed.run.status, 7, "exit status is preserved");
    assert.equal(failed.run.stdout, "out");
    assert.equal(listSessionScripts(project, session).length, 0);
  } finally {
    await stopJobs(bgJobs().map((job) => job.pid));
  }
});

test("S2 leftover script end produces a background notice and keeps the session busy while running", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t);
  installScriptSidecars(project);
  process.env.WORKFORCE_BG_NOTIFY_MS = "40";
  writeSlowScript(project, "slow_finish.py");
  const session = "ses-s2-end";
  const harness = scriptGuardHarness(project, session);
  try {
    resetBgState();
    const result = await runObservedCommand(harness, project, "call-slow-finish", "python3 slow_finish.py & echo started");
    assert.equal(result.run.status, 0);
    assert.equal(activityCounts(project, session).runningScripts, 1);
    const jobs = bgJobs();
    assert.equal(jobs.length, 1);
    await stopJobs([jobs[0].pid]);
    const event: any = { systemPromptOptions: { sections: {} }, systemPrompt: "base" };
    await harness.handlers.get("before_agent_start")(event, harness.ctx);
    assert.match(String(event.systemPromptOptions.sections["workforce-bg"] ?? ""), /Background job ended/);
    const after = bgJobs();
    assert.equal(after[0].state, "done");
    assert.equal(activityCounts(project, session).runningScripts, 0);
  } finally {
    await stopJobs(bgJobs().map((job) => job.pid));
  }
});

test("guards pass the extracted description into wf-heavy run and wf-bg-watch registration", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["wf-heavy", "wf-bg-watch"]) {
    copyFileSync(join(process.cwd(), "pwf", "bin", name), join(bin, name));
    chmodSync(join(bin, name), 0o755);
  }
  const handlers = new Map<string, any>();
  registerGuards({
    on(event: string, handler: any) { handlers.set(event, handler); },
    sendMessage: async () => {},
  } as any, {});
  const ctx = {
    cwd: project, hasUI: false,
    sessionManager: { getSessionId: () => "ses-guards" },
    ui: { notify() {}, setWidget() {}, setStatus() {} },
  };
  const input = { command: "# Run the heavy benchmark\nffmpeg -version" };
  const result = await handlers.get("tool_call")({
    toolName: "bash", toolCallId: "call-desc-heavy", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.match(input.command, /wf-heavy/);
  assert.match(input.command, /--description 'Run the heavy benchmark'/);

  const bgInput = { command: "sleep 10 &" };
  await handlers.get("tool_call")({ toolName: "bash", toolCallId: "call-desc-bg", input: bgInput }, ctx);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    await handlers.get("tool_result")({
      toolName: "bash", toolCallId: "call-desc-bg", input: bgInput,
      content: [{ type: "text", text: `\nPWF_BG_PID=${child.pid}\n` }],
    }, ctx);
    const bgState = JSON.parse(readFileSync(join(process.env.WORKFORCE_BG_DIR!, "state.json"), "utf8"));
    assert.equal(bgState.jobs[0].description, "Run a sleep command");
  } finally {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
});
