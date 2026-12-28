import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateClaudeDenyRules, parseClaudeDenyRule, validateManifestDenyRules } from "../pwf/plugin/deny-rules.ts";
import { guardsOf, loadClaudeHooksManifest, registerClaudeHooks } from "../pwf/plugin/hooks.ts";
import { storeHookDecision } from "../pwf/plugin/hook-approval.ts";
import { sha256 } from "../pwf/plugin/state.ts";
import { registerGuards } from "../pwf/plugin/guards.ts";

function isolated(t: any): string {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") || key.startsWith("WORKFORCE_") || key === "PI_CODING_AGENT_DIR") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") || key.startsWith("WORKFORCE_")) delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-hooks-deny-"));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    delete process.env.PI_CODING_AGENT_DIR;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

let ruleSequence = 0;
function rule(raw: string, overrides: Record<string, any> = {}) {
  ruleSequence += 1;
  return {
    id: `deny-test-${ruleSequence}`,
    source: ".claude/settings.json",
    raw,
    parsed: parseClaudeDenyRule(raw),
    carried: true,
    ...overrides,
  };
}

function evaluate(rules: any[], toolName: string, input: any, cwd: string) {
  return evaluateClaudeDenyRules({ version: 1, hooks: [], denyRules: rules }, { toolName, input, cwd });
}

test("deny rule parser is strict and maps supported Claude forms", () => {
  assert.deepEqual(parseClaudeDenyRule("Bash(git clean:*)"),
    { tool: "bash", kind: "bash-prefix", pattern: "git clean", match: "prefix" });
  assert.deepEqual(parseClaudeDenyRule("Bash(git reset --hard:*)"),
    { tool: "bash", kind: "bash-prefix", pattern: "git reset --hard", match: "prefix" });
  assert.deepEqual(parseClaudeDenyRule("Bash(rm -rf:*)"),
    { tool: "bash", kind: "bash-prefix", pattern: "rm -rf", match: "prefix" });
  assert.deepEqual(parseClaudeDenyRule("Bash(ls)"),
    { tool: "bash", kind: "bash-prefix", pattern: "ls", match: "exact" });
  assert.deepEqual(parseClaudeDenyRule("Bash(*deploy*)"),
    { tool: "bash", kind: "bash-glob", pattern: "*deploy*", match: "glob" });
  assert.deepEqual(parseClaudeDenyRule("Edit(secrets/**)"),
    { tool: "edit", kind: "path-glob", pattern: "secrets/**", match: "glob" });
  assert.deepEqual(parseClaudeDenyRule("Write(secrets/**)"),
    { tool: "write", kind: "path-glob", pattern: "secrets/**", match: "glob" });
  assert.deepEqual(parseClaudeDenyRule("Read(./private/**)"),
    { tool: "read", kind: "path-glob", pattern: "./private/**", match: "glob" });
  assert.deepEqual(parseClaudeDenyRule("mcp__shop__query"),
    { tool: "mcp__shop__query", kind: "mcp-exact", pattern: "mcp__shop__query", match: "exact" });
  assert.deepEqual(parseClaudeDenyRule("Bash"),
    { tool: "bash", kind: "tool", pattern: "Bash", match: "exact" });
  assert.throws(() => parseClaudeDenyRule(42), /not a string/);
  assert.throws(() => parseClaudeDenyRule(""), /empty/);
  assert.throws(() => parseClaudeDenyRule("Bash(git push:*"), /not recognized/);
  assert.throws(() => parseClaudeDenyRule("WebFetch(domain:example.test)"), /not supported/);
  assert.throws(() => parseClaudeDenyRule("Frobnicate(x)"), /not supported/);
  assert.throws(() => parseClaudeDenyRule("Bash()"), /empty pattern/);
});

test("deny rules evaluate Bash prefix, exact and glob against parsed invocations", (t) => {
  const cwd = isolated(t);
  const clean = evaluate([rule("Bash(git clean:*)")], "bash", { command: "git clean -fdx" }, cwd);
  assert.equal(clean?.denied, true);
  assert.match(clean?.reason ?? "", /Bash\(git clean:\*\)/);
  assert.equal(evaluate([rule("Bash(git clean:*)")], "bash", { command: "git clean" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Bash(git clean:*)")], "bash", { command: "git cleaner" }, cwd), undefined);
  assert.equal(evaluate([rule("Bash(git clean:*)")], "bash", { command: "echo git clean" }, cwd), undefined);
  assert.equal(evaluate([rule("Bash(git clean:*)")], "bash", { command: "cd x && git clean -fd" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Bash(git clean:*)")], "bash", { command: "FOO=1 git clean -fd" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Bash(git clean:*)")], "bash", { command: "bash -c 'git clean -fd'" }, cwd)?.denied, true);

  assert.equal(evaluate([rule("Bash(git reset --hard:*)")], "bash", { command: "git reset --hard HEAD" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Bash(rm -rf:*)")], "bash", { command: "rm -rf build" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Bash(rm -rf:*)")], "bash", { command: "rm -f build" }, cwd), undefined);

  assert.equal(evaluate([rule("Bash(ls)")], "bash", { command: "ls" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Bash(ls)")], "bash", { command: "ls -la" }, cwd), undefined);
  assert.equal(evaluate([rule("Bash(ls)")], "bash", { command: "echo ls" }, cwd), undefined);

  assert.equal(evaluate([rule("Bash(*deploy*)")], "bash", { command: "npm run deploy --prod" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Bash(*deploy*)")], "bash", { command: "echo ok" }, cwd), undefined);
  assert.equal(evaluate([rule("Bash(git clean:*)")], "read", { path: "a.txt" }, cwd), undefined);
});

test("deny rules evaluate path globs, MultiEdit, MCP and bare tools", (t) => {
  const cwd = isolated(t);
  assert.equal(evaluate([rule("Edit(secrets/**)")], "edit", { path: "secrets/a.txt" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Edit(secrets/**)")], "edit", { path: "./secrets/sub/b.txt" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Edit(secrets/**)")], "edit", { path: "src/a.txt" }, cwd), undefined);
  assert.equal(evaluate([rule("Edit(secrets/**)")], "edit",
    { path: "secrets/a.txt", edits: [{ oldText: "a", newText: "b" }] }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Write(secrets/**)")], "write", { path: "secrets/new.txt", content: "x" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Write(secrets/**)")], "write", { path: "src/new.txt", content: "x" }, cwd), undefined);
  assert.equal(evaluate([rule("Read(./private/**)")], "read", { path: "private/key.txt" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Read(./private/**)")], "read", { path: "public/key.txt" }, cwd), undefined);

  // Claude Code applies Edit rules to every tool that edits files, Read rules to Edit and Write too.
  for (const [raw, tool, denied] of [
    ["Edit(secrets/**)", "write", true], ["Edit(secrets/**)", "read", undefined],
    ["Read(secrets/**)", "edit", true], ["Read(secrets/**)", "write", true],
    ["Write(secrets/**)", "edit", undefined],
    ["Edit(/secrets/**)", "edit", true], ["Read(/secrets/key.txt)", "read", true],
  ] as const) {
    assert.equal(evaluate([rule(raw)], tool, { path: "secrets/key.txt", content: "x" }, cwd)?.denied, denied, `${raw} ${tool}`);
  }
  assert.equal(evaluate([rule("mcp__shop__query")], "mcp__shop__query", { q: "x" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("mcp__shop__query")], "mcp_shop_query", { q: "x" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("mcp__shop__query")], "mcp__shop__query2", { q: "x" }, cwd), undefined);
  assert.equal(evaluate([rule("mcp__my-shop__get-item")], "mcp__my_shop__get_item", {}, cwd)?.denied, true,
    "Pi writes - as _ in MCP names");
  assert.equal(evaluate([rule("mcp__my-shop__get-item")], "mcp__my_shop__get_items", {}, cwd), undefined);

  assert.equal(evaluate([rule("Bash")], "bash", { command: "ls" }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Bash")], "read", { path: "a" }, cwd), undefined);
  assert.equal(evaluate([rule("Edit")], "edit", { path: "a", edits: [] }, cwd)?.denied, true);
  assert.equal(evaluate([rule("Edit")], "write", { path: "a", content: "x" }, cwd), undefined);
});

test("a path deny rule blocks only the paths it names, however they are written", (t) => {
  const root = isolated(t);
  const cwd = join(root, "project");
  const outside = join(root, "outside");
  const savedHome = process.env.HOME;
  t.after(() => { process.env.HOME = savedHome; });
  process.env.HOME = join(root, "home");
  for (const dir of [join(cwd, "secrets"), join(cwd, "src/secrets"), outside, join(process.env.HOME, ".ssh")]) mkdirSync(dir, { recursive: true });
  for (const file of [join(cwd, ".env"), join(cwd, "secrets/key.txt"), join(outside, "note.txt")]) writeFileSync(file, "x");
  symlinkSync(join(cwd, ".env"), join(cwd, "harmless.txt"));
  symlinkSync(join(cwd, "secrets"), join(outside, "back"));
  symlinkSync(join(cwd, "secrets/not-there-yet.txt"), join(cwd, "dangling.txt"));
  symlinkSync(outside, join(cwd, "linked-out"));
  symlinkSync(cwd, join(outside, "project-link"));
  const blocks = (raw: string, tool: string, path: string, from = cwd) =>
    evaluate([rule(raw)], tool, { path, content: "x" }, from)?.denied === true;
  const cases: Array<[string, string, string, boolean]> = [
    // Outside the project a project rule says nothing.
    ["Read(./.env)", "read", "/tmp/other.txt", false], ["Read(./.env)", "read", join(outside, ".env"), false],
    ["Read(./.env)", "read", "~/.pi/agent/skills/x/SKILL.md", false], ["Edit(src/**)", "edit", "../outside/src/a.ts", false],
    ["Edit(**)", "write", join(outside, "note.txt"), false], ["Edit(secrets/**)", "edit", "linked-out/note.txt", false],
    // The same file under another name.
    ["Read(./.env)", "read", ".env", true], ["Read(./.env)", "read", "src/../.env", true],
    ["Read(./.env)", "read", join(cwd, ".env"), true], ["Read(./.env)", "read", `file://${join(cwd, ".env")}`, true],
    ["Read(./.env)", "read", "harmless.txt", true], ["Read(./.env)", "write", "harmless.txt", true],
    ["Read(secrets/**)", "read", "../outside/back/key.txt", true], ["Read(secrets/**)", "read", join(outside, "back/key.txt"), true],
    ["Edit(secrets/**)", "write", "dangling.txt", true], ["Edit(linked-out/**)", "edit", "linked-out/note.txt", true],
    // ~/ and // rules name files anywhere, and nothing else.
    ["Read(~/.ssh/**)", "read", "~/.ssh/id", true], ["Read(~/.ssh/**)", "read", join(process.env.HOME!, ".ssh/id"), true],
    ["Read(~/.ssh/**)", "read", ".ssh/id", false], [`Read(/${outside}/**)`, "read", "../outside/note.txt", true],
    [`Read(/${outside}/**)`, "read", "linked-out/note.txt", true], [`Read(/${outside}/**)`, "read", ".env", false],
    ["Read(//**/.env)", "read", join(outside, ".env"), true], ["Read(../outside/**)", "read", "../outside/note.txt", true],
    // A bare name or one folder counts at any depth, a leading slash only at the top.
    ["Read(.env)", "read", "src/.env", true], ["Read(secrets/**)", "read", "src/secrets/a", true],
    ["Read(/secrets/**)", "read", "src/secrets/a", false], ["Read(secrets)", "read", "secrets/key.txt", true],
    ["Read(*.pem)", "read", "certs/a.pem", true], ["Read(a/*.pem)", "read", "b/a/x.pem", false],
  ];
  for (const [raw, tool, path, expected] of cases) assert.equal(blocks(raw, tool, path), expected, `${raw} ${tool} ${path}`);
  assert.equal(blocks("Read(./.env)", "read", join(cwd, ".env"), join(outside, "project-link")), true, "the project opened through a link");
  assert.equal(evaluate([rule("Write(secrets/**)")], "write", { content: "x" }, cwd), undefined, "no path, nothing named");
});

test("unknown or malformed deny rules fail closed and name the rule", (t) => {
  const cwd = isolated(t);
  const unknown = evaluate([{ id: "deny-bad", raw: "Frobnicate(x)", carried: true }], "bash", { command: "echo ok" }, cwd);
  assert.equal(unknown?.denied, true);
  assert.equal(unknown?.failClosed, true);
  assert.match(unknown?.reason ?? "", /deny-bad/);
  assert.match(unknown?.reason ?? "", /pwf convert again/);

  const nonString = evaluate([{ id: "deny-num", raw: 42, carried: true }], "read", { path: "a" }, cwd);
  assert.equal(nonString?.denied, true);
  assert.match(nonString?.reason ?? "", /deny-num/);

  const badParsed = evaluate([{
    id: "deny-parsed", raw: "Bash(git clean:*)", carried: true,
    parsed: { tool: "bash", kind: "mystery", pattern: "git clean", match: "prefix" },
  }], "bash", { command: "echo ok" }, cwd);
  assert.equal(badParsed?.denied, true);
  assert.match(badParsed?.reason ?? "", /deny-parsed/);

  const mismatched = evaluate([{
    id: "deny-mismatch", raw: "Bash(git clean:*)", carried: true,
    parsed: { tool: "bash", kind: "bash-prefix", pattern: "other", match: "prefix" },
  }], "bash", { command: "echo ok" }, cwd);
  assert.equal(mismatched?.denied, true);
  assert.match(mismatched?.reason ?? "", /deny-mismatch/);

  const malformedManifest = evaluateClaudeDenyRules({ version: 1, hooks: [], denyRules: "not-a-list" }, {
    toolName: "read", input: { path: "a" }, cwd,
  });
  assert.equal(malformedManifest?.denied, true);
  assert.equal(malformedManifest?.failClosed, true);

  const skipped = evaluate([{
    id: "deny-skip", raw: "WebFetch(domain:example.test)", carried: false,
    parsed: { tool: "webfetch", kind: "unknown", pattern: "domain:example.test", match: "unreadable" },
    notProtectedInPi: "deny rule for tool WebFetch is not supported in Pi",
  }], "read", { path: "a" }, cwd);
  assert.equal(skipped, undefined, "explicitly non-carried rules stay listed but do not block");

  assert.throws(() => validateManifestDenyRules({
    denyRules: [{ id: "deny-noreason", raw: "Bash", carried: false }],
  }), /no NOT PROTECTED reason/);
});

test("tool_call integration enforces deny rules with precedence over guards and manifests", async (t) => {
  const cwd = isolated(t);
  const project = join(cwd, "project");
  mkdirSync(join(project, ".pi", "workforce"), { recursive: true });
  const manifestPath = join(project, ".pi", "workforce", "claude-hooks.json");
  const allowHook = {
    id: "hook-allow", dedupeKey: "allow-key", event: "PreToolUse", matcher: "Bash",
    command: "printf '%s' '{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"allow\"}}'",
    args: [], env: {}, timeoutSec: 5, async: false, onFailure: "report", carried: true,
  };
  const denyHook = {
    id: "hook-deny", dedupeKey: "deny-key", event: "PreToolUse", matcher: "Bash",
    command: "printf 'hook stop' >&2; exit 2",
    args: [], env: {}, timeoutSec: 5, async: false, onFailure: "report", carried: true,
  };
  const denyRules = [
    rule("Bash(git clean:*)"), rule("Bash(git reset --hard:*)"), rule("Bash(rm -rf:*)"),
    rule("Edit(secrets/**)"), rule("Write(secrets/**)"), rule("Read(./private/**)"),
    rule("mcp__shop__query"), rule("Bash"),
  ];
  const ctx = { cwd: project, hasUI: false, sessionManager: { getSessionId: () => "ses-deny" } };

  function makeRuntime(hooks: any[], rulesForRuntime: any[] = denyRules) {
    const text = JSON.stringify({ version: 1, project: ".", hooks, denyRules: rulesForRuntime, unavailable: [] });
    writeFileSync(manifestPath, text);
    storeHookDecision(project, sha256(text), "yes", guardsOf(loadClaudeHooksManifest(project)));
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const pi: any = {
      on(name: string, handler: any) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
      sendMessage() { return Promise.resolve(); },
    };
    registerClaudeHooks(pi);
    registerGuards(pi);
    return async (toolName: string, input: any, extra: any = {}) => {
      let result: any;
      for (const handler of handlers.get("tool_call") ?? []) {
        const value = await handler({ toolName, toolCallId: "call-deny", input, ...extra }, ctx);
        if (value !== undefined) result = value;
        if (value?.block) break; // as Pi does
      }
      return result;
    };
  }

  const denyRuntime = makeRuntime([]);
  for (const [toolName, input] of [
    ["bash", { command: "git clean -fd" }],
    ["bash", { command: "git reset --hard HEAD" }],
    ["bash", { command: "rm -rf tmp" }],
    ["edit", { path: "secrets/a.txt", edits: [{ oldText: "a", newText: "b" }] }],
    ["write", { path: "secrets/a.txt", content: "x" }],
    ["read", { path: "private/a.txt" }],
    ["mcp__shop__query", { q: "x" }],
    ["bash", { command: "echo hi" }],
  ] as const) {
    const result = await denyRuntime(toolName as string, input as any);
    assert.equal(result?.block, true, `${toolName} ${JSON.stringify(input)}`);
    assert.match(result?.reason ?? "", /Claude deny rule/);
  }
  assert.equal(await denyRuntime("read", { path: "public/a.txt" }), undefined);

  // Hook deny wins over Pi guards and hook allows.
  const denyHookRuntime = makeRuntime([allowHook, denyHook], []);
  const both = await denyHookRuntime("bash", { command: "echo hi" });
  assert.equal(both?.block, true);
  assert.match(both?.reason ?? "", /hook stop/);

  // Hook allow never lifts a Pi guard: protected write still blocks.
  const allowRuntime = makeRuntime([allowHook], []);
  const guard = await allowRuntime("bash", { command: "printf x > .pi/workforce/installed.tsv" });
  assert.equal(guard?.block, true);
  assert.match(guard?.reason ?? "", /P03_GUARD_PROTECTED_WRITE/);

  // Malformed carried rule fails closed with the repair sentence on any call.
  const badRules = [{ id: "deny-bad", raw: "Frobnicate(x)", carried: true }];
  const badRuntime = makeRuntime([], badRules);
  const bad = await badRuntime("read", { path: "public/a.txt" });
  assert.equal(bad?.block, true);
  assert.match(bad?.reason ?? "", /deny-bad/);
  assert.match(bad?.reason ?? "", /pwf convert again/);
  assert.ok(readFileSync(manifestPath, "utf8").includes("Frobnicate"));
});
