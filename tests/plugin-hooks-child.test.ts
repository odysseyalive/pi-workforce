import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { default: workforce } = await import("../pwf/plugin/index.ts");
const { runChild } = await import("../pwf/plugin/subagent.ts");
const { storeHookDecision } = await import("../pwf/plugin/hook-approval.ts");
const { guardsOf, loadClaudeHooksManifest } = await import("../pwf/plugin/hooks.ts");
const { sha256 } = await import("../pwf/plugin/state.ts");

function isolated(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") || key.startsWith("WORKFORCE_") ||
        key === "PI_CODING_AGENT_DIR" || key === "PI_CODING_AGENT_SESSION_DIR" || key === "HOME" || key === "PATH") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") || key.startsWith("WORKFORCE_")) delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-hooks-child-"));
  const project = join(root, "project");
  const agent = join(root, "agent");
  const bin = join(root, "bin");
  for (const dir of [project, agent, bin]) mkdirSync(dir, { recursive: true });
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_BG = "off";
  process.env.PI_WORKFORCE_HEAVY = "off";
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, agent, bin };
}

function writeBlockingManifest(project: string) {
  const path = join(project, ".pi", "workforce", "claude-hooks.json");
  mkdirSync(dirname(path), { recursive: true });
  const text = JSON.stringify({
    version: 1, project: ".", hooks: [{
      id: "hook-block", dedupeKey: "block", event: "PreToolUse", matcher: "Bash",
      command: "printf 'child block' >&2; exit 2", args: [], env: {},
      timeoutSec: 5, async: false, onFailure: "report", carried: true,
    }], denyRules: [], unavailable: [],
  });
  writeFileSync(path, text);
  storeHookDecision(project, sha256(text), "yes", guardsOf(loadClaudeHooksManifest(project)));
}

function host(project: string, mode: "json" | "rpc" | "print", session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const hasUI = mode === "rpc";
  const ctx: any = {
    cwd: project, hasUI, mode,
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session, getSessionFile: () => join(project, `${session}.jsonl`) },
    ui: hasUI ? { notify() {}, setStatus() {}, setWidget() {}, select: async () => undefined, input: async () => undefined } : undefined,
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool() {}, registerCommand() {}, sendMessage() { return Promise.resolve(); },
    sendUserMessage: async () => {},
  };
  workforce(pi);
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
  };
}

test("child JSON, RPC and print hosts enforce PreToolUse hooks before the child early return", async (t) => {
  const { project } = isolated(t);
  writeBlockingManifest(project);
  process.env.PI_WORKFORCE_CHILD = "coder";
  process.env.PI_WORKFORCE_DEPTH = "1";
  for (const mode of ["json", "rpc", "print"] as const) {
    const h = host(project, mode, `ses-child-${mode}`);
    const result = await h.emit("tool_call", {
      toolName: "bash", toolCallId: `call-${mode}`, input: { command: "echo hi" },
    });
    assert.equal(result?.block, true, mode);
    assert.match(result?.reason ?? "", /child block/, mode);
  }
  delete process.env.PI_WORKFORCE_CHILD;
  delete process.env.PI_WORKFORCE_DEPTH;
});

test("codemode nested tool_call with parentToolCallId is blocked", async (t) => {
  const { project } = isolated(t);
  writeBlockingManifest(project);
  const h = host(project, "json", "ses-codemode");
  const outer = await h.emit("tool_call", {
    toolName: "codemode", toolCallId: "outer-1", input: { code: "await tools.bash('echo hi')" },
  });
  assert.equal(outer, undefined, "outer codemode itself is not a Bash tool");
  const inner = await h.emit("tool_call", {
    toolName: "bash", toolCallId: "outer-1/1", parentToolCallId: "outer-1",
    input: { command: "echo hi" },
  });
  assert.equal(inner?.block, true);
  assert.match(inner?.reason ?? "", /child block/);
});

test("runChild always loads the Workforce extension without PWF_PROVIDER_EXTENSION", async (t) => {
  const { root, project, agent, bin } = isolated(t);
  const argsFile = join(root, "argv.jsonl");
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    `fs.appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    `process.stdout.write(${JSON.stringify(JSON.stringify({ type: "session", id: "child-argv" }) + "\n")});`,
    `process.stdout.write(${JSON.stringify(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK" }] } }) + "\n")});`,
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
  const plugin = fileURLToPath(new URL("../pwf/plugin/index.ts", import.meta.url));
  process.env.PWF_WORKFORCE_EXTENSION = plugin;
  delete process.env.PWF_PROVIDER_EXTENSION;
  const worker = {
    name: "worker", description: "child", tools: ["read"], spawn: false, readonly: true,
    systemPrompt: "Work.", filePath: join(agent, "worker.md"),
  };
  const result = await runChild({
    cwd: project, agentDir: agent, model: "stub/model", thinking: "off",
    agent: worker, prompt: "do", spawnId: "spawn-hooks-child",
  });
  assert.equal(result.status, "completed");
  const argv = JSON.parse(readFileSync(argsFile, "utf8").trim());
  assert.ok(argv.includes("--no-extensions"));
  const firstExt = argv.indexOf("-e");
  assert.ok(firstExt >= 0);
  assert.equal(argv[firstExt + 1], plugin);
});
