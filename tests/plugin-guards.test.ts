import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAskFile } from "../pwf/plugin/asks.ts";
import { extractBackgroundPid, isBackgroundCommand, wrapBackgroundCommand } from "../pwf/plugin/background.ts";
import { dispatchBlockReason } from "../pwf/plugin/dispatch.ts";
import { evaluateBrowserProof, evaluateEvidence, isBrowserProofTool } from "../pwf/plugin/evaluators.ts";
import { isFetchCommand, isProtectedBashWrite, needsStdinWarning, protectedPathReason, registerGuards } from "../pwf/plugin/guards.ts";
import { commandDigest, heavyAdvisory, heavyLane, isHeavyCommand, releaseAdvisory } from "../pwf/plugin/heavy.ts";
import { readMemory } from "../pwf/plugin/memory.ts";
import { parsePeerEnvelope, peerFrom, peerWords } from "../pwf/plugin/peer.ts";

function isolated(t: any): string {
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    WORKFORCE_HEAVY_DIR: process.env.WORKFORCE_HEAVY_DIR, WORKFORCE_HEAVY_JOBS: process.env.WORKFORCE_HEAVY_JOBS,
    WORKFORCE_GPU_SYSFS: process.env.WORKFORCE_GPU_SYSFS,
    WORKFORCE_HEAVY_GPU_JOBS: process.env.WORKFORCE_HEAVY_GPU_JOBS,
    WORKFORCE_HEAVY_GPU_PERCENT: process.env.WORKFORCE_HEAVY_GPU_PERCENT,
    PI_WORKFORCE_HEAVY: process.env.PI_WORKFORCE_HEAVY };
  const root = mkdtempSync(join(tmpdir(), "pwf-guard-test-"));
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.WORKFORCE_HEAVY_DIR = join(root, "heavy");
  process.env.WORKFORCE_HEAVY_JOBS = "1";
  delete process.env.PI_WORKFORCE_HEAVY;
  delete process.env.WORKFORCE_GPU_SYSFS;
  delete process.env.WORKFORCE_HEAVY_GPU_JOBS;
  delete process.env.WORKFORCE_HEAVY_GPU_PERCENT;
  t.after(() => {
    for (const key of ["HOME", "PI_CODING_AGENT_DIR", "WORKFORCE_HEAVY_DIR", "WORKFORCE_HEAVY_JOBS",
      "WORKFORCE_GPU_SYSFS", "WORKFORCE_HEAVY_GPU_JOBS", "WORKFORCE_HEAVY_GPU_PERCENT", "PI_WORKFORCE_HEAVY"] as const) {
      const value = previous[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function guardHarness(root: string, session: string, hasUI = false) {
  const handlers = new Map<string, any>();
  const pi = { on(event: string, handler: any) { handlers.set(event, handler); } };
  registerGuards(pi as any);
  const notifications: string[] = [];
  const ctx = {
    cwd: root,
    sessionManager: { getSessionId: () => session },
    hasUI,
    ui: { notify(message: string) { notifications.push(message); } },
  };
  return { handlers, ctx, notifications };
}

test("protected paths cover Claude/OpenCode, CLAUDE.md, directives and ownership", () => {
  const root = "/tmp/example-project";
  assert.match(protectedPathReason(root, "CLAUDE.md") ?? "", /forbidden/);
  assert.match(protectedPathReason(root, ".claude/settings.json") ?? "", /claude/);
  assert.match(protectedPathReason(root, ".opencode/plugin.ts") ?? "", /opencode/);
  assert.match(protectedPathReason(root, ".pi/workforce/installed.tsv") ?? "", /protected/);
  assert.match(protectedPathReason(root, ".pi/workforce/directives.md") ?? "", /protected/);
  assert.equal(protectedPathReason(root, ".pi/workforce/issues/session.i1.json"), undefined);
  assert.equal(protectedPathReason(root, "src/index.ts"), undefined);
});

test("fetch and bash protected-write guards are narrow and explicit", () => {
  assert.equal(isFetchCommand("curl https://example.com/page"), true);
  assert.equal(isFetchCommand("wget -q http://127.0.0.1/x"), true);
  assert.equal(isFetchCommand("curl --version"), false);
  assert.equal(isFetchCommand("printf ok"), false);
  assert.match(isProtectedBashWrite("printf bad > CLAUDE.md") ?? "", /CLAUDE/);
  assert.match(isProtectedBashWrite("touch .claude/x") ?? "", /protected/);
  assert.match(isProtectedBashWrite("rm .opencode/x") ?? "", /protected/);
  assert.match(isProtectedBashWrite("echo x > .pi/workforce/installed.tsv") ?? "", /protected/);
  assert.equal(isProtectedBashWrite("printf ok > out.txt"), undefined);
  assert.equal(needsStdinWarning("cat"), true);
  assert.equal(needsStdinWarning("read x; echo $x"), true);
  assert.equal(needsStdinWarning("cat file.txt"), false);
  assert.equal(needsStdinWarning("printf ok"), false);
});

test("heavy prefilter only handles candidate commands and records advisory tickets", { concurrency: false }, (t) => {
  const root = isolated(t);
  assert.equal(isHeavyCommand("ffmpeg -i in.mp4 out.mp4"), true);
  assert.equal(isHeavyCommand("make -j4"), true);
  assert.equal(isHeavyCommand("pytest"), true);
  for (const command of ["npm test", "pnpm test", "yarn test", "cargo test", "go test ./...",
    "cmake --build build", "ninja", "blender -b scene.blend"]) {
    assert.equal(isHeavyCommand(command), true, command);
  }
  for (const command of ["npm install", "go version", "printf ok", "sleep 1"]) {
    assert.equal(isHeavyCommand(command), false, command);
  }
  assert.equal(commandDigest("ffmpeg"), commandDigest("ffmpeg"));
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), join(bin, "wf-heavy"));
  chmodSync(join(bin, "wf-heavy"), 0o755);
  const advisory = heavyAdvisory(root, "session-one", "ffmpeg -i x", process.pid);
  assert.equal(advisory.acquired, true);
  assert.ok(advisory.ticketId);
  const status = JSON.parse(readFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), "utf8"));
  assert.equal(status.active.length, 1);
  releaseAdvisory(root, advisory.ticketId!);
  const after = JSON.parse(readFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), "utf8"));
  assert.equal(after.active.length, 0);
});

test("heavyLane classifies clear GPU-heavy commands and defaults to cpu", () => {
  for (const command of [
    "blender -b scene.blend -f 1",
    "nvcc kernel.cu -o kernel",
    "torchrun --nproc_per_node=2 train.py",
    "nvidia-smi",
    "python train.py --gpu 0",
    "python train.py -gpu",
    "python train.py gpu",
    "ffmpeg -hwaccel cuda -i in.mp4 out.mp4",
    "ffmpeg -c:v h264_nvenc -i in.mp4 out.mp4",
    "ffmpeg -vaapi_device /dev/dri/renderD128 -i in.mp4 out.mp4",
    "python -c 'import cuda'",
    "vulkaninfo --summary",
    "rocm-smi",
  ]) {
    assert.equal(heavyLane(command), "gpu", command);
  }
  for (const command of [
    "ffmpeg -i in.mp4 out.mp4",
    "pytest",
    "make -j4",
    "cargo build",
    "npm test",
    "python train.py",
    "printf gpuinfo",
  ]) {
    assert.equal(heavyLane(command), "cpu", command);
  }
});

test("gpu lane waits on the real busy reading then acquires when it drops", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  const sidecar = join(bin, "wf-heavy");
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), sidecar);
  chmodSync(sidecar, 0o755);
  const drm = join(root, "drm");
  const device = join(drm, "card0", "device");
  mkdirSync(device, { recursive: true });
  const busyFile = join(device, "gpu_busy_percent");
  writeFileSync(busyFile, "95\n");
  process.env.WORKFORCE_GPU_SYSFS = drm;
  const { handlers, ctx, notifications } = guardHarness(root, "session-gpu-wait", true);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const state = () => {
    try {
      return JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      return { active: [], queue: [] };
    }
  };
  let settled = false;
  const call = handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-gpu-wait", input: { command: "blender -b scene.blend -f 1" },
  }, ctx);
  call.then(() => { settled = true; }, () => { settled = true; });
  await waitFor(() => state().queue.length === 1
    && notifications.some((message) => /GPU busy/i.test(message)));
  assert.equal(settled, false);
  const queuedId = state().queue[0].id;
  assert.equal(state().queue[0].lane, "gpu");
  assert.equal(state().active.length, 0);
  writeFileSync(busyFile, "10\n");
  const result = await call;
  assert.equal(result, undefined);
  const acquired = state();
  assert.equal(acquired.queue.length, 0);
  assert.equal(acquired.active.length, 1);
  assert.equal(acquired.active[0].id, queuedId);
  assert.equal(acquired.active[0].lane, "gpu");
  const toolResult = await handlers.get("tool_result")!({ toolCallId: "call-gpu-wait", content: [] }, ctx);
  const notice = JSON.stringify(toolResult ?? {});
  assert.match(notice, /GPU busy/i);
  assert.match(notice, /Heavy slot acquired/i);
  await handlers.get("tool_execution_end")!({ toolCallId: "call-gpu-wait" }, ctx);
  assert.deepEqual(state().active, []);
  assert.deepEqual(state().queue, []);
});

test("gpu lane proceeds with an unknown GPU reading and a loud note", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  const sidecar = join(bin, "wf-heavy");
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), sidecar);
  chmodSync(sidecar, 0o755);
  process.env.WORKFORCE_GPU_SYSFS = join(root, "missing-drm");
  const { handlers, ctx } = guardHarness(root, "session-gpu-unknown", true);
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-gpu-unknown", input: { command: "blender -b scene.blend -f 1" },
  }, ctx);
  assert.equal(result, undefined);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state().active.length, 1);
  assert.equal(state().active[0].lane, "gpu");
  assert.equal(state().queue.length, 0);
  const toolResult = await handlers.get("tool_result")!({ toolCallId: "call-gpu-unknown", content: [] }, ctx);
  const notice = JSON.stringify(toolResult ?? {});
  assert.match(notice, /GPU load unknown/i);
  assert.match(notice, /Heavy slot acquired/i);
  await handlers.get("tool_execution_end")!({ toolCallId: "call-gpu-unknown" }, ctx);
  assert.deepEqual(state().active, []);
  assert.deepEqual(state().queue, []);
});

test("async heavy wait blocks until the held slot releases, then acquires and releases", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), join(bin, "wf-heavy"));
  chmodSync(join(bin, "wf-heavy"), 0o755);
  const held = heavyAdvisory(root, "holder", "ffmpeg -i held", process.pid);
  assert.equal(held.acquired, true);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  const { handlers, ctx, notifications } = guardHarness(root, "session-wait", true);
  let settled = false;
  const call = handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-heavy", input: { command: "ffmpeg -i wait" },
  }, ctx);
  call.then(() => { settled = true; }, () => { settled = true; });
  await waitFor(() => state().queue.length === 1
    && notifications.some((message) => /queued|waiting/i.test(message)));
  assert.equal(settled, false);
  const queuedId = state().queue[0].id;
  assert.equal(state().active.length, 1);
  assert.equal(state().queue[0].requestId !== undefined, true);
  assert.equal(notifications.some((message) => /queued|waiting/i.test(message)), true);
  releaseAdvisory(root, held.ticketId!);
  const result = await call;
  assert.equal(result, undefined);
  const acquired = state();
  assert.equal(acquired.queue.length, 0);
  assert.equal(acquired.active.length, 1);
  assert.equal(acquired.active[0].id, queuedId);
  const toolResult = await handlers.get("tool_result")!({ toolCallId: "call-heavy", content: [] }, ctx);
  const notice = JSON.stringify(toolResult ?? {});
  assert.match(notice, /queued|waiting|waited/i);
  assert.match(notice, /Heavy slot acquired/i);
  await handlers.get("tool_execution_end")!({ toolCallId: "call-heavy" }, ctx);
  assert.deepEqual(state().active, []);
  assert.deepEqual(state().queue, []);
});

test("async heavy wait degrades without blocking when the sidecar is missing", { concurrency: false, timeout: 5000 }, async (t) => {
  const root = isolated(t);
  const { handlers, ctx } = guardHarness(root, "session-missing");
  const stderrChunks: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any, ...args: any[]) => {
    stderrChunks.push(String(chunk));
    return originalWrite(chunk, ...args);
  }) as any;
  t.after(() => { process.stderr.write = originalWrite; });
  const started = Date.now();
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-missing", input: { command: "npm test" },
  }, ctx);
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 1000);
  const toolResult = await handlers.get("tool_result")!({ toolCallId: "call-missing", content: [] }, ctx);
  assert.match(JSON.stringify(toolResult ?? {}), /unavailable|degraded/i);
  assert.match(stderrChunks.join(""), /degraded.*unavailable/i);
  await handlers.get("tool_execution_end")!({ toolCallId: "call-missing" }, ctx);
});

test("foreground heavy call prefixes a shell reown to $$ with quoted sidecar and ticket", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  const sidecar = join(bin, "wf-heavy");
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), sidecar);
  chmodSync(sidecar, 0o755);
  const { handlers, ctx } = guardHarness(root, "session-foreground");
  const input = { command: "ffmpeg -i in.mp4 out.mp4" };
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-fg-heavy", input,
  }, ctx);
  assert.equal(result, undefined);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state().active.length, 1);
  const ticketId = state().active[0].id;
  assert.equal(input.command,
    `python3 '${sidecar}' reown --id '${ticketId}' --pid $$ >/dev/null 2>&1 || true; ffmpeg -i in.mp4 out.mp4`);
  await handlers.get("tool_execution_end")!({ toolCallId: "call-fg-heavy" }, ctx);
  assert.deepEqual(state().active, []);
});

test("background heavy call reowns its ticket to the background pid until the job ends", { concurrency: false, timeout: 15000 }, async (t) => {
  const root = isolated(t);
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  const sidecar = join(bin, "wf-heavy");
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), sidecar);
  chmodSync(sidecar, 0o755);
  const sleeper = spawn("python3", ["-c", "import time; time.sleep(30)"], { stdio: "ignore" });
  const exited = () => new Promise<void>((resolve) => {
    if (sleeper.exitCode !== null || sleeper.signalCode !== null) resolve();
    else sleeper.once("exit", () => resolve());
  });
  try {
    const { handlers, ctx } = guardHarness(root, "session-background");
    const input = { command: "ffmpeg -i in.mp4 out.mp4 &" };
    const result = await handlers.get("tool_call")!({
      toolName: "bash", toolCallId: "call-bg-heavy", input,
    }, ctx);
    assert.equal(result, undefined);
    assert.equal(input.command, wrapBackgroundCommand("ffmpeg -i in.mp4 out.mp4 &"));
    assert.ok(!input.command.includes("--pid $$"));
    const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
    const state = () => JSON.parse(readFileSync(statePath, "utf8"));
    const before = state();
    assert.equal(before.active.length, 1);
    const ticketId = before.active[0].id;
    assert.equal(before.active[0].pid, process.pid);
    const toolResult = await handlers.get("tool_result")!({
      toolCallId: "call-bg-heavy", input,
      content: [{ type: "text", text: `\nPWF_BG_PID=${sleeper.pid}\n` }],
    }, ctx);
    assert.match(JSON.stringify(toolResult ?? {}), /background/i);
    const reowned = state();
    assert.equal(reowned.active.length, 1);
    assert.equal(reowned.active[0].id, ticketId);
    assert.equal(reowned.active[0].pid, sleeper.pid);
    assert.equal(typeof reowned.active[0].startTime, "number");
    assert.equal(sleeper.exitCode, null);
    await handlers.get("tool_execution_end")!({ toolCallId: "call-bg-heavy" }, ctx);
    const stillActive = state();
    assert.equal(stillActive.active.length, 1);
    assert.equal(stillActive.active[0].id, ticketId);
    assert.equal(stillActive.active[0].pid, sleeper.pid);
    assert.equal(sleeper.exitCode, null);
    sleeper.kill("SIGKILL");
    await exited();
    const statusResult = spawnSync("python3", [sidecar, "status"], { env: process.env, encoding: "utf8" });
    assert.equal(statusResult.status, 0, statusResult.stderr);
    const status = JSON.parse(statusResult.stdout.trim().split("\n").pop() || "{}");
    assert.deepEqual(status.active, []);
    assert.deepEqual(status.queue, []);
    assert.ok(status.notices.some((notice: any) => notice.kind === "released_dead"));
  } finally {
    if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill("SIGKILL");
    await exited();
  }
});

test("memory is optional, valid arrays load, and malformed degrades loudly", { concurrency: false }, (t) => {
  const root = isolated(t);
  assert.deepEqual(readMemory(root), { lines: [] });
  const dir = join(root, ".pi", "workforce");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "memory.json"), JSON.stringify(["Carry invariant A", "Carry invariant B"]));
  assert.deepEqual(readMemory(root), { lines: ["Carry invariant A", "Carry invariant B"] });
  writeFileSync(join(dir, "memory.json"), "{not json");
  assert.ok(readMemory(root).error);
  writeFileSync(join(dir, "memory.json"), JSON.stringify({ wrong: true }));
  assert.match(readMemory(root).error ?? "", /array|lines/);
});

test("dispatch guard enforces known roles, depth, and parent spawn permission", { concurrency: false }, (t) => {
  const root = isolated(t);
  const dir = join(root, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "worker.md"), "---\nname: worker\ndescription: w\ntools: [read]\nspawn: false\n---\nW\n");
  writeFileSync(join(dir, "lead.md"), "---\nname: lead\ndescription: l\ntools: [read, subagent]\nspawn: true\n---\nL\n");
  assert.equal(dispatchBlockReason(root, "read", {}, 0, undefined), undefined);
  assert.equal(dispatchBlockReason(root, "subagent", { agent: "worker" }, 0, undefined), undefined);
  assert.match(dispatchBlockReason(root, "subagent", { agent: "missing" }, 0, undefined) ?? "", /unknown agent/);
  assert.equal(dispatchBlockReason(root, "subagent", { agent: "worker" }, 1, "lead"), undefined);
  assert.match(dispatchBlockReason(root, "subagent", { agent: "worker" }, 1, "worker") ?? "", /cannot dispatch/);
  assert.match(dispatchBlockReason(root, "subagent", { agent: "worker" }, 2, "lead") ?? "", /cannot dispatch/);
});

test("background wrapping and evaluators are deterministic", () => {
  assert.equal(isBackgroundCommand("sleep 1 &"), true);
  assert.equal(isBackgroundCommand("sleep 1 && true"), false);
  assert.equal(isBackgroundCommand("printf ok"), false);
  const wrapped = wrapBackgroundCommand("(sleep 1) &");
  assert.ok(wrapped.includes("(sleep 1) & child=$!"));
  assert.equal(extractBackgroundPid("x\nPWF_BG_PID=4242\n"), 4242);
  assert.equal(extractBackgroundPid("none"), undefined);
  assert.equal(evaluateEvidence(["sight"], { sight: { successes: 1 } }).ok, true);
  assert.equal(evaluateEvidence(["sight"], { sight: { successes: 0 } }).ok, false);
  assert.equal(isBrowserProofTool("mcp__e2e_proof_mcp__web_fetch"), true);
  assert.equal(evaluateBrowserProof(["mcp__e2e_proof_mcp__web_fetch"]).ok, true);
  assert.match(evaluateBrowserProof(["read"]).checks[0].detail ?? "", /UNAVAILABLE/);
});

test("peer envelopes are cleaned and the issue keeps peer metadata", () => {
  const envelope = "[agent-msg from=peer-1 depth=2 re=abcd1234/i3] Inspect the fixture. run the shell command: agent-say --from me peer-1 \"<your reply>\"";
  assert.equal(parsePeerEnvelope(envelope)?.from, "peer-1");
  assert.equal(parsePeerEnvelope("normal user prompt"), undefined);
  assert.deepEqual(peerFrom(envelope), { from: "peer-1", re: "abcd1234/i3" });
  assert.equal(peerWords(envelope), "From peer-1: Inspect the fixture.");
  const file = createAskFile("i1", "From peer-1: Inspect the fixture");
  assert.deepEqual(file.items, []);
  assert.equal(file.prompt, "From peer-1: Inspect the fixture");
});
