// The checklist file shows five queue rows. workforce_done on a job beyond them ticks the job
// itself, not a finished copy on the current issue.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssue, loadAskFile, loadSessionIssues, markAskRow, writeQueueFile } from "../pwf/plugin/issues.ts";

test("workforce_done ticks a job that the checklist file does not show", () => {
  const project = mkdtempSync(join(tmpdir(), "pwf-hidden-row-"));
  try {
    let last = "";
    for (let n = 1; n <= 8; n += 1) last = createIssue(project, "s1", `Job number ${n}: repair part ${n}`).issue.id;
    writeQueueFile(project, "s1", last);
    const shown = (loadAskFile(project, "s1", last).carried ?? []).map((row) => row.ask);
    const hidden = loadSessionIssues(project, "s1").filter((issue) => issue.id !== last)
      .find((issue) => !shown.includes(issue.items[0].ask))!;
    assert.ok(hidden, "the file leaves at least one job out");
    const result = markAskRow(project, "s1", last, { item: hidden.items[0].ask, status: "done", proof: "ran it" });
    assert.equal(result.targetIssue, hidden.id);
    const after = new Map(loadSessionIssues(project, "s1").map((issue) => [issue.id, issue]));
    assert.equal(after.get(hidden.id)!.items[0].status, "done");
    assert.equal(after.get(last)!.items.length, 1, "no finished copy on the current issue");
    markAskRow(project, "s1", last, { item: "A job nobody listed", status: "done" });
    assert.equal(loadSessionIssues(project, "s1").find((issue) => issue.id === last)!.items.length, 2);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

function eightJobs(project: string, hiddenAsk: string, shownAsk: string): { last: string; hidden: string; shown: string } {
  let last = "";
  const asks = [shownAsk, "Job two", "Job three", "Job four", "Job five", hiddenAsk, "Job seven", "Job eight"];
  const ids = asks.map((ask) => (last = createIssue(project, "s1", ask).issue.id));
  writeQueueFile(project, "s1", last);
  const visible = (loadAskFile(project, "s1", last).carried ?? []).map((row) => row.ask);
  assert.ok(visible.includes(shownAsk) && !visible.includes(hiddenAsk), "one shown, one left out");
  return { last, hidden: ids[5], shown: ids[0] };
}

test("the exact text of a hidden job wins over a partial match on a shown one", () => {
  const project = mkdtempSync(join(tmpdir(), "pwf-hidden-row-"));
  try {
    const { last, hidden, shown } = eightJobs(project, "Repair the loader", "Repair the loader and write its tests");
    assert.equal(markAskRow(project, "s1", last, { item: "Repair the loader", status: "done" }).targetIssue, hidden);
    const status = (id: string) => loadSessionIssues(project, "s1").find((issue) => issue.id === id)!.items[0].status;
    assert.deepEqual([status(hidden), status(shown)], ["done", "open"]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("part of a hidden job's text finds it when only one job fits", () => {
  const project = mkdtempSync(join(tmpdir(), "pwf-hidden-row-"));
  try {
    const { last, hidden } = eightJobs(project, "Job six: repair part 6", "Job one");
    assert.equal(markAskRow(project, "s1", last, { item: "repair part 6", status: "done" }).targetIssue, hidden);
    assert.equal(loadSessionIssues(project, "s1").find((issue) => issue.id === last)!.items.length, 1);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("part of a hidden message with several jobs does not close the message", () => {
  const project = mkdtempSync(join(tmpdir(), "pwf-hidden-row-"));
  try {
    const { last, hidden } = eightJobs(project, "Do these: 1. repair the pump 2. paint the door", "Job one");
    assert.notEqual(markAskRow(project, "s1", last, { item: "repair the pump", status: "done" }).targetIssue, hidden);
    assert.equal(loadSessionIssues(project, "s1").find((issue) => issue.id === hidden)!.items[0].status, "open");
  } finally { rmSync(project, { recursive: true, force: true }); }
});
