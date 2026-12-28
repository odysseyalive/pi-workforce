/** The attacks of the security review of the carried hooks and deny rules, one test each. */
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerGuards } from "../pwf/plugin/guards.ts";
import { storeHookDecision } from "../pwf/plugin/hook-approval.ts";
import { registerClaudeHooks } from "../pwf/plugin/hooks.ts";
import { regexRefusal } from "../pwf/plugin/regex-cost.ts";
import { resetReportState } from "../pwf/plugin/report.ts";
import { registerClaudeSessionHooks } from "../pwf/plugin/session-hooks.ts";
import { sha256 } from "../pwf/plugin/state.ts";

const MANIFEST = join(".pi", "workforce", "claude-hooks.json");

function isolated(t: any): string {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(PI_WORKFORCE_|PWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pwf-attacks-")));
  const project = join(root, "project");
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  Object.assign(process.env, { HOME: join(root, "home"), PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_WORKFORCE_BG: "off", PI_WORKFORCE_HEAVY: "off" });
  mkdirSync(process.env.HOME!);
  resetReportState();
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  return project;
}

const hook = (command: string, over: any = {}) => ({
  id: `h-${sha256(command + JSON.stringify(over)).slice(0, 6)}`, event: "PreToolUse", matcher: "Bash", command, args: [], env: {},
  timeoutSec: 5, async: false, onFailure: "report", carried: true, scope: { kind: "project" }, ...over,
});
const deny = (raw: string) => ({ id: `d-${sha256(raw).slice(0, 6)}`, raw, carried: true });

function write(project: string, hooks: any[], denyRules: any[] = [], approve = true): void {
  const text = JSON.stringify({ version: 1, project: ".", hooks, denyRules, unavailable: [] });
  writeFileSync(join(project, MANIFEST), text);
  if (approve) storeHookDecision(project, sha256(text), "yes");
}

function host(cwd: string, over: any = {}) {
  const handlers = new Map<string, any[]>();
  const pi: any = {
    on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool() {}, registerCommand() {}, sendMessage: () => Promise.resolve(),
  };
  registerClaudeSessionHooks(pi, registerClaudeHooks(pi));
  registerGuards(pi);
  const notices: string[] = [];
  const questions: string[] = [];
  const ctx: any = {
    cwd, hasUI: true, mode: "tui",
    sessionManager: { getSessionId: () => "ses-1", getSessionFile: () => join(cwd, "s.jsonl"), getEntries: () => [] },
    ui: { notify(text: string) { notices.push(text); }, setStatus() {}, select: async (title: string) => { questions.push(title); return undefined; } },
    ...over,
  };
  const emit = async (name: string, event: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, ctx);
      if (value !== undefined) result = value;
      if (value?.block) return value;
    }
    return result;
  };
  return { ctx, notices, questions, emit,
    call: (toolName: string, input: any) => emit("tool_call", { type: "tool_call", toolName, toolCallId: "c", input }) };
}

test("6: a guard that compares with the project folder sees absolute paths", async (t) => {
  const project = isolated(t);
  mkdirSync(join(project, "protected"));
  const guard = join(project, "guard.sh");
  writeFileSync(guard, '#!/bin/bash\nf=$(sed -E \'s/.*"file_path":"([^"]*)".*/\\1/\')\ncase "$f" in "$CLAUDE_PROJECT_DIR"/protected/*) echo no >&2; exit 2;; esac\n');
  chmodSync(guard, 0o755);
  write(project, [hook("./guard.sh", { matcher: "Edit|Write|Read|MultiEdit" })]);
  const h = host(project);
  const edits = [{ oldText: "a", newText: "b" }];
  for (const path of ["protected/a.txt", "./protected/a.txt", "src/../protected/a.txt", join(project, "protected/a.txt"),
    `file://${join(project, "protected/a.txt")}`]) {
    for (const [tool, input] of [["write", { path, content: "x" }], ["read", { path }], ["edit", { path, edits }],
      ["edit", { path, edits: [...edits, ...edits] }]] as const) {
      assert.equal((await h.call(tool, input))?.block, true, `${tool} ${path}`);
    }
  }
  assert.equal(await h.call("write", { path: "src/a.txt", content: "x" }), undefined);
  // Pi opens "my key.txt" for a name with an odd space when only that file exists.
  writeFileSync(join(project, "protected", "my key.txt"), "x");
  assert.equal((await h.call("read", { path: "protected/my\u00A0key.txt" }))?.block, true);
});

test("7 and 10: a guard whose answer is cut or that is killed stops the call", async (t) => {
  const project = isolated(t);
  const denial = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"';
  for (const [command, expected] of [
    [`printf '%s' '${denial}'; head -c 1100000 /dev/zero | tr '\\0' x; printf '"}}'`, /more than 1 MiB/],
    ["kill -9 $$", /was killed/], ["kill -TERM $$", /was killed/], ["sh -c 'kill -SEGV $$'; exit $?", /was killed/],
  ] as const) {
    write(project, [hook(command)]);
    const result = await host(project).call("bash", { command: "echo hi" });
    assert.equal(result?.block, true, command.slice(0, 60));
    assert.match(result.reason, expected);
  }
  write(project, [hook("exit 141"), hook("exit 1")]);
  assert.equal(await host(project).call("bash", { command: "echo hi" }), undefined);
});

test("note: a session in a subfolder has the guards of its project", async (t) => {
  const project = isolated(t);
  const sub = join(project, "src", "deep");
  mkdirSync(sub, { recursive: true });
  write(project, [hook('pwd > "$CLAUDE_PROJECT_DIR/where"; exit 2')], [deny("Read(./.env)"), deny("Edit(/src/**)")]);
  const h = host(sub);
  assert.equal((await h.call("bash", { command: "echo hi" }))?.block, true);
  assert.equal(readFileSync(join(project, "where"), "utf8").trim(), project);
  for (const [tool, path, blocked] of [["read", "../../.env", true], ["read", ".env", true], ["edit", "a.ts", true],
    ["read", "a.ts", false]] as const) {
    assert.equal((await h.call(tool, { path, edits: [] }))?.block === true, blocked, `${tool} ${path}`);
  }
  // Not beyond the git root or the home folder.
  const nested = join(project, "vendor", "lib");
  mkdirSync(join(nested, ".git"), { recursive: true });
  assert.equal(await host(nested).call("bash", { command: "echo hi" }), undefined);
  process.env.HOME = join(project, "home");
  mkdirSync(join(process.env.HOME, "x"), { recursive: true });
  assert.equal(await host(join(process.env.HOME, "x")).call("bash", { command: "echo hi" }), undefined);
});

test("note: a hostile matcher or a huge list cannot hang the window", async (t) => {
  const project = isolated(t);
  const evil = ["(a+)+$", "(a|a)*b", "(.*)*x", "((a?)?)*b", "(?:(?:a{1000}){1000}){1000}", ".*.*.*.*.*x", "a?".repeat(40),
    "(a|b)".repeat(60), "(\\w*)\\1\\1\\1\\1", "a.*".repeat(400)];
  for (const matcher of evil) {
    assert.ok(matcher.length > 1000 || regexRefusal(matcher), matcher.slice(0, 40));
    write(project, [hook("exit 0", { matcher })]);
    const before = Date.now();
    const result = await host(project).call("bash", { command: "echo hi" });
    assert.ok(Date.now() - before < 1500, matcher.slice(0, 40));
    assert.match(result?.reason ?? "", /unusable.*pwf convert again/);
  }
  for (const matcher of ["mcp__.*__write.*", "^(?!mcp__).*", "^mcp__(github|gitlab)__(create|delete)_.*$", "mcp__.*__.*(delete|remove).*", "Edit|Write"]) {
    assert.equal(regexRefusal(matcher), undefined, matcher);
  }
  write(project, [hook("exit 2", { matcher: ".*x" })]);
  assert.equal((await host(project).call("mcp__a__" + "b".repeat(300), {}))?.block, true, "a name too long to match runs the hook");
  writeFileSync(join(project, MANIFEST), JSON.stringify({ version: 1, hooks: [], denyRules: [], pad: "x".repeat(1024 * 1024) }));
  assert.match((await host(project).call("bash", { command: "echo hi" }))?.reason ?? "", /larger than 1 MiB/);
  write(project, Array.from({ length: 1001 }, () => hook("exit 0")));
  assert.match((await host(project).call("bash", { command: "echo hi" }))?.reason ?? "", /more than 1000 hooks/);
});
