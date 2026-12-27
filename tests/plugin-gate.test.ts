import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCount } from "../pwf/plugin/asks.ts";
import { channelsForTool, classifyPrompt } from "../pwf/plugin/classify.ts";
import { claimsClosure, evaluateGate, GATE_FACTS, persistGate } from "../pwf/plugin/gate.ts";
import { closeWithGate, createIssue, loadIssue } from "../pwf/plugin/issues.ts";
import { emptyChannels, recordChannels } from "../pwf/plugin/ledger.ts";
import { paths } from "../pwf/plugin/state.ts";

function isolated(t: any): string {
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  const root = mkdtempSync(join(tmpdir(), "pwf-gate-test-"));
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

test("deterministic classifier composes required senses", () => {
  assert.deepEqual(classifyPrompt("Read and verify the fixture"), {
    kinds: ["verification", "inspection"], senses: ["taste", "sight"],
  });
  assert.deepEqual(classifyPrompt("Search online documentation"), {
    kinds: ["research"], senses: ["hearing"],
  });
  assert.deepEqual(classifyPrompt("Implement the update"), {
    kinds: ["modification"], senses: ["touch"],
  });
  assert.deepEqual(classifyPrompt("Tell me a story"), { kinds: ["conversation"], senses: [] });
});

test("tool channels require successful evidence", () => {
  assert.deepEqual(channelsForTool("read", { path: "x" }), ["sight"]);
  assert.deepEqual(channelsForTool("edit", {}), ["touch"]);
  assert.deepEqual(channelsForTool("mcp__docs__web_fetch", {}), ["sight", "hearing"]);
  assert.deepEqual(channelsForTool("bash", { command: "node --test tests/x.ts" }), ["taste"]);
  assert.deepEqual(channelsForTool("bash", { command: "printf ok > result.txt" }), ["touch"]);
  const failed = recordChannels(emptyChannels(), ["sight"], true);
  assert.equal(failed.sight.attempts, 1);
  assert.equal(failed.sight.successes, 0);
});

test("closure claims are conservative", () => {
  assert.equal(claimsClosure("Everything is done and verified."), true);
  assert.equal(claimsClosure("This is not done."), false);
  assert.equal(claimsClosure("I could not complete the work."), false);
  assert.equal(claimsClosure("I inspected the fixture."), false);
});

test("gate continues once, caps missing evidence, and degrades without counts", () => {
  const base = { required: ["sight"] as any, counts: emptyChannels(), reply: "Everything is done", openCount: 1 };
  assert.deepEqual(evaluateGate({ ...base, corrected: false }), { action: "continue", missing: ["sight"] });
  assert.equal(evaluateGate({ ...base, corrected: true }).action, "incomplete");
  assert.equal(evaluateGate({ ...base, corrected: false, counts: undefined }).action, "degraded");
  const missingSignal = { required: ["sight"] as any, counts: undefined, reply: "done", corrected: false, openCount: 1 };
  // Property presence, not truthiness, is the absent-signal boundary.
  assert.equal(evaluateGate(missingSignal).action, "degraded");
  const counts = recordChannels(emptyChannels(), ["sight"], false);
  assert.equal(evaluateGate({ ...base, counts, corrected: false }).action, "complete");
  assert.equal(evaluateGate({ ...base, counts, reply: "Still inspecting", corrected: false }).action, "none");
});

test("persisted gate evidence closes owned asks and updates issue/index", { concurrency: false }, (t) => {
  const root = isolated(t);
  const work = createIssue(root, "session-one", "Inspect fixture");
  const counts = recordChannels(emptyChannels(), ["sight"], false);
  const input = { required: ["sight"] as any, counts, reply: "Everything is done", corrected: false,
    openCount: openCount(work.asks) };
  const decision = evaluateGate(input);
  assert.equal(decision.action, "complete");
  const persisted = persistGate(root, "session-one", work.issue.id, "complete", input, []);
  assert.equal(closeWithGate(root, "session-one", work.issue.id, persisted.evidenceRef), 1);
  const asks = JSON.parse(readFileSync(join(paths(root).asks, "session-one.i1.json"), "utf8"));
  assert.equal(asks.items[0].status, "done");
  assert.equal(asks.items[0].evidence.kind, "gate");
  assert.equal(loadIssue(root, "session-one", "i1").state, "closed");
  const index = JSON.parse(readFileSync(paths(root).index, "utf8"));
  assert.equal(index.sessions["session-one"].issues[0].state, "closed");
  const gateText = readFileSync(join(paths(root).gate, "session-one.i1.jsonl"), "utf8");
  assert.equal(gateText.includes("Everything is done"), false);
  const gate = JSON.parse(gateText.trim());
  assert.deepEqual(gate.facts, GATE_FACTS);
});
