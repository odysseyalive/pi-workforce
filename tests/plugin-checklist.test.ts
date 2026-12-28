// Adapted from opencode-workforce/tests/asks.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ASKS_RULES, absorbCarried, absorbFile, absorbTitles, askCut, bareID, carry, carryFile,
  carryLine, closePointer, foreignCarried, headLine, itemDone, itemKey, lateMarks, openFile,
  opensIssue, pathFor, pruneFile, readFile, restoreCarried, stampItem, statusWord,
  untitledIssues,
} from "../pwf/plugin/checklist.ts";
import { renderSystemSection } from "../pwf/plugin/worklist.ts";

function ledger(issues: any[], sessionID = "ses_1"): any {
  return { version: 1, sessionID, issues };
}
function issue(id: string, state: string, items: any[] = [], extra: any = {}): any {
  return { id, state, ask: "", items, ...extra };
}
function row(ask: string, status = "open", extra: any = {}): any {
  return { ask, status, source: "session", ...extra };
}

test("finished words are an allowlist and strip a trailing full stop", () => {
  for (const word of ["done", "answered", "dropped", "superseded", "n/a"]) {
    assert.equal(itemDone({ ask: "x", status: word }), true);
  }
  assert.equal(itemDone({ ask: "x", status: "open" }), false);
  assert.equal(itemDone({ ask: "x", status: "standing" }), false);
  assert.equal(statusWord({ status: "Dropped." }), "dropped");
  assert.equal(statusWord({}), "");
});

test("a malformed checklist is dropped and empty asks are ignored", () => {
  assert.equal(readFile("not json"), null);
  assert.equal(readFile("[]"), null);
  const file = readFile(JSON.stringify({
    issue: "i2", title: "the title",
    items: [{ ask: "a real row", status: "DONE" }, { ask: "" }, { nope: 1 }],
    carried: [{ ask: "earlier", status: "open", issue: "i1" }],
    titles: { i9: "nine", nope: "bad" },
  }))!;
  assert.equal(file.issue, "i2");
  assert.equal(file.title, "the title");
  assert.equal(file.items.length, 1);
  assert.equal(file.items[0].status, "done");
  assert.equal(file.carried.length, 1);
  assert.deepEqual(Object.keys(file.titles), ["i9"]);
});

test("the file opens with the ask, an empty checklist and carried rows", () => {
  const file = openFile("i3", "Fix the report", [{ ask: "old row", issue: "i2" }]);
  assert.equal(file.issue, "i3");
  assert.equal(file.items.length, 0);
  assert.equal(file.carried.length, 1);
  assert.equal(file.prompt, "Fix the report");
});

test("absorbing a checklist keeps unnamed rows, removes fallback, and appends new asks", () => {
  const led = ledger([issue("i1", "open", [
    row("the fallback", "open", { fallback: true }), row("an older open row"),
  ])]);
  const changed = absorbFile(led, "i1", {
    issue: "i1", title: "the title", prompt: "",
    items: [{ ask: "one", status: "open" }, { ask: "two", status: "open" }],
    carried: [], titles: {},
  }, { at: "2026-12-12T00:00:00Z" });
  assert.equal(changed, true);
  assert.equal(led.issues[0].title, "the title");
  assert.deepEqual(led.issues[0].items.map((x: any) => x.ask), ["an older open row", "one", "two"]);
});

test("an empty checklist keeps rows and a channel row survives a checklist write", () => {
  const led = ledger([issue("i1", "open", [
    row("kept"), { ask: "open taste", channel: "taste", state: "open" },
  ])]);
  absorbFile(led, "i1", { issue: "i1", prompt: "", title: "", items: [],
    carried: [], titles: {} });
  assert.deepEqual(led.issues[0].items.map((x: any) => x.ask), ["kept", "open taste"]);
  absorbFile(led, "i1", { issue: "i1", prompt: "", title: "",
    items: [{ ask: "write it", status: "open" }], carried: [], titles: {} });
  assert.deepEqual(led.issues[0].items.map((x: any) => x.ask), ["open taste", "kept", "write it"]);
});

test("a carried mark lands on the named issue, foreign sessions are skipped", () => {
  const led = ledger([
    issue("i1", "open", [row("finish this")]),
    issue("i2", "open", [row("new ask")]),
  ]);
  absorbFile(led, "i2", {
    issue: "i2", prompt: "", title: "",
    items: [{ ask: "new ask", status: "open" }], titles: {},
    carried: [
      { issue: "i1", ask: "finish this", status: "done" },
      { session: "ses_other", issue: "i1", ask: "finish this", status: "open" },
    ],
  });
  assert.equal(led.issues[0].items[0].status, "done");
  assert.deepEqual(Object.keys(foreignCarried([{ session: "ses_other", ask: "x" }], "ses_1")), ["ses_other"]);
});

test("carry skips the current issue and only takes open session rows", () => {
  const led = ledger([
    issue("i1", "open", [row("old open"), row("old done", "done")], { title: "one" }),
    issue("i2", "open", [row("current")], { title: "two" }),
    issue("i3", "done", [row("closed")]),
    issue("i4", "open", [{ ask: "open taste", channel: "taste", state: "open" }]),
  ]);
  const rows = carry(led, { skip: "i2" });
  assert.deepEqual(rows.map((x: any) => x.ask), ["old open"]);
  assert.equal(rows[0].issue, "i1");
  assert.equal(rows[0].title, "one");
});

test("headLine, carryFile, ASKS_RULES, and paths match source shape", () => {
  const bare = headLine("/p/asks/ses_1.i2.json", {});
  assert.match(bare, /^Asks checklist for this message: \/p\/asks\/ses_1\.i2\.json\./);
  assert.equal(bare.includes(ASKS_RULES), true);
  assert.match(ASKS_RULES, /use only the workforce_done tool \{ item, status, proof \} to tick or add a row; do not edit the asks checklist by hand/);
  assert.match(ASKS_RULES, /give status "done" and an optional one-line "proof"; the plugin attaches evidence itself; never edit owner or issue files/);
  assert.equal(/valid whole-file writes of the asks checklist are still allowed/.test(ASKS_RULES), false,
    "ASKS_RULES does not advertise hand edits");
  const full = headLine("/p/x.json", { carried: [{ ask: "a" }, { ask: "b" }], untitled: ["i4", "i5"] });
  assert.match(full, /"carried" holds 2 still-open/);
  assert.match(full, /No title yet on i4, i5/);
  assert.equal(carryFile([{ ask: "a" }]).items.length, 0);
  assert.match(carryLine("/p/x.json", 2), /carries 2 still-open/);
  assert.equal(pathFor("/p", "ses_1", "i3"), "/p/ses_1.i3.json");
  assert.equal(bareID("ses_1.i3"), "i3");
  assert.equal(askCut("  a\n b  "), "a b");
});

test("absorbTitles, untitledIssues, restoreCarried, pruneFile, and pointer close", () => {
  const led = ledger([
    issue("i1", "open", [row("real")], { title: "" }),
    issue("i2", "open", [], {}),
  ]);
  assert.deepEqual(untitledIssues(led, "i2"), ["i1"]);
  assert.equal(absorbTitles(led, { i1: "nine", i2: "should skip empty" }), true);
  assert.equal(led.issues[0].title, "nine");
  assert.equal(absorbCarried(led, [{ issue: "i1", ask: "real", status: "blocked" }]), true);
  assert.equal(led.issues[0].items[0].status, "blocked");
  const file = restoreCarried({ carried: [] }, [{ issue: "i1", ask: "real", status: "blocked" }]);
  assert.equal(file.carried.length, 1);
  assert.equal(pruneFile({ items: [row("a", "done"), row("b")] }).items.length, 1);
  const pointerIssue = issue("i3", "open", [
    row("pointer", "open", { fallback: true }), row("real work"),
  ]);
  assert.equal(closePointer(pointerIssue), true);
  assert.equal(pointerIssue.items[0].status, "done");
});

test("itemKey and stampItem file done time under a digest without duplicating the ask", () => {
  const target = issue("i1", "open", [row("finish this")]);
  const key = itemKey({ ask: "finish this" });
  stampItem(target, target.items[0], "2026-12-27T00:00:00Z");
  assert.equal(target.done_at, undefined);
  target.items[0].status = "done";
  stampItem(target, target.items[0], "2026-12-27T00:00:00Z");
  assert.equal(target.done_at[key], "2026-12-27T00:00:00Z");
});

test("every typed message opens an issue; injected text and a no-reply notice open none", () => {
  assert.equal(opensIssue("hello"), true);
  assert.equal(opensIssue("then you had better move them over to the handoff"), true);
  assert.equal(opensIssue("/handoff"), true);
  assert.equal(opensIssue("please continue from the last handoff"), true);
  assert.equal(opensIssue("This session is being continued from a previous conversation"), false);
  assert.equal(opensIssue("[agent-msg from=dev 17:27Z] (no reply) dev finished the turn your message started and didn't reply."), false);
  assert.equal(opensIssue("[agent-msg from=dev 17:27Z] the (no reply) case needs a test"), true);
});

test("model-facing close instructions direct status changes through workforce_done and name proof and evidence", () => {
  const toolOnly = /use only the workforce_done tool \{ item, status, proof \} to tick or add a row; do not edit the asks checklist by hand/i;
  const wording = /give status "done" and an optional one-line "proof"; the plugin attaches evidence itself; never edit owner or issue files/;
  const evidence = readFileSync(new URL("../pwf/skills/evidence/SKILL.md", import.meta.url), "utf8");
  const workforce = readFileSync(new URL("../pwf/skills/workforce/SKILL.md", import.meta.url), "utf8");
  const workList = readFileSync(new URL("../pwf/references/work-list.md", import.meta.url), "utf8");
  assert.match(ASKS_RULES, toolOnly);
  assert.match(evidence, toolOnly);
  assert.match(workforce, toolOnly);
  assert.match(evidence, wording);
  assert.match(workforce, wording);
  assert.match(workList, /Use only the `workforce_done` tool/);
  assert.match(workList, /do not edit the asks\s+checklist by hand/);
  assert.equal(workList.includes("valid whole-file writes"), false);
  assert.equal(evidence.includes("valid whole-file"), false);
  assert.equal(workforce.includes("valid whole-file"), false);
  assert.equal((evidence.match(/never edit owner or issue files/g) || []).length, 1);
  assert.equal((ASKS_RULES.match(/never edit owner or issue files/g) || []).length, 1);
  assert.equal(evidence.includes("requires a ledger, gate, or jury evidence reference"), false);
  assert.equal(workforce.includes("without a ledger, gate, or jury evidence reference"), false);
  const work: any = {
    issue: { id: "i1", sha256: "abc", title: "T", state: "open", askCount: 0, openCount: 0, updatedAt: "" },
    asks: { version: 1, issue: "i1", prompt: "", title: "T", items: [], carried: [] },
  };
  for (const view of [work, { ...work, queueRows: [] }]) {
    const section = renderSystemSection(view);
    assert.match(section, toolOnly);
    assert.match(section, wording);
    assert.equal(section.includes("valid whole-file"), false);
    assert.equal(section.includes("done/answered requires a ledger, gate, or jury evidence reference"), false);
  }
});

test("lateMarks lands finished file rows and carried marks", () => {
  const led = ledger([
    issue("i1", "open", [row("real")]),
    issue("i2", "open", [row("other")]),
  ]);
  const landed = lateMarks(led, [{
    issue: "i2", prompt: "", title: "", items: [{ ask: "other", status: "done" }],
    carried: [{ issue: "i1", ask: "real", status: "standing" }], titles: {},
  }]);
  assert.equal(led.issues[0].items[0].status, "standing");
  assert.equal(led.issues[1].items[0].status, "done");
  assert.equal(landed, 2);
});
