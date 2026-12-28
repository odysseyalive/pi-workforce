import test from "node:test";
import assert from "node:assert/strict";
import { ASKS_RULES, absorbCarried, briefLine, carry } from "../pwf/plugin/checklist.ts";
import { openRows } from "../pwf/plugin/worklist-continue.ts";
import { renderVisibleList } from "../pwf/plugin/worklist.ts";
import { describe as describeWiden, renderStop } from "../pwf/plugin/widenline.ts";
import { parseLast, renderVisible as renderJury } from "../pwf/plugin/juryline.ts";
import { groundingLine } from "../pwf/plugin/stoplines.ts";

function ledger(issues: any[], sessionID = "s1"): any {
  return { version: 1, sessionID, issues };
}

test("duplicate carried rows with different whitespace are deduped and both close", () => {
  const led = ledger([{ id: "i1", state: "open", items: [
    { ask: "please continue from the  handoff", status: "open" },
    { ask: "please continue from the handoff", status: "open" },
  ] }]);
  const rows = carry(led);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ask, "please continue from the handoff");
  absorbCarried(led, [{ issue: "i1", ask: "please continue from the handoff", status: "done" }]);
  assert.deepEqual(led.issues[0].items.map((item: any) => item.status), ["done", "done"]);
});

test("long requests decompose and each row is paraphrased for the list view", () => {
  assert.match(ASKS_RULES, /break a long or multi-part request into one row per separate thing/);
  assert.match(ASKS_RULES, /"ask" in the user's words/);
  assert.match(ASKS_RULES, /"short" saying what is to be done in 3-7 plain words starting with a verb/);
  assert.match(ASKS_RULES, /use only the workforce_done tool \{ item, status, proof \} to tick or add a row; do not edit the asks checklist by hand/);
  assert.match(ASKS_RULES, /never edit owner or issue files/);
  assert.match(briefLine("/p/x.json", "i2", 0), /"short"/);
});

test("tracked carried fallback rows do not owe continuation", () => {
  assert.equal(openRows({ items: [{ ask: "please continue", status: "tracked" }] }).length, 0);
});

test("visible work list dedupes equivalent carried rows", () => {
  const shown = renderVisibleList({
    issue: { id: "i2", sha256: "abc", chars: 3, title: "Two", state: "open", askCount: 0, openCount: 0, updatedAt: "" } as any,
    asks: { issue: "i2", prompt: "", title: "Two", items: [], carried: [], version: 1 },
    carried: [
      { issue: "i1", ask: "please continue from the  handoff", status: "open" },
      { issue: "i1", ask: "please continue from the handoff", status: "open" },
    ],
  });
  assert.equal(shown.split("please continue from the handoff").length - 1, 1);
});

test("the visible work-list row puts status in front of the shortened ask", () => {
  const shown = renderVisibleList({
    issue: { id: "i3", sha256: "abc", chars: 3, title: "Three", state: "open", askCount: 1, openCount: 1, updatedAt: "" } as any,
    asks: {
      issue: "i3", prompt: "", title: "Three", carried: [], version: 1,
      items: [{ ask: "a very long ask that should be shortened in the list view rather than filling the whole row with every detail from the original request", status: "working" }],
    },
  });
  const row = shown.split("\n").find((line) => line.startsWith("  working  "));
  assert.ok(row);
  assert.match(row!, /^  working  a very long ask/);
  assert.ok(row!.length < 150);
  assert.ok(row!.endsWith("..."));
});

test("widen and grounding lines describe senses visibly", () => {
  assert.equal(describeWiden({ kinds: ["work"], needed: ["touch"], missing: [] }),
    "work claim · needed touch · opened");
  assert.match(renderStop({ kinds: ["work"], needed: ["touch"], missing: [], sampled: true }),
    /^Stop says: WIDEN work claim · needed touch · opened · sampled for audit/);
  assert.match(groundingLine([{ name: "read", input: { path: "a.ts" } },
    { name: "read", input: { path: "a.ts" } }, { name: "grep", input: { pattern: "x" } }]),
    /^Stop says: GROUNDING 3 reads · 2 distinct$/);
  assert.match(groundingLine([]), /GROUNDING 0 reads/);
});

test("grounding counts MCP web_fetch page reads and their variants", () => {
  assert.match(groundingLine([
    { name: "mcp__e2e_proof_mcp__web_fetch", input: { url: "https://example.com/a" } },
    { name: "mcp__e2e-proof-mcp__web-fetch", input: { url: "https://example.com/a" } },
    { name: "web_fetch", input: { url: "https://example.com/b" } },
  ]), /^Stop says: GROUNDING 3 reads · 2 distinct$/);
  assert.match(groundingLine([
    { name: "mcp__e2e_proof_mcp__web_fetch", input: { url: "https://example.com/a" } },
  ]), /^Stop says: GROUNDING 1 reads · 1 distinct$/);
});

test("grounding counts e2e-proof-mcp page fetches recorded in codemode rows", () => {
  assert.match(groundingLine([{
    name: "codemode",
    input: { code: `const a = await tools.mcp__e2e_proof_mcp__web_fetch({ url: "https://example.com/a" });\n` +
      `const b = await tools.mcp__e2e_proof_mcp__web_fetch({ url: "https://example.com/b" });` },
    output: "Script completed",
  }]), /^Stop says: GROUNDING 2 reads · 2 distinct$/);
  assert.match(groundingLine([{
    name: "codemode",
    input: { code: `await tools.mcp__e2e_proof_mcp__web_fetch({ url: "https://example.com/a" });\n` +
      `await tools.mcp__e2e_proof_mcp__web_fetch({ url: "https://example.com/a" });` },
  }]), /^Stop says: GROUNDING 2 reads · 1 distinct$/);
  assert.match(groundingLine([{
    name: "codemode",
    input: { code: "return await api('e2e-proof-mcp')" },
    output: "mcp__e2e_proof_mcp__web_fetch https://example.com/c",
  }]), /^Stop says: GROUNDING 1 reads · 1 distinct$/);
  assert.match(groundingLine([
    { name: "codemode", input: { code: "return await tools.read({ path: 'a.ts' })" }, output: "Script completed" },
  ]), /GROUNDING 0 reads/);
});

test("jury lines show verdict and seats/trips", () => {
  const record = parseLast(JSON.stringify({
    turn: 3, seats: ["hearing"], trips: ["absence"], sampled: false,
    verdict: { ok: "no", reason: "the record was never read." },
  }) + "\n");
  assert.match(renderJury(record), /did NOT support the reply: the record was never read/);
  assert.match(renderJury(record), /seats: hearing · trips: absence/);
  assert.match(renderJury({ turn: 4, verdict: { ok: "yes", reason: "read" } }),
    /supported the reply: read/);
});
