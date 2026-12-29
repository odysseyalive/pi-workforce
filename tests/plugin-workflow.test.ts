import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blueprintAskItems, currentBlueprintSteps } from "../pwf/plugin/blueprint.ts";
import { createHandoff, handoffAskItems, loadHandoff, renderJob, validateHandoff } from "../pwf/plugin/handoff.ts";
import { absorbSessionChecklist, appendAskItems, createIssue, loadIssue, loadLatestWork } from "../pwf/plugin/issues.ts";
import { initialLoopState, nextLoopStep, WORKLIST_LOOP_CAP } from "../pwf/plugin/worklist-continue.ts";
import { discoverJobs, jobNote, jobRows, jobState } from "../pwf/plugin/heal.ts";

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

test("source plan/work loop alternates, offers a cap choice, and stops for questions", () => {
  const asks = { items: [{ ask: "Inspect", status: "open" }] } as any;
  const loop = initialLoopState("i1", 2);
  const plan = nextLoopStep(loop, asks);
  assert.equal(plan.phase, "plan");
  assert.match(plan.content!, /PLAN THIS ASK AND DO NOT WORK IT YET/);
  const work = nextLoopStep(loop, asks);
  assert.equal(work.phase, "work");
  assert.match(work.content!, /The ask you planned is: Inspect\./);
  const cap = nextLoopStep(loop, asks);
  assert.equal(cap.action, "continue");
  assert.equal(cap.choice, true);
  assert.match(cap.content!, /present the user with the choice/);
  assert.equal(loop.count, 3);
  loop.questionStop = true;
  assert.deepEqual(nextLoopStep(loop, asks), { action: "stop", reason: "question" });
  asks.items[0].status = "done";
  assert.deepEqual(nextLoopStep(loop, asks), { action: "stop", reason: "question" });
  assert.equal(WORKLIST_LOOP_CAP, 25);
  assert.throws(() => initialLoopState("i1", 26));
});

test("the cap choice is sent once, then the loop stops", () => {
  const asks = { items: [{ ask: "Inspect", status: "open" }] } as any;
  const loop = initialLoopState("i1", 1);
  assert.equal(nextLoopStep(loop, asks, "Working.").phase, "plan");
  assert.equal(nextLoopStep(loop, asks, "Working.").choice, true);
  assert.deepEqual(nextLoopStep(loop, asks, "Working."), { action: "stop", reason: "cap" });
  assert.deepEqual(nextLoopStep(loop, asks, "Working."), { action: "stop", reason: "cap" });
});

test("the loop adapter honors a reply-tail handoff", () => {
  const asks = { items: [{ ask: "Inspect", status: "open" }] } as any;
  const loop = initialLoopState("i1", 2);
  assert.deepEqual(nextLoopStep(loop, asks, "Should I inspect it now?"), { action: "stop", reason: "complete" });
  assert.equal(loop.count, 0);
});

test("handoff validates, renders, persists, loads, and deduplicates source rows", { concurrency: false }, (t) => {
  const root = isolated(t);
  const input = { version: 1, items: [
    { id: "choose-region", title: "Choose region", kind: "decision", ask: "Which region?", options: ["eu", "us"], done_when: "a region is named", after: ["open-task"] },
    { id: "open-task", title: "Open task", kind: "open", ask: "Do the open task", done_when: "the task passes" },
    { id: "resume-build", title: "Resume build", kind: "resume", ask: "Finish the build", done_when: "out holds the file", resume: "bash build.sh --from 4" },
  ] };
  assert.deepEqual(validateHandoff(input), input);
  assert.throws(() => validateHandoff({ version: 1, items: [{ id: "a", title: "x", kind: "bad", ask: "x", done_when: "x" }] }));
  assert.throws(() => validateHandoff({ version: 1, items: [{ id: "a", title: "x", kind: "resume", ask: "x", done_when: "x", resume: "send to ses_abcdefghij" }] }));
  const rendered = renderJob(input.items);
  assert.equal(rendered.includes("## Stopped at handoff"), true);
  assert.equal(rendered.includes("## Open items"), true);
  assert.equal(rendered.includes("## Waiting on the user"), true);
  const handoff = createHandoff(root, input, "2026-12-26-test");
  const loaded = loadHandoff(join(handoff.dir, "items.json"));
  const work = createIssue(root, "session-one", "Initial task");
  const rows = handoffAskItems(loaded, "handoff-test/items.json");
  assert.equal(rows.find((row) => row.from?.endsWith("#choose-region"))!.status, "decision");
  assert.equal(appendAskItems(root, "session-one", "i1", rows), 3);
  assert.equal(appendAskItems(root, "session-one", "i1", rows), 0);
  const latest = loadLatestWork(root, "session-one")!;
  assert.equal(latest.asks.items.length, 3);
  assert.equal(latest.asks.items.some((row) => row.ask === "Decide: Choose region: Which region? (eu / us)"), true);
  assert.equal(readFileSync(join(handoff.dir, "JOB.md"), "utf8").includes("## Stopped at handoff"), true);
});

test("session-written checklist marks are absorbed into the issue record and finished rows pruned", { concurrency: false }, (t) => {
  const root = isolated(t);
  const work = createIssue(root, "session-one", "Inspect fixture");
  const asksPath = join(root, ".pi", "workforce", "asks", "session-one.i1.json");
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = [{ ask: "Inspect fixture", status: "answered" }];
  asks.title = "Session title";
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  assert.equal(absorbSessionChecklist(root, "session-one", "i1"), 1);
  const issue = loadIssue(root, "session-one", "i1");
  assert.equal(issue.items[0].status, "answered");
  assert.equal(issue.title, "Session title");
  const pruned = JSON.parse(readFileSync(asksPath, "utf8"));
  assert.equal(pruned.items.length, 0);
});

test("blueprint takes only the current open section and stops before its human gate", () => {
  const markdown = `# Plan\n## Done\n- [x] Finished\n## Current\n- [ ] First\n- [ ] Second\nHUMAN GATE: approve\n- [ ] After gate\n## Later\n- [ ] Later task`;
  const steps = currentBlueprintSteps(markdown);
  assert.deepEqual(steps.map((step) => step.text), ["First", "Second"]);
  const rows = blueprintAskItems(steps, "plan/test.md");
  assert.match(rows[0].from!, /^plan\/test\.md#[0-9a-f]{12}$/);
  assert.notEqual(rows[0].from, rows[1].from);
  assert.equal(rows.every((row) => row.status === "open"), true);
});

test("job folders list the newest open handoff and hide closed ones", { concurrency: false }, (t) => {
  const root = isolated(t);
  const jobs = join(root, ".pi", "workforce", "jobs");
  for (const name of ["handoff-old", "handoff-done", "handoff-new"]) {
    const dir = join(jobs, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "JOB.md"),
      `handoff: ${name === "handoff-done" ? "closed" : name === "handoff-old" ? "consumed" : "open"} 2026-12-27\n`);
  }
  const found = discoverJobs(root, () => []);
  assert.equal(jobState("handoff: open\n"), "open");
  assert.equal(found.handoff?.name === "handoff-new", true);
  assert.equal(found.note.includes("newest handoff not yet picked up"), true);
  assert.equal(found.rows.some((row) => row.name === "handoff-done"), false);
  const kept = jobRows(["a", "b"], (n) => n === "a" ? "handoff: open" : "handoff: closed", () => 1, 5);
  assert.equal(kept.rows.length, 1);
  const asked: string[][] = [];
  const came = (names: string[]) => (asked.push(names), names.slice(0, 2));
  const names = ["a", "b", "c", "d", "e", "f", "g"];
  const many = jobRows(names, (n) => n === "d" ? "handoff: open" : n === "e" ? "next: x" : "handoff: paused", (n) => names.indexOf(n), 5, came);
  assert.deepEqual(asked, [["g", "f", "e", "d", "c"]], "only what is listed");
  assert.deepEqual(many.rows.filter((row) => row.came).map((row) => row.name), ["g", "f"]);
  assert.equal(many.handoff?.name, "d");
  jobRows(["a"], () => "handoff: closed", () => 1, 5, came);
  assert.equal(asked.length, 1, "nothing listed, nothing asked");
  assert.match(jobNote(kept.rows, kept.handoff), /Job folders/);
});
