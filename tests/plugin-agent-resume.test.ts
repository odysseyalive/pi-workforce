// The main session continues a finished agent (`resume` of the subagent tool), and what it hears of a cut one.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderTranscriptLines } from "../pwf/plugin/agent-view.ts";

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
const { createIssue, loadIssue } = await import("../pwf/plugin/issues.ts");

const SESSION = "session-main";

// Answers every prompt with DONE:<prompt>. HOLD waits for the release file, CUT is aborted at the
// cap, LEFT answers on the last step after a notice, LAST answers on it without one.
const FAKE_PI = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const log = (value) => fs.appendFileSync(process.env.PWF_RECORDS, JSON.stringify(value) + "\\n");
const id = args[args.indexOf("--session-id") + 1];
log({ kind: "start", id, steps: process.env.PI_WORKFORCE_STEPS || "", model: args[args.indexOf("--model") + 1] });
let buffer = ""; let prompted = false;
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buffer += chunk; let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type === "steer") {
      log({ kind: "steer", message: record.message, cap: JSON.parse(fs.readFileSync(process.env.PI_WORKFORCE_STEPS_FILE, "utf8")).cap });
      emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: record.message }] } });
    }
    if (record.type !== "prompt" || prompted) continue;
    prompted = true;
    const text = String(record.message);
    log({ kind: "prompt", id, message: text });
    emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
    emit({ type: "session", id });
    emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
    const finish = () => {
      if (text.includes("CUT") || text.includes("LEFT")) process.stderr.write("PWF_STEP_CAP_WARNING: sent\\n");
      if (text.includes("CUT")) process.stderr.write("PWF_STEP_CAP_REACHED: step cap reached\\n");
      if (text.includes("LEFT") || text.includes("LAST")) process.stderr.write("PWF_STEP_CAP_COMPLETED: completed on the last allowed step\\n");
      const content = [{ type: "text", text: "DONE:" + text }];
      if (text.includes("CUT")) content.push({ type: "toolCall", id: "t", name: "read", arguments: { path: "x" } });
      emit({ type: "message_end", message: { role: "assistant", content } });
      emit({ type: "agent_settled", aborted: false });
      process.stdin.pause(); process.stdin.destroy();
    };
    const wait = () => (!text.includes("HOLD") || fs.existsSync(process.env.PWF_RELEASE)) ? finish() : setTimeout(wait, 15);
    wait();
  }
});
`;

async function waitFor(check: () => boolean, label: string, timeoutMs = 6000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function boot(t: any, options: { steps?: number } = {}) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(PI_WORKFORCE_|PWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-agent-resume-"));
  const [home, agentDir, project, bin] = ["home", "agent", "project", "bin"].map((name) => join(root, name));
  const agents = join(agentDir, "workforce", "agents");
  for (const directory of [home, agents, project, bin]) mkdirSync(directory, { recursive: true });
  for (const name of ["coder", "writer", "juror"]) {
    writeFileSync(join(agents, `${name}.md`), `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\n` +
      `spawn: false\nreadonly: true\nsteps: ${options.steps ?? 10}\n---\nWork.\n`);
  }
  const records = join(root, "records.jsonl");
  const release = join(root, "release");
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: agentDir, WORKFORCE_SUBAGENTS_DIR: join(root, "slots"),
    PWF_RECORDS: records, PWF_RELEASE: release, PATH: `${bin}:${process.env.PATH}` });
  writeFileSync(join(bin, "pi"), FAKE_PI, { mode: 0o755 });
  const issue = createIssue(project, SESSION, "Resume task").issue.id;
  const tools = new Map<string, any>();
  const handlers = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const runtime = subagent.registerSubagentTool({
    on(name: string, handler: any) { handlers.set(name, handler); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendMessage(message: any, sent: any) { messages.push({ message, options: sent }); },
  } as any);
  const ctxOf = (session: string): any => ({
    cwd: project, hasUI: true, mode: "rpc", model: { provider: "stub", id: "model" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
  });
  const ctx = ctxOf(SESSION);
  t.after(async () => {
    writeFileSync(release, "go");
    await handlers.get("session_shutdown")?.({}, ctx);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  const call = (params: any, session = SESSION) => tools.get("subagent").execute("call",
    { agent: "coder", description: "test child", ...params }, undefined, undefined, ctxOf(session));
  const rows = (kind: string): any[] => {
    try {
      return readFileSync(records, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.kind === kind);
    } catch { return []; }
  };
  /** Runs one call to its delivered result. */
  const run = async (params: any) => {
    const count = messages.length;
    const started = await call(params);
    assert.equal(started.details.status, "running", started.content[0].text);
    await waitFor(() => messages.length > count && runtime.liveAgents().length === 0, "result");
    return { id: started.details.spawnId, started, ...messages[messages.length - 1] };
  };
  const spawnRow = (id: string) => loadIssue(project, SESSION, issue).spawns.find((row: any) => row.id === id);
  const userWrites = async (id: string, text: string) => {
    const count = messages.length;
    const sent = await runtime.sendAgentMessage(ctx, id, text, SESSION);
    assert.equal(sent.ok, true, sent.error);
    if (sent.mode === "resume") await waitFor(() => messages.length > count, "result after the user's message");
    return messages[messages.length - 1];
  };
  return { project, runtime, ctx, messages, release, issue, call, rows, run, spawnRow, userWrites };
}

const options = { concurrency: false, timeout: 20000 };
const refusedText = (result: any): string => {
  assert.equal(result.details.status, "refused", result.content[0].text);
  assert.notEqual(result.isError, true, "a refusal is an ordinary answer");
  return result.content[0].text;
};

test("the main session continues a finished agent in the same child session", options, async (t) => {
  const h = await boot(t);
  const first = await h.run({ prompt: "first order" });
  assert.equal(h.spawnRow(first.id)?.state, "returned");
  const started = await h.call({ resume: first.id, prompt: "HOLD next action\nIssue: i1 items 1" });
  assert.equal(started.details.spawnId, first.id);
  assert.match(started.content[0].text, new RegExp(`^Subagent coder continued in background as ${first.id} `));
  await waitFor(() => h.rows("prompt").length === 2, "second prompt");
  assert.equal(h.spawnRow(first.id)?.state, "running");
  assert.equal(h.runtime.liveAgents().length, 1);
  assert.deepEqual(h.rows("start").map((row) => [row.id, row.steps]), [[first.id, "10"], [first.id, "20"]]);
  assert.equal(h.rows("start")[1].model, h.rows("start")[0].model);
  assert.equal(h.rows("prompt")[1].message, "HOLD next action", "the order line is not part of the prompt");
  writeFileSync(h.release, "go");
  await waitFor(() => h.messages.length === 2, "second result");
  assert.equal(h.messages[1].options.triggerTurn, true, "the result starts a turn");
  assert.equal(h.messages[1].message.content, `Subagent coder (${first.id}) completed.\nDONE:HOLD next action`);
  assert.equal(h.spawnRow(first.id)?.state, "returned");
  assert.equal(loadIssue(h.project, SESSION, h.issue).spawns.length, 1, "no second spawn row");
});

test("text of the main session is never shown as the user's, whatever the user typed before and after", options, async (t) => {
  const h = await boot(t);
  const { id } = await h.run({ prompt: "first order" });
  const before = await h.userWrites(id, "same words");
  assert.deepEqual(before.message.details.userMessages, ["same words"]);
  assert.equal(before.options.triggerTurn, false);
  await waitFor(() => h.runtime.liveAgents().length === 0, "the user's run");

  // The same words from both sides: the data keeps them apart, not the text.
  const main = await h.run({ resume: id, prompt: "same words" });
  assert.deepEqual(main.message.details.userMessages, []);
  assert.doesNotMatch(main.message.content, /User messages to the agent|typed these messages/);
  assert.equal(main.options.triggerTurn, true);

  // The user writes while the run of the main session is going.
  await h.call({ resume: id, prompt: "HOLD main words" });
  await waitFor(() => h.rows("prompt").length === 4, "fourth prompt");
  await h.userWrites(id, "typed meanwhile");
  await waitFor(() => h.rows("steer").length === 1, "steer");
  assert.equal(h.rows("steer")[0].cap, 50, "one allowance for each message, of the user and of the main session");
  const count = h.messages.length;
  writeFileSync(h.release, "go");
  await waitFor(() => h.messages.length > count, "mixed result");
  const mixed = h.messages[h.messages.length - 1];
  assert.deepEqual(mixed.message.details.userMessages, ["typed meanwhile"]);
  assert.ok(mixed.message.content.startsWith(`${subagent.formatAgentUserMessagesSection(["typed meanwhile"])}\n\nSubagent `));
  assert.equal(mixed.options.triggerTurn, true);
  await waitFor(() => h.runtime.liveAgents().length === 0, "the mixed run");

  const after = await h.userWrites(id, "typed after");
  assert.deepEqual(after.message.details.userMessages, ["typed after"]);
  assert.equal(after.options.triggerTurn, false, "a run the user continued starts no turn");

  const transcript = h.runtime.agentTranscript(id)!;
  const shown = transcript.entries.filter((entry) => entry.kind === "user").map((entry) => [entry.from, entry.text]);
  assert.deepEqual(shown.slice(1), [[undefined, "same words"], ["main", "same words"], ["main", "HOLD main words"],
    [undefined, "typed meanwhile"], [undefined, "typed after"]]);
  const theme: any = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const lines = renderTranscriptLines(transcript, { width: 80, theme, name: "coder", spawnId: id });
  assert.ok(lines.some((line) => line.includes("main> HOLD main words")));
  assert.equal(lines.some((line) => line.includes("user> HOLD main words")), false);
  assert.ok(lines.some((line) => line.includes("user> typed meanwhile")));
});

test("a resume that cannot be is refused with one plain sentence", options, async (t) => {
  const h = await boot(t);
  assert.equal(refusedText(await h.call({ resume: "wf-0-none", prompt: "go on" })),
    "No finished agent wf-0-none is kept any more; start a new agent with what is left.");

  const { id } = await h.run({ prompt: "first order" });
  assert.equal(refusedText(await h.call({ agent: "writer", resume: id, prompt: "go on" })),
    `Agent ${id} is a coder, not a writer; name coder to continue it.`);
  assert.equal(refusedText(await h.call({ resume: id, prompt: "go on" }, "session-other")),
    `Agent ${id} belongs to another session and cannot be continued from this one.`);
  assert.equal(refusedText(await h.call({ resume: id, prompt: " \n" })),
    `The prompt is empty; write the next action for agent ${id}.`);

  await h.call({ resume: id, prompt: "HOLD go on" });
  assert.equal(refusedText(await h.call({ resume: id, prompt: "go on" })),
    `Agent ${id} is still running; its result arrives by itself.`);
  await waitFor(() => h.rows("prompt").length === 2, "running again");
  await h.runtime.stopAgent(h.ctx, id, SESSION);
  assert.equal(refusedText(await h.call({ resume: id, prompt: "go on" })),
    `The user stopped agent ${id}, so it is not continued.`);

  const other = await h.run({ prompt: "second order" });
  await h.runtime.stopAllAgents(h.ctx, SESSION); // the user takes the finished agent off the list
  assert.match(refusedText(await h.call({ resume: other.id, prompt: "go on" })), /^The user stopped agent /);

  const juror = await h.run({ agent: "juror", prompt: "judge" });
  assert.equal(refusedText(await h.call({ agent: "juror", resume: juror.id, prompt: "go on" })),
    "A juror is not continued; each one judges once.");
  assert.match(refusedText(await h.call({ resume: juror.id, prompt: "go on" })), /^A juror is not continued/);
  assert.equal(h.rows("start").length, 4, "no refused call started a child");
});

test("a blank resume is a new agent", options, async (t) => {
  const h = await boot(t);
  const first = await h.run({ prompt: "first order" });
  assert.notEqual((await h.run({ resume: "", prompt: "second order" })).id, first.id);
});
