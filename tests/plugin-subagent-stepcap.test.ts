import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssue, loadIssue } from "../pwf/plugin/issues.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const subagent = await import("../pwf/plugin/subagent.ts");

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function withStepCapEnv(t: any, cap: number): { handlers: Map<string, Function[]>; aborts: number[] } {
  const saved = {
    CHILD: process.env.PI_WORKFORCE_CHILD,
    STEPS: process.env.PI_WORKFORCE_STEPS,
  };
  process.env.PI_WORKFORCE_CHILD = "worker";
  process.env.PI_WORKFORCE_STEPS = String(cap);
  t.after(() => {
    restoreEnv("PI_WORKFORCE_CHILD", saved.CHILD);
    restoreEnv("PI_WORKFORCE_STEPS", saved.STEPS);
  });
  const handlers = new Map<string, Function[]>();
  const aborts: number[] = [];
  const pi = {
    on(name: string, handler: Function) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
  };
  subagent.registerNestedStepCap(pi as any);
  return { handlers, aborts };
}

function turnEvent(text: string): any {
  return {
    entries: [],
    message: { role: "assistant", content: text ? [{ type: "text", text }] : [] },
    toolResults: text ? [] : [],
  };
}

test("step cap warning scheduling covers ordinary and tiny caps", () => {
  assert.equal(subagent.stepCapWarningTurn(1), 0);
  assert.equal(subagent.stepCapWarningTurn(2), 1);
  assert.equal(subagent.stepCapWarningTurn(3), 2);
  assert.equal(subagent.stepCapWarningTurn(5), 4);
  assert.equal(subagent.stepCapWarningTurn(40), 32);
  assert.equal(subagent.stepCapWarningTurn(80), 64);
  assert.match(subagent.stepCapWarning(4, 5), /wrap up|answer/i);
  assert.match(subagent.stepCapWarning(4, 5), /5/);
});

test("nested step cap warns before the cap, then aborts with a stderr marker", { concurrency: false }, async (t) => {
  const { handlers, aborts } = withStepCapEnv(t, 5);
  const turnEnd = handlers.get("turn_end")![0];
  let marker = "";
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: any) => { marker += String(chunk); return true; }) as any;
  t.after(() => { process.stderr.write = originalWrite; });
  const ctx = { abort: async () => { aborts.push(1); } };
  let warning: any;
  for (let turn = 1; turn <= 5; turn += 1) {
    const result = await turnEnd(turnEvent(turn < 5 ? `turn-${turn}` : ""), ctx);
    if (turn === 2) warning = result; // three before the cap; the 80% notice of turn 4 is spent with it
    if (turn !== 2) assert.equal(result, undefined);
  }
  assert.ok(warning?.entries?.some((entry: any) =>
    entry.type === "custom_message" &&
    entry.customType === subagent.STEP_CAP_WARNING_TYPE &&
    /RETURN NOW/.test(entry.content)));
  assert.equal(warning.entries[0].customType, subagent.STEP_CAP_WARNING_TYPE);
  assert.equal(aborts.length, 1);
  assert.match(marker, /PWF_STEP_CAP_REACHED/);
  assert.match(subagent.parseStepCapReason(marker) ?? "", /step cap reached/);
  assert.equal(subagent.parseStepCapWarning(marker), true);
});

/** Every notice of a run that never answers, as [turn, which one]. */
async function noticesOf(handlers: Map<string, Function[]>, from: number, to: number): Promise<any[]> {
  const heard: any[] = [];
  for (let turn = from; turn <= to; turn += 1) {
    const result = await handlers.get("turn_end")![0](turnEvent(""), { abort: async () => { heard.push([turn, "abort"]); } });
    for (const entry of result?.entries ?? []) {
      heard.push([turn, /RETURN NOW/.test(entry.content) ? "final" : "warn"]);
    }
  }
  return heard;
}

test("the last notice comes three steps before the cap and spends the 80% one when both are due", { concurrency: false }, async (t) => {
  const originalWrite = process.stderr.write;
  process.stderr.write = (() => true) as any;
  t.after(() => { process.stderr.write = originalWrite; });
  const expected: Record<number, any[]> = {
    2: [[1, "warn"]], 3: [[2, "warn"]],
    4: [[1, "final"]], 5: [[2, "final"]], 10: [[7, "final"]], 15: [[12, "final"]],
    16: [[13, "final"]], 20: [[16, "warn"], [17, "final"]], 40: [[32, "warn"], [37, "final"]],
  };
  for (const [cap, notices] of Object.entries(expected)) {
    const { handlers } = withStepCapEnv(t, Number(cap));
    assert.deepEqual(await noticesOf(handlers, 1, Number(cap)), [...notices, [Number(cap), "abort"]], `cap ${cap}`);
  }
});

test("both notices come again when a message extends the cap", { concurrency: false }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pwf-final-notice-"));
  const originalWrite = process.stderr.write;
  process.stderr.write = (() => true) as any;
  t.after(() => {
    process.stderr.write = originalWrite;
    delete process.env.PI_WORKFORCE_STEPS_FILE;
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, "steps.json");
  subagent.writeStepCapFile(file, 20, 0);
  process.env.PI_WORKFORCE_STEPS_FILE = file;
  const { handlers } = withStepCapEnv(t, 20);
  assert.deepEqual(await noticesOf(handlers, 1, 18), [[16, "warn"], [17, "final"]]);
  subagent.writeStepCapFile(file, 20, 1);
  assert.deepEqual(await noticesOf(handlers, 19, 40), [[32, "warn"], [37, "final"], [40, "abort"]]);
});

test("the texts of both notices", { concurrency: false }, async (t) => {
  assert.equal(subagent.stepCapFinalNotice(37, 40),
    "STEP BUDGET: 37 of 40 steps used. RETURN NOW with whatever exists. Verify nothing more. " +
    "If the artifact is not written, write it in one call, then reply: what is done, what is left, " +
    "what must not be redone. A partial account beats one the limit cuts off.");
  assert.equal(subagent.stepCapWarning(32, 40),
    "STEP BUDGET: you have used 32 of 40 steps. Wrap up now and answer with what is done, " +
    "what is left, and what must not be redone before the step cap (40) is reached. " +
    "Whoever sent you can continue this same session with a fresh allowance.");
  // An agent that waits inside its caller's own turn is not kept, so it is not promised more.
  assert.doesNotMatch(subagent.stepCapWarning(32, 40, false), /fresh allowance/);
  const originalWrite = process.stderr.write;
  process.stderr.write = (() => true) as any;
  t.after(() => { process.stderr.write = originalWrite; });
  const { handlers } = withStepCapEnv(t, 2);
  const result = await handlers.get("turn_end")![0](turnEvent(""), {});
  assert.equal(result.entries[0].content, subagent.stepCapWarning(1, 2, false));
});

test("a run that heard only the last notice is partial at the cap", { concurrency: false }, async (t) => {
  let marker = "";
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: any) => { marker += String(chunk); return true; }) as any;
  t.after(() => { process.stderr.write = originalWrite; });
  const { handlers } = withStepCapEnv(t, 4);
  const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Left: one file" }] };
  for (let turn = 1; turn <= 3; turn += 1) await handlers.get("turn_end")![0](turnEvent(""), {});
  await handlers.get("turn_end")![0]({ entries: [], message, toolResults: [] }, {});
  assert.equal(subagent.summarizeChildRun({ events: [{ type: "message_end", message }], stderr: marker,
    outcome: { code: 0, signal: null } }).status, "partial");
});

test("a one-step cap warns at run start in the system section and aborts turn one", { concurrency: false }, async (t) => {
  const { handlers, aborts } = withStepCapEnv(t, 1);
  const before = handlers.get("before_agent_start")![0];
  const sections: Record<string, string> = {};
  await before({ systemPromptOptions: { sections }, systemPrompt: "base" });
  assert.match(sections["workforce-step-budget"], /wrap up|answer/i);
  const turnEnd = handlers.get("turn_end")![0];
  let marker = "";
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: any) => { marker += String(chunk); return true; }) as any;
  t.after(() => { process.stderr.write = originalWrite; });
  await turnEnd(turnEvent(""), { abort: async () => { aborts.push(1); } });
  assert.equal(aborts.length, 1);
  assert.match(marker, /step cap reached/);
});


test("a child answering on its final allowed step is completed with a partial note", { concurrency: false }, async (t) => {
  const { handlers, aborts } = withStepCapEnv(t, 1);
  const turnEnd = handlers.get("turn_end")![0];
  let marker = "";
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: any) => { marker += String(chunk); return true; }) as any;
  t.after(() => { process.stderr.write = originalWrite; });
  const finalMessage = {
    role: "assistant", stopReason: "stop",
    content: [{ type: "text", text: "FINAL_AT_CAP" }],
  };
  await turnEnd({ entries: [], message: finalMessage, toolResults: [] }, { abort: async () => { aborts.push(1); } });
  assert.equal(aborts.length, 0, "a final answer at the cap must not abort");
  assert.match(marker, /PWF_STEP_CAP_COMPLETED/);

  const completed = subagent.summarizeChildRun({
    events: [{ type: "message_end", message: finalMessage }],
    stderr: `${subagent.STEP_CAP_COMPLETED_MARKER}: completed on the last allowed step (cap 1)\n`,
    outcome: { code: 0, signal: null },
  });
  assert.equal(completed.status, "completed");
  assert.equal(completed.finalText, "FINAL_AT_CAP");
  assert.match(completed.partialNote ?? "", /last allowed step/);
  assert.equal(completed.error, undefined);
  const output = subagent.formatSubagentOutput({
    status: "completed", spawnId: "x", finalText: "FINAL_AT_CAP", exitCode: 0,
    partialNote: completed.partialNote,
  });
  assert.match(output, /FINAL_AT_CAP/);
  assert.match(output, /Partial note:/);

  // An old-style cap marker alongside a real final answer is also completed, not aborted.
  const legacy = subagent.summarizeChildRun({
    events: [{ type: "message_end", message: finalMessage }],
    stderr: `${subagent.STEP_CAP_MARKER}: step cap reached\n`,
    outcome: { code: 0, signal: null },
  });
  assert.equal(legacy.status, "completed");
  assert.match(legacy.partialNote ?? "", /step cap reached/);
});

test("a wrapped-up child at the step cap is partial with a Left note, not completed", { concurrency: false }, async (t) => {
  const { handlers, aborts } = withStepCapEnv(t, 2);
  const turnEnd = handlers.get("turn_end")![0];
  let marker = "";
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: any) => { marker += String(chunk); return true; }) as any;
  t.after(() => { process.stderr.write = originalWrite; });
  await turnEnd({ entries: [], message: { role: "assistant", stopReason: "toolUse",
    content: [{ type: "toolCall", name: "read", arguments: { path: "f1.txt" } }] },
    toolResults: [] }, { abort: async () => { aborts.push(1); } });
  assert.equal(subagent.parseStepCapWarning(marker), true);
  await turnEnd({ entries: [], message: { role: "assistant", stopReason: "stop",
    content: [{ type: "text", text: "Left: read f2.txt and continue" }] },
    toolResults: [] }, { abort: async () => { aborts.push(1); } });
  assert.equal(aborts.length, 0);
  marker += `${subagent.STEP_CAP_COMPLETED_MARKER}: completed on the last allowed step (cap 2)\n`;
  const result = subagent.summarizeChildRun({
    events: [{ type: "message_end", message: { role: "assistant", stopReason: "stop",
      content: [{ type: "text", text: "Left: read f2.txt and continue" }] } }],
    stderr: marker,
    outcome: { code: 0, signal: null },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.partialNote, "wrapped up at the step cap, may be unfinished, see Left");
  assert.equal(result.error, undefined);
  const output = subagent.formatSubagentOutput({
    status: "partial", spawnId: "x", finalText: "Left: read f2.txt and continue",
    partialNote: result.partialNote, exitCode: 0,
  });
  assert.match(output, /Left: read f2\.txt and continue/);
  assert.match(output, /wrapped up at the step cap, may be unfinished, see Left/);
});

test("completed children keep their final answer, while aborted/capped children keep partial text", () => {
  const events = [
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "EARLIER_WORK" }] } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FINAL ANSWER" }] } },
  ];
  const completed = subagent.summarizeChildRun({
    events, stderr: "", outcome: { code: 0, signal: null },
  });
  assert.deepEqual(completed, { status: "completed", finalText: "FINAL ANSWER" });

  const capped = subagent.summarizeChildRun({
    events: [
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "PARTIAL_ONE" }] } },
      { type: "message_end", message: { role: "assistant", content: [] } },
    ],
    stderr: `${subagent.STEP_CAP_MARKER}: ${subagent.stepCapReason(5)}\n`,
    outcome: { code: 0, signal: null },
  });
  assert.equal(capped.status, "aborted");
  assert.equal(capped.partialText, "PARTIAL_ONE");
  assert.equal(capped.finalText, "PARTIAL_ONE");
  assert.match(capped.error ?? "", /step cap reached/);

  const failed = subagent.summarizeChildRun({
    events: [
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "WORK_BEFORE_FAIL" }] } },
      { type: "message_end", message: { role: "assistant", content: [] } },
    ],
    stderr: "boom\n",
    outcome: { code: 1, signal: null },
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.partialText, "WORK_BEFORE_FAIL");
  assert.match(failed.error ?? "", /boom/);
});

test("subagent tool output includes partial text and the step-cap reason, and records it on finishSpawn", { concurrency: false, timeout: 10000 }, async (t) => {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH,
    CHILD: process.env.PI_WORKFORCE_CHILD,
    STEPS: process.env.PI_WORKFORCE_STEPS,
    DEPTH: process.env.PI_WORKFORCE_DEPTH,
    SUBAGENTS_DIR: process.env.WORKFORCE_SUBAGENTS_DIR,
  };
  const root = mkdtempSync(join(tmpdir(), "pwf-subagent-cap-"));
  const project = join(root, "project");
  const agent = join(root, "agent");
  mkdirSync(project, { recursive: true });
  t.after(() => {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("PATH", saved.PATH);
    restoreEnv("PI_WORKFORCE_CHILD", saved.CHILD);
    restoreEnv("PI_WORKFORCE_STEPS", saved.STEPS);
    restoreEnv("PI_WORKFORCE_DEPTH", saved.DEPTH);
    restoreEnv("WORKFORCE_SUBAGENTS_DIR", saved.SUBAGENTS_DIR);
    rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = join(root, "subagents");
  delete process.env.PI_WORKFORCE_CHILD;
  delete process.env.PI_WORKFORCE_STEPS;
  delete process.env.PI_WORKFORCE_DEPTH;
  const agents = join(agent, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "stepper.md"),
    "---\nname: stepper\ndescription: cap test\ntools: [read]\nsteps: 1\nspawn: false\nreadonly: true\n---\nWork.\n");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/bin/sh",
    "printf '%s\\n' '{\"type\":\"session\",\"id\":\"child-cap\"}' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"PARTIAL_WORK\"}]}}' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[]}}'",
    `printf '%s\\n' '${subagent.STEP_CAP_MARKER}: ${subagent.stepCapReason(1)}' >&2`,
    "exit 0",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");

  const work = createIssue(project, "session-one", "Cap child");
  const tools = new Map<string, any>();
  const pi = {
    on() {},
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
  };
  subagent.registerSubagentTool(pi as any);
  const ctx = {
    cwd: project,
    sessionManager: { getSessionId: () => "session-one" },
    model: { provider: "stub", id: "stub" },
    thinkingLevel: "off",
  };
  const result = await tools.get("subagent").execute("call-cap", {
    agent: "stepper", prompt: "work", description: "cap test",
  }, undefined, undefined, ctx);
  const text = result.content[0].text;
  assert.equal(result.details.status, "aborted");
  assert.equal(result.details.partialText, "PARTIAL_WORK");
  assert.match(result.details.error, /step cap reached/);
  assert.match(text, /PARTIAL_WORK/);
  assert.match(text, /step cap reached/);
  assert.equal(result.isError, true);
  const spawn = loadIssue(project, "session-one", work.issue.id).spawns[0];
  assert.equal(spawn.state, "handoff");
  assert.match(spawn.error ?? "", /step cap reached/);
  assert.equal(subagent.formatSubagentOutput({
    status: "completed", spawnId: "x", finalText: "DONE", exitCode: 0,
  }), "DONE");
});
