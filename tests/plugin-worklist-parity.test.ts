// Adapted from opencode-workforce/tests/worklist-continue.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_CONTINUES, effectiveIssue, itemDone, liveItems, openRows, shouldContinue } from "../pwf/plugin/worklist-continue.ts";

function issue(items: any[]): any { return { id: "i1", items }; }
const OPEN = { ask: "wire the gate", status: "open" };

test("an open row the session wrote triggers one message naming it", () => {
  const result = shouldContinue({ issue: issue([OPEN]), reply: "Done for now." });
  assert.equal(result.continue, true);
  assert.match(result.reason!, /wire the gate/);
});

test("a finished, fallback or channel row owes nothing", () => {
  assert.equal(openRows(issue([{ ask: "x", status: "done" }])).length, 0);
  assert.equal(openRows(issue([{ ask: "x", status: "open", fallback: true }])).length, 0);
  assert.equal(openRows(issue([{ ask: "open taste", status: "open", channel: "taste" }])).length, 0);
  assert.equal(shouldContinue({ issue: issue([{ ask: "x", status: "done" }]), reply: "" }).continue, false);
});

test("a standing row never continues, because it cannot close", () => {
  assert.equal(shouldContinue({ issue: issue([{ ask: "watch for bugs", status: "standing" }]), reply: "" }).continue, false);
});

test("a reply that asks the user is a handoff, not a stop", () => {
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: "Should I wire the gate now?" }).continue, false);
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: "The tests pass. Should I wire the gate now?" }).continue, false);
});

test("a question mark mid-sentence does not hand off the reply", () => {
  const live = "It printed `LONG-RESULT 7379`? Wait, the actual output was ...";
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: live }).continue, true);
  const rows = [{ ask: "wire the gate", status: "open" }];
  assert.equal(shouldContinue({ rows, reply: live }).continue, true);
});

test("question marks inside code and quotes do not count as a closing question", () => {
  const replies = [
    "I checked the error text `why?` and it matches. Next I will write the tests.",
    "The script printed:\n```\nWhy?\n```",
    "The note said \"which file?\" and then I fixed it.",
    "The note said \"which file?\"",
  ];
  for (const reply of replies) {
    assert.equal(shouldContinue({ issue: issue([OPEN]), reply }).continue, true, reply);
  }
});

test("handoff phrases count only in the closing sentence", () => {
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: "Tests are green. Your call." }).continue, false);
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: "The build is green. Should I proceed" }).continue, false);
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: "Should I worry about the old flake? The suite passed." }).continue, true);
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: "I can do that if you want me to. The build is green." }).continue, true);
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: "The note says `your call`." }).continue, true);
  const rows = [{ ask: "wire the gate", status: "open" }];
  assert.equal(shouldContinue({ rows, reply: "Tests are green. Your call." }).continue, false);
});

test("a running child does not stop it: the next row is taken, the dependency named", () => {
  const result = shouldContinue({ issue: issue([OPEN]), reply: "", running: 1 });
  assert.equal(result.continue, true);
  assert.match(result.reason!, /child is still running/);
});

test("one row per message, planned first: the first row is named and a second is forbidden", () => {
  const result = shouldContinue({ issue: issue([OPEN, { ask: "then the jury", status: "open" }]), reply: "" });
  assert.equal(result.phase, "plan");
  assert.equal(result.row, "wire the gate");
  assert.match(result.reason!, /PLAN THIS ASK AND DO NOT WORK IT YET/);
  assert.match(result.reason!, /wire the gate/);
  assert.doesNotMatch(result.reason!, /planned is: wire the gate\. then the jury/);
});

test("the planned row is worked on the next message, and only that row", () => {
  const result = shouldContinue({ issue: issue([OPEN, { ask: "then the jury", status: "open" }]), reply: "", planned: "wire the gate" });
  assert.equal(result.phase, "work");
  assert.match(result.reason!, /The ask you planned is: wire the gate\./);
  assert.match(result.reason!, /Do not start a second ask in this turn/);
});

test("a new first row is planned again rather than worked unplanned", () => {
  assert.equal(shouldContinue({ issue: issue([OPEN, { ask: "then the jury", status: "open" }]), reply: "", planned: "an older row" }).phase, "plan");
});

test("the cap presents a choice instead of stopping", () => {
  const result = shouldContinue({ issue: issue([OPEN]), reply: "", done: MAX_CONTINUES });
  assert.equal(result.continue, true);
  assert.equal(result.choice, true);
  assert.match(result.reason!, /present the user with the choice/);
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: "", done: 2, cap: 2 }).choice, true);
});

test("the switch turns it off without touching the rows", () => {
  assert.equal(shouldContinue({ issue: issue([OPEN]), reply: "", enabled: false }).continue, false);
});

test("the written checklist wins over a ledger row that holds only the fallback", () => {
  const ledgerRow = { items: [{ ask: "the prompt", status: "open", fallback: true }] };
  const file = { items: [{ ask: "real row", status: "open" }] };
  const selected = effectiveIssue(ledgerRow, file);
  assert.equal(openRows(selected).length, 1);
  assert.equal(openRows(selected)[0].ask, "real row");
  assert.equal(effectiveIssue(ledgerRow, { items: [] }), ledgerRow);
});

test("a finished ledger item overrides the stale file row, so it cannot resurrect", () => {
  const file = { items: [{ ask: "close the handoffs", status: "open" }] };
  const record = { items: [{ ask: "close the handoffs", status: "done" }] };
  const live = liveItems(file, record);
  assert.equal(live[0].status, "done");
  assert.equal(openRows({ items: live }).length, 0);
  assert.equal(shouldContinue({ issue: { items: live }, reply: "" }).continue, false);
});

test("an open or absent ledger row leaves the file row open", () => {
  const file = { items: [{ ask: "wire the gate", status: "open" }] };
  assert.equal(liveItems(file, { items: [{ ask: "wire the gate", status: "open" }] })[0].status, "open");
  assert.equal(liveItems(file, { items: [] })[0].status, "open");
  assert.equal(liveItems(file, null)[0].status, "open");
});

test("an answered ledger row also closes its stale file copy", () => {
  const file = { items: [{ ask: "is it a bug", status: "open" }] };
  assert.equal(liveItems(file, { items: [{ ask: "is it a bug", status: "answered" }] })[0].status, "answered");
  assert.equal(itemDone({ status: "answered." }), true);
});

test("a finished file row is never reopened by an open ledger row", () => {
  const file = { items: [{ ask: "wire the gate", status: "done" }] };
  assert.equal(liveItems(file, { items: [{ ask: "wire the gate", status: "open" }] })[0].status, "done");
});
