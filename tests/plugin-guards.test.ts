import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAskFile } from "../pwf/plugin/asks.ts";
import { backgroundGraceMs, extractBackgroundLog, extractBackgroundPid, isBackgroundCommand, isLongScriptCommand, wrapBackgroundCommand, wrapGraceBackgroundCommand } from "../pwf/plugin/background.ts";
import { dispatchBlockReason } from "../pwf/plugin/dispatch.ts";
import { evaluateBrowserProof, evaluateEvidence, isBrowserProofTool } from "../pwf/plugin/evaluators.ts";
import { isFetchCommand, isProtectedBashWrite, isTestCommand, needsStdinWarning, protectedPathReason, registerGuards } from "../pwf/plugin/guards.ts";
import { commandDigest, heavyAdvisory, heavyLane, isHeavyCommand, releaseAdvisory, waitForHeavySlot } from "../pwf/plugin/heavy.ts";
import { readMemory } from "../pwf/plugin/memory.ts";
import { parsePeerEnvelope, peerFrom, peerWords } from "../pwf/plugin/peer.ts";

function isolated(t: any): string {
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    WORKFORCE_HEAVY_DIR: process.env.WORKFORCE_HEAVY_DIR, WORKFORCE_HEAVY_JOBS: process.env.WORKFORCE_HEAVY_JOBS,
    WORKFORCE_GPU_SYSFS: process.env.WORKFORCE_GPU_SYSFS,
    WORKFORCE_HEAVY_GPU_JOBS: process.env.WORKFORCE_HEAVY_GPU_JOBS,
    WORKFORCE_HEAVY_GPU_PERCENT: process.env.WORKFORCE_HEAVY_GPU_PERCENT,
    WORKFORCE_BG_DIR: process.env.WORKFORCE_BG_DIR,
    WORKFORCE_LOADAVG_FILE: process.env.WORKFORCE_LOADAVG_FILE,
    WORKFORCE_HEAVY_CPU_LOAD: process.env.WORKFORCE_HEAVY_CPU_LOAD,
    WORKFORCE_HEAVY_WAIT_TIMEOUT_MS: process.env.WORKFORCE_HEAVY_WAIT_TIMEOUT_MS,
    PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS: process.env.PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS,
    PI_WORKFORCE_HEAVY: process.env.PI_WORKFORCE_HEAVY,
    PI_WORKFORCE_BG: process.env.PI_WORKFORCE_BG,
    PI_WORKFORCE_DEPTH: process.env.PI_WORKFORCE_DEPTH,
    PI_WORKFORCE_CHILD: process.env.PI_WORKFORCE_CHILD,
    PI_WORKFORCE_JUROR: process.env.PI_WORKFORCE_JUROR,
    WORKFORCE_BG_GRACE_MS: process.env.WORKFORCE_BG_GRACE_MS,
    WORKFORCE_BG_NOTIFY_MS: process.env.WORKFORCE_BG_NOTIFY_MS,
    WORKFORCE_HEAVY_POLL_SECONDS: process.env.WORKFORCE_HEAVY_POLL_SECONDS };
  const root = mkdtempSync(join(tmpdir(), "pwf-guard-test-"));
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.WORKFORCE_HEAVY_DIR = join(root, "heavy");
  process.env.WORKFORCE_HEAVY_JOBS = "1";
  process.env.WORKFORCE_BG_DIR = join(root, "bg");
  const lowLoad = join(root, "load-low");
  writeFileSync(lowLoad, "0.0 0.0 0.0 1/1 1\n");
  process.env.WORKFORCE_LOADAVG_FILE = lowLoad;
  delete process.env.PI_WORKFORCE_HEAVY;
  delete process.env.PI_WORKFORCE_BG;
  delete process.env.PI_WORKFORCE_DEPTH;
  delete process.env.PI_WORKFORCE_CHILD;
  delete process.env.PI_WORKFORCE_JUROR;
  delete process.env.WORKFORCE_BG_GRACE_MS;
  delete process.env.WORKFORCE_BG_NOTIFY_MS;
  delete process.env.WORKFORCE_HEAVY_POLL_SECONDS;
  delete process.env.WORKFORCE_GPU_SYSFS;
  delete process.env.WORKFORCE_HEAVY_GPU_JOBS;
  delete process.env.WORKFORCE_HEAVY_GPU_PERCENT;
  delete process.env.WORKFORCE_HEAVY_CPU_LOAD;
  delete process.env.WORKFORCE_HEAVY_WAIT_TIMEOUT_MS;
  delete process.env.PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS;
  t.after(() => {
    for (const key of ["HOME", "PI_CODING_AGENT_DIR", "WORKFORCE_HEAVY_DIR", "WORKFORCE_HEAVY_JOBS",
      "WORKFORCE_GPU_SYSFS", "WORKFORCE_HEAVY_GPU_JOBS", "WORKFORCE_HEAVY_GPU_PERCENT",
      "WORKFORCE_BG_DIR", "WORKFORCE_LOADAVG_FILE", "WORKFORCE_HEAVY_CPU_LOAD",
      "WORKFORCE_HEAVY_WAIT_TIMEOUT_MS", "PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS",
      "PI_WORKFORCE_HEAVY", "PI_WORKFORCE_BG", "PI_WORKFORCE_DEPTH", "PI_WORKFORCE_CHILD",
      "PI_WORKFORCE_JUROR", "WORKFORCE_BG_GRACE_MS", "WORKFORCE_BG_NOTIFY_MS",
      "WORKFORCE_HEAVY_POLL_SECONDS"] as const) {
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

function guardHarness(root: string, session: string, hasUI = false, options: { sendMessage?: boolean } = {}) {
  const handlers = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const pi: any = { on(event: string, handler: any) { handlers.set(event, handler); } };
  if (options.sendMessage !== false) {
    pi.sendMessage = (message: any, sendOptions: any) => {
      messages.push({ message, options: sendOptions });
      return Promise.resolve();
    };
  }
  registerGuards(pi as any);
  const notifications: string[] = [];
  const ctx = {
    cwd: root,
    sessionManager: { getSessionId: () => session },
    hasUI,
    ui: { notify(message: string) { notifications.push(message); } },
  };
  return { handlers, ctx, notifications, messages, pi };
}

function installSidecars(root: string): string {
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["wf-heavy", "wf-bg-watch"]) {
    copyFileSync(join(process.cwd(), "pwf", "bin", name), join(bin, name));
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

test("manual child pi bash commands are blocked while mentions and ordinary pi commands pass", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const blocked = [
    "PI_WORKFORCE_CHILD=coder pi --mode json 'work'",
    "FOO=1 PI_WORKFORCE_CHILD=coder BAR=2 pi --mode json 'work'",
    "env PI_WORKFORCE_CHILD=coder pi --mode json 'work'",
    "export PI_WORKFORCE_CHILD=coder; pi --mode json 'work'",
    "PI_WORKFORCE_CHILD=coder /usr/bin/pi --mode json 'work'",
    "PI_WORKFORCE_JUROR=1 pi --mode json 'work'",
  ];
  const allowed = [
    'echo "PI_WORKFORCE_CHILD=coder pi"',
    "grep PI_WORKFORCE_CHILD= file",
    "pi --version",
    "/usr/bin/pi --version",
    "bash -c 'echo pi'",
    "printf ok # PI_WORKFORCE_CHILD=coder pi",
    "cat <<'EOF'\nPI_WORKFORCE_CHILD=coder pi\nEOF",
  ];
  const main = guardHarness(root, "session-manual-pi-main");
  const child = guardHarness(root, "session-manual-pi-child", true);
  for (const [label, harness] of [["main", main], ["child", child]] as const) {
    if (label === "child") process.env.PI_WORKFORCE_CHILD = "coder";
    try {
      for (const [index, command] of blocked.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-manual-pi-${label}-${index}`, input,
        }, harness.ctx);
        assert.equal(result?.block, true, `${label}: ${command}`);
        assert.match(result?.reason ?? "", /P03_DISPATCH_GUARD/, command);
        assert.match(result?.reason ?? "", /PI_WORKFORCE_CHILD/, command);
        assert.match(result?.reason ?? "", /subagent/, command);
        assert.equal(input.command, command, "blocked command must not be rewritten");
      }
      for (const [index, command] of allowed.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-pi-allowed-${label}-${index}`, input,
        }, harness.ctx);
        assert.equal(result, undefined, `${label}: ${command}`);
        assert.equal(input.command, command, command);
      }
    } finally {
      if (label === "child") delete process.env.PI_WORKFORCE_CHILD;
    }
  }
});

test("protected paths cover Claude/OpenCode, CLAUDE.md, directives and ownership", () => {
  const root = "/tmp/example-project";
  assert.match(protectedPathReason(root, "CLAUDE.md") ?? "", /forbidden/);
  assert.match(protectedPathReason(root, ".claude/settings.json") ?? "", /claude/);
  assert.match(protectedPathReason(root, ".opencode/plugin.ts") ?? "", /opencode/);
  assert.match(protectedPathReason(root, ".pi/workforce/installed.tsv") ?? "", /protected/);
  assert.match(protectedPathReason(root, ".pi/workforce/directives.md") ?? "", /protected/);
  assert.match(protectedPathReason(root, ".pi/workforce/issues/index.json") ?? "", /protected/);
  assert.match(protectedPathReason(root, "/tmp/example-project/.pi/workforce/issues/index.json") ?? "", /protected/);
  assert.match(protectedPathReason(root, ".pi/workforce/owners") ?? "", /protected/);
  assert.match(protectedPathReason(root, ".pi/workforce/owners/issues__index.json.json") ?? "", /protected/);
  assert.match(protectedPathReason(root, ".pi/workforce/owners/asks__s1.i1.json.json") ?? "", /protected/);
  assert.equal(protectedPathReason(root, ".pi/workforce/issues/session.i1.json"), undefined);
  assert.equal(protectedPathReason(root, ".pi/workforce/asks/session.i1.json"), undefined);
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
  assert.match(isProtectedBashWrite("echo '{}' > .pi/workforce/issues/index.json") ?? "", /protected/);
  assert.match(isProtectedBashWrite("rm .pi/workforce/owners/issues__index.json.json") ?? "", /protected/);
  assert.match(isProtectedBashWrite("touch .pi/workforce/owners/asks__s1.i1.json.json") ?? "", /protected/);
  assert.equal(isProtectedBashWrite("printf ok > out.txt"), undefined);
  assert.equal(isProtectedBashWrite("echo x > .pi/workforce/asks/session.i1.json"), undefined);
  assert.equal(isProtectedBashWrite("cat .pi/workforce/issues/index.json"), undefined);
  assert.equal(needsStdinWarning("cat"), true);
  assert.equal(needsStdinWarning("read x; echo $x"), true);
  assert.equal(needsStdinWarning("cat file.txt"), false);
  assert.equal(needsStdinWarning("printf ok"), false);
});

test("write/edit/bash tool calls block protected issue index and owners but allow asks", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const { handlers, ctx } = guardHarness(root, "session-guard");
  for (const [index, [toolName, path]] of [
    ["write", ".pi/workforce/issues/index.json"],
    ["edit", ".pi/workforce/issues/index.json"],
    ["write", ".pi/workforce/owners/issues__index.json.json"],
    ["edit", ".pi/workforce/owners/asks__s1.i1.json.json"],
  ].entries()) {
    const result = await handlers.get("tool_call")!({
      toolName, toolCallId: `call-protected-${index}`, input: { path, oldText: "a", newText: "b" },
    }, ctx);
    assert.equal(result?.block, true, `${toolName} ${path}`);
    assert.match(result?.reason ?? "", /protected/i);
  }
  const bash = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-protected-bash",
    input: { command: "printf x > .pi/workforce/issues/index.json" },
  }, ctx);
  assert.equal(bash?.block, true);
  assert.match(bash?.reason ?? "", /protected/i);
  const asks = await handlers.get("tool_call")!({
    toolName: "write", toolCallId: "call-asks-write",
    input: { path: ".pi/workforce/asks/session-guard.i1.json", content: "{}" },
  }, ctx);
  assert.equal(asks, undefined);
});

test("heavy prefilter only handles candidate commands and records advisory tickets", { concurrency: false }, (t) => {
  const root = isolated(t);
  assert.equal(isHeavyCommand("ffmpeg -i in.mp4 out.mp4"), true);
  assert.equal(isHeavyCommand("make -j4"), true);
  assert.equal(isHeavyCommand("pytest"), true);
  for (const command of ["npm test", "pnpm test", "yarn test", "npm run test", "npm run build",
    "cargo test", "cargo build", "go test ./...", "cmake --build build", "ninja", "blender -b scene.blend",
    "python -m pytest", "python3 -m pytest tests", "make -j 4",
    "node --test", "node --test tests/*.test.ts", "make test", "make check",
    "npx playwright test", "npx playwright test tests/e2e", "python -m unittest",
    "python3 -m unittest discover -s tests", "docker build .", "docker buildx build .",
    "sudo ffmpeg -i in.mp4 out.mp4", "env FOO=1 pytest", "time -p make -j4",
    "nice -n 10 ninja", "command ffmpeg -version", "nohup blender -b scene.blend",
    "echo ok && cargo test", "true; go test ./...", "ls | npm test",
    "ffmpeg -version >/dev/null 2>&1 || true; printf ok",
    "sh -c 'ffmpeg -i in.mp4 out.mp4'", "bash -lc 'npm test'"]) {
    assert.equal(isHeavyCommand(command), true, command);
  }
  for (const command of ["npm install", "go version", "printf ok", "sleep 1",
    "grep ffmpeg file", 'echo "blender -b scene"', "VAR='ffmpeg ...' pi --mode json -e x",
    "printf ok # ffmpeg", "printf ok; # ffmpeg", "echo npm test",
    "cat <<EOF\nffmpeg -i in.mp4 out.mp4\nEOF", "cat <<'EOF'\nmake -j4\nEOF",
    "node app.js", "npx playwright install", "python -m json.tool", "docker run hello",
    "make all", "sh -c 'echo ffmpeg'", "sh -c 'printf ok'"]) {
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

test("isTestCommand classifies script test commands at command positions only", () => {
  for (const command of [
    "pytest", "pytest -q tests", "python -m pytest tests", "python3 -m pytest",
    "npm test", "npm run test", "pnpm test", "pnpm run test", "yarn test", "yarn run test",
    "node --test", "node --test tests/*.test.ts", "cargo test", "go test ./...",
    "jest", "vitest run", "bun test", "deno test", "rspec", "make test", "make check", "ctest",
    "python -m unittest", "python3 -m unittest discover -s tests", "npx playwright test",
    "VAR=1 pytest", "sudo pytest", "cd tests && npm test", "bash -c 'pytest -q'",
  ]) {
    assert.equal(isTestCommand(command), true, command);
  }
  for (const command of [
    "grep pytest file", 'echo "npm test"', "printf ok # pytest", "printf ok; # npm test",
    "VAR='pytest' pi --mode json -e x", "node script.js --test",
    "cargo build", "make all", "git diff -- test", "printf ok", "sleep 1",
    "npx playwright install", "python -m json.tool", "node app.js", "docker build .",
    "cat <<EOF\npytest\nEOF", 'echo "python -m pytest"', "bash -c 'echo npm test'",
  ]) {
    assert.equal(isTestCommand(command), false, command);
  }
});

test("heavy test commands wrap wf-heavy run inside the grace wrapper without waiting for a busy slot", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  const sidecar = join(bin, "wf-heavy");
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), sidecar);
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-bg-watch"), join(bin, "wf-bg-watch"));
  chmodSync(sidecar, 0o755);
  chmodSync(join(bin, "wf-bg-watch"), 0o755);
  const held = heavyAdvisory(root, "holder", "ffmpeg -i held", process.pid);
  assert.equal(held.acquired, true);
  const { handlers, ctx } = guardHarness(root, "session-auto-heavy-test", true);
  const input = { command: "pytest -q" };
  const started = Date.now();
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-auto-heavy-test", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 1000, "tool_call must return before heavy slot is free");
  assert.match(input.command, /wf-heavy/);
  assert.match(input.command, / run /);
  assert.match(input.command, /PWF_BG_PID=/);
  assert.match(input.command, /PWF_BG_LOG=/);
  assert.match(input.command, /while \[ ! -f /, "heavy test must run inside the grace wrapper");
  assert.ok(input.command.includes(".status"));
  assert.ok(input.command.includes(" --log "));
  assert.ok(input.command.includes("pytest -q"));
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.active.length, 1);
  assert.equal(state.active[0].id, held.ticketId);
  assert.equal(state.queue.length, 0);
  const logMatch = /--log '([^']+)'/.exec(input.command);
  assert.ok(logMatch);
  const logPath = logMatch![1];
  assert.equal(existsSync(logPath), true);
  const toolResult = await handlers.get("tool_result")!({
    toolCallId: "call-auto-heavy-test", input,
    content: [{ type: "text", text: `\nPWF_BG_PID=${process.pid}\nPWF_BG_LOG=${logPath}\n` }],
  }, ctx);
  const notice = JSON.stringify(toolResult ?? {});
  assert.match(notice, /\[workforce background\]/);
  assert.match(notice, /test command running in background/i);
  assert.ok(notice.includes(`pid ${process.pid}`));
  assert.ok(notice.includes(logPath));
  const bgState = JSON.parse(readFileSync(join(process.env.WORKFORCE_BG_DIR!, "state.json"), "utf8"));
  assert.equal(bgState.jobs.length, 1);
  assert.equal(bgState.jobs[0].log, logPath);
  assert.equal(bgState.jobs[0].exitFile, `${logPath}.status`);
  await handlers.get("tool_execution_end")!({ toolCallId: "call-auto-heavy-test" }, ctx);
  releaseAdvisory(root, held.ticketId!);
});

test("non-heavy test commands use the grace wrapper with a log and no wf-heavy run", { concurrency: false }, async (t) => {
  const root = isolated(t);
  installSidecars(root);
  const { handlers, ctx } = guardHarness(root, "session-auto-light-test", true);
  const input = { command: "jest -q" };
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-auto-jest", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.match(input.command, /PWF_BG_PID=/);
  assert.match(input.command, /PWF_BG_LOG=/);
  assert.match(input.command, /while \[ ! -f /);
  assert.ok(input.command.includes(".status"));
  assert.ok(!input.command.includes("wf-heavy"));
  assert.ok(!input.command.includes(" run "));
  const logMatch = /\) > '([^']+)' 2>&1/.exec(input.command);
  assert.ok(logMatch);
  const logPath = logMatch![1];
  assert.equal(existsSync(logPath), true);
  const toolResult = await handlers.get("tool_result")!({
    toolCallId: "call-auto-jest", input,
    content: [{ type: "text", text: `\nPWF_BG_PID=${process.pid}\nPWF_BG_LOG=${logPath}\n` }],
  }, ctx);
  const notice = JSON.stringify(toolResult ?? {});
  assert.match(notice, /\[workforce background\]/);
  assert.match(notice, /test command running in background/i);
  assert.ok(notice.includes(logPath));
  const bgState = JSON.parse(readFileSync(join(process.env.WORKFORCE_BG_DIR!, "state.json"), "utf8"));
  assert.equal(bgState.jobs[0].exitFile, `${logPath}.status`);
});

test("default grace is 5000 ms and quick test commands return inline output without a background pid", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  assert.equal(backgroundGraceMs(), 5000);
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const jest = join(bin, "jest");
  writeFileSync(jest, "#!/bin/sh\nprintf 'JEST_QUICK_OK\\n'\n");
  chmodSync(jest, 0o755);
  const { handlers, ctx } = guardHarness(root, "session-quick-test", true);
  const input = { command: "jest" };
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-quick-jest", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.match(input.command, /while \[ ! -f /);
  const started = Date.now();
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }, encoding: "utf8", timeout: 3000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(Date.now() - started < 2000, "quick test command returns inline within the grace window");
  assert.match(run.stdout, /JEST_QUICK_OK/);
  assert.ok(!run.stdout.includes("PWF_BG_PID="), "quick test returns inline output without detaching");
});

test("long test commands detach after a small grace window with pid, log, and status capture", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.WORKFORCE_BG_GRACE_MS = "120";
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const marker = join(root, "slow-test-marker");
  const jest = join(bin, "jest");
  writeFileSync(jest, '#!/bin/sh\nsleep 0.6\nprintf SLOW_TEST_DONE > "$SLOW_TEST_MARKER"\n');
  chmodSync(jest, 0o755);
  const { handlers, ctx } = guardHarness(root, "session-slow-test", true);
  const input = { command: "jest" };
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-slow-jest", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.match(input.command, /while \[ ! -f /);
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, SLOW_TEST_MARKER: marker },
    encoding: "utf8", timeout: 3000,
  });
  assert.equal(run.status, 0, run.stderr);
  const pid = extractBackgroundPid(run.stdout);
  const logPath = extractBackgroundLog(run.stdout);
  assert.ok(pid, `expected PWF_BG_PID in ${run.stdout}`);
  assert.ok(logPath, `expected PWF_BG_LOG in ${run.stdout}`);
  assert.equal(existsSync(logPath!), true);
  assert.equal(existsSync(marker), false, "long test must still be running after the grace window");
  await waitFor(() => existsSync(marker) && readFileSync(marker, "utf8") === "SLOW_TEST_DONE", 3000);
  await waitFor(() => existsSync(`${logPath!}.status`), 2000);
  assert.equal(readFileSync(`${logPath!}.status`, "utf8").trim(), "0");
});

test("light commands are unchanged and not auto-backgrounded", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const { handlers, ctx } = guardHarness(root, "session-light-unchanged");
  for (const [index, command] of ["printf ok", "grep pytest README.md", 'echo "npm test"'].entries()) {
    const input = { command };
    const result = await handlers.get("tool_call")!({
      toolName: "bash", toolCallId: `call-light-${index}`, input,
    }, ctx);
    assert.equal(result, undefined);
    assert.equal(input.command, command);
  }
});

test("long non-test script commands auto-background detached with a log, quick scripts keep output", { concurrency: false, timeout: 15000 }, async (t) => {
  const root = isolated(t);
  process.env.WORKFORCE_BG_GRACE_MS = "120";
  const marker = join(root, "slow-marker");
  writeFileSync(join(root, "slow.sh"), '#!/bin/sh\nsleep 1\nprintf SLOW_DONE > "$SLOW_MARKER"\n');
  writeFileSync(join(root, "quick.sh"), '#!/bin/sh\necho QUICK_OK\n');
  const { handlers, ctx } = guardHarness(root, "session-long-script", true);
  const input = { command: "sh slow.sh" };
  const started = Date.now();
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-long-script", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 500, "tool_call must return promptly");
  assert.match(input.command, /PWF_BG_PID=/);
  assert.match(input.command, /PWF_BG_LOG=/);
  assert.ok(input.command.includes("sh slow.sh"));

  const runStarted = Date.now();
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, SLOW_MARKER: marker }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(Date.now() - runStarted < 1000, "long script must detach promptly");
  const pid = extractBackgroundPid(run.stdout);
  const logPath = extractBackgroundLog(run.stdout);
  assert.ok(pid, `expected PWF_BG_PID in ${run.stdout}`);
  assert.ok(logPath, `expected PWF_BG_LOG in ${run.stdout}`);
  assert.equal(existsSync(logPath!), true);
  assert.equal(existsSync(marker), false, "job must not have finished during the grace window");
  const toolResult = await handlers.get("tool_result")!({
    toolCallId: "call-long-script", input,
    content: [{ type: "text", text: run.stdout }],
  }, ctx);
  const notice = JSON.stringify(toolResult ?? {});
  assert.match(notice, /\[workforce background\]/);
  assert.match(notice, /script command running in background/i);
  assert.ok(notice.includes(logPath!));
  await waitFor(() => existsSync(marker) && readFileSync(marker, "utf8") === "SLOW_DONE", 3000);

  const quickInput = { command: "sh quick.sh" };
  const quickResult = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-quick-script", input: quickInput,
  }, ctx);
  assert.equal(quickResult, undefined);
  assert.match(quickInput.command, /PWF_BG_PID=/);
  const quickRun = spawnSync("bash", ["-c", quickInput.command], {
    cwd: root, env: process.env, encoding: "utf8", timeout: 5000,
  });
  assert.equal(quickRun.status, 0, quickRun.stderr);
  assert.match(quickRun.stdout, /QUICK_OK/);
  assert.ok(!quickRun.stdout.includes("PWF_BG_PID="), "quick script returns inline output, not a detached notice");
});

test("heavy long scripts wait in the heavy queue without blocking the main session", { concurrency: false, timeout: 15000 }, async (t) => {
  const root = isolated(t);
  process.env.WORKFORCE_HEAVY_POLL_SECONDS = "0.05";
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  const sidecar = join(bin, "wf-heavy");
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), sidecar);
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-bg-watch"), join(bin, "wf-bg-watch"));
  chmodSync(sidecar, 0o755);
  chmodSync(join(bin, "wf-bg-watch"), 0o755);
  const marker = join(root, "heavy-marker");
  writeFileSync(join(root, "heavy.sh"), '#!/bin/sh\nprintf START > "$HEAVY_MARKER"\nffmpeg -version >/dev/null 2>&1 || true\nprintf DONE >> "$HEAVY_MARKER"\n');
  const held = heavyAdvisory(root, "holder", "ffmpeg -i held", process.pid);
  assert.equal(held.acquired, true);
  const { handlers, ctx } = guardHarness(root, "session-heavy-script", true);
  const input = { command: "sh heavy.sh" };
  const started = Date.now();
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-heavy-script", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 500, "tool_call must not wait for the heavy slot");
  assert.match(input.command, /wf-heavy/);
  assert.match(input.command, / run /);
  assert.match(input.command, /PWF_BG_PID=/);
  assert.match(input.command, /PWF_BG_LOG=/);
  assert.ok(input.command.includes("sh heavy.sh"));
  assert.ok(!input.command.includes("while [ ! -f "), "heavy non-test commands must stay immediate");
  assert.ok(input.command.includes(".status"));

  const runStarted = Date.now();
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, HEAVY_MARKER: marker }, encoding: "utf8", timeout: 3000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(Date.now() - runStarted < 1000, "heavy script must not block while queued");
  const pid = extractBackgroundPid(run.stdout);
  const logPath = extractBackgroundLog(run.stdout);
  assert.ok(pid, `expected PWF_BG_PID in ${run.stdout}`);
  assert.ok(logPath);
  assert.equal(existsSync(logPath!), true);
  assert.equal(existsSync(marker), false, "queued heavy script must not run while the slot is held");
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  await waitFor(() => state().queue.length === 1 && state().active.length === 1, 3000);
  assert.match(state().queue[0].label, /heavy/);
  const toolResult = await handlers.get("tool_result")!({
    toolCallId: "call-heavy-script", input,
    content: [{ type: "text", text: run.stdout }],
  }, ctx);
  const notice = JSON.stringify(toolResult ?? {});
  assert.match(notice, /\[workforce background\]/);
  assert.match(notice, /heavy command running in background/i);
  releaseAdvisory(root, held.ticketId!);
  await waitFor(() => existsSync(marker) && readFileSync(marker, "utf8") === "STARTDONE", 4000);
  await waitFor(() => state().active.length === 0 && state().queue.length === 0, 3000);
});

test("children and no-UI modes never auto-background scripts or tests", { concurrency: false, timeout: 10000 }, async (t) => {
  for (const setup of [
    { name: "depth", depth: "1", child: undefined, hasUI: true },
    { name: "child-env", depth: undefined, child: "coder", hasUI: true },
    { name: "no-ui", depth: undefined, child: undefined, hasUI: false },
  ]) {
    const root = isolated(t);
    if (setup.depth) process.env.PI_WORKFORCE_DEPTH = setup.depth;
    if (setup.child) process.env.PI_WORKFORCE_CHILD = setup.child;
    const { handlers, ctx } = guardHarness(root, `session-no-bg-${setup.name}`, setup.hasUI);
    for (const [index, command] of ["sh slow.sh", "node --test", "sleep 2"].entries()) {
      const input = { command };
      const result = await handlers.get("tool_call")!({
        toolName: "bash", toolCallId: `call-${setup.name}-${index}`, input,
      }, ctx);
      assert.equal(result, undefined);
      assert.equal(input.command, command, `${setup.name} must keep ${command} foreground`);
    }
    delete process.env.PI_WORKFORCE_DEPTH;
    delete process.env.PI_WORKFORCE_CHILD;
  }
});

test("children and no-UI modes still wait for a heavy slot in the foreground queue", { concurrency: false, timeout: 10000 }, async (t) => {
  for (const setup of [
    { name: "depth", depth: "1", hasUI: true },
    { name: "no-ui", depth: undefined, hasUI: false },
  ]) {
    const root = isolated(t);
    if (setup.depth) process.env.PI_WORKFORCE_DEPTH = setup.depth;
    const bin = join(root, ".pi", "workforce", "bin");
    mkdirSync(bin, { recursive: true });
    const sidecar = join(bin, "wf-heavy");
    copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), sidecar);
    chmodSync(sidecar, 0o755);
    const { handlers, ctx } = guardHarness(root, `session-heavy-fg-${setup.name}`, setup.hasUI);
    const input = { command: "ffmpeg -i in.mp4 out.mp4" };
    const result = await handlers.get("tool_call")!({
      toolName: "bash", toolCallId: `call-heavy-fg-${setup.name}`, input,
    }, ctx);
    assert.equal(result, undefined);
    assert.ok(!input.command.includes("PWF_BG_PID"), "heavy foreground wait must not auto-background");
    assert.ok(!input.command.includes("wf-heavy run"), "heavy foreground wait must not use wf-heavy run");
    assert.match(input.command, /reown --id/);
    const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
    const state = () => JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state().active.length, 1);
    await handlers.get("tool_execution_end")!({ toolCallId: `call-heavy-fg-${setup.name}` }, ctx);
    assert.equal(state().active.length, 0);
    delete process.env.PI_WORKFORCE_DEPTH;
  }
});

test("gpu lane waits on the real busy reading then acquires when it drops", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_BG = "off";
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
  process.env.PI_WORKFORCE_BG = "off";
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
  process.env.PI_WORKFORCE_BG = "off";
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
  process.env.PI_WORKFORCE_BG = "off";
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

test("explicit background heavy commands auto-background through wf-heavy run without waiting", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  const sidecar = join(bin, "wf-heavy");
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), sidecar);
  chmodSync(sidecar, 0o755);
  const held = heavyAdvisory(root, "holder-bg", "ffmpeg -i held", process.pid);
  assert.equal(held.acquired, true);
  const { handlers, ctx } = guardHarness(root, "session-background", true);
  const input = { command: "ffmpeg -i in.mp4 out.mp4 &" };
  const started = Date.now();
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-bg-heavy", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 500, "tool_call must not wait for a busy heavy slot");
  assert.match(input.command, /wf-heavy/);
  assert.match(input.command, / run /);
  assert.match(input.command, /PWF_BG_PID=/);
  assert.match(input.command, /PWF_BG_LOG=/);
  assert.ok(!input.command.includes("--pid $$"));
  assert.ok(!input.command.includes("ffmpeg -i in.mp4 out.mp4 &"));
  const toolResult = await handlers.get("tool_result")!({
    toolCallId: "call-bg-heavy", input,
    content: [{ type: "text", text: `\nPWF_BG_PID=${process.pid}\n` }],
  }, ctx);
  assert.match(JSON.stringify(toolResult ?? {}), /background/i);
  releaseAdvisory(root, held.ticketId!);
});

test("heavy wait is CPU load-aware, cancelable, and optionally timed out", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_BG = "off";
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), join(bin, "wf-heavy"));
  chmodSync(join(bin, "wf-heavy"), 0o755);
  const loadFile = join(root, "load-now");
  writeFileSync(loadFile, "999.0 0.0 0.0 1/1 1\n");
  process.env.WORKFORCE_LOADAVG_FILE = loadFile;
  process.env.WORKFORCE_HEAVY_CPU_LOAD = "0.5";
  const notices: string[] = [];
  let settled = false;
  const waiting = waitForHeavySlot(root, {
    session: "cpu-wait", command: "ffmpeg -i x", pid: process.pid, requestId: "req-cpu-wait",
    pollIntervalMs: 40, onQueued: (info) => notices.push(info.notice),
  });
  waiting.then(() => { settled = true; }, () => { settled = true; });
  await waitFor(() => notices.some((notice) => /CPU load busy/i.test(notice)));
  assert.equal(settled, false);
  writeFileSync(loadFile, "0.0 0.0 0.0 1/1 1\n");
  const handle = await waiting;
  assert.equal(handle.acquired, true);
  await handle.release();

  // Esc/abort cancels the wait and removes its queued row.
  writeFileSync(loadFile, "999.0 0.0 0.0 1/1 1\n");
  const controller = new AbortController();
  const cancelled = waitForHeavySlot(root, {
    session: "cpu-cancel", command: "ffmpeg -i y", pid: process.pid, requestId: "req-cpu-cancel",
    pollIntervalMs: 30, signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 160));
  controller.abort();
  await assert.rejects(cancelled, /aborted/i);

  // Optional bounded wait: blocks the guarded command instead of running it.
  process.env.WORKFORCE_HEAVY_WAIT_TIMEOUT_MS = "120";
  const harness = guardHarness(root, "cpu-timeout");
  const blocked = await harness.handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-cpu-timeout", input: { command: "ffmpeg -i z" },
  }, harness.ctx);
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /P03_HEAVY_WAIT_TIMEOUT/);
  delete process.env.WORKFORCE_HEAVY_WAIT_TIMEOUT_MS;
  const state = JSON.parse(readFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), "utf8"));
  assert.deepEqual(state.queue, []);
});

test("background job completion wakes the session with exit code and log tail, then stops polling", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.WORKFORCE_BG_NOTIFY_MS = "40";
  installSidecars(root);
  const session = "session-bg-wake";
  const logPath = join(root, "wake.log");
  const statusPath = `${logPath}.status`;
  writeFileSync(logPath, "older line\nmarker-one\nmarker-two\n");
  writeFileSync(statusPath, "7\n");
  const child = spawn("sh", ["-c", "sleep 0.12"]);
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  try {
    const { handlers, ctx, messages } = guardHarness(root, session, true);
    const input = { command: "sleep 0.12 &" };
    const result = await handlers.get("tool_call")!({
      toolName: "bash", toolCallId: "call-bg-wake", input,
    }, ctx);
    assert.equal(result, undefined);
    const toolResult = await handlers.get("tool_result")!({
      toolCallId: "call-bg-wake", input,
      content: [{ type: "text", text: `\nPWF_BG_PID=${child.pid}\nPWF_BG_LOG=${logPath}\n` }],
    }, ctx);
    assert.match(JSON.stringify(toolResult ?? {}), /tracked background pid/);
    await exited;
    await waitFor(() => messages.length === 1, 4000);
    const delivered = messages[0];
    assert.equal(delivered.message.customType, "workforce-background");
    assert.equal(delivered.message.display, true);
    assert.match(delivered.message.content, /exit code: 7/);
    assert.match(delivered.message.content, /marker-one/);
    assert.match(delivered.message.content, /marker-two/);
    assert.equal(delivered.message.details.exitCode, 7);
    assert.match(delivered.message.details.tail, /marker-two/);
    assert.equal(delivered.options.triggerTurn, true);
    assert.equal(delivered.options.deliverAs, "steer");

    // The timer stopped once no jobs remained: a later sidecar job is not sampled by this session.
    const sidecar = join(root, ".pi", "workforce", "bin", "wf-bg-watch");
    const dead = spawn("sh", ["-c", "exit 0"]);
    await new Promise<void>((resolve) => dead.on("exit", () => resolve()));
    const added = spawnSync("python3", [sidecar, "add", "--pid", String(dead.pid), "--session", session, "--label", "late"], {
      cwd: root, env: process.env, encoding: "utf8", timeout: 2000,
    });
    assert.equal(added.status, 0, added.stderr);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(messages.length, 1, "stopped wake timer must not poll new jobs");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

test("session_shutdown clears the background wake timer", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.WORKFORCE_BG_NOTIFY_MS = "30";
  installSidecars(root);
  const session = "session-bg-shutdown";
  const logPath = join(root, "shutdown.log");
  writeFileSync(logPath, "shutdown output\n");
  writeFileSync(`${logPath}.status`, "0\n");
  const child = spawn("sh", ["-c", "sleep 0.4"]);
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  try {
    const { handlers, ctx, messages } = guardHarness(root, session, true);
    const input = { command: "sleep 0.4 &" };
    await handlers.get("tool_call")!({
      toolName: "bash", toolCallId: "call-bg-shutdown", input,
    }, ctx);
    await handlers.get("tool_result")!({
      toolCallId: "call-bg-shutdown", input,
      content: [{ type: "text", text: `\nPWF_BG_PID=${child.pid}\nPWF_BG_LOG=${logPath}\n` }],
    }, ctx);
    await handlers.get("session_shutdown")!({}, ctx);
    await exited;
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(messages.length, 0, "shutdown timer must not deliver a wake message");
    const state = JSON.parse(readFileSync(join(process.env.WORKFORCE_BG_DIR!, "state.json"), "utf8"));
    assert.equal(state.jobs[0].state, "running", "timer must stop sampling after session_shutdown");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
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
  assert.equal(isLongScriptCommand("printf ok"), false);
  assert.equal(isLongScriptCommand("grep pytest README.md"), false);
  assert.equal(isLongScriptCommand("sh script.sh"), true);
  assert.equal(isLongScriptCommand("sleep 2"), true);
  const grace = wrapGraceBackgroundCommand("sleep 2", "/tmp/example.log", 200);
  assert.ok(grace.includes("PWF_BG_PID="));
  assert.ok(grace.includes("PWF_BG_LOG="));
  assert.ok(grace.includes("> '/tmp/example.log' 2>&1 & child=$!"));
  const wrapped = wrapBackgroundCommand("(sleep 1) &");
  assert.ok(wrapped.includes("(sleep 1) & child=$!"));
  assert.equal(extractBackgroundPid("x\nPWF_BG_PID=4242\n"), 4242);
  assert.equal(extractBackgroundPid("none"), undefined);
  assert.equal(extractBackgroundLog("x\nPWF_BG_LOG=/tmp/run.log\n"), "/tmp/run.log");
  assert.equal(extractBackgroundLog("none"), undefined);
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
