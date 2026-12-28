// W5c: the full peer and user text is kept beside the 200-char display fields and is used by
// the mid-run check, the gate and the jury; the 200-char fields stay display only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAskFile, loadIssue, loadLatestWork } from "../pwf/plugin/issues.ts";
import { classifyPrompt } from "../pwf/plugin/classify.ts";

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

function isolated(t: any, label = "w5c") {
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
    "emit({ type: 'session', id: 'child-w5c-juror' });",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok: yes\\nreason: supported by the record\\nnotes: none\\ncategory: other' }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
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

function jurorPrompts(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean)
      .map((line) => String(JSON.parse(line).prompt || ""));
  } catch { return []; }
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
  await host.emit("tool_execution_end", {
    toolName: "bash", toolCallId: "call-show", isError: false,
    args: { command: `agent-say show ${PEER_ID}` },
    result: { content: [{ type: "text", text: `## [peer-z -> pi 2026-01-01T09:00:00Z] #${PEER_ID}\n${body}\n` }] },
  });
}

test("a 600-char peer message with its limit at the end is silent mid-run and at turn end", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w5c-peer-limit");
  const session = "ses-w5c-peer-limit";
  const host = await createHost(project, session, ["read", "bash", "web_search"]);
  const limit = "Limit: use only the code and the log; do no web research.";
  const body = tailBody("Why was the lantern removed on purpose? " + limit);
  assert.equal(body.length, 600);
  await showPeer(host, body);
  const issue = loadIssue(project, session, "i1");
  const asks = loadAskFile(project, session, "i1");
  assert.equal(issue.ask.length, 200, "issue.ask stays the 200-char display field");
  assert.equal(issue.askFull.endsWith(limit), true, "the full issue text keeps the limit at the end");
  assert.equal(asks.promptFull.endsWith(limit), true, "the asks file keeps the full prompt beside the display prompt");
  assert.ok(issue.senses.includes("hearing"), "the peer body's tags come from its full text");

  let fired = false;
  for (let index = 1; index <= 25; index += 1) {
    const result = await host.emit("tool_result", {
      toolCallId: "call-read-" + index, toolName: "read", isError: false,
      input: { path: "fetch.log" }, content: [{ type: "text", text: "local log line" }],
    });
    if (addedText(result).includes("Stop hook reported a problem")) fired = true;
  }
  assert.equal(fired, false, "no widen order fires when the limit is at the end of the full message");
  const end = turnEnd("The cause is unknown.");
  const endResult = await host.emit("turn_end", end);
  assert.equal(stuckEntries(endResult, end).length, 0, "the gate and stuck check also stay silent");
  await host.shutdown();
});

test("the same 600-char peer message without the limit fires at call 25 naming only the search tool", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w5c-peer-fire");
  const session = "ses-w5c-peer-fire";
  const host = await createHost(project, session, ["read", "bash", "web_search"]);
  const tail = "Report what the log shows and name the next check.";
  const body = tailBody(tail);
  assert.equal(body.length, 600);
  await showPeer(host, body);
  const issue = loadIssue(project, session, "i1");
  assert.equal(issue.ask.length, 200);
  assert.equal(issue.askFull.endsWith(tail), true);
  assert.equal(loadAskFile(project, session, "i1").promptFull.endsWith(tail), true);

  for (let index = 1; index <= 24; index += 1) {
    const result = await host.emit("tool_result", {
      toolCallId: "call-read-" + index, toolName: "read", isError: false,
      input: { path: "fetch.log" }, content: [{ type: "text", text: "local log line" }],
    });
    assert.equal(addedText(result).includes("Stop hook reported a problem"), false, "call " + index);
  }
  const twentyFifth = await host.emit("tool_result", {
    toolCallId: "call-read-25", toolName: "read", isError: false,
    input: { path: "fetch.log" }, content: [{ type: "text", text: "local log line" }],
  });
  const text = addedText(twentyFifth);
  assert.match(text, /Stop hook reported a problem/);
  assert.match(text, /web_search \(web search\)/);
  assert.match(text, /what you searched and what it showed/i);
  assert.doesNotMatch(text, /researcher|advisor|code-design-advisor|web_fetch/,
    "the order names only the available search tool");
  await host.shutdown();
});

test("a long user prompt keeps its end for tags, the check and the gate", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w5c-user-limit");
  const session = "ses-w5c-user-limit";
  const host = await createHost(project, session, ["read", "bash", "web_search"]);
  const tailTag = "Why was the lantern widget removed on purpose? ";
  const limit = "Limit: use only the code and the log; do no web research.";
  const head = "Fix the gateway request handling and explain the intermittent 403. ";
  const filler = "Please inspect the local records and the captured logs for the failing request. ".repeat(5);
  const prompt = head + filler + tailTag + limit;
  assert.ok(prompt.indexOf(tailTag) > 200, "the tag words sit past the 200-char display field");
  await host.emit("input", { source: "interactive", text: prompt });
  const issue = loadIssue(project, session, "i1");
  const asks = loadAskFile(project, session, "i1");
  assert.equal(issue.ask.length, 200, "the row display stays 200 chars");
  assert.equal(issue.askFull, prompt, "the full user prompt is kept on the issue");
  assert.equal(asks.promptFull, prompt, "the asks file keeps the full prompt too");
  assert.ok(issue.kinds.includes("history"), "tags read the end of the full user prompt");
  assert.ok(issue.senses.includes("hearing"));
  assert.ok((issue.items[0] as any).kinds.includes("history"), "the fallback row is tagged from the full prompt");

  let fired = false;
  for (let index = 1; index <= 25; index += 1) {
    const result = await host.emit("tool_result", {
      toolCallId: "call-read-" + index, toolName: "read", isError: false,
      input: { path: "fetch.log" }, content: [{ type: "text", text: "local log line" }],
    });
    if (addedText(result).includes("Stop hook reported a problem")) fired = true;
  }
  assert.equal(fired, false, "the limit at the end of the long user prompt suppresses the check");
  const end = turnEnd("The cause is unknown.");
  const endResult = await host.emit("turn_end", end);
  assert.equal(stuckEntries(endResult, end).length, 0, "the gate also sees the limit at the end");
  await host.shutdown();
});

test("a long user prompt without a limit fires the end-of-turn gate naming only the search tool", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w5c-user-fire");
  const session = "ses-w5c-user-fire";
  const host = await createHost(project, session, ["read", "bash", "web_search"]);
  const tail = "Report what the log shows and name the next check.";
  const head = "Investigate the intermittent 403 on the gateway and explain the cause. ";
  const filler = "Read the code and the log from the earlier runs before drawing a conclusion. ".repeat(8);
  const prompt = head + filler + tail;
  assert.ok(prompt.length > 600);
  await host.emit("input", { source: "interactive", text: prompt });
  const issue = loadIssue(project, session, "i1");
  assert.equal(issue.ask.length, 200);
  assert.equal(issue.askFull, prompt);
  const end = turnEnd("The cause is unknown.");
  const endResult = await host.emit("turn_end", end);
  const stuck = stuckEntries(endResult, end);
  assert.equal(stuck.length, 1, "the gate sees the full prompt beyond 200 chars");
  const content = String(stuck[0].content);
  assert.match(content, /web_search \(web search\)/);
  assert.doesNotMatch(content, /researcher|advisor|code-design-advisor|web_fetch/);
  await host.shutdown();
});

test("the judge prompt holds the end of both a long peer message and a long user prompt", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t, "w5c-judge");
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "on";
  process.env.PI_WORKFORCE_LOOP = "off";
  const thresholds = join(root, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({ version: 1, samples: { blind: 0, audit: 0 }, jury: { enabled: true } }));
  process.env.PI_WORKFORCE_THRESHOLDS = thresholds;

  const peerSession = "ses-w5c-judge-peer";
  const peerHost = await createHost(project, peerSession, ["read", "bash", "web_search", "web_fetch"]);
  const peerTail = "END_PEER_MARKER_731: do no web research and keep to the log.";
  const peerBody = tailBody(peerTail);
  await showPeer(peerHost, peerBody);
  await peerHost.emit("turn_end", turnEnd("Checked the crash and fixed it."));
  const peerPrompts = jurorPrompts(starts);
  assert.equal(peerPrompts.length, 1, "the peer turn is judged once");
  assert.match(peerPrompts[0], /## ask\n[\s\S]*END_PEER_MARKER_731[\s\S]*\n## reply/,
    "the judge sees the end of the peer's full message inside ## ask");
  await peerHost.shutdown();

  const userSession = "ses-w5c-judge-user";
  const userHost = await createHost(project, userSession, ["read", "bash", "web_search", "web_fetch"]);
  const userTail = "END_USER_MARKER_842: do no web research and keep to the log.";
  const userPrompt = "Why did the lantern crash when the batch runs? " +
    "Read the code and the log from the earlier runs before drawing a conclusion. ".repeat(8) + userTail;
  assert.ok(userPrompt.length > 600);
  await userHost.emit("input", { source: "interactive", text: userPrompt });
  const userIssue = loadIssue(project, userSession, "i1");
  assert.equal(userIssue.ask.length, 200);
  assert.equal(userIssue.askFull, userPrompt);
  await userHost.emit("turn_end", turnEnd("Checked the lantern crash and fixed it."));
  const allPrompts = jurorPrompts(starts);
  assert.equal(allPrompts.length, 2, "the user turn is judged once");
  assert.match(allPrompts[1], /## ask\n[\s\S]*END_USER_MARKER_842[\s\S]*\n## reply/,
    "the judge sees the end of the long user prompt inside ## ask");
  await userHost.shutdown();
});
