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
    if (turn === 4) warning = result;
    if (turn !== 4) assert.equal(result, undefined);
  }
  assert.ok(warning?.entries?.some((entry: any) =>
    entry.type === "custom_message" &&
    entry.customType === subagent.STEP_CAP_WARNING_TYPE &&
    /wrap up|answer/i.test(entry.content)));
  assert.equal(warning.entries[0].customType, subagent.STEP_CAP_WARNING_TYPE);
  assert.equal(aborts.length, 1);
  assert.match(marker, /PWF_STEP_CAP_REACHED/);
  assert.match(subagent.parseStepCapReason(marker) ?? "", /step cap reached/);
  assert.equal(subagent.parseStepCapWarning(marker), true);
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
