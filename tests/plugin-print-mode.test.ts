// N1: print mode must not leave trailing custom messages after the final assistant answer.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolated(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION" ||
        key === "WORKFORCE_BG_DIR" || key === "WORKFORCE_SUBAGENTS_DIR" ||
        key === "WORKFORCE_HEAVY_DIR" || key === "WORKFORCE_HEAVY_JOBS") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-print-mode-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const sessions = join(root, "sessions");
  const subagents = join(root, "subagents");
  const bg = join(root, "bg");
  const heavy = join(root, "heavy");
  for (const directory of [home, agent, project, sessions, subagents, bg, heavy]) {
    mkdirSync(directory, { recursive: true });
  }
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, sessions };
}

async function createHost(project: string, session: string, mode: "print" | "rpc" | "json") {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const hasUI = mode === "rpc";
  const ctx: any = {
    cwd: project, hasUI, mode,
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: hasUI ? {
      notify() {},
      setWidget() {},
      setStatus() {},
      select: async () => undefined, input: async () => undefined,
    } : undefined,
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool() {},
    registerCommand() {},
    sendUserMessage: async () => {},
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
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
    async shutdown() {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    },
  };
}

function ledgerRecords(project: string, session: string): any[] {
  const path = join(project, ".pi", "workforce", "ledger", `${session}.jsonl`);
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("print mode turn_end leaves no trailing entries or custom messages at final answer", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  process.env.PI_WORKFORCE_LOOP = "off";
  const session = "ses-print-stop";
  const host = await createHost(project, session, "print");
  await host.emit("input", { source: "interactive", text: "Implement one short job and report back clearly." });

  const earlier = { type: "custom_message", customType: "earlier-handler", content: "earlier", display: false };
  const event = {
    message: { role: "assistant", content: [{ type: "text", text: "It says the host name." }] },
    entries: [earlier], toolResults: [],
  };
  const result = await host.emit("turn_end", event);
  assert.notEqual(result?.continue, true, "the turn really ends with the loop off");
  const entries = result?.entries ?? event.entries;
  assert.deepEqual(entries.filter((entry: any) => entry?.type === "custom_message"), [earlier],
    "no trailing custom_message is returned after the final answer");
  assert.equal(entries.some((entry: any) => entry?.customType === "workforce-stop"), false);

  const records = ledgerRecords(project, session);
  assert.equal(records.some((record) => record.kind === "print_dropped"), false,
    "nothing trailing was added, so nothing had to be dropped");
  await host.shutdown();
});

test("rpc and json turn_end add no stop/jury custom messages and write no print_dropped record", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  process.env.PI_WORKFORCE_LOOP = "off";
  for (const mode of ["rpc", "json"] as const) {
    const session = `ses-${mode}-stop`;
    const host = await createHost(project, session, mode);
    await host.emit("input", { source: "interactive", text: "Implement one short job and report back clearly." });
    const event = {
      message: { role: "assistant", content: [{ type: "text", text: "It says the host name." }] },
      entries: [], toolResults: [],
    };
    const result = await host.emit("turn_end", event);
    assert.notEqual(result?.continue, true);
    const entries = result?.entries ?? event.entries;
    assert.equal(entries.some((entry: any) =>
      entry?.customType === "workforce-stop" || entry?.customType === "workforce-jury"), false,
    `${mode} mode adds no Stop or jury custom_message to model context`);
    assert.equal(entries.some((entry: any) => /Stop says:|Judge says:/.test(String(entry?.content ?? ""))), false,
      `${mode} mode adds no Stop or verdict text to model context`);
    const records = ledgerRecords(project, session);
    assert.equal(records.some((record) => record.kind === "print_dropped"), false,
      `${mode} mode does not suppress entries`);
    await host.shutdown();
  }
});

test("real pi -p prints only the final assistant answer with no stop line", { concurrency: false, timeout: 60000 }, async (t) => {
  const { root, home, agent, project, sessions } = isolated(t);
  const provider = fileURLToPath(new URL("./probes/fixtures/scripted-provider.ts", import.meta.url));
  const plugin = fileURLToPath(new URL("../pwf/plugin/index.ts", import.meta.url));
  const trace = join(root, "provider-trace.jsonl");
  writeFileSync(trace, "");
  const session = "pwf-print-n1";
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    LANG: process.env.LANG ?? "C.UTF-8",
    HOME: home,
    PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: sessions,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PWF_PROBE_TRACE: trace,
    PI_WORKFORCE_LOOP: "off",
    PI_WORKFORCE_GATE: "off",
    PI_WORKFORCE_JURY: "off",
    PI_WORKFORCE_BG: "off",
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
  };
  const result = spawnSync("pi", [
    "-p",
    "--offline", "--no-mcp", "--no-extensions",
    "--agent-dir", agent, "--session-dir", sessions, "--session-id", session,
    "--model", "pwf-scripted/scripted-a",
    "-e", provider, "-e", plugin,
    "--",
    "Read the file /etc/hostname and tell me what it says in one line.",
  ], { cwd: project, env, encoding: "utf8", timeout: 55000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.ok((result.stdout ?? "").trim().length > 0, `stdout was empty; stderr: ${result.stderr}`);
  assert.match(result.stdout, /UNSCRIPTED:/);
  assert.doesNotMatch(result.stdout, /Stop says:|GROUNDING|WIDEN|Judge says:/,
    "print mode shows no TUI-only stop or verdict lines");

  const records = ledgerRecords(project, session);
  assert.equal(records.some((record) => record.kind === "print_dropped"), false,
    "the real print run leaves nothing trailing to drop");
});
