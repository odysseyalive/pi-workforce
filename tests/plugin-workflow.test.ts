import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blueprintAskItems, currentBlueprintSteps } from "../pwf/plugin/blueprint.ts";
import { createHandoff, handoffAskItems, loadHandoff, renderJob, validateHandoff } from "../pwf/plugin/handoff.ts";
import { appendAskItems, createIssue, loadLatestWork } from "../pwf/plugin/issues.ts";
import { initialLoopState, nextLoopStep, WORKLIST_LOOP_CAP } from "../pwf/plugin/worklist-continue.ts";

function isolated(t: any): string {
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  const root = mkdtempSync(join(tmpdir(), "pwf-workflow-test-"));
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME;
    if (previous.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.PI_CODING_AGENT_DIR;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("plan/work loop alternates, caps, and stops for questions", () => {
  const asks = { items: [{ ask: "Inspect", status: "open" }] } as any;
  const loop = initialLoopState("i1", 2);
  assert.equal(nextLoopStep(loop, asks).content.includes("P1C_PLAN"), true);
  assert.equal(nextLoopStep(loop, asks).content.includes("P1C_WORK"), true);
  assert.deepEqual(nextLoopStep(loop, asks), { action: "stop", reason: "cap" });
  assert.equal(loop.count, 2);
  loop.questionStop = true;
  assert.deepEqual(nextLoopStep(loop, asks), { action: "stop", reason: "question" });
  asks.items[0].status = "done";
  assert.deepEqual(nextLoopStep(loop, asks), { action: "stop", reason: "question" });
  assert.equal(WORKLIST_LOOP_CAP, 25);
  assert.throws(() => initialLoopState("i1", 26));
});

test("handoff validates, renders, persists, loads, and deduplicates source rows", { concurrency: false }, (t) => {
  const root = isolated(t);
  const input = { version: 1, items: [
    { id: "a", kind: "open", ask: "Open task" },
    { id: "b", kind: "resume", ask: "Resume task" },
    { id: "c", kind: "decision", ask: "Choose path", note: "Human choice" },
  ] };
  assert.deepEqual(validateHandoff(input), input);
  assert.throws(() => validateHandoff({ version: 1, items: [{ id: "a", kind: "bad", ask: "x" }] }));
  assert.equal(renderJob(input.items).includes("## Decisions"), true);
  const handoff = createHandoff(root, input, "2026-12-26-test");
  const loaded = loadHandoff(join(handoff.dir, "items.json"));
  const work = createIssue(root, "session-one", "Initial task");
  const rows = handoffAskItems(loaded, "handoff-test/items.json");
  assert.equal(appendAskItems(root, "session-one", "i1", rows), 3);
  assert.equal(appendAskItems(root, "session-one", "i1", rows), 0);
  const latest = loadLatestWork(root, "session-one")!;
  assert.equal(latest.asks.items.length, 4);
  assert.equal(latest.asks.items[3].ask, "Decide: Choose path");
  assert.equal(readFileSync(join(handoff.dir, "JOB.md"), "utf8").includes("- c: Choose path"), true);
});

test("blueprint takes only the current open section and stops before its human gate", () => {
  const markdown = `# Plan\n## Done\n- [x] Finished\n## Current\n- [ ] First\n- [ ] Second\nHUMAN GATE: approve\n- [ ] After gate\n## Later\n- [ ] Later task`;
  const steps = currentBlueprintSteps(markdown);
  assert.deepEqual(steps.map((step) => step.text), ["First", "Second"]);
  const rows = blueprintAskItems(steps, "plan/test.md");
  assert.equal(rows[0].from, "plan/test.md#Current:1");
  assert.equal(rows.every((row) => row.status === "open"), true);
});
