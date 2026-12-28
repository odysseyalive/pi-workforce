// W5d: the peer body shown by agent-say show replaces the pointer text in the per-session
// row hints too, so the mid-run 25-call check sees the shown message (including its end).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAskFile, loadIssue, resolvePeerShow } from "../pwf/plugin/issues.ts";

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

function isolated(t: any, label = "w5d") {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") ||
        key === "PWF_WORKFORCE_EXTENSION" || key === "WORKFORCE_SUBAGENTS_DIR" ||
        key === "WORKFORCE_BG_DIR" || key === "WORKFORCE_HEAVY_DIR" || key === "WORKFORCE_HEAVY_JOBS") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), `pwf-${label}-`));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const bg = join(root, "bg");
  const heavy = join(root, "heavy");
  for (const dir of [home, agent, project, subagents, bg, heavy]) mkdirSync(dir, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.PI_WORKFORCE_BG = "off";
  process.env.PI_WORKFORCE_GATE = "on";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bg, heavy };
}

async function createHost(project: string, session: string,
  activeTools: string[] = ["read", "bash", "web_search"]) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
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
    getActiveTools: () => activeTools,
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

function turnEnd(text: string): any {
  return { message: { role: "assistant", content: [{ type: "text", text }] }, entries: [], toolResults: [] };
}

function customEntries(result: any, event: any): any[] {
  return (result?.entries ?? event.entries ?? []).filter((entry: any) => entry?.type === "custom_message");
}

function stuckEntries(result: any, event: any): any[] {
  return customEntries(result, event).filter((entry: any) =>
    entry.customType === "workforce-stuck-correction" || /blocker:/i.test(String(entry.content || "")));
}

function addedText(result: any): string {
  return (result?.content ?? []).slice(1).map((part: any) => String(part.text || "")).join("\n");
}

const PEER_ID = "20260101090000-42";
const PEER_ENVELOPE = "[agent-msg from=peer-z 09:00Z] Long message, read it by running: " +
  `agent-say show ${PEER_ID}. If you answer, run the shell command: agent-say --from pi peer-z "<your reply>"`;

function tailBody(tail: string, total = 600): string {
  const head = "Investigate the intermittent 403 on the gateway and explain the cause. ";
  const filler = "Read the code and the log from the earlier runs before drawing a conclusion. ";
  const prefix = (head + filler.repeat(12)).slice(0, Math.max(0, total - tail.length));
  return prefix + tail;
}

function showOutput(body: string): string {
  return `## [peer-z -> pi 2026-01-01T09:00:00Z] #${PEER_ID}\n${body}\n\n`;
}

async function showPeer(host: any, body: string): Promise<void> {
  await host.emit("input", { source: "interactive", text: PEER_ENVELOPE });
  const command = `agent-say show ${PEER_ID}`;
  await host.emit("tool_call", { toolCallId: "call-show", toolName: "bash", input: { command } });
  await host.emit("tool_execution_end", {
    toolName: "bash", toolCallId: "call-show", isError: false,
    args: { command },
    result: { content: [{ type: "text", text: showOutput(body) }], details: { exitCode: 0 } },
    durationMs: 1,
  });
}

function readTool(id: string): any {
  return {
    toolCallId: id, toolName: "read", isError: false,
    input: { path: "fetch.log" }, content: [{ type: "text", text: "local log line" }],
  };
}

test("a shown 600-char peer message without a limit fires the widening order once at call 25", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w5d-peer-fire");
  const session = "ses-w5d-peer-fire";
  const host = await createHost(project, session, ["read", "bash", "web_search"]);
  const tail = "Report what the log shows and name the next check.";
  const body = tailBody(tail);
  assert.equal(body.length, 600);
  await showPeer(host, body);

  const issue = loadIssue(project, session, "i1");
  assert.equal(issue.ask.length, 200, "the display row stays 200 chars");
  assert.doesNotMatch(issue.ask, /not read yet/, "the pointer row was replaced");
  assert.equal(issue.askFull.endsWith(tail), true, "the full shown text is kept");
  assert.equal(loadAskFile(project, session, "i1").promptFull.endsWith(tail), true);

  let fires = 0;
  let instruction = "";
  for (let index = 1; index <= 26; index += 1) {
    const result = await host.emit("tool_result", readTool("call-read-" + index));
    const text = addedText(result);
    if (text.includes("Stop hook reported a problem")) {
      fires += 1;
      instruction = text;
    }
    if (index < 25) assert.equal(text.includes("Stop hook reported a problem"), false, "call " + index);
  }
  assert.equal(fires, 1, "the widening order fires exactly once, at call 25");
  assert.match(instruction, /web_search \(web search\)/);
  assert.match(instruction, /what you searched and what it showed/i);
  assert.doesNotMatch(instruction, /researcher|advisor|code-design-advisor|web_fetch/,
    "the order names only the available search tool");
  await host.shutdown();
});

test("a shown 600-char peer message with its limit at the end stays silent mid-run and at turn end", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w5d-peer-limit");
  const session = "ses-w5d-peer-limit";
  const host = await createHost(project, session, ["read", "bash", "web_search"]);
  const limit = "Limit: use only the code and the log; do no web research.";
  const tail = "Why was the lantern removed on purpose? " + limit;
  const body = tailBody(tail);
  assert.equal(body.length, 600);
  await showPeer(host, body);

  const issue = loadIssue(project, session, "i1");
  assert.doesNotMatch(issue.ask, /not read yet/);
  assert.equal(issue.askFull.endsWith(limit), true, "the full issue text keeps the limit at the end");
  assert.equal(loadAskFile(project, session, "i1").promptFull.endsWith(limit), true);

  let fired = false;
  for (let index = 1; index <= 25; index += 1) {
    const result = await host.emit("tool_result", readTool("call-read-" + index));
    if (addedText(result).includes("Stop hook reported a problem")) fired = true;
  }
  assert.equal(fired, false, "no widen order fires when the limit ends the shown message");
  const end = turnEnd("The cause is unknown.");
  const endResult = await host.emit("turn_end", end);
  assert.equal(stuckEntries(endResult, end).length, 0, "the gate and stuck check also stay silent");
  await host.shutdown();
});

test("resolvePeerShow reports the settled issue id and shown full text for the row hints", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w5d-peer-hint");
  const session = "ses-w5d-peer-hint";
  const host = await createHost(project, session, ["read", "bash", "web_search"]);
  const tail = "END_OF_SHOWN_MESSAGE: do no web research and keep to the log.";
  const body = tailBody(tail);
  await host.emit("input", { source: "interactive", text: PEER_ENVELOPE });
  const seen: Array<{ issueId: string; fullAsk: string }> = [];
  const changed = resolvePeerShow(project, session, PEER_ID, showOutput(body), (resolved) => seen.push(resolved));
  assert.equal(changed, true);
  assert.equal(seen.length, 1, "one resolved issue is reported");
  assert.equal(seen[0].issueId, "i1", "the resolved issue id is preserved");
  assert.equal(seen[0].fullAsk, "From peer-z: " + body, "the shown full text is reported, not the pointer");
  assert.equal(seen[0].fullAsk.endsWith(tail), true);
  await host.shutdown();
});
