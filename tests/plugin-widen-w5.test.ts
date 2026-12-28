import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseVerdict } from "../pwf/plugin/verdict.ts";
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

function isolated(t: any) {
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
  const root = mkdtempSync(join(tmpdir(), "pwf-w5-"));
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
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_BG = "off";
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
    "emit({ type: 'session', id: 'child-w5-juror' });",
    "const mode = process.env.PWF_JUROR_MODE || 'yes';",
    "let text = 'ok: yes\\nreason: supported by the record\\nnotes: none\\ncategory: other';",
    "if (mode === 'noverdict') text = 'plain prose with no verdict';",
    "else if (mode === 'retry-ok') { const flag = process.env.PWF_JUROR_FLAG; if (!fs.existsSync(flag)) { fs.writeFileSync(flag, '1'); text = 'plain prose with no verdict'; } }",
    "else if (mode === 'missing') text = 'ok: no\\nreason: the cause is not shown\\nnotes: none\\ncategory: missing-evidence';",
    "else if (mode === 'no') text = 'ok: no\\nreason: the record contradicts the claim\\nnotes: none\\ncategory: contradicting-claim';",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

async function waitFor(check: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for " + label);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const notifications: Array<{ message: string; kind: string }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify(message: string, kind: string) { notifications.push({ message, kind }); },
      setWidget() {},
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
    getActiveTools: () => ["read", "bash", "web_search", "web_fetch"],
    sendUserMessage: async () => {},
    sendMessage(message: any, options: any) { messages.push({ message, options }); },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, messages, notifications, statuses,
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
function jurorCalls(path: string): any[] {
  try { return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
  catch { return []; }
}
function customEntries(result: any, event: any): any[] {
  return (result?.entries ?? event.entries ?? []).filter((entry: any) => entry?.type === "custom_message");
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
function pendingEntries(project: string, session: string): any[] {
  const file = join(project, ".pi", "workforce", "jury", `${session}.pending.json`);
  try { return JSON.parse(readFileSync(file, "utf8")).entries ?? []; }
  catch { return []; }
}
function writeHeavy(heavy: string, session: string, active: boolean): void {
  writeFileSync(join(heavy, "state.json"), JSON.stringify({
    version: 1,
    active: active ? [{ id: "h-" + session, pid: process.pid, session, state: "active" }] : [],
    queue: [], notices: [],
  }, null, 2) + "\n");
}

test("verdict category parses explicitly and continuation wording follows it", async () => {
  const { continuationReason } = await import("../pwf/plugin/jury.ts");
  const missing = parseVerdict("ok: no\nreason: cause not shown\nnotes: none\ncategory: missing-evidence")!;
  assert.equal(missing.category, "missing-evidence");
  const contradicting = parseVerdict(JSON.stringify({ ok: "no", reason: "wrong", notes: "none", category: "contradicting-claim" }))!;
  assert.equal(contradicting.category, "contradicting-claim");
  const noCategory = parseVerdict("ok: no\nreason: missing evidence\nnotes: none")!;
  assert.equal(noCategory.category, undefined, "reason wording is never used as a category");
  const unused = { agents: ["researcher"], skills: ["evidence"], sources: ["web_search", "git_log"],
    skillsInstalled: 2, skillsFitting: 1 };
  const evidenceText = continuationReason(missing, [], unused, { hearing: 1, taste: 1 });
  assert.match(evidenceText, /Fetch the evidence first/);
  assert.match(evidenceText, /only after that was tried/);
  assert.match(evidenceText, /web search — unused/);
  assert.doesNotMatch(evidenceText, /Correct the claim/);
  const claimText = continuationReason(contradicting, [], unused, { hearing: 1, taste: 1 });
  assert.match(claimText, /Correct the claim/);
  const channelText = continuationReason(missing, ["hearing"], unused, { hearing: 0, taste: 1 });
  assert.match(channelText, /The ask named hearing/);
  const noCategoryText = continuationReason(noCategory, [], unused, { hearing: 1, taste: 1 });
  assert.match(noCategoryText, /Fetch the evidence first/, "a no without category still asks for evidence first");
  assert.match(noCategoryText, /web search — unused/);
  assert.doesNotMatch(noCategoryText, /Correct the claim/);
  const other = parseVerdict("ok: no\nreason: unsupported\nnotes: none\ncategory: other")!;
  assert.equal(other.category, "other");
  const otherText = continuationReason(other, [], unused, { hearing: 1, taste: 1 });
  assert.match(otherText, /Fetch the evidence first/, "category other is treated like missing-evidence");
  assert.match(otherText, /web search — unused/);
  assert.doesNotMatch(otherText, /Correct the claim/);
});

test("evidence budget lists every call, cuts long outputs on their own, and keeps a later web search", async () => {
  const { composePrompt } = await import("../pwf/plugin/jury.ts");
  const big = "L".repeat(20000);
  const wrapped = "export PWF_JOB_TOKEN='secret-token'\n" +
    "git log -p -1\n" +
    "__pwf_obs_ec=$?\n" +
    "for __pwf_obs_pid in $(jobs -p 2>/dev/null); do\n" +
    "  if kill -0 \"$__pwf_obs_pid\" 2>/dev/null; then printf '\\nPWF_OBS_JOB=%s PWF_JOB_TOKEN=secret-token\\n' \"$__pwf_obs_pid\"; fi\n" +
    "done\n" +
    "exit \"$__pwf_obs_ec\"";
  const prompt = composePrompt({
    ask: { prompt: "Find who caused the lantern crash", kinds: ["cause"], senses: ["hearing"] },
    reply: "The lantern crash came from the timeout.",
    docket: { senses: ["hearing"], asks: [] },
    evidence: [
      { name: "bash", status: "completed", input: { command: wrapped }, output: big },
      { name: "web_search", status: "completed", input: { query: "lantern crash timeout" },
        output: "WEB-HEAD " + "w".repeat(5000) + " WEB-TAIL" },
    ],
  });
  assert.match(prompt, /1\. bash \(completed\)/);
  assert.match(prompt, /2\. web_search \(completed\)/);
  assert.match(prompt, /lantern crash timeout/, "web_search input is listed");
  assert.match(prompt, /WEB-HEAD/);
  assert.match(prompt, /WEB-TAIL/, "web_search output is not dropped or head-only");
  assert.match(prompt, /output cut:/, "the 20000 char listing is cut explicitly");
  assert.match(prompt, /cut does not mean not done/i);
  assert.doesNotMatch(prompt, /PWF_JOB_TOKEN|PWF_OBS_JOB|secret-token/, "wrapper env markers leave the shown input");
  assert.match(prompt, /git log -p -1/, "the real command is still shown");
  assert.equal(prompt.includes(big), false, "long output is cut on its own");
  assert.ok(prompt.length < 60000);
});

test("unjudged records never satisfy shouldContinue, pass, or close", async () => {
  const { isJudged, shouldContinue, verdictRecord } = await import("../pwf/plugin/jury.ts");
  const unjudged = verdictRecord({ verdict: null, diagnostic: "no verdict", attempt: 2 });
  assert.equal(unjudged.status, "unjudged");
  assert.equal(unjudged.attempt, 2);
  assert.equal(isJudged(unjudged), false);
  assert.equal(shouldContinue(unjudged), false);
  assert.equal(shouldContinue({ status: "unjudged", verdict: { ok: "no", reason: "x" } }), false);
  const judged = verdictRecord({ verdict: { ok: "no", reason: "bad", notes: "none" }, attempt: 2 });
  assert.equal(judged.status, "judged");
  assert.equal(shouldContinue(judged), true);
});

test("peer/row tags always seat the jury with asks and are never sampled", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-w5-peer";
  const host = await createHost(project, session);
  const id = "20260101090000-42";
  await host.emit("input", { source: "interactive", text:
    `[agent-msg from=peer-z 09:00Z] Long message, read it by running: agent-say show ${id}. If you answer, run the shell command: agent-say --from pi peer-z "<your reply>"` });
  const body = "Why did the lantern crash when the batch runs?\n1. Investigate the crash\n2. Explain the cause";
  await host.emit("tool_execution_end", { toolName: "bash", toolCallId: "c-show", isError: false,
    args: { command: `agent-say show ${id}` },
    result: { content: [{ type: "text", text: `## [peer-z -> pi 2026-01-01T09:00:00Z] #${id}\n${body}\n` }] } });
  const issue = loadLatestWork(project, session)!.issue;
  assert.ok(issue.senses.includes("hearing"));
  await host.emit("turn_end", turnEnd("Checked the crash and fixed it."));
  const calls = jurorCalls(starts);
  assert.equal(calls.length, 1, "peer row tags seat the juror with audit and blind at 0");
  assert.match(calls[0].prompt, /## docket\nsenses: [^\n]*hearing/);
  assert.match(calls[0].prompt, /## docket\nsenses: [^\n]*asks/);
  const records = juryRecords(project, session);
  assert.equal(records.at(-1).sampled, false, "a row/peer docket is always tried, not sampled");
  assert.equal(records.at(-1).status, "judged");
  await host.shutdown();
});

test("busy deferral snapshots, drains once when idle, and wakes via sendMessage steer", { concurrency: false }, async (t) => {
  const { root, agent, project, heavy } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_JUROR_MODE = "no";
  const session = "ses-w5-busy";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
  writeFileSync(join(heavy, "state.json"), JSON.stringify({
    version: 1, active: [{ id: "h-w5", pid: process.pid, session, state: "active" }], queue: [], notices: [],
  }, null, 2) + "\n");
  await host.emit("turn_end", turnEnd("391"));
  assert.equal(jurorCalls(starts).length, 0, "busy turn does not judge immediately");
  assert.ok(existsSync(join(project, ".pi", "workforce", "jury", `${session}.pending.json`)),
    "pending snapshot is persisted");
  writeFileSync(join(heavy, "state.json"), JSON.stringify({
    version: 1, active: [], queue: [], notices: [],
  }, null, 2) + "\n");
  await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
  await waitFor(() => jurorCalls(starts).length === 1, 4000, "deferred jury drain");
  await waitFor(() => host.messages.some((entry: any) => entry.message?.customType === "workforce-jury-no"), 4000, "wake");
  const wake = host.messages.find((entry: any) => entry.message?.customType === "workforce-jury-no");
  assert.equal(wake.options.triggerTurn, true);
  assert.equal(wake.options.deliverAs, "steer");
  assert.match(wake.message.content, /Stop hook reported a problem/);
  const records = juryRecords(project, session);
  assert.equal(records.length, 1, "deferred snapshot is judged once");
  assert.equal(records[0].status, "judged");
  assert.equal(records[0].attempt, 1);
  await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(jurorCalls(starts).length, 1, "drained snapshot is not judged twice");
  await host.shutdown();
});

test("no-verdict retries once, records unjudged visibly, and leaves the row open; retry success records judged", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_JUROR_MODE = "noverdict";
  const session = "ses-w5-unjudged";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
  const event = turnEnd("391");
  const result = await host.emit("turn_end", event);
  assert.equal(jurorCalls(starts).length, 2, "runJuror is retried exactly once");
  const records = juryRecords(project, session);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "unjudged");
  assert.equal(records[0].attempt, 2);
  assert.equal(records[0].verdict, null);
  assert.ok(records[0].diagnostic);
  assert.ok(host.statuses.some((entry) => entry.name === "workforce-jury" && /unjudged/.test(String(entry.value))));
  assert.ok(host.notifications.some((entry) => /unjudged/.test(entry.message)));
  assert.equal(customEntries(result, event).some((entry: any) =>
    entry.customType === "workforce-jury" || entry.customType === "workforce-jury-no"), false,
  "unjudged is visible via status/notify, not a trailing custom message");
  const work = loadLatestWork(project, session)!;
  assert.equal(work.issue.state, "open", "unjudged leaves the issue open");
  assert.equal(work.issue.items[0].status, "open", "unjudged leaves the row open");
  await host.shutdown();

  process.env.PWF_JUROR_MODE = "retry-ok";
  process.env.PWF_JUROR_FLAG = join(root, "retry-flag");
  const sessionTwo = "ses-w5-retry-ok";
  const hostTwo = await createHost(project, sessionTwo);
  await hostTwo.emit("input", { source: "interactive", text: "Check this question: what is 8 times 9? Just the number." });
  await hostTwo.emit("turn_end", turnEnd("72"));
  assert.equal(jurorCalls(starts).length, 4, "the retrying turn ran two jurors");
  const retried = juryRecords(project, sessionTwo).at(-1);
  assert.equal(retried.status, "judged");
  assert.equal(retried.attempt, 2);
  assert.equal(retried.verdict.ok, "yes");
  await hostTwo.shutdown();
});

test("the reply ending the turn that closed the row is judged and its digest stored; later turns are skipped", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-w5-closing-reply";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
  const work = loadLatestWork(project, session)!;
  const item = work.issue.items[0].ask;
  await host.tools.get("workforce_done").execute("c-done",
    { item, status: "done", proof: "computed it" }, undefined, undefined, host.ctx);
  assert.equal(loadIssue(project, session, work.issue.id).state, "closed");
  await host.emit("turn_end", turnEnd("391"));
  assert.equal(jurorCalls(starts).length, 1, "the closing reply is judged in the same turn");
  assert.match(jurorCalls(starts)[0].prompt, /391/);
  const answered = loadIssue(project, session, work.issue.id);
  assert.equal(answered.answerDigest, replyDigest("391"), "the closing reply digest replaces the proof digest");
  await host.emit("turn_end", turnEnd("later chatter"));
  assert.equal(jurorCalls(starts).length, 1, "only later turns are skipped");
  await host.shutdown();
});

test("missing-evidence jury continuation asks for evidence first and names unused instruments", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installAgent(agent, "researcher");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_JUROR_MODE = "missing";
  const session = "ses-w5-missing-evidence";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Why did the lantern crash when the batch runs? Explain the cause." });
  await host.emit("tool_execution_end", { toolName: "bash", toolCallId: "c-log", isError: false,
    args: { command: "git log --oneline -1" }, result: { content: [{ type: "text", text: "abc123" }] } });
  const event = turnEnd("The cause was the timeout.");
  const result = await host.emit("turn_end", event);
  const no = customEntries(result, event).find((entry: any) => entry.customType === "workforce-jury-no");
  assert.ok(no, "negative verdict sends the continuation");
  assert.match(no.content, /Fetch the evidence first/);
  assert.match(no.content, /On this machine, unused:/);
  assert.match(no.content, /web search — unused/);
  assert.doesNotMatch(no.content, /Correct the claim/);
  await host.shutdown();
});

test("shutdown with a pending snapshot records unjudged visibly instead of dropping or passing it", { concurrency: false }, async (t) => {
  const { root, agent, project, heavy } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-w5-shutdown";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
  writeFileSync(join(heavy, "state.json"), JSON.stringify({
    version: 1, active: [{ id: "h-shutdown", pid: process.pid, session, state: "active" }], queue: [], notices: [],
  }, null, 2) + "\n");
  await host.emit("turn_end", turnEnd("391"));
  await host.shutdown();
  assert.equal(jurorCalls(starts).length, 0, "shutdown never runs a juror");
  const records = juryRecords(project, session);
  assert.ok(records.length >= 1);
  assert.equal(records.at(-1).status, "unjudged");
  assert.match(records.at(-1).diagnostic, /shut down/);
  assert.ok(host.notifications.some((entry) => /unjudged/.test(entry.message)));
});

test("an interim running reply with the row open is not judged; the final reply after the script ends is judged once", { concurrency: false }, async (t) => {
  const { root, agent, project, heavy } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-w5-interim-running";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Run the report script and explain its result: what is 17 times 23?" });
  await host.emit("tool_execution_end", { toolName: "bash", toolCallId: "c-report-1", isError: false,
    args: { command: "python3 report.py" }, result: { content: [{ type: "text", text: "tick 10" }] } });
  writeHeavy(heavy, session, true);
  await host.emit("turn_end", turnEnd("report.py has not ended, the log ends at tick 10"));
  assert.equal(jurorCalls(starts).length, 0, "a running-only reply with the row open is not judged");
  assert.equal(pendingEntries(project, session).length, 0, "no interim snapshot is held");
  writeHeavy(heavy, session, false);
  await host.emit("tool_execution_end", { toolName: "bash", toolCallId: "c-report-2", isError: false,
    args: { command: "tail report.log" }, result: { content: [{ type: "text", text: "tick 12: answer 391" }] } });
  await host.emit("turn_end", turnEnd("The script ended; the report says 391."));
  const calls = jurorCalls(starts);
  assert.equal(calls.length, 1, "only the final reply is judged");
  assert.match(calls[0].prompt, /## reply\nThe script ended; the report says 391\./);
  assert.match(calls[0].prompt, /## already told the user[\s\S]*report\.py has not ended/,
    "the earlier interim reply is history, not the judged reply");
  assert.equal(juryRecords(project, session).length, 1);
  await host.shutdown();
});

test("pending snapshots copy evidence and a later reply for the same issue replaces the held one", { concurrency: false }, async (t) => {
  const { root, agent, project, heavy } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  const session = "ses-w5-pending-copy";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
  await host.emit("tool_execution_end", { toolName: "read", toolCallId: "c-first", isError: false,
    args: { path: "first.txt" }, result: { content: [{ type: "text", text: "FIRST-EVIDENCE" }] } });
  writeHeavy(heavy, session, true);
  await host.emit("turn_end", turnEnd("First held answer."));
  let pending = pendingEntries(project, session);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].reply, "First held answer.");
  assert.equal(pending[0].evidence.length, 1, "snapshot starts with the first call");
  await host.emit("tool_execution_end", { toolName: "read", toolCallId: "c-later", isError: false,
    args: { path: "later.txt" }, result: { content: [{ type: "text", text: "LATER-EVIDENCE" }] } });
  writeHeavy(heavy, session, false);
  await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
  await waitFor(() => jurorCalls(starts).length === 1, 4000, "first deferred snapshot judged");
  const firstPrompt = jurorCalls(starts)[0].prompt;
  assert.match(firstPrompt, /FIRST-EVIDENCE/);
  assert.doesNotMatch(firstPrompt, /LATER-EVIDENCE/, "a later tool call does not leak into the copied snapshot");
  await host.shutdown();

  const sessionTwo = "ses-w5-pending-replace";
  const hostTwo = await createHost(project, sessionTwo);
  const before = jurorCalls(starts).length;
  await hostTwo.emit("input", { source: "interactive", text: "Check this question: what is 8 times 9? Just the number." });
  writeHeavy(heavy, sessionTwo, true);
  await hostTwo.emit("turn_end", turnEnd("First held answer."));
  assert.equal(pendingEntries(project, sessionTwo)[0].reply, "First held answer.");
  await hostTwo.emit("turn_end", turnEnd("Second held answer."));
  const held = pendingEntries(project, sessionTwo);
  assert.equal(held.length, 1, "a later reply for the same issue replaces the held snapshot");
  assert.equal(held[0].reply, "Second held answer.");
  writeHeavy(heavy, sessionTwo, false);
  await hostTwo.emit("turn_end", turnEnd("Final answer 72."));
  const calls = jurorCalls(starts);
  assert.equal(calls.length - before, 1, "only the newest reply is judged");
  assert.match(calls.at(-1).prompt, /## reply\nFinal answer 72\./);
  assert.match(calls.at(-1).prompt,
    /## already told the user[\s\S]*First held answer\.[\s\S]*Second held answer\./,
    "earlier replies are supplied as history, not as the judged reply");
  assert.equal(juryRecords(project, sessionTwo).length, 1);
  await hostTwo.shutdown();
});

test("unjudged verdict on a closed row says not judged and does not reopen it", { concurrency: false }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "juror");
  installFakePi(root);
  const starts = join(root, "starts.jsonl");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_JUROR_MODE = "noverdict";
  const session = "ses-w5-unjudged-closed";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Check this question: what is 17 times 23? Just the number." });
  const work = loadLatestWork(project, session)!;
  const item = work.issue.items[0].ask;
  await host.tools.get("workforce_done").execute("c-done",
    { item, status: "done", proof: "computed it" }, undefined, undefined, host.ctx);
  assert.equal(loadIssue(project, session, work.issue.id).state, "closed");
  await host.emit("turn_end", turnEnd("391"));
  assert.equal(juryRecords(project, session).at(-1).status, "unjudged");
  assert.ok(host.notifications.some((entry) => /not judged/.test(entry.message)),
    "the warning says the reply was not judged");
  assert.equal(host.notifications.some((entry) => /row stays open/.test(entry.message)), false,
    "the warning does not claim the row stays open");
  assert.equal(loadIssue(project, session, work.issue.id).state, "closed", "unjudged does not reopen the issue");
  await host.shutdown();
});
