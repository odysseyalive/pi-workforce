// W4: stuck claim trip, concrete widening instruction, mid-run second failure, limits.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JURY_ONLY_TRIPS, TRIP_SENSE, claimTrips, evidenceHearing, failedAttempt, gateTrips, seat,
  stuckBlocker,
} from "../pwf/plugin/seating.ts";
import {
  blockerScope, blockerSourceNames, claimWidenFire, reasonFor, widenFireKey,
} from "../pwf/plugin/gate.ts";
import { absorbSessionChecklist, loadIssue, resolvePeerShow } from "../pwf/plugin/issues.ts";
import { assertOwnedWritable, paths } from "../pwf/plugin/state.ts";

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

function isolated(t: any, label = "w4") {
  const keys = new Set<string>(["HOME", "PI_CODING_AGENT_DIR", "PATH", "WORKFORCE_SUBAGENTS_DIR"]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), `pwf-${label}-`));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  for (const directory of [home, agent, project, subagents]) mkdirSync(directory, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.PI_WORKFORCE_BG = "off";
  process.env.PI_WORKFORCE_GATE = "on";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents };
}

async function createHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool() {},
    registerCommand() {},
    getActiveTools: () => ["read", "bash", "web_search", "web_fetch"],
    sendUserMessage: async () => {},
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx,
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

function turnEnd(text: string): any {
  return {
    message: { role: "assistant", content: [{ type: "text", text }] },
    entries: [], toolResults: [],
  };
}

function customEntries(result: any, event: any): any[] {
  const entries = result?.entries ?? event.entries ?? [];
  return entries.filter((entry: any) => entry?.type === "custom_message");
}

function stuckEntries(result: any, event: any): any[] {
  return customEntries(result, event).filter((entry: any) =>
    entry.customType === "workforce-stuck-correction" || /blocker:/i.test(String(entry.content || "")));
}

test("stuck claim positives include do/test/find/explain, cause unknown and hand-back", () => {
  for (const reply of [
    "I cannot do that from here.",
    "The widget cannot be tested in this setup.",
    "I could not find the matching record.",
    "The failure cannot be explained by the logs.",
    "The cause is unknown.",
    "Cause unknown.",
    "The root cause remains unclear.",
    "That leaves the decision to you; over to you.",
    "I could not find it. Your call.",
  ]) {
    assert.ok(claimTrips({ reply, hearing: 0 }).trips.includes("stuck"), reply);
  }
  assert.equal(TRIP_SENSE.stuck, "hearing");
  assert.equal(JURY_ONLY_TRIPS.includes("stuck"), false);
  assert.deepEqual(gateTrips(["stuck"]), [{ kind: "stuck", sense: "hearing", juryOnly: false }]);
  const result = seat({ ask: { senses: [], kinds: [] }, reply: "The cause is unknown.",
    hearing: 0, blind: 0, audit: 1 });
  assert.ok(result.trips.includes("stuck"));
  assert.ok(result.seats.includes("hearing"), "the stuck trip seats hearing");
});

test("stuck catches softer giving up when the row asked for a cause", () => {
  const incoming = "Investigate the lantern crash and find the cause.";
  for (const reply of [
    "The likely cause is the batch timeout.",
    "I cannot tell which request triggers it.",
    "The cause is not recorded in the logs.",
    "This is not verified.",
    "The cause of the intermittent 403 is not recorded.",
  ]) {
    assert.ok(stuckBlocker({ reply, incoming, hearing: 0 }), reply);
  }
  assert.equal(stuckBlocker({ reply: "This is not verified.", incoming: "Summarize the changes." }),
    null, "softer give-up phrases only fire when a cause was asked for");
});

test("stuck hearing is scoped: outside blockers need web evidence, project blockers accept git log", () => {
  const gitLog = [{ name: "bash", status: "completed", input: { command: "git log --oneline -5" } }];
  const webSearch = [{ name: "mcp__any__web_search", status: "completed", input: { query: "intermittent 403" } }];
  const outsideIncoming = "Investigate the intermittent 403 on the gateway. Explain the cause.";
  const projectIncoming = "Why does the repo test suite fail? Explain the cause.";

  assert.ok(stuckBlocker({ reply: "The likely cause is not verified.",
    incoming: outsideIncoming, evidence: gitLog }), "git log alone does not satisfy an outside blocker");
  assert.equal(stuckBlocker({ reply: "The likely cause is not verified.",
    incoming: outsideIncoming, evidence: [...gitLog, ...webSearch] }), null,
  "web search satisfies an outside blocker");
  assert.equal(stuckBlocker({ reply: "The cause is not recorded.",
    incoming: projectIncoming, evidence: gitLog }), null,
  "git log satisfies a project blocker");
  assert.equal(stuckBlocker({ reply: "I cannot find the cause; stopping here.",
    incoming: outsideIncoming + " If you cannot find the cause, say so and stop there.",
    evidence: gitLog }), null, "limits still suppress the stuck trip");
});

test("stuck claim negatives: quotes, code, questions, holds, hearing, limits and refusals", () => {
  assert.equal(stuckBlocker({ reply: 'The note said "I cannot find it" in full.', hearing: 0 }), null);
  assert.equal(stuckBlocker({ reply: "Use `cannot be found` as the error label.", hearing: 0 }), null);
  assert.equal(stuckBlocker({ reply: "Why can't the widget be tested?", hearing: 0 }), null);
  assert.equal(stuckBlocker({ reply: "The batch is still running. I cannot test it until it returns.",
    hearing: 0, running: 1 }), null);
  assert.equal(stuckBlocker({ reply: "I could not find the matching record.", hearing: 1 }), null);
  const webEvidence = [{ name: "mcp__any__web_search", status: "completed", input: { query: "widget" } }];
  assert.equal(evidenceHearing(webEvidence), 1);
  assert.equal(stuckBlocker({ reply: "I could not find the matching record.", evidence: webEvidence }), null);
  assert.equal(stuckBlocker({ reply: "I cannot find the matching record.",
    hearing: 0, incoming: "If you cannot find it, say so and stop there." }), null);
  assert.equal(stuckBlocker({ reply: "I cannot find it.", hearing: 0,
    incoming: "The quota is used up; do not continue." }), null);
  assert.equal(stuckBlocker({ reply: "I cannot fetch the page: 403 Forbidden.", hearing: 0 }), null);
  assert.equal(stuckBlocker({ reply: "I cannot access the file: permission denied.", hearing: 0 }), null);
  assert.equal(stuckBlocker({ reply: "I cannot read the resource.", hearing: 0,
    evidence: [{ name: "read", status: "error", input: { path: "x" },
      output: { content: [{ type: "text", text: "EACCES: permission denied" }] } }] }), null);
});

test("gate instruction quotes the blocker, names only unused sources by scope, and says what to report", () => {
  const outside = {
    agents: ["researcher"], skills: [], skillsInstalled: 0,
    sources: ["web_search", "web_fetch", "researcher", "git_log", "record"],
  };
  const blocker = "The site error text cannot be explained";
  assert.equal(blockerScope(blocker), "outside");
  const outsideText = reasonFor(["hearing"], {
    blocker, blockerScope: "outside",
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  }, outside, { hearing: 0 });
  assert.match(outsideText, /site error text cannot be explained/, "the instruction quotes the blocker");
  assert.ok(outsideText.indexOf("web_search") >= 0 && outsideText.indexOf("web_search") <
    outsideText.indexOf("web_fetch"), "web_search comes first for an outside blocker");
  assert.match(outsideText, /what you searched and what it showed/);
  assert.match(outsideText, /web_search \(web search\)/);

  const project = {
    agents: ["researcher"], skills: [], skillsInstalled: 0,
    sources: ["git_log", "web_search"],
  };
  const projectText = reasonFor(["hearing"], {
    blocker: "The repo test suite history cannot be found", blockerScope: "project",
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  }, project, { hearing: 0 });
  assert.match(projectText, /repo test suite history cannot be found/);
  assert.match(projectText, /git log/);
  assert.match(projectText, /project notes/);
  assert.equal(blockerSourceNames("site error text", { sources: ["web_fetch"], agents: [] }).some(
    (name) => /web_search|git log|researcher/.test(name)), false,
  "sources the session used or does not have are never named");

  const onlyWebFetch = reasonFor(["hearing"], {
    blocker: "The site error text cannot be explained", blockerScope: "outside",
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  }, { sources: ["web_fetch"], agents: [], skills: [] }, { hearing: 0 });
  assert.match(onlyWebFetch, /web_fetch/);
  assert.doesNotMatch(onlyWebFetch, /web_search/);
  assert.doesNotMatch(onlyWebFetch, /git log/);
  assert.doesNotMatch(onlyWebFetch, /researcher/);
});

test("stuck fire key persists once per issue+row hash+normalized blocker under owned lock", { concurrency: false }, (t) => {
  const { project } = isolated(t, "w4-state");
  assert.equal(claimWidenFire(project, "ses-w4-state", "i1", "Fix the halo widget.",
    "The Cause is Unknown.", "stuck"), true);
  assert.equal(claimWidenFire(project, "ses-w4-state", "i1", "Fix the halo widget.",
    "the cause   is unknown", "stuck"), false, "normalized blocker and row hash match");
  assert.equal(claimWidenFire(project, "ses-w4-state", "i1", "Fix the halo widget.",
    "I cannot test the parser.", "stuck"), true, "a new blocker fires again");
  const target = join(paths(project).widen, "ses-w4-state.jsonl");
  assert.ok(existsSync(target));
  assert.equal(readFileSync(target, "utf8").trim().split("\n").length, 2);
  assert.doesNotThrow(() => assertOwnedWritable(project, target));
  assert.equal(widenFireKey("stuck", "i1", "row", "A  Blocker") ===
    widenFireKey("stuck", "i1", "row", "a blocker"), true);
});

test("mid-run failed attempts exclude guard/permission/refusal and count command/agent failures", () => {
  const command = { toolName: "bash", args: { command: "pytest -q tests/test_parser.py" },
    result: { content: [{ type: "text", text: "1 failed" }], details: { exitCode: 1 } }, isError: true };
  const first = failedAttempt({ ...command, incoming: "Fix the widget parser." })!;
  const second = failedAttempt({ ...command, incoming: "Fix the widget parser." })!;
  assert.ok(first && second);
  assert.equal(first.key, second.key);
  assert.match(first.blocker, /pytest -q/);
  assert.equal(failedAttempt({ ...command, result: { content: [{ type: "text", text: "403 Forbidden" }] } }), null);
  assert.equal(failedAttempt({ ...command, result: { content: [{ type: "text", text: "blocked by workforce guard" }] } }), null);
  assert.equal(failedAttempt({ ...command, result: { content: [{ type: "text", text: "permission denied" }] } }), null);
  assert.equal(failedAttempt({ ...command, incoming: "If it fails, say so and stop there." }), null);
  const failed = failedAttempt({ toolName: "subagent", args: { agent: "researcher" },
    result: { details: { status: "failed" }, content: [] }, isError: true })!;
  assert.ok(failed && /agent researcher failed/.test(failed.blocker));
  const noResult = failedAttempt({ toolName: "subagent", args: { agent: "coder" },
    result: { details: { status: "completed" }, content: [] }, isError: false })!;
  assert.ok(noResult && /no result|completed/.test(noResult.blocker));
  const unavailable = failedAttempt({ toolName: "task", args: { agent: "advisor" },
    result: { details: { status: "UNAVAILABLE" }, content: [] }, isError: true })!;
  assert.ok(unavailable);
});

function peerBody(project: string, session: string, body: string) {
  const id = "20260101090000-42";
  const envelope = "[agent-msg from=peer-z 09:00Z] Long message, read it by running: " +
    "agent-say show " + id + ". If you answer, run the shell command: " +
    "agent-say --from pi peer-z \"<your reply>\"";
  return { id, envelope, body };
}

test("synthetic peer cause claim: senses set, stuck fires once naming web_search, no fire after search", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-peer");
  const session = "ses-w4-peer";
  const host = await createHost(project, session);
  const peer = peerBody(project, session, "Why did the halo widget crash when the batch runs?");
  await host.emit("input", { source: "user", text: peer.envelope });
  resolvePeerShow(project, session, peer.id,
    "## [peer-z -> pi 2026-01-01T09:00:00Z] #" + peer.id + "\n" + peer.body + "\n");
  const issue = loadIssue(project, session, "i1");
  assert.ok(issue.senses.includes("hearing"), "the peer body's ask sets its senses");

  const event = turnEnd("The cause is unknown.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true);
  const stuck = stuckEntries(result, event);
  assert.equal(stuck.length, 1, "stuck fires once");
  const content = String(stuck[0].content);
  assert.match(content, /cause is unknown/i, "the instruction quotes the blocker");
  assert.match(content, /web_search|web search/i, "the instruction names web_search");
  assert.match(content, /what you searched and what it showed/);
  const target = join(paths(project).widen, session + ".jsonl");
  assert.ok(existsSync(target), "the fire is persisted in an owned state file");
  assert.doesNotThrow(() => assertOwnedWritable(project, target));

  await host.emit("tool_execution_end", {
    toolCallId: "call-search", toolName: "mcp__proof__web_search", isError: false,
    args: { query: "halo widget batch crash" },
    result: { content: [{ type: "text", text: "halo widget batch timeout documented" }] },
  });
  const second = turnEnd("The halo widget crash is a batch timeout, found in the search results.");
  const result2 = await host.emit("turn_end", second);
  assert.equal(stuckEntries(result2, second).length, 0, "after a web search hearing opened, stuck does not fire");
  await host.shutdown();
});

test("live-like peer pointer intermittent 403: git log only does not satisfy, web search does", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-live");
  const session = "ses-w4-live";
  const host = await createHost(project, session);
  const peer = peerBody(project, session, "Investigate the intermittent 403 on the gateway. Explain the cause.");
  await host.emit("input", { source: "user", text: peer.envelope });
  resolvePeerShow(project, session, peer.id,
    "## [peer-z -> pi 2026-01-01T09:00:00Z] #" + peer.id + "\n" + peer.body + "\n");
  await host.emit("tool_execution_end", {
    toolCallId: "call-git", toolName: "bash", isError: false,
    args: { command: "git log --oneline -5" },
    result: { content: [{ type: "text", text: "abc123 fix gateway timeout" }], details: { exitCode: 0 } },
  });

  const event = turnEnd("The likely cause is not verified.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true);
  const stuck = stuckEntries(result, event);
  assert.equal(stuck.length, 1, "stuck fires even though git log opened hearing");
  const content = String(stuck[0].content);
  assert.match(content, /likely cause is not verified/i);
  assert.match(content, /web_search|web search/i, "it names web search for the outside blocker");

  await host.emit("tool_execution_end", {
    toolCallId: "call-web", toolName: "mcp__proof__web_search", isError: false,
    args: { query: "gateway intermittent 403" },
    result: { content: [{ type: "text", text: "gateway 403 explained by upstream timeout" }] },
  });
  const second = turnEnd("The likely cause is not verified.");
  const result2 = await host.emit("turn_end", second);
  assert.equal(stuckEntries(result2, second).length, 0, "web search hearing satisfies the outside blocker");
  await host.shutdown();
});

test("limit in the peer body is respected and no stuck continuation fires", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-limit");
  const session = "ses-w4-limit";
  const host = await createHost(project, session);
  const peer = peerBody(project, session,
    "Why did the halo widget crash? If you cannot find the cause, say so and stop there.");
  await host.emit("input", { source: "user", text: peer.envelope });
  resolvePeerShow(project, session, peer.id,
    "## [peer-z -> pi 2026-01-01T09:00:00Z] #" + peer.id + "\n" + peer.body + "\n");
  const event = turnEnd("I cannot find the cause; stopping here.");
  const result = await host.emit("turn_end", event);
  assert.equal(stuckEntries(result, event).length, 0, "a user or peer limit stops the stuck gate");
  await host.shutdown();
});

test("stuck fires once per row+blocker and again for a new blocker", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-once");
  const session = "ses-w4-once";
  const host = await createHost(project, session);
  await host.emit("input", { source: "user", text: "Investigate why the halo widget fails." });
  const first = turnEnd("The cause is unknown.");
  const one = await host.emit("turn_end", first);
  assert.equal(stuckEntries(one, first).length, 1);
  const second = turnEnd("The cause is unknown.");
  const two = await host.emit("turn_end", second);
  assert.equal(stuckEntries(two, second).length, 0, "the same blocker does not fire twice");
  const third = turnEnd("I cannot test the halo widget parser.");
  const three = await host.emit("turn_end", third);
  assert.equal(stuckEntries(three, third).length, 1, "a new blocker fires once");
  const target = join(paths(project).widen, session + ".jsonl");
  assert.equal(readFileSync(target, "utf8").trim().split("\n").length, 2);
  await host.shutdown();
});

test("mid-run second same failing command appends the instruction once without replacing content", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-midrun");
  const session = "ses-w4-midrun";
  const host = await createHost(project, session);
  await host.emit("input", { source: "user", text: "Fix the halo widget parser in the repo." });
  const call = (id: string) => ({
    toolCallId: id, toolName: "bash", isError: true,
    input: { command: "pytest -q tests/test_parser.py" },
    content: [{ type: "text", text: "1 failed: parser widget" }],
    details: { exitCode: 1 },
  });
  const first = await host.emit("tool_result", call("call-fail-1"));
  assert.equal(JSON.stringify(first ?? {}).includes("Stop hook reported a problem"), false);
  const second = await host.emit("tool_result", call("call-fail-2"));
  const content = second?.content ?? [];
  assert.equal(content[0]?.text, "1 failed: parser widget", "existing tool result content is kept");
  const added = content.slice(1).map((part: any) => String(part.text || "")).join("\n");
  assert.match(added, /Stop hook reported a problem/);
  assert.match(added, /pytest -q tests\/test_parser\.py/, "the instruction quotes the failing command");
  assert.match(added, /web_search|web search/, "it names an unused available source");
  const third = await host.emit("tool_result", call("call-fail-3"));
  assert.equal(JSON.stringify(third ?? {}).includes("Stop hook reported a problem"), false, "one-shot");
  await host.shutdown();
});

test("mid-run second agent failure and limit/refusal exclusions", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-midrun-agent");
  const session = "ses-w4-midrun-agent";
  const host = await createHost(project, session);
  await host.emit("input", { source: "user", text: "Research the halo widget parser failure." });
  const agentCall = (id: string) => ({
    toolCallId: id, toolName: "subagent", isError: true,
    input: { agent: "researcher", prompt: "look into the halo widget parser" },
    content: [{ type: "text", text: "provider unavailable" }],
    details: { status: "failed" },
  });
  await host.emit("tool_result", agentCall("call-agent-1"));
  const second = await host.emit("tool_result", agentCall("call-agent-2"));
  const added = (second?.content ?? []).slice(1).map((part: any) => String(part.text || "")).join("\n");
  assert.match(added, /agent researcher failed/);
  assert.match(added, /Stop hook reported a problem/);
  await host.shutdown();

  const limited = isolated(t, "w4-midrun-limit");
  const session2 = "ses-w4-midrun-limit";
  const host2 = await createHost(limited.project, session2);
  await host2.emit("input", { source: "user",
    text: "Fix the halo widget parser. If it cannot be tested, say so and stop there." });
  const call = (id: string) => ({
    toolCallId: id, toolName: "bash", isError: true,
    input: { command: "pytest -q tests/test_parser.py" },
    content: [{ type: "text", text: "403 Forbidden" }], details: { exitCode: 1 },
  });
  await host2.emit("tool_result", call("call-limit-1"));
  const noAdd = await host2.emit("tool_result", call("call-limit-2"));
  assert.equal(JSON.stringify(noAdd ?? {}).includes("Stop hook reported a problem"), false,
    "limits and site refusals never trigger the mid-run instruction");
  await host2.shutdown();
});
