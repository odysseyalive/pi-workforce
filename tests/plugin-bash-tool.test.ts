import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";

const TYPEBOX_STUB = [
  "const mk = (kind) => (opts = {}) => ({ kind, ...opts });",
  "export const Type = {",
  "  Object: (properties) => ({ kind: 'object', properties }),",
  "  String: mk('string'),",
  "  Number: mk('number'),",
  "  Optional: (value) => ({ optional: true, ...value }),",
  "};",
].join("\n");
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

test("bash override adds an optional description parameter and delegates execution", async () => {
  const { buildBashTool, BASH_DESCRIPTION_GUIDANCE } = await import("../pwf/plugin/bash-tool.ts");
  const calls: any[] = [];
  const expected = { content: [{ type: "text", text: "ok" }], details: { exitCode: 0 } };
  const fake = (cwd: string) => ({
    name: "bash",
    label: "bash",
    inherited: true,
    renderCall() { return "call"; },
    renderResult() { return "result"; },
    execute(id: string, params: any, signal: any, onUpdate: any, ctx: any) {
      calls.push({ cwd, id, params, signal, onUpdate, ctx });
      return expected;
    },
  });
  const tool = buildBashTool(fake, "/first");
  assert.equal(tool.name, "bash");
  assert.equal(tool.inherited, true);
  assert.equal("renderCall" in tool, false, "built-in renderCall is inherited");
  assert.equal("renderResult" in tool, false, "built-in renderResult is inherited");
  assert.equal(tool.parameters.properties.command.kind, "string");
  assert.equal(tool.parameters.properties.timeout.kind, "number");
  assert.equal(tool.parameters.properties.description.kind, "string");
  assert.equal(tool.parameters.properties.description.optional, true);
  assert.ok(tool.promptGuidelines.includes(BASH_DESCRIPTION_GUIDANCE));
  assert.match(BASH_DESCRIPTION_GUIDANCE, /three to six plain words starting with a verb/);
  assert.match(BASH_DESCRIPTION_GUIDANCE, /no codes, ids, hashes, paths or flags/i);

  const result = await tool.execute("id-1", { command: "pwd", timeout: 5, description: "Show working directory" }, "sig", "cb", { cwd: "/second" });
  assert.deepEqual(result, expected);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, "/second", "execution delegates to createBashTool(ctx.cwd)");
  assert.equal(calls[0].params.command, "pwd");
  assert.equal(calls[0].params.timeout, 5);
  assert.equal("description" in calls[0].params, false, "description is not forwarded to the built-in bash tool");
});

test("bash override registration keeps built-in bash when the Pi module is unavailable", async () => {
  const { registerBashToolOverride } = await import("../pwf/plugin/bash-tool.ts");
  const tools: any[] = [];
  const pi = { registerTool(tool: any) { tools.push(tool); } };
  const registered = await registerBashToolOverride(pi, "/tmp/project");
  assert.equal(registered, false, "node tests have no Pi runtime module");
  assert.equal(tools.length, 0);
});

/** Pi in small: our bash tool, the whole extension or one part of it, and the events of one call. */
async function jurorHost(t: any, options: { override: boolean; juror?: boolean }) {
  const saved = { ...process.env };
  const root = mkdtempSync(join(tmpdir(), "pwf-juror-"));
  for (const key of Object.keys(process.env)) if (/^(PI_WORKFORCE_|PWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME: root, PI_CODING_AGENT_DIR: join(root, "agent"), PI_WORKFORCE_HEAVY: "off", PI_WORKFORCE_BG: "off" });
  if (options.juror !== false) process.env.PI_WORKFORCE_JUROR = "1";
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  const { buildBashTool } = await import("../pwf/plugin/bash-tool.ts");
  const builtIn = (cwd: string) => ({ name: "bash", promptGuidelines: [], async execute(_id: string, { command }: any) {
    return { content: [{ type: "text", text: execFileSync("bash", ["-c", command], { cwd, encoding: "utf8" }) }], details: {} };
  } });
  const tool: any = options.override ? buildBashTool(builtIn, root) : builtIn(root);
  const handlers = new Map<string, any[]>();
  const pi: any = {
    on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage: () => Promise.resolve(),
    getAllTools: () => [{ name: "bash", promptGuidelines: tool.promptGuidelines }], getActiveTools: () => ["bash", "read"],
  };
  const ctx: any = { cwd: root, hasUI: false, mode: "json", sessionManager: { getSessionId: () => "juror", getSessionFile: () => "", getEntries: () => [] } };
  const emit = async (name: string, event: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler({ type: name, ...event }, ctx);
      if (value?.block) return value;
      result = value ?? result;
    }
    return result;
  };
  /** As Pi does it: a blocked call becomes an error result and never reaches tool_result. */
  const call = async (command: string, id = "c1", toolName = "bash") => {
    const event = { toolName, toolCallId: id, input: { command } as any };
    const blocked = await emit("tool_call", event);
    const result = blocked?.block ? { content: [{ type: "text", text: blocked.reason }], details: {} }
      : await tool.execute(id, event.input, undefined, undefined, ctx);
    if (!blocked?.block) await emit("tool_result", { ...event, ...result, isError: false });
    await emit("tool_execution_end", { ...event, args: event.input, result, isError: Boolean(blocked?.block) });
    return { isError: Boolean(blocked?.block), result };
  };
  return { root, pi, emit, call };
}

test("a command a juror may not run gives an ordinary result and never runs", async (t) => {
  const { registerGuards } = await import("../pwf/plugin/guards.ts");
  const h = await jurorHost(t, { override: true });
  registerGuards(h.pi);
  for (const command of ["touch made.txt", "echo x > made.txt", "python3 -c \"open('made.txt','w')\"", "echo $(touch made.txt)", "git push"]) {
    const { isError, result } = await h.call(command);
    assert.equal(isError, false, command);
    assert.equal(result.details.status, "refused");
    assert.match(result.content[0].text, /^Not run, .*read-only commands such as cat, grep/s);
    assert.equal(existsSync(join(h.root, "made.txt")), false, command);
  }
  assert.equal((await h.call("echo fine")).result.content[0].text, "fine\n", "what a juror may run does run");
  assert.equal((await h.call("touch made.txt", "p", "powershell")).isError, true, "another tool keeps the block");
  assert.equal(existsSync(join(h.root, "made.txt")), false);
});

test("no program a juror's git command or the repository's config names is run", async (t) => {
  const { jurorGitSettings, registerGuards } = await import("../pwf/plugin/guards.ts");
  const h = await jurorHost(t, { override: true });
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: h.root, encoding: "utf8" });
  const marker = join(h.root, "ran");
  const prog = join(h.root, "prog");
  mkdirSync(join(h.root, "bin"));
  for (const path of [prog, join(h.root, "bin", "git")]) {
    writeFileSync(path, `#!/bin/sh\necho "$0" >> '${marker}'\ncat "$1" 2>/dev/null\n`, { mode: 0o755 });
  }
  git("init", "-q");
  writeFileSync(join(h.root, ".gitattributes"), "*.x diff=x\n*.y filter=y\n");
  for (const name of ["a.x", "a.y", "b"]) writeFileSync(join(h.root, name), "one\n");
  git("add", ".");
  git("-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "one");
  for (const name of ["a.x", "b"]) writeFileSync(join(h.root, name), "two\n");
  for (const key of ["diff.external", "diff.x.textconv", "diff.x.command", "core.fsmonitor", "filter.y.smudge"]) git("config", key, prog);
  git("status");
  assert.equal(existsSync(marker), true, "without the rule the config's program runs");
  rmSync(marker);
  Object.assign(process.env, jurorGitSettings(process.env));
  registerGuards(h.pi);
  const R = h.root;
  for (const command of [
    `GIT_EXTERNAL_DIFF=${prog} git diff`, `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=diff.external GIT_CONFIG_VALUE_0=${prog} git diff`,
    `GIT_TRACE=${marker} git log`, `PATH=${R}/bin git log`, `${R}/bin/git log`,
    `git grep -nO${prog} two`, `git grep --op=${prog} two`, `git grep --ope=${prog} two`,
    `git diff $'--output=${marker}'`, `git diff --{output=${marker},stat}`, `X=--output=${marker}; git diff $X`,
    `git diff \${X:---output=${marker}}`, "git cat-file --filters HEAD:a.y", "git cat-file --textconv HEAD:a.x",
  ]) {
    const { isError, result } = await h.call(command);
    assert.deepEqual([isError, result.details.status], [false, "refused"], command);
    assert.equal(existsSync(marker), false, command);
  }
  for (const [command, shown] of [
    ["git diff", /-one\n\+two/], ["git diff --stat", /2 files changed/], ["git log -p", /\+one/], ["git show HEAD:a.x", /^one\n$/],
    ["git blame a.x", /Not Committed Yet/], ["git status --short", /^ M a\.x\n M b\n/], ["git grep -n two", /b:1:two/],
  ] as Array<[string, RegExp]>) {
    assert.match((await h.call(command)).result.content[0].text, shown, command);
    assert.equal(existsSync(marker), false, command);
  }
});

test("without our bash tool, and for everybody else, a refused command is still blocked", async (t) => {
  const { registerGuards } = await import("../pwf/plugin/guards.ts");
  const h = await jurorHost(t, { override: false });
  registerGuards(h.pi);
  const { isError, result } = await h.call("touch made.txt");
  assert.equal(isError, true);
  assert.match(result.content[0].text, /P03_JUROR_GUARD/);
  h.pi.getAllTools = () => { throw new Error("not ready"); };
  assert.equal((await h.call("touch made.txt")).isError, true);
  assert.equal(existsSync(join(h.root, "made.txt")), false);
  delete process.env.PI_WORKFORCE_JUROR;
  const other = await jurorHost(t, { override: true, juror: false });
  registerGuards(other.pi);
  assert.match((await other.call("echo x > .claude/settings.json")).result.content[0].text, /P03_GUARD_PROTECTED_WRITE/);
  assert.equal((await other.call("echo x > .claude/settings.json")).isError, true);
});
