// The whole queue, worked by a scripted session that knows only what it is shown.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  absorbAllSessionChecklists, absorbSessionChecklist, createIssue, loadIssue,
  queueForSession, updateQueueItem, writeQueueFile,
} from "../pwf/plugin/issues.ts";
import { HEAD, WAITING, render, rowKey, signature, workable } from "../pwf/plugin/queue.ts";
import { initialLoopState, shouldContinue } from "../pwf/plugin/worklist-continue.ts";
import { paths, readJsonFile, writeOwnedJson } from "../pwf/plugin/state.ts";

const FULL = process.env.PWF_QUEUE_SCALE === "1";
const SESSIONS = FULL ? 60 : 24;
const HANDOFF = FULL ? 1000 : 120;
const WEEKS_AGO = "2026-11-20T00:00:00Z";
const ME = "ses_me";

function seedIssue(cwd: string, session: string, issue: any): void {
  const target = path.join(paths(cwd).issues, `${session}.${issue.id}.json`);
  const record = {
    version: 1, session, title: "", sha256: "x", chars: 1, kinds: [], senses: [],
    state: "open", items: [], spawns: [], createdAt: WEEKS_AGO, updatedAt: WEEKS_AGO,
    ...issue,
  };
  writeOwnedJson(cwd, target, record, "queue-run-test");
}

function everyRow(cwd: string): Map<string, any> {
  const rows = new Map<string, any>();
  const directory = paths(cwd).issues;
  for (const name of fs.readdirSync(directory)) {
    if (name === "index.json" || !name.endsWith(".json")) continue;
    const issue = readJsonFile<any>(path.join(directory, name));
    const session = issue.session || name.replace(/\.i\d+\.json$/, "");
    for (const item of issue.items || []) {
      rows.set([session, issue.id, item.ask].join(" | "), { state: issue.state, ...item });
    }
  }
  return rows;
}

function seed(cwd: string): void {
  for (let s = 0; s < SESSIONS; s += 1) {
    const items = [];
    for (let n = 0; n < 10; n += 1) {
      items.push({ ask: "ended " + s + " row " + n, at: WEEKS_AGO,
        status: n === 0 ? "blocked" : n === 1 ? "decision" : "open" });
    }
    seedIssue(cwd, "ses_old" + s, { id: "i1", ask: "work", items });
    seedIssue(cwd, "ses_old" + s, { id: "i2", ask: "a", items: [
      { ask: "unsplit message " + s, status: "open", fallback: true, at: WEEKS_AGO },
    ] });
    seedIssue(cwd, "ses_old" + s, { id: "i3", state: "closed", ask: "b", items: [
      { ask: "closed too early " + s, status: "open", fallback: true, at: WEEKS_AGO },
    ] });
  }
  seedIssue(cwd, "ses_busy", { id: "i1", ask: "x", updatedAt: new Date().toISOString(),
    items: [{ ask: "another session is on this", status: "open" }] });
  seedIssue(cwd, "ses_helper", { id: "i1", ask: "x", child: true,
    items: [{ ask: "an order to a helper agent", status: "open", at: WEEKS_AGO }] });
}

function writeLines(cwd: string, session: string, issueId: string): void {
  writeQueueFile(cwd, session, issueId);
}

test("every row that can be worked is closed, and none is lost", { timeout: 600000 }, () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pwf-queue-"));
  try {
    seed(cwd);
    const first = createIssue(cwd, ME, "Please pick up the latest handoff and work through all of it.");
    const asksPath = first.asksPath;
    const file0 = JSON.parse(fs.readFileSync(asksPath, "utf8"));
    file0.title = "Handoff queue";
    file0.items = Array.from({ length: HANDOFF }, (_, n) => ({
      ask: "handoff row " + n, status: "open", from: "handoff-1#r" + n, at: WEEKS_AGO,
    }));
    fs.writeFileSync(asksPath, JSON.stringify(file0, null, 2) + "\n");
    absorbSessionChecklist(cwd, ME, first.issue.id);

    let currentIssueId = first.issue.id;
    let loop = initialLoopState(currentIssueId, 25);
    loop.prompt = "Please pick up the latest handoff and work through all of it.";
    writeLines(cwd, ME, currentIssueId);
    const expected = everyRow(cwd);
    let rounds = 0;
    let messages = 0;
    let shown = 0;
    let choiceSeen = 0;
    const stuck = (ask: string) => /^handoff row (3|4|5|6|7|8|9)$/.test(ask);
    const currentLog = () => path.join(paths(cwd).asks, `${ME}.${currentIssueId}.json`);
    const readAsks = () => JSON.parse(fs.readFileSync(currentLog(), "utf8"));
    const checkList = (provided?: any[]) => {
      const rows = provided || queueForSession(cwd, ME, currentIssueId).rows;
      const current = loadIssue(cwd, ME, currentIssueId);
      const text = render({ sessionID: ME, issues: [current] }, { rows, current: currentIssueId });
      if (!text || !text.includes("WORK LIST")) return;
      const lines = text.split("\n").slice(1).filter((line) => line.startsWith("  "));
      const more = /^ {2}and (\d+) more items?$/.exec(lines[lines.length - 1] || "");
      const shownRows = lines.length - (more ? 1 : 0);
      assert.ok(shownRows <= HEAD, "more than five rows shown:\n" + text);
      assert.equal(shownRows + (more ? Number(more[1]) : 0), rows.length,
        "the count is not the whole queue:\n" + text + "\nrows=" + rows.length);
      const asks = readAsks();
      assert.ok((asks.items || []).length + (asks.carried || []).length <= HEAD,
        "the file holds more than is shown");
      shown += 1;
    };
    const writeMark = (targets: string[], settle: boolean) => {
      const asks = readAsks();
      const mark = (row: any) => ({ ...row, status: "done", proof: "run " + rounds });
      const matches = (row: any) => settle ? row.status === "tracked" : targets.includes(row.ask);
      const items = (asks.items || []).filter(matches);
      const carried = (asks.carried || []).filter(matches);
      if (!items.length && !carried.length) return false;
      asks.items = (asks.items || []).map((row: any) => matches(row) ? mark(row) : row);
      asks.carried = (asks.carried || []).map((row: any) => matches(row) ? mark(row) : row);
      fs.writeFileSync(currentLog(), JSON.stringify(asks, null, 2) + "\n");
      absorbSessionChecklist(cwd, ME, currentIssueId);
      return true;
    };
    const nextTurn = (): string => {
      absorbSessionChecklist(cwd, ME, currentIssueId);
      const queue = queueForSession(cwd, ME, currentIssueId);
      const rows = queue.rows;
      const passed = loop.passed ?? (loop.passed = []);
      if (loop.worked) {
        const moved = signature(rows) !== loop.worked.before;
        loop.still = moved ? 0 : (loop.still || 0) + 1;
        const row = rows.find((entry) => rowKey(entry) === loop.worked!.key);
        if (!moved && row) {
          passed.push(loop.worked.key);
          updateQueueItem(cwd, ME, row, (item: any) => { item.tries = (item.tries || 0) + 1; });
        }
        loop.worked = null;
      }
      if (loop.choiceSent) return "";
      writeLines(cwd, ME, currentIssueId, rows);
      checkList(rows);
      const current = loadIssue(cwd, ME, currentIssueId);
      const wrote = Boolean(current && (current.items || []).some((item: any) =>
        item && !item.channel && item.fallback !== true));
      const queueWork = workable(rows, {
        current: currentIssueId, prompt: loop.prompt || "", passed,
        running: loop.count > 0, wrote,
      });
      const waiting = rows.filter((row) => row.rank === WAITING && row.status !== "standing")
        .map((row) => row.ask);
      const wl = shouldContinue({
        rows: queueWork, left: rows.length,
        shown: (row: any) => rows.indexOf(row) < HEAD,
        waiting,
        stuck: (loop.still || 0) >= 2 || (Boolean(loop.still) && !queueWork.length),
        mark: (row: any) => " (" + row.ask + ")",
        reply: "Finished that one.",
        running: 0, done: loop.count, cap: loop.cap, enabled: true, planned: loop.planned,
      } as any);
      if (!wl.continue) return "";
      loop.count += 1;
      if (wl.choice) loop.choiceSent = true;
      for (const row of wl.batch || []) {
        updateQueueItem(cwd, ME, row, (item: any) => { item.asked = true; });
      }
      if (wl.phase === "work" && wl.item) loop.worked = { key: rowKey(wl.item), before: signature(rows) };
      loop.phase = wl.phase === "work" ? "work" : "plan";
      loop.planned = wl.phase === "plan" ? (wl.row || "") : "";
      return wl.reason || "";
    };
    const userSays = (text: string, items?: string[]) => {
      messages += 1;
      const work = createIssue(cwd, ME, text);
      currentIssueId = work.issue.id;
      if (items) {
        const asks = JSON.parse(fs.readFileSync(work.asksPath, "utf8"));
        asks.items = items.map((ask) => ({ ask, status: "open" }));
        fs.writeFileSync(work.asksPath, JSON.stringify(asks, null, 2) + "\n");
        absorbSessionChecklist(cwd, ME, currentIssueId);
      }
      writeLines(cwd, ME, currentIssueId);
      loop = initialLoopState(currentIssueId, 25);
      loop.prompt = text;
    };

    let nothing = 0;
    let closed = 0;
    for (;;) {
      const text = nextTurn();
      if (!text || /present the user with the choice now/.test(text)) {
        if (text) choiceSeen += 1;
        const now = [...everyRow(cwd).values()].filter((row) =>
          ["done", "answered"].includes(row.status)).length;
        nothing = now > closed + 1 ? 0 : nothing + 1;
        if (nothing >= 6) break;
        closed = now;
        userSays("continue with the work list");
        continue;
      }
      rounds += 1;
      const planned = /what the user asked for \((.*)\) and what you/.exec(text);
      if (planned) continue;
      const work = /The ask you planned is: (.*?)\. Do it now/.exec(text);
      const settle = /have no status/.test(text);
      if (!work && !settle) assert.fail("unknown continuation: " + text);
      if (work && stuck(work[1])) continue;
      if (settle) {
        const ok = writeMark([], true);
        assert.ok(ok, "no tracked row in file for settle: " + text);
      } else {
        const ok = writeMark([work![1]], false);
        assert.ok(ok, "the row to work is not in the shown file: " + work![1] + "\n" + text);
      }
      if (rounds % 40 === 0 && rounds < 400) {
        userSays("Please also take care of what arrived at round " + rounds +
          " and put it with the rest of the work.", ["arrived at round " + rounds]);
      }
    }

    const after = everyRow(cwd);
    const lost = [...expected.keys()].filter((key) => !after.has(key) && !expected.get(key).fallback);
    const left = [...after].filter(([, row]) => !["done", "answered"].includes(row.status));
    const waiting = ([, row]: [string, any]) => ["blocked", "decision"].includes(row.status);
    const untouched = ([key]: [string, any]) => /^ses_(busy|helper)/.test(key);
    const last = ([key]: [string, any]) => key.endsWith("| continue with the work list");
    const odd = left.filter((entry) => !waiting(entry) && !untouched(entry) && !last(entry) && !stuck(entry[1].ask));
    // eslint-disable-next-line no-console
    console.log("queue run: " + expected.size + " rows seen, " + after.size + " on disk after, " +
      lost.length + " lost\n  closed " + (after.size - left.length) +
      ", waiting on the user or blocked " + left.filter(waiting).length +
      ", never moved " + left.filter((entry) => stuck(entry[1].ask)).length +
      ", not this session's " + left.filter(untouched).length +
      ", last message " + left.filter(last).length + ", other open " + odd.length +
      "\n  " + rounds + " rounds, " + messages + " messages, " + shown +
      " lists shown, each at most five rows with the true count, " + choiceSeen + " cap/stuck choices");
    assert.deepEqual(lost, []);
    assert.deepEqual(odd.map(([key]) => key), []);
    assert.equal(left.filter(waiting).length, SESSIONS * 2);
    assert.equal(left.filter((entry) => stuck(entry[1].ask)).length, 7);
    assert.equal(left.filter(untouched).length, 2);
    assert.ok([...after.values()].some((row) => row.proof), "no proof was kept");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
