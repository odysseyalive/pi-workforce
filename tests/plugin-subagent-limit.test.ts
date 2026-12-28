// Two parallel subagent calls with a limit of one: the second child must not start until the first ends.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { createIssue, loadIssue } from "../pwf/plugin/issues.ts";
import { ownInstall } from "./own-install.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("subagent tool queues a spawn past the concurrency cap", { concurrency: false, timeout: 10000 }, async (t) => {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH,
    LIMIT: process.env.PI_WORKFORCE_SUBAGENTS,
    STARTS: process.env.PWF_TEST_STARTS,
    RELEASE: process.env.PWF_TEST_RELEASE,
    SUBAGENTS_DIR: process.env.WORKFORCE_SUBAGENTS_DIR,
    WORKFORCE_LIMIT: process.env.WORKFORCE_SUBAGENTS,
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwf-subagent-limit-"));
  const project = path.join(root, "project");
  const agent = path.join(root, "agent");
  fs.mkdirSync(project, { recursive: true });
  t.after(() => {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("PATH", saved.PATH);
    restoreEnv("PI_WORKFORCE_SUBAGENTS", saved.LIMIT);
    restoreEnv("PWF_TEST_STARTS", saved.STARTS);
    restoreEnv("PWF_TEST_RELEASE", saved.RELEASE);
    restoreEnv("WORKFORCE_SUBAGENTS_DIR", saved.SUBAGENTS_DIR);
    restoreEnv("WORKFORCE_SUBAGENTS", saved.WORKFORCE_LIMIT);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const stderrChunks: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any, ...args: any[]) => {
    stderrChunks.push(String(chunk));
    return originalWrite(chunk, ...args);
  }) as any;
  t.after(() => { process.stderr.write = originalWrite; });

  process.env.HOME = path.join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_SUBAGENTS = "1";
  delete process.env.WORKFORCE_SUBAGENTS;
  delete process.env.WORKFORCE_SUBAGENTS_DIR;
  const agents = path.join(agent, "workforce", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, "worker.md"),
    "---\nname: worker\ndescription: queue test\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");

  const starts = path.join(root, "starts.txt");
  const release = path.join(root, "release");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_TEST_RELEASE = release;
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "pi"), [
    "#!/bin/sh",
    "prompt=\"\"",
    "for arg in \"$@\"; do prompt=\"$arg\"; done",
    "printf '%s\\n' \"$prompt\" >> \"$PWF_TEST_STARTS\"",
    "if [ \"$prompt\" = \"hold\" ]; then",
    "  while [ ! -f \"$PWF_TEST_RELEASE\" ]; do sleep 0.02; done",
    "fi",
    "printf '%s\\n' '{\"type\":\"session\",\"id\":\"child-1\"}' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}'",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");

  createIssue(project, "session-one", "Run two workers");
  const tools = new Map<string, any>();
  const pi = {
    on() {},
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
  };
  const { registerSubagentTool } = await ownInstall(root)("subagent.ts");
  registerSubagentTool(pi as any);
  const ctx = {
    cwd: project,
    sessionManager: { getSessionId: () => "session-one" },
    model: { provider: "stub", id: "stub" },
    thinkingLevel: "off",
  };
  const run = (prompt: string) => tools.get("subagent").execute(
    "call-" + prompt, { agent: "worker", prompt, description: "queue test" }, undefined, undefined, ctx);
  const first = run("hold");
  try {
    await waitFor(() => fs.existsSync(starts) && fs.readFileSync(starts, "utf8").includes("hold\n"));
    const second = run("second");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(fs.readFileSync(starts, "utf8").trim().split("\n"), ["hold"]);
    fs.writeFileSync(release, "go\n");
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.details.status, "completed");
    assert.equal(two.details.status, "completed");
    assert.equal(one.details.limit, 1);
    assert.equal(two.details.limit, 1);
    assert.deepEqual(fs.readFileSync(starts, "utf8").trim().split("\n"), ["hold", "second"]);
    assert.match(stderrChunks.join(""), /degraded.*wf-agents.*unavailable/i);
  } finally {
    fs.writeFileSync(release, "go\n");
    await first.catch(() => undefined);
  }
});


test("nested child spawns do not wait on machine slots held by an ancestor", { concurrency: false, timeout: 10000 }, async (t) => {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH,
    LIMIT: process.env.PI_WORKFORCE_SUBAGENTS,
    WORKFORCE_LIMIT: process.env.WORKFORCE_SUBAGENTS,
    SUBAGENTS_DIR: process.env.WORKFORCE_SUBAGENTS_DIR,
    CHILD: process.env.PI_WORKFORCE_CHILD,
    DEPTH: process.env.PI_WORKFORCE_DEPTH,
    PARENT: process.env.PI_WORKFORCE_PARENT,
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwf-subagent-nested-"));
  const project = path.join(root, "project");
  const agent = path.join(root, "agent");
  const subagentsDir = path.join(root, "subagents");
  fs.mkdirSync(project, { recursive: true });
  t.after(() => {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("PATH", saved.PATH);
    restoreEnv("PI_WORKFORCE_SUBAGENTS", saved.LIMIT);
    restoreEnv("WORKFORCE_SUBAGENTS", saved.WORKFORCE_LIMIT);
    restoreEnv("WORKFORCE_SUBAGENTS_DIR", saved.SUBAGENTS_DIR);
    restoreEnv("PI_WORKFORCE_CHILD", saved.CHILD);
    restoreEnv("PI_WORKFORCE_DEPTH", saved.DEPTH);
    restoreEnv("PI_WORKFORCE_PARENT", saved.PARENT);
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = path.join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_SUBAGENTS = "1";
  delete process.env.WORKFORCE_SUBAGENTS;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagentsDir;
  process.env.PI_WORKFORCE_CHILD = "lead";
  process.env.PI_WORKFORCE_DEPTH = "1";
  delete process.env.PI_WORKFORCE_PARENT;

  const agents = path.join(agent, "workforce", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, "lead.md"),
    "---\nname: lead\ndescription: nested lead\ntools: [read, subagent]\nspawn: true\nreadonly: false\n---\nLead.\n");
  fs.writeFileSync(path.join(agents, "worker.md"),
    "---\nname: worker\ndescription: nested worker\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");
  const sidecarDest = path.join(project, ".pi", "workforce", "bin", "wf-agents");
  fs.mkdirSync(path.dirname(sidecarDest), { recursive: true });
  fs.copyFileSync(path.resolve(import.meta.dirname, "..", "pwf", "bin", "wf-agents"), sidecarDest);
  fs.chmodSync(sidecarDest, 0o755);
  fs.mkdirSync(subagentsDir, { recursive: true });
  const procStat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const close = procStat.lastIndexOf(")");
  const startTime = Number(procStat.slice(close + 2).trim().split(/\s+/)[19]);
  fs.writeFileSync(path.join(subagentsDir, "state.json"), JSON.stringify({
    version: 1,
    active: [{ id: "ancestor-slot", pid: process.pid, startTime, session: "session-one", spawnId: "ancestor" }],
  }));

  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "pi"), [
    "#!/bin/sh",
    "printf '%s\n' '{\"type\":\"session\",\"id\":\"child-nested\"}' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"nested-ok\"}]}}'",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");

  createIssue(project, "session-one", "Nested spawn under full machine cap");
  const tools = new Map<string, any>();
  const pi = {
    on() {},
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
  };
  const { registerSubagentTool } = await import("../pwf/plugin/subagent.ts");
  registerSubagentTool(pi as any);
  const ctx = {
    cwd: project,
    sessionManager: { getSessionId: () => "session-one" },
    model: { provider: "stub", id: "stub" },
    thinkingLevel: "off",
  };
  const started = Date.now();
  const result = await tools.get("subagent").execute("call-nested",
    { agent: "worker", prompt: "go", description: "nested under full cap" }, undefined, undefined, ctx);
  assert.equal(result.details.status, "completed");
  assert.ok(Date.now() - started < 1000, "nested spawn must not wait on ancestor's machine slot");
  const state = JSON.parse(fs.readFileSync(path.join(subagentsDir, "state.json"), "utf8"));
  assert.equal(state.active.length, 1);
  assert.equal(state.active[0].id, "ancestor-slot");
});

test("subagent tool waits and releases through the machine-wide sidecar", { concurrency: false, timeout: 10000 }, async (t) => {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH,
    LIMIT: process.env.PI_WORKFORCE_SUBAGENTS,
    WORKFORCE_LIMIT: process.env.WORKFORCE_SUBAGENTS,
    SUBAGENTS_DIR: process.env.WORKFORCE_SUBAGENTS_DIR,
    STARTS: process.env.PWF_TEST_STARTS,
    RELEASE: process.env.PWF_TEST_RELEASE,
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwf-subagent-machine-"));
  const project = path.join(root, "project");
  const agent = path.join(root, "agent");
  const subagentsDir = path.join(root, "subagents");
  fs.mkdirSync(project, { recursive: true });
  t.after(() => {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("PATH", saved.PATH);
    restoreEnv("PI_WORKFORCE_SUBAGENTS", saved.LIMIT);
    restoreEnv("WORKFORCE_SUBAGENTS", saved.WORKFORCE_LIMIT);
    restoreEnv("WORKFORCE_SUBAGENTS_DIR", saved.SUBAGENTS_DIR);
    restoreEnv("PWF_TEST_STARTS", saved.STARTS);
    restoreEnv("PWF_TEST_RELEASE", saved.RELEASE);
    fs.rmSync(root, { recursive: true, force: true });
  });

  process.env.HOME = path.join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_SUBAGENTS = "1";
  delete process.env.WORKFORCE_SUBAGENTS;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagentsDir;
  const agents = path.join(agent, "workforce", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, "worker.md"),
    "---\nname: worker\ndescription: machine cap test\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");
  const sidecarDest = path.join(project, ".pi", "workforce", "bin", "wf-agents");
  fs.mkdirSync(path.dirname(sidecarDest), { recursive: true });
  fs.copyFileSync(path.resolve(import.meta.dirname, "..", "pwf", "bin", "wf-agents"), sidecarDest);
  fs.chmodSync(sidecarDest, 0o755);

  const starts = path.join(root, "starts.txt");
  const release = path.join(root, "release");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_TEST_RELEASE = release;
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "pi"), [
    "#!/bin/sh",
    "prompt=\"\"",
    "for arg in \"$@\"; do prompt=\"$arg\"; done",
    "printf '%s\\n' \"$prompt\" >> \"$PWF_TEST_STARTS\"",
    "if [ \"$prompt\" = \"hold\" ]; then",
    "  while [ ! -f \"$PWF_TEST_RELEASE\" ]; do sleep 0.02; done",
    "fi",
    "printf '%s\\n' '{\"type\":\"session\",\"id\":\"child-1\"}' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}'",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");

  const work = createIssue(project, "session-one", "Run two machine workers");
  const tools = new Map<string, any>();
  const pi = {
    on() {},
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
  };
  const { registerSubagentTool } = await import("../pwf/plugin/subagent.ts");
  registerSubagentTool(pi as any);
  const ctx = {
    cwd: project,
    sessionManager: { getSessionId: () => "session-one" },
    model: { provider: "stub", id: "stub" },
    thinkingLevel: "off",
  };
  const run = (prompt: string) => tools.get("subagent").execute(
    "call-" + prompt, { agent: "worker", prompt, description: "machine cap test" }, undefined, undefined, ctx);
  const statePath = path.join(subagentsDir, "state.json");
  const state = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  const first = run("hold");
  try {
    await waitFor(() => fs.existsSync(starts) && fs.readFileSync(starts, "utf8").includes("hold\n"));
    assert.equal(state().active.length, 1);
    assert.equal(state().active[0].pid, process.pid);
    assert.equal(state().active[0].session, "session-one");
    assert.match(state().active[0].spawnId, /^wf-/);
    const second = run("second");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(fs.readFileSync(starts, "utf8").trim().split("\n"), ["hold"]);
    assert.equal(state().active.length, 1);
    assert.equal(loadIssue(project, "session-one", work.issue.id).spawns.length, 1,
      "waiting spawn row must not be written before a slot is acquired");
    fs.writeFileSync(release, "go\n");
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.details.status, "completed");
    assert.equal(two.details.status, "completed");
    assert.equal(one.details.limit, 1);
    assert.equal(two.details.limit, 1);
    assert.deepEqual(fs.readFileSync(starts, "utf8").trim().split("\n"), ["hold", "second"]);
    assert.equal(state().active.length, 0);
  } finally {
    fs.writeFileSync(release, "go\n");
    await first.catch(() => undefined);
  }
});

test("default polling backs off to 1-2 seconds for machine slots and heavy waits", { concurrency: false, timeout: 15000 }, async (t) => {
  const { waitForAgentSlot } = await import("../pwf/plugin/agent-slots.ts");
  const { waitForHeavySlot } = await import("../pwf/plugin/heavy.ts");
  const savedTimeout = process.env.WORKFORCE_HEAVY_WAIT_TIMEOUT_MS;
  const savedPiTimeout = process.env.PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwf-poll-backoff-"));
  t.after(() => {
    restoreEnv("WORKFORCE_HEAVY_WAIT_TIMEOUT_MS", savedTimeout);
    restoreEnv("PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS", savedPiTimeout);
    fs.rmSync(root, { recursive: true, force: true });
  });
  delete process.env.WORKFORCE_HEAVY_WAIT_TIMEOUT_MS;
  delete process.env.PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS;
  const log = path.join(root, "calls.log");
  const sidecar = path.join(root, "fake-sidecar");
  fs.writeFileSync(sidecar, [
    "#!/usr/bin/env python3",
    "import json, sys, time",
    "from pathlib import Path",
    "log = Path(" + JSON.stringify(log) + ")",
    "lines = log.read_text().splitlines() if log.exists() else []",
    "attempt = len(lines) + 1",
    "with log.open('a') as handle: handle.write(str(int(time.time() * 1000)) + '\\n')",
    "command = sys.argv[1]",
    "if command == 'release':",
    "    print(json.dumps({'released': True, 'id': sys.argv[3]}))",
    "elif command == 'acquire' and attempt < 3:",
    "    print(json.dumps({'acquired': False, 'active': 1, 'limit': 1, 'position': 1, 'notice': {'message': 'busy'}}))",
    "else:",
    "    print(json.dumps({'acquired': True, 'active': 1, 'limit': 1,",
    "      'slot': {'id': 'slot-1', 'pid': 1, 'startTime': None, 'session': 's', 'spawnId': 'sp', 'acquiredAt': 'x'},",
    "      'ticket': {'id': 't-1'}, 'notice': {'message': 'acquired'}}))",
  ].join("\n") + "\n", { mode: 0o755 });
  fs.chmodSync(sidecar, 0o755);
  const started = Date.now();
  const slot = await waitForAgentSlot(root, sidecar, { pid: process.pid, session: "s", spawnId: "sp" });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1800, "default polling should wait about 1s then 1.5s, got " + elapsed);
  await slot.release();

  fs.writeFileSync(log, "");
  const heavyStarted = Date.now();
  const handle = await waitForHeavySlot(root, sidecar, {
    session: "s", command: "ffmpeg -i x", pid: process.pid, requestId: "req-backoff",
  });
  const heavyElapsed = Date.now() - heavyStarted;
  assert.ok(heavyElapsed >= 1800, "default heavy polling should back off, got " + heavyElapsed);
  await handle.release();
});

test("nested child pool defaults to one worker at a time per parent", { concurrency: false, timeout: 10000 }, async (t) => {
  const saved = {
    HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH, CHILD: process.env.PI_WORKFORCE_CHILD,
    DEPTH: process.env.PI_WORKFORCE_DEPTH, NESTED: process.env.PI_WORKFORCE_NESTED_SUBAGENTS,
    STARTS: process.env.PWF_TEST_STARTS, RELEASE: process.env.PWF_TEST_RELEASE,
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwf-subagent-nested-one-"));
  const project = path.join(root, "project");
  const agent = path.join(root, "agent");
  fs.mkdirSync(project, { recursive: true });
  t.after(() => {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("PATH", saved.PATH);
    restoreEnv("PI_WORKFORCE_CHILD", saved.CHILD);
    restoreEnv("PI_WORKFORCE_DEPTH", saved.DEPTH);
    restoreEnv("PI_WORKFORCE_NESTED_SUBAGENTS", saved.NESTED);
    restoreEnv("PWF_TEST_STARTS", saved.STARTS);
    restoreEnv("PWF_TEST_RELEASE", saved.RELEASE);
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = path.join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_CHILD = "lead";
  process.env.PI_WORKFORCE_DEPTH = "1";
  delete process.env.PI_WORKFORCE_NESTED_SUBAGENTS;
  const agents = path.join(agent, "workforce", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, "lead.md"),
    "---\nname: lead\ndescription: lead\ntools: [read, subagent]\nspawn: true\nreadonly: false\n---\nLead.\n");
  fs.writeFileSync(path.join(agents, "worker.md"),
    "---\nname: worker\ndescription: worker\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");
  const starts = path.join(root, "starts.txt");
  const release = path.join(root, "release");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_TEST_RELEASE = release;
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "pi"), [
    "#!/bin/sh",
    "prompt=\"\"",
    "for arg in \"$@\"; do prompt=\"$arg\"; done",
    "printf '%s\\n' \"$prompt\" >> \"$PWF_TEST_STARTS\"",
    "if [ \"$prompt\" = \"hold\" ]; then",
    "  while [ ! -f \"$PWF_TEST_RELEASE\" ]; do sleep 0.02; done",
    "fi",
    "printf '%s\\n' '{\"type\":\"session\",\"id\":\"child-nested\"}' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}'",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
  createIssue(project, "session-one", "Nested concurrency");
  const tools = new Map<string, any>();
  const pi = { on() {}, registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {}, sendUserMessage: async () => {} };
  const { registerSubagentTool } = await import("../pwf/plugin/subagent.ts");
  registerSubagentTool(pi as any);
  const ctx = { cwd: project, sessionManager: { getSessionId: () => "session-one" },
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off" };
  const run = (prompt: string) => tools.get("subagent").execute(
    "call-" + prompt, { agent: "worker", prompt, description: "nested pool" }, undefined, undefined, ctx);
  const first = run("hold");
  try {
    await waitFor(() => fs.existsSync(starts) && fs.readFileSync(starts, "utf8").includes("hold\n"));
    const second = run("second");
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.deepEqual(fs.readFileSync(starts, "utf8").trim().split("\n"), ["hold"]);
    fs.writeFileSync(release, "go\n");
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.details.status, "completed");
    assert.equal(two.details.status, "completed");
    assert.equal(one.details.limit, 1);
    assert.deepEqual(fs.readFileSync(starts, "utf8").trim().split("\n"), ["hold", "second"]);
  } finally {
    fs.writeFileSync(release, "go\n");
    await first.catch(() => undefined);
  }
});
