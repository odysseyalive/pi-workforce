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
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "WORKFORCE_BG_DIR"]) saved.set(key, process.env[key]);

  const root = mkdtempSync(join(tmpdir(), "pwf-delegation-guidance-"));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.WORKFORCE_BG_DIR = join(root, "bg");

  for (const [name, description] of [
    ["coder", "implement or repair code"],
    ["tester", "run tests and report results"],
    ["writer", "draft or revise prose"],
    ["designer", "design interface and layout"],
    ["researcher", "read broadly and report findings"],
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
  assert.match(text, /code[^.\n]*\bcoder\b/i);
  assert.match(text, /tests?[^.\n]*\btester\b/i);
  assert.match(text, /prose[^.\n]*\bwriter\b/i);
  assert.match(text, /visuals?[^.\n]*\bdesigner\b/i);
  assert.match(text, /reading[^.\n]*\bresearcher\b/i);
  assert.match(text, /research[^.\n]*\bresearcher\b/i);
  assert.match(text, /reviews?[^.\n]*\breviewer\b/i);
  assert.match(text, /\bcoder\b/i);
  assert.match(text, /\btester\b/i);
  assert.match(text, /\bwriter\b/i);
  assert.match(text, /\bdesigner\b/i);
  assert.match(text, /\bresearcher\b/i);
  assert.match(text, /\breviewer\b/i);
  assert.match(text, /main session/i);
  assert.match(text, /looking at one to three named files stays in the main session/i);
  assert.match(text, /code work is still delegated/i);
  assert.match(text, /plans/i);
  assert.match(text, /hands off/i);
  assert.match(text, /checks/i);
  assert.match(text, /answers/i);
  assert.match(text, /conclusions?/i);
  assert.match(text, /one role in one part of the project [^.]*go to one subagent in one call, also across files/i);
  assert.match(text, /different parts in one message/i);
  assert.match(text, /parallel/i);
  assert.match(text, /do not check/i);
  assert.match(text, /check a subagent result once, after it has arrived/i);
  assert.match(text, /while it is still running[^.\n]*do not repeat its checks/i);
  assert.match(text, /do not poll/i);
  assert.match(text, /polling/i);
  assert.match(text, /sleep/i);
  assert.match(text, /time\.sleep/);
  assert.match(text, /python3 -c[^)]*time\.sleep/i);
  assert.match(text, /pgrep/i);
  assert.match(text, /session files?/i);
  assert.match(text, /result arrives by itself/i);
  assert.match(text, /other work or end your turn/i);
}

test("delegation guidance tells main not to poll background agents", { concurrency: false }, async () => {
  const { DELEGATION_GUIDANCE } = await import("../pwf/plugin/subagent.ts");
  assert.match(DELEGATION_GUIDANCE, /do not check on (?:it|a background subagent)/i);
  assert.match(DELEGATION_GUIDANCE, /no polling, sleep, pgrep, or reading/i);
  assert.match(DELEGATION_GUIDANCE, /Python time\.sleep/i);
  assert.match(DELEGATION_GUIDANCE, /python3 -c 'import time; time\.sleep\(\.\.\.\)'/i);
  assert.match(DELEGATION_GUIDANCE, /session files?/i);
  assert.match(DELEGATION_GUIDANCE, /result arrives by itself/i);
  assert.match(DELEGATION_GUIDANCE, /other work or end your turn/i);
  assert.match(DELEGATION_GUIDANCE, /looking at one to three named files stays in the main session/i);
  assert.match(DELEGATION_GUIDANCE, /code[^.\n]*\bcoder\b/i);
  assert.match(DELEGATION_GUIDANCE, /code work is still delegated/i);
  assert.match(DELEGATION_GUIDANCE, /check a subagent result once, after it has arrived/i);
  assert.match(DELEGATION_GUIDANCE, /while it is still running[^.\n]*do not repeat its checks/i);
  assert.match(DELEGATION_GUIDANCE, /do not poll/i);
});

test("background agent guidance checks the result once after arrival without polling", { concurrency: false }, async () => {
  const { BACKGROUND_AGENT_GUIDANCE } = await import("../pwf/plugin/subagent.ts");
  assert.match(BACKGROUND_AGENT_GUIDANCE, /do not check on this subagent while it is still running/i);
  assert.match(BACKGROUND_AGENT_GUIDANCE, /no polling, sleep, pgrep, or reading its session files/i);
  assert.match(BACKGROUND_AGENT_GUIDANCE, /Python time\.sleep/i);
  assert.match(BACKGROUND_AGENT_GUIDANCE, /python3 -c 'import time; time\.sleep\(\.\.\.\)'/i);
  assert.match(BACKGROUND_AGENT_GUIDANCE, /result arrives by itself/i);
  assert.match(BACKGROUND_AGENT_GUIDANCE, /check its result once, after it has arrived/i);
  assert.match(BACKGROUND_AGENT_GUIDANCE, /while it is still running[^.\n]*do not repeat its checks/i);
  assert.match(BACKGROUND_AGENT_GUIDANCE, /do not poll/i);
  assert.match(BACKGROUND_AGENT_GUIDANCE, /other work or end your turn/i);
});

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
  for (const name of ["coder", "tester", "writer", "designer", "researcher", "reviewer"]) {
    assert.match(org, new RegExp(`^- ${name} \\(readonly,`, "m"), name);
  }
});
