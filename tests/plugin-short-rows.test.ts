// U3: every row keeps the user's full ask and a short row text; user-facing views show
// only the short text while model-facing text keeps both.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASKS_RULES, briefLine, readFile, restoreCarried } from "../pwf/plugin/checklist.ts";
import { handoffAskItems, createHandoff, loadHandoff } from "../pwf/plugin/handoff.ts";
import {
  absorbSessionChecklist, appendAskItems, carriedFor, createIssue, loadAskFile, loadIssue,
  loadLatestWork, markAskRow, queueForSession, writeQueueFile,
} from "../pwf/plugin/issues.ts";
import { headLines } from "../pwf/plugin/queue.ts";
import { firstPromptSentence, modelRowName, normalizeAgentDescription, shortRowText, SHORT_ROW_MAX, splitQuoted } from "../pwf/plugin/short-text.ts";
import {
  renderCommand, renderSystemSection, renderVisibleList, renderWidget,
} from "../pwf/plugin/worklist.ts";
import { MAX_CONTINUES, shouldContinue } from "../pwf/plugin/worklist-continue.ts";
import { reconstructAskFile } from "../pwf/plugin/asks-recovery.ts";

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

function isolated(t: any) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-short-rows-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const bg = join(root, "bg");
  for (const directory of [home, agent, project, subagents, bg]) mkdirSync(directory, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bg };
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const widgets: Array<{ name: string; value: any }> = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {},
      setWidget(name: string, value: any) { widgets.push({ name, value }); },
      setStatus() {},
      select: async () => undefined, input: async () => undefined,
    },
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, widgets, handlers,
    async emit(name: string, event: any) {
      let result: any;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
    async shutdown() {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    },
  };
}

const LONG_ASK = "Update the deployment scripts and document the rollback steps for the release";
const SHORT_ROW = "Update deploy scripts";
const ISSUE = {
  id: "i1", sha256: "abc", chars: LONG_ASK.length, title: "Release", state: "open",
  askCount: 1, openCount: 1, updatedAt: "",
};

function viewWithShort(extra: any = {}) {
  return {
    issue: ISSUE as any,
    asks: {
      version: 1, issue: "i1", prompt: LONG_ASK, title: "Release", carried: [], items: [
        { ask: LONG_ASK, short: SHORT_ROW, status: "open" },
      ],
    },
    carried: [
      { issue: "i0", ask: "Another very long earlier request that should be shortened for display", short: "Finish earlier row", status: "open" },
    ],
    ...extra,
  };
}

test("ASKS_RULES names ask and short with one concrete example", () => {
  assert.match(ASKS_RULES, /"ask" in the user's words/);
  assert.match(ASKS_RULES, /loop, gate and jury judge by it/);
  assert.match(ASKS_RULES, /"short" saying what is to be done in 3-7 plain words starting with a verb/);
  assert.match(ASKS_RULES, /no codes, ids, hashes or paths/);
  const examples = ASKS_RULES.match(/\{[^{}]*"ask"[^{}]*"short"[^{}]*\}/g) || [];
  assert.equal(examples.length, 1, "one concrete item example");
  assert.match(examples[0], /"status": "open"/);
  assert.match(ASKS_RULES, /use only the workforce_done tool \{ item, status, proof \} to tick or add a row; do not edit the asks checklist by hand/);
  assert.match(ASKS_RULES, /give status "done" and an optional one-line "proof"; the plugin attaches evidence itself; never edit owner or issue files/);
  assert.match(briefLine("/p/x.json", "i2", 0), /"short"/);
  assert.ok(briefLine("/p/x.json", "i2", 2).length < 420);
});

test("user-facing surfaces show the short row text and the panel keeps one line per row", () => {
  const work = viewWithShort();
  const panel = renderWidget(work);
  assert.equal(panel.length, 3, "header plus one line for each open row");
  assert.equal(panel.every((line) => !line.includes("\n")), true);
  assert.equal(panel.join("\n").includes(LONG_ASK), false);
  assert.match(panel.join("\n"), /Update deploy scripts/);
  assert.match(panel.join("\n"), /Finish earlier row/);

  const visible = renderVisibleList(work);
  assert.equal(visible.includes(LONG_ASK), false);
  assert.match(visible, /Update deploy scripts/);
  assert.match(visible, /Finish earlier row/);

  const command = renderCommand(work).join("\n");
  assert.equal(command.includes(LONG_ASK), false);
  assert.match(command, /Update deploy scripts/);

  const queueRow = {
    session: null, issue: "i1", ask: LONG_ASK, short: SHORT_ROW, status: "open",
    item: { ask: LONG_ASK, short: SHORT_ROW, status: "open" }, label: "open",
    rank: 0, at: "", order: 0,
  };
  assert.match(headLines([queueRow as any]).join("\n"), /open  Update deploy scripts/);
  assert.equal(headLines([queueRow as any]).join("\n").includes(LONG_ASK), false);
  const queuePanel = renderWidget({ ...work, queueRows: [queueRow as any] });
  assert.equal(queuePanel.join("\n").includes(LONG_ASK), false);
  assert.match(queuePanel.join("\n"), /Update deploy scripts/);
});

test("an untitled work list omits the word untitled from the panel and visible list header", () => {
  const work = {
    issue: { id: "i1", sha256: "abc", chars: 0, title: "", state: "open", askCount: 0, openCount: 0, updatedAt: "" } as any,
    asks: { version: 1, issue: "i1", prompt: "", title: "", carried: [], items: [] },
    queueRows: [],
  };
  const panel = renderWidget(work).join("\n");
  const visible = renderVisibleList(work);
  assert.match(panel, /^WORK LIST  i1  working$/m);
  assert.match(visible, /^WORK LIST  i1  working$/m);
  assert.doesNotMatch(panel, /untitled/i);
  assert.doesNotMatch(visible, /untitled/i);
});

test("the number of a list item ends no sentence, and a sentence that ends in a number does", () => {
  for (const [text, first] of [
    ["Do these two things: 1. Fix the login page 2. Update the docs", "Do these two things: 1. Fix the login page 2. Update the docs"],
    ["1. Fix the login page 2. Update the docs", "Fix the login page 2. Update the docs"],
    ["Do these: 1. Fix the login page. 2. Update the docs.", "Do these: 1. Fix the login page."],
    ["Upgrade the parser to version 12. Then run the tests.", "Upgrade the parser to version 12."],
    ["Move the parser to version 1. Then run the tests.", "Move the parser to version 1."],
    ["Set the limit to 2. Then run the tests.", "Set the limit to 2."],
    ["1. Set the limit to 30. Then run the tests.", "Set the limit to 30."],
    ["Do both: 1. Fix a 2. Set b to 7. Then rest", "Do both: 1. Fix a 2. Set b to 7."],
    ["Build version 1.2.3 now. Then rest.", "Build version 1.2.3 now."],
    ["1. Upgrade to version 2. Then test.", "Upgrade to version 2."],
    ["1. Go back to step 2. Then test. 2. Report", "Go back to step 2."],
    ["1. Fix a 2. Upgrade to version 3. Then test", "Fix a 2. Upgrade to version 3."],
    ["1. Release the new version 2. Log in 3. Upgrade to production 4. Test", "Release the new version 2. Log in 3. Upgrade to production 4. Test"],
  ]) assert.equal(firstPromptSentence(text), first);
  assert.equal(shortRowText(undefined, "P1A 1. Inspect fixture 2. Report result"), "P1A 1. Inspect fixture 2. Report result");
});

test("fallback without short derives a short row from old rows, prompts and peer messages", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  assert.equal(shortRowText(undefined, "I1: Fix the widget. Then do more."), "Fix the widget.");
  assert.equal(shortRowText("  L1b: Add retry loop. Extra sentence.", "full ask"), "Add retry loop.");
  const longAsk = "Implement the new loader with validation and retries, then wire it into the release flow and update the documentation for the operators.";
  const cut = shortRowText(undefined, longAsk);
  assert.ok(cut.startsWith("Implement the new loader"));
  assert.ok(cut.endsWith("..."));
  assert.ok(cut.length <= SHORT_ROW_MAX);
  assert.equal(cut.includes("  "), false);
  assert.equal(normalizeAgentDescription(firstPromptSentence(longAsk), SHORT_ROW_MAX), cut);

  // Old issue file with no short field still displays a derived short.
  const oldPath = join(project, ".pi", "workforce", "asks", "s-old.i1.json");
  mkdirSync(join(project, ".pi", "workforce", "asks"), { recursive: true });
  writeFileSync(oldPath, JSON.stringify({
    version: 1, issue: "i1", prompt: longAsk, title: "Old", items: [
      { ask: longAsk, status: "open" },
    ], carried: [
      { issue: "i0", ask: "I2: Make the old carried row readable too. More words.", status: "open" },
    ],
  }, null, 2) + "\n");
  const oldFile = loadAskFile(project, "s-old", "i1");
  assert.equal(oldFile.items[0].short, undefined, "no derived short is stored");
  const oldView = {
    issue: { ...ISSUE, id: "i1", title: "Old" } as any,
    asks: oldFile,
    carried: oldFile.carried,
  };
  const oldPanel = renderWidget(oldView).join("\n");
  assert.equal(oldPanel.includes(longAsk), false);
  assert.match(oldPanel, /Implement the new loader/);
  assert.match(oldPanel, /Make the old carried row readable too\./);

  // createIssue fallback from a long three-part prompt keeps the full ask and derives display short.
  const prompt = "1) Add multiplication and division to calc.py and cover it with unit tests. " +
    "2) Wire the parser into the CLI and print the result. 3) Run the full suite and report every failure.";
  const work = createIssue(project, "s-create", prompt);
  assert.equal(work.issue.items[0].short, undefined, "fallback row stores no derived short");
  const rows = queueForSession(project, "s-create", work.issue.id).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].short, shortRowText(undefined, work.issue.ask));
  assert.equal(rows[0].short.startsWith("1)"), false);
  assert.match(rows[0].short, /^Add multiplication/);
  assert.equal(rows[0].short.includes("Wire the parser"), false);
  assert.ok(rows[0].short.length <= SHORT_ROW_MAX);
  const createPanel = renderWidget({
    issue: work.issue as any, asks: work.asks, carried: [],
  }).join("\n");
  assert.equal(createPanel.includes(work.issue.ask!), false);
  assert.match(createPanel, /Add multiplication/);

  // Peer fallback message derives short from the cleaned first sentence.
  const peer = createIssue(project, "s-peer",
    "[agent-msg from=dev 18:16Z] Rename the loader in tools.py. Then update the docs.");
  const peerRow = queueForSession(project, "s-peer", peer.issue.id).rows[0];
  assert.equal(peerRow.short, "From dev: Rename the loader in tools.py.");
  assert.equal(peerRow.short.includes("update the docs"), false);
  const peerPanel = renderVisibleList({ issue: peer.issue as any, asks: peer.asks, carried: [] });
  assert.equal(peerPanel.includes(peer.issue.ask!), false);
  assert.match(peerPanel, /From dev: Rename the loader in tools\.py\./);

  // Old issue record with no asks file reconstructs without storing a derived short.
  const oldAsk = "I4: Repair the old issue record. Extra detail.";
  const record = {
    version: 1, session: "s-recon", id: "i1", title: "Old record", ask: oldAsk,
    sha256: "x", chars: oldAsk.length, state: "open", kinds: [], senses: [],
    items: [{ ask: oldAsk, status: "open" }], spawns: [],
    createdAt: "2026-12-27T00:00:00Z", updatedAt: "2026-12-27T00:00:00Z",
  };
  const issuePath = join(project, ".pi", "workforce", "issues", "s-recon.i1.json");
  mkdirSync(join(project, ".pi", "workforce", "issues"), { recursive: true });
  writeFileSync(issuePath, JSON.stringify(record, null, 2) + "\n");
  const reconstructed = reconstructAskFile(project, "s-recon", "i1");
  assert.equal(reconstructed.source, "issue-record");
  assert.equal(reconstructed.file.items[0].ask, oldAsk);
  assert.equal(reconstructed.file.items[0].short, undefined);
  const loadedOld = loadAskFile(project, "s-recon", "i1");
  assert.equal(loadedOld.items[0].short, undefined);
  const reconPanel = renderVisibleList({
    issue: record as any, asks: loadedOld, carried: [],
  });
  assert.equal(reconPanel.includes(oldAsk), false);
  assert.match(reconPanel, /Repair the old issue record\./);
});

test("model-facing text keeps the full ask with the short beside it and full-ask matching", () => {
  const work = viewWithShort();
  const named = `${LONG_ASK} (short: ${SHORT_ROW})`;
  assert.equal(modelRowName({ ask: LONG_ASK, short: SHORT_ROW }), named);
  assert.equal(modelRowName({ ask: "wire the gate" }), "wire the gate");

  const section = renderSystemSection(work);
  assert.ok(section.includes(named), "non-queue system section names both");
  assert.match(section, /Another very long earlier request that should be shortened for display \(short: Finish earlier row\)/);

  const queueRow = {
    session: null, issue: "i1", ask: LONG_ASK, short: SHORT_ROW, status: "open",
    item: { ask: LONG_ASK, short: SHORT_ROW, status: "open" }, label: "open",
    rank: 0, at: "", order: 0,
  };
  const queueSection = renderSystemSection({ ...work, queueRows: [queueRow as any], carried: [] });
  assert.ok(queueSection.includes(named), "queue system section names both");

  const issue = { id: "i1", items: [{ ask: LONG_ASK, short: SHORT_ROW, status: "open" }] };
  const plan = shouldContinue({ issue, reply: "" });
  assert.equal(plan.row, LONG_ASK, "planned identity stays the full ask");
  assert.ok(plan.reason!.includes(named));
  const workStep = shouldContinue({ issue, reply: "", planned: LONG_ASK });
  assert.equal(workStep.phase, "work");
  assert.ok(workStep.reason!.includes(named));
  const cap = shouldContinue({ issue, reply: "", done: MAX_CONTINUES });
  assert.equal(cap.choice, true);
  assert.ok(cap.reason!.includes(named));

  const trackedRow = { ...queueRow, status: "tracked", label: "tracked" };
  const settle = shouldContinue({
    rows: [trackedRow], reply: "",
    mark: (row: any) => " (mark " + JSON.stringify(row.ask) + ")",
  });
  assert.equal(settle.phase, "settle");
  assert.ok(settle.reason!.includes(named + " (mark " + JSON.stringify(LONG_ASK) + ")"));
  const queuePlan = shouldContinue({ rows: [queueRow], reply: "" });
  assert.equal(queuePlan.row, LONG_ASK);
  assert.ok(queuePlan.reason!.includes(named));
});

test("short persists through issue records, carried rows, queue rows and handoff rows", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const work = createIssue(project, "s-persist", "Initial tracked request with enough words to track.");
  const asks = JSON.parse(readFileSync(work.asksPath, "utf8"));
  asks.items = [{ ask: LONG_ASK, short: SHORT_ROW, status: "open" }];
  writeFileSync(work.asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, "s-persist", work.issue.id);
  assert.equal(loadIssue(project, "s-persist", work.issue.id).items[0].short, SHORT_ROW);
  assert.equal(loadAskFile(project, "s-persist", work.issue.id).items[0].short, SHORT_ROW);
  const rows = queueForSession(project, "s-persist", work.issue.id).rows;
  assert.equal(rows[0].ask, LONG_ASK);
  assert.equal(rows[0].short, SHORT_ROW);
  writeQueueFile(project, "s-persist", work.issue.id);
  const queueFile = JSON.parse(readFileSync(work.asksPath, "utf8"));
  assert.equal(queueFile.items[0].short, SHORT_ROW);
  assert.equal(carriedFor(project, "s-persist", "i2")[0].short, SHORT_ROW);
  const second = createIssue(project, "s-persist", "Second tracked request with enough words to track.");
  assert.equal(second.asks.carried.find((row: any) => row.issue === "i1")?.short, SHORT_ROW);
  const restored = restoreCarried({ carried: [] }, [{
    issue: "i0", ask: "Old long ask for the restored row", short: "Restore old row", status: "open",
  }]);
  assert.equal(restored.carried[0].short, "Restore old row");

  const handoff = createHandoff(project, {
    version: 1, items: [{
      id: "deploy", title: "Update deploy scripts", kind: "open",
      ask: LONG_ASK, done_when: "the scripts and docs are updated",
    }],
  }, "2026-12-27-short");
  const loaded = loadHandoff(join(handoff.dir, "items.json"));
  const handoffRows = handoffAskItems(loaded, "handoff-short/items.json");
  assert.equal(handoffRows[0].short, "Update deploy scripts");
  assert.equal(handoffRows[0].ask, "Update deploy scripts: " + LONG_ASK);
  const target = createIssue(project, "s-handoff", "Pick up the handoff and do the work.");
  assert.equal(appendAskItems(project, "s-handoff", target.issue.id, handoffRows), 1);
  const latest = loadLatestWork(project, "s-handoff")!;
  assert.equal(latest.asks.items.find((row) => row.from?.endsWith("#deploy"))?.short, "Update deploy scripts");
  assert.equal(loadIssue(project, "s-handoff", target.issue.id).items
    .find((row) => row.from?.endsWith("#deploy"))?.short, "Update deploy scripts");
});

test("workforce_done matches ask or short and shows the short in its result line", { concurrency: false }, async (t) => {
  const { project } = isolated(t);
  const work = createIssue(project, "s-mark", "Initial request with enough words to track.");
  const asks = JSON.parse(readFileSync(work.asksPath, "utf8"));
  asks.items = [
    { ask: LONG_ASK, short: SHORT_ROW, status: "open" },
    { ask: "I1: Fix the widget. More details here.", status: "open" },
    { ask: "Run the checks now", short: "Check tests", status: "open" },
  ];
  writeFileSync(work.asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, "s-mark", work.issue.id);

  const byShort = markAskRow(project, "s-mark", work.issue.id, {
    item: SHORT_ROW, status: "done", proof: "ran the check",
  });
  assert.equal(byShort.ask, LONG_ASK);
  assert.equal(byShort.short, SHORT_ROW);
  assert.equal(byShort.status, "done");
  assert.equal(byShort.location, "items");

  const byDerived = markAskRow(project, "s-mark", work.issue.id, {
    item: "Fix the widget.", status: "done", proof: "fixed",
  });
  assert.equal(byDerived.ask, "I1: Fix the widget. More details here.");
  assert.equal(byDerived.short, "Fix the widget.");

  const byAsk = markAskRow(project, "s-mark", work.issue.id, {
    item: "Run the checks now", status: "done", proof: "passed",
  });
  assert.equal(byAsk.ask, "Run the checks now");
  assert.equal(byAsk.short, "Check tests");

  const host = await createHost(project, "s-tool");
  try {
    await host.emit("input", { source: "interactive", text: "Implement the first tracked job and follow up." });
    const hostWork = loadLatestWork(project, "s-tool")!;
    const hostAsksPath = join(project, ".pi", "workforce", "asks", `s-tool.${hostWork.issue.id}.json`);
    const hostAsks = JSON.parse(readFileSync(hostAsksPath, "utf8"));
    hostAsks.items = [{ ask: LONG_ASK, short: SHORT_ROW, status: "open" }];
    writeFileSync(hostAsksPath, JSON.stringify(hostAsks, null, 2) + "\n");
    absorbSessionChecklist(project, "s-tool", hostWork.issue.id);
    const tool = host.tools.get("workforce_done");
    const done = await tool.execute("short-done",
      { item: SHORT_ROW, status: "done", proof: "check.py passes" }, undefined, undefined, host.ctx);
    assert.equal(done.isError, undefined);
    assert.match(done.content[0].text, /Marked "Update deploy scripts" done/);
    assert.equal(done.content[0].text.includes(LONG_ASK), false);
    assert.equal(done.details.ask, LONG_ASK);
    assert.equal(done.details.short, SHORT_ROW);
  } finally {
    await host.shutdown();
  }
});

test("two rows with the same short are accepted, and an ambiguous short mark fails unchanged", { concurrency: false }, (t) => {
  const { project } = isolated(t);
  const work = createIssue(project, "s-dup", "Duplicate short rows request with enough words.");
  const asks = JSON.parse(readFileSync(work.asksPath, "utf8"));
  asks.items = [
    { ask: "Rename the loader", short: "Rename loader", status: "open" },
    { ask: "Rename the exporter", short: "Rename loader", status: "open" },
  ];
  writeFileSync(work.asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(project, "s-dup", work.issue.id);
  const issueRows = loadIssue(project, "s-dup", work.issue.id).items;
  assert.deepEqual(issueRows.map((row: any) => row.ask), ["Rename the loader", "Rename the exporter"]);
  assert.deepEqual(issueRows.map((row: any) => row.short), ["Rename loader", "Rename loader"]);
  const fileRows = readFile(JSON.stringify(asks)).items;
  assert.equal(fileRows.length, 2);
  assert.deepEqual(fileRows.map((row) => row.short), ["Rename loader", "Rename loader"]);
  const queue = queueForSession(project, "s-dup", work.issue.id).rows;
  assert.equal(queue.length, 2);
  assert.deepEqual(queue.map((row) => row.short), ["Rename loader", "Rename loader"]);

  const issuePath = join(project, ".pi", "workforce", "issues", "s-dup.i1.json");
  const beforeAsks = readFileSync(work.asksPath, "utf8");
  const beforeIssue = readFileSync(issuePath, "utf8");
  assert.throws(() => markAskRow(project, "s-dup", work.issue.id, {
    item: "Rename loader", status: "done",
  }), /full ask/);
  assert.equal(readFileSync(work.asksPath, "utf8"), beforeAsks, "asks file unchanged on ambiguous short");
  assert.equal(readFileSync(issuePath, "utf8"), beforeIssue, "issue record unchanged on ambiguous short");

  const first = markAskRow(project, "s-dup", work.issue.id, {
    item: "Rename the loader", status: "done", proof: "done",
  });
  assert.equal(first.ask, "Rename the loader");
  assert.equal(first.short, "Rename loader");
  const second = markAskRow(project, "s-dup", work.issue.id, {
    item: "Rename the exporter", status: "done", proof: "done",
  });
  assert.equal(second.ask, "Rename the exporter");
  assert.equal(loadIssue(project, "s-dup", work.issue.id).state, "closed");
});

test("typed commands keep quoted text as one word", () => {
  assert.deepEqual(splitQuoted('hire --name notes --description "Draft release notes" --tools read'),
    ["hire", "--name", "notes", "--description", "Draft release notes", "--tools", "read"]);
  assert.deepEqual(splitQuoted("a 'b c' d\"e f\"g  don't"), ["a", "b c", "de fg", "don't"]);
  assert.deepEqual(splitQuoted("   "), []);
});
