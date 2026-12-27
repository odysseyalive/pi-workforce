// Adapted from opencode-workforce/tests/stop.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { declaredHold, reportBackOnly, unfinished } from "../pwf/plugin/stop.ts";

test("a promise with nothing running is the defect", () => {
  assert.match(unfinished("The gate is clear. I'll now wire the turn ledger.")!, /I'll now wire/);
  assert.match(unfinished("Carrying on with the remaining checks.")!, /Carrying on/);
});

test("a question, an offer or a condition is a handoff, not a stop", () => {
  assert.equal(unfinished("Should I wire the ledger now?"), null);
  assert.equal(unfinished("I'll report the verdict when the monitor fires."), null);
});

test("a report-back with a child still running is a declared hold", () => {
  const reply = "I launched the explore subagent. I'll report its reply as soon as it goes idle.";
  assert.equal(reportBackOnly(reply.slice(-400)), true);
  assert.equal(declaredHold(reply, { running: 1 }), "a task is still running and the turn promised to report on it");
  assert.equal(unfinished(reply, { running: 1 }), null);
});

test("the same report-back with nothing running is not a hold", () => {
  const reply = "I'll report its reply as soon as it goes idle.";
  assert.equal(declaredHold(reply, { running: 0 }), null);
  assert.match(unfinished(reply, { running: 0 })!, /I'll report/);
});

test("waiting words alone, with nothing running, do not excuse the stop", () => {
  const reply = "The agents are still running. I'll fix the parser next.";
  assert.equal(declaredHold(reply, { running: 0 }), null);
  assert.match(unfinished(reply, { running: 0 })!, /I'll fix/);
});
