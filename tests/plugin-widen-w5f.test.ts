// W5f: a row closed by workforce_done in a turn we continue (gate/stuck order) keeps the
// closing mark until the turn's last reply; only that final reply is judged.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIssue, loadLatestWork, replyDigest } from "../pwf/plugin/issues.ts";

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

function isolated(t: any, label = "w5f") {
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
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_")) delete process.env[key];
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
  process.env.PI_WORKFORCE_JURY = "on";
  process.env.PI_WORKFORCE_LOOP = "off";
  const thresholds = join(root, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({
    version: 1, samples: { blind: 0, audit: 0 }, jury: { enabled: true },
  }));
  process.env.PI_WORKFORCE_THRESHOLDS = thresholds;
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bg, heavy };
}

function installAgent(agentDir: string, name: string): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\nspawn: false\nreadonly: true\n---\nJudge.\n`);
}

function installFakePi(root: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');",
    "if (process.env.PWF_TEST_STARTS) fs.appendFileSync(process.env.PWF_TEST_STARTS, JSON.stringify({ prompt: args[args.length - 1] || '' }) + '\\n');",
    "emit({ type: 'session', id: 'child-w5f-juror' });",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok: yes\\nreason: supported by the record\\nnotes: none\\ncategory: other' }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const notifications: Array<{ message: string; kind: string }> = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify(message: string, kind: string) { notifications.push({ message, kind }); },
      setWidget() {},
      setStatus() {},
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
    getActiveTools: () => ["read", "bash", "web_search"],
    sendUserMessage: async () => {},
    sendMessage(message: any, options: any) { messages.push({ message, options }); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, messages, notifications,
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

function jurorCalls(path: string): Array<{ prompt: string }> {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

function juryRecords(project: string, session: string): any[] {
  const dir = join(project, ".pi", "workforce", "jury");
  const out: any[] = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(session + ".") || !name.endsWith(".jsonl")) continue;
      out.push(...readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
    }
  } catch { /* none */ }
  return out;
}

function customEntries(result: any, event: any): any[] {
  return (result?.entries ?? event.entries ?? []).filter((entry: any) => entry?.type === "custom_message");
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

async function showPeer(host: any, body: string): Promise<void> {
  await host.emit("input", { source: "interactive", text: PEER_ENVELOPE });
  const command = `agent-say show ${PEER_ID}`;
  await host.emit("tool_call", { toolCallId: "call-show", toolName: "bash", input: { command } });
  await host.emit("tool_execution_end", {
    toolName: "bash", toolCallId: "call-show", isError: false,
    args: { command },
    result: { content: [{ type: "text", text: `## [peer-z -> pi 2026-01-01T09:00:00Z] #${PEER_ID}\n${body}\n\n` }],
      details: { exitCode: 0 } },
    durationMs: 1,
  });
}

test("the final reply of a continued turn after workforce_done is judged once with the peer end", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-w5f-continued";
  const host = await createHost(project, session);

  const tail = "END_PEER_MARKER_W5F_555: report the cause from the log.";
  const body = tailBody(tail);
  assert.equal(body.length, 600);
  await showPeer(host, body);
  const issue = loadIssue(project, session, "i1");
  assert.equal(issue.askFull.endsWith(tail), true, "the full peer text keeps its ending");

  const work = loadLatestWork(project, session)!;
  const item = work.issue.items[0].ask;
  await host.tools.get("workforce_done").execute("c-done",
    { item, status: "done", proof: "read the peer message" }, undefined, undefined, host.ctx);
  assert.equal(loadIssue(project, session, work.issue.id).state, "closed");

  const firstEvent = turnEnd("The cause is unknown.");
  const firstResult = await host.emit("turn_end", firstEvent);
  assert.equal(firstResult?.continue, true, "the first stop is continued by a widen/gate order");
  const order = customEntries(firstResult, firstEvent).find((entry: any) =>
    entry.customType === "workforce-stuck-correction" ||
    entry.customType === "workforce-gate-correction");
  assert.ok(order, "a widen/gate order is issued before the turn continues");
  assert.equal(jurorCalls(starts).length, 0, "the intermediate reply is not judged before the order");

  await host.emit("tool_execution_end", {
    toolName: "web_search", toolCallId: "c-search", isError: false,
    args: { query: "intermittent 403 gateway cause" },
    result: { content: [{ type: "text", text: "Gateway 403 caused by an expired upstream token." }] },
    durationMs: 1,
  });
  const finalReply = "The gateway 403 came from an expired upstream token; the search result confirms it.";
  const finalEvent = turnEnd(finalReply);
  const finalResult = await host.emit("turn_end", finalEvent);
  assert.notEqual(finalResult?.continue, true, "the final reply ends the turn");

  const calls = jurorCalls(starts);
  assert.equal(calls.length, 1, "exactly one verdict is recorded, for the final reply");
  assert.match(calls[0].prompt, /## ask\n[\s\S]*END_PEER_MARKER_W5F_555[\s\S]*\n## reply/,
    "the judge prompt carries the end of the peer message inside ## ask");
  assert.match(calls[0].prompt, /expired upstream token/);
  assert.match(calls[0].prompt, /## reply\nThe gateway 403 came from an expired upstream token/);
  assert.match(calls[0].prompt, /## already told the user[\s\S]*The cause is unknown\./,
    "the intermediate reply is earlier history, not the judged reply");
  const records = juryRecords(project, session);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "judged");
  const answered = loadIssue(project, session, work.issue.id);
  assert.equal(answered.answerReply, finalReply);
  assert.equal(answered.answerDigest, replyDigest(finalReply),
    "the issue stores the final reply's digest");

  await host.emit("turn_end", turnEnd("later chatter"));
  assert.equal(jurorCalls(starts).length, 1, "a later unrelated turn on the answered issue is skipped");
  assert.equal(juryRecords(project, session).length, 1);
  await host.shutdown();
});
