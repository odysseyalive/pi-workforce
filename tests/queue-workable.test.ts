// A question is answered, unless it politely asks to continue or pick up the queue work.
import test from "node:test";
import assert from "node:assert/strict";
import { workable } from "../pwf/plugin/queue.ts";

function row(ask: string, order: number, overrides: any = {}): any {
  return {
    session: null, issue: "i1", ask, status: "open",
    item: { ask, status: "open" }, label: "open", rank: 2,
    at: "2026-12-27T00:00:00Z", order, ...overrides,
  };
}

const rows = [row("first", 0), row("second", 1), row("remote", 2, { session: "ses_other" })];

function options(prompt: string): any {
  return { current: "i1", prompt, passed: [], running: false, wrote: false };
}

test("workable answers queue-naming questions", () => {
  assert.deepEqual(workable(rows, options("how many items are in the queue?")), []);
  assert.deepEqual(workable(rows, options("what is on my work list?")), []);
  assert.deepEqual(workable(rows, options("can you tell me how many items are in the queue?")), []);
});

test("workable answers remaining questions", () => {
  assert.deepEqual(workable(rows, options("is there anything remaining?")), []);
  assert.deepEqual(workable(rows, options("what is left in the backlog?")), []);
});

test("workable starts on polite continue questions", () => {
  assert.deepEqual(workable(rows, options("can you continue?")), rows);
  assert.deepEqual(workable(rows, options("would you please keep going?")), rows);
  assert.deepEqual(workable(rows, options("continue?")), rows);
});

test("workable starts on polite pick-up questions", () => {
  assert.deepEqual(workable(rows, options("could you pick up the handoff?")), rows);
  assert.deepEqual(workable(rows, options("please resume the handoff?")), rows);
});

test("workable answers ordinary questions", () => {
  assert.deepEqual(workable(rows, options("why did the test fail?")), []);
  assert.deepEqual(workable(rows, options("did you continue the old run?")), []);
});
