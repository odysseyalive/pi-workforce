import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activityCounts } from "../pwf/plugin/activity.ts";
import { createIssue, finishSpawn, startSpawn } from "../pwf/plugin/issues.ts";
import { renderActivityLine, renderSystemSection, renderWidget } from "../pwf/plugin/worklist.ts";
import { ownInstall } from "./own-install.ts";

const DEAD_PID = 999999999;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolated(t: any): { root: string; project: string; heavy: string; bg: string } {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    WORKFORCE_HEAVY_DIR: process.env.WORKFORCE_HEAVY_DIR,
    WORKFORCE_BG_DIR: process.env.WORKFORCE_BG_DIR,
    WORKFORCE_SUBAGENTS_DIR: process.env.WORKFORCE_SUBAGENTS_DIR,
  };
  const root = mkdtempSync(join(tmpdir(), "pwf-activity-test-"));
  const project = join(root, "project");
  const heavy = join(root, "heavy");
  const bg = join(root, "bg");
  mkdirSync(project, { recursive: true });
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.WORKFORCE_SUBAGENTS_DIR = join(root, "subagents");
  t.after(() => {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("WORKFORCE_HEAVY_DIR", saved.WORKFORCE_HEAVY_DIR);
    restoreEnv("WORKFORCE_BG_DIR", saved.WORKFORCE_BG_DIR);
    restoreEnv("WORKFORCE_SUBAGENTS_DIR", saved.WORKFORCE_SUBAGENTS_DIR);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, heavy, bg };
}

function writeState(directory: string, state: unknown): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "state.json"), typeof state === "string" ? state : JSON.stringify(state));
}

function processStartTime(pid: number): number {
  const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = raw.lastIndexOf(")");
  const tail = raw.slice(close + 2).trim().split(/\s+/);
  return Number(tail[19]);
}

test("missing, unreadable, and malformed activity state returns zero counts without throwing", { concurrency: false }, (t) => {
  const { project, heavy, bg } = isolated(t);
  assert.deepEqual(activityCounts(project), {
    runningSubagents: 0, runningScripts: 0, heavy: 0, background: 0, waitingHeavy: 0,
  });
  writeState(heavy, "{not json");
  writeState(bg, JSON.stringify({ jobs: "not-an-array", active: 4 }));
  assert.deepEqual(activityCounts(project), {
    runningSubagents: 0, runningScripts: 0, heavy: 0, background: 0, waitingHeavy: 0,
  });
  writeState(heavy, JSON.stringify({ active: [{ pid: "bad" }, null, { pid: DEAD_PID }] }));
  writeState(bg, JSON.stringify({ jobs: [{ state: "running", pid: "bad" }, null, { state: "running", pid: DEAD_PID, startTime: 1 }] }));
  assert.deepEqual(activityCounts(project), {
    runningSubagents: 0, runningScripts: 0, heavy: 0, background: 0, waitingHeavy: 0,
  });
  mkdirSync(join(project, ".pi", "workforce", "issues"), { recursive: true });
  writeFileSync(join(project, ".pi", "workforce", "issues", "broken.json"), "{not json");
  assert.equal(activityCounts(project).runningSubagents, 0);
});

test("running spawn rows are counted across every session and issue", { concurrency: false }, async (t) => {
  const { root, project } = isolated(t);
  const first = createIssue(project, "session-one", "Delegate one");
  startSpawn(project, "session-one", first.issue.id, { id: "spawn-1", agent: "worker",
    description: "still running", state: "running", childSession: "spawn-1" });
  startSpawn(project, "session-one", first.issue.id, { id: "spawn-2", agent: "worker",
    description: "finished", state: "running", childSession: "spawn-2" });
  finishSpawn(project, "session-one", first.issue.id, "spawn-2", "returned");
  const second = createIssue(project, "session-one", "Delegate two");
  startSpawn(project, "session-one", second.issue.id, { id: "spawn-3", agent: "worker",
    description: "also running", state: "running", childSession: "spawn-3" });
  const other = createIssue(project, "session-two", "Delegate elsewhere");
  startSpawn(project, "session-two", other.issue.id, { id: "spawn-4", agent: "worker",
    description: "third running", state: "running", childSession: "spawn-4" });
  const withoutSidecar = await ownInstall(root)("activity.ts");
  assert.equal(withoutSidecar.activityCounts(project).runningSubagents, 3);
});

test("heavy active tickets and background running jobs count live processes only", { concurrency: false }, (t) => {
  const { project, heavy, bg } = isolated(t);
  const started = processStartTime(process.pid);
  writeState(heavy, {
    version: 1,
    active: [
      { id: "live", pid: process.pid, state: "active" },
      { id: "live-minimal", pid: process.pid },
      { id: "dead", pid: DEAD_PID, state: "active" },
      { id: "bad", pid: 0, state: "active" },
      { id: "queued", pid: process.pid, state: "queued" },
    ],
    queue: [{ id: "waiting", pid: process.pid, state: "queued" }],
    notices: [],
  });
  writeState(bg, {
    version: 1,
    jobs: [
      { id: "live", pid: process.pid, startTime: started, state: "running" },
      { id: "no-start", pid: process.pid, startTime: null, state: "running" },
      { id: "reused", pid: process.pid, startTime: started + 1, state: "running" },
      { id: "dead", pid: DEAD_PID, startTime: 1, state: "running" },
      { id: "done", pid: process.pid, startTime: started, state: "done" },
    ],
    notices: [],
  });
  assert.deepEqual(activityCounts(project), {
    runningSubagents: 0,
    runningScripts: 5,
    heavy: 2,
    background: 2,
    waitingHeavy: 1,
  });
});

test("activity counts filter heavy tickets and background jobs to the current session", { concurrency: false }, (t) => {
  const { project, heavy, bg } = isolated(t);
  const started = processStartTime(process.pid);
  writeState(heavy, {
    version: 1,
    active: [
      { id: "own-heavy", pid: process.pid, state: "active", session: "session-own" },
      { id: "other-heavy", pid: process.pid, state: "active", session: "session-other" },
      { id: "sessionless-heavy", pid: process.pid, state: "active" },
    ],
    queue: [],
    notices: [],
  });
  writeState(bg, {
    version: 1,
    jobs: [
      { id: "own-bg", pid: process.pid, startTime: started, state: "running", session: "session-own" },
      { id: "other-bg", pid: process.pid, startTime: started, state: "running", session: "session-other" },
      { id: "sessionless-bg", pid: process.pid, startTime: started, state: "running" },
    ],
    notices: [],
  });
  const own = activityCounts(project, "session-own");
  assert.deepEqual(own, { runningSubagents: 0, runningScripts: 2, heavy: 1, background: 1, waitingHeavy: 0 });
  assert.deepEqual(activityCounts(project, "session-other"),
    { runningSubagents: 0, runningScripts: 2, heavy: 1, background: 1, waitingHeavy: 0 });
  const none = activityCounts(project, "session-missing");
  assert.deepEqual(none, { runningSubagents: 0, runningScripts: 0, heavy: 0, background: 0, waitingHeavy: 0 });
  // Callers without a session keep the machine-wide fallback.
  assert.deepEqual(activityCounts(project),
    { runningSubagents: 0, runningScripts: 6, heavy: 3, background: 3, waitingHeavy: 0 });
  assert.deepEqual(activityCounts(project, ""),
    { runningSubagents: 0, runningScripts: 6, heavy: 3, background: 3, waitingHeavy: 0 });
  assert.equal(renderActivityLine(own), "Running: 2 scripts");
  assert.equal(renderActivityLine(none), "");
});

test("running subagents come from machine-wide wf-agents slots when the sidecar is present", { concurrency: false }, (t) => {
  const { root, project } = isolated(t);
  const dir = join(root, "subagents");
  process.env.WORKFORCE_SUBAGENTS_DIR = dir;
  const started = processStartTime(process.pid);
  const work = createIssue(project, "session-one", "Machine slots");
  startSpawn(project, "session-one", work.issue.id, { id: "spawn-project", agent: "worker",
    description: "project row", state: "running", childSession: "spawn-project" });
  writeState(dir, {
    version: 1,
    active: [
      { id: "live", pid: process.pid, startTime: started, state: "active" },
      { id: "no-start", pid: process.pid, state: "active" },
      { id: "reused", pid: process.pid, startTime: started + 1, state: "active" },
      { id: "dead", pid: DEAD_PID, startTime: 1, state: "active" },
    ],
  });
  assert.equal(activityCounts(project).runningSubagents, 2);
  rmSync(join(dir, "state.json"));
  assert.equal(activityCounts(project).runningSubagents, 0);
});

test("render and status lines show running subagent and script counts", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const work = createIssue(project, "session-one", "Render activity");
  const activity = { runningSubagents: 2, runningScripts: 1, heavy: 1, background: 0, waitingHeavy: 0 };
  const view = { ...work, activity };
  const expected = "Running: 2 agents, 1 script";
  assert.equal(renderWidget(view).some((line) => line === expected), true);
  assert.equal(renderWidget({ ...work, activity, queueRows: [] }).some((line) => line === expected), true);
  assert.match(renderSystemSection(view), /Running: 2 agents, 1 script/);
  assert.match(renderSystemSection({ ...work, activity, queueRows: [] }),
    /Running: 2 agents, 1 script/);
  assert.equal(renderActivityLine({ runningSubagents: 1, runningScripts: 0, heavy: 0, background: 0, waitingHeavy: 0 }),
    "Running: 1 agent");
  assert.equal(renderActivityLine({ runningSubagents: 1, runningScripts: 1, heavy: 1, background: 0, waitingHeavy: 2 }),
    "Running: 1 agent, 1 script (2 waiting for the heavy queue)");
  assert.equal(renderActivityLine({ runningSubagents: 0, runningScripts: 0, heavy: 0, background: 0, waitingHeavy: 0 }),
    "");
  // Existing callers without activity keep the old widget shape.
  assert.equal(renderWidget(work).some((line) => line.startsWith("Running:")), false);
});
