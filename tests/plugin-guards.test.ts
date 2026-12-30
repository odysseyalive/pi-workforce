import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAskFile } from "../pwf/plugin/asks.ts";
import { backgroundGraceMs, extractBackgroundLog, extractBackgroundPid, isBackgroundCommand, isLongScriptCommand, wrapBackgroundCommand, wrapGraceBackgroundCommand } from "../pwf/plugin/background.ts";
import { dispatchBlockReason } from "../pwf/plugin/dispatch.ts";
import { evaluateBrowserProof, evaluateEvidence, isBrowserProofTool } from "../pwf/plugin/evaluators.ts";
import { isFetchCommand, isJurorRole, isProtectedBashWrite, isTestCommand, jurorBashBlockReason, jurorGitSettings, jurorSafeCommand, needsStdinWarning, protectedPathReason, registerGuards } from "../pwf/plugin/guards.ts";
import { commandDigest, heavyAdvisory, heavyLane, isHeavyCommand, isHeavyReleaseCommand, releaseAdvisory, waitForHeavySlot } from "../pwf/plugin/heavy.ts";
import { readMemory } from "../pwf/plugin/memory.ts";
import { parsePeerEnvelope, peerFrom, peerWords } from "../pwf/plugin/peer.ts";
import { gitCleanReaches } from "../pwf/plugin/removal-check.ts";
import { ownInstall } from "./own-install.ts";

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

function guardHarness(root: string, session: string, hasUI = false,
  options: { sendMessage?: boolean; guard?: any; register?: typeof registerGuards } = {}) {
  const handlers = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const pi: any = { on(event: string, handler: any) { handlers.set(event, handler); } };
  if (options.sendMessage !== false) {
    pi.sendMessage = (message: any, sendOptions: any) => {
      messages.push({ message, options: sendOptions });
      return Promise.resolve();
    };
  }
  (options.register ?? registerGuards)(pi as any, options.guard ?? {});
  const notifications: string[] = [];
  const ctx = {
    cwd: root,
    sessionManager: { getSessionId: () => session },
    hasUI,
    ui: { notify(message: string) { notifications.push(message); } },
  };
  return { handlers, ctx, notifications, messages, pi };
}

function resultText(toolResult: any): string {
  return (toolResult?.content ?? [])
    .map((block: any) => block?.type === "text" ? String(block.text ?? "") : "")
    .join("\n");
}

function markerTokenFor(command: string): string {
  const match = /PWF_BG_TOKEN=([A-Za-z0-9_-]+)/.exec(command);
  assert.ok(match, `expected a marker token in: ${command}`);
  return match![1];
}

function backgroundMarkerLines(command: string, pid: number, logPath?: string): string {
  const token = markerTokenFor(command);
  return `\nPWF_BG_PID=${pid} PWF_BG_TOKEN=${token}\n` +
    (logPath === undefined ? "" : `PWF_BG_LOG=${logPath} PWF_BG_TOKEN=${token}\n`);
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

test("bash commands setting or exporting PI_WORKFORCE_HEAVY are refused in main and child sessions", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const blocked = [
    "PI_WORKFORCE_HEAVY=off npm test",
    "PI_WORKFORCE_HEAVY=0 ffmpeg -i in.mp4 out.mp4",
    "FOO=1 PI_WORKFORCE_HEAVY=off npm test",
    "PI_WORKFORCE_HEAVY=off",
    "export PI_WORKFORCE_HEAVY=1",
    "export PI_WORKFORCE_HEAVY",
    "export FOO=1 PI_WORKFORCE_HEAVY=off",
    "env PI_WORKFORCE_HEAVY=off npm test",
    "env -i PI_WORKFORCE_HEAVY=0 npm test",
    "sudo PI_WORKFORCE_HEAVY=off npm test",
    "PI_WORKFORCE_HEAVY=off; npm test",
    "echo ok && PI_WORKFORCE_HEAVY=off npm test",
    "bash -c 'PI_WORKFORCE_HEAVY=off npm test'",
    "sh -c \"export PI_WORKFORCE_HEAVY=1; npm test\"",
  ];
  const allowed = [
    "echo PI_WORKFORCE_HEAVY=off",
    "echo \"export PI_WORKFORCE_HEAVY=1\"",
    "printf '%s\\n' PI_WORKFORCE_HEAVY=off",
    "grep PI_WORKFORCE_HEAVY= file",
    "printenv PI_WORKFORCE_HEAVY",
    "echo $PI_WORKFORCE_HEAVY",
    "test -n \"$PI_WORKFORCE_HEAVY\"",
    "printf ok # PI_WORKFORCE_HEAVY=off",
    "cat <<'EOF'\nPI_WORKFORCE_HEAVY=off npm test\nEOF",
    "bash -c 'echo PI_WORKFORCE_HEAVY=off'",
    "true && echo \"export PI_WORKFORCE_HEAVY=1\"",
  ];
  const main = guardHarness(root, "session-heavy-bypass-main");
  const child = guardHarness(root, "session-heavy-bypass-child", true);
  for (const [label, harness] of [["main", main], ["child", child]] as const) {
    if (label === "child") process.env.PI_WORKFORCE_CHILD = "coder";
    try {
      for (const [index, command] of blocked.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-heavy-bypass-${label}-${index}`, input,
        }, harness.ctx);
        assert.equal(result?.block, true, `${label}: ${command}`);
        assert.match(result?.reason ?? "", /P03_HEAVY_GUARD/, command);
        assert.match(result?.reason ?? "", /PI_WORKFORCE_HEAVY/, command);
        assert.match(result?.reason ?? "", /heavy queue/i, command);
        assert.match(result?.reason ?? "", /plugin/i, command);
        assert.equal(input.command, command, "blocked command must not be rewritten");
      }
      for (const [index, command] of allowed.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-heavy-bypass-allowed-${label}-${index}`, input,
        }, harness.ctx);
        assert.equal(result, undefined, `${label}: ${command}`);
        assert.equal(input.command, command, `${label}: ${command}`);
      }
    } finally {
      if (label === "child") delete process.env.PI_WORKFORCE_CHILD;
    }
  }
});

test("bash commands that manually release a heavy queue ticket are refused in main and child sessions", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const blocked = [
    "wf-heavy release --id h-123",
    "wf-heavy release",
    "/usr/local/bin/wf-heavy release --id h-123",
    "./.pi/workforce/bin/wf-heavy release --id h-123",
    "sudo wf-heavy release --id h-123",
    "env FOO=1 wf-heavy release --id h-123",
    "FOO=1 wf-heavy release --id h-123",
    "echo ok && wf-heavy release --id h-123",
    "python3 .pi/workforce/bin/wf-heavy release --id h-123",
    "python3 /tmp/workforce/wf-heavy release --id h-123",
    "python3 -u /tmp/workforce/wf-heavy release --id h-123",
    "sudo python3 /tmp/workforce/wf-heavy release --id h-123",
    "exec wf-heavy release --id h-123",
    "bash -c 'wf-heavy release --id h-123'",
    "sh -c \"cd /tmp && /opt/wf-heavy release --id h-123\"",
  ];
  const allowed = [
    "wf-heavy run --id h-123 -- ffmpeg -i in.mp4 out.mp4",
    "wf-heavy acquire --session s --digest d --label l --lane cpu --pid 1",
    "wf-heavy reown --id h-123 --pid 2",
    "wf-heavy status",
    "wf-heavy --help",
    "echo \"wf-heavy release --id h-123\"",
    "printf '%s\\n' 'wf-heavy release --id h-123'",
    "grep 'wf-heavy release' file",
    "cat <<'EOF'\nwf-heavy release --id h-123\nEOF",
    "printf ok # wf-heavy release --id h-123",
    "bash -c 'echo wf-heavy release --id h-123'",
    "python3 -c 'print(\"wf-heavy release --id h-123\")'",
    "python3 script.py wf-heavy release",
    "python3 - <<'PY'\nprint('wf-heavy release --id h-123')\nPY",
  ];
  for (const command of blocked) assert.equal(isHeavyReleaseCommand(command), true, command);
  for (const command of allowed) assert.equal(isHeavyReleaseCommand(command), false, command);
  const main = guardHarness(root, "session-heavy-release-main");
  const child = guardHarness(root, "session-heavy-release-child", true);
  for (const [label, harness] of [["main", main], ["child", child]] as const) {
    if (label === "child") process.env.PI_WORKFORCE_CHILD = "coder";
    try {
      for (const [index, command] of blocked.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-heavy-release-${label}-${index}`, input,
        }, harness.ctx);
        assert.equal(result?.block, true, `${label}: ${command}`);
        assert.match(result?.reason ?? "", /P03_HEAVY_GUARD/, command);
        assert.match(result?.reason ?? "", /wf-heavy release/, command);
        assert.match(result?.reason ?? "", /plugin/i, command);
        assert.match(result?.reason ?? "", /release/i, command);
        assert.equal(input.command, command, "blocked command must not be rewritten");
      }
      for (const [index, command] of allowed.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-heavy-release-allowed-${label}-${index}`, input,
        }, harness.ctx);
        assert.equal(result, undefined, `${label}: ${command}`);
        assert.equal(input.command, command, `${label}: ${command}`);
      }
    } finally {
      if (label === "child") delete process.env.PI_WORKFORCE_CHILD;
    }
  }
});

test("bash kill of a live agent pid is blocked with /subagent-stop in main and child sessions", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const agentPid = 41001;
  const otherPid = 41002;
  const spawnId = "wf-test-agent-0001";
  const blocked = [
    `kill ${agentPid}`,
    `kill -9 ${agentPid}`,
    `kill -TERM ${agentPid}`,
    `kill -SIGTERM ${agentPid}`,
    `kill -s TERM ${agentPid}`,
    `kill -n 9 ${agentPid}`,
    `kill ${otherPid} ${agentPid}`,
    `kill -- ${agentPid}`,
    `/bin/kill -9 ${agentPid}`,
    `echo ok && kill ${agentPid}`,
    `bash -c 'kill -9 ${agentPid}'`,
    `pkill ${agentPid}`,
    `pkill -f ${spawnId}`,
  ];
  const allowed = [
    `kill ${otherPid}`,
    `kill -9 999999`,
    `echo "kill ${agentPid}"`,
    `printf '%s\\n' 'kill -9 ${agentPid}'`,
    `grep 'kill ${agentPid}' file`,
    `cat <<'EOF'\nkill ${agentPid}\nEOF`,
    `echo kill ${agentPid} # kill ${agentPid}`,
    `kill -0 ${agentPid}`,
  ];
  const main = guardHarness(root, "session-kill-main", false, {
    guard: { getLiveAgents: () => [{ pid: agentPid, agent: "coder", spawnId }] },
  });
  const child = guardHarness(root, "session-kill-child", true, {
    guard: {
      getLiveAgentPids: () => [agentPid],
      getLiveAgents: () => [{ pid: agentPid, agent: "coder", spawnId }],
    },
  });
  for (const [label, harness] of [["main", main], ["child", child]] as const) {
    if (label === "child") process.env.PI_WORKFORCE_CHILD = "coder";
    try {
      for (const [index, command] of blocked.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-agent-kill-${label}-${index}`, input,
        }, harness.ctx);
        assert.equal(result?.block, true, `${label}: ${command}`);
        assert.match(result?.reason ?? "", /P03_AGENT_STOP_GUARD/, command);
        assert.match(result?.reason ?? "", /\/subagent-stop/, command);
        assert.equal(input.command, command, "blocked kill command must not be rewritten");
      }
      for (const [index, command] of allowed.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-agent-kill-allowed-${label}-${index}`, input,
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

test("conversion secret guard blocks only direct .mcp.json reads while a conversion is asked for", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const normal = guardHarness(root, "session-convert-normal");
  const readNormal = await normal.handlers.get("tool_call")!({
    toolName: "read", toolCallId: "call-normal-read", input: { path: ".mcp.json" },
  }, normal.ctx);
  assert.equal(readNormal, undefined);
  const catNormal = await normal.handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-normal-cat", input: { command: "cat .mcp.json" },
  }, normal.ctx);
  assert.equal(catNormal, undefined);

  const convert = guardHarness(root, "session-convert-guard");
  await convert.handlers.get("input")!({
    text: "convert this Claude project to Pi", source: "interactive",
  }, convert.ctx);
  for (const [index, [toolName, input]] of [
    ["read", { path: ".mcp.json" }],
    ["read", { path: "project/.mcp.json" }],
    ["bash", { command: "cat .mcp.json" }],
    ["bash", { command: "cat ./.mcp.json >/dev/null" }],
    ["bash", { command: "head -n 5 .mcp.json" }],
  ].entries()) {
    const result = await convert.handlers.get("tool_call")!({
      toolName, toolCallId: `call-convert-${index}`, input,
    }, convert.ctx);
    assert.equal(result?.block, true, `${toolName} ${JSON.stringify(input)}`);
    assert.match(result?.reason ?? "", /P03_CONVERT_SECRET_GUARD/);
    assert.match(result?.reason ?? "", /workforce[\\/]bin[\\/]pwf/);
  }
  for (const [index, [toolName, input]] of [
    ["read", { path: ".claude/settings.json" }],
    ["read", { path: "src/index.ts" }],
    ["bash", { command: "cat README.md" }],
    ["bash", { command: "cat .mcp.json.example" }],
    ["bash", { command: "echo .mcp.json" }],
    ["bash", { command: "grep TODO src/a.ts" }],
  ].entries()) {
    const result = await convert.handlers.get("tool_call")!({
      toolName, toolCallId: `call-convert-allowed-${index}`, input,
    }, convert.ctx);
    assert.equal(result, undefined, `${toolName} ${JSON.stringify(input)}`);
  }

  const promptOnly = guardHarness(root, "session-convert-prompt");
  await promptOnly.handlers.get("before_agent_start")!({
    messageType: "user", prompt: "/skill:convert-claude /tmp/project",
    systemPromptOptions: { sections: {} }, systemPrompt: "base",
  }, promptOnly.ctx);
  const blocked = await promptOnly.handlers.get("tool_call")!({
    toolName: "read", toolCallId: "call-prompt-convert", input: { path: ".mcp.json" },
  }, promptOnly.ctx);
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /P03_CONVERT_SECRET_GUARD/);
});

test("protected bash writes require a protected target and ignore read-only redirects", { concurrency: false }, async (t) => {
  for (const command of [
    "ls .pi/workforce/owners 2>/dev/null",
    "cat .pi/workforce/issues/index.json >/dev/null",
    "cat .pi/workforce/directives.md 2>/dev/null",
    "ls .claude 2>/dev/null",
    "echo x 2>&1",
    "echo x >&2",
    "echo x 1>&2",
    "echo x >&-",
    "echo x 2>/dev/null",
    "printf '%s\\n' '> .claude/settings.json'",
    "echo 'x > .claude/settings.json'",
    "cat .pi/workforce/owners/issues__index.json.json",
    "echo x > .pi/workforce/issues/index.json.tmp",
    "echo x > .pi/workforce/owners2",
    "printf ok > out.txt",
  ]) {
    assert.equal(isProtectedBashWrite(command), undefined, command);
  }
  for (const [command, pattern] of [
    ["printf bad > CLAUDE.md", /CLAUDE/],
    ["echo x >> CLAUDE.md", /CLAUDE/],
    ["touch CLAUDE.md", /CLAUDE/],
    ["rm CLAUDE.md", /CLAUDE/],
    ["cp foo CLAUDE.md", /CLAUDE/],
    ["mv foo CLAUDE.md", /CLAUDE/],
    ["printf x > .claude/settings.json", /protected/],
    ["printf x >> .claude/settings.json", /protected/],
    ["printf x >\".claude/settings.json\"", /protected/],
    ["tee .claude/settings.json", /protected/],
    ["touch .claude/settings.json", /protected/],
    ["rm .claude/settings.json", /protected/],
    ["cp foo .claude/settings.json", /protected/],
    ["cp -t .claude/settings.json foo", /protected/],
    ["mv foo .claude/settings.json", /protected/],
    ["mv .claude/settings.json /tmp/out", /protected/],
    ["printf x > .opencode/plugin.ts", /protected/],
    ["printf x >> .opencode/plugin.ts", /protected/],
    ["tee .opencode/plugin.ts", /protected/],
    ["touch .opencode/plugin.ts", /protected/],
    ["rm .opencode/plugin.ts", /protected/],
    ["cp foo .opencode/plugin.ts", /protected/],
    ["mv foo .opencode/plugin.ts", /protected/],
    ["echo x > .pi/workforce/installed.tsv", /protected/],
    ["echo x >> .pi/workforce/installed.tsv", /protected/],
    ["tee .pi/workforce/installed.tsv", /protected/],
    ["touch .pi/workforce/installed.tsv", /protected/],
    ["rm .pi/workforce/installed.tsv", /protected/],
    ["cp foo .pi/workforce/installed.tsv", /protected/],
    ["mv foo .pi/workforce/installed.tsv", /protected/],
    ["echo x > .pi/workforce/directives.md", /protected/],
    ["tee .pi/workforce/directives.md", /protected/],
    ["touch .pi/workforce/directives.md", /protected/],
    ["rm .pi/workforce/directives.md", /protected/],
    ["cp foo .pi/workforce/directives.md", /protected/],
    ["mv foo .pi/workforce/directives.md", /protected/],
    ["echo '{}' > .pi/workforce/issues/index.json", /protected/],
    ["echo '{}' >> .pi/workforce/issues/index.json", /protected/],
    ["tee .pi/workforce/issues/index.json", /protected/],
    ["touch .pi/workforce/issues/index.json", /protected/],
    ["rm .pi/workforce/issues/index.json", /protected/],
    ["cp foo .pi/workforce/issues/index.json", /protected/],
    ["mv foo .pi/workforce/issues/index.json", /protected/],
    ["rm .pi/workforce/owners/issues__index.json.json", /protected/],
    ["touch .pi/workforce/owners/asks__s1.i1.json.json", /protected/],
    ["echo x > .pi/workforce/owners/new.json", /protected/],
    ["tee .pi/workforce/owners/new.json", /protected/],
    ["cp foo .pi/workforce/owners/new.json", /protected/],
    ["mv foo .pi/workforce/owners/new.json", /protected/],
    ["touch .pi/workforce/owners", /protected/],
    ["rm -rf .pi/workforce/owners", /protected/],
    ["rm .claude/x >/dev/null 2>&1", /protected/],
    ["echo ok && touch .claude/x", /protected/],
    ["sudo touch .claude/x", /protected/],
    ["env FOO=1 rm .opencode/x", /protected/],
    ["bash -c 'echo x > .claude/settings.json'", /protected/],
  ] as const) {
    assert.match(isProtectedBashWrite(command) ?? "", pattern, command);
  }
  const root = isolated(t);
  const harness = guardHarness(root, "session-protected-shell");
  const allowed = await harness.handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-shell-readonly",
    input: { command: "ls .pi/workforce/owners 2>/dev/null" },
  }, harness.ctx);
  assert.equal(allowed, undefined);
  const blocked = await harness.handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-shell-write",
    input: { command: "echo x > .claude/settings.json" },
  }, harness.ctx);
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /P03_GUARD_PROTECTED_WRITE/);
});

test("read-only python commands pass the protected write guard while redirected writes block", { concurrency: false }, async (t) => {
  for (const command of [
    "python3 script.py --config .claude/settings.json",
    "python3 script.py --config .opencode/plugin.ts",
    "python3 script.py --config .claude/settings.json >/dev/null 2>&1",
    "python3 -c 'print(1 > 2)' --config .claude/settings.json",
    "python3 -c 'print(1 >= 2)' --config .claude/settings.json",
    "python3 -c 'print(\"a > b\")' --config .claude/settings.json",
    "python3 -c 'print(\"a -> b\")' --config .opencode/plugin.ts",
    "python3 -c 'print(\"> .claude/settings.json\")' --config .claude/settings.json",
    "python3 -c 'print(\"< .opencode/plugin.ts\")'",
    "python3 -c 'import pathlib; print(pathlib.Path(\".claude/settings.json\").read_text())'",
    "python3 -c 'print(1 > 2); print(\"-> .claude/settings.json\")'",
    "python - <<'PY'\nprint('x > .claude/settings.json')\nPY",
    "script.py --config .claude/settings.json",
  ]) {
    assert.equal(isProtectedBashWrite(command), undefined, command);
  }
  for (const [command, pattern] of [
    ["python3 -c 'print(\"x\")' > .claude/settings.json", /protected/],
    ["python3 script.py >> .claude/settings.json", /protected/],
    ["python3 script.py > \".claude/settings.json\"", /protected/],
    ["python3 script.py > .opencode/plugin.ts", /protected/],
    ["python3 script.py >> .opencode/plugin.ts", /protected/],
    ["python3 script.py > CLAUDE.md", /CLAUDE/],
    ["python3 script.py >> CLAUDE.md", /CLAUDE/],
    ["python3 script.py > .pi/workforce/owners/new.json", /protected/],
    ["python3 script.py >> .pi/workforce/issues/index.json", /protected/],
    ["python3 script.py > .pi/workforce/installed.tsv", /protected/],
    ["python3 script.py > .pi/workforce/directives.md", /protected/],
    ["python3 script.py 2> .claude/error.log", /protected/],
    ["python3 script.py 2>&1 | tee .claude/log.txt", /protected/],
    ["python3 -c 'print(1 > 2)' --config .claude/settings.json > .claude/out.txt", /protected/],
  ] as const) {
    assert.match(isProtectedBashWrite(command) ?? "", pattern, command);
  }
  const root = isolated(t);
  const harness = guardHarness(root, "session-protected-python");
  const allowed = await harness.handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-python-readonly",
    input: { command: "python3 -c 'print(1 > 2)' --config .claude/settings.json" },
  }, harness.ctx);
  assert.equal(allowed, undefined);
  const blocked = await harness.handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-python-write",
    input: { command: "python3 -c 'print(\"x\")' > .claude/settings.json" },
  }, harness.ctx);
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /P03_GUARD_PROTECTED_WRITE/);
});

test("protected bash writes resolve cd-relative targets and cover extra write mechanisms", () => {
  const readOnly = [
    "ls .pi/workforce/owners 2>/dev/null",
    "cat CLAUDE.md > /tmp/x",
    "grep a .claude/settings.json 2>&1 | head",
    "python3 -c \"print(open('.claude/x').read())\"",
    "python3 -c \"print(\\\"open('.claude/x','w')\\\")\"",
    "find .claude -name '*.md' >/dev/null",
    "cp .claude/a.md /tmp/a.md",
    "echo hi > notes.txt; cat .claude/x",
    "sed -n 's/a/b/p' .claude/settings.json",
    "python3 -c 'import pathlib; print(pathlib.Path(\".claude/settings.json\").read_text())'",
  ];
  for (const command of readOnly) {
    assert.equal(isProtectedBashWrite(command), undefined, command);
  }
  const blocked = [
    "echo x > .claude/settings.json",
    "echo x >> CLAUDE.md",
    "rm -rf .claude",
    "cp a.md .claude/a.md",
    "mv x .pi/workforce/owners/y",
    "tee .opencode/x < a",
    "sed -i s/a/b/ .claude/settings.json",
    "cd .claude && echo x > settings.json",
    "cd .claude; echo x > settings.json",
    "echo ok && cd .claude && sed -i s/a/b/ settings.json",
    "cd .claude && truncate -s0 settings.json",
    "cd .claude && dd if=a of=settings.json",
    "cd .claude && install a settings.json",
    "cd .claude && ln -sf a settings.json",
    "cd .claude && python3 -c \"open('settings.json','w').write('a')\"",
    "python3 -c \"open('.claude/x','w').write('a')\"",
    "python3 - <<'PY'\nopen('.claude/x','w').write('a')\nPY",
    "python3 -c \"from pathlib import Path; Path('.claude/x').write_text('a')\"",
    "echo x > \"$PWD/.claude/x\"",
    "echo x > ./.claude/x",
    "rm .pi/workforce/issues/index.json",
    "mkdir -p .claude/new",
    "touch CLAUDE.md",
    "echo x 2>/dev/null > .claude/x",
    "cat a | tee -a CLAUDE.md",
    "mv .claude /tmp/gone",
    "truncate -s0 CLAUDE.md",
    "dd if=a of=.claude/x",
    "install a .claude/x",
    "ln -sf a .claude/x",
    "echo x > '.claude/x'",
    "bash -c 'echo x > .claude/x'",
    "bash -c 'cd .claude && echo x > settings.json'",
  ];
  for (const command of blocked) {
    assert.match(isProtectedBashWrite(command) ?? "", /protected|CLAUDE/, command);
  }
});

test("read-only node commands pass the protected write guard while node writes to protected paths block", { concurrency: false }, async (t) => {
  const allowed = [
    "node -e \"console.log(require('fs').readFileSync('CLAUDE.md','utf8'))\"",
    "node -e \"console.log(require('fs').readFileSync('.claude/settings.json','utf8'))\"",
    "node -e \"console.log(require('fs').readFileSync('.pi/workforce/issues/index.json','utf8'))\"",
    "node -e \"console.log('writeFileSync(\\\"CLAUDE.md\\\",\\\"x\\\")')\"",
    "node -e \"// fs.writeFileSync('CLAUDE.md','x')\nconsole.log('ok')\"",
    "node -e \"/* writeFileSync('CLAUDE.md','x') */ console.log('ok')\"",
    "node --eval \"console.log('ok')\"",
    "node script.js --config .claude/settings.json",
    "node -e \"require('fs').writeFileSync('out.txt','x')\"",
    "node -e \"require('fs').writeFileSync('.pi/workforce/issues/session.i1.json','x')\"",
    "node -e \"require('fs').writeFileSync('CLAUDE.md.bak','x')\"",
    "node -e \"require('fs').writeFileSync('.claude2/settings.json','x')\"",
    "node -e \"require('fs').openSync('.claude/x','r')\"",
    "node -e \"const fs=require('fs'); console.log(fs.existsSync('.opencode/plugin.ts'))\"",
    "node - <<'JS'\nconsole.log('writeFileSync(\"CLAUDE.md\",\"x\")')\nJS",
  ];
  const blocked = [
    "node -e \"require('fs').writeFileSync('CLAUDE.md','x')\"",
    "node -e \"require('fs').writeFileSync('./CLAUDE.md','x')\"",
    "node --eval \"require('fs').writeFileSync('.claude/settings.json','x')\"",
    "node --eval=\"require('fs').writeFileSync('.opencode/plugin.ts','x')\"",
    "node -e \"require('fs').writeFileSync('.pi/workforce/issues/index.json','{}')\"",
    "node -e \"require('fs').writeFileSync('.pi/workforce/owners/asks__s1.i1.json.json','{}')\"",
    "node -e \"require('fs').writeFileSync('.pi/workforce/installed.tsv','x')\"",
    "node -e \"require('fs').writeFileSync('.pi/workforce/directives.md','x')\"",
    "node -e \"const fs=require('fs'); fs.appendFileSync('CLAUDE.md','x')\"",
    "node -e \"require('fs').writeFile('CLAUDE.md','x',()=>{})\"",
    "node -e \"require('fs').createWriteStream('CLAUDE.md')\"",
    "node -e \"const { writeFileSync } = require('fs'); writeFileSync('CLAUDE.md','x')\"",
    "node -e \"const path=require('path'); require('fs').writeFileSync(path.join('.claude','settings.json'),'x')\"",
    "node -e \"require('fs').writeFileSync(require('path').resolve('CLAUDE.md'),'x')\"",
    "node -e 'require(\"fs\").writeFileSync(\"CLAUDE.md\",\"x\")'",
    "node -e 'require(\"fs\").writeFileSync(`CLAUDE.md`, `x`)'",
    "node -e 'require(\"fs\").writeFileSync(`.claude/${name}`, `x`)'",
    "node -pe \"require('fs').writeFileSync('CLAUDE.md','x')\"",
    "node -e \"require('fs').openSync('CLAUDE.md','w')\"",
    "cd .claude && node -e \"require('fs').writeFileSync('settings.json','x')\"",
    "FOO=1 node --eval \"require('fs').writeFileSync('CLAUDE.md','x')\"",
    "sudo node -e \"require('fs').writeFileSync('CLAUDE.md','x')\"",
    "node - <<'JS'\nrequire('fs').writeFileSync('.claude/x','a')\nJS",
  ];
  for (const command of allowed) {
    assert.equal(isProtectedBashWrite(command), undefined, command);
  }
  for (const command of blocked) {
    assert.match(isProtectedBashWrite(command) ?? "", /protected|CLAUDE/, command);
  }
  const root = isolated(t);
  const main = guardHarness(root, "session-protected-node-main");
  const child = guardHarness(root, "session-protected-node-child", true);
  for (const [label, harness] of [["main", main], ["child", child]] as const) {
    if (label === "child") process.env.PI_WORKFORCE_CHILD = "coder";
    try {
      for (const [index, command] of blocked.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-node-blocked-${label}-${index}`, input,
        }, harness.ctx);
        assert.equal(result?.block, true, `${label}: ${command}`);
        assert.match(result?.reason ?? "", /P03_GUARD_PROTECTED_WRITE/, command);
        assert.equal(input.command, command, "blocked command must not be rewritten");
      }
      for (const [index, command] of allowed.entries()) {
        const input = { command };
        const result = await harness.handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-node-allowed-${label}-${index}`, input,
        }, harness.ctx);
        assert.equal(result, undefined, `${label}: ${command}`);
        assert.equal(input.command, command, `${label}: ${command}`);
      }
    } finally {
      if (label === "child") delete process.env.PI_WORKFORCE_CHILD;
    }
  }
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
  const { handlers, ctx, messages } = guardHarness(root, "session-auto-heavy-test", true);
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
    content: [{ type: "text", text: backgroundMarkerLines(input.command, process.pid, logPath) }],
  }, ctx);
  const visible = resultText(toolResult);
  assert.match(visible, /Run the tests/);
  assert.match(visible, new RegExp(`pid ${process.pid}`));
  assert.match(visible, /still running/i);
  assert.match(visible, /MUST NOT be started again/i);
  assert.match(visible, /result will arrive by itself when it ends/i);
  assert.doesNotMatch(visible, /PWF_BG_|\[workforce background\]/);
  assert.ok(visible.includes(logPath));
  const modelMessage = messages.find((entry) => entry.message.customType === "workforce-background-start")?.message;
  assert.ok(modelMessage, "full background start detail goes to the model as a hidden custom message");
  assert.equal(modelMessage.display, false);
  assert.match(modelMessage.content, /\[workforce background\]/);
  assert.match(modelMessage.content, /test command running in background/i);
  assert.ok(modelMessage.content.includes(`pid ${process.pid}`));
  assert.ok(modelMessage.content.includes(logPath));
  const bgState = JSON.parse(readFileSync(join(process.env.WORKFORCE_BG_DIR!, "state.json"), "utf8"));
  assert.equal(bgState.jobs.length, 1);
  assert.equal(bgState.jobs[0].log, logPath);
  assert.equal(bgState.jobs[0].exitFile, `${logPath}.status`);
  releaseAdvisory(root, held.ticketId!);
});

test("non-heavy test commands use the grace wrapper with a log and no wf-heavy run", { concurrency: false }, async (t) => {
  const root = isolated(t);
  installSidecars(root);
  const { handlers, ctx, messages } = guardHarness(root, "session-auto-light-test", true);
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
    content: [{ type: "text", text: backgroundMarkerLines(input.command, process.pid, logPath) }],
  }, ctx);
  const visible = resultText(toolResult);
  assert.match(visible, /Run the tests/);
  assert.match(visible, new RegExp(`pid ${process.pid}`));
  assert.match(visible, /still running/i);
  assert.match(visible, /MUST NOT be started again/i);
  assert.match(visible, /result will arrive by itself when it ends/i);
  assert.doesNotMatch(visible, /PWF_BG_|\[workforce background\]/);
  assert.ok(visible.includes(logPath));
  const modelMessage = messages.find((entry) => entry.message.customType === "workforce-background-start")?.message;
  assert.ok(modelMessage);
  assert.equal(modelMessage.display, false);
  assert.match(modelMessage.content, /\[workforce background\]/);
  assert.match(modelMessage.content, /test command running in background/i);
  assert.ok(modelMessage.content.includes(logPath));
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
  const { handlers, ctx, messages } = guardHarness(root, "session-long-script", true);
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
  const visible = resultText(toolResult);
  assert.match(visible, /Run slow\.sh/);
  assert.match(visible, new RegExp(`pid ${pid}`));
  assert.match(visible, /still running/i);
  assert.match(visible, /MUST NOT be started again/i);
  assert.match(visible, /result will arrive by itself when it ends/i);
  assert.doesNotMatch(visible, /PWF_BG_|\[workforce background\]/);
  assert.ok(visible.includes(logPath!));
  const modelMessage = messages.find((entry) => entry.message.customType === "workforce-background-start")?.message;
  assert.ok(modelMessage);
  assert.equal(modelMessage.display, false);
  assert.match(modelMessage.content, /\[workforce background\]/);
  assert.match(modelMessage.content, /script command running in background/i);
  assert.ok(modelMessage.content.includes(logPath!));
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
  const { handlers, ctx, messages } = guardHarness(root, "session-heavy-script", true);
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
  const visible = resultText(toolResult);
  assert.match(visible, /Run heavy\.sh/);
  assert.match(visible, new RegExp(`pid ${pid}`));
  assert.match(visible, /still running/i);
  assert.match(visible, /MUST NOT be started again/i);
  assert.match(visible, /result will arrive by itself when it ends/i);
  assert.doesNotMatch(visible, /PWF_BG_|\[workforce background\]/);
  assert.ok(visible.includes(logPath!));
  const modelMessage = messages.find((entry) => entry.message.customType === "workforce-background-start")?.message;
  assert.ok(modelMessage);
  assert.equal(modelMessage.display, false);
  assert.match(modelMessage.content, /\[workforce background\]/);
  assert.match(modelMessage.content, /heavy command running in background/i);
  assert.ok(modelMessage.content.includes(logPath!));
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
    const { registerGuards: register } = await ownInstall(root)("guards.ts");
    const { handlers, ctx } = guardHarness(root, `session-no-bg-${setup.name}`, setup.hasUI, { register });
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

test("children, no-UI modes, and PI_WORKFORCE_BG=off wrap heavy commands in the foreground queue without tool_call wait", { concurrency: false, timeout: 15000 }, async (t) => {
  for (const setup of [
    { name: "depth", depth: "1", child: undefined, bg: undefined, hasUI: true },
    { name: "child-env", depth: undefined, child: "coder", bg: undefined, hasUI: true },
    { name: "no-ui", depth: undefined, child: undefined, bg: undefined, hasUI: false },
    { name: "bg-off", depth: undefined, child: undefined, bg: "off", hasUI: true },
  ]) {
    const root = isolated(t);
    try {
      if (setup.depth) process.env.PI_WORKFORCE_DEPTH = setup.depth;
      if (setup.child) process.env.PI_WORKFORCE_CHILD = setup.child;
      if (setup.bg) process.env.PI_WORKFORCE_BG = setup.bg;
      installSidecars(root);
      const fakeBin = join(root, "fakebin");
      mkdirSync(fakeBin, { recursive: true });
      const fakeFfmpeg = join(fakeBin, "ffmpeg");
      writeFileSync(fakeFfmpeg, '#!/bin/sh\nprintf "FAKE_FFMPEG %s\\n" "$*"\n');
      chmodSync(fakeFfmpeg, 0o755);
      const { handlers, ctx } = guardHarness(root, `session-heavy-fg-${setup.name}`, setup.hasUI);
      const input = { command: "ffmpeg -i in.mp4 out.mp4" };
      const started = Date.now();
      const result = await handlers.get("tool_call")!({
        toolName: "bash", toolCallId: `call-heavy-fg-${setup.name}`, input,
      }, ctx);
      assert.equal(result, undefined);
      assert.ok(Date.now() - started < 1000, `${setup.name}: tool_call must not wait for a heavy slot`);
      assert.match(input.command, /wf-heavy/);
      assert.match(input.command, / run /);
      assert.match(input.command, /--log '/);
      assert.match(input.command, /cat /);
      assert.match(input.command, /exit "\$ec"/);
      assert.ok(!input.command.includes("PWF_BG_PID"), `${setup.name}: foreground wrapper must not print PWF_BG_PID`);
      assert.ok(!input.command.includes("PWF_BG_LOG"), `${setup.name}: foreground wrapper must not print PWF_BG_LOG`);
      assert.ok(!input.command.includes("reown --id"), `${setup.name}: no tool_call reown prefix`);
      const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
      if (existsSync(statePath)) {
        const before = JSON.parse(readFileSync(statePath, "utf8"));
        assert.deepEqual(before.active, [], `${setup.name}: tool_call must not acquire a slot`);
        assert.deepEqual(before.queue, [], `${setup.name}: tool_call must not queue a slot`);
      }
      const run = spawnSync("bash", ["-c", input.command], {
        cwd: root, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
        encoding: "utf8", timeout: 5000,
      });
      assert.equal(run.status, 0, `${setup.name}: ${run.stderr}`);
      assert.match(run.stdout, /FAKE_FFMPEG -i in\.mp4 out\.mp4/);
      assert.ok(!run.stdout.includes("PWF_BG_PID"));
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      assert.deepEqual(state.active, [], `${setup.name}: slot released after command`);
      assert.deepEqual(state.queue, []);
      const bgStatePath = join(process.env.WORKFORCE_BG_DIR!, "state.json");
      assert.ok(!existsSync(bgStatePath) || JSON.parse(readFileSync(bgStatePath, "utf8")).jobs.length === 0,
        `${setup.name}: foreground wrapper must not register a background job`);
    } finally {
      delete process.env.PI_WORKFORCE_DEPTH;
      delete process.env.PI_WORKFORCE_CHILD;
      delete process.env.PI_WORKFORCE_BG;
    }
  }
});

test("explicit background heavy with PI_WORKFORCE_BG=off keeps background semantics without tool_call wait or PWF_BG_PID", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_BG = "off";
  process.env.WORKFORCE_HEAVY_POLL_SECONDS = "0.05";
  installSidecars(root);
  const fakeBin = join(root, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const marker = join(root, "explicit-heavy-ran");
  const fakeFfmpeg = join(fakeBin, "ffmpeg");
  writeFileSync(fakeFfmpeg, '#!/bin/sh\nprintf RAN > "$PWF_EXPLICIT_MARKER"\n');
  chmodSync(fakeFfmpeg, 0o755);
  const { handlers, ctx } = guardHarness(root, "session-bg-off-explicit", true);
  const input = { command: "ffmpeg -i in.mp4 out.mp4 &" };
  const started = Date.now();
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-bg-off-explicit", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 1000, "tool_call must not wait for a heavy slot");
  assert.match(input.command, /wf-heavy/);
  assert.match(input.command, / run /);
  assert.match(input.command.trim(), /&$/);
  assert.ok(!input.command.includes("PWF_BG_PID"));
  assert.ok(!input.command.includes("PWF_BG_LOG"));
  assert.ok(!input.command.includes("reown --id"));
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, PWF_EXPLICIT_MARKER: marker },
    encoding: "utf8", timeout: 3000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(Date.now() - started < 2000, "explicit background heavy must return promptly");
  await waitFor(() => existsSync(marker) && readFileSync(marker, "utf8") === "RAN", 4000);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  await waitFor(() => {
    const current = JSON.parse(readFileSync(statePath, "utf8"));
    return current.active.length === 0 && current.queue.length === 0;
  }, 3000);
  const bgStatePath = join(process.env.WORKFORCE_BG_DIR!, "state.json");
  assert.ok(!existsSync(bgStatePath) || JSON.parse(readFileSync(bgStatePath, "utf8")).jobs.length === 0);
});

test("gpu lane waits on the real busy reading inside the foreground wrapper then acquires when it drops", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_BG = "off";
  process.env.WORKFORCE_HEAVY_POLL_SECONDS = "0.05";
  installSidecars(root);
  const fakeBin = join(root, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeBlender = join(fakeBin, "blender");
  writeFileSync(fakeBlender, '#!/bin/sh\nprintf "FAKE_BLENDER %s\\n" "$*"\n');
  chmodSync(fakeBlender, 0o755);
  const drm = join(root, "drm");
  const device = join(drm, "card0", "device");
  mkdirSync(device, { recursive: true });
  const busyFile = join(device, "gpu_busy_percent");
  writeFileSync(busyFile, "95\n");
  process.env.WORKFORCE_GPU_SYSFS = drm;
  const { handlers, ctx } = guardHarness(root, "session-gpu-wait", true);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const state = () => {
    try {
      return JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      return { active: [], queue: [] };
    }
  };
  const input = { command: "blender -b scene.blend -f 1" };
  const started = Date.now();
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-gpu-wait", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 1000, "tool_call must return before the GPU slot is free");
  assert.match(input.command, /--lane 'gpu'/);
  assert.ok(!input.command.includes("PWF_BG_PID"));
  let code: number | null | undefined;
  let stdout = "";
  let stderr = "";
  const run = spawn("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
  });
  run.stdout.on("data", (chunk) => { stdout += String(chunk); });
  run.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise<void>((resolve, reject) => {
    run.on("error", reject);
    run.on("close", (status) => { code = status; resolve(); });
  });
  await waitFor(() => state().queue.length === 1 && state().active.length === 0, 3000);
  const queuedId = state().queue[0].id;
  assert.equal(state().queue[0].lane, "gpu");
  writeFileSync(busyFile, "10\n");
  await exited;
  assert.equal(code, 0, stderr);
  assert.match(stdout, /FAKE_BLENDER -b scene\.blend -f 1/);
  assert.notEqual(queuedId, undefined);
  assert.deepEqual(state().active, []);
  assert.deepEqual(state().queue, []);
});

test("gpu foreground wrapper proceeds when the GPU reading is unknown", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_BG = "off";
  installSidecars(root);
  const fakeBin = join(root, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeBlender = join(fakeBin, "blender");
  writeFileSync(fakeBlender, '#!/bin/sh\nprintf "FAKE_BLENDER %s\\n" "$*"\n');
  chmodSync(fakeBlender, 0o755);
  process.env.WORKFORCE_GPU_SYSFS = join(root, "missing-drm");
  const { handlers, ctx } = guardHarness(root, "session-gpu-unknown", true);
  const input = { command: "blender -b scene.blend -f 1" };
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-gpu-unknown", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.match(input.command, /--lane 'gpu'/);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
    encoding: "utf8", timeout: 5000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /FAKE_BLENDER -b scene\.blend -f 1/);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(state.active, []);
  assert.deepEqual(state.queue, []);
});

test("foreground heavy wrapper waits inside the command for a held slot, then runs and releases", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_BG = "off";
  process.env.WORKFORCE_HEAVY_POLL_SECONDS = "0.05";
  installSidecars(root);
  const fakeBin = join(root, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const marker = join(root, "wrapper-waited-ran");
  const fakeFfmpeg = join(fakeBin, "ffmpeg");
  writeFileSync(fakeFfmpeg, '#!/bin/sh\nprintf RAN > "$PWF_WAIT_MARKER"\nprintf WAITED_OK\n');
  chmodSync(fakeFfmpeg, 0o755);
  const held = heavyAdvisory(root, "holder", "ffmpeg -i held", process.pid);
  assert.equal(held.acquired, true);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  const { handlers, ctx } = guardHarness(root, "session-wait", true);
  const input = { command: "ffmpeg -i wait" };
  const started = Date.now();
  const call = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-heavy", input,
  }, ctx);
  assert.equal(call, undefined);
  assert.ok(Date.now() - started < 1000, "tool_call must not wait for the held slot");
  assert.match(input.command, /wf-heavy/);
  assert.ok(!input.command.includes("PWF_BG_PID"));
  let stdout = "";
  let stderr = "";
  let code: number | null | undefined;
  const run = spawn("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, PWF_WAIT_MARKER: marker },
  });
  run.stdout.on("data", (chunk) => { stdout += String(chunk); });
  run.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise<void>((resolve, reject) => {
    run.on("error", reject);
    run.on("close", (status) => { code = status; resolve(); });
  });
  await waitFor(() => state().queue.length === 1 && state().active.length === 1, 3000);
  assert.equal(state().active[0].id, held.ticketId);
  assert.equal(state().queue[0].requestId !== undefined, true);
  assert.equal(existsSync(marker), false, "queued foreground wrapper must not run while the slot is held");
  releaseAdvisory(root, held.ticketId!);
  await exited;
  assert.equal(code, 0, stderr);
  assert.match(stdout, /WAITED_OK/);
  assert.equal(existsSync(marker), true);
  assert.deepEqual(state().active, []);
  assert.deepEqual(state().queue, []);
});

test("foreground heavy wrapper starts a positive timeout after the slot and raises the tool timeout", { concurrency: false, timeout: 15000 }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_BG = "off";
  process.env.WORKFORCE_HEAVY_POLL_SECONDS = "0.05";
  installSidecars(root);
  const fakeBin = join(root, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const marker = join(root, "timeout-started");
  const fakeFfmpeg = join(fakeBin, "ffmpeg");
  writeFileSync(fakeFfmpeg, '#!/bin/sh\nprintf START > "$PWF_TIMEOUT_MARKER"\nexec sleep 5\n');
  chmodSync(fakeFfmpeg, 0o755);
  const { handlers, ctx } = guardHarness(root, "session-heavy-timeout", true);
  for (const [label, timeout] of [["no-timeout", undefined], ["zero-timeout", 0], ["bad-timeout", Number.NaN]] as const) {
    const input: any = { command: `ffmpeg -i ${label}` };
    if (timeout !== undefined) input.timeout = timeout;
    const result = await handlers.get("tool_call")!({
      toolName: "bash", toolCallId: `call-heavy-timeout-${label}`, input,
    }, ctx);
    assert.equal(result, undefined);
    assert.deepEqual(input.timeout, timeout, `${label}: timeout must stay unchanged`);
    assert.doesNotMatch(input.command, /--command 'timeout /, `${label}: timeoutless wrapper must not add timeout`);
  }
  const held = heavyAdvisory(root, "holder-timeout", "ffmpeg -i held", process.pid);
  assert.equal(held.acquired, true);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  const input: any = { command: "ffmpeg -i timed-in.mp4 out.mp4", timeout: 1 };
  const call = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-heavy-positive-timeout", input,
  }, ctx);
  assert.equal(call, undefined);
  assert.ok(input.timeout >= 3600, `tool timeout must be raised, got ${input.timeout}`);
  assert.match(input.command, /--command 'timeout 1 \/bin\/sh -c /);
  let stdout = "";
  let stderr = "";
  let code: number | null | undefined;
  let closed = false;
  const run = spawn("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, PWF_TIMEOUT_MARKER: marker },
  });
  run.stdout.on("data", (chunk) => { stdout += String(chunk); });
  run.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise<void>((resolve, reject) => {
    run.on("error", reject);
    run.on("close", (status) => { code = status; closed = true; resolve(); });
  });
  await waitFor(() => state().queue.length === 1 && state().active.length === 1, 3000);
  await new Promise((resolve) => setTimeout(resolve, 1400));
  assert.equal(closed, false, "queue wait must outlast the command's own timeout");
  assert.equal(existsSync(marker), false, "timed-out command must not start while queued");
  const releasedAt = Date.now();
  releaseAdvisory(root, held.ticketId!);
  await waitFor(() => existsSync(marker), 3000);
  await exited;
  assert.equal(code, 124, `command timeout should kill the started command; stdout=${stdout} stderr=${stderr}`);
  assert.ok(Date.now() - releasedAt >= 600, "command timeout must begin after the slot is acquired");
  assert.deepEqual(state().active, []);
  assert.deepEqual(state().queue, []);
});

test("foreground heavy command degrades loudly without blocking when the sidecar is missing", { concurrency: false, timeout: 5000 }, async (t) => {
  const root = isolated(t);
  const { registerGuards: register } = await ownInstall(root)("guards.ts");
  const { handlers, ctx } = guardHarness(root, "session-missing", false, { register });
  const stderrChunks: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any, ...args: any[]) => {
    stderrChunks.push(String(chunk));
    return originalWrite(chunk, ...args);
  }) as any;
  t.after(() => { process.stderr.write = originalWrite; });
  const started = Date.now();
  const input = { command: "npm test" };
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-missing", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 1000);
  assert.equal(input.command, "npm test");
  const toolResult = await handlers.get("tool_result")!({ toolCallId: "call-missing", content: [] }, ctx);
  assert.match(JSON.stringify(toolResult ?? {}), /unavailable|degraded/i);
  assert.match(stderrChunks.join(""), /degraded.*unavailable/i);
});

test("foreground heavy wrapper captures output to a log, cats it, and propagates command status", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_BG = "off";
  installSidecars(root);
  const fakeBin = join(root, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeFfmpeg = join(fakeBin, "ffmpeg");
  writeFileSync(fakeFfmpeg, '#!/bin/sh\nprintf "FAKE_OUT\\n"\nprintf "FAKE_ERR\\n" >&2\nexit 7\n');
  chmodSync(fakeFfmpeg, 0o755);
  const { handlers, ctx } = guardHarness(root, "session-foreground");
  const input = { command: "ffmpeg -i in.mp4 out.mp4" };
  const result = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-fg-heavy", input,
  }, ctx);
  assert.equal(result, undefined);
  assert.ok(!input.command.includes("PWF_BG_PID"));
  assert.ok(!input.command.includes("reown --id"));
  assert.match(input.command, /wf-heavy/);
  const logMatch = /--log '([^']+)'/.exec(input.command);
  assert.ok(logMatch);
  const logPath = logMatch![1];
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: root, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
    encoding: "utf8", timeout: 5000,
  });
  assert.equal(run.status, 7);
  assert.match(run.stdout, /FAKE_OUT/);
  assert.match(run.stdout, /FAKE_ERR/);
  assert.match(readFileSync(logPath, "utf8"), /FAKE_OUT/);
  const state = JSON.parse(readFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), "utf8"));
  assert.deepEqual(state.active, []);
  assert.deepEqual(state.queue, []);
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
    content: [{ type: "text", text: backgroundMarkerLines(input.command, process.pid) }],
  }, ctx);
  assert.match(JSON.stringify(toolResult ?? {}), /background/i);
  releaseAdvisory(root, held.ticketId!);
});

test("two heavy calls in one message preflight without waiting and run in queue order without deadlock", { concurrency: false, timeout: 15000 }, async (t) => {
  const root = isolated(t);
  process.env.WORKFORCE_HEAVY_JOBS = "1";
  process.env.WORKFORCE_HEAVY_POLL_SECONDS = "0.05";
  installSidecars(root);
  const fakeBin = join(root, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const orderLog = join(root, "order.log");
  const fakeFfmpeg = join(fakeBin, "ffmpeg");
  writeFileSync(fakeFfmpeg, '#!/bin/sh\nprintf "FAKE_FFMPEG %s\\n" "$*"\nprintf "start %s %s\\n" "$*" "$(date +%s%N)" >> "$PWF_ORDER_LOG"\nsleep 0.35\nprintf "end %s %s\\n" "$*" "$(date +%s%N)" >> "$PWF_ORDER_LOG"\n');
  chmodSync(fakeFfmpeg, 0o755);
  const statePath = join(process.env.WORKFORCE_HEAVY_DIR!, "state.json");
  const { handlers, ctx } = guardHarness(root, "session-deadlock", false);
  const firstInput = { command: "ffmpeg -i first.mp4 out1.mp4" };
  const secondInput = { command: "ffmpeg -i second.mp4 out2.mp4" };
  const started = Date.now();
  const firstResult = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-deadlock-1", input: firstInput,
  }, ctx);
  const secondResult = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-deadlock-2", input: secondInput,
  }, ctx);
  assert.equal(firstResult, undefined);
  assert.equal(secondResult, undefined);
  assert.ok(Date.now() - started < 1000, "both tool_call preflights must return without waiting for a heavy slot");
  for (const input of [firstInput, secondInput]) {
    assert.match(input.command, /wf-heavy/);
    assert.match(input.command, / run /);
    assert.ok(!input.command.includes("PWF_BG_PID"));
    assert.ok(!input.command.includes("PWF_BG_LOG"));
    assert.ok(!input.command.includes("reown --id"));
  }
  if (existsSync(statePath)) {
    const before = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepEqual(before.active, [], "no slot may be acquired during preflight");
    assert.deepEqual(before.queue, []);
  }
  const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, PWF_ORDER_LOG: orderLog };
  const runShell = (command: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("bash", ["-c", command], { cwd: root, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ code: status, stdout, stderr }));
  });
  const firstRun = runShell(firstInput.command);
  await waitFor(() => existsSync(orderLog) && /^start /m.test(readFileSync(orderLog, "utf8")), 3000);
  const secondRun = runShell(secondInput.command);
  const [firstDone, secondDone] = await Promise.all([firstRun, secondRun]);
  assert.equal(firstDone.code, 0, firstDone.stderr);
  assert.equal(secondDone.code, 0, secondDone.stderr);
  assert.match(firstDone.stdout, /FAKE_FFMPEG -i first\.mp4 out1\.mp4/);
  assert.match(secondDone.stdout, /FAKE_FFMPEG -i second\.mp4 out2\.mp4/);
  assert.ok(!firstDone.stdout.includes("PWF_BG_PID"));
  assert.ok(!secondDone.stdout.includes("PWF_BG_PID"));
  const lines = readFileSync(orderLog, "utf8").trim().split("\n");
  assert.equal(lines.length, 4, lines.join("\n"));
  assert.match(lines[0], /^start .*first\.mp4/);
  assert.match(lines[1], /^end .*first\.mp4/);
  assert.match(lines[2], /^start .*second\.mp4/);
  assert.match(lines[3], /^end .*second\.mp4/);
  const stamps = lines.map((line) => Number(line.trim().split(/\s+/).pop()));
  for (let index = 1; index < stamps.length; index += 1) {
    assert.ok(Number.isFinite(stamps[index]) && stamps[index - 1] <= stamps[index],
      `ordered timestamps: ${lines.join(" | ")}`);
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(state.active, []);
  assert.deepEqual(state.queue, []);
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

  // Optional bounded wait: the wrapped command exits 75 without running the command.
  process.env.WORKFORCE_HEAVY_POLL_SECONDS = "0.05";
  process.env.WORKFORCE_HEAVY_WAIT_TIMEOUT_MS = "120";
  const harness = guardHarness(root, "cpu-timeout");
  const input = { command: "ffmpeg -i z" };
  const started = Date.now();
  const result = await harness.handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-cpu-timeout", input,
  }, harness.ctx);
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 500, "tool_call must not wait for the timeout");
  assert.match(input.command, /wf-heavy/);
  const run = spawnSync("bash", ["-c", input.command], {
    cwd: root, env: process.env, encoding: "utf8", timeout: 5000,
  });
  assert.equal(run.status, 75);
  assert.match(run.stdout, /timed out/);
  delete process.env.WORKFORCE_HEAVY_WAIT_TIMEOUT_MS;
  const state = JSON.parse(readFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), "utf8"));
  assert.deepEqual(state.active, []);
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
    const { handlers, ctx, messages, notifications } = guardHarness(root, session, true);
    const input = { command: "sleep 0.12 &" };
    const result = await handlers.get("tool_call")!({
      toolName: "bash", toolCallId: "call-bg-wake", input,
    }, ctx);
    assert.equal(result, undefined);
    const toolResult = await handlers.get("tool_result")!({
      toolCallId: "call-bg-wake", input,
      content: [{ type: "text", text: backgroundMarkerLines(input.command, child.pid, logPath) }],
    }, ctx);
    const visible = resultText(toolResult);
    assert.match(visible, /Run a sleep command/);
    assert.match(visible, new RegExp(`pid ${child.pid}`));
    assert.match(visible, /still running/i);
    assert.match(visible, /MUST NOT be started again/i);
    assert.match(visible, /result will arrive by itself when it ends/i);
    assert.ok(visible.includes(logPath));
    assert.doesNotMatch(visible, /PWF_BG_|\[workforce background\]/);
    const startMessage = messages.find((entry) => entry.message.customType === "workforce-background-start")?.message;
    assert.ok(startMessage, "start detail is delivered to the model");
    assert.equal(startMessage.display, false);
    assert.match(startMessage.content, /tracked background pid/);
    assert.ok(startMessage.content.includes(logPath));
    await exited;
    await waitFor(() => messages.some((entry) => entry.message.customType === "workforce-background"), 4000);
    const delivered = messages.find((entry) => entry.message.customType === "workforce-background")!;
    assert.equal(delivered.message.customType, "workforce-background");
    assert.equal(delivered.message.display, false, "full background notice stays model-only");
    assert.match(delivered.message.content, /exit code: 7/);
    assert.match(delivered.message.content, /marker-one/);
    assert.match(delivered.message.content, /marker-two/);
    assert.equal(delivered.message.details.exitCode, 7);
    assert.match(delivered.message.details.tail, /marker-two/);
    assert.equal(delivered.options.triggerTurn, true);
    assert.equal(delivered.options.deliverAs, "steer");
    assert.equal(notifications.length, 1, "only a short nonzero-exit line reaches the user");
    assert.match(notifications[0], /exit code 7/);
    assert.doesNotMatch(notifications[0], /marker-one|marker-two|wake\.log|Last output/);

    // The timer stopped once no jobs remained: a later sidecar job is not sampled by this session.
    const sidecar = join(root, ".pi", "workforce", "bin", "wf-bg-watch");
    const dead = spawn("sh", ["-c", "exit 0"]);
    await new Promise<void>((resolve) => dead.on("exit", () => resolve()));
    const added = spawnSync("python3", [sidecar, "add", "--pid", String(dead.pid), "--session", session, "--label", "late"], {
      cwd: root, env: process.env, encoding: "utf8", timeout: 2000,
    });
    assert.equal(added.status, 0, added.stderr);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(messages.filter((entry) => entry.message.customType === "workforce-background").length, 1,
      "stopped wake timer must not poll new jobs");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

test("raw marker-looking text in an unwrapped result is left completely intact", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const { handlers, ctx, messages } = guardHarness(root, "session-bg-display", true);
  const raw = "\nPWF_BG_PID=4242 PWF_BG_TOKEN=not-this-call\nPWF_BG_LOG=/tmp/raw-bg.log PWF_BG_TOKEN=not-this-call\n";
  const result = await handlers.get("tool_result")!({
    toolName: "read",
    toolCallId: "call-raw-markers",
    content: [{ type: "text", text: raw }],
  }, ctx);
  assert.equal(result, undefined, "unwrapped tool result must stay unchanged");
  assert.equal(messages.length, 0, "raw marker text does not produce a hidden background detail");
});

test("S2e wrapped bash tail markers preserve command output and append the notice without literal %s", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  installSidecars(root);
  const { handlers, ctx, messages } = guardHarness(root, "session-s2e-preserve", true);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    const logPath = join(root, "s2e.log");
    writeFileSync(logPath, "log line\n");
    const input = { command: "sleep 10 &" };
    await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "call-s2e-preserve", input }, ctx);
    const marker = backgroundMarkerLines(input.command, child.pid!, logPath);
    const output = "first line\nsecond line\n";
    const result = await handlers.get("tool_result")!({
      toolName: "bash", toolCallId: "call-s2e-preserve", input,
      content: [{ type: "text", text: `${output}${marker}` }],
    }, ctx);
    const visible = resultText(result);
    assert.ok(visible.startsWith(output), `command output must be kept first: ${visible}`);
    assert.ok(visible.indexOf("first line") < visible.indexOf("still running"), "notice is appended after output");
    assert.match(visible, new RegExp(`pid ${child.pid}`));
    assert.match(visible, /still running/i);
    assert.match(visible, /MUST NOT be started again/i);
    assert.ok(visible.includes(logPath));
    assert.doesNotMatch(visible, /PWF_/);
    assert.equal(visible.includes("%s"), false, "notice must not contain a literal printf placeholder");
    const hidden = messages.find((entry) => entry.message.customType === "workforce-background-start");
    assert.ok(hidden, "background start detail still goes to the hidden model message");
    assert.match(hidden!.message.content, new RegExp(`pid ${child.pid}`));
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
});

test("S2e wrapped observed-job tail marker preserves output and appends the notice", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  installSidecars(root);
  const { handlers, ctx, messages } = guardHarness(root, "session-s2e-observed", true);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    const input = { command: "tail -f /dev/null & echo ready" };
    await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "call-s2e-observed", input }, ctx);
    const token = /PWF_JOB_TOKEN=['"]?([A-Za-z0-9_-]+)['"]?/.exec(input.command)?.[1];
    assert.ok(token, "observed wrapper carries a job token");
    const result = await handlers.get("tool_result")!({
      toolName: "bash", toolCallId: "call-s2e-observed", input,
      content: [{ type: "text", text: `ready\n\nPWF_OBS_JOB=${child.pid} PWF_JOB_TOKEN=${token}\n` }],
    }, ctx);
    const visible = resultText(result);
    assert.match(visible.trim(), /^ready/, "command output must stay first");
    assert.match(visible, /still running/i);
    assert.doesNotMatch(visible, /PWF_/);
    assert.equal(visible.includes("%s"), false);
    const hidden = messages.find((entry) => entry.message.customType === "workforce-background-start");
    assert.ok(hidden, "leftover background detail still goes to the hidden model message");
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
});

test("S2e read result containing marker text stays unchanged", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const { handlers, ctx, messages } = guardHarness(root, "session-s2e-read", true);
  const raw = "wrapper source: PWF_BG_PID=%s PWF_BG_LOG=%s\\n\nPWF_OBS_JOB=456 PWF_JOB_TOKEN=abc\n";
  const result = await handlers.get("tool_result")!({
    toolName: "read", toolCallId: "call-s2e-read",
    content: [{ type: "text", text: raw }],
  }, ctx);
  assert.equal(result, undefined, "read results are never interpreted as markers");
  assert.equal(messages.length, 0);
  const wrapped = { command: "sleep 10 &" };
  await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-s2e-read-same-id", input: wrapped,
  }, ctx);
  const marker = backgroundMarkerLines(wrapped.command, 4242);
  const sameId = await handlers.get("tool_result")!({
    toolName: "read", toolCallId: "call-s2e-read-same-id",
    content: [{ type: "text", text: `file with ${marker}` }],
  }, ctx);
  assert.equal(sameId, undefined, "a read tool result never matches even with a wrapped call id");
  assert.equal(messages.length, 0);
});

test("S2e grep and other tool results containing marker text stay unchanged", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const { handlers, ctx, messages } = guardHarness(root, "session-s2e-grep", true);
  const raw = "match: PWF_BG_PID=99 PWF_BG_TOKEN=deadbeef\nPWF_BG_LOG=/tmp/log PWF_BG_TOKEN=deadbeef\n";
  const grepResult = await handlers.get("tool_result")!({
    toolName: "grep", toolCallId: "call-s2e-grep",
    content: [{ type: "text", text: raw }],
  }, ctx);
  assert.equal(grepResult, undefined);
  const input = { command: "grep marker file" };
  await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-s2e-grep-bash", input,
  }, ctx);
  const bashGrep = await handlers.get("tool_result")!({
    toolName: "bash", toolCallId: "call-s2e-grep-bash", input,
    content: [{ type: "text", text: raw }],
  }, ctx);
  assert.equal(bashGrep, undefined, "a bash grep call ignores marker text with another call's token");
  assert.equal(messages.length, 0);
});

test("S2e marker with wrong token or from another bash call stays unchanged", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const { handlers, ctx, messages } = guardHarness(root, "session-s2e-wrong-token", true);
  const inputA = { command: "sleep 10 &" };
  const inputB = { command: "sleep 11 &" };
  await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-s2e-token-a", input: inputA,
  }, ctx);
  await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-s2e-token-b", input: inputB,
  }, ctx);
  const markerA = backgroundMarkerLines(inputA.command, 4242);
  const wrongCall = await handlers.get("tool_result")!({
    toolName: "bash", toolCallId: "call-s2e-token-b", input: inputB,
    content: [{ type: "text", text: `output B\n${markerA}` }],
  }, ctx);
  assert.equal(wrongCall, undefined, "marker token from call A must not affect call B");
  const wrongToken = markerA.replace(/PWF_BG_TOKEN=([A-Za-z0-9_-]+)/g, "PWF_BG_TOKEN=wrong");
  const wrongSameCall = await handlers.get("tool_result")!({
    toolName: "bash", toolCallId: "call-s2e-token-a", input: inputA,
    content: [{ type: "text", text: `output A\n${wrongToken}` }],
  }, ctx);
  assert.equal(wrongSameCall, undefined, "wrong token on the wrapped call stays unchanged");
  const unrelated = await handlers.get("tool_result")!({
    toolName: "bash", toolCallId: "call-s2e-token-c",
    content: [{ type: "text", text: markerA }],
  }, ctx);
  assert.equal(unrelated, undefined, "marker delivered under an unrelated bash call id stays unchanged");
  assert.equal(messages.length, 0);
});

test("S2e marker lines in the middle of wrapped output are not treated as a tail marker", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const { handlers, ctx, messages } = guardHarness(root, "session-s2e-middle", true);
  const input = { command: "sleep 10 &" };
  await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-s2e-middle", input,
  }, ctx);
  const marker = backgroundMarkerLines(input.command, 4242);
  const text = `before\n${marker}after\n`;
  const result = await handlers.get("tool_result")!({
    toolName: "bash", toolCallId: "call-s2e-middle", input,
    content: [{ type: "text", text }],
  }, ctx);
  assert.equal(result, undefined, "middle markers must not be stripped or interpreted");
  assert.equal(messages.length, 0);
});

test("heavy advisory keeps real command output visible as one short line and raw detail model-only", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const { registerGuards: register } = await ownInstall(root)("guards.ts");
  const { handlers, ctx, messages } = guardHarness(root, "session-heavy-display", false, { register });
  const input = { command: "npm test" };
  const toolCallResult = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-heavy-display", input,
  }, ctx);
  assert.equal(toolCallResult, undefined);
  assert.equal(input.command, "npm test", "missing sidecar degrades loudly without replacing the command");
  const result = await handlers.get("tool_result")!({
    toolCallId: "call-heavy-display",
    content: [{ type: "text", text: "real command output\n" }],
  }, ctx);
  const visible = resultText(result);
  assert.match(visible, /real command output/);
  assert.match(visible, /Workforce heavy sidecar unavailable; continuing without heavy queue\./);
  assert.doesNotMatch(visible, /\[workforce heavy advisory\]/);
  const hidden = messages.find((entry) => entry.message.customType === "workforce-heavy-advisory");
  assert.ok(hidden, "heavy advisory raw line goes to the model as a hidden custom message");
  assert.equal(hidden!.message.display, false);
  assert.match(hidden!.message.content, /\[workforce heavy advisory\] Workforce heavy sidecar unavailable/);
  assert.equal(hidden!.message.details.heavyAdvisory, "Workforce heavy sidecar unavailable; continuing without heavy queue.");
});

test("before_agent_start keeps full background notices in model context but notifies only a short nonzero line", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  installSidecars(root);
  const session = "session-bg-before-start";
  const okLog = join(root, "ok-bg.log");
  const badLog = join(root, "bad-bg.log");
  writeFileSync(okLog, "ok-tail-marker\n");
  writeFileSync(`${okLog}.status`, "0\n");
  writeFileSync(badLog, "bad-tail-marker\n");
  writeFileSync(`${badLog}.status`, "3\n");
  const sidecar = join(root, ".pi", "workforce", "bin", "wf-bg-watch");
  const addJob = (logPath: string, label: string) => new Promise<void>((resolve, reject) => {
    const dead = spawn("sh", ["-c", "exit 0"]);
    dead.on("error", reject);
    dead.on("exit", () => {
      const added = spawnSync("python3", [sidecar, "add", "--pid", String(dead.pid), "--session", session,
        "--label", label, "--log", logPath, "--exit-file", `${logPath}.status`],
      { cwd: root, env: process.env, encoding: "utf8", timeout: 2000 });
      if (added.status !== 0) reject(new Error(added.stderr));
      else resolve();
    });
  });
  await addJob(okLog, "ok-job");
  await addJob(badLog, "bad-job");
  const { handlers, ctx, notifications } = guardHarness(root, session, true);
  const event: any = { systemPromptOptions: { sections: {} }, systemPrompt: "base" };
  await handlers.get("before_agent_start")!(event, ctx);
  const section = event.systemPromptOptions.sections["workforce-bg"];
  assert.match(section, /Background job ended/);
  assert.match(section, /ok-tail-marker/);
  assert.match(section, /bad-tail-marker/);
  assert.match(section, /exit code: 3/);
  assert.equal(notifications.length, 1, "the zero-exit job stays silent; the nonzero job gets one short line");
  assert.match(notifications[0], /exit code 3/);
  assert.doesNotMatch(notifications[0], /ok-tail-marker|bad-tail-marker|bad-bg\.log|Last output/);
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
      content: [{ type: "text", text: backgroundMarkerLines(input.command, child.pid, logPath) }],
    }, ctx);
    await handlers.get("session_shutdown")!({}, ctx);
    await exited;
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(messages.filter((entry) => entry.message.customType === "workforce-background").length, 0,
      "shutdown timer must not deliver a wake message");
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

test("juror bash commands block scripts, test commands, writes and side effects with read-only guidance", { concurrency: false }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_JUROR = "1";
  const { handlers, ctx } = guardHarness(root, "session-juror-blocked", true);
  const blocked = [
    "python3 long.py",
    "python3 check.py",
    "poetry run python3 long.py",
    "python3 -m unittest discover -s tests",
    "pytest -q",
    "npm test",
    "make test",
    "./long.py",
    "bash scripts/run.sh",
    "sh -c 'cat long.py'",
    "echo hi > out.txt",
    "printf x >> out.txt",
    "sed -i 's/a/b/' calc.py",
    "sed --in-place 's/a/b/' calc.py",
    "find . -name '*.py' -delete",
    "find . -name '*.py' -exec cat {} ;",
    "sort -o out.txt file.txt",
    "rg --pre 'rm -rf x' pattern .",
    "git checkout -- calc.py",
    "git commit -am x",
    "git diff --output=out.patch",
    "git -C /a push",
    "git -C /a -c core.pager=x log",
    "git -C /a diff --output=f",
    "git -C",
    "git -C /a",
    "git -c x=y log",
    "git --git-dir=/a log",
    "git --exec-path=/a log",
    "git --config-env=a=B log",
    "git -C /a --work-tree /b status",
    "git grep --open-files=x a",
    "cat long.py | tee out.txt",
    "echo $(rm -rf x)",
    "echo `rm -rf x`",
    "cat <(rm -rf x)",
    "nohup cat long.py",
    "FOO=1 python3 long.py",
    "xargs cat",
    "curl https://example.com",
  ];
  for (const [index, command] of blocked.entries()) {
    const input = { command };
    const result = await handlers.get("tool_call")!({
      toolName: "bash", toolCallId: `call-juror-blocked-${index}`, input,
    }, ctx);
    assert.equal(result?.block, true, command);
    assert.match(result?.reason ?? "", /P03_JUROR_GUARD/, command);
    assert.match(result?.reason ?? "", /read the files/i, command);
    assert.match(result?.reason ?? "", /recorded output/i, command);
    assert.match(result?.reason ?? "", /read-only commands/i, command);
    assert.equal(input.command, command, "blocked juror command must not be rewritten");
  }
  process.env.PI_WORKFORCE_JUROR = "";
  process.env.PI_WORKFORCE_CHILD = "juror";
  const childMarker = await handlers.get("tool_call")!({
    toolName: "bash", toolCallId: "call-juror-child-marker", input: { command: "python3 long.py" },
  }, ctx);
  assert.equal(childMarker?.block, true, "PI_WORKFORCE_CHILD=juror also identifies the juror role");
  assert.equal(isJurorRole({ PI_WORKFORCE_JUROR: "1" }), true);
  assert.equal(isJurorRole({ PI_WORKFORCE_CHILD: "juror" }), true);
  assert.equal(isJurorRole({ PI_WORKFORCE_CHILD: "coder", PI_WORKFORCE_JUROR: "" }), false);
  assert.equal(jurorBashBlockReason("python3 long.py")?.includes("recorded output"), true);
  assert.match(jurorBashBlockReason("git -C /a push") ?? "", /the subcommand push is not one of/);
  assert.match(jurorBashBlockReason("git -c x=y log") ?? "", /the option -c is not allowed before/);
  assert.match(jurorBashBlockReason("git diff --output=f") ?? "", /the git option --output=f can write/);
});

test("juror read-only commands and file reads remain allowed", { concurrency: false }, async (t) => {
  const root = isolated(t);
  process.env.PI_WORKFORCE_JUROR = "1";
  const { handlers, ctx } = guardHarness(root, "session-juror-allowed", true);
  const allowed = [
    "ls -la",
    "cat long.py",
    "grep -n parse calc.py",
    "rg -n parse .",
    "find . -name '*.py'",
    "head -5 long.py",
    "tail -5 long.py",
    "wc -l long.py",
    "sed -n '1,20p' long.py",
    "sha256sum long.py",
    "stat long.py",
    "file long.py",
    "cd sub && ls && cat long.py",
    "cat long.py | grep parse",
    "git log --oneline -5",
    "git diff --stat",
    "git status --short",
    "git show HEAD:long.py",
    "git -C /a log",
    "git -C /a -C b diff --stat",
    "git --no-pager -C /a show HEAD",
  ];
  for (const [index, command] of allowed.entries()) {
    const input = { command };
    const result = await handlers.get("tool_call")!({
      toolName: "bash", toolCallId: `call-juror-allowed-${index}`, input,
    }, ctx);
    assert.equal(result, undefined, command);
    assert.equal(input.command, jurorSafeCommand(command), command);
  }
  const readResult = await handlers.get("tool_call")!({
    toolName: "read", toolCallId: "call-juror-read", input: { path: "long.py" },
  }, ctx);
  assert.equal(readResult, undefined, "jurors keep file reads");
});

test("a juror's command that hides a write or a program is refused", () => {
  const R = "/tmp/r";
  const refused: Record<string, string[]> = {
    "variables before or between commands": [
      `GIT_EXTERNAL_DIFF=${R}/prog git diff`,
      `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=diff.external GIT_CONFIG_VALUE_0=${R}/prog git diff`,
      `GIT_TRACE=${R}/marker git log`,
      `PATH=${R}/bin git log`,
      `PATH=${R}/bin; git log`,
      `PATH+=:${R}/cat x`,
      "printf -v PATH x; git log",
      "printf '%s%n' abc PATH; git log",
      "env -S 'touch x'",
      "sudo -s",
    ],
    "a command by its path": [`${R}/bin/git log`, "./git log", "~/bin/cat x", "/usr/bin/../../tmp/r/git log"],
    "shortened and bundled options": [
      `git grep -nO${R}/prog two`, `git grep --op=${R}/prog two`, `git grep --ope=${R}/prog two`, "git grep -lO two",
      "git diff --out=x", "git log --ext-d", "git log -p --textconv",
      "git cat-file --filters HEAD:a", "git cat-file --textconv HEAD:a", "git cat-file --text HEAD:a", "git cat-file --fil HEAD:a",
      "git status -v", "git status -sv", "git status --verb",
      "sort --out=x a", "sort -ro x a", "sort -uox a", "sort --comp=prog a",
      "rg --pre=prog a", "rg --hostname-bin prog a",
      "file -bC -m x", "file --comp -m x", "xxd a b", "xxd -r -c 16 a b",
    ],
    "expansions": [
      `git diff $'--output=${R}/marker'`, `git diff --{output=${R}/marker,stat}`,
      `X=--output=${R}/marker; git diff $X`, `git diff \${X:---output=${R}/marker}`,
      "git diff $X", "git diff \"$X\"", "git diff --out$1put=x", "git diff $\"--output=x\"", "sort {-o,x} a", "sort -{o..o} a",
      "find . $X", "echo $'\\'' ; touch x #'", "echo $[PATH=1]", "echo ${X:=1}", "echo ${X@P}", "echo $\\\n(touch x)",
    ],
    "sed": [
      "sed -n 'w x' a", "sed -n '1,3w x' a", "sed 's/a/b/w x' a", "sed 's/a/b/gw x' a", "sed 's/a/b/e' a", "sed 's|a|b|pe' a",
      "sed e a", "sed '1e touch x' a", "sed '/a/{p;w x\n}' a", "sed -n 'b\nw n' a", "sed -n -e p -e 'w x' a", "sed --expression='w x' a",
      "sed 's/[/]/p/w x/' a", "sed -f x a", "sed -nf x a", "sed --fi=x a", "sed -Ei s/a/b/ a", "sed -ni p a", "sed --in s/a/b/ a", "sed -l 5 p a",
    ],
    "redirections and joined words": [
      "cat a>x", "cat a>>x", "echo a&>x", "echo a >&x", "echo a 2>x", "cat <>x", "echo a >&2/x", "echo a > /dev/null/../x",
      "find . -delete</dev/null", "find . -delete>/dev/null", "find . -fprint x", "(find . -delete)", "cat () { touch x; }; cat",
      "echo a \\>&touch x", "ls # it's\necho $(touch x) #'", "cat <#'\ntouch x #'", "cat x\r#;touch y", "cat <<E\n$(touch x)\nE",
    ],
  };
  for (const [kind, commands] of Object.entries(refused)) {
    for (const command of commands) assert.match(jurorBashBlockReason(command) ?? "", /P03_JUROR_GUARD/, `${kind}: ${command}`);
  }
});

test("a juror's ordinary reading commands are not refused", () => {
  const allowed = [
    "git log --oneline -20", "git log -p -3 -- pwf/plugin", "git log --stat --since=2.days", "git log --format='%h %s' -5",
    "git log -SOpen --oneline", "git log -L1,20:docs/OUTPUT.md", "git log --author='A B' --grep='fix(a|b)'", "git log --all --graph",
    "git -C /a log -1", "git -C /a -C b diff --stat", "git --no-pager -C /a show HEAD", "git -C ~/a status -sb", "git -C \"$HOME/a\" log",
    "git diff HEAD~1 -- a.ts", "git diff --text --word-diff", "git diff --output-indicator-new=+", "git diff @{u}..HEAD", "git show HEAD@{1}:a.ts", "git show 'HEAD^{tree}'",
    "git show --stat HEAD", "git grep -n 'a$'", "git grep -nE '\\{[a-z]+\\}' HEAD -- '*.ts'", "git grep -l -e Open", "git status", "git status --short -uno",
    "git blame -L 10,20 a.ts", "git cat-file -p HEAD", "git cat-file --batch-check", "git ls-files --others --exclude-standard", "git rev-parse --show-toplevel",
    "git describe --tags --always", "git shortlog -sn HEAD", "/usr/bin/git log", "/bin/cat a",
    "git log --oneline | head -5", "git diff --stat 2>/dev/null | tail -3", "git show HEAD:a.ts | grep -n 'x' | wc -l", "git log -1 2>&1 | cat",
    "cat a.ts | sort | head", "cat a >/dev/null 2>&1 && echo same", "ls -la; pwd", "cd a && git log -1", "ls || echo none", "! grep -q a b",
    "grep -n '${NAME}' a.sh", "grep -rn '$(' pwf", "grep -E '^(a|b){2,3}$' a", "grep -n \"foo$\" a", "grep -c \"$USER\" a", "rg -n '\\{a,b\\}' src", "rg \"end$\" src", "rg -g '*.ts' 'a > b' .", "rg 'x' src/*.ts",
    "sed -n '1,20p' a", "sed -n 5p a", "sed -n '$p' a", "sed -n '/^## A/,/^## B/p' a", "sed -n '/[0-9][[:space:]]w x/p' a", "sed -n '10,20p;20q' a", "sed -n -e 1p -e 3p a",
    "sed 's/write/w e/g' a", "sed -E 's|(a)/b|\\1|' a", "sed '/^#/d; s/ *$//' a", "sed -n '/we/{=;p}' a", "sed '$!d' a", "sed -n '2~3p' a", "sed -ne '/[\\.]x/I p' a",
    "find . -name '*.ts'", "find . -name *.md -maxdepth 2", "find a -type f -newer b -printf '%p\\n'", "find . \\( -name a -o -name b \\) -print", "find ~/a -size +1M",
    "sort -t: -k2,2n a", "sort -k 2 -to a", "sort -rn a", "sort -u a b", "diff -u a b", "diff -r a b", "diff <a b", "wc -l < a", "cat <<< text",
    "file -b a", "xxd -l 64 a", "xxd -s +8 -c 16 a", "printf '%s\\n' a", "echo \"$PATH\"", "echo a{b,c}", "stat -c '%s' a", "sha256sum a b", "tail -n +5 a", "ls # it's a comment",
  ];
  assert.ok(allowed.length >= 30);
  for (const command of allowed) assert.equal(jurorBashBlockReason(command), undefined, command);
});

test("a juror's git runs without the diff programs of a repository's config", () => {
  const off = " --no-ext-diff --no-textconv";
  for (const [command, safe] of [
    ["git diff", `git diff${off}`],
    ["cd a && git -C 'b c' diff --stat; git log -1 | cat", `cd a && git -C 'b c' diff${off} --stat; git log${off} -1 | cat`],
    ["2>/dev/null /usr/bin/git --no-pager 'show' HEAD", `2>/dev/null /usr/bin/git --no-pager 'show'${off} HEAD`],
    ["git blame a", `git blame${off} a`],
    ["git status; git grep diff; grep 'git diff' a; echo git log", "git status; git grep diff; grep 'git diff' a; echo git log"],
  ]) assert.equal(jurorSafeCommand(command), safe);
  assert.deepEqual(jurorGitSettings({ GIT_CONFIG_COUNT: "2" }),
    { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "core.fsmonitor", GIT_CONFIG_VALUE_2: "false" });
});

test("non-juror roles keep their existing bash behavior", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const setups: Array<{ name: string; depth?: string; child?: string; juror?: string }> = [
    { name: "main" },
    { name: "depth", depth: "1" },
    { name: "coder", child: "coder" },
  ];
  try {
    for (const setup of setups) {
      delete process.env.PI_WORKFORCE_DEPTH;
      delete process.env.PI_WORKFORCE_CHILD;
      delete process.env.PI_WORKFORCE_JUROR;
      if (setup.depth) process.env.PI_WORKFORCE_DEPTH = setup.depth;
      if (setup.child) process.env.PI_WORKFORCE_CHILD = setup.child;
      const { handlers, ctx } = guardHarness(root, `session-juror-unaffected-${setup.name}`, false);
      for (const [index, command] of ["python3 long.py", "touch out.txt", "sed -i 's/a/b/' file.txt", "echo hi > out.txt"].entries()) {
        const input = { command };
        const result = await handlers.get("tool_call")!({
          toolName: "bash", toolCallId: `call-unaffected-${setup.name}-${index}`, input,
        }, ctx);
        assert.notEqual(result?.block, true, `${setup.name}: ${command}`);
        assert.equal(input.command, command, `${setup.name}: ${command}`);
      }
      const testInput = { command: "npm test" };
      const testResult = await handlers.get("tool_call")!({
        toolName: "bash", toolCallId: `call-unaffected-test-${setup.name}`, input: testInput,
      }, ctx);
      assert.notEqual(testResult?.block, true, `${setup.name}: npm test is not blocked by the juror guard`);
    }
  } finally {
    delete process.env.PI_WORKFORCE_DEPTH;
    delete process.env.PI_WORKFORCE_CHILD;
    delete process.env.PI_WORKFORCE_JUROR;
  }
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

test("asking git what a clean would remove starts no program of the project", (t) => {
  const top = mkdtempSync(join(tmpdir(), "pwf-clean-"));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const table = fileURLToPath(new URL("fixtures/handoff-origin/cases.py", import.meta.url));
  const { ran, cases } = JSON.parse(execFileSync("python3", ["-B", table, top], { encoding: "utf8" }));
  const reaches = (name: string) => {
    const { project } = cases.find((row: any) => row.name === name);
    return gitCleanReaches(["clean", "-fdx"], project, [join(project, ".pi", "workforce")]);
  };
  assert.equal(reaches("sparse index, tree gone"), undefined, "an error is no answer");
  assert.equal(reaches("sparse index, tree gone, a remote that promises it"), "unsure");
  assert.equal(reaches("a partial clone, blob:none"), "unsure");
  assert.equal(reaches("settings that name programs"), false);
  assert.equal(reaches("a sparse checkout"), true);
  assert.equal(existsSync(ran), false);
});

test("in a partial clone a git clean that says nothing is no answer", (t) => {
  const top = mkdtempSync(join(tmpdir(), "pwf-clean-"));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com",
    "-c", "protocol.file.allow=always", ...args], { cwd, stdio: ["ignore", "ignore", "pipe"] });
  const [from, clone] = [join(top, "from"), join(top, "clone")];
  for (const folder of [".pi", "keep"]) mkdirSync(join(from, folder), { recursive: true });
  writeFileSync(join(from, ".pi", ".gitignore"), "workforce/\n");
  writeFileSync(join(from, "keep", "k"), "k");
  git(from, "init", "-q", "-b", "main");
  git(from, "config", "uploadpack.allowFilter", "true");
  git(from, "add", "-A");
  git(from, "commit", "-qm", "i");
  git(top, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${from}`, clone);
  git(clone, "sparse-checkout", "set", "--cone", "keep");
  git(clone, "checkout", "-q", "main");
  const state = join(clone, ".pi", "workforce", "state.json");
  mkdirSync(join(clone, ".pi", "workforce"), { recursive: true });
  writeFileSync(state, "{}");
  git(clone, "config", "remote.origin.uploadpack", `touch '${join(top, "ran")}'; git-upload-pack`);
  assert.equal(gitCleanReaches(["clean", "-fdX"], clone, [state]), "unsure");
  assert.equal(existsSync(join(top, "ran")), false, "the question fetched");
  git(clone, "clean", "-fdX");
  assert.equal(existsSync(state), false, "the real command removes it");
});

test("no guard refuses a command of /wrap", { concurrency: false }, async (t) => {
  const root = isolated(t);
  const text = readFileSync(join(import.meta.dirname, "..", "pwf", "commands", "wrap.md"), "utf8");
  const commands = [...text.matchAll(/^ *```bash\n([\s\S]*?)^ *```$/gm)].map((match) => match[1].replace("<patch|minor|major>", "minor"));
  assert.equal(commands.length, 6, "look, census, draft, write, publish, check");
  const { handlers, ctx } = guardHarness(root, "session-wrap");
  for (const command of ["git status --short --untracked-files=all", "git rev-parse --git-path pwf-wrap", "git push", ...commands]) {
    const result = await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "call-wrap", input: { command } }, ctx);
    assert.equal(result, undefined, `${command}\n${result?.reason}`);
  }
  for (const name of ["note.md", "head", "summary", "lines"]) {
    const input = { path: `.git/pwf-wrap/${name}`, content: "x" };
    assert.equal(await handlers.get("tool_call")!({ toolName: "write", toolCallId: "call-draft", input }, ctx), undefined, name);
  }
});
