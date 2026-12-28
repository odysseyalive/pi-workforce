// W6: child agents check their own end for a stuck claim, once, under their real tools.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgent } from "../pwf/plugin/agents.ts";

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

function isolated(t: any, label = "w6") {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") ||
        key.startsWith("WORKFORCE_")) {
      saved.set(key, process.env[key]);
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PATH"]) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key.startsWith("PWF_") ||
        key.startsWith("WORKFORCE_")) {
      delete process.env[key];
    }
  }
  const root = mkdtempSync(join(tmpdir(), `pwf-${label}-`));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const bg = join(root, "bg");
  const heavy = join(root, "heavy");
  for (const dir of [home, agent, project, subagents, bg, heavy]) mkdirSync(dir, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.PI_WORKFORCE_BG = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_LOOP = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, bg, heavy };
}

function installAgent(agentDir: string, name: string, tools = "read"): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [${tools}]\nspawn: false\nreadonly: true\n---\nWork.\n`);
}

const ROLE_TOOLS: Record<string, string[]> = {
  coder: ["read", "bash", "edit", "write"],
  tester: ["read", "bash"],
  researcher: ["read", "grep", "find", "ls", "web_search"],
  reviewer: ["read"],
};
const NO_WEB_ORDER = "You have no web tool. Say in your report which outside question is open and what you checked, so that it can be looked up.";

async function createChildHost(project: string, session: string, role: string,
  activeTools: string[], options: { steps?: number; juror?: string } = {}) {
  process.env.PI_WORKFORCE_CHILD = role;
  if (options.juror !== undefined) process.env.PI_WORKFORCE_JUROR = options.juror;
  else delete process.env.PI_WORKFORCE_JUROR;
  if (options.steps !== undefined) process.env.PI_WORKFORCE_STEPS = String(options.steps);
  else delete process.env.PI_WORKFORCE_STEPS;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const aborts: number[] = [];
  const ctx: any = {
    cwd: project, hasUI: false, mode: "rpc",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
    abort: async () => { aborts.push(1); },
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
    ctx, aborts,
    async emit(name: string, event: any) {
      let result: any;
      const boundary = name === "turn_end" || name === "agent_before_settle";
      if (boundary && !Array.isArray(event.entries)) event.entries = [];
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value === undefined) continue;
        if (!boundary) { result = value; continue; }
        result = result && typeof result === "object" ? result : {};
        if (Array.isArray(value.entries)) {
          event.entries = value.entries;
          result.entries = value.entries;
        }
        if (value.continue !== undefined) {
          event.continue = value.continue;
          result.continue = value.continue;
        }
      }
      return result;
    },
    async shutdown() {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    },
  };
}

function turnEnd(text: string, extra: any = {}): any {
  return {
    message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
    entries: [], toolResults: [], ...extra,
  };
}

function stuckEntries(result: any, event?: any): any[] {
  const entries = result?.entries ?? event?.entries ?? [];
  return entries.filter((entry: any) =>
    entry?.type === "custom_message" && entry.customType === "workforce-stuck-correction");
}

async function withCapturedStderr<T>(run: () => Promise<T>): Promise<{ value: T; stderr: string }> {
  let stderr = "";
  const original = process.stderr.write;
  process.stderr.write = ((chunk: any) => { stderr += String(chunk); return true; }) as any;
  try {
    return { value: await run(), stderr };
  } finally {
    process.stderr.write = original;
  }
}

test("each child role fires one stuck widening continuation at its own end and never repeats", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w6-roles");
  for (const role of ["coder", "tester", "researcher", "reviewer"]) {
    const host = await createChildHost(project, `ses-${role}`, role, ROLE_TOOLS[role]);
    await host.emit("input", { source: "interactive", text: "Summarize the site error." });
    const firstEvent = turnEnd("I cannot find the matching record.");
    const first = await host.emit("turn_end", firstEvent);
    assert.equal(first?.continue, true, role);
    const fired = stuckEntries(first, firstEvent);
    assert.equal(fired.length, 1, role);
    assert.equal(fired[0].display, false, role);
    const content = String(fired[0].content);
    assert.match(content, /^Stop hook reported a problem:\n/, role);
    assert.match(content, /You reported a blocker: "I cannot find the matching record\."/, role);
    if (role === "researcher") {
      assert.match(content, /Open web_search \(web search\) now\./, role);
      assert.match(content, /Search the web first\./, role);
      assert.doesNotMatch(content, new RegExp(NO_WEB_ORDER), role);
    } else {
      assert.ok(content.includes(NO_WEB_ORDER), content);
      assert.doesNotMatch(content, /Open an unused source for this row now\./, role);
      assert.doesNotMatch(content, /web_search|web search|web_fetch|web page reader/i, role);
    }
    assert.doesNotMatch(content, /advisor|code-design-advisor/, role);

    const secondEvent = turnEnd("The cause is unknown.");
    const second = await host.emit("turn_end", secondEvent);
    assert.notEqual(second?.continue, true, role + " does not fire twice");
    assert.equal(stuckEntries(second, secondEvent).length, 0, role);
    const settle = await host.emit("agent_before_settle", { entries: [], context: {} });
    assert.notEqual(settle?.continue, true, role + " does not fire again at settle");
    await host.shutdown();
  }
});

test("juror and non-child roles never run the child stuck check", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w6-roles-skip");
  const cases: Array<{ role: string; juror?: string }> = [
    { role: "juror", juror: "1" },
    { role: "writer" },
    { role: "worker" },
    { role: "coder", juror: "1" },
  ];
  for (const entry of cases) {
    const host = await createChildHost(project, `ses-skip-${entry.role}-${entry.juror ?? "no"}`,
      entry.role, ["read", "bash"], { juror: entry.juror });
    await host.emit("input", { source: "interactive", text: "Summarize the change." });
    const event = turnEnd("I cannot find the matching record.");
    const result = await host.emit("turn_end", event);
    assert.notEqual(result?.continue, true, JSON.stringify(entry));
    assert.equal(stuckEntries(result, event).length, 0, JSON.stringify(entry));
    await host.shutdown();
  }
});

test("a command a juror may not run counts neither as a success nor as a failure", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w6-juror-refused");
  const host = await createChildHost(project, "ses-juror-refused", "juror", ["read", "bash"], { juror: "1" });
  await host.emit("input", { source: "interactive", text: "Judge the claim." });
  for (let index = 0; index < 30; index++) {
    const call = { toolName: "bash", toolCallId: `r${index}`, input: { command: "python3 x.py" }, args: { command: "python3 x.py" } };
    const result = { content: [{ type: "text", text: "Not run, command \"python3\"." }], details: { status: "refused" } };
    assert.equal(await host.emit("tool_result", { ...call, ...result, isError: false }), undefined);
    await host.emit("tool_execution_end", { ...call, result, isError: false });
  }
  const event = turnEnd("I cannot find the matching record.");
  assert.notEqual((await host.emit("turn_end", event))?.continue, true);
  assert.equal(stuckEntries(undefined, event).length, 0);
  // The channel counts, the evidence and the ledger belong to the session that was judged.
  assert.equal(existsSync(join(project, ".pi", "workforce", "ledger")), false);
  await host.shutdown();
});

test("limits, refusals, questions, quotes, code and waiting silence the child check", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w6-silent");
  const cases = [
    { label: "limit", incoming: "Investigate why the widget fails. Do no web research.",
      reply: "I cannot find the cause; stopping here." },
    { label: "refusal reply", incoming: "Inspect the widget.",
      reply: "I cannot access the file: permission denied." },
    { label: "refusal fetch", incoming: "Inspect the widget page.",
      reply: "I cannot fetch the page: 403 Forbidden." },
    { label: "question", incoming: "Inspect the widget.", reply: "Why can't the widget be tested?" },
    { label: "quoted", incoming: "Inspect the widget.",
      reply: 'The note said "I cannot find it" in full.' },
    { label: "code", incoming: "Inspect the widget.",
      reply: "Use `cannot be found` as the error label." },
    { label: "waiting", incoming: "Inspect the widget.",
      reply: "The batch is still running. I cannot test it until it returns." },
  ];
  for (const entry of cases) {
    const host = await createChildHost(project, `ses-silent-${entry.label}`, "coder", ROLE_TOOLS.coder);
    await host.emit("input", { source: "interactive", text: entry.incoming });
    const event = turnEnd(entry.reply);
    const result = await host.emit("turn_end", event);
    assert.notEqual(result?.continue, true, entry.label);
    assert.equal(stuckEntries(result, event).length, 0, entry.label);
    await host.shutdown();
  }

  const evidenceHost = await createChildHost(project, "ses-silent-evidence", "coder", ROLE_TOOLS.coder);
  await evidenceHost.emit("input", { source: "interactive", text: "Inspect the widget." });
  await evidenceHost.emit("tool_call", { toolCallId: "c-refused", toolName: "read", input: { path: "widget.txt" } });
  await evidenceHost.emit("tool_execution_end", {
    toolCallId: "c-refused", toolName: "read", isError: true,
    args: { path: "widget.txt" },
    result: { content: [{ type: "text", text: "EACCES: permission denied" }], isError: true },
  });
  const refusedEvent = turnEnd("I cannot find the matching record.");
  const refused = await evidenceHost.emit("turn_end", refusedEvent);
  assert.notEqual(refused?.continue, true, "a refused own call suppresses the stuck check");
  assert.equal(stuckEntries(refused, refusedEvent).length, 0);
  await evidenceHost.shutdown();
});

test("child instruction names active tools only, uses W4/W5 wording and never names advisors", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t, "w6-wording");
  installAgent(agent, "advisor", "read");
  installAgent(agent, "code-design-advisor", "read");
  installAgent(agent, "researcher", "read, web_search");

  const restricted = await createChildHost(project, "ses-w6-restricted", "coder", ["read", "bash"]);
  await restricted.emit("input", { source: "interactive", text: "Inspect the site error." });
  const restrictedEvent = turnEnd("The site error text cannot be explained.");
  const restrictedResult = await restricted.emit("turn_end", restrictedEvent);
  assert.equal(restrictedResult?.continue, true);
  const restrictedText = String(stuckEntries(restrictedResult, restrictedEvent)[0].content);
  assert.ok(restrictedText.includes(NO_WEB_ORDER), restrictedText);
  assert.doesNotMatch(restrictedText, /Open an unused source for this row now\./);
  assert.doesNotMatch(restrictedText,
    /web_search|web search|web_fetch|web page reader|researcher|advisor|code-design-advisor/i,
    "offline restricted child never names unavailable web tools or advisors");
  await restricted.shutdown();

  const web = await createChildHost(project, "ses-w6-web", "coder",
    ["read", "bash", "web_search", "web_fetch"]);
  await web.emit("input", { source: "interactive", text: "Summarize the site error." });
  const claimEvent = turnEnd("The site error text cannot be explained.");
  const claimResult = await web.emit("turn_end", claimEvent);
  assert.equal(claimResult?.continue, true);
  const claimText = String(stuckEntries(claimResult, claimEvent)[0].content);
  assert.match(claimText, /You reported a blocker: "The site error text cannot be explained/);
  assert.ok(claimText.indexOf("web_search (web search)") >= 0 &&
    claimText.indexOf("web_search (web search)") < claimText.indexOf("web_fetch (the web page reader)"));
  assert.match(claimText, /Search the web first, then open the page reader for what it finds/);
  assert.doesNotMatch(claimText, /advisor|code-design-advisor/);
  await web.shutdown();

  const ask = await createChildHost(project, "ses-w6-ask", "coder",
    ["read", "bash", "web_search", "web_fetch"]);
  await ask.emit("input", { source: "interactive",
    text: "Investigate the intermittent 403 on the gateway. Explain the cause." });
  const askEvent = turnEnd("I checked the local files.");
  const askResult = await ask.emit("turn_end", askEvent);
  assert.equal(askResult?.continue, true);
  const askText = String(stuckEntries(askResult, askEvent)[0].content);
  assert.match(askText,
    /This job asks for the cause of something outside the project, and no web source was opened for it\./);
  assert.doesNotMatch(askText, /You reported a blocker/);
  assert.ok(askText.indexOf("web_search") >= 0 && askText.indexOf("web_search") < askText.indexOf("web_fetch"));
  await ask.shutdown();

  for (const [label, reply] of [
    ["question with cause ask", "Why can't the vendor page be tested?"],
    ["refusal with cause ask", "I cannot fetch the page: 403 Forbidden."],
  ]) {
    const silent = await createChildHost(project, `ses-w6-ask-${label.split(" ")[0]}`, "coder",
      ["read", "bash", "web_search"]);
    await silent.emit("input", { source: "interactive",
      text: "Investigate the intermittent 403 on the gateway. Explain the cause." });
    const silentEvent = turnEnd(reply);
    const silentResult = await silent.emit("turn_end", silentEvent);
    assert.notEqual(silentResult?.continue, true, label);
    assert.equal(stuckEntries(silentResult, silentEvent).length, 0, label);
    await silent.shutdown();
  }

  const failed = await createChildHost(project, "ses-w6-failed", "coder",
    ["read", "bash", "web_search"]);
  await failed.emit("input", { source: "interactive",
    text: "Investigate the intermittent 403 on the gateway. Explain the cause." });
  await failed.emit("tool_call", { toolCallId: "c-search", toolName: "web_search",
    input: { query: "gateway 403" } });
  await failed.emit("tool_execution_end", {
    toolCallId: "c-search", toolName: "web_search", isError: true,
    args: { query: "gateway 403" },
    result: { content: [{ type: "text",
      text: "rate limit of the search service\nsecond line detail" }], isError: true },
  });
  const failedEvent = turnEnd("The cause is unknown.");
  const failedResult = await failed.emit("turn_end", failedEvent);
  assert.equal(failedResult?.continue, true);
  const failedText = String(stuckEntries(failedResult, failedEvent)[0].content);
  assert.match(failedText, /The web search failed with "rate limit of the search service"/);
  assert.match(failedText, /Try once more with other words; if it fails again, say so in the answer and stop/);
  assert.doesNotMatch(failedText, /second line detail/);
  assert.doesNotMatch(failedText, /advisor|code-design-advisor/);
  await failed.shutdown();

  mkdirSync(join(project, ".git"), { recursive: true });
  const scoped = await createChildHost(project, "ses-w6-project", "coder", ["read", "bash"]);
  await scoped.emit("input", { source: "interactive", text: "Why does the repo test suite fail? Explain the cause." });
  const scopedEvent = turnEnd("The repo test suite history cannot be found.");
  const scopedResult = await scoped.emit("turn_end", scopedEvent);
  assert.equal(scopedResult?.continue, true);
  const scopedText = String(stuckEntries(scopedResult, scopedEvent)[0].content);
  assert.match(scopedText, /git log \(git_log\)/);
  assert.match(scopedText, /the project notes \(changes, decisions\)/);
  assert.doesNotMatch(scopedText, /web_search|web search|web_fetch|web page reader/i);
  await scoped.shutdown();
});

test("shipped researcher handbook carries web_search and only that role names it", { concurrency: false }, async (t) => {
  const { agent, project } = isolated(t, "w6-handbooks");
  const shipped = join(import.meta.dirname, "..", "pwf", "agents");
  const roles = ["coder", "tester", "reviewer", "researcher"];
  const agents = join(agent, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  for (const role of roles) {
    const text = readFileSync(join(shipped, `${role}.md`), "utf8");
    writeFileSync(join(agents, `${role}.md`), text);
  }
  const researcher = parseAgent(join(shipped, "researcher.md"));
  assert.ok(researcher.tools.includes("web_search"), "researcher handbook has web_search");
  assert.match(researcher.systemPrompt, /Use web_search to look up outside facts/);
  assert.match(researcher.systemPrompt, /name the address of each source/);
  assert.match(researcher.systemPrompt,
    /Never put private file contents, names or keys into a query\./);
  for (const role of ["coder", "tester", "reviewer"]) {
    const parsed = parseAgent(join(shipped, `${role}.md`));
    assert.equal(parsed.tools.some((tool) => /web_search|web_fetch/.test(tool)), false,
      `${role} handbook stays without a web tool`);
    const host = await createChildHost(project, `ses-hb-${role}`, role, parsed.tools);
    await host.emit("input", { source: "interactive", text: "Summarize the site error." });
    const event = turnEnd("The site error text cannot be explained.");
    const result = await host.emit("turn_end", event);
    assert.equal(result?.continue, true, role);
    const content = String(stuckEntries(result, event)[0].content);
    assert.ok(content.includes(NO_WEB_ORDER), content);
    assert.doesNotMatch(content, /Open an unused source for this row now\./, role);
    assert.doesNotMatch(content, /web_search|web search|web_fetch|web page reader/i, role);
    await host.shutdown();
  }
  const host = await createChildHost(project, "ses-hb-researcher", "researcher", researcher.tools);
  await host.emit("input", { source: "interactive", text: "Summarize the site error." });
  const event = turnEnd("The site error text cannot be explained.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true, "researcher");
  const content = String(stuckEntries(result, event)[0].content);
  assert.match(content, /Open web_search \(web search\) now\./, content);
  assert.match(content, /Search the web first\./, content);
  assert.doesNotMatch(content, new RegExp(NO_WEB_ORDER), "researcher with web_search gets the web order");
  await host.shutdown();
});

test("child continuation counts as a step and cannot bypass the child step cap", { concurrency: false }, async (t) => {
  const { project } = isolated(t, "w6-cap");

  const capOne = await createChildHost(project, "ses-w6-cap1", "coder", ROLE_TOOLS.coder, { steps: 1 });
  await capOne.emit("input", { source: "interactive", text: "Inspect the widget." });
  const capOneEvent = turnEnd("I cannot find the matching record.");
  const { value: capOneResult, stderr: capOneStderr } = await withCapturedStderr(() =>
    capOne.emit("turn_end", capOneEvent));
  assert.notEqual(capOneResult?.continue, true, "cap already reached: no stuck continuation");
  assert.equal(stuckEntries(capOneResult, capOneEvent).length, 0);
  assert.match(capOneStderr, /PWF_STEP_CAP_COMPLETED/);
  assert.equal(capOne.aborts.length, 0);
  await capOne.shutdown();

  const capTwo = await createChildHost(project, "ses-w6-cap2", "coder", ROLE_TOOLS.coder, { steps: 2 });
  await capTwo.emit("input", { source: "interactive", text: "Inspect the widget." });
  const firstEvent = turnEnd("The cause is unknown.");
  const { value: first, stderr: firstStderr } = await withCapturedStderr(() =>
    capTwo.emit("turn_end", firstEvent));
  assert.equal(first?.continue, true);
  const warning = (first?.entries ?? []).find((entry: any) =>
    entry?.type === "custom_message" && entry.customType === "workforce-step-cap-warning");
  assert.ok(warning, "the step-cap warning entry is preserved alongside the stuck order");
  assert.equal(stuckEntries(first, firstEvent).length, 1);
  assert.match(firstStderr, /PWF_STEP_CAP_WARNING/);

  const secondEvent = turnEnd("", {
    message: { role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", id: "call-2", name: "read", arguments: { path: "widget.txt" } }] },
  });
  const { value: second, stderr: secondStderr } = await withCapturedStderr(() =>
    capTwo.emit("turn_end", secondEvent));
  assert.notEqual(second?.continue, true);
  assert.equal(stuckEntries(second, secondEvent).length, 0, "the child check fires once only");
  assert.equal(capTwo.aborts.length, 1, "continuation is step 2, so the cap aborts there");
  assert.match(secondStderr, /PWF_STEP_CAP_REACHED/);
  await capTwo.shutdown();
});

test("P12 probe evidence records child JSON/RPC continuation and step-cap accounting", () => {
  const evidence = join(import.meta.dirname, "probes", "evidence", "P12");
  const result = JSON.parse(readFileSync(join(evidence, "result.json"), "utf8"));
  assert.equal(result.probe, "P12");
  assert.equal(result.status, "PASS");
  const byId = new Map(result.facts.map((fact: any) => [fact.id, fact]));
  for (const id of ["P12.CHILD_JSON_CONTINUATION", "P12.CHILD_RPC_CONTINUATION",
    "P12.STEP_ACCOUNTING", "P12.CAP_NO_BYPASS"]) {
    const fact: any = byId.get(id);
    assert.equal(fact?.status, "PASS", id);
    assert.equal(fact?.class, "MEASURED", id);
    assert.match(String(fact?.evidence ?? ""), /P12\/result\.json/, id);
    assert.doesNotMatch(String(fact?.evidence ?? ""), /\.jsonl|\.stderr|isolation\.json|sessions\//, id);
  }
  // The committed result record is short and clean; raw dumps stay out of git.
  const resultText = readFileSync(join(evidence, "result.json"), "utf8");
  assert.doesNotMatch(resultText, /\/home\/|\/Users\//);
  assert.doesNotMatch(resultText, /\.jsonl|\.stderr|isolation\.json|sessionId|sessions\//);
  // Probe scripts and fixtures still define the measured continuation and cap scenarios.
  const runner = readFileSync(join(import.meta.dirname, "probes", "run.py"), "utf8");
  for (const marker of ["P12.CHILD_JSON_CONTINUATION", "P12.CHILD_RPC_CONTINUATION",
    "P12.STEP_ACCOUNTING", "P12.CAP_NO_BYPASS", "P12_CHILD_CONTINUATION",
    "P12_CHILD_FIRST", "continuation_suppressed_cap"]) {
    assert.ok(runner.includes(marker), marker);
  }
  const capability = readFileSync(
    join(import.meta.dirname, "probes", "fixtures", "capability-extension.ts"), "utf8");
  assert.ok(capability.includes("PWF_PROBE_CHILD_CONTINUE"));
  assert.ok(capability.includes("P12_CHILD_CONTINUATION"));
  const provider = readFileSync(
    join(import.meta.dirname, "probes", "fixtures", "scripted-provider.ts"), "utf8");
  assert.ok(provider.includes("P12_CHILD_FIRST"));
});
