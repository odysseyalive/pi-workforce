import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canSpawn, discoverAgents, parseAgent, stepCapReached } from "../pwf/plugin/agents.ts";
import { finishSpawn, loadIssue, createIssue, startSpawn } from "../pwf/plugin/issues.ts";
import { DEFAULT_SUBAGENT_LIMIT, SlotPool, subagentLimit } from "../pwf/plugin/limits.ts";
import { parseVerdict, shouldSeat } from "../pwf/plugin/verdict.ts";

function isolated(t: any): string {
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  const root = mkdtempSync(join(tmpdir(), "pwf-subagent-test-"));
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME;
    if (previous.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.PI_CODING_AGENT_DIR;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function handbook(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.md`);
  writeFileSync(path, body);
  return path;
}

test("agent handbooks parse tools/steps and reject model or thinking overrides", { concurrency: false }, (t) => {
  const root = isolated(t);
  const path = handbook(join(root, "agents"), "worker",
    "---\nname: worker\ndescription: do work\ntools: [read, bash]\nsteps: 5\nspawn: false\nreadonly: true\n---\nBody here.\n");
  const agent = parseAgent(path);
  assert.deepEqual(agent.tools, ["read", "bash"]);
  assert.equal(agent.steps, 5);
  assert.equal(agent.spawn, false);
  assert.equal(agent.readonly, true);
  assert.equal(agent.systemPrompt.trim(), "Body here.");
  for (const field of ["model: x", "thinking: high", "effort: max"]) {
    const bad = handbook(join(root, "agents"), "bad-" + field.split(":")[0],
      `---\nname: bad\ndescription: x\n${field}\n---\nBody\n`);
    assert.throws(() => parseAgent(bad), /inherit model\/thinking/);
  }
  const eighty = handbook(join(root, "agents"), "steps-80",
    "---\nname: steps\ndescription: x\nsteps: 80\n---\n");
  assert.equal(parseAgent(eighty).steps, 80);
  const overMax = handbook(join(root, "agents"), "steps-101",
    "---\nname: steps\ndescription: x\nsteps: 101\n---\n");
  assert.throws(() => parseAgent(overMax), /steps must be 1\.\.100/);
  const missing = handbook(join(root, "agents"), "nofm", "plain text");
  assert.throws(() => parseAgent(missing), /frontmatter missing/);
});

test("shipped agent handbooks carry raised step caps", () => {
  const dir = fileURLToPath(new URL("../pwf/agents", import.meta.url));
  const files = readdirSync(dir).filter((name) => name.endsWith(".md"));
  assert.ok(files.length > 0, "shipped agent handbooks exist");
  const caps = new Map<string, number>();
  for (const file of files) {
    const agent = parseAgent(join(dir, file));
    assert.equal(typeof agent.steps, "number", `${file} declares steps`);
    assert.ok(agent.steps! >= 1 && agent.steps! <= 100, `${file} steps within 1..100`);
    assert.ok(agent.steps! > 8, `${file} steps must be raised above 8`);
    caps.set(agent.name, agent.steps!);
  }
  assert.equal(caps.get("coder"), 80, "coder cap is 80");
  assert.equal(caps.get("designer"), 80, "designer cap is 80");
  assert.equal(caps.get("tester"), 40, "tester cap is 40");
  assert.equal(caps.get("lead"), 40, "lead cap is 40");
  assert.equal(caps.get("worker"), 40, "worker cap is 40");
  assert.equal(caps.get("reviewer"), 40, "reviewer cap is 40");
  assert.ok((caps.get("juror") ?? 0) >= 15, "juror cap raised to at least 15");
  assert.ok((caps.get("researcher") ?? 0) >= 20, "researcher cap raised to at least 20");
});

test("project handbooks override shipped user handbooks", { concurrency: false }, (t) => {
  const root = isolated(t);
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  handbook(join(agentDir, "workforce", "agents"), "worker",
    "---\nname: worker\ndescription: shipped\ntools: [read]\nspawn: false\nreadonly: true\n---\nShipped\n");
  handbook(join(project, ".pi", "agents"), "worker",
    "---\nname: worker\ndescription: project\ntools: [read, bash]\nspawn: false\nreadonly: false\n---\nProject\n");
  handbook(join(project, ".pi", "agents"), "local",
    "---\nname: local\ndescription: local\ntools: [read]\n---\nLocal\n");
  const agents = discoverAgents(project);
  assert.equal(agents.find((a) => a.name === "worker")?.description, "project");
  assert.equal(agents.find((a) => a.name === "local")?.description, "local");
});

test("depth ceiling and parent spawn permission are explicit", () => {
  const spawner = { spawn: true } as any;
  const worker = { spawn: false } as any;
  assert.equal(canSpawn(0, undefined), true);
  assert.equal(canSpawn(1, spawner), true);
  assert.equal(canSpawn(1, worker), false);
  assert.equal(canSpawn(2, spawner), false);
  assert.equal(stepCapReached(1, 1), true);
  assert.equal(stepCapReached(1, 5), false);
  assert.equal(stepCapReached(1, 0), false);
});

test("verdict parsing and seating are conservative", () => {
  assert.deepEqual(parseVerdict('```json\n{"ok":"no","reason":"x"}\n```'),
    { ok: "no", reason: "x", notes: "none" });
  assert.equal(parseVerdict('{"ok":"maybe"}'), undefined);
  assert.equal(parseVerdict("plain prose"), undefined);
  assert.equal(shouldSeat({ kinds: ["judgment"] }, false), true);
  assert.equal(shouldSeat({ kinds: ["inspection"] }, true), true);
  assert.equal(shouldSeat({ kinds: ["inspection"] }, false), false);
});

test("subagent limit defaults to 4, reads the env, and clamps to 1..64", () => {
  assert.equal(DEFAULT_SUBAGENT_LIMIT, 4);
  assert.equal(subagentLimit({} as any), 4);
  assert.equal(subagentLimit({ PI_WORKFORCE_SUBAGENTS: "2" } as any), 2);
  assert.equal(subagentLimit({ PI_WORKFORCE_SUBAGENTS: "0" } as any), 1);
  assert.equal(subagentLimit({ PI_WORKFORCE_SUBAGENTS: "999" } as any), 64);
  assert.equal(subagentLimit({ PI_WORKFORCE_SUBAGENTS: "nope" } as any), 4);
});

test("slot pool caps concurrent holders, queues the rest, and honors abort", { concurrency: false }, async () => {
  const pool = new SlotPool(2);
  assert.equal(pool.limit, 2);
  const first = await pool.acquire();
  const second = await pool.acquire();
  assert.equal(pool.running, 2);
  let thirdStarted = false;
  const thirdPromise = pool.acquire().then((release) => { thirdStarted = true; return release; });
  assert.equal(pool.queued, 1);
  assert.equal(thirdStarted, false);
  first();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(thirdStarted, true);
  const third = await thirdPromise;
  assert.equal(pool.running, 2);
  assert.equal(pool.queued, 0);
  second();
  third();
  assert.equal(pool.running, 0);

  const single = new SlotPool(1);
  const hold = await single.acquire();
  const controller = new AbortController();
  const waiting = single.acquire(controller.signal);
  assert.equal(single.queued, 1);
  controller.abort();
  await assert.rejects(waiting, /aborted/);
  assert.equal(single.queued, 0);
  hold();
  assert.equal(single.running, 0);
});

test("spawn rows are written before handback and linked to child session", { concurrency: false }, (t) => {
  const root = isolated(t);
  const work = createIssue(root, "session-one", "Delegate task");
  startSpawn(root, "session-one", work.issue.id, { id: "spawn-1", agent: "worker",
    description: "proof", state: "running", childSession: "spawn-1" });
  const running = loadIssue(root, "session-one", work.issue.id).spawns;
  assert.equal(running.length, 1);
  assert.equal(running[0].state, "running");
  assert.equal(running[0].childSession, "spawn-1");
  assert.ok(running[0].createdAt);
  finishSpawn(root, "session-one", work.issue.id, "spawn-1", "returned",
    "transient warning");
  const done = loadIssue(root, "session-one", work.issue.id).spawns[0];
  assert.equal(done.state, "returned");
  assert.equal(done.error, "transient warning");
});
