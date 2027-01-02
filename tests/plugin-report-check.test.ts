// Report-check prototype: call-text cuts, retained first order, throw safety, cut continuation,
// newest typed message, message during the juror, and quote-aware bash write detection.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssue } from "../pwf/plugin/issues.ts";
import { bashChangesFiles, buildReportCheckRecord, nearStepCap, readChildSessionTranscript, reportCheckGate, reportCheckPrompt, resolveReportCheckTranscript, transcriptChangesFile } from "../pwf/plugin/report-check.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: "data:text/javascript,export class CustomEditor {}", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const subagent = await import("../pwf/plugin/subagent.ts");

const SESSION = "session-report-check";

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

function readJsonLines(path: string): any[] {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 6000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const FAKE_PI = [
  "#!/usr/bin/env node",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const args = process.argv.slice(2);",
  "const arg = (name) => { const at = args.indexOf(name); return at >= 0 ? (args[at + 1] || '') : ''; };",
  "const dir = process.env.PWF_RC_DIR;",
  "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
  "const append = (name, value) => fs.appendFileSync(path.join(dir, name), JSON.stringify(value) + '\\n');",
  "const readJson = (name, fallback) => { try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return fallback; } };",
  "const isJuror = process.env.PI_WORKFORCE_JUROR === '1';",
  "const writeChildSession = (id, commands) => {",
  "  const sessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;",
  "  if (!sessionDir) return;",
  "  const rows = [{ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: process.cwd() }];",
  "  let parentId = null;",
  "  let n = 0;",
  "  for (const item of commands) {",
  "    n += 1;",
  "    const callId = 'call_' + n;",
  "    const assistantId = 'entry-a-' + n;",
  "    rows.push({ type: 'message', id: assistantId, parentId, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'bash', arguments: { command: item.command } }] } });",
  "    parentId = assistantId;",
  "    const resultId = 'entry-r-' + n;",
  "    rows.push({ type: 'message', id: resultId, parentId, timestamp: new Date().toISOString(), message: { role: 'toolResult', toolCallId: callId, toolName: 'bash', content: [{ type: 'text', text: item.output || '' }], isError: false } });",
  "    parentId = resultId;",
  "  }",
  "  fs.mkdirSync(sessionDir, { recursive: true });",
  "  fs.writeFileSync(path.join(sessionDir, '2027-01-02T00-00-00.000Z_' + id + '.jsonl'), rows.map((row) => JSON.stringify(row)).join('\\n') + '\\n');",
  "};",
  "if (isJuror) {",
  "  const prompt = args[args.length - 1] || '';",
  "  append('juror.jsonl', { prompt, model: arg('--model'), thinking: arg('--thinking') });",
  "  const finish = () => {",
  "    const verdict = readJson('juror-verdict.json', { ok: true, reason: 'checked' });",
  "    const text = JSON.stringify(verdict);",
  "    emit({ type: 'session', id: 'child-juror' });",
  "    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });",
  "    emit({ type: 'agent_settled', aborted: false });",
  "  };",
  "  if (fs.existsSync(path.join(dir, 'juror-wait'))) {",
  "    const wait = () => fs.existsSync(path.join(dir, 'juror-release')) ? finish() : setTimeout(wait, 15);",
  "    wait();",
  "  } else finish();",
  "} else {",
  "  const modeAt = args.indexOf('--mode');",
  "  const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
  "  const idAt = args.indexOf('--session-id');",
  "  const id = idAt >= 0 ? args[idAt + 1] : 'child-worker';",
  "  let runs = 0;",
  "  try { runs = Number(fs.readFileSync(path.join(dir, 'worker-runs.txt'), 'utf8')) || 0; } catch {}",
  "  const runWorker = (prompt) => {",
  "    runs += 1;",
  "    fs.writeFileSync(path.join(dir, 'worker-runs.txt'), String(runs));",
  "    append('worker.jsonl', { run: runs, prompt, mode, id, model: arg('--model'), thinking: arg('--thinking') });",
  "    const config = readJson('worker-config.json', {});",
  "    const plan = Array.isArray(config.runs) ? (config.runs[runs - 1] || config.runs[config.runs.length - 1] || {}) : (config.run || {});",
  "    const finish = () => {",
  "      if (plan.cut) process.stderr.write('PWF_STEP_CAP_REACHED: step cap reached\\n');",
  "      emit({ type: 'session', id });",
  "      if (Array.isArray(plan.sessionCommands)) {",
  "        writeChildSession(id, plan.sessionCommands);",
  "        plan.sessionCommands.forEach((item, index) => {",
  "          const callId = 'call_' + (index + 1);",
  "          emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'bash', arguments: { command: item.command } }] } });",
  "          emit({ type: 'tool_execution_end', toolCallId: callId, toolName: 'bash', result: { content: [{ type: 'text', text: item.output || '' }] } });",
  "        });",
  "      } else if (plan.edit !== false) {",
  "        emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'edit', args: { path: 'x.ts' } });",
  "        emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'edit', args: { path: 'x.ts' }, result: { content: [{ type: 'text', text: 'ok' }] } });",
  "      }",
  "      const report = plan.report ?? ('REPORT:' + String(prompt).slice(0, 40));",
  "      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: report }] } });",
  "      emit({ type: 'agent_settled', aborted: false });",
  "      if (mode === 'rpc') { try { process.stdin.pause(); process.stdin.destroy(); } catch {} }",
  "    };",
  "    if (plan.waitFor) {",
  "      const wait = () => fs.existsSync(path.join(dir, plan.waitFor)) ? finish() : setTimeout(wait, 15);",
  "      wait();",
  "    } else finish();",
  "  };",
  "  if (mode === 'rpc') {",
  "    let buffer = '';",
  "    let started = false;",
  "    process.stdin.setEncoding('utf8');",
  "    process.stdin.on('data', (chunk) => {",
  "      buffer += chunk;",
  "      let index;",
  "      while ((index = buffer.indexOf('\\n')) >= 0) {",
  "        const line = buffer.slice(0, index);",
  "        buffer = buffer.slice(index + 1);",
  "        if (!line.trim()) continue;",
  "        let record; try { record = JSON.parse(line); } catch { continue; }",
  "        if (record.type === 'steer') append('steers.jsonl', { message: record.message });",
  "        if (record.type === 'prompt' && !started) {",
  "          started = true;",
  "          emit({ type: 'response', id: record.id, command: 'prompt', success: true, data: { disposition: 'started' } });",
  "          runWorker(String(record.message ?? ''));",
  "        }",
  "      }",
  "    });",
  "  } else {",
  "    runWorker(args[args.length - 1] || '');",
  "  }",
  "}",
].join("\n") + "\n";

async function boot(t: any) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(PI_WORKFORCE_|PWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-report-check-"));
  const [home, agentDir, project, bin, rc, slots, sessions] = ["home", "agent", "project", "bin", "rc", "slots", "sessions"]
    .map((name) => join(root, name));
  const agents = join(agentDir, "workforce", "agents");
  for (const directory of [home, agents, project, bin, rc, slots, sessions]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(agents, "worker.md"),
    "---\nname: worker\ndescription: report check worker\ntools: [read, edit]\nspawn: false\nreadonly: false\nsteps: 10\n---\nWork.\n");
  writeFileSync(join(agents, "juror.md"),
    "---\nname: juror\ndescription: report check juror\ntools: [read]\nspawn: false\nreadonly: true\n---\nJudge.\n");
  writeFileSync(join(bin, "pi"), FAKE_PI, { mode: 0o755 });
  Object.assign(process.env, {
    HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessions,
    WORKFORCE_SUBAGENTS_DIR: slots,
    PI_WORKFORCE_BG: "off", PI_WORKFORCE_HEAVY: "off", PI_WORKFORCE_GATE: "off",
    PI_WORKFORCE_JURY: "off", PI_WORKFORCE_LOOP: "off", PWF_RC_DIR: rc,
    PATH: bin + ":" + (process.env.PATH || ""),
  });
  createIssue(project, SESSION, "Report check task");
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const tools = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const pi: any = {
    on(name: string, handler: any) { handlers.set(name, handler); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendMessage(message: any, options: any) { messages.push({ message, options }); },
    sendUserMessage: async () => {},
  };
  const runtime = subagent.registerSubagentTool(pi);
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "model" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => SESSION },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  t.after(async () => {
    writeFileSync(join(rc, "worker-release"), "go");
    writeFileSync(join(rc, "run2-release"), "go");
    writeFileSync(join(rc, "juror-release"), "go");
    await handlers.get("session_shutdown")?.({}, ctx);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  const call = (params: any) => tools.get("subagent").execute("call",
    { agent: "worker", description: "report check", ...params }, undefined, undefined, ctx);
  const rows = (name: string) => readJsonLines(join(rc, name));
  const run = async (params: any) => {
    const before = messages.length;
    const started = await call(params);
    assert.equal(started.details.status, "running", started.content?.[0]?.text ?? JSON.stringify(started));
    await waitFor(() => messages.length > before && runtime.liveAgents().length === 0, "delivered result");
    return { id: started.details.spawnId, started, last: messages[messages.length - 1] };
  };
  return { root, rc, ctx, runtime, messages, call, rows, run };
}

const options = { concurrency: false, timeout: 20000 };

test("a long call keeps head and tail, is marked cut, and makes the call list incomplete", () => {
  const longCommand = "bash -lc 'echo " + "a".repeat(300) + " && python3 -m unittest tests.test_real'";
  const transcript = {
    entries: [{ kind: "tool", toolName: "bash", text: longCommand, result: "OK" }],
  };
  const record = buildReportCheckRecord(transcript, "ran python3 -m unittest tests.test_real");
  const callLine = record.split("\n").find((line) => line.startsWith("C1 CALL")) ?? "";
  assert.match(callLine, /^C1 CALL bash: bash -lc /, "the head of the command is kept");
  assert.match(callLine, /python3 -m unittest tests\.test_real/, "the tail of the command is kept");
  assert.match(callLine, /cut/i, "the cut is marked with the word the prompt names");
  assert.match(record, /every call is listed: no/, "a cut call text means the list is not complete");
  const short = buildReportCheckRecord(
    { entries: [{ kind: "tool", toolName: "bash", text: "echo hi", result: "hi" }] }, "hi");
  assert.match(short, /every call is listed: yes/);
});

test("a real child session file gives the complete record and gate full commands and output", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pwf-report-check-session-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = join(root, "sessions");
  mkdirSync(sessions, { recursive: true });
  const spawnId = "wf-session-report-check-1";
  const longCommand = "sed -n 1p a; " + "grep -c something file.txt; ".repeat(25) +
    "python3 -m unittest tests.test_real";
  const longWrite = "sed -n 1p a; " + "grep -c something file.txt; ".repeat(25) +
    "echo hi > out.txt; python3 -m unittest tests.test_real > test-output.log";
  const longOutput = "y".repeat(60000) + "\nRan 77 tests\nOK\n";
  const calls = [
    { id: "call_a", command: longCommand, output: "Ran 3 tests\nOK" },
    { id: "call_b", command: longWrite, output: "" },
    { id: "call_c", command: "python3 run.py", output: longOutput },
  ];
  const rows: any[] = [
    { type: "session", version: 3, id: spawnId, timestamp: "2027-01-02T00:00:00.000Z", cwd: "/tmp/work" },
  ];
  let parentId: string | null = null;
  calls.forEach((call, index) => {
    const assistantId = `entry-a-${index}`;
    rows.push({
      type: "message", id: assistantId, parentId, timestamp: "2027-01-02T00:00:01.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: call.id, name: "bash", arguments: { command: call.command } }],
      },
    });
    parentId = assistantId;
    const resultId = `entry-r-${index}`;
    rows.push({
      type: "message", id: resultId, parentId, timestamp: "2027-01-02T00:00:02.000Z",
      message: {
        role: "toolResult", toolCallId: call.id, toolName: "bash",
        content: [{ type: "text", text: call.output }], isError: false,
      },
    });
    parentId = resultId;
  });
  writeFileSync(join(sessions, `2027-01-02T00-00-00.000Z_${spawnId}.jsonl`),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n");

  // Record the same events through the real display transcript path.
  const transcript = subagent.createAgentTranscript({ spawnId, agent: "coder" } as any);
  subagent.applyAgentTranscriptEvent(transcript, { type: "session", id: spawnId });
  calls.forEach((call) => {
    subagent.applyAgentTranscriptEvent(transcript, {
      type: "message_end",
      message: { role: "assistant",
        content: [{ type: "toolCall", id: call.id, name: "bash", arguments: { command: call.command } }] },
    });
    subagent.applyAgentTranscriptEvent(transcript, {
      type: "tool_execution_end", toolCallId: call.id, toolName: "bash",
      result: { content: [{ type: "text", text: call.output }] },
    });
  });
  const displayTools = transcript.entries.filter((entry: any) => entry.kind === "tool");
  assert.equal(displayTools[0].text.includes("tests.test_real"), false, "display call text stays cut");
  assert.ok(displayTools[2].result.length < 9000, "display result stays cut");
  assert.equal(displayTools[2].result.includes("Ran 77 tests"), false, "display result loses the end");
  assert.equal(transcriptChangesFile(transcript), false, "display transcript misses the write at the end");
  assert.equal(reportCheckGate({
    agentName: "coder", status: "completed", finalText: "report", transcript, stepCap: 10,
  }), "no changed file");

  const session = { sessionDir: sessions, childSessionId: spawnId, spawnId };
  const resolved = readChildSessionTranscript(session);
  assert.equal(resolved?.source, "session");
  assert.equal(transcriptChangesFile(resolved), true, "session file sees the long command's write");
  assert.equal(reportCheckGate({
    agentName: "coder", status: "completed", finalText: "report", transcript, stepCap: 10, session,
  }), undefined);
  const record = buildReportCheckRecord(transcript, "Ran 77 tests pass", session);
  assert.match(record, /record source: agent session file/);
  assert.match(record, /every call is listed: yes/);
  assert.match(record, /tests\.test_real/, "long command's test run at the end is in the record");
  assert.match(record, /Ran 77 tests/, "60k output's end result is in the record");
  const firstCall = record.split("\n").find((line) => line.startsWith("C1 CALL")) ?? "";
  assert.match(firstCall, /shortened/);
  assert.match(firstCall, /cut/i);
  const prompt = reportCheckPrompt({
    spawnId, agent: "coder", firstOrder: "order", report: "Ran 77 tests pass", transcript, session,
  });
  assert.match(prompt, /every call is listed: yes/);
  assert.match(prompt, /tests\.test_real/);
  assert.match(prompt, /Ran 77 tests/);
});

test("a missing or unreadable session file falls back to the display transcript and marks the record incomplete", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pwf-report-check-fallback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = join(root, "sessions");
  mkdirSync(sessions, { recursive: true });
  const spawnId = "wf-fallback-1";
  const transcript = subagent.createAgentTranscript({ spawnId, agent: "coder" } as any);
  const longCommand = "sed -n 1p a; " + "grep -c something file.txt; ".repeat(25) +
    "python3 -m unittest tests.test_real";
  subagent.applyAgentTranscriptEvent(transcript, { type: "session", id: spawnId });
  subagent.applyAgentTranscriptEvent(transcript, {
    type: "message_end",
    message: { role: "assistant",
      content: [{ type: "toolCall", id: "call_a", name: "bash", arguments: { command: longCommand } }] },
  });
  subagent.applyAgentTranscriptEvent(transcript, {
    type: "tool_execution_end", toolCallId: "call_a", toolName: "bash",
    result: { content: [{ type: "text", text: "Ran 3 tests\nOK" }] },
  });
  const session = { sessionDir: sessions, childSessionId: spawnId, spawnId };
  assert.equal(readChildSessionTranscript(session), undefined);
  const missing = buildReportCheckRecord(transcript, "tests passed", session);
  assert.match(missing, /every call is listed: no/);
  assert.match(missing, /incomplete/i);
  assert.match(missing, /display transcript/i);
  assert.match(missing, /C1 CALL bash:/);
  assert.equal(resolveReportCheckTranscript(transcript, session).source, "display");

  writeFileSync(join(sessions, `2027-01-02T00-00-00.000Z_${spawnId}.jsonl`), "{not json\n");
  assert.equal(readChildSessionTranscript(session), undefined);
  const unreadable = buildReportCheckRecord(transcript, "tests passed", session);
  assert.match(unreadable, /every call is listed: no/);
  assert.match(unreadable, /incomplete/i);
  assert.match(unreadable, /display transcript/i);
});

test("echo with a quoted redirect is not a file change, while a real redirect is", () => {
  assert.equal(bashChangesFiles('echo "a > b"'), false);
  assert.equal(bashChangesFiles("echo 'a > b'"), false);
  assert.equal(bashChangesFiles('echo "a > b" > out.txt'), true);
  assert.equal(bashChangesFiles("echo hi 2>/dev/null"), false);
});

test("a resumed agent keeps its first order and reports the resume prompt as newest", options, async (t) => {
  const h = await boot(t);
  writeJson(join(h.rc, "worker-config.json"), { runs: [{ report: "FIRST REPORT" }, { report: "SECOND REPORT" }] });
  writeJson(join(h.rc, "juror-verdict.json"), { ok: true, reason: "looks right" });
  const first = await h.run({ prompt: "ORIGINAL ORDER edit x and report" });
  assert.match(first.last.message.content, /FIRST REPORT/);
  const second = await h.run({ resume: first.id, prompt: "FOLLOW UP update report" });
  assert.match(second.last.message.content, /SECOND REPORT/);
  const jurors = h.rows("juror.jsonl");
  assert.equal(jurors.length, 2);
  const orderOf = (prompt: string) => prompt.split("## ORDER")[1]?.split("## NEWEST MESSAGE")[0] ?? "";
  assert.match(orderOf(jurors[0].prompt), /ORIGINAL ORDER/);
  assert.match(orderOf(jurors[1].prompt), /ORIGINAL ORDER/, "the retained agent keeps its first order");
  assert.doesNotMatch(orderOf(jurors[1].prompt), /FOLLOW UP/);
  assert.match(jurors[1].prompt.split("## NEWEST MESSAGE TO THE AGENT")[1] ?? "", /FOLLOW UP/);
});

test("the report check reads the child session file for the gate and record", options, async (t) => {
  const h = await boot(t);
  const longCommand = "sed -n 1p a; " + "grep -c something file.txt; ".repeat(25) +
    "python3 -m unittest tests.test_real";
  const longWrite = "sed -n 1p a; " + "grep -c something file.txt; ".repeat(25) +
    "echo hi > out.txt";
  const longOutput = "y".repeat(60000) + "\nRan 77 tests\nOK\n";
  writeJson(join(h.rc, "worker-config.json"), {
    run: {
      report: "Ran 77 tests pass and changed out.txt",
      sessionCommands: [
        { command: longCommand, output: "Ran 3 tests\nOK" },
        { command: longWrite, output: "ok" },
        { command: "python3 run.py", output: longOutput },
      ],
    },
  });
  writeJson(join(h.rc, "juror-verdict.json"), { ok: true, reason: "ok" });
  const result = await h.run({ prompt: "ORDER edit and run tests" });
  assert.match(result.last.message.content, /Ran 77 tests pass/);
  const jurors = h.rows("juror.jsonl");
  assert.equal(jurors.length, 1, "the session file's long write lets the gate run");
  const prompt = jurors[0].prompt;
  assert.match(prompt, /record source: agent session file/);
  assert.match(prompt, /every call is listed: yes/);
  assert.match(prompt, /tests\.test_real/);
  assert.match(prompt, /Ran 77 tests/);
});

test("a throw in the report check delivers the finished report unchecked", options, async (t) => {
  const h = await boot(t);
  writeJson(join(h.rc, "worker-config.json"), { runs: [{ report: "GOOD REPORT", waitFor: "worker-release" }] });
  writeJson(join(h.rc, "juror-verdict.json"), { ok: true, reason: "ok" });
  const before = h.messages.length;
  const started = await h.call({ prompt: "ORDER edit and report" });
  assert.equal(started.details.status, "running");
  const id = started.details.spawnId;
  await waitFor(() => h.rows("worker.jsonl").length === 1, "worker started");
  const transcript = h.runtime.agentTranscript(id);
  assert.ok(transcript);
  transcript.entries.push(null as any);
  writeFileSync(join(h.rc, "worker-release"), "go");
  await waitFor(() => h.messages.length > before && h.runtime.liveAgents().length === 0, "result delivered");
  const delivered = h.messages[h.messages.length - 1];
  assert.match(delivered.message.content, /GOOD REPORT/);
  assert.equal(delivered.message.details.status, "completed");
});

test("a cut continuation does not replace the first report", options, async (t) => {
  const h = await boot(t);
  writeJson(join(h.rc, "worker-config.json"), {
    runs: [{ report: "FIRST REPORT with claim" }, { report: "CUT CONTINUATION REPORT", cut: true }],
  });
  writeJson(join(h.rc, "juror-verdict.json"), { ok: false, reason: "Your report claims a test passed that did not run." });
  const result = await h.run({ prompt: "ORDER edit and report" });
  assert.match(result.last.message.content, /FIRST REPORT with claim/);
  assert.doesNotMatch(result.last.message.content, /CUT CONTINUATION REPORT/);
  assert.match(result.last.message.content, /earlier report is delivered/);
  assert.equal(h.rows("worker.jsonl").length, 2);
});

test("a user message typed during a resumed run is the newest message in the check", options, async (t) => {
  const h = await boot(t);
  writeJson(join(h.rc, "worker-config.json"), {
    runs: [{ report: "FIRST REPORT" }, { report: "SECOND REPORT", waitFor: "run2-release" }],
  });
  writeJson(join(h.rc, "juror-verdict.json"), { ok: true, reason: "ok" });
  const first = await h.run({ prompt: "ORIGINAL ORDER edit and report" });
  const before = h.messages.length;
  const started = await h.call({ resume: first.id, prompt: "MAIN FOLLOW UP" });
  assert.equal(started.details.status, "running");
  await waitFor(() => h.rows("worker.jsonl").length >= 2, "resumed worker started");
  const sent = await h.runtime.sendAgentMessage(h.ctx, first.id, "USER NEWER", SESSION);
  assert.equal(sent.ok, true);
  writeFileSync(join(h.rc, "run2-release"), "go");
  await waitFor(() => h.messages.length > before && h.runtime.liveAgents().length === 0, "second result");
  const jurors = h.rows("juror.jsonl");
  assert.equal(jurors.length, 2);
  const newest = jurors[1].prompt.split("## NEWEST MESSAGE TO THE AGENT")[1] ?? "";
  assert.match(newest, /USER NEWER/, "a later typed message is newer than the resumed prompt");
  assert.doesNotMatch(newest, /MAIN FOLLOW UP/);
});

test("an older user message from before a main resume is not the newest message", options, async (t) => {
  const h = await boot(t);
  writeJson(join(h.rc, "worker-config.json"), {
    runs: [{ report: "FIRST REPORT", waitFor: "run1-release" }, { report: "SECOND REPORT" }],
  });
  writeJson(join(h.rc, "juror-verdict.json"), { ok: true, reason: "ok" });
  const before = h.messages.length;
  const started = await h.call({ prompt: "ORIGINAL ORDER edit and report" });
  assert.equal(started.details.status, "running");
  await waitFor(() => h.rows("worker.jsonl").length === 1, "first worker started");
  const sent = await h.runtime.sendAgentMessage(h.ctx, started.details.spawnId, "OLD USER MESSAGE", SESSION);
  assert.equal(sent.ok, true);
  writeFileSync(join(h.rc, "run1-release"), "go");
  await waitFor(() => h.messages.length > before && h.runtime.liveAgents().length === 0, "first result");
  const resumed = await h.run({ resume: started.details.spawnId, prompt: "MAIN FOLLOW UP" });
  assert.match(resumed.last.message.content, /SECOND REPORT/);
  const jurors = h.rows("juror.jsonl");
  assert.equal(jurors.length, 2);
  const newest = jurors[1].prompt.split("## NEWEST MESSAGE TO THE AGENT")[1] ?? "";
  assert.match(newest, /MAIN FOLLOW UP/);
  assert.doesNotMatch(newest, /OLD USER MESSAGE/);
});

test("report-check juror always thinks low while a normal jury keeps the session thinking", options, async (t) => {
  const h = await boot(t);
  h.ctx.thinkingLevel = "high";
  writeJson(join(h.rc, "worker-config.json"), { runs: [{ report: "REPORT: changed x.ts" }] });
  writeJson(join(h.rc, "juror-verdict.json"), { ok: true, reason: "ok" });
  await h.run({ prompt: "ORDER edit and report" });
  const workers = h.rows("worker.jsonl");
  assert.equal(workers[0].thinking, "high", "the checked agent keeps the session's thinking");
  const checked = h.rows("juror.jsonl");
  assert.equal(checked.length, 1);
  assert.equal(checked[0].thinking, "low", "the report-check juror always runs on low");
  assert.match(checked[0].prompt, /## REPORT \(about to be handed in\)/);

  const { runJuror } = await import("../pwf/plugin/jury.ts");
  await runJuror({
    cwd: h.ctx.cwd, agentDir: process.env.PI_CODING_AGENT_DIR,
    model: "stub/model", thinking: "high", prompt: "NORMAL JURY",
  });
  const jurors = h.rows("juror.jsonl");
  assert.equal(jurors.length, 2);
  assert.equal(jurors[1].thinking, "high", "the ordinary jury path still uses the session's thinking");
});

test("report-check juror falls back to the chosen model's lowest thinking level", options, async (t) => {
  const h = await boot(t);
  h.ctx.thinkingLevel = "off";
  h.ctx.modelRegistry = {
    find(provider: string, id: string) {
      return provider === "stub" && id === "model"
        ? { provider, id, reasoning: true, thinkingLevelMap: { low: null, medium: null, high: "high" } }
        : undefined;
    },
  };
  writeJson(join(h.rc, "worker-config.json"), { runs: [{ report: "REPORT: changed x.ts" }] });
  writeJson(join(h.rc, "juror-verdict.json"), { ok: true, reason: "ok" });
  await h.run({ prompt: "ORDER edit and report" });
  const jurors = h.rows("juror.jsonl");
  assert.equal(jurors.length, 1);
  assert.equal(jurors[0].thinking, "minimal", "lowest supported level that still thinks");
});

test("a message typed while the juror reads arrives even when the juror says yes", options, async (t) => {
  const h = await boot(t);
  writeJson(join(h.rc, "worker-config.json"), {
    runs: [{ report: "FIRST REPORT" }, { report: "ANSWER TO USER DURING CHECK" }],
  });
  writeJson(join(h.rc, "juror-verdict.json"), { ok: true, reason: "ok" });
  writeFileSync(join(h.rc, "juror-wait"), "1");
  const before = h.messages.length;
  const started = await h.call({ prompt: "ORIGINAL ORDER edit and report" });
  assert.equal(started.details.status, "running");
  const id = started.details.spawnId;
  await waitFor(() => h.rows("juror.jsonl").length === 1, "juror reading");
  const sent = await h.runtime.sendAgentMessage(h.ctx, id, "USER DURING CHECK", SESSION);
  assert.equal(sent.ok, true);
  writeFileSync(join(h.rc, "juror-release"), "go");
  await waitFor(() => h.messages.length > before && h.runtime.liveAgents().length === 0, "result delivered");
  const delivered = h.messages[h.messages.length - 1];
  assert.match(delivered.message.content, /ANSWER TO USER DURING CHECK/);
  const workerRuns = h.rows("worker.jsonl");
  assert.equal(workerRuns.length, 2);
  assert.match(workerRuns[1].prompt, /USER DURING CHECK/);
});

test("a continued agent's turn count starts at its last prompt", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pwf-report-check-turns-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = join(root, "sessions");
  mkdirSync(sessions, { recursive: true });
  const spawnId = "wf-continued-turns-1";
  const rows: any[] = [
    { type: "session", version: 3, id: spawnId, timestamp: "2027-01-02T00:00:00.000Z", cwd: "/tmp/work" },
  ];
  let parentId: string | null = null;
  let n = 0;
  const addUser = (text: string) => {
    const id = "entry-u-" + (n += 1);
    rows.push({ type: "message", id, parentId, timestamp: "2027-01-02T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text }] } });
    parentId = id;
  };
  const addAssistant = (text: string, toolCallId?: string) => {
    const id = "entry-a-" + (n += 1);
    const content: any[] = [{ type: "text", text }];
    if (toolCallId) content.push({ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "echo hi > out.txt" } });
    rows.push({ type: "message", id, parentId, timestamp: "2027-01-02T00:00:02.000Z",
      message: { role: "assistant", content } });
    parentId = id;
  };
  addUser("FIRST RUN PROMPT");
  for (let step = 0; step < 8; step += 1) addAssistant(`first run step ${step}`);
  addUser("CONTINUED PROMPT");
  addAssistant("current run step", "call-current");
  writeFileSync(join(sessions, `2027-01-02T00-00-00.000Z_${spawnId}.jsonl`),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const session = { sessionDir: sessions, childSessionId: spawnId, spawnId };
  const transcript = readChildSessionTranscript(session);
  assert.equal(nearStepCap(transcript, 10), false, "earlier runs are not counted");
  assert.equal(reportCheckGate({
    agentName: "coder", status: "completed", finalText: "report", stepCap: 10, session,
  }), undefined, "a continued agent with a long first run is still checked");

  addUser("NEAR CAP RUN");
  for (let step = 0; step < 8; step += 1) addAssistant(`near cap step ${step}`);
  addAssistant("last current step", "call-near-cap");
  writeFileSync(join(sessions, `2027-01-02T00-00-00.000Z_${spawnId}.jsonl`),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const near = readChildSessionTranscript(session);
  assert.equal(nearStepCap(near, 10), true, "the current run's own turns still count");
  assert.equal(reportCheckGate({
    agentName: "coder", status: "completed", finalText: "report", stepCap: 10, session,
  }), "near step cap");
});
