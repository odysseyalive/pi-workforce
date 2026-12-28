import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("P13 probe evidence records H1 hook runtime facts and stays clean", () => {
  const evidence = join(import.meta.dirname, "probes", "evidence", "P13");
  const result = JSON.parse(readFileSync(join(evidence, "result.json"), "utf8"));
  assert.equal(result.probe, "P13");
  assert.equal(result.status, "PASS");
  const byId = new Map<string, any>(result.facts.map((fact: any) => [fact.id, fact]));
  const expected = [
    "P13.HOOK_EVENTS_JSON",
    "P13.HOOK_EVENTS_RPC",
    "P13.HOOK_EVENTS_PRINT",
    "P13.CHILD_LOAD_JSON",
    "P13.CHILD_LOAD_RPC",
    "P13.CHILD_LOAD_PRINT",
    "P13.CODEMODE_NESTED",
    "P13.CONTINUE_REPEAT_MAIN",
    "P13.CONTINUE_REPEAT_CHILD",
    "P13.CONTINUE_REPEAT_SETTLE",
    "P13.STOP_FIELDS",
    "P13.COMPACT_BEFORE",
    "P13.COMPACT_AFTER",
    "P13.COMPACT_CANCEL",
    "P13.TRUST_SIGNAL",
    "P13.TRUST_ASK_UI",
  ];
  for (const id of expected) {
    const fact: any = byId.get(id);
    assert.equal(fact?.status, "PASS", id);
    assert.equal(fact?.class, "MEASURED", id);
    assert.match(String(fact?.evidence ?? ""), /P13\/result\.json/, id);
    assert.doesNotMatch(String(fact?.evidence ?? ""), /\.jsonl|\.stderr|isolation\.json|sessions\//, id);
  }

  const resultText = readFileSync(join(evidence, "result.json"), "utf8");
  assert.doesNotMatch(resultText, /\/home\/|\/Users\//);
  assert.doesNotMatch(resultText, /\.jsonl|\.stderr|isolation\.json|sessionId|session_id|sessions\//);
  assert.match(resultText, /no trust approval UI is exposed in RPC/i);
  assert.match(resultText, /no host stop_hook_active/);
  assert.match(resultText, /PostCompact\/post_compact\/session_after_compact\/compact_end/);

  const summary = JSON.parse(readFileSync(
    join(import.meta.dirname, "probes", "evidence", "summary.json"), "utf8"));
  assert.equal(summary.statuses.P13, "PASS");
  const summaryText = JSON.stringify(summary);
  assert.doesNotMatch(summaryText, /\/home\/|\/Users\//);

  const platform = readFileSync(join(import.meta.dirname, "..", "pwf", "platform.md"), "utf8");
  assert.match(platform, /`P13\.CODEMODE_NESTED` \| \*\*PASS\*\*/);
  assert.match(platform, /`P13\.TRUST_ASK_UI` \| \*\*PASS\*\*/);
  assert.match(platform, /P13\.STOP_FIELDS/);
  assert.match(platform, /P13\.COMPACT_AFTER/);
});

test("P13 probe scripts and fixtures define the measured H1 scenarios", () => {
  const runner = readFileSync(join(import.meta.dirname, "probes", "run.py"), "utf8");
  for (const marker of [
    "P13.HOOK_EVENTS_JSON", "P13.HOOK_EVENTS_RPC", "P13.HOOK_EVENTS_PRINT",
    "P13.CHILD_LOAD_JSON", "P13.CHILD_LOAD_RPC", "P13.CHILD_LOAD_PRINT",
    "P13.CODEMODE_NESTED", "P13.CONTINUE_REPEAT_MAIN", "P13.CONTINUE_REPEAT_CHILD",
    "P13.CONTINUE_REPEAT_SETTLE", "P13.STOP_FIELDS", "P13.COMPACT_BEFORE",
    "P13.COMPACT_AFTER", "P13.COMPACT_CANCEL", "P13.TRUST_SIGNAL",
    "P13.TRUST_ASK_UI", "PWF_PROVIDER_EXTENSION",
  ]) {
    assert.ok(runner.includes(marker), marker);
  }
  const hookProbe = readFileSync(
    join(import.meta.dirname, "probes", "fixtures", "hook-probe-extension.ts"), "utf8");
  for (const marker of [
    "session_start", "session_shutdown", "project_trust", "input",
    "before_agent_start", "tool_call", "tool_result", "turn_end",
    "agent_before_settle", "session_before_compact", "session_compact",
    "session_compact_failed", "PostCompact", "post_compact",
    "session_after_compact", "compact_end", "parentToolCallId",
  ]) {
    assert.ok(hookProbe.includes(marker), marker);
  }
  const provider = readFileSync(
    join(import.meta.dirname, "probes", "fixtures", "scripted-provider.ts"), "utf8");
  for (const marker of [
    "P13_HOOK_EVENTS", "P13_CODEMODE", "P13_CONTINUE_START",
    "P13_SETTLE_CONTINUE_START", "P13_COMPACT_BASE", "P13_COMPACT_AFTER",
  ]) {
    assert.ok(provider.includes(marker), marker);
  }
  const trustMarker = readFileSync(
    join(import.meta.dirname, "probes", "fixtures", "trust-marker-extension.ts"), "utf8");
  assert.ok(trustMarker.includes("project_extension_loaded"));
});
