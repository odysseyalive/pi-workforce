import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAskFile, transitionAsk } from "../pwf/plugin/asks.ts";
import { createIssue, loadAllSessionLedgers, loadAskFile, updateQueueItem } from "../pwf/plugin/issues.ts";
import { emptyChannels, ledgerInput, ledgerTurnEnd } from "../pwf/plugin/ledger.ts";
import { assertOwnedWritable, paths, readJsonFile, sha256, withStateLock, writeOwnedJson } from "../pwf/plugin/state.ts";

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


function deadPid(): number {
  const result = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(typeof result.pid, "number");
  return result.pid!;
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!existsSync(path)) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function spawnNode(script: string, args: string[], t: any) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args],
    { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  return { child, exited, stderr: () => stderr };
}

test("a file that is cut short while it is read ends the read at once", (t) => {
  const file = join(isolated(t), "file");
  writeFileSync(file, "0123456789");
  // In a child with a time limit: the read is synchronous, and a loop in it would stop this whole run.
  const script = `import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const [state, file] = process.argv.slice(1), real = fs.fstatSync;
    fs.fstatSync = (...args) => { const stat = real(...args); fs.truncateSync(file, 4); return stat; };
    syncBuiltinESMExports();
    process.stdout.write((await import(state)).readBytesNoFollow(file));`;
  const done = spawnSync(process.execPath, ["--input-type=module", "-e", script,
    new URL("../pwf/plugin/state.ts", import.meta.url).href, file], { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
  assert.equal(done.signal, null, "still reading after 20 seconds");
  assert.deepEqual([done.status, done.stdout], [0, "0123"], done.stderr);
});

test("the checklist opens empty and the issue keeps a fallback pointer", { concurrency: false }, () => {
  const file = createAskFile("i1", "Preamble\n1. Inspect fixture\n2. Report result");
  assert.deepEqual(file.items, []);
  assert.equal(file.title, "");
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
  assert.equal(work.asks.items.length, 0);
  assert.equal(work.issue.items.length, 1);
  assert.equal(work.issue.items[0].fallback, true);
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

test("stale writer and stale recovery locks are reclaimed safely", { concurrency: false }, (t) => {
  const root = isolated(t);
  const dead = deadPid();
  const stateRoot = paths(root).root;
  mkdirSync(stateRoot, { recursive: true });
  const staleOwner = `${dead}.deadbeef`;
  const lock = join(stateRoot, "writer.lock");
  const recovery = join(stateRoot, `writer.lock.recover.${sha256(staleOwner).slice(0, 16)}`);
  writeFileSync(lock, staleOwner + "\n");
  writeFileSync(recovery, `${dead}.badc0de\n`);
  const result = withStateLock(root, () => {
    assert.match(readFileSync(lock, "utf8"), new RegExp(`^${process.pid}\\.`));
    return "reclaimed";
  });
  assert.equal(result, "reclaimed");
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(recovery), false);
});

test("a dead owner lock is still reclaimed immediately", { concurrency: false }, (t) => {
  const root = isolated(t);
  const stateRoot = paths(root).root;
  mkdirSync(stateRoot, { recursive: true });
  const lock = join(stateRoot, "writer.lock");
  writeFileSync(lock, `${deadPid()}.deadbeef\n`);
  const started = Date.now();
  const result = withStateLock(root, () => {
    assert.match(readFileSync(lock, "utf8"), new RegExp(`^${process.pid}\\.`));
    return "reclaimed";
  });
  const elapsed = Date.now() - started;
  assert.equal(result, "reclaimed");
  assert.ok(elapsed < 1000, `reclaim took ${elapsed}ms`);
  assert.equal(existsSync(lock), false);
});

test("8 concurrent processes calling withStateLock all succeed and lose no writes", { concurrency: false, timeout: 15000 }, async (t) => {
  const root = isolated(t);
  const ready = join(root, "ready");
  const go = join(root, "go");
  const counter = join(root, "counter.txt");
  const writers = join(root, "writers.log");
  const failures = join(root, "failures.log");
  mkdirSync(ready);
  const stateUrl = new URL("../pwf/plugin/state.ts", import.meta.url).href;
  const script = String.raw`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { withStateLock } from ${JSON.stringify(stateUrl)};
const id = process.argv[1];
const root = process.argv[2];
writeFileSync(root + "/ready/" + id, "");
while (!existsSync(root + "/go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
try {
  withStateLock(root, () => {
    const counterPath = root + "/counter.txt";
    const count = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8").trim()) : 0;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    writeFileSync(counterPath, String(count + 1));
    appendFileSync(root + "/writers.log", id + "\n");
  });
} catch (error) {
  appendFileSync(root + "/failures.log", id + " " +
    String(error && error.message || error).replace(/\n/g, " ") + "\n");
  process.exitCode = 1;
}
`;
  const count = 8;
  const children = Array.from({ length: count }, (_, index) =>
    spawnNode(script, [String(index), root], t));
  try {
    for (let index = 0; index < count; index += 1) await waitForFile(join(ready, String(index)));
    writeFileSync(go, "go");
    const codes = await Promise.all(children.map((child) => child.exited));
    for (let index = 0; index < count; index += 1) {
      assert.equal(codes[index], 0, children[index].stderr());
    }
  } finally {
    writeFileSync(go, "go");
  }
  assert.equal(existsSync(failures), false, existsSync(failures) ? readFileSync(failures, "utf8") : "");
  assert.equal(Number(readFileSync(counter, "utf8").trim()), count);
  const ids = readFileSync(writers, "utf8").trim().split("\n").filter(Boolean).sort();
  assert.deepEqual(ids, Array.from({ length: count }, (_, index) => String(index)).sort());
  assert.equal(existsSync(join(paths(root).root, "writer.lock")), false);
});

test("a live holder past the wait limit produces the loud active error", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  const stateRoot = paths(root).root;
  mkdirSync(stateRoot, { recursive: true });
  const ready = join(root, "holder-ready");
  const script = String.raw`
import { writeFileSync } from "node:fs";
const ready = process.argv[1];
writeFileSync(ready, String(process.pid));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
`;
  const holder = spawnNode(script, [ready], t);
  await waitForFile(ready);
  const token = `${holder.child.pid}.c0ffee`;
  const lock = join(stateRoot, "writer.lock");
  writeFileSync(lock, token + "\n");
  const started = Date.now();
  assert.throws(
    () => withStateLock(root, () => "never"),
    new RegExp(`workforce writer active \\(pid ${holder.child.pid}\\); no state changed`),
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 2900, `expected wait near 3s, got ${elapsed}ms`);
  assert.ok(elapsed < 6000, `waited too long: ${elapsed}ms`);
  assert.equal(readFileSync(lock, "utf8"), token + "\n");
});

test("a nested withStateLock in the same process throws at once", { concurrency: false }, (t) => {
  const root = isolated(t);
  const result = withStateLock(root, () => {
    const started = Date.now();
    assert.throws(
      () => withStateLock(root, () => "inner"),
      new RegExp(`workforce writer active \\(pid ${process.pid}\\); no state changed`),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `nested lock waited ${elapsed}ms`);
    return "outer";
  });
  assert.equal(result, "outer");
  assert.equal(existsSync(join(paths(root).root, "writer.lock")), false);
});

test("an empty lock file being created retries until a valid token appears", { concurrency: false, timeout: 10000 }, async (t) => {
  const root = isolated(t);
  const stateRoot = paths(root).root;
  mkdirSync(stateRoot, { recursive: true });
  const lock = join(stateRoot, "writer.lock");
  writeFileSync(lock, "");
  const staleToken = `${deadPid()}.abcdef`;
  const creatorScript = String.raw`
import { writeFileSync } from "node:fs";
const lock = process.argv[1];
const token = process.argv[2];
const delay = Number(process.argv[3]);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
writeFileSync(lock, token + "\n");
`;
  const creator = spawnNode(creatorScript, [lock, staleToken, "80"], t);
  const started = Date.now();
  const result = withStateLock(root, () => {
    assert.match(readFileSync(lock, "utf8"), new RegExp(`^${process.pid}\\.`));
    return "created";
  });
  assert.equal(result, "created");
  assert.ok(Date.now() - started >= 40, "should have retried while the lock was empty");
  assert.equal(await creator.exited, 0, creator.stderr());
  assert.equal(existsSync(lock), false);
});

test("concurrent writers do not both enter after a stale lock", { concurrency: false, timeout: 15000 }, async (t) => {
  const root = isolated(t);
  const stateRoot = paths(root).root;
  mkdirSync(stateRoot, { recursive: true });
  const lock = join(stateRoot, "writer.lock");
  writeFileSync(lock, `${deadPid()}.deadbeef\n`);
  const ready = join(root, "ready");
  const go = join(root, "go");
  const events = join(root, "events.log");
  mkdirSync(ready);
  const stateUrl = new URL("../pwf/plugin/state.ts", import.meta.url).href;
  const script = String.raw`
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { withStateLock } from ${JSON.stringify(stateUrl)};
const id = process.argv[1];
const root = process.argv[2];
writeFileSync(root + "/ready/" + id, "");
while (!existsSync(root + "/go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
try {
  withStateLock(root, () => {
    appendFileSync(root + "/events.log", "enter " + id + "\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    appendFileSync(root + "/events.log", "exit " + id + "\n");
  });
} catch (error) {
  appendFileSync(root + "/events.log", "busy " + id + " " +
    String(error && error.message || error).replace(/\n/g, " ") + "\n");
}
`;
  const count = 8;
  const children = Array.from({ length: count }, (_, index) =>
    spawnNode(script, [String(index), root], t));
  try {
    for (let index = 0; index < count; index += 1) await waitForFile(join(ready, String(index)));
    writeFileSync(go, "go");
    const codes = await Promise.all(children.map((child) => child.exited));
    for (let index = 0; index < count; index += 1) {
      assert.equal(codes[index], 0, children[index].stderr());
    }
  } finally {
    writeFileSync(go, "go");
  }
  const lines = readFileSync(events, "utf8").trim().split("\n").filter(Boolean);
  let active = 0;
  let maxActive = 0;
  let enters = 0;
  for (const line of lines) {
    if (line.startsWith("enter ")) {
      enters += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
    } else if (line.startsWith("exit ")) {
      active -= 1;
    }
  }
  assert.equal(maxActive, 1, lines.join("\n"));
  assert.ok(enters >= 1);
  assert.equal(existsSync(lock), false);
});

test("a closed unfinished issue reopens under lock and reads do not corrupt a writer", { concurrency: false, timeout: 15000 }, async (t) => {
  const root = isolated(t);
  const work = createIssue(root, "s1", "please track this unfinished request");
  const closed = readJsonFile<any>(work.issuePath);
  closed.state = "closed";
  closed.closed_at = "2026-01-01T00:00:00.000Z";
  writeOwnedJson(root, work.issuePath, closed, "test:close");
  const lock = join(paths(root).root, "writer.lock");
  writeFileSync(lock, `${process.pid}.c0ffee\n`);
  const whileBusy = loadAllSessionLedgers(root).get("s1")?.issues.find((row) => row.id === work.issue.id);
  assert.equal(whileBusy?.state, "open");
  assert.equal(readJsonFile<any>(work.issuePath).state, "closed");
  assert.doesNotThrow(() => assertOwnedWritable(root, work.issuePath));
  rmSync(lock);

  const ready = join(root, "writer-ready");
  const stateUrl = new URL("../pwf/plugin/state.ts", import.meta.url).href;
  const writerScript = String.raw`
import { writeFileSync } from "node:fs";
import { readJsonFile, withStateLock, writeOwnedJson } from ${JSON.stringify(stateUrl)};
const root = process.argv[1];
const target = process.argv[2];
const ready = process.argv[3];
withStateLock(root, () => {
  writeFileSync(ready, "ready");
  const issue = readJsonFile(target);
  issue.title = "writer title";
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  writeOwnedJson(root, target, issue, "test:writer");
});
`;
  const writer = spawnNode(writerScript, [root, work.issuePath, ready], t);
  await waitForFile(ready);
  const during = loadAllSessionLedgers(root).get("s1")?.issues.find((row) => row.id === work.issue.id);
  assert.equal(during?.state, "open");
  assert.equal(during?.title, "writer title");
  assert.equal(await writer.exited, 0, writer.stderr());
  assert.equal(readJsonFile<any>(work.issuePath).title, "writer title");
  assert.equal(readJsonFile<any>(work.issuePath).state, "open");
  assert.doesNotThrow(() => assertOwnedWritable(root, work.issuePath));

  const persisted = loadAllSessionLedgers(root).get("s1")?.issues.find((row) => row.id === work.issue.id);
  assert.equal(persisted?.state, "open");
  assert.equal(persisted?.title, "writer title");
  const disk = readJsonFile<any>(work.issuePath);
  assert.equal(disk.state, "open");
  assert.equal(disk.closed_at, undefined);
  assert.equal(disk.title, "writer title");
  assert.doesNotThrow(() => assertOwnedWritable(root, work.issuePath));
  assert.equal(updateQueueItem(root, "s1", { session: "s1", issue: work.issue.id, ask: work.issue.ask },
    (item: any) => { item.asked = true; }), true);
  assert.doesNotThrow(() => assertOwnedWritable(root, work.issuePath));
});

test("updateQueueItem keeps the issue index summary in sync under lock", { concurrency: false }, (t) => {
  const root = isolated(t);
  const work = createIssue(root, "s1", "yes");
  const before = readJsonFile<any>(paths(root).index).sessions.s1.issues.find((row: any) => row.id === work.issue.id);
  assert.equal(before.openCount, 1);
  const changed = updateQueueItem(root, "s1", { session: "s1", issue: work.issue.id, ask: work.issue.ask },
    (item: any) => { item.status = "done"; });
  assert.equal(changed, true);
  const after = readJsonFile<any>(paths(root).index).sessions.s1.issues.find((row: any) => row.id === work.issue.id);
  assert.equal(after.openCount, 0);
  assert.equal(after.state, "open");
  assert.equal(after.updatedAt, readJsonFile<any>(work.issuePath).updatedAt);
  assert.doesNotThrow(() => assertOwnedWritable(root, paths(root).index));
});
