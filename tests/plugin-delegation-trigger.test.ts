import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

async function createHost(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR"]) saved.set(key, process.env[key]);
  const root = mkdtempSync(join(tmpdir(), "pwf-delegation-trigger-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(agent, { recursive: true });
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  for (const [name, description] of [
    ["reviewer", "review code"], ["researcher", "research code"],
  ]) {
    writeFileSync(join(project, ".pi", "agents", `${name}.md`),
      `---\nname: ${name}\ndescription: ${description}\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n`);
  }
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const ctx = {
    cwd: project, hasUI: false, mode: "print",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => "ses-delegation" },
    ui: { notify() {}, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const pi = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(_tool: any) {},
    registerCommand(_name: string, _command: any) {},
    sendUserMessage: async () => {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi as any);
  return {
    ctx,
    async emit(name: string, event: any) {
      let result: any;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
    async start(text: string): Promise<Record<string, any>> {
      await this.emit("input", { source: "user", text });
      const sections: Record<string, any> = {};
      await this.emit("before_agent_start", { systemPromptOptions: { sections }, systemPrompt: "base" });
      return sections;
    },
  };
}

test("review, bug-check, research and explain asks get a per-turn delegation line", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  for (const [text, agent] of [
    ["Review pwf/bin/wf-heavy and pwf/bin/wf-agents for bugs.", "reviewer"],
    ["Check pwf/plugin/limits.ts and subagent.ts for bugs and give me a prioritised list.", "reviewer"],
    ["Research how the heavy queue works across the repo.", "researcher"],
    ["Explain how the jury mechanism works end to end; cite file and line.", "researcher"],
  ]) {
    const sections = await host.start(text);
    assert.match(String(sections["workforce-delegation"]), new RegExp(agent), text);
    assert.match(String(sections["workforce-delegation"]), /before reading files/i);
    assert.match(String(sections["workforce-delegation"]), /subagent tool/i);
    assert.match(String(sections["workforce-delegation"]), /trust the agent's findings/i);
    assert.match(String(sections["workforce-delegation"]), /spot-check at most one or two/i);
  }
  const plain = await host.start("Fix the typo in README.md.");
  assert.equal(plain["workforce-delegation"], undefined);
  const explicit = await host.start("Call the subagent tool for this review.");
  assert.equal(explicit["workforce-delegation"], undefined);
});

test("reminder repeats every 15 bash/read/edit calls and a subagent suppresses it", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  await host.start("Review this code for bugs.");
  const call = (toolName: string) => host.emit("tool_result", {
    toolName, toolCallId: "call-" + Math.random(), content: [{ type: "text", text: "ok" }],
  });
  const names = ["read", "bash", "edit"];
  for (let i = 0; i < 14; i += 1) assert.equal(await call(names[i % names.length]), undefined);
  const fifteenth = await call("bash");
  assert.match(JSON.stringify(fifteenth ?? {}), /\[workforce delegation\]/);
  assert.match(JSON.stringify(fifteenth ?? {}), /15 tool calls/);
  for (let i = 0; i < 14; i += 1) assert.equal(await call(names[i % names.length]), undefined);
  const thirtieth = await call("edit");
  assert.match(JSON.stringify(thirtieth ?? {}), /30 tool calls/);

  await call("subagent");
  for (let i = 0; i < 20; i += 1) assert.equal(await call("read"), undefined,
    "a subagent call suppresses reminders for the work item");

  await host.start("Explain how the jury works end to end.");
  for (let i = 0; i < 14; i += 1) assert.equal(await call("bash"), undefined);
  const fresh = await call("read");
  assert.match(JSON.stringify(fresh ?? {}), /15 tool calls/);
});
