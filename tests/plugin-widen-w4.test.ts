// W4: stuck claim trip, concrete widening instruction, mid-run second failure, limits.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JURY_ONLY_TRIPS, TRIP_SENSE, asksForCause, causeAskBlocker, claimTrips, evidenceHearing,
  evidenceHearingForScope, failedAttempt, failedWebSearch, gateTrips, hasLimitText,
  hasOwnRefusal, hasWebSearchTool, researcherUsedWeb, scopeFromAsk, seat, stuckBlocker,
  webSearchFailureOfRow,
} from "../pwf/plugin/seating.ts";
import {
  blockerScope, blockerSourceNames, claimWidenFire, reasonFor, widenFireKey,
} from "../pwf/plugin/gate.ts";
import { absorbSessionChecklist, loadIssue, resolvePeerShow } from "../pwf/plugin/issues.ts";
import { listInstruments, unusedInstruments } from "../pwf/plugin/instruments.ts";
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

async function createHost(project: string, session: string,
  activeTools: string[] = ["read", "bash", "web_search", "web_fetch"]) {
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
    getActiveTools: () => activeTools,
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
    incoming: outsideIncoming + " Do no web research.",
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
    hearing: 0, incoming: "Do no web research." }), null);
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

test("outside blocker order names search then page reader, falls back to researcher only without search, and omits the unused registry", () => {
  const all = {
    agents: ["researcher", "advisor", "code-design-advisor"], skills: ["evidence"],
    skillsInstalled: 1, sources: ["web_search", "web_fetch", "researcher", "advisor",
      "code-design-advisor", "git_log"],
  };
  const outsideAsk = {
    blocker: "The site error text cannot be explained", blockerScope: "outside" as const,
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  };
  const allText = reasonFor(["hearing"], outsideAsk, all, { hearing: 0 });
  assert.ok(allText.indexOf("web_search") >= 0 &&
    allText.indexOf("web_search") < allText.indexOf("web_fetch"),
  "web_search is named before web_fetch");
  assert.match(allText, /web_search \(web search\), then web_fetch \(the web page reader\)/);
  assert.match(allText, /Search the web first, then open the page reader for what it finds/);
  assert.doesNotMatch(allText, /researcher/);
  assert.doesNotMatch(allText, /advisor/);
  assert.doesNotMatch(allText, /code-design-advisor/);
  assert.doesNotMatch(allText, /On this machine, unused:/);

  const noSearch = {
    agents: ["researcher"], skills: [], skillsInstalled: 0,
    sources: ["researcher", "web_fetch"],
  };
  const noToolsText = reasonFor(["hearing"], outsideAsk, noSearch, { hearing: 0 });
  assert.doesNotMatch(noToolsText, /researcher/,
    "the researcher is never named without its own handbook web tool");
  const fallbackText = reasonFor(["hearing"], outsideAsk,
    { ...noSearch, webAgents: ["researcher"] }, { hearing: 0 });
  assert.match(fallbackText, /researcher/);
  assert.doesNotMatch(fallbackText, /code-design-advisor|advisor/);
  assert.doesNotMatch(fallbackText, /On this machine, unused:/);
  const toolsText = reasonFor(["hearing"], outsideAsk,
    { ...noSearch, agentTools: { researcher: ["read", "web_fetch"] } }, { hearing: 0 });
  assert.match(toolsText, /researcher/, "agentTools metadata with a web tool allows the researcher");

  const searchAndResearcher = {
    agents: ["researcher"], skills: [], skillsInstalled: 0,
    sources: ["web_search", "researcher"],
  };
  const searchText = reasonFor(["hearing"], outsideAsk, searchAndResearcher, { hearing: 0 });
  assert.match(searchText, /web_search/);
  assert.doesNotMatch(searchText, /researcher/);

  const projectText = reasonFor(["hearing"], {
    blocker: "The repo test suite history cannot be found", blockerScope: "project",
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  }, { agents: ["researcher"], sources: ["git_log", "web_search"], skills: [] }, { hearing: 0 });
  assert.match(projectText, /git log/);
  assert.match(projectText, /project notes/);
  assert.doesNotMatch(projectText, /On this machine, unused:/);

  const nonBlocker = reasonFor(["hearing"], {
    kinds: [{ kind: "history", sense: "hearing", juryOnly: false }],
  }, { agents: ["researcher"], skills: ["evidence"], sources: ["web_search"], skillsInstalled: 1 }, { hearing: 0 });
  assert.match(nonBlocker, /On this machine, unused:/);
  assert.match(nonBlocker, /web search — unused/);
});

test("blockerSourceNames and reasonFor honor the resolved blocker scope", () => {
  const unused = {
    agents: ["researcher"], webAgents: ["researcher"], skills: [],
    sources: ["web_search", "git_log"],
  };
  const blocker = "Why test_calc fails is unknown";
  assert.ok(blockerSourceNames(blocker, unused).some((name) => /web_search/.test(name)),
    "direct callers without a scope still fall back to blockerScope(blocker)");
  const projectNames = blockerSourceNames(blocker, unused, "project");
  assert.ok(projectNames.some((name) => /git log/.test(name)));
  assert.equal(projectNames.some((name) => /web_search/.test(name)), false);

  const text = reasonFor(["hearing"], {
    blocker, blockerScope: "project",
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  }, unused, { hearing: 0 });
  assert.match(text, /git log/);
  assert.match(text, /project notes/);
  assert.doesNotMatch(text, /web_search|web search/,
    "a project-scoped blocker does not name web search even when the words alone scan outside");
});

test("failed web searches are excluded from hearing counts and shape the widen order", () => {
  const failed = {
    name: "web_search", status: "error", input: { query: "test_calc" },
    output: { content: [{ type: "text",
      text: "rate limit of the search service\nsecond line detail" }] },
  };
  const errored = {
    name: "mcp__any__web_search", status: "error", isError: true,
    input: { query: "test_calc" }, output: "service unavailable tomorrow\nmore detail",
  };
  const successfulRateLimit = {
    name: "web_search", status: "completed", input: { query: "test_calc" },
    output: { content: [{ type: "text",
      text: "rate limit of the search service\nsecond line detail" }] },
  };
  assert.equal(webSearchFailureOfRow(failed), "rate limit of the search service");
  assert.equal(webSearchFailureOfRow(errored), "service unavailable tomorrow");
  assert.equal(failedWebSearch([failed, errored]), "rate limit of the search service");
  assert.equal(webSearchFailureOfRow(successfulRateLimit), null,
    "a successful result that mentions a rate limit is not a failed search");
  assert.equal(evidenceHearingForScope([successfulRateLimit], "outside"), 1);
  assert.equal(evidenceHearingForScope([failed], "outside"), 0);
  assert.equal(evidenceHearingForScope([failed], "project"), 0);
  assert.equal(evidenceHearing([failed]), 0);

  const ask = {
    blocker: "The site error text cannot be explained", blockerScope: "outside",
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  };
  const retry = reasonFor(["hearing"], ask, {
    agents: ["researcher"], webAgents: ["researcher"], skills: [],
    sources: ["web_search", "git_log"], failedSearchError: "rate limit of the search service\nsecond line detail",
  }, { hearing: 0 });
  assert.match(retry, /The web search failed with "rate limit of the search service"/);
  assert.match(retry, /Try once more with other words; if it fails again, say so in the answer and stop/);
  assert.doesNotMatch(retry, /second line detail/, "only the first line of the error is shown");
  assert.doesNotMatch(retry, /researcher|web_search/);

  const pageReader = reasonFor(["hearing"], ask, {
    agents: ["researcher"], webAgents: ["researcher"], skills: [],
    sources: ["web_fetch", "researcher"], failedSearchError: "rate limit of the search service",
  }, { hearing: 0 });
  assert.match(pageReader, /web_fetch \(the web page reader\)/);
  assert.match(pageReader, /The web search failed with "rate limit of the search service"/);
  assert.doesNotMatch(pageReader, /researcher/);
});

test("web search failure uses own status or a leading Error: text; result words mean nothing", () => {
  const search = (output: string, options: { status?: string; isError?: boolean } = {}) => ({
    name: "web_search", status: options.status ?? (options.isError ? "error" : "completed"),
    ...(options.isError ? { isError: true } : {}), input: { query: "q" }, output,
  });
  const successful = [
    ["pasta recipe", "Title: Pasta\nURL: https://a.example\nText: boil water"],
    ["HTTP 403 result", "Title: Policy\nURL: https://a.example\nText: generic agents get HTTP 403"],
    ["the word blocked", "Title: IP blocked?\nURL: https://a.example\nText: how to ask"],
    ["rate limit result", "Title: API rate limits\nURL: https://a.example\nText: 429 explained"],
    ["no results found", "No results found."],
  ] as const;
  for (const [label, output] of successful) {
    const row = search(output);
    assert.equal(webSearchFailureOfRow(row), null, label + " is not a failed search");
    assert.equal(failedWebSearch([row]), null, label + " is not a failed search");
    assert.equal(evidenceHearingForScope([row], "outside"), 1, label + " counts as a hearing source");
    assert.equal(evidenceHearing([row]), 1, label + " counts as hearing");
    assert.equal(hasOwnRefusal([row]), false, label + " is not an own refused call");
  }

  const realError = search("You've hit the search service's rate limit", { isError: true });
  assert.equal(webSearchFailureOfRow(realError), "You've hit the search service's rate limit");
  assert.equal(evidenceHearingForScope([realError], "outside"), 0);
  assert.equal(hasOwnRefusal([realError]), true);

  const errorText = search("Error: You've hit Exa's free MCP rate limit.");
  assert.equal(webSearchFailureOfRow(errorText), "Error: You've hit Exa's free MCP rate limit.");
  assert.equal(failedWebSearch([errorText]), "Error: You've hit Exa's free MCP rate limit.");
  assert.equal(evidenceHearingForScope([errorText], "outside"), 0);
  assert.equal(hasOwnRefusal([errorText]), true);

  const errorWithResult = search("Error: partial failure\nTitle: Pasta\nURL: https://a.example\nText: boil water");
  assert.equal(webSearchFailureOfRow(errorWithResult), null,
    "an Error: prefix that still holds a result is not a failed search");

  const pageContent403 = {
    name: "web_fetch", status: "completed", input: { url: "https://a.example" },
    output: "HTTP 403: Forbidden",
  };
  assert.equal(webSearchFailureOfRow(pageContent403), null);
  assert.equal(evidenceHearingForScope([pageContent403], "outside"), 1,
    "a completed page read whose content mentions 403 counts as a source");
  assert.equal(hasOwnRefusal([pageContent403]), false,
    "page content words do not make an own refused call");
  const pageErrorText = {
    name: "web_fetch", status: "completed", input: { url: "https://a.example" },
    output: "Error: rate limit on page",
  };
  assert.equal(hasOwnRefusal([pageErrorText]), false,
    "the page reader ignores Error: text and uses its own status/isError only");
  assert.equal(evidenceHearingForScope([pageErrorText], "outside"), 1);
  const pageError = {
    name: "web_fetch", status: "error", isError: true, input: { url: "https://a.example" },
    output: "HTTP 403: Forbidden",
  };
  assert.equal(evidenceHearingForScope([pageError], "outside"), 0);
  assert.equal(hasOwnRefusal([pageError]), true);
  const pageStatusFailed = {
    name: "web_fetch", status: "completed", input: { url: "https://a.example" },
    output: { status: "failed", content: [{ type: "text", text: "permission denied" }] },
  };
  assert.equal(evidenceHearingForScope([pageStatusFailed], "outside"), 0,
    "the page reader's own output status field marks a failed call");
  assert.equal(hasOwnRefusal([pageStatusFailed]), true);
});

test("ask-triggered widening uses the job wording and reply stuck claims keep the blocker quote", () => {
  const unused = { agents: [], skills: [], sources: ["web_search"] };
  const askText = reasonFor(["hearing"], {
    blocker: "Investigate the intermittent 403 on the gateway. Explain the cause.",
    blockerScope: "outside", trigger: "ask",
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  }, unused, { hearing: 0 });
  assert.match(askText,
    /This job asks for the cause of something outside the project, and no web source was opened for it\./);
  assert.doesNotMatch(askText, /You reported a blocker|Investigate the intermittent 403/);
  assert.match(askText, /web_search/);

  const replyText = reasonFor(["hearing"], {
    blocker: "The site error text cannot be explained", blockerScope: "outside",
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  }, unused, { hearing: 0 });
  assert.match(replyText,
    /You reported a blocker: "The site error text cannot be explained"/);
  assert.doesNotMatch(replyText, /This job asks for the cause/);
});

test("researcher handbook tools decide whether the widen order can name it", { concurrency: false }, (t) => {
  const { agent, project } = isolated(t, "w4-researcher-tools");
  const dir = join(agent, "workforce", "agents");
  mkdirSync(dir, { recursive: true });
  const handbook = (tools: string) => `---\nname: researcher\ndescription: test researcher\n` +
    `tools: [${tools}]\nspawn: false\nreadonly: true\n---\nRead only.\n`;
  writeFileSync(join(dir, "researcher.md"), handbook("read"));
  const noWeb = unusedInstruments(listInstruments({ cwd: project }),
    { sources: [], agents: [], skills: [] },
    { ask: "Explain the cause.", cwd: project, activeTools: ["read", "bash"] });
  assert.equal((noWeb.webAgents || []).includes("researcher"), false);
  const ask = {
    blocker: "The site error text cannot be explained", blockerScope: "outside",
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
  };
  assert.doesNotMatch(reasonFor(["hearing"], ask, noWeb, { hearing: 0 }), /researcher/,
    "a handbook without a web tool never names the researcher");

  writeFileSync(join(dir, "researcher.md"), handbook("read, web_fetch"));
  const withWeb = unusedInstruments(listInstruments({ cwd: project }),
    { sources: [], agents: [], skills: [] },
    { ask: "Explain the cause.", cwd: project, activeTools: ["read", "bash"] });
  assert.equal((withWeb.webAgents || []).includes("researcher"), true);
  assert.match(reasonFor(["hearing"], ask, withWeb, { hearing: 0 }), /researcher/,
    "a handbook with a web tool allows the researcher fallback");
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
  assert.equal(failedAttempt({ ...command, incoming: "Do no web research." }), null);
  assert.ok(failedAttempt({ ...command, incoming: "If it fails, say so and stop there." }),
    "a conditional stop is not a limit order");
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
  await host.emit("input", { source: "interactive", text: peer.envelope });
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
  await host.emit("input", { source: "interactive", text: peer.envelope });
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
  assert.match(content,
    /This job asks for the cause of something outside the project, and no web source was opened for it\./,
    "ask-triggered widening states the job asks for an outside cause");
  assert.doesNotMatch(content, /You reported a blocker/,
    "the peer request is not framed as a blocker someone reported");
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
    "Why did the halo widget crash? Do no web research.");
  await host.emit("input", { source: "interactive", text: peer.envelope });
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
  await host.emit("input", { source: "interactive", text: "Investigate why the halo widget fails." });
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
  await host.emit("input", { source: "interactive", text: "Fix the halo widget parser in the repo." });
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
  assert.doesNotMatch(added, /On this machine, unused:/,
    "the blocker instruction does not append the unused instruments registry");
  const third = await host.emit("tool_result", call("call-fail-3"));
  assert.equal(JSON.stringify(third ?? {}).includes("Stop hook reported a problem"), false, "one-shot");
  await host.shutdown();
});

test("mid-run second agent failure and limit/refusal exclusions", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-midrun-agent");
  const session = "ses-w4-midrun-agent";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive", text: "Research the halo widget parser failure." });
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
  await host2.emit("input", { source: "interactive",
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


test("limits: only incoming stop-now or no-search orders, never conditional copies or replies", () => {
  for (const text of [
    "If the 403 turns out to be the vendor refusing automated access, say so and stop there.",
    "Keep live vendor requests few.",
    "The limit on live requests is 3.",
    "Quota and rate limit and offline are explanations.",
    "likely rate limiting",
  ]) {
    assert.equal(hasLimitText(text), false, text);
  }
  for (const text of [
    "Do no web research.",
    "Stop now.",
    "Do not search the web.",
    "Do not continue.",
    "No further searches.",
  ]) {
    assert.equal(hasLimitText(text), true, text);
  }
  const incoming = "Investigate the intermittent HTTP 403 on the vendor site. The cause is still unknown.";
  const conditional = incoming + " If the 403 turns out to be the vendor refusing automated access, say so and stop there.";
  assert.ok(stuckBlocker({ reply: "The cause is unknown.", incoming: conditional, hearing: 0 }),
    "a conditional stop order does not switch W4 off");
  assert.ok(stuckBlocker({ reply: "The cause is unknown.", incoming, hearing: 0 }),
    "rate limiting in the reply is an explanation, not a limit");
  assert.ok(stuckBlocker({ reply: "The likely cause is rate limiting.", incoming, hearing: 0 }),
    "reply prose never supplies a limit");
  assert.ok(stuckBlocker({ reply: "The cause is unknown.",
    incoming: incoming + " Keep live vendor requests few; limit on live requests is 3.", hearing: 0 }),
  "a limit on live requests only still fires");
  assert.equal(stuckBlocker({ reply: "The cause is unknown.",
    incoming: incoming + " Do no web research.", hearing: 0 }), null);
});

test("refusal: only the session's own refused call counts, never a log or source file it read", () => {
  const incoming = "Investigate the intermittent HTTP 403 on the vendor site. The cause is still unknown.";
  const logRead = [{
    name: "read", status: "completed", input: { path: "fetch.log" },
    output: "10:01 HTTP 403: Forbidden\npermission denied",
  }];
  assert.equal(hasOwnRefusal(logRead), false);
  assert.ok(stuckBlocker({ reply: "The cause is unknown.", incoming, evidence: logRead }),
    "a log file with 403: Forbidden or permission denied does not switch W4 off");
  const failedOwn = [{
    name: "read", status: "error", isError: true, input: { path: "secret.txt" },
    output: "EACCES: permission denied",
  }];
  assert.equal(hasOwnRefusal(failedOwn), true);
  assert.equal(stuckBlocker({ reply: "The cause is unknown.", incoming, evidence: failedOwn }), null);
  const webContentBlock = [{
    name: "web_fetch", status: "completed", input: { url: "https://vendor.example/search" },
    output: "HTTP 403: Forbidden",
  }];
  assert.equal(hasOwnRefusal(webContentBlock), false,
    "page content that mentions 403 is not the session's own refused call");
  assert.equal(evidenceHearingForScope(webContentBlock, "outside"), 1,
    "the completed page read counts as a hearing source, not a refusal");
  assert.equal(stuckBlocker({ reply: "The cause is unknown.", incoming, evidence: webContentBlock }), null,
    "the hearing source settles the outside blocker; no refusal is needed");
  const webBlock = [{
    name: "web_fetch", status: "error", isError: true, input: { url: "https://vendor.example/search" },
    output: "HTTP 403: Forbidden",
  }];
  assert.equal(hasOwnRefusal(webBlock), true, "a failed web call whose own status is error is an own refused call");
  assert.equal(stuckBlocker({ reply: "The cause is unknown.", incoming, evidence: webBlock }), null);
  for (const row of [
    { name: "bash", status: "error", isError: true, input: { command: "grep foo x" }, output: "" },
    { name: "bash", status: "error", isError: true, input: { command: "npm test" }, output: "1 failed" },
    { name: "read", status: "error", isError: true, input: { path: "missing.txt" }, output: "No such file" },
    { name: "bash", status: "completed", input: { command: "false" }, output: { details: { exitCode: 1 } } },
  ]) {
    assert.equal(hasOwnRefusal([row]), false, "a failed non-refusal call is not a refusal: " + JSON.stringify(row));
  }
  for (const wording of ["denied", "Forbidden", "HTTP 401", "HTTP 403", "EACCES: permission denied"]) {
    assert.equal(hasOwnRefusal([{
      name: "bash", status: "error", isError: true, input: { command: "probe-site" },
      output: wording,
    }]), true, "a failed call with refusal wording counts: " + wording);
  }
  assert.equal(hasOwnRefusal([{
    name: "bash", status: "completed", input: { command: "probe-site" },
    output: { content: [{ type: "text", text: "403 Forbidden" }], details: { exitCode: 22 } },
  }]), true, "a nonzero exit with refusal wording counts");
  const grepFailed = { name: "bash", status: "error", isError: true,
    input: { command: "grep foo x" }, output: "" };
  assert.ok(stuckBlocker({ reply: "The cause is unknown.", incoming,
    evidence: [...logRead, grepFailed] }), "a failed non-refusal call does not suppress the phrase trigger");
});

test("researcher source uses real tool calls, not prompt or report text", () => {
  const local = {
    name: "subagent", status: "completed",
    input: { agent: "researcher", prompt: "Read src/web_fetch.ts and report how web_fetch uses https://vendor.example" },
    output: {
      content: [{ type: "text", text: "Read web_fetch.ts and the https://vendor.example notes." }],
      details: { status: "completed" },
    },
  };
  assert.equal(researcherUsedWeb(local), false);
  assert.equal(evidenceHearingForScope([local], "outside"), 0);
  const called = { ...local, toolCalls: [{ name: "web_search", input: { query: "vendor 403" } }] };
  assert.equal(researcherUsedWeb(called), true);
  assert.equal(evidenceHearingForScope([called], "outside"), 1);
  const nested = {
    ...local,
    output: {
      content: [],
      details: { status: "completed", toolCalls: [{ name: "web_fetch", args: { url: "https://vendor.example" } }] },
    },
  };
  assert.equal(researcherUsedWeb(nested), true);
});

test("researcher transcript tool_execution_start web_search counts; local-only transcript does not", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pwf-w4-transcript-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const localPath = join(root, "local.jsonl");
  const webPath = join(root, "web.jsonl");
  const transcript = (name: string) => JSON.stringify({
    type: "tool_execution_start", toolCallId: "c1", toolName: name,
    args: name === "web_search" ? { query: "vendor 403" } : { path: "src/web_fetch.ts" },
  }) + "\n";
  writeFileSync(localPath, transcript("read"));
  writeFileSync(webPath, transcript("web_search"));
  const local = { name: "subagent", status: "completed",
    input: { agent: "researcher", prompt: "web_fetch https://vendor.example" },
    output: { content: [], details: { status: "completed", transcriptPath: localPath } } };
  const web = { ...local, output: { content: [], details: { status: "completed", transcriptPath: webPath } } };
  assert.equal(evidenceHearingForScope([local], "outside"), 0);
  assert.equal(evidenceHearingForScope([web], "outside"), 1);
});

test("ask trigger: fixed regexes, failed calls, refusal drop and scope guards", () => {
  const tools = ["web_search", "bash", "read"];
  const ok = { name: "bash", input: { command: "ls" }, output: "a", status: "completed" };
  const ask = (rowAsk: string, extra: any = {}) =>
    causeAskBlocker({ activeTools: tools, scopeEvidence: [ok], rowAsk, ...extra });
  const control = "Investigate the intermittent HTTP 403 of the shop website.";
  assert.ok(ask(control), "made-up control ask fires");
  assert.ok(ask(control, { scopeEvidence: [ok, {
    name: "bash", input: { command: "grep foo x" }, output: "", isError: true }] }),
  "one grep without a match does not suppress the ask");
  assert.ok(ask(control, { scopeEvidence: [ok, {
    name: "bash", input: { command: "npm test" }, output: "1 failed", isError: true }] }),
  "a failing test run does not suppress the ask");
  assert.ok(ask(control, { scopeEvidence: [ok, {
    name: "bash", input: { command: "probe-site" }, output: "HTTP 403: Forbidden", isError: true }] }),
  "ask trigger ignores a refusal text");
  assert.ok(ask("Investigate the intermittent 403."), "HTTP_STATUS regex literal matches");
  assert.ok(ask("Why does the shop website reject us?"), "CAUSE_ASK why does matches");
  assert.equal(asksForCause("Why does the shop website reject us?"), true);
  assert.equal(ask(control + " Do no web research."), null, "limit keeps it silent");
  assert.equal(ask(control, { activeTools: ["bash"] }), null, "no web tool keeps it silent");
  assert.equal(ask("Find out why test_calc fails in our repository."), null, "project-only ask stays silent");
});

test("scope takes the outside subject from the ask before project words in the reply", () => {
  const incoming = "Investigate the intermittent HTTP 403 on the vendor site. The cause is still unknown.";
  assert.equal(scopeFromAsk(incoming), "outside");
  assert.equal(scopeFromAsk("Why does example.org return 403?"), "outside");
  assert.equal(scopeFromAsk("Why does the repo test suite fail?"), "project");
  const gitLog = [{ name: "bash", status: "completed", input: { command: "git log --oneline -5" } }];
  assert.equal(blockerScope("The cause is in local files and fetch.py", incoming), "outside");
  assert.ok(stuckBlocker({
    reply: "The cause is unknown in local files and fetch.py.",
    incoming, evidence: gitLog,
  }), "local files/fetch.py in the reply does not make an outside ask project");
  assert.equal(causeAskBlocker({ rowAsk: incoming, activeTools: ["web_search"] }) !== null, true);
  assert.equal(asksForCause("Run the diagnostics and print the report."), false,
    "the noun diagnostics is excluded");
  assert.equal(asksForCause("Diagnose the vendor 403."), true);
});

test("made-up long order with conditional stop fires ask widening at call 25 once per row", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-ask-mid");
  const session = "ses-w4-ask-mid";
  const host = await createHost(project, session);
  const ask = [
    "Please fix the inventory tool faults for the scout agents.",
    "1. The page reader says ok but returns the wrong text for the catalog page.",
    "2. The intermittent 403 on search, cause still unknown. History: a session was blocked and the browser got a 403 on a search. Please check whether something on our side causes it and log enough on the next 403 to tell.",
    "3. After a blocked read, the page reader retries from the home page; add a way to turn that off.",
    "Limits: fix faults in the tool, not ways around a block. If the 403 turns out to be the vendor refusing automated access, say so and stop there; the answer then is the vendor's official API. Keep live vendor requests few.",
  ].join("\n");
  await host.emit("input", { source: "interactive", text: ask });
  const added = (result: any) =>
    (result?.content ?? []).slice(1).map((part: any) => String(part.text || "")).join("\n");
  for (let index = 1; index <= 24; index += 1) {
    const failedGrep = index === 5;
    const failedRefusal = index === 7;
    const result = await host.emit("tool_result", {
      toolCallId: "call-read-" + index,
      toolName: failedGrep || failedRefusal ? "bash" : "read",
      isError: failedGrep || failedRefusal,
      input: failedGrep ? { command: "grep foo fetch.log" }
        : failedRefusal ? { command: "probe-site" } : { path: "fetch.log" },
      content: [{ type: "text", text: index === 3 ? "10:01 HTTP 403: Forbidden\npermission denied"
        : index === 5 ? "" : index === 7 ? "403 Forbidden" : "local line" }],
      details: index === 5 ? { exitCode: 1 } : index === 7 ? { exitCode: 22 } : undefined,
    });
    assert.equal(added(result).includes("Stop hook reported a problem"), false, "call " + index);
  }
  const twentyFifth = await host.emit("tool_result", {
    toolCallId: "call-read-25", toolName: "read", isError: false,
    input: { path: "fetch.log" },
    content: [{ type: "text", text: "10:01 HTTP 403: Forbidden" }],
  });
  const text = added(twentyFifth);
  assert.match(text, /Stop hook reported a problem/);
  assert.match(text,
    /This job asks for the cause of something outside the project, and no web source was opened for it\./);
  assert.doesNotMatch(text, /You reported a blocker/);
  assert.match(text, /web_search|web search/i);
  assert.match(text, /what you searched and what it showed/i);
  const twentySixth = await host.emit("tool_result", {
    toolCallId: "call-read-26", toolName: "read", isError: false,
    input: { path: "fetch.log" }, content: [{ type: "text", text: "local line" }],
  });
  assert.equal(added(twentySixth).includes("Stop hook reported a problem"), false,
    "once per row");
  const end = turnEnd("The likely cause is rate limiting.");
  const endResult = await host.emit("turn_end", end);
  assert.equal(stuckEntries(endResult, end).length, 0,
    "the same row does not fire again at end of turn after the mid-run widening");
  await host.shutdown();
});

test("end-of-turn ask widening fires despite log 403 and rate-limiting reply, once per row", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-ask-end");
  const session = "ses-w4-ask-end";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive",
    text: "Investigate the intermittent HTTP 403 on the vendor site. The cause is still unknown." });
  await host.emit("tool_execution_end", {
    toolCallId: "call-log", toolName: "read", isError: false,
    args: { path: "fetch.log" },
    result: { content: [{ type: "text", text: "HTTP 403: Forbidden\npermission denied" }] },
  });
  const first = turnEnd("The likely cause is rate limiting.");
  const one = await host.emit("turn_end", first);
  assert.equal(one?.continue, true);
  const stuck = stuckEntries(one, first);
  assert.equal(stuck.length, 1);
  assert.match(String(stuck[0].content),
    /This job asks for the cause of something outside the project, and no web source was opened for it\./);
  assert.doesNotMatch(String(stuck[0].content), /You reported a blocker/);
  assert.match(String(stuck[0].content), /web_search|web search/i);
  assert.match(String(stuck[0].content), /what you searched and what it showed/i);
  const second = turnEnd("The likely cause is rate limiting.");
  const two = await host.emit("turn_end", second);
  assert.equal(stuckEntries(two, second).length, 0, "once per row");
  await host.shutdown();
});

test("ask widening after a failed web search names the failure and retries once", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-ask-failed-search");
  const session = "ses-w4-ask-failed-search";
  const host = await createHost(project, session, ["read", "bash", "web_search"]);
  await host.emit("input", { source: "interactive",
    text: "Investigate the intermittent HTTP 403 on the vendor site. The cause is still unknown." });
  await host.emit("tool_execution_end", {
    toolCallId: "call-search-fail", toolName: "mcp__proof__web_search", isError: true,
    args: { query: "vendor intermittent 403" },
    result: { isError: true, content: [{ type: "text",
      text: "rate limit of the search service\nplease retry later" }] },
  });
  const event = turnEnd("The cause is unknown.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "a failed search does not satisfy hearing");
  const stuck = stuckEntries(result, event);
  assert.equal(stuck.length, 1);
  const content = String(stuck[0].content);
  assert.match(content,
    /This job asks for the cause of something outside the project, and no web source was opened for it\./);
  assert.match(content, /The web search failed with "rate limit of the search service"/);
  assert.match(content, /Try once more with other words; if it fails again, say so in the answer and stop/);
  assert.doesNotMatch(content, /please retry later/);
  assert.doesNotMatch(content, /You reported a blocker/);
  await host.shutdown();
});

test("do no web research switches ask widening off and no web tool means nothing fires", { concurrency: false, timeout: 20000 }, async (t) => {
  const { project } = isolated(t, "w4-ask-limit");
  const session = "ses-w4-ask-limit";
  const host = await createHost(project, session);
  await host.emit("input", { source: "interactive",
    text: "Investigate the intermittent HTTP 403 on the vendor site. The cause is still unknown. Do no web research." });
  const end = turnEnd("The likely cause is rate limiting.");
  const result = await host.emit("turn_end", end);
  assert.equal(stuckEntries(result, end).length, 0);
  await host.shutdown();

  const limited = isolated(t, "w4-ask-noweb");
  const session2 = "ses-w4-ask-noweb";
  const host2 = await createHost(limited.project, session2, ["read", "bash"]);
  await host2.emit("input", { source: "interactive",
    text: "Investigate the intermittent HTTP 403 on the vendor site. The cause is still unknown." });
  const added = (value: any) =>
    (value?.content ?? []).slice(1).map((part: any) => String(part.text || "")).join("\n");
  for (let index = 1; index <= 25; index += 1) {
    const toolResult = await host2.emit("tool_result", {
      toolCallId: "call-noweb-" + index, toolName: "read", isError: false,
      input: { path: "notes.txt" }, content: [{ type: "text", text: "note" }],
    });
    assert.equal(added(toolResult).includes("Stop hook reported a problem"), false);
  }
  const end2 = turnEnd("The cause is unknown.");
  const result2 = await host2.emit("turn_end", end2);
  assert.equal(stuckEntries(result2, end2).length, 0, "nothing fires when no web tool exists");
  assert.equal(hasWebSearchTool(["read", "bash"]), false);
  assert.equal(hasWebSearchTool(["read", "web_search"]), true);
  await host2.shutdown();
});
