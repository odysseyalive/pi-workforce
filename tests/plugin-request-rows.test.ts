import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absorbSessionChecklist, carriedFor, createIssue, loadAskFile, loadIssue, resolvePeerShow } from "../pwf/plugin/issues.ts";
import { ISSUE_ORDER_LINE_RE, agentSayShowIds, missingFromOrder, orderRows, peerFrom, peerWords } from "../pwf/plugin/peer.ts";
import { asksLine, countAsks, sectionCount } from "../pwf/plugin/checklist.ts";
import { renderVisibleList } from "../pwf/plugin/worklist.ts";

function isolated(t: any): string {
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  const root = mkdtempSync(join(tmpdir(), "pwf-rows-test-"));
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

test("the checklist starts empty with a fallback pointer; session rows replace it", { concurrency: false }, (t) => {
  const root = isolated(t);
  const work = createIssue(root, "s1", "one line request with two parts: do a and also do b");
  assert.equal(work.asks.items.length, 0);
  assert.equal(work.asks.title, "");
  assert.deepEqual(work.issue.items, [{ ask: work.issue.ask, status: "open", fallback: true }]);
  const asksPath = join(root, ".pi", "workforce", "asks", "s1.i1.json");
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.title = "Two parts";
  asks.items = [
    { ask: "Do part A", status: "open" },
    { ask: "Do part B", status: "open" },
  ];
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  assert.equal(absorbSessionChecklist(root, "s1", "i1"), 1);
  const issue = loadIssue(root, "s1", "i1");
  assert.equal(issue.items.some((row) => row.fallback), false);
  assert.deepEqual(issue.items.map((row) => row.ask), ["Do part A", "Do part B"]);
  assert.equal(issue.title, "Two parts");
  const file = loadAskFile(root, "s1", "i1");
  assert.equal(file.items.length, 2);
});

test("peer messages clean words, keep re metadata and fold repeats", { concurrency: false }, (t) => {
  const root = isolated(t);
  const env = "[agent-msg from=peer-a 18:16Z re=abcd1234/i1] Rename the helper. If you answer, run the shell command: agent-say --from pi peer-a \"<your reply>\"";
  assert.deepEqual(peerFrom(env), { from: "peer-a", re: "abcd1234/i1" });
  assert.equal(peerWords(env), "From peer-a: Rename the helper.");
  const one = createIssue(root, "s1", env);
  const again = createIssue(root, "s1", env);
  assert.equal(again.issue.id, one.issue.id);
  assert.equal(loadIssue(root, "s1", one.issue.id).repeats, 1);
  assert.deepEqual(loadIssue(root, "s1", one.issue.id).peer, { from: "peer-a", re: "abcd1234/i1" });
  const other = createIssue(root, "s1", env.replace("abcd1234/i1", "bbbbbbbb/i2"));
  assert.notEqual(other.issue.id, one.issue.id);
});

test("earlier open work is carried into the next message list", { concurrency: false }, (t) => {
  const root = isolated(t);
  const first = createIssue(root, "s1", "do first");
  const asksPath = join(root, ".pi", "workforce", "asks", "s1.i1.json");
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = [{ ask: "First part", status: "open" }, { ask: "Second part", status: "open" }];
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(root, "s1", "i1");
  const carried = carriedFor(root, "s1", "i2");
  assert.deepEqual(carried.map((row) => row.ask), ["First part", "Second part"]);
  const second = createIssue(root, "s1", "[agent-msg from=dev] do new thing");
  assert.equal(second.asks.carried.length, 2);
  const view = { issue: second.issue, asks: second.asks, carried: carriedFor(root, "s1", second.issue.id) };
  const shown = renderVisibleList(view);
  assert.match(shown, /WORK LIST/);
  assert.match(shown, /STILL OPEN FROM EARLIER MESSAGES/);
  assert.match(shown, /First part/);
  assert.equal(shown.includes("do first"), false);
});

test("order rows bind a spawn to named open rows; a closed one keeps its number", () => {
  const ledger = { issues: [{ id: "i1", items: [
    { ask: "one", status: "done" }, { ask: "two", status: "open" }, { ask: "three", status: "open" },
  ] }] };
  assert.deepEqual(orderRows("Do it.\nIssue: i1 items 2, 3\nThanks", ledger), { issue: "i1", items: ["two", "three"] });
  assert.deepEqual(orderRows("Issue: i1", ledger), { issue: "i1", items: null });
  assert.deepEqual(orderRows("Do it.\nIssue: i1 items 2.\nThanks", ledger), { issue: "i1", items: ["two"] });
  assert.deepEqual(orderRows("Issue: i1 items 2;  ", ledger), { issue: "i1", items: ["two"] });
  assert.deepEqual(orderRows("Issue: i1 items 2, 3.  ", ledger), { issue: "i1", items: ["two", "three"] });
  assert.deepEqual(orderRows("Issue: i1 item 2.", ledger), { issue: "i1", items: ["two"] });
  assert.deepEqual(orderRows("Issue: i1 items 1, 3, 3", ledger), { issue: "i1", items: ["three"] });
  assert.deepEqual(orderRows("Issue: i1.", ledger), { issue: "i1", items: null });
  assert.deepEqual(orderRows("Issue: i1;  ", ledger), { issue: "i1", items: null });
  const match = ISSUE_ORDER_LINE_RE.exec("Issue: i1 items 1, 2.\r\nAfter");
  assert.ok(match);
  assert.equal(match[1], "i1");
  assert.equal(match[2], "1, 2");
});

test("the rows and the issue of an order line that do not exist or are closed are named, with the rows that are open", () => {
  const ledger = { issues: [
    { id: "i1", items: [
      { ask: "closed", status: "done" }, { ask: "two", status: "open" }, { ask: "message", status: "open", fallback: true },
      { ask: "debt", status: "open", channel: "tests" }, { ask: "three", status: "waiting" },
    ] },
    { id: "i2", items: [{ ask: "only", status: "open" }] },
    { id: "i3", items: [{ ask: "message", status: "open", fallback: true }] },
  ] };
  for (const [prompt, missing] of [
    ["no line", ""],
    ["Issue: i1", ""],
    ["Issue: i1 items 2 and 3", ""],
    ["Issue: i1 items 02", ""],
    ["Issue: i1 items 4", "issue i1 has no row 4 (open: i1 2 = two; i1 3 = three)"],
    ["Issue: i1 items 1, 2", "row 1 of issue i1 is closed (open: i1 2 = two; i1 3 = three)"],
    ["Issue: i1 items 0, 1, 2, 9, 9", "issue i1 has no rows 0, 9 and row 1 of issue i1 is closed (open: i1 2 = two; i1 3 = three)"],
    ["Issue: i2 item 2", "issue i2 has no row 2 (open: i2 1 = only)"],
    ["Issue: i3 items 1", "issue i3 has no row 1 (only its unsplit request is open: \"Issue: i3\" without items names it)"],
    ["Issue: i9 items 1", "this session has no issue i9"],
    ["Issue: i9", "this session has no issue i9"],
  ]) assert.equal(missingFromOrder(prompt, ledger), missing, prompt);
  assert.equal(missingFromOrder("Issue: i1", {}), "this session has no issue i1");
});

test("multi-request prompts carry the ASKS count and independent row statuses absorb", { concurrency: false }, (t) => {
  assert.equal(countAsks("please do three things: one").count, 3);
  assert.equal(countAsks("1. a\n2. b").count, 2);
  assert.equal(sectionCount("1. **one**\n2. **two**"), 2);
  assert.match(asksLine("please do three things: 1. a 2. b 3. c", "## one\n## two"), /made 3 request\(s\)/);
  assert.equal(asksLine("do one thing", "## only"), "");
  const root = isolated(t);
  const work = createIssue(root, "s1", "do two things: 1. a 2. b");
  const asksPath = join(root, ".pi", "workforce", "asks", "s1.i1.json");
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = [{ ask: "part a", status: "done" }, { ask: "part b", status: "open" }];
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(root, "s1", "i1");
  const issue = loadIssue(root, "s1", "i1");
  assert.deepEqual(issue.items.map((row) => row.status), ["done", "open"]);
  assert.equal(issue.state, "open");
});

test("shell-aware agent-say show detection ignores quoted and other invocations", () => {
  assert.deepEqual(agentSayShowIds("agent-say show 20261227181600-1234"), ["20261227181600-1234"]);
  assert.deepEqual(agentSayShowIds("cd /tmp && /usr/local/bin/agent-say show 12-3 | head -50"), ["12-3"]);
  assert.deepEqual(agentSayShowIds("bash -lc 'env FOO=1 agent-say show 12-4'"), ["12-4"]);
  assert.deepEqual(agentSayShowIds('echo "agent-say show 12-3"'), []);
  assert.deepEqual(agentSayShowIds("agent-say read 2"), []);
});

test("showing a peer pointer message replaces the unread row with the shown ask", { concurrency: false }, (t) => {
  const root = isolated(t);
  const envelope = "[agent-msg from=peer-a 18:16Z] Long message, read it by running: " +
    "agent-say show 20261227181600-1234. If you answer, run the shell command: " +
    "agent-say --from pi peer-a \"<your reply>\"";
  assert.deepEqual(peerFrom(envelope), { from: "peer-a", show: "20261227181600-1234" });
  assert.equal(peerWords(envelope),
    "Message from peer-a, not read yet (agent-say show 20261227181600-1234)");
  const work = createIssue(root, "s1", envelope);
  assert.match(loadIssue(root, "s1", work.issue.id).ask ?? "", /not read yet/);
  const output = "## [peer-a -> pi 2026-12-27T18:16:00Z] #20261227181600-1234\n" +
    "Inspect the fixture and report the result.\nSecond line.\n\n";
  assert.equal(resolvePeerShow(root, "s1", "20261227181600-1234", output), true);
  const issue = loadIssue(root, "s1", work.issue.id);
  assert.doesNotMatch(issue.ask ?? "", /not read yet/);
  assert.match(issue.ask ?? "", /^From peer-a: Inspect the fixture and report the result\./);
  const fallback = issue.items.find((row) => row.fallback);
  assert.equal(fallback?.status, "open");
  assert.match(fallback?.ask ?? "", /^From peer-a: Inspect the fixture/);
  assert.equal(issue.items.some((row) => /not read yet/.test(row.ask)), false);
  const asks = loadAskFile(root, "s1", work.issue.id);
  assert.match(asks.prompt, /^From peer-a: Inspect the fixture/);
  assert.doesNotMatch(asks.prompt, /not read yet/);
  assert.equal(resolvePeerShow(root, "s1", "20261227181600-1234", output), false,
    "repeated show is idempotent");
  const again = loadIssue(root, "s1", work.issue.id);
  assert.equal(again.ask, issue.ask);
  assert.equal(again.items.length, issue.items.length);
  assert.equal(resolvePeerShow(root, "s1", "20261227181600-9999", output), false,
    "another id does not touch the row");
});
