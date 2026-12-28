import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { storeHookDecision } from "../pwf/plugin/hook-approval.ts";
import { sha256 } from "../pwf/plugin/state.ts";
import { isProtectedBashWrite, protectedPathReason, registerGuards } from "../pwf/plugin/guards.ts";
import { isProtectedClaudeHooksPath, path_exempt } from "../pwf/plugin/dispatch-guard.ts";
import {
  claudeHooksManifestExpected, claudeToolInvocationsForCall, guardsOf, hookScopeActive,
  interpretHookResult, loadClaudeHooksManifest, matchClaudeHookMatcher, matchedClaudeToolName, parseHookOutput,
  plainStdoutVisibleToModel, registerClaudeHooks, resolveHookTimeoutSec,
} from "../pwf/plugin/hooks.ts";

function isolated(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") || key.startsWith("WORKFORCE_") || key === "EXISTING_VALUE") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") || key.startsWith("WORKFORCE_") || key === "EXISTING_VALUE") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-hooks-test-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WORKFORCE_BG = "off";
  process.env.PI_WORKFORCE_HEAVY = "off";
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project };
}

function writeScript(project: string, name: string, body: string, mode = 0o755): string {
  const path = join(project, "hooks", name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, mode);
  return path;
}

function hook(overrides: Record<string, any> = {}) {
  const index = hookSequence += 1;
  const command = overrides.command ?? "exit 0";
  const matcher = overrides.matcher ?? "Bash";
  return {
    id: overrides.id ?? `hook-test-${index}`,
    dedupeKey: overrides.dedupeKey ?? `dedupe-test-${index}`,
    event: overrides.event ?? "PreToolUse",
    matcher,
    command,
    args: overrides.args ?? [],
    env: overrides.env ?? {},
    timeoutSec: overrides.timeoutSec === undefined ? 5 : overrides.timeoutSec,
    async: overrides.async ?? false,
    onFailure: overrides.onFailure ?? "report",
    carried: overrides.carried ?? true,
    scope: overrides.scope ?? { kind: "project" },
    ...overrides,
  };
}
let hookSequence = 0;

function writeManifest(project: string, hooks: any[], denyRules: any[] = []) {
  const path = join(project, ".pi", "workforce", "claude-hooks.json");
  mkdirSync(dirname(path), { recursive: true });
  const text = JSON.stringify({
    version: 1, project: ".", convertedAt: "2026-01-01T00:00:00Z",
    sourceFiles: [".claude/settings.json"], hooks, denyRules, unavailable: [],
  });
  writeFileSync(path, text, { mode: 0o600 });
  storeHookDecision(project, sha256(text), "yes", guardsOf(loadClaudeHooksManifest(project)));
  return path;
}

function harness(project: string, options: any = {}) {
  const saved = { ...options, ctxOverride: undefined };
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const messages: any[] = [];
  const notifications: string[] = [];
  const pi: any = {
    on(name: string, handler: any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    sendMessage(message: any, sendOptions: any) {
      messages.push({ message, options: sendOptions });
      return Promise.resolve();
    },
  };
  if (options.withGuards) registerGuards(pi);
  registerClaudeHooks(pi, options);
  let confirmResult = options.confirmResult ?? true;
  let selectResult = options.selectResult ?? "Allow";
  const ctx: any = {
    cwd: project,
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? false,
    sessionManager: {
      getSessionId: () => options.session ?? "ses-hooks",
      getSessionFile: () => join(project, "session.jsonl"),
    },
    ui: {
      notify(message: string) { notifications.push(message); },
      ...(options.withConfirm ? { confirm: async () => confirmResult } : {}),
      ...(options.withSelect ? { select: async () => selectResult } : {}),
    },
  };
  return {
    pi, ctx, messages, notifications,
    setConfirm(value: boolean) { confirmResult = value; },
    setSelect(value: string) { selectResult = value; },
    async emit(name: string, event: any) {
      let result: any;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
  };
}

test("manifest loading, repair sentence and declared constants", (t) => {
  const { project } = isolated(t);
  assert.equal(resolveHookTimeoutSec({ event: "UserPromptSubmit", timeoutSec: null }), 30);
  assert.equal(resolveHookTimeoutSec({ event: "SessionEnd", timeoutSec: null }), 1.5);
  assert.equal(resolveHookTimeoutSec({ event: "PreToolUse", timeoutSec: null }), 600);
  assert.equal(resolveHookTimeoutSec({ event: "PreToolUse", timeoutSec: 7 }), 7);
  assert.equal(plainStdoutVisibleToModel("SessionStart"), true);
  assert.equal(plainStdoutVisibleToModel("UserPromptSubmit"), true);
  assert.equal(plainStdoutVisibleToModel("PreToolUse"), false);
  assert.deepEqual(parseHookOutput(" plain ").json, undefined);
  assert.match(parseHookOutput("{broken").plain, /broken/);
  assert.deepEqual(parseHookOutput(" {\"a\":1} \n").json, { a: 1 });

  assert.equal(loadClaudeHooksManifest(project).state, "absent");
  assert.equal(claudeHooksManifestExpected(project), false);
  const path = writeManifest(project, [hook()]);
  assert.equal(loadClaudeHooksManifest(project).state, "ok");
  writeFileSync(path, "{bad");
  const corrupt = loadClaudeHooksManifest(project);
  assert.equal(corrupt.state, "error");
  assert.match(corrupt.state === "error" ? corrupt.repair : "", /pwf convert again/);
  writeFileSync(path, JSON.stringify({ version: 2, hooks: [], denyRules: [] }));
  assert.match((loadClaudeHooksManifest(project) as any).reason, /version/);
  writeFileSync(path, JSON.stringify({ version: 1, hooks: [{ id: "x", event: "PreToolUse", matcher: "[", command: "exit 0" }], denyRules: [] }));
  assert.match((loadClaudeHooksManifest(project) as any).faults[0], /^x \(PreToolUse \[\): .*regular expression/);
  writeFileSync(path, JSON.stringify({ version: 1, hooks: [], denyRules: [{ id: "r", raw: "Bash(git clean:*)", carried: true, parsed: { tool: "bash", kind: "unknown", pattern: "x", match: "exact" } }] }));
  assert.match((loadClaudeHooksManifest(project) as any).reason, /deny rule r/);
  writeFileSync(path, JSON.stringify({ version: 1, hooks: [hook({ timeoutSec: -1 })], denyRules: [] }));
  assert.match((loadClaudeHooksManifest(project) as any).faults[0], /hook-test.*positive number/);
  rmSync(path);
  assert.equal(loadClaudeHooksManifest(project).state, "absent");
  writeFileSync(join(project, ".pi", "workforce", "convert-report.json"),
    JSON.stringify({ manifest: { target: ".pi/workforce/claude-hooks.json" } }));
  assert.equal(claudeHooksManifestExpected(project), true);
  const missing = loadClaudeHooksManifest(project);
  assert.equal(missing.state, "error");
  assert.match(missing.state === "error" ? missing.repair : "", /pwf convert again/);
});

test("manifest error blocks calls but allows reading the manifest; last-good marker counts", async (t) => {
  const { project } = isolated(t);
  const path = writeManifest(project, []);
  writeFileSync(path, "{oops");
  const h = harness(project);
  for (const [toolName, input] of [
    ["bash", { command: "echo hi" }], ["write", { path: "a.txt", content: "x" }],
    ["edit", { path: "a.txt", edits: [] }], ["read", { path: "src/a.ts" }],
  ] as const) {
    const result = await h.emit("tool_call", { toolName, toolCallId: "c1", input });
    assert.equal(result?.block, true, toolName);
    assert.match(result?.reason ?? "", /pwf convert again/);
  }
  const readManifest = await h.emit("tool_call", {
    toolName: "read", toolCallId: "c2", input: { path: ".pi/workforce/claude-hooks.json" },
  });
  assert.equal(readManifest, undefined, "reading the manifest stays possible for explanation");
  rmSync(path);
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  writeFileSync(join(project, ".pi", "workforce", "claude-hooks.last-good.json"), "{}");
  const result = await h.emit("tool_call", { toolName: "bash", toolCallId: "c3", input: { command: "echo hi" } });
  assert.equal(result?.block, true);
  assert.match(result?.reason ?? "", /pwf convert again/);
});

test("stdin contract, env and verbatim shell execution", async (t) => {
  const { project } = isolated(t);
  process.env.EXISTING_VALUE = "kept";
  writeScript(project, "capture.sh", [
    "#!/bin/sh",
    "cat > \"$CLAUDE_PROJECT_DIR/stdin.bin\"",
    "pwd > \"$CLAUDE_PROJECT_DIR/cwd.txt\"",
    "printf '%s' \"$CLAUDE_PROJECT_DIR\" > \"$CLAUDE_PROJECT_DIR/env-project.txt\"",
    "printf '%s' \"$CLAUDE_SESSION_ID\" > \"$CLAUDE_PROJECT_DIR/env-session.txt\"",
    "printf '%s' \"$CLAUDE_TRANSCRIPT_PATH\" > \"$CLAUDE_PROJECT_DIR/env-transcript.txt\"",
    "printf '%s' \"$CLAUDE_TOOL_NAME\" > \"$CLAUDE_PROJECT_DIR/env-tool.txt\"",
    "printf '%s' \"$CLAUDE_HOOK_EVENT\" > \"$CLAUDE_PROJECT_DIR/env-event.txt\"",
    "printf '%s' \"$EXISTING_VALUE\" > \"$CLAUDE_PROJECT_DIR/env-existing.txt\"",
    "printf '%s' \"$SAFE_FLAG\" > \"$CLAUDE_PROJECT_DIR/env-safe.txt\"",
  ].join("\n") + "\n");
  writeManifest(project, [hook({
    command: "$CLAUDE_PROJECT_DIR/hooks/capture.sh", env: { SAFE_FLAG: "1" },
  })]);
  const h = harness(project);
  const result = await h.emit("tool_call", {
    toolName: "bash", toolCallId: "call-stdin",
    input: { command: "echo héllo", description: "say héllo", timeout: 7 },
  });
  assert.equal(result, undefined);
  const raw = readFileSync(join(project, "stdin.bin"));
  assert.notEqual(raw[raw.length - 1], 0x0a, "no trailing newline");
  const payload = JSON.parse(raw.toString("utf8"));
  assert.equal(payload.hook_event_name, "PreToolUse");
  assert.equal(payload.session_id, "ses-hooks");
  assert.equal(payload.transcript_path, join(project, "session.jsonl"));
  assert.equal(payload.cwd, project);
  assert.equal(typeof payload.permission_mode, "string");
  assert.equal(payload.tool_use_id, "call-stdin");
  assert.equal(payload.tool_name, "Bash");
  assert.deepEqual(payload.tool_input, { command: "echo héllo", description: "say héllo", timeout: 7 });
  assert.ok(raw.includes(Buffer.from("héllo", "utf8")), "raw UTF-8 bytes");
  assert.equal(readFileSync(join(project, "cwd.txt"), "utf8").trim(), project);
  assert.equal(readFileSync(join(project, "env-project.txt"), "utf8"), project);
  assert.equal(readFileSync(join(project, "env-session.txt"), "utf8"), "ses-hooks");
  assert.equal(readFileSync(join(project, "env-transcript.txt"), "utf8"), join(project, "session.jsonl"));
  assert.equal(readFileSync(join(project, "env-tool.txt"), "utf8"), "Bash");
  assert.equal(readFileSync(join(project, "env-event.txt"), "utf8"), "PreToolUse");
  assert.equal(readFileSync(join(project, "env-existing.txt"), "utf8"), "kept");
  assert.equal(readFileSync(join(project, "env-safe.txt"), "utf8"), "1");
});

test("args hooks spawn directly without a shell", async (t) => {
  const { project } = isolated(t);
  writeManifest(project, [hook({
    event: "PostToolUse", matcher: "Write", command: "node",
    args: ["-e", "process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:process.argv[process.argv.length-1]}}))", "$CLAUDE_PROJECT_DIR"],
  })]);
  const h = harness(project);
  const result = await h.emit("tool_result", {
    toolName: "write", toolCallId: "c1", input: { path: "a.txt", content: "x" }, content: [], isError: false,
  });
  const text = (result?.content ?? []).map((p: any) => p.text).join("\n");
  assert.match(text, /\$CLAUDE_PROJECT_DIR/, "args are not shell-expanded");
});

test("concurrency, await completion, event loop usability and dedupeKey", async (t) => {
  const { project } = isolated(t);
  const make = (label: string) => writeScript(project, `${label}.sh`, [
    "#!/bin/sh",
    `printf 'start ${label}\\n' >> "$CLAUDE_PROJECT_DIR/order.log"`,
    "sleep 0.35",
    `printf 'end ${label}\\n' >> "$CLAUDE_PROJECT_DIR/order.log"`,
  ].join("\n") + "\n");
  make("A"); make("B");
  const shared = hook({
    id: "dup-1", dedupeKey: "same-key", command: "$CLAUDE_PROJECT_DIR/hooks/A.sh",
  });
  writeManifest(project, [
    shared,
    hook({ id: "dup-2", dedupeKey: "same-key", command: "$CLAUDE_PROJECT_DIR/hooks/A.sh" }),
    hook({ id: "second", dedupeKey: "second-key", command: "$CLAUDE_PROJECT_DIR/hooks/B.sh" }),
  ]);
  const h = harness(project);
  let ticked = false;
  setTimeout(() => { ticked = true; }, 50);
  const started = Date.now();
  const pending = h.emit("tool_call", { toolName: "bash", toolCallId: "c-conc", input: { command: "echo hi" } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(ticked, true, "event loop stays usable while hooks run");
  const result = await pending;
  const elapsed = Date.now() - started;
  assert.equal(result, undefined);
  assert.ok(elapsed < 650, `hooks run concurrently, elapsed=${elapsed}`);
  const lines = readFileSync(join(project, "order.log"), "utf8").trim().split("\n");
  assert.equal(lines.filter((line) => line === "start A").length, 1, "dedupeKey runs once");
  assert.equal(lines.filter((line) => line === "end A").length, 1);
  assert.equal(lines.filter((line) => line === "start B").length, 1);
  assert.equal(lines.filter((line) => line === "end B").length, 1);
  const lastStart = Math.max(lines.indexOf("start A"), lines.indexOf("start B"));
  const firstEnd = Math.min(lines.indexOf("end A"), lines.indexOf("end B"));
  assert.ok(lastStart < firstEnd, `start/end overlap: ${lines.join(",")}`);
});

test("output and exit semantics: plain/broken exit0 allow, exit2 block, nonzero notice/block, context", async (t) => {
  const { project } = isolated(t);
  writeScript(project, "plain.sh", "#!/bin/sh\nprintf 'plain stdout'\n");
  writeScript(project, "broken.sh", "#!/bin/sh\nprintf '{broken'\n");
  writeScript(project, "block2.sh", "#!/bin/sh\nprintf 'blocked by stderr' >&2\nexit 2\n");
  writeScript(project, "fail1.sh", "#!/bin/sh\nprintf 'one failure line' >&2\nexit 1\n");
  writeScript(project, "missing-nothing.sh", "#!/bin/sh\nexit 0\n");
  const cases: Array<[any[], string | RegExp | undefined]> = [
    [[hook({ command: "$CLAUDE_PROJECT_DIR/hooks/plain.sh" })], undefined],
    [[hook({ command: "$CLAUDE_PROJECT_DIR/hooks/broken.sh" })], undefined],
    [[hook({ command: "$CLAUDE_PROJECT_DIR/hooks/block2.sh" })], /blocked by stderr/],
    [[hook({ command: "$CLAUDE_PROJECT_DIR/hooks/fail1.sh" })], undefined],
    [[hook({ command: "$CLAUDE_PROJECT_DIR/hooks/fail1.sh", onFailure: "block" })], /one failure line/],
  ];
  for (const [hooks, expected] of cases) {
    writeManifest(project, hooks);
    const h = harness(project, { hasUI: true });
    const result = await h.emit("tool_call", { toolName: "bash", toolCallId: "c-out", input: { command: "echo hi" } });
    if (expected === undefined) {
      assert.equal(result, undefined, JSON.stringify(hooks[0].command));
    } else {
      assert.equal(result?.block, true, JSON.stringify(hooks[0].command));
      assert.match(result?.reason ?? "", expected);
    }
    if (hooks[0].onFailure === "report" && String(hooks[0].command).includes("fail1")) {
      assert.equal(h.notifications.length, 1);
      assert.match(h.notifications[0], /exit 1/);
    }
    if (String(hooks[0].command).includes("plain")) {
      assert.equal(h.messages.length, 0, "ordinary PreToolUse plain stdout is not delivered");
    }
  }
});

test("fail-closed start failures: 127, 126, spawn error and timeout", async (t) => {
  const { project } = isolated(t);
  writeScript(project, "notexec.sh", "#!/bin/sh\nexit 0\n", 0o644);
  writeScript(project, "slow.sh", "#!/bin/sh\nsleep 5\n");
  const cases = [
    [hook({ command: "$CLAUDE_PROJECT_DIR/hooks/missing.sh" }), /exit 127|did not start/],
    [hook({ command: "$CLAUDE_PROJECT_DIR/hooks/notexec.sh" }), /exit 126|did not start/],
    [hook({ command: "definitely-not-a-real-binary-pwf", args: ["x"] }), /could not start/],
    [hook({ command: "$CLAUDE_PROJECT_DIR/hooks/slow.sh", timeoutSec: 0.2 }), /timed out/],
  ] as const;
  for (const [entry, pattern] of cases) {
    writeManifest(project, [entry]);
    const h = harness(project);
    const started = Date.now();
    const result = await h.emit("tool_call", { toolName: "bash", toolCallId: "c-start", input: { command: "echo hi" } });
    assert.equal(result?.block, true, entry.command);
    assert.match(result?.reason ?? "", pattern);
    if (String(entry.command).includes("slow")) assert.ok(Date.now() - started < 2500);
  }
});

test("every refusal and failure line names the script as the settings write it", () => {
  const script = "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.sh";
  const entry: any = hook({ id: "hook-1", command: `"${script}" --token abc`, script });
  const ran = (over: any) => interpretHookResult(entry, {
    exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false,
    stdoutTruncated: false, stderrTruncated: false, ...over,
  }, "PreToolUse");
  const deny = (hookSpecificOutput: any) => JSON.stringify({ hookSpecificOutput });
  for (const over of [
    { exitCode: 2, stderr: "no" }, { exitCode: 2 }, { exitCode: 127 }, { exitCode: 126 }, { exitCode: 1 },
    { exitCode: null, timedOut: true }, { exitCode: null, spawnError: "ENOENT" },
    { stdout: deny({ permissionDecision: "deny" }) }, { stdout: deny({ permissionDecision: "ask" }) },
    { stdout: JSON.stringify({ decision: "block" }) },
  ]) {
    const out = ran(over);
    assert.match(out.reason ?? out.failureNotice ?? "", /^Claude hook \.claude\/hooks\/guard\.sh \(hook-1\) /, JSON.stringify(over));
  }
  entry.script = undefined;
  const inline = ran({ exitCode: 2, stderr: "no" }).reason ?? "";
  assert.match(inline, /^Claude hook inline command \(hook-1\) blocked: no/);
  assert.doesNotMatch(inline, /abc/, "an inline command can hold a secret");
});

test("permission decisions, ask UI/no-UI, strictest deny>ask>allow and context handling", async (t) => {
  const { project } = isolated(t);
  const jsonHook = (id: string, output: string) => hook({
    id, command: `printf '%s' '${output}'`,
  });
  writeManifest(project, [jsonHook("ask", JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "approve?" },
  }))]);
  const noUi = harness(project, { hasUI: false });
  const declinedNoUi = await noUi.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "echo hi" } });
  assert.equal(declinedNoUi?.block, true);
  assert.match(declinedNoUi?.reason ?? "", /approve\?/);

  const uiNo = harness(project, { hasUI: true, withConfirm: true, confirmResult: false });
  const declined = await uiNo.emit("tool_call", { toolName: "bash", toolCallId: "c2", input: { command: "echo hi" } });
  assert.equal(declined?.block, true);
  const uiYes = harness(project, { hasUI: true, withConfirm: true, confirmResult: true });
  const approved = await uiYes.emit("tool_call", { toolName: "bash", toolCallId: "c3", input: { command: "echo hi" } });
  assert.equal(approved, undefined, "approved ask continues to Pi guards");
  const selectYes = harness(project, { hasUI: true, withSelect: true, selectResult: "Allow" });
  assert.equal(await selectYes.emit("tool_call", { toolName: "bash", toolCallId: "c4", input: { command: "echo hi" } }), undefined);
  const selectNo = harness(project, { hasUI: true, withSelect: true, selectResult: "Deny" });
  assert.equal((await selectNo.emit("tool_call", { toolName: "bash", toolCallId: "c5", input: { command: "echo hi" } }))?.block, true);

  writeManifest(project, [
    jsonHook("allow", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })),
    jsonHook("ask2", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "ask2" } })),
    jsonHook("deny2", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "deny2" } })),
  ]);
  const strict = harness(project, { hasUI: true, withConfirm: true, confirmResult: true });
  const strictResult = await strict.emit("tool_call", { toolName: "bash", toolCallId: "c6", input: { command: "echo hi" } });
  assert.equal(strictResult?.block, true);
  assert.match(strictResult?.reason ?? "", /deny2/);

  writeManifest(project, [jsonHook("ctx", JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "MATCH_CTX" },
    additionalContext: "TOP_CTX", systemMessage: "SYS_MSG",
  }))]);
  const contextHarness = harness(project);
  const ctxResult = await contextHarness.emit("tool_call", { toolName: "bash", toolCallId: "c7", input: { command: "echo hi" } });
  assert.equal(ctxResult, undefined);
  assert.equal(contextHarness.messages.length, 1);
  assert.equal(contextHarness.messages[0].message.content, "MATCH_CTX");
  assert.doesNotMatch(JSON.stringify(contextHarness.messages), /TOP_CTX|SYS_MSG/);

  writeManifest(project, [hook({
    event: "PostToolUse", matcher: "Write",
    command: "printf '%s' '{\"hookSpecificOutput\":{\"hookEventName\":\"PostToolUse\",\"additionalContext\":\"POST_CTX\"},\"additionalContext\":\"TOP_CTX\",\"systemMessage\":\"SYS_MSG\"}'",
  })]);
  const post = harness(project);
  const modified = await post.emit("tool_result", {
    toolName: "write", toolCallId: "c8", input: { path: "a.txt", content: "x" },
    content: [{ type: "text", text: "done" }], isError: false,
  });
  const modifiedText = (modified?.content ?? []).map((p: any) => p.text).join("\n");
  assert.match(modifiedText, /POST_CTX/);
  assert.doesNotMatch(modifiedText, /TOP_CTX|SYS_MSG/);

  writeManifest(project, [hook({
    event: "PostToolUse", matcher: "Write",
    command: "printf '%s' '{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"additionalContext\":\"WRONG_EVENT\"}}'",
  })]);
  const wrong = await post.emit("tool_result", {
    toolName: "write", toolCallId: "c9", input: { path: "a.txt", content: "x" },
    content: [{ type: "text", text: "done" }], isError: false,
  });
  assert.equal(wrong, undefined, "mismatched hookEventName delivers no context");
});

test("tool and matcher mappings: edit multi-edit, Agent/Task, MCP, question, PostToolUse response", async (t) => {
  const { project } = isolated(t);
  assert.equal(matchClaudeHookMatcher("Bash|Edit", "Edit"), true);
  assert.equal(matchClaudeHookMatcher("Bash, Edit", "Edit"), true);
  assert.equal(matchClaudeHookMatcher("Bash|Edit", "Write"), false);
  assert.equal(matchClaudeHookMatcher("", "Anything"), true);
  assert.equal(matchClaudeHookMatcher("*", "Anything"), true);
  assert.equal(matchClaudeHookMatcher("^Ba", "Bash"), true);
  assert.equal(matchClaudeHookMatcher("^Ba", "Write"), false);
  assert.equal(matchClaudeHookMatcher("mcp__shop__query", "mcp_shop_query"), true);

  const logScript = writeScript(project, "log.sh", "#!/bin/sh\nprintf '%s\\n' \"$(cat)\" >> \"$CLAUDE_PROJECT_DIR/capture.jsonl\"\n");
  writeManifest(project, [
    hook({ matcher: "Edit|MultiEdit", command: "$CLAUDE_PROJECT_DIR/hooks/log.sh" }),
  ]);
  const h = harness(project);
  await h.emit("tool_call", {
    toolName: "edit", toolCallId: "call-edit",
    input: { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }, { oldText: "two", newText: "TWO" }] },
  });
  const editLines = readFileSync(join(project, "capture.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const editInvocations = editLines.filter((row) => row.tool_name === "Edit");
  const multi = editLines.filter((row) => row.tool_name === "MultiEdit");
  assert.equal(editInvocations.length, 2);
  assert.deepEqual(editInvocations.map((row) => row.tool_input.old_string).sort(), ["one", "two"], "hooks run at the same time, in any order");
  assert.deepEqual(editInvocations.map((row) => row.tool_input.file_path), [join(project, "a.txt"), join(project, "a.txt")],
    "Claude Code sends absolute paths");
  assert.equal(multi.length, 1);
  assert.deepEqual(multi[0].tool_input.edits, [
    { old_string: "one", new_string: "ONE" }, { old_string: "two", new_string: "TWO" },
  ]);

  writeScript(project, "block-second.sh", "#!/bin/sh\nif grep -q '\"old_string\":\"two\"' ; then printf 'blocked second' >&2; exit 2; fi\n");
  writeManifest(project, [hook({ matcher: "Edit", command: "$CLAUDE_PROJECT_DIR/hooks/block-second.sh" })]);
  const blockedMulti = await h.emit("tool_call", {
    toolName: "edit", toolCallId: "call-edit-block",
    input: { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }, { oldText: "two", newText: "TWO" }] },
  });
  assert.equal(blockedMulti?.block, true, "one edit block stops the whole call");
  assert.match(blockedMulti?.reason ?? "", /blocked second/);

  const agentScript = writeScript(project, "agent.sh", "#!/bin/sh\ncat > \"$CLAUDE_PROJECT_DIR/agent.json\"\n");
  const taskScript = writeScript(project, "task.sh", "#!/bin/sh\ncat > \"$CLAUDE_PROJECT_DIR/task.json\"\n");
  writeManifest(project, [
    hook({ id: "agent", dedupeKey: "agent", matcher: "Agent", command: "$CLAUDE_PROJECT_DIR/hooks/agent.sh" }),
    hook({ id: "task", dedupeKey: "task", matcher: "Task", command: "$CLAUDE_PROJECT_DIR/hooks/task.sh" }),
  ]);
  await h.emit("tool_call", {
    toolName: "subagent", toolCallId: "call-agent",
    input: { agent: "coder", prompt: "do it", description: "desc", resume: "r1", model: "claude-x", extra: "u" },
  });
  const agentPayload = JSON.parse(readFileSync(join(project, "agent.json"), "utf8"));
  const taskPayload = JSON.parse(readFileSync(join(project, "task.json"), "utf8"));
  assert.equal(agentPayload.tool_name, "Agent");
  assert.equal(taskPayload.tool_name, "Task");
  for (const payload of [agentPayload, taskPayload]) {
    assert.equal(payload.tool_input.description, "desc");
    assert.equal(payload.tool_input.prompt, "do it");
    assert.equal(payload.tool_input.subagent_type, "coder");
    assert.equal(payload.tool_input.resume, "r1");
    assert.equal(payload.tool_input.extra, "u");
    assert.equal(payload.tool_input.model, undefined);
  }

  const mcpScript = writeScript(project, "mcp.sh", "#!/bin/sh\ncat > \"$CLAUDE_PROJECT_DIR/mcp.json\"\n");
  writeManifest(project, [hook({ id: "mcp", matcher: "mcp__shop__query", command: "$CLAUDE_PROJECT_DIR/hooks/mcp.sh" })]);
  await h.emit("tool_call", { toolName: "mcp_shop_query", toolCallId: "call-mcp", input: { q: "x" } });
  assert.equal(JSON.parse(readFileSync(join(project, "mcp.json"), "utf8")).tool_name, "mcp__shop__query",
    "the script gets the spelling of the settings");

  const writeLog = writeScript(project, "write-log.sh", "#!/bin/sh\ncat > \"$CLAUDE_PROJECT_DIR/write.json\"\n");
  writeManifest(project, [hook({ id: "write-map", matcher: "Write|Read", command: "$CLAUDE_PROJECT_DIR/hooks/write-log.sh" })]);
  await h.emit("tool_call", { toolName: "write", toolCallId: "call-write", input: { path: "b.txt", content: "xyz" } });
  assert.deepEqual(JSON.parse(readFileSync(join(project, "write.json"), "utf8")).tool_input,
    { file_path: join(project, "b.txt"), content: "xyz" });

  // PostToolUse response maps filePath/oldString/newString/structuredPatch and Write content.
  const postLog = writeScript(project, "post-log.sh", "#!/bin/sh\nprintf '%s\\n' \"$(cat)\" >> \"$CLAUDE_PROJECT_DIR/post.jsonl\"\n");
  writeManifest(project, [hook({ id: "post", event: "PostToolUse", matcher: "Edit|Write", command: "$CLAUDE_PROJECT_DIR/hooks/post-log.sh" })]);
  await h.emit("tool_result", {
    toolName: "edit", toolCallId: "call-post-edit",
    input: { path: "a.txt", oldText: "old", newText: "new" },
    details: { diff: "diff", patch: "@@ -1,1 +1,1 @@\n-old\n+new", firstChangedLine: 1 },
    content: [{ type: "text", text: "ok" }], isError: false,
  });
  await h.emit("tool_result", {
    toolName: "write", toolCallId: "call-post-write",
    input: { path: "b.txt", content: "written-content" },
    details: undefined, content: [{ type: "text", text: "ok" }], isError: false,
  });
  const postRows = readFileSync(join(project, "post.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const editResponse = postRows.find((row) => row.tool_name === "Edit").tool_response;
  assert.equal(editResponse.filePath, join(project, "a.txt"));
  assert.equal(editResponse.oldString, "old");
  assert.equal(editResponse.newString, "new");
  assert.equal(Array.isArray(editResponse.structuredPatch), true);
  assert.equal(editResponse.structuredPatch[0].oldStart, 1);
  const writeResponse = postRows.find((row) => row.tool_name === "Write").tool_response;
  assert.equal(writeResponse.filePath, join(project, "b.txt"));
  assert.equal(writeResponse.content, "written-content");
});

test("MCP names: - and _ are the same, and the script gets the spelling of the settings", async (t) => {
  const { project } = isolated(t);
  const pi = "mcp__my_shop__get_item";
  for (const [matcher, expected] of [
    ["mcp__my-shop__get-item", "mcp__my-shop__get-item"],
    ["Bash|mcp__my-shop__get-item, Edit", "mcp__my-shop__get-item"],
    ["mcp__my-shop__other", undefined],
    ["mcp__my-shop", undefined],
    ["mcp__my-shop__.*", pi],
    ["mcp__my\\-shop__get-(item|list)", pi],
    ["^mcp__[a-z-]+__get", undefined],
    ["mcp__your-shop__.*", undefined],
  ] as const) assert.equal(matchedClaudeToolName(matcher, pi), expected, matcher);
  assert.equal(matchedClaudeToolName("^mcp__[a-z-]+__get", pi, "mcp__my-shop__get_item"), "mcp__my-shop__get_item");
  assert.equal(matchClaudeHookMatcher("work-done.*", "work_done"), false, "only MCP names are read this way");

  writeScript(project, "name.sh", "#!/bin/sh\nprintf '%s' \"$CLAUDE_TOOL_NAME\" > name.txt\nprintf 'no' >&2\nexit 2\n");
  const named = async (matcher: string) => {
    writeManifest(project, [hook({ matcher, command: "hooks/name.sh" })]);
    rmSync(join(project, "name.txt"), { force: true });
    const result = await harness(project).emit("tool_call", { toolName: pi, toolCallId: "c", input: {} });
    assert.equal(result?.block, true, matcher);
    return readFileSync(join(project, "name.txt"), "utf8");
  };
  assert.equal(await named("mcp__my-shop__get-item"), "mcp__my-shop__get-item");
  assert.equal(await named("mcp__my-shop__.*"), pi, "no MCP configuration: Pi's name");
  for (const path of [".mcp.json", ".pi/mcp.json"]) {
    writeFileSync(join(project, path), JSON.stringify({ mcpServers: { my: {}, "my-shop": { command: "x" } } }));
    assert.equal(await named("mcp__my-shop__.*"), "mcp__my-shop__get_item", path);
    assert.equal(await named("*"), "mcp__my-shop__get_item", path);
    rmSync(join(project, path));
  }
});

test("frontmatter hook scope is active only for the scoped skill or agent", () => {
  assert.equal(hookScopeActive({ kind: "project" }, {}), true);
  assert.equal(hookScopeActive({ kind: "skill", name: "demo" }, {}, {} as any), false);
  assert.equal(hookScopeActive({ kind: "skill", name: "demo" }, { activeSkills: ["demo"] }, {} as any), true);
  assert.equal(hookScopeActive({ kind: "skill", name: "demo" }, {}, { PI_WORKFORCE_ACTIVE_SKILL: "demo" } as any), true);
  assert.equal(hookScopeActive({ kind: "agent", name: "coder" }, {}, { PI_WORKFORCE_CHILD: "coder" } as any), true);
  assert.equal(hookScopeActive({ kind: "agent", name: "coder" }, {}, { PI_WORKFORCE_CHILD: "researcher" } as any), false);
  assert.deepEqual(claudeToolInvocationsForCall("edit", { path: "a", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }] })
    .map((item) => item.claudeToolName), ["Edit", "Edit", "MultiEdit"]);
});

test("manifest protection covers all write vectors and guard integration", async (t) => {
  const { project } = isolated(t);
  const manifest = writeManifest(project, []);
  assert.match(protectedPathReason(project, ".pi/workforce/claude-hooks.json") ?? "", /protected/);
  assert.match(protectedPathReason(project, ".pi/workforce/claude-hooks.last-good.json") ?? "", /protected/);
  assert.match(protectedPathReason(project, ".pi/workforce/last-good/claude-hooks.json") ?? "", /protected/);
  assert.equal(isProtectedClaudeHooksPath(".pi/workforce/claude-hooks.json"), true);
  assert.equal(path_exempt(".pi/workforce/claude-hooks.json", project), false);
  const protectedCommands = [
    "printf x > .pi/workforce/claude-hooks.json",
    "tee .pi/workforce/claude-hooks.json",
    "rm .pi/workforce/claude-hooks.json",
    "cp foo .pi/workforce/claude-hooks.json",
    "mv .pi/workforce/claude-hooks.json /tmp/out",
    "chmod 600 .pi/workforce/claude-hooks.json",
    "sed -i 's/a/b/' .pi/workforce/claude-hooks.json",
    "perl -pi -e 's/a/b/' .pi/workforce/claude-hooks.json",
    "python3 -c \"from pathlib import Path; Path('.pi/workforce/claude-hooks.json').write_text('{}')\"",
    "python3 -c \"open('.pi/workforce/claude-hooks.json','w').write('x')\"",
    "node -e \"require('fs').writeFileSync('.pi/workforce/claude-hooks.json','{}')\"",
    "printf x > .pi/workforce/claude-hooks.last-good.json",
  ];
  for (const command of protectedCommands) {
    assert.match(isProtectedBashWrite(command) ?? "", /protected/, command);
  }
  assert.equal(isProtectedBashWrite("cat .pi/workforce/claude-hooks.json"), undefined);

  const h = harness(project, { withGuards: true });
  for (const [toolName, input] of [
    ["write", { path: ".pi/workforce/claude-hooks.json", content: "{}" }],
    ["edit", { path: ".pi/workforce/claude-hooks.json", edits: [{ oldText: "a", newText: "b" }] }],
    ["bash", { command: "printf x > .pi/workforce/claude-hooks.json" }],
    ["bash", { command: "chmod 600 .pi/workforce/claude-hooks.json" }],
    ["write", { path: ".pi/workforce/claude-hooks.last-good.json", content: "{}" }],
  ] as const) {
    const result = await h.emit("tool_call", { toolName, toolCallId: "c-protect", input });
    assert.equal(result?.block, true, `${toolName} ${JSON.stringify(input)}`);
    assert.match(result?.reason ?? "", /P03_GUARD_PROTECTED_WRITE/);
  }
  const codemodeNested = await h.emit("tool_call", {
    toolName: "write", toolCallId: "outer/1", parentToolCallId: "outer",
    input: { path: ".pi/workforce/claude-hooks.json", content: "{}" },
  });
  assert.equal(codemodeNested?.block, true);
  const read = await h.emit("tool_call", {
    toolName: "read", toolCallId: "c-read-manifest", input: { path: ".pi/workforce/claude-hooks.json" },
  });
  assert.equal(read, undefined);
  assert.equal(existsSync(manifest), true);
  assert.equal(readFileSync(manifest, "utf8").includes("version"), true);
});
