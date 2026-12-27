import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  absorbCarried, briefLine, carry, headLine, opensIssue, reminderLine, wantsChecklist,
} from "../pwf/plugin/checklist.ts";
import {
  checklistPrompt, consumeReminder, createIssue, loadIssue, markReminderDue,
} from "../pwf/plugin/issues.ts";

function isolated(t: any): string {
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  const root = mkdtempSync(join(tmpdir(), "pwf-request-loss-"));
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
function ledger(issues: any[], sessionID = "ses_1"): any {
  return { version: 1, sessionID, issues };
}
function issue(id: string, items: any[] = [], extra: any = {}): any {
  return { id, state: "open", items, ...extra };
}
function row(ask: string, status = "open", extra: any = {}): any {
  return { ask, status, ...extra };
}

test("a short typed message opens an issue; injected text and a no-reply notice do not", () => {
  assert.equal(opensIssue("then you had better move them over to the handoff"), true);
  assert.equal(opensIssue("yes"), true);
  assert.equal(opensIssue("  "), false);
  assert.equal(opensIssue("Base directory for this skill: /x"), false);
  assert.equal(opensIssue("[agent-msg from=dev 17:27Z] (no reply) dev finished the turn your message started and didn't reply."), false);
  assert.equal(opensIssue("[agent-msg from=dev 17:27Z] the (no reply) case needs a test"), true);
});

test("a short message gets the brief line; work that is usually short gets the full text", () => {
  assert.equal(wantsChecklist("then you had better move them over to the handoff"), false);
  assert.equal(wantsChecklist("one two three four five six seven eight nine ten eleven twelve"), true);
  for (const text of ["/agenda today", "pick up from the latest handoff",
    "please track these in the work list", "[agent-msg from=dev] short"]) {
    assert.equal(wantsChecklist(text), true, text);
  }
  const line = briefLine("/p/x.i8.json", "i8", 2);
  assert.match(line, /^Asks checklist for this message: \/p\/x\.i8\.json\./);
  assert.ok(line.length < 420, "brief is " + line.length + " characters");
});

test("a later turn can close, or take on, a message held only by its fallback", () => {
  const held = () => ledger([issue("i1", [row("move them", "open", { fallback: true })])]);
  const mark = (led: any, status: string) => absorbCarried(led, [
    { issue: "i1", ask: "move them", status },
  ]);
  let led = held();
  mark(led, "tracked");
  assert.equal(led.issues[0].items[0].status, "open", "the word it is carried under is no mark");
  mark(led, "done");
  assert.equal(led.issues[0].items[0].status, "done");
  led = held();
  mark(led, "standing");
  assert.equal(led.issues[0].items[0].status, "standing");
  assert.equal(led.issues[0].items[0].fallback, undefined, "the session took it as its own row");
});

test("unsplit messages are carried after real work, never in place of it", () => {
  const led = ledger([issue("i1", [row("real work")])]);
  for (let n = 2; n < 60; n += 1) {
    led.issues.push(issue("i" + n, [row("yes " + n, "open", { fallback: true })]));
  }
  const rows = carry(led);
  assert.equal(rows[0].ask, "real work");
  assert.equal(rows.length, 40);
  assert.doesNotMatch(headLine("/p/x.json", { carried: rows }), /partitioned/);
});

test("a message left unmarked is named once", () => {
  const led = ledger([issue("i1", [row("yes", "open", { fallback: true })], { reminder: "due" })]);
  assert.match(reminderLine(led), /No status was written for i1:/);
  assert.equal(reminderLine(led), "");
});

test("the project index counts a user's fallback-only message, not another agent's", { concurrency: false }, (t) => {
  const root = isolated(t);
  const user = createIssue(root, "s1", "yes");
  const index = JSON.parse(readFileSync(join(root, ".pi", "workforce", "issues", "index.json"), "utf8"));
  const userRow = index.sessions.s1.issues.find((item: any) => item.id === user.issue.id);
  assert.equal(userRow.openCount, 1);
  assert.equal(userRow.askCount, 1);
  const peer = createIssue(root, "s1", "[agent-msg from=dev] yes");
  const after = JSON.parse(readFileSync(join(root, ".pi", "workforce", "issues", "index.json"), "utf8"));
  const peerRow = after.sessions.s1.issues.find((item: any) => item.id === peer.issue.id);
  assert.equal(peerRow.openCount, 0);
});

test("many open issues are kept; no session cap deletes the oldest", { concurrency: false }, (t) => {
  const root = isolated(t);
  for (let n = 0; n < 45; n += 1) createIssue(root, "s1", "open request number " + n + " with enough words to be a full ask");
  const index = JSON.parse(readFileSync(join(root, ".pi", "workforce", "issues", "index.json"), "utf8"));
  assert.equal(index.sessions.s1.issues.length, 45);
  assert.equal(loadIssue(root, "s1", "i1").state, "open");
});

test("a message left unmarked gets one lifecycle reminder from the issue record", { concurrency: false }, (t) => {
  const root = isolated(t);
  const work = createIssue(root, "s1", "yes");
  assert.equal(work.issue.brief, true);
  markReminderDue(root, "s1", work.issue.id);
  const first = consumeReminder(root, "s1");
  assert.match(first, new RegExp("No status was written for " + work.issue.id + ":"));
  assert.equal(consumeReminder(root, "s1"), "");
  assert.equal(loadIssue(root, "s1", work.issue.id).reminder, "told");
});

test("a short message's checklist prompt is brief, and the unmarked reminder rides it once", { concurrency: false }, (t) => {
  const root = isolated(t);
  const work = createIssue(root, "s1", "yes");
  markReminderDue(root, "s1", work.issue.id);
  const prompt = checklistPrompt(root, "s1", work.issue.id);
  assert.match(prompt, /It is recorded as "i1"/);
  assert.doesNotMatch(prompt, /Write the asks checklist/);
  assert.match(prompt, /No status was written for i1:/);
  const again = checklistPrompt(root, "s1", work.issue.id);
  assert.doesNotMatch(again, /No status was written/);
});
