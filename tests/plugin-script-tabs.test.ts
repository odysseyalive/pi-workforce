// S1b: Agents/Scripts tabs, script rows, script key no-ops, overlay tabs, one-line height.
import test from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_LIST_HINT_EDITOR, MAIN_AGENT_ID, buildScriptListRows, createAgentListState,
  createAgentListWidgetComponent, handleAgentListKey, renderAgentListLines, syncAgentListState,
} from "../pwf/plugin/agents-ui.ts";
import { AgentViewComponent } from "../pwf/plugin/agent-view.ts";
import { visibleWidth } from "../pwf/plugin/worklist.ts";

const NOW = 1_700_000_000_000;
const AGENTS = [
  { spawnId: "a1", agent: "coder", task: "Write the parser", description: "Write the parser", state: "running", startedAt: NOW - 12_000, tokens: 100 },
  { spawnId: "a2", agent: "tester", task: "Run the checks", description: "Run the checks", state: "running", startedAt: NOW - 5_000, tokens: 20 },
];
const SCRIPTS = [
  { id: "s1", description: "Run the parser checks", state: "running", elapsedSeconds: 72, command: "python3 secret.py", log: "/tmp/secret.log", pid: 4242 },
  { id: "s2", description: "Build the release bundle", state: "waiting-heavy", elapsedSeconds: 5, command: "npm run secret", log: "/tmp/other.log", pid: 4343 },
];
const ROWS = [
  { id: MAIN_AGENT_ID, kind: "main" as const },
  { id: "a1", kind: "agent" as const, spawnId: "a1" },
];
const SCRIPT_KEYS = [{ id: "s1" }, { id: "s2" }];
const BOTTOM = { atLastLine: true, hasNewerHistory: false, autocompleteOpen: false };
const key = (data: string, extra: any = {}) => handleAgentListKey({
  data, focus: "list", selectedId: MAIN_AGENT_ID, rows: ROWS, scripts: SCRIPT_KEYS,
  tab: "scripts", editorBottom: BOTTOM, ...extra,
});

test("S1b tabs show counts, mark the open tab, and render script rows at 80 and 110", { concurrency: false }, () => {
  for (const width of [80, 110]) {
    const state = createAgentListState({ tab: "scripts" });
    const lines = renderAgentListLines(AGENTS, state, width, NOW, { focused: true, scripts: SCRIPTS });
    assert.equal(lines[0], "Agents 2 · [Scripts 2]");
    assert.match(lines[1], /←\/→ agents/);
    assert.doesNotMatch(lines[1], /enter|x to stop|stop all/i);
    assert.match(lines[2], /^> Run the parser checks\s+1m 12s$/);
    assert.match(lines[3], /^  Build the release bundle  waiting for the heavy queue\s+5s$/);
    for (const line of lines) assert.ok(visibleWidth(line) <= width);
    const joined = lines.join("\n");
    for (const leak of ["secret.py", "/tmp/secret.log", "4242", "npm run secret"]) {
      assert.equal(joined.includes(leak), false, `no ${leak} in script rows`);
    }
    const agents = renderAgentListLines(AGENTS, createAgentListState(), width, NOW, { focused: true, scripts: SCRIPTS });
    assert.equal(agents[0], "[Agents 2] · Scripts 2");
    assert.match(agents[1], /←\/→ scripts/);
    assert.equal(agents[3].includes("running"), false, "state shown only when waiting");
  }
});

test("S1b tabs switch with left and right wrapping, empty tabs stay visible, scripts-only opens on Scripts", { concurrency: false }, () => {
  let d = key("\x1b[C");
  assert.equal(d.action, "switch-tab");
  assert.equal(d.tab, "agents");
  d = key("\x1b[D", { tab: "agents" });
  assert.equal(d.action, "switch-tab");
  assert.equal(d.tab, "scripts");
  d = key("\x1b[C", { tab: "scripts" });
  assert.equal(d.tab, "agents");
  d = key("\x1b[D", { tab: "agents" });
  assert.equal(d.tab, "scripts");

  const editorLeft = handleAgentListKey({ data: "\x1b[D", focus: "editor", selectedId: MAIN_AGENT_ID,
    rows: ROWS, scripts: SCRIPT_KEYS, tab: "scripts", editorBottom: BOTTOM });
  assert.equal(editorLeft.action, "pass");
  assert.equal(editorLeft.passData, "\x1b[D");
  const downScripts = handleAgentListKey({ data: "\x1b[B", focus: "editor", selectedId: MAIN_AGENT_ID,
    rows: [], scripts: SCRIPT_KEYS, tab: "agents", editorBottom: BOTTOM });
  assert.equal(downScripts.action, "enter-list");
  assert.equal(downScripts.tab, "scripts");
  const downAgents = handleAgentListKey({ data: "\x1b[B", focus: "editor", selectedId: MAIN_AGENT_ID,
    rows: ROWS, scripts: SCRIPT_KEYS, tab: "scripts", editorBottom: BOTTOM });
  assert.equal(downAgents.action, "enter-list");
  assert.equal(downAgents.tab, "agents");

  const emptyAgents = renderAgentListLines(AGENTS, createAgentListState({ tab: "agents" }), 80, NOW, { focused: true, scripts: [] });
  assert.ok(emptyAgents.includes("No scripts running") === false);
  assert.ok(emptyAgents.some((line) => line.includes("Scripts 0")));
  const emptyScripts = renderAgentListLines(AGENTS, createAgentListState({ tab: "scripts" }), 80, NOW, { focused: true, scripts: [] });
  assert.ok(emptyScripts.includes("No scripts running"));
  const noAgents = renderAgentListLines([], createAgentListState({ tab: "agents" }), 80, NOW, { focused: true, scripts: SCRIPTS });
  assert.ok(noAgents.includes("No agents"));
  const scriptsOnly = renderAgentListLines([], createAgentListState(), 80, NOW, { focused: false, scripts: SCRIPTS });
  assert.equal(scriptsOnly[0], "Agents 0 · [Scripts 2]");
  assert.equal(scriptsOnly[1], "↓ to see scripts");
  assert.equal(renderAgentListLines([], createAgentListState(), 110, NOW, { focused: false, scripts: SCRIPTS })[1],
    "↓ to see scripts");
  assert.ok(scriptsOnly.some((line) => line.includes("Run the parser checks")));
  const scriptsAndAgents = renderAgentListLines(AGENTS, createAgentListState({ tab: "scripts" }), 80, NOW,
    { focused: false, scripts: SCRIPTS });
  assert.equal(scriptsAndAgents[1], AGENT_LIST_HINT_EDITOR,
    "the prompt hint keeps naming agents when an agent exists even if Scripts was viewed");
  assert.deepEqual(renderAgentListLines([], createAgentListState(), 80, NOW, { focused: true, scripts: [] }), []);
});

test("S1b script keys are no-ops, up from first returns to prompt, scripts leave when done", { concurrency: false }, () => {
  for (const data of ["\r", "x", "\x18", "\x0b"]) {
    const d = key(data);
    assert.equal(d.action, "consume", `${JSON.stringify(data)} does nothing on a script`);
    assert.equal(d.targetId, undefined);
    assert.equal(d.state.pendingCtrlX, false);
  }
  const chord = key("\x0b", { pendingCtrlX: true });
  assert.equal(chord.action, "consume");
  assert.notEqual(chord.action, "stop-all");
  const up = key("\x1b[A", { selectedScriptId: "s1" });
  assert.equal(up.action, "return-editor");
  const next = key("\x1b[B", { selectedScriptId: "s1" });
  assert.equal(next.selectedScriptId, "s2");
  assert.equal(key("\x1b[A", { selectedScriptId: "s2" }).selectedScriptId, "s1");
  assert.equal(key("q").action, "return-editor");
  assert.equal(key("q").passData, "q");

  const synced = createAgentListState({ tab: "scripts", selectedScriptId: "gone" });
  syncAgentListState(synced, AGENTS, SCRIPTS);
  assert.equal(synced.selectedScriptId, "s1");
  assert.equal(buildScriptListRows(SCRIPTS.slice(0, 1), synced, NOW).length, 1);
  const state = createAgentListState({ tab: "scripts", selectedScriptId: "s1" });
  const ended = renderAgentListLines(AGENTS, state, 90, NOW, { focused: true, scripts: SCRIPTS.slice(1) });
  assert.equal(ended.join("\n").includes("Run the parser checks"), false, "ended script leaves tab");
  assert.match(ended[0], /Scripts 1/);
});

test("S1b overlay shares tabs at 80 and 110 columns and script keys do nothing", { concurrency: false }, () => {
  for (const width of [80, 110]) {
    const state = createAgentListState({ selectedId: "a1", openId: "a1" });
    const calls = { stop: 0, stopAll: 0 };
    const component = new AgentViewComponent({
      tui: { terminal: { rows: 24, columns: width }, requestRender() {} },
      theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t, dim: (t: string) => t },
      keybindings: { matches: () => false }, state, initialAgentId: "a1",
      getAgents: () => AGENTS, getScripts: () => SCRIPTS, getTranscript: () => undefined,
      getDraft: () => "", setDraft: () => {}, getMainPrompt: () => undefined,
      onStopAgent: () => { calls.stop += 1; }, onStopAll: () => { calls.stopAll += 1; },
      onChange: () => {}, done: () => {},
    });
    component.handleInput("\x1b");
    component.handleInput("\x1b[C");
    assert.equal(state.tab, "scripts");
    const lines = component.render(width);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `overlay fits ${width}: ${JSON.stringify(line)}`);
    const joined = lines.join("\n");
    assert.match(joined, /\[Agents 2\]|Agents 2 · \[Scripts 2\]/);
    assert.ok(joined.includes("Run the parser checks"));
    assert.ok(joined.includes("←/→ agents"));
    component.handleInput("x");
    component.handleInput("\r");
    assert.equal(calls.stop, 0);
    component.handleInput("\x18");
    component.handleInput("\x0b");
    assert.equal(calls.stopAll, 0);
    assert.equal(state.tab, "scripts");
  }
});

test("S1b tab line takes exactly one line and no old bottom status line returns", { concurrency: false }, () => {
  const state = createAgentListState({ tab: "scripts" });
  const widget = createAgentListWidgetComponent({
    getAgents: () => AGENTS, getScripts: () => SCRIPTS, state,
    getOptions: () => ({ focused: true }), now: () => NOW,
  });
  const lines = widget.render(80);
  assert.equal(lines.filter((line) => /Agents 2 · .*Scripts 2/.test(line)).length, 1);
  assert.equal(lines.slice(0, 1).join("\n").split("\n").length, 1, "tabs are one line");
  assert.equal(lines.join("\n").includes("i5: 1 open"), false);
  assert.equal(lines.join("\n").includes("0 scripts"), false);
  assert.ok(lines[0].includes("[Scripts 2]"));
  const agentsWidget = createAgentListWidgetComponent({
    getAgents: () => AGENTS, getScripts: () => [], state: createAgentListState(),
    getOptions: () => ({ focused: false }), now: () => NOW,
  });
  const agentLines = agentsWidget.render(110);
  assert.equal(agentLines.length, 5, "tab + hint + main + two agents: no extra lines");
  assert.equal(agentLines[0], "[Agents 2] · Scripts 0");
  assert.equal(agentLines[1], AGENT_LIST_HINT_EDITOR);
});
