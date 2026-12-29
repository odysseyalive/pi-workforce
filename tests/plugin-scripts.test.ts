import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activityCounts, listSessionScripts } from "../pwf/plugin/activity.ts";
import { buildScriptListRows, createAgentListState } from "../pwf/plugin/agents-ui.ts";
import { heavyRunCommand, registerBackgroundJob, wrapHeavyBackgroundCommand, wrapHeavyForegroundCommand } from "../pwf/plugin/background.ts";
import { registerGuards } from "../pwf/plugin/guards.ts";
import { deriveScriptDescription, describeScriptCommand, extractScriptDescription, heavyAdvisory, isGenericBackgroundStartDescription, scriptDescriptionFromStored, SCRIPT_DESCRIPTION_GUIDANCE } from "../pwf/plugin/heavy.ts";
import { renderActivityLine } from "../pwf/plugin/worklist.ts";
import { ownInstall } from "./own-install.ts";

const DEAD_PID = 999999999;
const LONG_DESC = "Run the long analysis script over all project fixture files carefully now";

function isolated(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "WORKFORCE_HEAVY_DIR" || key === "WORKFORCE_BG_DIR" ||
        key === "WORKFORCE_SUBAGENTS_DIR" || key === "WORKFORCE_HEAVY_JOBS" || key === "HOME" || key === "PI_CODING_AGENT_DIR") {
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
  process.env.WORKFORCE_SUBAGENTS_DIR = join(root, "agents");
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
  assert.equal(describeScriptCommand("cd x && python3 slow_report.py"), "Run slow_report.py");
  assert.equal(describeScriptCommand("nohup python3 slow_report.py > log 2>&1 & echo pid"), "Run slow_report.py");
  assert.equal(describeScriptCommand("setsid python3 slow_report.py & echo started"), "Run slow_report.py");
  assert.equal(describeScriptCommand("while kill -0 $pid; do sleep 1; done"), "Wait for running scripts");
  assert.equal(describeScriptCommand("until kill -0 $pid; do tail -n 1 log; sleep 1; done"), "Wait for running scripts");
  const loopFallback = describeScriptCommand("for f in *.py; do python3 \"$f\"; done");
  assert.doesNotMatch(loopFallback, /\b(?:for|while|if|until|cd|sleep|do|done)\b/i);
  const ifFallback = describeScriptCommand("if test -f x; then python3 work.py; fi");
  assert.equal(ifFallback, "Run work.py");
  assert.equal(/long\.py/.test(deriveScriptDescription("git status")), false);
  assert.equal(scriptDescriptionFromStored({ label: "test" }), "Run the tests");
  assert.equal(scriptDescriptionFromStored({ label: "long.py" }), "Run long.py");
  assert.equal(scriptDescriptionFromStored({ label: "bash-abcdef1234" }), "Run a command");
  assert.equal(scriptDescriptionFromStored({ command: "pytest -q", label: "x" }), "Run the tests");
  assert.equal(scriptDescriptionFromStored({ description: "  Compile shaders  " }), "Compile shaders");
  assert.equal(describeScriptCommand("# Start the scripts in background\npython3 slow_report.py"), "Run slow_report.py");
  assert.equal(scriptDescriptionFromStored({ description: "Start three scripts in background", command: "python3 slow_report.py" }),
    "Run slow_report.py");
  assert.equal(isGenericBackgroundStartDescription("Start three scripts in background"), true);
  assert.equal(isGenericBackgroundStartDescription("Launch three jobs"), true);
  assert.equal(isGenericBackgroundStartDescription("Start the build in the background"), true);
  assert.equal(isGenericBackgroundStartDescription("I1 Start the scripts in background"), true);
  assert.equal(isGenericBackgroundStartDescription("Run slow_report.py"), false);
  assert.equal(isGenericBackgroundStartDescription("Run the parser tests"), false);
  assert.equal(isGenericBackgroundStartDescription("Build the project"), false);
});

test("script description guidance asks for the description parameter or a first-line verb comment", () => {
  assert.match(SCRIPT_DESCRIPTION_GUIDANCE, /description/);
  assert.match(SCRIPT_DESCRIPTION_GUIDANCE, /first line/i);
  assert.match(SCRIPT_DESCRIPTION_GUIDANCE, /# <three to six plain words starting with a verb>/);
  assert.match(SCRIPT_DESCRIPTION_GUIDANCE, /No codes, ids, hashes, paths or flags/i);
  assert.match(SCRIPT_DESCRIPTION_GUIDANCE, /what the script does/i);
});

test("explicit bash description is sanitized and takes precedence over command comments", { concurrency: false, timeout: 10000 }, async (t) => {
  const { project } = isolated(t);
  installScriptSidecars(project);
  const session = "ses-explicit-description";
  const harness = scriptGuardHarness(project, session);
  const input: any = { command: "# Old comment\nffmpeg -version", description: "  Compile the shaders  " };
  const blocked = await harness.handlers.get("tool_call")({
    toolName: "bash", toolCallId: "call-desc-explicit", input,
  }, harness.ctx);
  assert.equal(blocked, undefined);
  assert.match(input.command, /--description 'Compile the shaders'/);
  assert.doesNotMatch(input.command, /--description 'Old comment'/);

  writeSlowScript(project, "slow_report.py");
  resetBgState();
  const leftover = await runObservedCommand(harness, project, "call-desc-leftover",
    "python3 slow_report.py & echo started", "I1   Compile the report  ");
  assert.equal(leftover.run.status, 0);
  const jobs = bgJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].description, "Compile the report");
  await stopJobs(jobs.map((job: any) => job.pid));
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

async function runObservedCommand(harness: any, project: string, callId: string, command: string, description?: string) {
  const input: any = description === undefined ? { command } : { command, description };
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
        const lines = result.visible.trim().split("\n");
        assert.match(lines[0], /^pid \d+$/);
        assert.ok(String(jobs[0].log).endsWith(scenario.log!));
        assert.ok(result.visible.includes(String(jobs[0].log)));
        assert.match(result.visible, /Run slow_report\.py/);
        assert.match(result.visible, /still running/i);
        assert.match(result.visible, /MUST NOT be started again/i);
        assert.match(result.visible, /result will arrive by itself when it ends/i);
      } else if (scenario.name === "trailing") {
        assert.match(result.visible.trim(), /^Run slow_report\.py \(pid \d+\) is still running in the background\./);
        assert.match(result.visible, /MUST NOT be started again/i);
        assert.match(result.visible, /result will arrive by itself when it ends/i);
        assert.match(result.visible, /Log: /);
      } else {
        assert.match(result.visible.trim(), /^started/, `${scenario.name}: normal output is preserved`);
        for (const description of scenario.expectDescriptions) {
          assert.ok(result.visible.includes(description), `${scenario.name}: names ${description}`);
        }
        assert.match(result.visible, /still running/i, scenario.name);
        assert.match(result.visible, /MUST NOT be started again/i, scenario.name);
        assert.match(result.visible, /result will arrive by itself when it ends/i, scenario.name);
        assert.match(result.visible, /Log: /, scenario.name);
        assert.equal(result.visible.includes("PWF_"), false, `${scenario.name}: internal markers stay hidden`);
      }
      await stopJobs(jobs.map((job) => job.pid));
    }
  } finally {
    await stopJobs(bgJobs().map((job) => job.pid));
  }
});

test("S2d multi-script commands name each row from its own process; generic start-in-background descriptions give way to fallbacks", { concurrency: false, timeout: 30000 }, async (t) => {
  const { project } = isolated(t);
  installScriptSidecars(project);
  for (const name of ["slow_report.py", "build_index.py", "export_users.py"]) writeSlowScript(project, name);
  const session = "ses-s2d-descriptions";
  const harness = scriptGuardHarness(project, session);
  const scenarios: Array<{ name: string; command: string; description?: string; expect: string[] }> = [
    {
      name: "three-generic",
      command: "python3 slow_report.py & python3 build_index.py & python3 export_users.py & echo started",
      description: "I1 Start three scripts in background",
      expect: ["Run slow_report.py", "Run build_index.py", "Run export_users.py"],
    },
    {
      name: "two-specific-command-description",
      command: "python3 slow_report.py & python3 build_index.py & echo started",
      description: "Run the weekly reports",
      expect: ["Run slow_report.py", "Run build_index.py"],
    },
    {
      name: "single-generic",
      command: "python3 slow_report.py & echo started",
      description: "Start slow_report.py in the background",
      expect: ["Run slow_report.py"],
    },
    {
      name: "single-specific",
      command: "python3 slow_report.py & echo started",
      description: "Compile the weekly report",
      expect: ["Compile the weekly report"],
    },
  ];
  try {
    for (const scenario of scenarios) {
      resetBgState();
      const result = await runObservedCommand(harness, project, `call-s2d-${scenario.name}`,
        scenario.command, scenario.description);
      assert.equal(result.run.status, 0, `${scenario.name}: ${result.run.stderr}`);
      const jobs = bgJobs();
      assert.equal(jobs.length, scenario.expect.length, scenario.name);
      assert.deepEqual(jobs.map((job) => job.description).sort(), scenario.expect.slice().sort(), scenario.name);
      const rows = listSessionScripts(project, session);
      assert.deepEqual(rows.map((row) => row.description).sort(), scenario.expect.slice().sort(), scenario.name);
      assert.equal(new Set(rows.map((row) => row.description)).size, scenario.expect.length, `${scenario.name}: distinct rows`);
      for (const expected of scenario.expect) assert.ok(result.visible.includes(expected), `${scenario.name}: names ${expected}`);
      await stopJobs(jobs.map((job) => job.pid));
    }
  } finally {
    await stopJobs(bgJobs().map((job) => job.pid));
  }
});

test("S2f wait command with three nohup scripts shows one live row per script, counts agree, and one result arrives", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project, bg } = isolated(t);
  installScriptSidecars(project);
  const previousGrace = process.env.WORKFORCE_BG_GRACE_MS;
  process.env.WORKFORCE_BG_GRACE_MS = "150";
  t.after(() => {
    if (previousGrace === undefined) delete process.env.WORKFORCE_BG_GRACE_MS;
    else process.env.WORKFORCE_BG_GRACE_MS = previousGrace;
  });
  const scriptNames = ["slow_report.py", "build_index.py", "export_users.py"];
  for (const name of scriptNames) writeFileSync(join(project, name), "import time\ntime.sleep(2)\n");
  const session = "ses-s2f-wait";
  const harness = scriptGuardHarness(project, session);
  const cleanupPids: number[] = [];
  let sawEnded = false;
  try {
    resetBgState();
    const command = "nohup python3 slow_report.py & nohup python3 build_index.py & nohup python3 export_users.py & wait";
    const result = await runObservedCommand(harness, project, "call-s2f-wait", command);
    assert.equal(result.run.status, 0, result.run.stderr);
    assert.equal(result.visible.includes("PW__"), false, "internal markers stay hidden");
    const jobs = bgJobs();
    assert.equal(jobs.length, 1, "the wait command stays one tracked job");
    cleanupPids.push(jobs[0].pid);
    const rows = listSessionScripts(project, session);
    assert.equal(rows.length, 3, "one row per live script process under the tracked job");
    assert.deepEqual(rows.map((row) => row.description).sort(),
      ["Run slow_report.py", "Run build_index.py", "Run export_users.py"].sort());
    assert.equal(new Set(rows.map((row) => row.id)).size, 3, "row ids are distinct");
    for (const row of rows) {
      assert.equal(row.live, true);
      assert.equal(row.state, "running");
      assert.doesNotMatch(row.description, /\b(?:nohup|python3|wait)\b|slow_report\.py &/);
      const pid = Number(String(row.id).split(":").pop());
      if (Number.isInteger(pid) && pid > 0) cleanupPids.push(pid);
    }
    assert.equal(result.visible.includes("Run slow_report.py"), true);
    const counts = activityCounts(project, session);
    assert.equal(counts.runningScripts, 3);
    assert.equal(counts.background, 3);
    assert.equal(counts.heavy, 0);
    assert.equal(renderActivityLine(counts), "Running: 3 scripts");
    const tabRows = buildScriptListRows(rows, createAgentListState({ tab: "scripts" }), Date.now());
    assert.equal(tabRows.length, 3, "script tab rows agree with the Running count");
    const deadline = Date.now() + 8000;
    let lastEvent: any = { systemPromptOptions: { sections: {} }, systemPrompt: "base" };
    while (Date.now() < deadline) {
      lastEvent = { systemPromptOptions: { sections: {} }, systemPrompt: "base" };
      await harness.handlers.get("before_agent_start")(lastEvent, harness.ctx);
      if (/Background job ended/.test(String(lastEvent.systemPromptOptions.sections["workforce-bg"] ?? ""))) {
        sawEnded = true;
      }
      const stillRunning = listSessionScripts(project, session).length > 0 ||
        bgJobs().some((job: any) => job.state === "running");
      if (!stillRunning) break;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    assert.equal(listSessionScripts(project, session).length, 0, "script rows leave when the scripts end");
    const finalEvent: any = { systemPromptOptions: { sections: {} }, systemPrompt: "base" };
    await harness.handlers.get("before_agent_start")(finalEvent, harness.ctx);
    const finalNotices = String(finalEvent.systemPromptOptions.sections["workforce-bg"] ?? "");
    if (/Background job ended/.test(finalNotices)) sawEnded = true;
    assert.equal(sawEnded, true, "exactly one end notice for the wait command arrives");
    const after = bgJobs();
    assert.equal(after.length, 1, "still exactly one job result record");
    assert.equal(after[0].state, "done");
    assert.equal(activityCounts(project, session).runningScripts, 0);
    const state = JSON.parse(readFileSync(join(bg, "state.json"), "utf8"));
    assert.equal(state.jobs.length, 1);
  } finally {
    await stopJobs(cleanupPids);
    await stopJobs(bgJobs().map((job: any) => job.pid));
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
    assert.match(light.visible.trim(), /^ready/, "normal output is preserved and marker lines are stripped");
    assert.match(light.visible, /Run a tail command/);
    assert.match(light.visible, /still running/i);
    assert.match(light.visible, /MUST NOT be started again/i);
    assert.match(light.visible, /result will arrive by itself when it ends/i);
    assert.match(light.visible, /Log: /);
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
  // Long: the timer that wakes a quiet session must not take the notice before the prompt does.
  process.env.WORKFORCE_BG_NOTIFY_MS = "60000";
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
    const bgToken = /PWF_BG_TOKEN=([A-Za-z0-9_-]+)/.exec(bgInput.command)?.[1];
    assert.ok(bgToken, "explicit background wrapper carries a marker token");
    await handlers.get("tool_result")({
      toolName: "bash", toolCallId: "call-desc-bg", input: bgInput,
      content: [{ type: "text", text: `\nPWF_BG_PID=${child.pid} PWF_BG_TOKEN=${bgToken}\n` }],
    }, ctx);
    const bgState = JSON.parse(readFileSync(join(process.env.WORKFORCE_BG_DIR!, "state.json"), "utf8"));
    assert.equal(bgState.jobs[0].description, "Run a sleep command");
  } finally {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
});

test("S2b helper option failure: old wf-heavy and wf-bg-watch rejecting --description still run commands and register jobs", { concurrency: false, timeout: 15000 }, async (t) => {
  const { project } = isolated(t);
  const oldHeavyLog = join(project, "old-heavy-args.log");
  const oldBgLog = join(project, "old-bg-args.log");
  const load = ownInstall(project, { "wf-heavy": `#!/usr/bin/env python3
import argparse, json, os, subprocess, sys
log = os.environ.get("OLD_HEAVY_LOG")
if log:
    with open(log, "a") as handle:
        handle.write(json.dumps(sys.argv[1:]) + "\\n")
if "--description" in sys.argv:
    sys.stderr.write("usage: wf-heavy\\nwf-heavy: error: unrecognized arguments: --description\\n")
    sys.exit(2)
parser = argparse.ArgumentParser()
sub = parser.add_subparsers(dest="command")
acquire = sub.add_parser("acquire")
acquire.add_argument("--session", required=True)
acquire.add_argument("--digest", required=True)
acquire.add_argument("--label")
acquire.add_argument("--lane")
acquire.add_argument("--pid")
acquire.add_argument("--request-id")
run = sub.add_parser("run")
run.add_argument("--session", required=True)
run.add_argument("--digest", required=True)
run.add_argument("--label")
run.add_argument("--lane")
run.add_argument("--log", required=True)
run.add_argument("--request-id")
run.add_argument("--command", dest="run_command", required=True)
args = parser.parse_args()
if args.command == "acquire":
    print(json.dumps({"acquired": True, "ticket": {"id": "h-old"}}))
elif args.command == "run":
    with open(args.log, "ab") as handle:
        status = subprocess.call(["/bin/sh", "-c", args.run_command], stdout=handle, stderr=handle)
    sys.exit(status)
`, "wf-bg-watch": `#!/usr/bin/env python3
import argparse, json, os, sys
log = os.environ.get("OLD_BG_LOG")
if log:
    with open(log, "a") as handle:
        handle.write(json.dumps(sys.argv[1:]) + "\\n")
if "--description" in sys.argv:
    sys.stderr.write("usage: wf-bg-watch\\nwf-bg-watch: error: unrecognized arguments: --description\\n")
    sys.exit(2)
parser = argparse.ArgumentParser()
sub = parser.add_subparsers(dest="command")
add = sub.add_parser("add")
add.add_argument("--pid", type=int, required=True)
add.add_argument("--session", required=True)
add.add_argument("--label")
add.add_argument("--log")
add.add_argument("--exit-file")
add.add_argument("--command", dest="job_command")
add.add_argument("--digest")
args = parser.parse_args()
job = {"id": "job-old-bg", "pid": args.pid, "session": args.session, "label": args.label, "state": "running"}
if args.job_command: job["command"] = args.job_command
if args.digest: job["digest"] = args.digest
if args.log: job["log"] = args.log
if args.exit_file: job["exitFile"] = args.exit_file
print(json.dumps({"job": job}))
` });
  const { heavyAdvisory } = await load("heavy.ts");
  const { registerGuards } = await load("guards.ts");
  const { registerBackgroundJob } = await load("background.ts");
  process.env.OLD_HEAVY_LOG = oldHeavyLog;
  process.env.OLD_BG_LOG = oldBgLog;
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    delete process.env.OLD_HEAVY_LOG;
    delete process.env.OLD_BG_LOG;
  });

  // wf-heavy acquire with an old helper that refuses --description retries without it.
  const advisory = heavyAdvisory(project, "ses-old-heavy", "ffmpeg -i in.mp4 out.mp4", process.pid);
  assert.equal(advisory.degraded, undefined);
  assert.equal(advisory.acquired, true);
  const acquireCalls = readFileSync(oldHeavyLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(acquireCalls.length, 2);
  assert.ok(acquireCalls[0].includes("--description"));
  assert.equal(acquireCalls[1].includes("--description"), false, "retry omits --description");

  // Foreground wf-heavy run wrapper falls back without --description and still runs the user command.
  const fakeBin = join(project, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const marker = join(project, "old-heavy-ran");
  const fakeFfmpeg = join(fakeBin, "ffmpeg");
  writeFileSync(fakeFfmpeg, `#!/bin/sh\nprintf OLD_HEAVY_RAN > "$OLD_HEAVY_MARKER"\nprintf 'OLD_OUTPUT\\n'\nexit 0\n`);
  chmodSync(fakeFfmpeg, 0o755);
  const handlers = new Map<string, any>();
  registerGuards({
    on(event: string, handler: any) { handlers.set(event, handler); },
    sendMessage: async () => {},
  } as any, {});
  const ctx = {
    cwd: project, hasUI: false,
    sessionManager: { getSessionId: () => "ses-old-heavy-run" },
    ui: { notify() {}, setWidget() {}, setStatus() {} },
  };
  writeFileSync(oldHeavyLog, "");
  const input = { command: "# Run the old helper command\nffmpeg -i in.mp4 out.mp4" };
  const preflight = await handlers.get("tool_call")({
    toolName: "bash", toolCallId: "call-old-heavy-run", input,
  }, ctx);
  assert.equal(preflight, undefined);
  assert.match(input.command, /--description 'Run the old helper command'/);
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: project,
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, OLD_HEAVY_MARKER: marker },
    encoding: "utf8", timeout: 5000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /OLD_OUTPUT/);
  assert.equal(readFileSync(marker, "utf8"), "OLD_HEAVY_RAN");
  const runCalls = readFileSync(oldHeavyLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(runCalls.length, 2);
  assert.ok(runCalls[0].includes("--description"));
  assert.equal(runCalls[1].includes("--description"), false, "user command ran after the option fallback");

  // wf-bg-watch add with an old helper that refuses --description still registers the job.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    const message = registerBackgroundJob(project, "ses-old-bg", child.pid!, "pytest -q", undefined, "Run the tests");
    assert.match(message, /tracked background pid/);
    assert.doesNotMatch(message, /degraded/);
    const bgCalls = readFileSync(oldBgLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(bgCalls.length, 2);
    assert.ok(bgCalls[0].includes("--description"));
    assert.equal(bgCalls[1].includes("--description"), false, "description is optional for wf-bg-watch add");
  } finally {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
});

test("S2b helper option failure: unrelated helper errors are reported without retrying", { concurrency: false, timeout: 10000 }, async (t) => {
  const { project } = isolated(t);
  const calls = join(project, "bg-calls.log");
  const { registerBackgroundJob } = await ownInstall(project, { "wf-bg-watch": `#!/usr/bin/env python3
import sys
with open(${JSON.stringify(calls)}, "a") as handle:
    handle.write("call\\n")
sys.stderr.write("wf-bg-watch: fatal: permission denied\\n")
sys.exit(2)
` })("background.ts");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    const message = registerBackgroundJob(project, "ses-old-error", child.pid!, "pytest -q", undefined, "Run the tests");
    assert.match(message, /degraded/);
    assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1, "other errors are not retried");
  } finally {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
});

test("S2b refuses the same running command in this session, names it, and allows a different or finished command", { concurrency: false, timeout: 30000 }, async (t) => {
  const { project } = isolated(t);
  installScriptSidecars(project);
  writeSlowScript(project, "slow_dup.py");
  writeSlowScript(project, "slow_other.py");
  const session = "ses-s2b-duplicate";
  const harness = scriptGuardHarness(project, session);
  try {
    resetBgState();
    const command = "python3 slow_dup.py & echo first";
    const first = await runObservedCommand(harness, project, "call-dup-first", command);
    assert.equal(first.run.status, 0, first.run.stderr);
    assert.equal(bgJobs().length, 1);
    const running = bgJobs();

    const duplicateInput: any = { command };
    const duplicate = await harness.handlers.get("tool_call")({
      toolName: "bash", toolCallId: "call-dup-second", input: duplicateInput,
    }, harness.ctx);
    assert.equal(duplicate?.block, true);
    assert.match(String(duplicate.reason), /Run slow_dup\.py/);
    assert.match(String(duplicate.reason), /is still running in this session/i);
    assert.match(String(duplicate.reason), /MUST NOT be started again/i);
    assert.equal(duplicateInput.command, command, "a refused command is left untouched");

    const whitespaceInput: any = { command: "python3  slow_dup.py  & echo first" };
    const whitespaceDuplicate = await harness.handlers.get("tool_call")({
      toolName: "bash", toolCallId: "call-dup-spaces", input: whitespaceInput,
    }, harness.ctx);
    assert.equal(whitespaceDuplicate?.block, true, "normalized whitespace digest also matches");

    const differentInput: any = { command: "printf different-command-ok" };
    const different = await harness.handlers.get("tool_call")({
      toolName: "bash", toolCallId: "call-dup-different", input: differentInput,
    }, harness.ctx);
    assert.equal(different, undefined, "a different command is not refused");
    assert.match(differentInput.command, /printf different-command-ok/);

    await stopJobs(running.map((job) => job.pid));
    const afterInput: any = { command };
    const after = await harness.handlers.get("tool_call")({
      toolName: "bash", toolCallId: "call-dup-after", input: afterInput,
    }, harness.ctx);
    assert.equal(after, undefined, "the same command is allowed after the script ends");
  } finally {
    await stopJobs(bgJobs().map((job) => job.pid));
  }
});
