// A peer pointer row is replaced with the shown message at the tool boundary.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAskFile, loadLatestWork } from "../pwf/plugin/issues.ts";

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

function isolated(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR"]) saved.set(key, process.env[key]);
  const root = mkdtempSync(join(tmpdir(), "pwf-peer-show-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(agent, { recursive: true });
  mkdirSync(project, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { project };
}

async function createHost(t: any, project: string, session: string) {
  const widgets: Array<{ name: string; value: any }> = [];
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const ctx = {
    cwd: project, hasUI: true, mode: "print",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {},
      setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus() {},
      select: async () => undefined, input: async () => undefined,
    },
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
    widgets,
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

test("agent-say show replaces the peer pointer row and refreshes the work list", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const session = "ses-peer-show";
  const host = await createHost(t, project, session);
  const lastWidget = () => host.widgets[host.widgets.length - 1]?.value?.join("\n") ?? "";
  const id = "20261227181600-1234";
  const envelope = "[agent-msg from=peer-dev 18:16Z] Long message, read it by running: " +
    "agent-say show " + id + ". If you answer, run the shell command: " +
    "agent-say --from pi peer-dev \"<your reply>\"";
  await host.emit("input", { source: "user", text: envelope });
  assert.match(lastWidget(), /Message from peer-dev, not read yet/);

  const command = "agent-say show " + id;
  await host.emit("tool_call", { toolCallId: "call-show", toolName: "bash", input: { command } });
  const output = "## [peer-dev -> pi 2026-12-27T18:16:00Z] #" + id + "\n" +
    "Inspect the fixture and report the result.\nSecond line.\n\n";
  await host.emit("tool_execution_end", {
    toolCallId: "call-show", toolName: "bash", isError: false,
    result: { content: [{ type: "text", text: output }], details: { exitCode: 0 } },
    durationMs: 1,
  });
  const work = loadLatestWork(project, session)!;
  assert.doesNotMatch(work.issue.ask ?? "", /not read yet/);
  assert.match(work.issue.ask ?? "", /^From peer-dev: Inspect the fixture/);
  assert.doesNotMatch(lastWidget(), /not read yet/, "live work list refreshed after show");
  assert.match(lastWidget(), /From peer-dev: Inspect the fixture/);
  assert.match(loadAskFile(project, session, work.issue.id).prompt, /^From peer-dev: Inspect/);

  await host.emit("tool_call", { toolCallId: "call-failed", toolName: "bash", input: { command } });
  await host.emit("tool_execution_end", {
    toolCallId: "call-failed", toolName: "bash", isError: true,
    result: { content: [{ type: "text", text: "agent-say: no message " + id + " in the mailbox" }],
      details: { exitCode: 1 } },
    durationMs: 1,
  });
  assert.equal(loadLatestWork(project, session)!.issue.ask, work.issue.ask,
    "failed show leaves the row as it is");
});
