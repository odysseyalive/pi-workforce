// L2: this session's own tracked background script counts as busy like a live agent:
// no passed-row safety-net hand-out while it runs, no tries bump, and a background
// result clears passed so the row wakes as workable.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIssue, loadLatestWork } from "../pwf/plugin/issues.ts";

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
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION" ||
        key === "WORKFORCE_SUBAGENTS_DIR" || key === "WORKFORCE_BG_DIR") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-bg-passed-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const bg = join(root, "bg");
  for (const directory of [home, agent, project, subagents, bg]) mkdirSync(directory, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bg };
}

async function waitFor(check: () => boolean, timeoutMs = 5000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function installBackgroundSidecar(project: string): void {
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  const sidecar = join(bin, "wf-bg-watch");
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-bg-watch"), sidecar);
  chmodSync(sidecar, 0o755);
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const widgets: Array<{ name: string; value: any }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {},
      setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus(name: string, value: any) { statuses.push({ name, value }); },
      select: async () => undefined, input: async () => undefined,
    },
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
    sendMessage(message: any, options?: any) { messages.push({ message, options }); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, messages, widgets, statuses, handlers,
    async emit(name: string, event: any) {
      let result: any;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
    async shutdown() {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    },
  };
}

function turnEnd(text: string): any {
  return {
    message: { role: "assistant", content: [{ type: "text", text }] },
    entries: [], toolResults: [],
  };
}

function customEntries(result: any, event: any): any[] {
  const entries = result?.entries ?? event?.entries ?? [];
  return entries.filter((entry: any) => entry?.type === "custom_message");
}

function asksPath(project: string, session: string, issueId: string): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

async function writeChecklist(host: any, project: string, session: string, issueId: string,
  rows: Array<Record<string, unknown>>, toolCallId: string): Promise<void> {
  const path = asksPath(project, session, issueId);
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = rows;
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  await host.emit("tool_execution_end", {
    toolName: "write", toolCallId, isError: false,
    args: { path, file_path: path }, result: {},
  });
}

const ROW = "Run the long analysis script and report its result";

async function armWorkTurn(host: any, project: string, session: string): Promise<string> {
  await host.emit("input", { source: "interactive", text: "Run the analysis script." });
  const issueId = loadLatestWork(project, session)!.issue.id;
  await writeChecklist(host, project, session, issueId,
    [{ ask: ROW, status: "open" }], "c-open");
  const planEvent = turnEnd("Plan the analysis row.");
  const plan = await host.emit("turn_end", planEvent);
  assert.equal(plan?.continue, true);
  assert.match(customEntries(plan, planEvent)
    .find((entry: any) => entry.customType === "workforce-loop")?.content ?? "",
    /PLAN THIS ASK AND DO NOT WORK IT YET/);
  const workEvent = turnEnd("Doing the analysis row.");
  const work = await host.emit("turn_end", workEvent);
  assert.equal(work?.continue, true);
  assert.match(customEntries(work, workEvent)
    .find((entry: any) => entry.customType === "workforce-loop")?.content ?? "",
    /Do it now/);
  return issueId;
}

test("L2 own running background script suppresses passed hand-out, result clears passed and wakes the row", { concurrency: false, timeout: 25000 }, async (t) => {
  const { project, bg } = isolated(t);
  delete process.env.PI_WORKFORCE_BG;
  const session = "ses-l2-background";
  const host = await createHost(project, session);
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const issueId = await armWorkTurn(host, project, session);
    installBackgroundSidecar(project);
    child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const pid = child.pid!;
    await waitFor(() => {
      try { return readFileSync(`/proc/${pid}/stat`, "utf8").length > 0; } catch { return false; }
    }, 4000, "background child running");
    const statePath = join(bg, "state.json");
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      jobs: [{ id: "job-l2", pid, session, state: "running", label: "long.py" }],
      notices: [],
    }, null, 2) + "\n");

    const busyEvent = turnEnd("Not moved yet.");
    const busy = await host.emit("turn_end", busyEvent);
    assert.notEqual(busy?.continue, true, "the turn ends quietly while the background script runs");
    assert.doesNotMatch(JSON.stringify(busy?.entries ?? []), /handed out once more/);
    assert.equal(customEntries(busy, busyEvent).some((entry: any) =>
      entry.customType === "workforce-loop"), false);
    const whileBusy = loadIssue(project, session, issueId).items.find((item: any) => item.ask === ROW)!;
    assert.equal(whileBusy.status, "open");
    assert.equal(whileBusy.tries ?? 0, 0, "no tries bump while the background script runs");

    const exited = new Promise<void>((resolve) => {
      if (child!.exitCode !== null || child!.signalCode !== null) resolve();
      else child!.once("exit", () => resolve());
    });
    child.kill("SIGKILL");
    await exited;
    await waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, 4000, "background child ended");

    const wakeEvent: any = { systemPromptOptions: { sections: {} } };
    await host.emit("before_agent_start", wakeEvent);
    assert.match(String(wakeEvent.systemPromptOptions.sections["workforce-bg"] ?? ""),
      /Background job ended/, "background result delivered through the guards path");
    const afterState = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(afterState.jobs.find((job: any) => job.id === "job-l2").state, "done");

    const event = turnEnd("Result arrived.");
    const result = await host.emit("turn_end", event);
    assert.equal(result?.continue, true, "clearing passed wakes the row as workable");
    const loop = customEntries(result, event).find((entry: any) =>
      entry.customType === "workforce-loop");
    assert.ok(loop, "the row is workable after the background result");
    assert.match(loop.content, /PLAN THIS ASK AND DO NOT WORK IT YET/);
    assert.match(loop.content, new RegExp(ROW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(loop.content, /handed out once more/);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        child!.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    await host.shutdown();
  }
});
