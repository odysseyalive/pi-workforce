import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssue } from "../pwf/plugin/issues.ts";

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

function withIsolatedHost(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR"]) saved.set(key, process.env[key]);

  const root = mkdtempSync(join(tmpdir(), "pwf-delegation-guidance-"));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  for (const [name, description] of [
    ["researcher", "read broadly and report findings"],
    ["tester", "run tests and report results"],
    ["reviewer", "review changes and report issues"],
  ]) {
    writeFileSync(join(project, ".pi", "agents", `${name}.md`),
      `---\nname: ${name}\ndescription: ${description}\ntools: [read]\nreadonly: true\nspawn: false\n---\n${description}\n`);
  }

  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });

  const session = "ses-delegation";
  createIssue(project, session, "Explain the jury end to end");
  return { project, agentDir, root, session };
}

async function createHost(t: any) {
  const { project, session } = withIsolatedHost(t);
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const pi = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(_name: string, _command: any) {},
    sendUserMessage: async () => {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi as any);
  const ctx = {
    cwd: project, hasUI: false, mode: "print",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  return {
    tools,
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

function assertDelegationGuidance(text: string): void {
  assert.match(text, /delegate/i);
  assert.match(text, /reading/i);
  assert.match(text, /research/i);
  assert.match(text, /test runs|tests/i);
  assert.match(text, /reviews?/i);
  assert.match(text, /researcher/i);
  assert.match(text, /tester/i);
  assert.match(text, /reviewer/i);
  assert.match(text, /main session/i);
  assert.match(text, /conclusions?/i);
  assert.match(text, /one message/i);
  assert.match(text, /parallel/i);
}

test("subagent tool description says when to delegate and to batch independent calls", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  const tool = host.tools.get("subagent");
  assert.ok(tool, "subagent tool registered");
  assertDelegationGuidance(tool.description);
});

test("workforce-org system section prepends delegation guidance before the handbook list", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  const sections: Record<string, string> = {};
  await host.emit("before_agent_start", { systemPromptOptions: { sections }, systemPrompt: "base" });
  const org = sections["workforce-org"];
  assert.ok(org, "workforce-org section rendered");
  assertDelegationGuidance(org);

  const firstBullet = org.search(/^- /m);
  assert.ok(firstBullet > 0, "agent list follows guidance");
  assertDelegationGuidance(org.slice(0, firstBullet));
  assert.match(org, /Available agents:/);
  assert.match(org, /^- researcher \(readonly,/m);
  assert.match(org, /^- tester \(readonly,/m);
  assert.match(org, /^- reviewer \(readonly,/m);
});
