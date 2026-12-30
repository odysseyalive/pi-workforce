// The whole queue, worked by a scripted session that knows only what it is shown.
// It drives the real extension turn_end handler through a stub Pi host.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  absorbSessionChecklist, loadIssue, loadLatestWork, queueForSession, writeQueueFile,
} from "../pwf/plugin/issues.ts";
import { HEAD, render } from "../pwf/plugin/queue.ts";
import { paths, readJsonFile, writeOwnedJson } from "../pwf/plugin/state.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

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

async function createHost(cwd: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const ctx = {
    cwd, hasUI: true, mode: "print",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => ME },
    ui: { notify() {}, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const pi = {
    on(name: string, fn: (event: any, ctx: any) => any) {
      const list = handlers.get(name) || [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerTool(_tool: any) {},
    registerCommand(_name: string, _command: any) {},
    sendUserMessage: async () => {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi as any);
  return {
    async emit(name: string, event: any) {
      let result: any;
      for (const fn of handlers.get(name) || []) {
        const value = await fn(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
  };
}

test("every row of this session that can be worked is closed, none is lost, and no other session's changes", { timeout: 600000, concurrency: false }, async () => {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    GATE: process.env.PI_WORKFORCE_GATE,
    JURY: process.env.PI_WORKFORCE_JURY,
    BG: process.env.PI_WORKFORCE_BG,
    EXT: process.env.PWF_WORKFORCE_EXTENSION,
    SESSION: process.env.PI_WORKFORCE_SESSION_ID,
    PROJECT: process.env.PI_WORKFORCE_PROJECT_DIR,
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwf-queue-root-"));
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  try {
    process.env.HOME = path.join(root, "home");
    process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
    process.env.PI_WORKFORCE_GATE = "off";
    process.env.PI_WORKFORCE_JURY = "off";
    process.env.PI_WORKFORCE_BG = "off";
    seed(cwd);
    const host = await createHost(cwd);
    const emitInput = async (text: string) => {
      await host.emit("input", { source: "interactive", text });
      return loadLatestWork(cwd, ME)!.issue.id;
    };
    // Earlier messages of this session that were never split, one of them closed too early.
    for (const part of ["first", "second", "third"]) await emitInput(`Please look at the ${part} part of the plan and report`);
    seedIssue(cwd, ME, { ...loadIssue(cwd, ME, "i2"), state: "closed" });
    let currentIssueId = await emitInput("Please pick up the latest handoff and work through all of it.");
    const asksPath = path.join(paths(cwd).asks, `${ME}.${currentIssueId}.json`);
    const file0 = JSON.parse(fs.readFileSync(asksPath, "utf8"));
    file0.title = "Handoff queue";
    file0.items = Array.from({ length: HANDOFF }, (_, n) => ({
      ask: "handoff row " + n, status: n === 10 ? "blocked" : n === 11 ? "decision" : "open", from: "handoff-1#r" + n, at: WEEKS_AGO,
    }));
    fs.writeFileSync(asksPath, JSON.stringify(file0, null, 2) + "\n");
    absorbSessionChecklist(cwd, ME, currentIssueId);

    writeLines(cwd, ME, currentIssueId);
    const expected = everyRow(cwd);
    const others = [...expected].filter(([key]) => !key.startsWith(ME + " | "));
    let rounds = 0;
    let messages = 0;
    let shown = 0;
    let choiceSeen = 0;
    let settled = 0;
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
    const turnEnd = async (reply: string) => {
      const event: any = {
        message: { role: "assistant", content: [{ type: "text", text: reply }] },
        entries: [], toolResults: [],
      };
      const result = await host.emit("turn_end", event);
      const entries = Array.isArray(result?.entries) ? result.entries : event.entries;
      const custom = entries.filter((entry: any) => entry && entry.type === "custom_message" &&
        entry.customType !== "workforce-stop");
      const last = custom[custom.length - 1];
      return {
        continue: Boolean(result && result.continue),
        choice: last?.customType === "workforce-cap",
        text: String(last?.content ?? ""),
      };
    };
    const userSays = async (text: string, items?: string[]) => {
      messages += 1;
      currentIssueId = await emitInput(text);
      if (items) {
        const asks = JSON.parse(fs.readFileSync(currentLog(), "utf8"));
        asks.items = items.map((ask) => ({ ask, status: "open" }));
        fs.writeFileSync(currentLog(), JSON.stringify(asks, null, 2) + "\n");
        absorbSessionChecklist(cwd, ME, currentIssueId);
      }
      writeLines(cwd, ME, currentIssueId);
    };

    let nothing = 0;
    let closed = 0;
    let reply = "Ready.";
    for (;;) {
      const turn = await turnEnd(reply);
      checkList();
      if (!turn.continue || turn.choice || /present the user with the choice now/.test(turn.text)) {
        if (turn.text) choiceSeen += 1;
        const now = [...everyRow(cwd).values()].filter((row) =>
          ["done", "answered"].includes(row.status) && row.ask !== "continue with the work list").length;
        nothing = now > closed ? 0 : nothing + 1;
        if (nothing >= 6) break;
        closed = now;
        await userSays("continue with the work list");
        reply = "Ready.";
        continue;
      }
      const text = turn.text;
      rounds += 1;
      const resumed = /Your earlier request has no status yet: (.*?)\. If the user asked you to wait/.exec(text);
      if (resumed) {
        const asks = readAsks();
        asks.items = [{ ask: resumed[1], status: "open" }];
        fs.writeFileSync(currentLog(), JSON.stringify(asks, null, 2) + "\n");
        absorbSessionChecklist(cwd, ME, currentIssueId);
        reply = "Checklist written.";
        continue;
      }
      const planned = /what the user asked for \((.*)\) and what you/.exec(text);
      if (planned) { reply = "Plan: check " + planned[1] + "."; continue; }
      const work = /The ask you planned is: (.*?)\. Do it now/.exec(text);
      const settle = /have no status/.test(text);
      if (!work && !settle) assert.fail("unknown continuation: " + text);
      if (work && stuck(work[1])) { reply = "Finished that one."; continue; }
      if (settle) {
        settled += 1;
        const ok = writeMark([], true);
        assert.ok(ok, "no tracked row in file for settle: " + text);
      } else {
        const ok = writeMark([work![1]], false);
        assert.ok(ok, "the row to work is not in the shown file: " + work![1] + "\n" + text);
      }
      reply = "Finished that one.";
      if (rounds % 40 === 0 && rounds < 400) {
        await userSays("Please also take care of what arrived at round " + rounds +
          " and put it with the rest of the work.", ["arrived at round " + rounds]);
        reply = "Ready.";
      }
    }

    const after = everyRow(cwd);
    const replacedFallback: string[] = [];
    const lost = [...expected.keys()].filter((key) => {
      if (after.has(key)) return false;
      const row = expected.get(key);
      if (!row || !row.fallback) return true;
      const [session, issue] = key.split(" | ");
      const ownRows = [...after].some(([other, value]) =>
        other.startsWith(session + " | " + issue + " | ") && !value.fallback && !value.channel);
      if (!ownRows) return true;
      replacedFallback.push(key);
      return replacedFallback.length > 1;
    });
    const left = [...after].filter(([, row]) => !["done", "answered"].includes(row.status));
    const waiting = ([, row]: [string, any]) => ["blocked", "decision"].includes(row.status);
    const untouched = ([key]: [string, any]) => !key.startsWith(ME + " | ");
    const last = ([key]: [string, any]) => key.endsWith("| continue with the work list");
    const odd = left.filter((entry) => !untouched(entry) && !waiting(entry) && !last(entry) && !stuck(entry[1].ask));
    // eslint-disable-next-line no-console
    console.log("queue run: " + expected.size + " rows seen, " + after.size + " on disk after, " +
      lost.length + " lost\n  closed " + (after.size - left.length) +
      ", waiting on the user or blocked " + left.filter((entry) => !untouched(entry) && waiting(entry)).length +
      ", never moved " + left.filter((entry) => stuck(entry[1].ask)).length +
      ", not this session's " + left.filter(untouched).length +
      ", last message " + left.filter(last).length + ", other open " + odd.length +
      "\n  " + rounds + " rounds, " + messages + " messages, " + shown +
      " lists shown, each at most five rows with the true count, " + choiceSeen + " cap/stuck choices");
    assert.deepEqual(lost, []);
    assert.deepEqual(odd.map(([key]) => key), []);
    assert.equal(left.filter((entry) => !untouched(entry) && waiting(entry)).length, 2);
    assert.equal(left.filter((entry) => stuck(entry[1].ask)).length, 7);
    assert.deepEqual([...after].filter(untouched), others, "a row of another session changed");
    assert.ok(settled > 0, "no message without a status was handed out");
    assert.ok([...after.values()].some((row) => row.proof), "no proof was kept");
  } finally {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("PI_WORKFORCE_GATE", saved.GATE);
    restoreEnv("PI_WORKFORCE_JURY", saved.JURY);
    restoreEnv("PI_WORKFORCE_BG", saved.BG);
    restoreEnv("PWF_WORKFORCE_EXTENSION", saved.EXT);
    restoreEnv("PI_WORKFORCE_SESSION_ID", saved.SESSION);
    restoreEnv("PI_WORKFORCE_PROJECT_DIR", saved.PROJECT);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
