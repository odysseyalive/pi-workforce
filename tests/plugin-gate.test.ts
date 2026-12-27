import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelsForTool } from "../pwf/plugin/classify.ts";
import { claimsClosure, GATE_FACTS, persistGate } from "../pwf/plugin/gate.ts";
import { emptyChannels, recordChannels } from "../pwf/plugin/ledger.ts";
import { createIssue } from "../pwf/plugin/issues.ts";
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

test("tool channels follow the source ledger mapping", () => {
  assert.deepEqual(channelsForTool("read", { path: "x" }), ["sight"]);
  assert.deepEqual(channelsForTool("edit", {}), []);
  assert.deepEqual(channelsForTool("mcp__e2e_proof_mcp__web_fetch", {}), ["hearing"]);
  assert.deepEqual(channelsForTool("bash", { command: "grep -l foo *.ts" }), ["taste", "touch"]);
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

test("persisted gate evidence cites measured facts and stores no reply prose", { concurrency: false }, (t) => {
  const root = isolated(t);
  const work = createIssue(root, "session-one", "Inspect fixture");
  const counts = recordChannels(emptyChannels(), ["sight"], false);
  const input = { required: ["sight"] as any, counts, reply: "Everything is done", corrected: false,
    openCount: 1 };
  const persisted = persistGate(root, "session-one", work.issue.id, "continue", input, ["sight"]);
  const gateText = readFileSync(join(paths(root).gate, "session-one.i1.jsonl"), "utf8");
  assert.equal(gateText.includes("Everything is done"), false);
  const gate = JSON.parse(gateText.trim());
  assert.deepEqual(gate.facts, GATE_FACTS);
  assert.equal(persisted.evidenceRef.includes(gate.id), true);
});
