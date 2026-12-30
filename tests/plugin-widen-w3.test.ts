// W3: unused instruments registry, fitting skills, and gate/jury wiring.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NAME_LIMIT, appendUnused, fittingSkills, listInstruments, unusedInstruments, unusedNote, usedSources,
} from "../pwf/plugin/instruments.ts";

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

function isolated(t: any, label = "w3") {
  const keys = new Set<string>([
    "HOME", "PI_CODING_AGENT_DIR", "PATH", "WORKFORCE_SUBAGENTS_DIR",
    "PI_WORKFORCE_CHILD", "PI_WORKFORCE_JUROR",
  ]);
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
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents };
}

function writeSkill(base: string, dirName: string, frontName: string, description: string): void {
  const dir = join(base, "skills", dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"),
    `---\nname: ${frontName}\ndescription: ${description}\n---\n# ${frontName}\n\nBody.\n`);
}

function writeAgent(agentDir: string, name: string): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n`);
}

test("listInstruments reads temp roots, dedupes, prefers loaded skills, and stores no list", { concurrency: false }, (t) => {
  const { home, agent, project } = isolated(t, "w3-discovery");
  const projectPi = join(project, ".pi");
  writeSkill(projectPi, "alpha", "alpha", "alpha skill for lantern debugging");
  writeSkill(projectPi, "group/gamma", "gamma", "gamma helper for nested directories");
  writeSkill(agent, "beta", "beta", "beta research helper");
  writeSkill(join(home, ".agents"), "alpha", "alpha", "duplicate from another root");
  mkdirSync(join(projectPi, "skills", ".hidden"), { recursive: true });
  writeFileSync(join(projectPi, "skills", ".hidden", "SKILL.md"), "---\nname: hidden\ndescription: hidden\n---\n");
  writeAgent(agent, "researcher");
  writeAgent(agent, "advisor");
  const projectAgents = join(project, ".pi", "agents");
  mkdirSync(projectAgents, { recursive: true });
  writeFileSync(join(projectAgents, "researcher.md"),
    "---\nname: researcher\ndescription: duplicate researcher\ntools: [read]\nspawn: false\nreadonly: true\n---\n");

  const first = listInstruments({ cwd: project });
  assert.deepEqual(first.agents, ["advisor", "researcher"]);
  assert.deepEqual(first.skills.slice().sort(), ["alpha", "beta", "gamma"]);
  assert.equal(first.skills.filter((name) => name === "alpha").length, 1, "duplicate skill name is deduped");
  assert.equal(first.skills.includes("hidden"), false);

  writeSkill(projectPi, "delta", "delta", "delta added after the first stop");
  const second = listInstruments({ cwd: project });
  assert.ok(second.skills.includes("delta"), "the registry is read live, never stored");

  const loaded = listInstruments({
    cwd: project,
    loadedSkills: [
      { name: "loaded-one", description: "loaded skill description" },
      { name: "loaded-one", description: "duplicate" },
    ],
  });
  assert.deepEqual(loaded.skills, ["loaded-one"], "Pi's loaded skills list is preferred over filesystem discovery");
  assert.equal(loaded.skillEntries[0].description, "loaded skill description");
});

test("usedSources reads evidence rows and skill expansion messages, keeping git log distinct", () => {
  const used = usedSources([
    { name: "web_search", input: { query: "x" } },
    { name: "mcp__some_server__web_fetch", input: { url: "https://example.com/a" } },
    { name: "subagent", input: { agent: "researcher" } },
    { name: "bash", input: { command: "git log --oneline -5" } },
    { name: "bash", input: { command: "cat changes/decisions.md" } },
    { name: "codemode", input: { code: "await tools.web_search({ query: 'y' })" } },
    { name: "skill", input: { name: "tool-evidence-is-not-skill-use" } },
  ], [
    { role: "user", content: '<skill name="evidence" location="/x/SKILL.md">\nUse it.\n</skill>' },
    { role: "user", content: "/skill:handoff pick it up" },
    { role: "assistant", content: [{ type: "tool", name: "skill", state: { input: { name: "ignored-tool" } } }] },
  ]);
  for (const source of ["web_search", "web_fetch", "researcher", "git_log", "record"]) {
    assert.ok(used.sources.includes(source), source);
  }
  assert.deepEqual(used.agents, ["researcher"]);
  assert.deepEqual(used.skills.slice().sort(), ["evidence", "handoff"]);
  assert.equal(used.skills.includes("tool-evidence-is-not-skill-use"), false);

  const recordOnly = usedSources([{ name: "bash", input: { command: "cat changes/decisions.md" } }]);
  assert.ok(recordOnly.sources.includes("record"));
  assert.equal(recordOnly.sources.includes("git_log"), false, "reading a record is not git log");
});

test("reading a skill's SKILL.md with the read tool or cat counts as using that skill", () => {
  const readTool = usedSources([
    { name: "read", status: "completed", input: { path: "/tmp/project/.pi/skills/alpha/SKILL.md" } },
  ]);
  assert.deepEqual(readTool.skills, ["alpha"]);

  const catShell = usedSources([
    { name: "bash", status: "completed", input: { command: "cat .pi/skills/beta/SKILL.md" } },
  ]);
  assert.deepEqual(catShell.skills, ["beta"]);

  const withSlashSkill = usedSources([
    { name: "read", input: { path: "skills/gamma/SKILL.md" } },
  ], [{ role: "user", content: "/skill:alpha use this" }]);
  assert.deepEqual(withSlashSkill.skills.slice().sort(), ["alpha", "gamma"]);

  const otherFile = usedSources([
    { name: "read", input: { path: "src/SKILL.md.notes" } },
    { name: "bash", input: { command: "cat SKILL.md" } },
  ]);
  assert.deepEqual(otherFile.skills, [], "only a named skill's SKILL.md counts");
});

test("available sources reflect the session's tools, agents, and git repository", { concurrency: false }, (t) => {
  const { project } = isolated(t, "w3-available");
  const coderOnly = { agents: ["coder"], skills: [], skillEntries: [] };
  const noAssets = unusedInstruments(coderOnly, { sources: [], agents: [], skills: [] }, {
    ask: "Investigate the lantern crash.", cwd: project, activeTools: ["read", "bash"],
  });
  assert.deepEqual(noAssets.sources, [], "no web tool, no researcher/advisor, no git repo");
  const lines = unusedNote(noAssets, { hearing: 0, taste: 0 }).join("\n");
  assert.doesNotMatch(lines, /web search — unused/);
  assert.doesNotMatch(lines, /web page reader — unused/);
  assert.doesNotMatch(lines, /researcher — unused/);
  assert.doesNotMatch(lines, /advisor — unused/);
  assert.doesNotMatch(lines, /git log — unused/);

  writeAgent(join(project, ".pi"), "researcher");
  writeAgent(join(project, ".pi"), "code-design-advisor");
  writeAgent(join(project, ".pi"), "advisor");
  mkdirSync(join(project, ".git"), { recursive: true });
  const withAssets = unusedInstruments(
    { agents: ["coder", "researcher", "code-design-advisor", "advisor"], skills: [], skillEntries: [] },
    { sources: [], agents: [], skills: [] },
    { ask: "Investigate the lantern crash.", cwd: project,
      activeTools: ["read", "bash", "web_search", "web_fetch"] },
  );
  assert.deepEqual(withAssets.sources, [
    "web_search", "web_fetch", "researcher", "code-design-advisor", "advisor", "git_log",
  ]);
  const assetLines = unusedNote(withAssets, { hearing: 0, taste: 0 }).join("\n");
  for (const label of ["web search", "web page reader", "researcher", "code-design-advisor", "advisor", "git log"]) {
    assert.ok(assetLines.includes(label + " — unused"), label);
  }
});

test("fitting skills match by name/description and never dump all installed skills", () => {
  const instruments = {
    agents: ["researcher", "coder"],
    skills: ["evidence", "lantern-debug", "ui-design"],
    skillEntries: [
      { name: "evidence", description: "collect evidence for claims and verify behavior" },
      { name: "lantern-debug", description: "debug the lantern crash investigation" },
      { name: "ui-design", description: "design user interfaces" },
    ],
  };
  assert.deepEqual(fittingSkills(instruments, "Why did the lantern crash?"), ["lantern-debug"]);
  assert.deepEqual(fittingSkills(instruments, ""), []);
  const used = usedSources([
    { name: "web_search", input: { query: "x" } },
    { name: "subagent", input: { agent: "researcher" } },
  ]);
  const unused = unusedInstruments(instruments, used, {
    ask: "Why did the lantern crash?",
    activeTools: ["web_search", "web_fetch"],
    gitRepo: true,
  });
  assert.deepEqual(unused.agents, ["coder"]);
  assert.deepEqual(unused.skills, ["lantern-debug"]);
  assert.equal(unused.skillsInstalled, 3);
  assert.equal(unused.skillsFitting, 1);
  assert.equal(unused.sources.includes("web_search"), false);
  assert.equal(unused.sources.includes("git_log"), true);
  const afterSkill = unusedInstruments(instruments, { ...used, skills: ["lantern-debug"] },
    { ask: "Why did the lantern crash?", activeTools: ["web_search", "web_fetch"], gitRepo: true });
  assert.deepEqual(afterSkill.skills, [], "a used fitting skill is not named unused");
  assert.equal(afterSkill.skillsFitting, 1);
});

test("unusedNote names channels, agents, fitting skills, and every unused source; children omit skills", () => {
  const allSources = ["web_search", "web_fetch", "researcher", "code-design-advisor", "advisor", "git_log"];
  const manyAgents = Array.from({ length: NAME_LIMIT + 2 }, (_, index) => `agent-${index}`);
  const lines = unusedNote({
    agents: manyAgents,
    skills: ["lantern-debug"],
    sources: allSources,
    skillsInstalled: 12,
    skillsFitting: 1,
  }, { sight: 0, hearing: 0, taste: 0, touch: 0 });
  const text = lines.join("\n");
  assert.match(text, /hearing — no web search, no web fetch, no spawned reader/);
  assert.match(text, /taste — nothing enumerated/);
  assert.match(text, new RegExp((NAME_LIMIT + 2) + " agent\\(s\\) available:"));
  assert.equal(lines.find((line) => /agent\(s\) available/.test(line))!.split(", ").length, NAME_LIMIT);
  assert.match(text, /12 skill\(s\) installed · 1 fitting: lantern-debug/);
  for (const label of ["web search", "web page reader", "researcher", "code-design-advisor", "advisor", "git log"]) {
    assert.ok(text.includes(label + " — unused"), label);
  }
  assert.deepEqual(unusedNote({ agents: [], skills: [], sources: [], skillsInstalled: 0 },
    { hearing: 1, taste: 1 }), []);
  assert.equal(appendUnused("Correct the claim.", { agents: [], skills: [], sources: [] },
    { hearing: 1, taste: 1 }), "Correct the claim.");
  assert.match(appendUnused("Correct the claim.", { agents: ["researcher"], skills: ["evidence"],
    sources: ["web_search"] }, { hearing: 0, taste: 1 }), /On this machine, unused:/);

  const saved = process.env.PI_WORKFORCE_CHILD;
  process.env.PI_WORKFORCE_CHILD = "coder";
  try {
    const childLines = unusedNote({ agents: ["coder"], skills: ["evidence"], sources: [],
      skillsInstalled: 3, skillsFitting: 1 }, { hearing: 1, taste: 1 });
    assert.equal(childLines.some((line) => /skill\(s\)/.test(line)), false,
      "children run --no-skills, so skills are omitted from child instructions");
  } finally {
    restoreEnv("PI_WORKFORCE_CHILD", saved);
  }
});

test("jury continuationReason uses its unused arg and appends the registry", async () => {
  const { continuationReason } = await import("../pwf/plugin/jury.ts");
  const verdict = { ok: "no", reason: "the claim lacks support", notes: "none" };
  const unused = {
    agents: ["researcher"], skills: ["evidence"], sources: ["web_search", "git_log"],
    skillsInstalled: 2, skillsFitting: 1,
  };
  const text = continuationReason(verdict, [], unused, { hearing: 1, taste: 1 });
  assert.match(text, /the claim lacks support/);
  assert.match(text, /On this machine, unused:/);
  assert.match(text, /researcher/);
  assert.match(text, /evidence/);
  assert.match(text, /web search — unused/);
  assert.match(text, /git log — unused/);
  const withChannel = continuationReason(verdict, ["hearing"], unused, { hearing: 0, taste: 1 });
  assert.match(withChannel, /The ask named hearing/);
  assert.match(withChannel, /hearing — no web search, no web fetch, no spawned reader/);
});

async function createPluginHost(project: string, session: string,
  options: { activeTools?: string[] } = {}) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const activeTools = options.activeTools ?? [];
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
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    getActiveTools: () => activeTools.slice(),
    sendUserMessage: async () => {},
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools,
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

function asksPath(project: string, session: string, issueId: string): string {
  return join(project, ".pi", "workforce", "asks", `${session}.${issueId}.json`);
}

test("the gate correction includes the unused instruments registry with fitting skills", { concurrency: false, timeout: 20000 }, async (t) => {
  const { agent, project } = isolated(t, "w3-gate");
  writeAgent(agent, "researcher");
  writeAgent(agent, "advisor");
  writeAgent(agent, "code-design-advisor");
  writeSkill(join(project, ".pi"), "lantern-notes", "lantern-notes",
    "investigate the lantern crash and batch failures");
  writeSkill(join(project, ".pi"), "ui-design", "ui-design", "design user interfaces and buttons");
  mkdirSync(join(project, ".git"), { recursive: true });
  process.env.PI_WORKFORCE_GATE = "on";
  process.env.PI_WORKFORCE_JURY = "off";
  const session = "ses-w3-gate";
  const host = await createPluginHost(project, session, { activeTools: ["read", "bash", "web_search", "web_fetch"] });
  await host.emit("input", { source: "interactive", text: "Add a button to the page." });
  const path = asksPath(project, session, "i1");
  const asks = JSON.parse(readFileSync(path, "utf8"));
  asks.items = [{ ask: "Why did the lantern crash when the batch runs?", status: "open" }];
  writeFileSync(path, JSON.stringify(asks, null, 2) + "\n");
  const { absorbSessionChecklist } = await import("../pwf/plugin/issues.ts");
  absorbSessionChecklist(project, session, "i1");

  await host.emit("turn_end", turnEnd("Context noted."));
  await host.emit("turn_end", turnEnd("Plan: Why did the lantern crash when the batch runs? I will check the lantern crash."));
  const event = turnEnd("Checked the lantern crash and fixed it.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true);
  const gate = customEntries(result, event).find((entry: any) =>
    entry.customType === "workforce-gate-correction");
  assert.ok(gate, "the hearing gate trips on the row's history tag");
  const content = String(gate.content);
  assert.match(content, /On this machine, unused:/);
  assert.match(content, /hearing — no web search, no web fetch, no spawned reader/);
  assert.match(content, /taste — nothing enumerated/);
  assert.match(content, /agent\(s\) available:/);
  assert.match(content, /lantern-notes/);
  assert.doesNotMatch(content, /ui-design/, "unrelated installed skills are not dumped as fitting");
  for (const label of ["web search", "web page reader", "researcher", "code-design-advisor", "advisor", "git log"]) {
    assert.ok(content.includes(label + " — unused"), label);
  }
  await host.shutdown();
});

test("instruments used by the turn are not named unused in the gate correction", { concurrency: false, timeout: 20000 }, async (t) => {
  const { agent, project } = isolated(t, "w3-used");
  writeAgent(agent, "researcher");
  writeAgent(agent, "coder");
  mkdirSync(join(project, ".git"), { recursive: true });
  process.env.PI_WORKFORCE_GATE = "on";
  process.env.PI_WORKFORCE_JURY = "off";
  const session = "ses-w3-used";
  const host = await createPluginHost(project, session, { activeTools: ["read", "bash", "web_fetch"] });
  await host.emit("input", { source: "interactive", text: "Add a button to the page." });
  await host.emit("tool_execution_end", {
    toolCallId: "call-web", toolName: "mcp__any__web_search", isError: false,
    args: { query: "lantern widget" }, result: { content: [{ type: "text", text: "found" }] },
  });
  await host.emit("tool_execution_end", {
    toolCallId: "call-research", toolName: "subagent", isError: false,
    args: { agent: "researcher", prompt: "look into it" },
    result: { details: { status: "completed" }, content: [{ type: "text", text: "report" }] },
  });
  await host.emit("turn_end", turnEnd("Noted.")); // no status yet: the session is asked for one first
  const event = turnEnd("There is no other hook in the repo.");
  const result = await host.emit("turn_end", event);
  assert.equal(result?.continue, true);
  const gate = customEntries(result, event).find((entry: any) =>
    entry.customType === "workforce-gate-correction");
  assert.ok(gate, "the absence claim trips the taste gate");
  const content = String(gate.content);
  assert.match(content, /On this machine, unused:/);
  assert.match(content, /taste — nothing enumerated/);
  assert.match(content, /web page reader — unused/);
  assert.match(content, /git log — unused/);
  assert.doesNotMatch(content, /web search — unused/);
  assert.doesNotMatch(content, /researcher — unused/);
  assert.doesNotMatch(content, /hearing —/);
  assert.match(content, /1 agent\(s\) available: coder/);
  assert.doesNotMatch(content, /researcher/);
  await host.shutdown();
});
