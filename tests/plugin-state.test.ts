import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAskFile, splitAsks, transitionAsk } from "../pwf/plugin/asks.ts";
import { createIssue, loadAskFile } from "../pwf/plugin/issues.ts";
import { emptyChannels, ledgerInput, ledgerTurnEnd } from "../pwf/plugin/ledger.ts";
import { paths, readJsonFile, sha256, writeOwnedJson } from "../pwf/plugin/state.ts";

function isolated(t: any): string {
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  const root = mkdtempSync(join(tmpdir(), "pwf-state-test-"));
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

test("numbered asks become separate open rows", { concurrency: false }, () => {
  const file = createAskFile("i1", "Preamble\n1. Inspect fixture\n2. Report result");
  assert.deepEqual(file.items, [
    { ask: "Inspect fixture", status: "open" },
    { ask: "Report result", status: "open" },
  ]);
  assert.equal(splitAsks("One unmarked ask").length, 1);
});

test("done and answered reject prose-only closure", { concurrency: false }, () => {
  const item = { ask: "Prove it", status: "open" as const };
  assert.throws(() => transitionAsk(item, "done"), /requires a ledger, gate, or jury/);
  assert.throws(() => transitionAsk(item, "answered"), /requires a ledger, gate, or jury/);
  assert.equal(transitionAsk(item, "done", { kind: "ledger", ref: "turn-end-1" }).status, "done");
  assert.throws(() => transitionAsk(item, "blocked"), /requires a reason/);
});

test("issue, asks, index, and ledger preserve digests without prompt leakage", { concurrency: false }, (t) => {
  const root = isolated(t);
  const prompt = "1. Inspect fixture\n2. Report result";
  const work = createIssue(root, "session-one", prompt);
  assert.equal(work.issue.sha256, sha256(prompt));
  assert.equal(work.issue.chars, prompt.length);
  assert.equal(work.asks.items.length, 2);
  ledgerInput(root, "session-one", "interactive", prompt, work.issue.id);
  ledgerTurnEnd(root, "session-one", work.issue.id, "Everything is done", 0, emptyChannels());

  const index = readFileSync(paths(root).index, "utf8");
  assert.equal(index.includes(prompt), false);
  const ledger = readFileSync(join(paths(root).ledger, "session-one.jsonl"), "utf8");
  assert.equal(ledger.includes(prompt), false);
  assert.equal(ledger.includes("Everything is done"), false);
  const records = ledger.trim().split("\n").map(JSON.parse);
  assert.deepEqual(records.map((record) => record.kind), ["input", "turn_end"]);
  assert.equal(readJsonFile<any>(work.issuePath).sha256, sha256(prompt));
});

test("character counts use Unicode code points", { concurrency: false }, (t) => {
  const root = isolated(t);
  const prompt = "Check 🌱 and café";
  const work = createIssue(root, "session-one", prompt);
  assert.equal(work.issue.chars, Array.from(prompt).length);
  assert.notEqual(work.issue.chars, prompt.length);
});

test("an edited index is rejected before any new issue files appear", { concurrency: false }, (t) => {
  const root = isolated(t);
  createIssue(root, "session-one", "First");
  const indexPath = paths(root).index;
  writeFileSync(indexPath, readFileSync(indexPath, "utf8") + " ");
  assert.throws(() => createIssue(root, "session-one", "Second"), /hand-edited state/);
  assert.equal(existsSync(join(paths(root).asks, "session-one.i2.json")), false);
  assert.equal(existsSync(join(paths(root).issues, "session-one.i2.json")), false);
});

test("owned state refuses hand-edit overwrite and symlink reads", { concurrency: false }, (t) => {
  const root = isolated(t);
  const work = createIssue(root, "session-one", "Check ownership");
  const original = readJsonFile<any>(work.issuePath);
  writeFileSync(work.issuePath, JSON.stringify({ ...original, state: "closed" }));
  assert.throws(() => writeOwnedJson(root, work.issuePath, original, "test"), /hand-edited state/);

  const target = join(root, "innocent.json");
  writeFileSync(target, "{}\n");
  rmSync(work.asksPath);
  symlinkSync(target, work.asksPath);
  assert.throws(() => loadAskFile(root, "session-one", work.issue.id), /no-follow|regular/);
});

test("a live writer fails loudly without waiting", { concurrency: false }, (t) => {
  const root = isolated(t);
  const lock = join(paths(root).root, "writer.lock");
  mkdirSync(paths(root).root, { recursive: true });
  writeFileSync(lock, `${process.pid}.c0ffee\n`);
  const started = Date.now();
  assert.throws(() => createIssue(root, "session-one", "No waiting"), /writer active/);
  assert.ok(Date.now() - started < 1000);
  writeFileSync(lock, "malformed\n");
  assert.throws(() => createIssue(root, "session-one", "No stale guessing"), /malformed/);
  assert.equal(readFileSync(lock, "utf8"), "malformed\n");
});
