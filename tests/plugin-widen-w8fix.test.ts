// W8 fix: background researcher web use reaches main's outside hearing, and the juror
// receives the issue's earlier replies under "already told the user".
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  absorbSessionChecklist, createIssue, loadIssue, recordIssueReply, writeQueueFile,
} from "../pwf/plugin/issues.ts";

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

function isolated(t: any, label = "w8fix") {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") ||
        key.startsWith("WORKFORCE_")) {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") ||
        key.startsWith("WORKFORCE_")) {
      delete process.env[key];
    }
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
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bg, heavy };
}

function installAgent(agentDir: string, name: string, tools = "read"): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [${tools}]\nspawn: false\nreadonly: true\n---\nWork.\n`);
}

function installResearcherFakePi(root: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "const run = async (prompt) => {",
    "  emit({ type: 'session', id: 'child-w8fix-researcher' });",
    "  if (prompt.includes('SEARCH_MODE')) {",
    "    emit({ type: 'tool_execution_start', toolCallId: 'c-web', toolName: 'web_search', args: { query: 'vendor 403' } });",
    "  } else {",
    "    emit({ type: 'tool_execution_start', toolCallId: 'c-read', toolName: 'read', args: { path: 'src/web_fetch.ts' } });",
    "  }",
    "  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'W8FIX_OUTPUT:' + prompt }] } });",
    "  emit({ type: 'agent_settled', aborted: false });",
    "  if (mode === 'rpc') { process.stdin.pause(); process.stdin.destroy(); }",
    "};",
    "if (mode === 'rpc') {",
    "  let buffer = '';",
    "  let started = false;",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    "    buffer += chunk;",
    "    let index;",
    "    while ((index = buffer.indexOf('\\n')) >= 0) {",
    "      const line = buffer.slice(0, index);",
    "      buffer = buffer.slice(index + 1);",
    "      if (!line.trim()) continue;",
    "      let record; try { record = JSON.parse(line); } catch { continue; }",
    "      if (record.type === 'prompt' && !started) { started = true; run(String(record.message ?? '')); }",
    "    }",
    "  });",
    "} else {",
    "  run(args[args.length - 1] || '');",
    "}",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

function installJurorFakePi(root: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "const prompt = mode === 'json' ? (args[args.length - 1] || '') : '';",
    "if (process.env.PWF_TEST_STARTS) fs.appendFileSync(process.env.PWF_TEST_STARTS, JSON.stringify({ prompt }) + '\\n');",
    "emit({ type: 'session', id: 'child-w8fix-juror' });",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok: yes\\nreason: supported by the record\\nnotes: none\\ncategory: other' }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

function installSlotSidecar(project: string): void {
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-agents"), join(bin, "wf-agents"));
  chmodSync(join(bin, "wf-agents"), 0o755);
}

async function waitFor(check: () => boolean, timeoutMs = 8000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const appended: Array<{ customType: string; data: any }> = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {}, setWidget() {}, setStatus() {},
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
    registerEntryRenderer() {},
    appendEntry(customType: string, data: any) { appended.push({ customType, data }); },
    getActiveTools: () => ["read", "bash", "web_search", "web_fetch"],
    sendUserMessage: async () => {},
    sendMessage(message: any, options: any) { messages.push({ message, options }); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, messages, appended, handlers,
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
  const entries = result?.entries ?? event.entries ?? [];
  return entries.filter((entry: any) => entry?.type === "custom_message");
}

function jurorCalls(path: string): Array<{ prompt: string }> {
  let raw = "";
  try { raw = readFileSync(path, "utf8"); } catch { return []; }
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("background researcher web_search counts for main's outside cause check; read-only does not", { concurrency: false, timeout: 30000 }, async (t) => {
  const { root, agent, project } = isolated(t, "w8fix-bg-search");
  installAgent(agent, "researcher", "read, web_search");
  installResearcherFakePi(root);
  installSlotSidecar(project);
  process.env.PI_WORKFORCE_GATE = "on";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";

  const runCase = async (session: string, prompt: string) => {
    const host = await createHost(project, session);
    try {
      await host.emit("input", { source: "interactive",
        text: "Investigate the intermittent HTTP 403 on the vendor site. The cause is still unknown." });
      const started = await host.tools.get("subagent").execute("call-" + session,
        { agent: "researcher", prompt, description: "background " + prompt },
        undefined, undefined, host.ctx);
      assert.equal(started.details.status, "running");
      await host.emit("tool_execution_end", {
        toolCallId: "call-" + session, toolName: "subagent", isError: false,
        args: { agent: "researcher", prompt, description: "background " + prompt },
        result: started,
      });
      await waitFor(() => host.messages.some((entry: any) =>
        entry.message?.customType === "workforce-subagent-result"), 8000, "background result " + session);
      const turn = turnEnd("The likely cause is rate limiting.");
      const result = await host.emit("turn_end", turn);
      return { result, turn, entries: customEntries(result, turn) };
    } finally {
      await host.shutdown();
    }
  };

  const searched = await runCase("ses-w8fix-bg-search", "SEARCH_MODE find the vendor cause");
  assert.equal(searched.entries.some((entry: any) =>
    /no web source was opened for it/i.test(String(entry.content))), false,
  "a background researcher's web_search counts as an opened outside source");
  assert.notEqual(searched.result?.continue, true,
    "main is not sent to search again after the background researcher searched");

  const readOnly = await runCase("ses-w8fix-bg-read", "READ_MODE read local files only");
  const order = readOnly.entries.find((entry: any) =>
    entry.customType === "workforce-stuck-correction");
  assert.ok(order, "a read-only background researcher does not count as an outside source");
  assert.match(String(order?.content ?? ""), /no web source was opened for it/);
});

test("the second reply's juror prompt carries earlier replies under already told the user and not other issues", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project, heavy } = isolated(t, "w8fix-earlier");
  installAgent(agent, "juror");
  installJurorFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "on";
  process.env.PI_WORKFORCE_LOOP = "off";
  const thresholds = join(root, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({
    version: 1, samples: { blind: 0, audit: 0 }, jury: { enabled: true },
  }));
  process.env.PI_WORKFORCE_THRESHOLDS = thresholds;

  const session = "ses-w8fix-earlier";
  const other = createIssue(project, session, "Other issue about the weather.");
  recordIssueReply(project, session, other.issue.id, "OTHER-ISSUE-SENTINEL");
  void heavy;
  const host = await createHost(project, session);
  try {
    await host.emit("input", { source: "interactive", text: "Implement two separate jobs and report back clearly." });
    const issueId = "i2";
    const asksPath = join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
    const asks = JSON.parse(readFileSync(asksPath, "utf8"));
    asks.items = [{ ask: "Alpha fixture", status: "open" }, { ask: "Beta fixture", status: "open" }];
    writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
    absorbSessionChecklist(project, session, issueId);
    writeQueueFile(project, session, issueId);

    await host.emit("turn_end", turnEnd("EARLIER-REPLY-SENTINEL told the user the answer is 391."));
    await host.emit("turn_end", turnEnd("CURRENT-REPLY-SENTINEL agrees and adds no repeat."));

    const calls = jurorCalls(starts);
    const second = calls.find((call) => call.prompt.includes("CURRENT-REPLY-SENTINEL"));
    assert.ok(second, "the second reply was judged");
    const prompt = second!.prompt;
    const section = prompt.split("## already told the user")[1]?.split("## docket")[0] ?? "";
    assert.ok(section, "the juror prompt has an already told the user section");
    assert.match(section, /EARLIER-REPLY-SENTINEL/);
    assert.match(section, /count for the asks question/i);
    assert.match(section, /do not fail the last reply merely for not repeating/i);
    assert.doesNotMatch(section, /CURRENT-REPLY-SENTINEL/,
      "the current reply is excluded from the earlier replies section");
    assert.match(prompt, /## reply\nCURRENT-REPLY-SENTINEL/);
    assert.doesNotMatch(prompt, /OTHER-ISSUE-SENTINEL/,
      "replies from another issue never leak into this issue's prompt");
  } finally {
    await host.shutdown();
  }
});

test("earlier replies keep the last 3, clip each to 1000 chars, and composePrompt renders the section", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w8fix-earlier-cap");
  const session = "ses-w8fix-cap";
  const created = createIssue(project, session, "Cap the earlier replies.");
  const issueId = created.issue.id;
  for (const reply of [
    "R1-SENTINEL",
    "R2-SENTINEL",
    "R3-SENTINEL",
    "LONG-START-" + "x".repeat(1200) + "-TAIL-SENTINEL",
    "R5-SENTINEL",
  ]) {
    recordIssueReply(project, session, issueId, reply);
  }
  const issue = loadIssue(project, session, issueId);
  assert.equal(issue.earlierReplies?.length, 3, "only the last 3 replies are kept");
  assert.ok((issue.earlierReplies ?? []).every((reply) => reply.length <= 1000),
    "each earlier reply is clipped to 1000 chars");
  assert.equal((issue.earlierReplies ?? []).join("\n").includes("TAIL-SENTINEL"), false);

  const { composePrompt } = await import("../pwf/plugin/jury.ts");
  const prompt = composePrompt({
    ask: { prompt: "Cap ask", kinds: [] },
    reply: "Current final reply",
    evidence: [],
    docket: { senses: ["asks"] },
    earlierReplies: issue.earlierReplies,
  });
  const section = prompt.split("## already told the user")[1]?.split("## docket")[0] ?? "";
  assert.match(section, /R3-SENTINEL/);
  assert.match(section, /R5-SENTINEL/);
  assert.match(section, /LONG-START-/);
  assert.doesNotMatch(section, /R1-SENTINEL|R2-SENTINEL/);
  assert.doesNotMatch(section, /TAIL-SENTINEL/);
  assert.doesNotMatch(section, /Current final reply/);

  const direct = composePrompt({
    ask: { prompt: "Direct cap ask", kinds: [] },
    reply: "Direct current reply",
    evidence: [],
    docket: { senses: ["asks"] },
    earlierReplies: ["D1-SENTINEL", "D2-SENTINEL", "D3-SENTINEL", "D4-" + "y".repeat(1200)],
  });
  const directSection = direct.split("## already told the user")[1]?.split("## docket")[0] ?? "";
  assert.match(directSection, /D2-SENTINEL/);
  assert.match(directSection, /D3-SENTINEL/);
  assert.match(directSection, /D4-y+/);
  assert.doesNotMatch(directSection, /D1-SENTINEL/);
  assert.equal(/D4-y+/.exec(directSection)?.[0].length, 1000,
    "composePrompt clips a long earlier reply to 1000 chars");
});
