// Part 2 item 10: editor/list keys, shared selection/open state, stops, composition, cleanup.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_LIST_WIDGET, MAIN_AGENT_ID, createAgentListState, editorCanEnterList,
  handleAgentListKey, readEditorBottomSnapshot,
} from "../pwf/plugin/agents-ui.ts";
import { loadIssue } from "../pwf/plugin/issues.ts";
import { visibleWidth } from "../pwf/plugin/worklist.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
const PI_STUB = `
export class CustomEditor {
  constructor(tui, theme, keybindings) {
    this.tui = tui; this.theme = theme; this.keybindings = keybindings;
    this.text = ""; this.historyIndex = -1; this.autocompleteState = null;
    this.cursorLine = 0; this.cursorCol = 0; this.inputs = []; this.escapes = 0;
    this.actionHandlers = new Map(); this.focused = false;
    globalThis.__pwfCustomEditorStub = CustomEditor;
  }
  getText() { return this.text; }
  getExpandedText() { return this.text; }
  setText(value) {
    this.text = String(value ?? "");
    const lines = this.getLines();
    this.cursorLine = lines.length - 1;
    this.cursorCol = (lines[this.cursorLine] ?? "").length;
  }
  getLines() { return this.text.split("\\n"); }
  getCursor() { return { line: this.cursorLine, col: this.cursorCol }; }
  isOnLastVisualLine() { return this.cursorLine === this.getLines().length - 1; }
  isShowingAutocomplete() { return this.autocompleteState !== null; }
  handleInput(data) {
    this.inputs.push(data);
    if (data === "\\x1b") { this.escapes += 1; this.onEscape?.(); return; }
    if (data.length === 1 && data.charCodeAt(0) >= 32) {
      const lines = this.getLines();
      const line = lines[this.cursorLine] ?? "";
      lines[this.cursorLine] = line.slice(0, this.cursorCol) + data + line.slice(this.cursorCol);
      this.text = lines.join("\\n");
      this.cursorCol += 1;
    }
  }
  render() { return [this.text]; }
  invalidate() {}
}
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: "data:text/javascript," + encodeURIComponent(PI_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const ROWS = [
  { id: MAIN_AGENT_ID, kind: "main" as const },
  { id: "a1", kind: "agent" as const, spawnId: "a1" },
  { id: "a2", kind: "agent" as const, spawnId: "a2" },
];
const BOTTOM_OK = { atLastLine: true, hasNewerHistory: false, autocompleteOpen: false };

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolated(t: any) {
  const keys = new Set<string>([
    "HOME", "PI_CODING_AGENT_DIR", "PATH", "WORKFORCE_SUBAGENTS_DIR",
    "WORKFORCE_HEAVY_DIR", "WORKFORCE_BG_DIR", "PWF_TEST_RELEASE", "PWF_TEST_PID_DIR",
  ]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-agent-keys-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  const heavy = join(root, "heavy");
  const bg = join(root, "bg");
  for (const directory of [home, agent, project, subagents, heavy, bg]) mkdirSync(directory, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.WORKFORCE_HEAVY_DIR = heavy;
  process.env.WORKFORCE_BG_DIR = bg;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents, heavy, bg };
}

async function waitFor(check: () => boolean, timeoutMs = 5000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeUi(initialFactory?: any) {
  let factory = initialFactory;
  const setCalls: any[] = [];
  const widgets: Array<{ name: string; value: any; options?: any }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const notifications: string[] = [];
  const ui: any = {
    notify(message: string) { notifications.push(message); },
    setWidget(name: string, value: any, options?: any) { widgets.push({ name, value, options }); },
    setStatus(name: string, value: any) { statuses.push({ name, value }); },
    setEditorComponent(next: any) { setCalls.push(next); factory = next; },
    getEditorComponent() { return factory; },
    select: async () => undefined,
    input: async () => undefined,
  };
  const text = (name: string, width = 80) => {
    let value: any;
    for (let index = widgets.length - 1; index >= 0; index--) {
      if (widgets[index].name === name) { value = widgets[index].value; break; }
    }
    if (typeof value === "function") {
      const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
      const component = value({ terminal: { rows: 24, columns: width }, requestRender() {} }, theme);
      return component?.render?.(width)?.join("\n") ?? "";
    }
    return Array.isArray(value) ? value.join("\n") : String(value ?? "");
  };
  return { ui, setCalls, widgets, statuses, notifications, text, getFactory: () => factory };
}

function makeHarness(previous?: any, agents = [
  { spawnId: "a1", agent: "coder", task: "first", state: "running", startedAt: Date.now() },
  { spawnId: "a2", agent: "tester", task: "second", state: "running", startedAt: Date.now() },
]) {
  const state = createAgentListState();
  const calls = { open: [] as string[], stop: [] as string[], stopAll: 0, changes: 0 };
  const ui = makeUi(previous);
  const ctx = { ui: ui.ui };
  const options = {
    state,
    getAgents: () => agents,
    onOpen: (id: string) => { calls.open.push(id); },
    onStopAgent: (id: string) => { calls.stop.push(id); },
    onStopAll: () => { calls.stopAll += 1; },
    onChange: () => { calls.changes += 1; },
  };
  return { state, calls, ui, ctx, options };
}

test("editor-at-bottom requires last line, no newer history, and no autocomplete", { concurrency: false }, async () => {
  assert.equal(editorCanEnterList(BOTTOM_OK), true);
  assert.equal(editorCanEnterList({ ...BOTTOM_OK, atLastLine: false }), false);
  assert.equal(editorCanEnterList({ ...BOTTOM_OK, hasNewerHistory: true }), false);
  assert.equal(editorCanEnterList({ ...BOTTOM_OK, autocompleteOpen: true }), false);
  assert.equal(editorCanEnterList(undefined), false);

  const baseEditor = (overrides: any = {}) => ({
    historyIndex: -1,
    isOnLastVisualLine: () => true,
    getCursor: () => ({ line: 1, col: 3 }),
    getLines: () => ["first", "last"],
    isShowingAutocomplete: () => false,
    ...overrides,
  });
  let snapshot = readEditorBottomSnapshot(baseEditor());
  assert.equal(snapshot.atLastLine, true);
  assert.equal(snapshot.hasNewerHistory, false);
  assert.equal(snapshot.autocompleteOpen, false);
  assert.equal(editorCanEnterList(snapshot), true);

  snapshot = readEditorBottomSnapshot(baseEditor({ getCursor: () => ({ line: 0, col: 0 }) }));
  assert.equal(snapshot.atLastLine, false, "cursor on an earlier logical line blocks");
  assert.equal(editorCanEnterList(snapshot), false);

  snapshot = readEditorBottomSnapshot(baseEditor({ isOnLastVisualLine: () => false }));
  assert.equal(snapshot.atLastLine, false, "cursor on an earlier wrapped visual row blocks");
  assert.equal(editorCanEnterList(snapshot), false);

  snapshot = readEditorBottomSnapshot(baseEditor({ historyIndex: 0 }));
  assert.equal(snapshot.hasNewerHistory, true, "historyIndex >= 0 has newer history to browse");
  assert.equal(editorCanEnterList(snapshot), false);

  snapshot = readEditorBottomSnapshot(baseEditor({ isShowingAutocomplete: () => true }));
  assert.equal(snapshot.autocompleteOpen, true, "open autocomplete blocks");
  assert.equal(editorCanEnterList(snapshot), false);

  snapshot = readEditorBottomSnapshot(baseEditor({ historyIndex: undefined }));
  assert.equal(snapshot.hasNewerHistory, true, "missing history introspection degrades safely by blocking");
  assert.ok(snapshot.degraded?.includes("historyIndex"));
  assert.equal(editorCanEnterList(snapshot), false);

  snapshot = readEditorBottomSnapshot({});
  assert.equal(snapshot.atLastLine, false);
  assert.equal(editorCanEnterList(snapshot), false, "missing editor methods never enter the list");
  assert.ok(snapshot.degraded?.includes("lastLine"));

  const enter = handleAgentListKey({
    data: "\x1b[B", focus: "editor", selectedId: MAIN_AGENT_ID, rows: ROWS, editorBottom: BOTTOM_OK,
  });
  assert.equal(enter.action, "enter-list");
  assert.deepEqual(enter.state, { focus: "list", pendingCtrlX: false });

  for (const editorBottom of [
    { ...BOTTOM_OK, atLastLine: false },
    { ...BOTTOM_OK, hasNewerHistory: true },
    { ...BOTTOM_OK, autocompleteOpen: true },
  ]) {
    const pass = handleAgentListKey({
      data: "\x1b[B", focus: "editor", selectedId: MAIN_AGENT_ID, rows: ROWS, editorBottom,
    });
    assert.equal(pass.action, "pass");
    assert.equal(pass.passData, "\x1b[B");
    assert.equal(pass.state.focus, "editor");
  }
  const noRows = handleAgentListKey({
    data: "\x1b[B", focus: "editor", selectedId: MAIN_AGENT_ID, rows: [], editorBottom: BOTTOM_OK,
  });
  assert.equal(noRows.action, "pass", "down keeps its normal editor job when no list is visible");
});

test("list navigation moves selection and up from main returns to the editor", { concurrency: false }, () => {
  const step = (data: string, selectedId: string, focus: "editor" | "list" = "list", pendingCtrlX = false) =>
    handleAgentListKey({ data, focus, selectedId, rows: ROWS, editorBottom: BOTTOM_OK, pendingCtrlX });

  let decision = step("\x1b[B", MAIN_AGENT_ID);
  assert.equal(decision.action, "select");
  assert.equal(decision.selectedId, "a1");
  assert.equal(decision.state.focus, "list");

  decision = step("\x1b[B", "a1");
  assert.equal(decision.action, "select");
  assert.equal(decision.selectedId, "a2");

  decision = step("\x1b[B", "a2");
  assert.equal(decision.action, "consume", "down at the end stays put");
  assert.equal(decision.selectedId, "a2");

  decision = step("\x1b[A", "a2");
  assert.equal(decision.action, "select");
  assert.equal(decision.selectedId, "a1");

  decision = step("\x1b[A", "a1");
  assert.equal(decision.action, "select");
  assert.equal(decision.selectedId, MAIN_AGENT_ID);

  decision = step("\x1b[A", MAIN_AGENT_ID);
  assert.equal(decision.action, "return-editor");
  assert.equal(decision.state.focus, "editor");

  decision = step("\x1b[B", "gone");
  assert.equal(decision.action, "select");
  assert.equal(decision.selectedId, "a1", "stale selection normalizes to main before moving");
});

test("escape in the list returns to the editor without stopping anything", { concurrency: false }, () => {
  const decision = handleAgentListKey({
    data: "\x1b", focus: "list", selectedId: "a1", rows: ROWS, editorBottom: BOTTOM_OK,
  });
  assert.equal(decision.action, "return-editor");
  assert.equal(decision.state.focus, "editor");
  assert.equal(decision.state.pendingCtrlX, false);
  assert.equal(decision.targetId, undefined);
  assert.equal(decision.action.includes("stop"), false);
});

test("typing a printable character returns to editor and keeps the character", { concurrency: false }, () => {
  const decision = handleAgentListKey({
    data: "q", focus: "list", selectedId: "a1", rows: ROWS, editorBottom: BOTTOM_OK,
  });
  assert.equal(decision.action, "return-editor");
  assert.equal(decision.passData, "q");
  assert.equal(decision.state.focus, "editor");
  assert.equal(decision.selectedId, "a1");

  const space = handleAgentListKey({
    data: " ", focus: "list", selectedId: "a1", rows: ROWS, editorBottom: BOTTOM_OK,
  });
  assert.equal(space.action, "return-editor");
  assert.equal(space.passData, " ");

  const pendingThenChar = handleAgentListKey({
    data: "z", focus: "list", pendingCtrlX: true, selectedId: "a1", rows: ROWS, editorBottom: BOTTOM_OK,
  });
  assert.equal(pendingThenChar.action, "return-editor");
  assert.equal(pendingThenChar.passData, "z");
  assert.equal(pendingThenChar.state.pendingCtrlX, false);
});

test("x and ctrl+x ctrl+k act only in the list; ctrl+x passes untouched outside it", { concurrency: false }, () => {
  const list = (data: string, selectedId: string, pendingCtrlX = false) =>
    handleAgentListKey({ data, focus: "list", selectedId, rows: ROWS, editorBottom: BOTTOM_OK, pendingCtrlX });
  const editor = (data: string, pendingCtrlX = false) =>
    handleAgentListKey({ data, focus: "editor", selectedId: "a1", rows: ROWS, editorBottom: BOTTOM_OK, pendingCtrlX });

  assert.equal(list("x", MAIN_AGENT_ID).action, "consume", "x on main is a no-op");
  assert.equal(list("x", MAIN_AGENT_ID).targetId, undefined);
  const stopOne = list("x", "a1");
  assert.equal(stopOne.action, "stop-agent");
  assert.equal(stopOne.targetId, "a1");

  const chordStart = list("\x18", "a1");
  assert.equal(chordStart.action, "consume");
  assert.equal(chordStart.state.pendingCtrlX, true);
  const chordEnd = list("\x0b", "a1", true);
  assert.equal(chordEnd.action, "stop-all");
  assert.equal(chordEnd.state.pendingCtrlX, false);
  assert.equal(list("\x0b", "a1").action, "consume", "ctrl+k alone does not stop all");

  for (const data of ["x", "\x18", "\x0b"]) {
    const pass = editor(data);
    assert.equal(pass.action, "pass", `${JSON.stringify(data)} passes to base editor outside list`);
    assert.equal(pass.passData, data);
    assert.equal(pass.state.pendingCtrlX, false);
  }
  const escape = handleAgentListKey({
    data: "\x1b", focus: "editor", selectedId: "a1", rows: ROWS, editorBottom: BOTTOM_OK,
  });
  assert.equal(escape.action, "pass", "escape outside the list stays with Pi's editor/app");
});

test("editor wrapper composes with a previous editor and keeps text and passthrough intact", { concurrency: false }, async () => {
  const { installAgentListEditor } = await import("../pwf/plugin/agent-editor.ts");
  const previousInputs: string[] = [];
  let copies = 0;
  let aborts = 0;
  const previousEditor: any = {
    text: "half",
    historyIndex: -1,
    handleInput(data: string) {
      previousInputs.push(data);
      if (data === "\x18") copies += 1;
      else if (data === "\x1b") aborts += 1;
      else if (data.length === 1 && data.charCodeAt(0) >= 32 && data !== "\x1b[B") this.text += data;
    },
    getLines() { return this.text.split("\n"); },
    getCursor() {
      const lines = this.getLines();
      return { line: lines.length - 1, col: (lines[lines.length - 1] ?? "").length };
    },
    isOnLastVisualLine() { return true; },
    isShowingAutocomplete() { return false; },
    render: () => ["previous"],
    invalidate() {},
  };
  const previousFactoryCalls: any[][] = [];
  const previousFactory = (tui: any, theme: any, keybindings: any) => {
    previousFactoryCalls.push([tui, theme, keybindings]);
    return previousEditor;
  };
  const harness = makeHarness(previousFactory);
  const binding = installAgentListEditor(harness.ctx, harness.options);
  assert.ok(binding, "editor binding installed");
  assert.notEqual(harness.ui.getFactory(), previousFactory, "our factory replaces the previous one");

  const tui = { requestRender() {} };
  const theme = { fg: (_c: string, text: string) => text };
  const keybindings = { matches: () => false };
  const editor = harness.ui.getFactory()(tui, theme, keybindings);
  assert.equal(editor, previousEditor, "composition wraps and returns the earlier editor instance");
  assert.deepEqual(previousFactoryCalls[0], [tui, theme, keybindings], "previous factory called with Pi args");

  // Outside the list, all keys including x and ctrl+x go to the earlier editor untouched.
  editor.handleInput("a");
  editor.handleInput("x");
  editor.handleInput("\x18");
  assert.deepEqual(previousInputs, ["a", "x", "\x18"]);
  assert.equal(copies, 1, "ctrl+x still reaches Pi's copy handling outside the list");
  assert.equal(editor.text, "halfax", "half-typed text and typed characters stay in the earlier editor");

  // Down at the bottom enters the list; text is preserved while focus moves.
  editor.handleInput("\x1b[B");
  assert.equal(binding.focus, "list");
  assert.equal(editor.text, "halfax", "half-typed text preserved when focus moves to list");
  editor.handleInput("a");
  assert.equal(previousInputs.at(-1), "a", "typing from the list returns focus and forwards the character");
  assert.equal(binding.focus, "editor");
  assert.equal(editor.text, "halfaxa");

  // Escape in the list never aborts or types into the earlier editor.
  editor.handleInput("\x1b[B");
  assert.equal(binding.focus, "list");
  const beforeEscape = previousInputs.length;
  editor.handleInput("\x1b");
  assert.equal(binding.focus, "editor");
  assert.equal(aborts, 0, "escape in list does not abort the earlier editor/main");
  assert.equal(previousInputs.length, beforeEscape, "escape in list is consumed, not forwarded");
});

test("list keys update shared selection/open state, stop only from list, and restore editor on escape", { concurrency: false }, async () => {
  const { installAgentListEditor } = await import("../pwf/plugin/agent-editor.ts");
  const harness = makeHarness(undefined);
  const binding = installAgentListEditor(harness.ctx, harness.options)!;
  assert.ok(binding);
  const editor: any = harness.ui.getFactory()({ requestRender() {} }, { fg: (_c: string, t: string) => t }, { matches: () => false });
  assert.ok(editor instanceof (globalThis as any).__pwfCustomEditorStub, "default wrapper extends CustomEditor");
  editor.setText("hi");

  // Down enters list on main. x on main is a no-op, down moves to a1.
  editor.handleInput("\x1b[B");
  assert.equal(binding.focus, "list");
  editor.handleInput("x");
  assert.equal(harness.calls.stop.length, 0, "x on main does not stop anything");
  assert.equal(editor.getText(), "hi", "x in list is not typed");

  editor.handleInput("\x1b[B");
  assert.equal(harness.state.selectedId, "a1", "selection shared in AgentListState");
  editor.handleInput("x");
  assert.deepEqual(harness.calls.stop, ["a1"], "x stops the selected agent");
  assert.equal(editor.getText(), "hi");

  // ctrl+x then ctrl+k stops all only in the list.
  editor.handleInput("\x18");
  assert.equal(binding.pendingCtrlX, true, "ctrl+x starts the stop-all chord in the list");
  assert.equal(editor.inputs.includes("\x18"), false, "ctrl+x in list is not forwarded to copy");
  editor.handleInput("\x0b");
  assert.equal(harness.calls.stopAll, 1, "ctrl+x ctrl+k stops all agents in the list");
  assert.equal(binding.pendingCtrlX, false);

  // Enter opens the selected agent; selecting main and enter returns to the editor.
  editor.handleInput("\r");
  assert.equal(harness.calls.open.at(-1), "a1");
  assert.equal(harness.state.openId, "a1");
  editor.handleInput("\x1b[A"); // select main
  assert.equal(harness.state.selectedId, MAIN_AGENT_ID);
  editor.handleInput("\r");
  assert.equal(harness.state.openId, MAIN_AGENT_ID);
  assert.equal(harness.calls.open.at(-1), MAIN_AGENT_ID);
  assert.equal(binding.focus, "editor", "enter on main returns to editor");

  // Escape in list returns to editor without stopping anything.
  const stopCount = harness.calls.stop.length;
  const stopAllCount = harness.calls.stopAll;
  editor.handleInput("\x1b[B"); // back into list
  assert.equal(binding.focus, "list");
  editor.handleInput("\x1b");
  assert.equal(binding.focus, "editor");
  assert.equal(harness.calls.stop.length, stopCount);
  assert.equal(harness.calls.stopAll, stopAllCount);
  assert.equal(editor.escapes, 0, "escape in list never reaches CustomEditor abort");

  // Outside the list ctrl+x reaches the base editor (copy) and typing appends to preserved text.
  editor.handleInput("\x18");
  assert.equal(editor.inputs.includes("\x18"), true, "ctrl+x outside list passes through untouched");
  editor.handleInput("!");
  assert.equal(editor.getText(), "hi!", "typed character after list focus returns to editor and is kept");
  assert.equal(binding.focus, "editor");
});

test("editor install restores the earlier factory on dispose, or undefined when none, and never clobbers a newer editor", { concurrency: false }, async () => {
  const { installAgentListEditor } = await import("../pwf/plugin/agent-editor.ts");
  const previousFactory = () => ({ handleInput() {}, render: () => [] });

  // Earlier extension exists: restore the captured factory.
  const withPrevious = makeHarness(previousFactory);
  const bindingWithPrevious = installAgentListEditor(withPrevious.ctx, withPrevious.options)!;
  assert.notEqual(withPrevious.ui.getFactory(), previousFactory);
  bindingWithPrevious.dispose(withPrevious.ctx);
  assert.equal(withPrevious.ui.getFactory(), previousFactory, "dispose restores the earlier factory");
  bindingWithPrevious.dispose(withPrevious.ctx);
  assert.equal(withPrevious.ui.getFactory(), previousFactory, "dispose is idempotent");

  // No earlier extension: restore undefined (Pi default editor).
  const noPrevious = makeHarness(undefined);
  const bindingNoPrevious = installAgentListEditor(noPrevious.ctx, noPrevious.options)!;
  assert.equal(typeof noPrevious.ui.getFactory(), "function");
  bindingNoPrevious.dispose(noPrevious.ctx);
  assert.equal(noPrevious.ui.getFactory(), undefined, "dispose restores undefined when there was no previous editor");

  // Another extension replaces ours after install: dispose must not clobber theirs.
  const late = makeHarness(previousFactory);
  const laterFactory = () => ({ handleInput() {}, render: () => [] });
  const lateBinding = installAgentListEditor(late.ctx, late.options)!;
  late.ctx.ui.setEditorComponent(laterFactory);
  lateBinding.dispose(late.ctx);
  assert.equal(late.ui.getFactory(), laterFactory, "a newer extension editor is left in place");
});

test("index wires session_start editor install, list keys to shared state and runtime stops, and restores on shutdown", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  const agentsDir = join(agent, "workforce", "agents");
  mkdirSync(agentsDir, { recursive: true });
  for (const name of ["worker", "coder"]) {
    writeFileSync(join(agentsDir, `${name}.md`),
      `---\nname: ${name}\ndescription: agent keys test\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n`);
  }
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-agents"), join(bin, "wf-agents"));
  chmodSync(join(bin, "wf-agents"), 0o755);
  process.env.PI_WORKFORCE_SUBAGENTS = "2";
  const release = join(root, "release");
  process.env.PWF_TEST_RELEASE = release;
  const fakeBin = join(root, "bin");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "let started = false;",
    "const start = (prompt) => {",
    "  if (started) return;",
    "  started = true;",
    "  emit({ type: 'session', id: 'child-agent-keys-' + process.pid });",
    "  emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/app.ts' } });",
    "  const wait = () => {",
    "    if (fs.existsSync(process.env.PWF_TEST_RELEASE)) {",
    "      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'KEYS_DONE:' + prompt }] } });",
    "      emit({ type: 'agent_settled', aborted: false });",
    "      if (mode === 'rpc') { process.stdin.pause(); process.stdin.destroy(); }",
    "    } else setTimeout(wait, 20);",
    "  };",
    "  wait();",
    "};",
    "if (mode === 'rpc') {",
    "  let buffer = '';",
    "  let startedPrompt = false;",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    "    buffer += chunk;",
    "    let index;",
    "    while ((index = buffer.indexOf('\\n')) >= 0) {",
    "      const line = buffer.slice(0, index);",
    "      buffer = buffer.slice(index + 1);",
    "      if (!line.trim()) continue;",
    "      let record; try { record = JSON.parse(line); } catch { continue; }",
    "      if (record.type === 'prompt' && !startedPrompt) { startedPrompt = true; start(String(record.message ?? '')); }",
    "    }",
    "  });",
    "} else {",
    "  start(args[args.length - 1] || '');",
    "}",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = fakeBin + ":" + (process.env.PATH || "");

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const uiHarness = makeUi(undefined);
  const session = "ses-agent-keys-index";
  const ctx: any = {
    cwd: project, hasUI: true, mode: "tui",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: uiHarness.ui,
    abort: async () => {},
  };
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    sendUserMessage: async () => {},
    sendMessage() {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  const emit = async (name: string, event: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, ctx);
      if (value !== undefined) result = value;
    }
    return result;
  };
  let shutdown = false;
  try {
    await emit("session_start", { reason: "startup" });
    assert.equal(typeof uiHarness.getFactory(), "function", "index installs the editor on session_start");
    const editor: any = uiHarness.getFactory()({ requestRender() {} }, { fg: (_c: string, text: string) => text, borderColor: (t: string) => t }, { matches: () => false });
    assert.ok(editor instanceof (globalThis as any).__pwfCustomEditorStub);
    editor.setText("draft text");

    await emit("input", { source: "interactive", text: "Please implement the agent list keys" });
    const first = await tools.get("subagent").execute("call-keys-1",
      { agent: "worker", prompt: "hold one", description: "hold one" }, undefined, undefined, ctx);
    const second = await tools.get("subagent").execute("call-keys-2",
      { agent: "coder", prompt: "hold two", description: "hold two" }, undefined, undefined, ctx);
    assert.equal(first.details.status, "running");
    assert.equal(second.details.status, "running");
    const firstId = first.details.spawnId;
    const secondId = second.details.spawnId;

    await waitFor(() => {
      const text = uiHarness.text(AGENT_LIST_WIDGET);
      return text.includes("worker") && text.includes("coder");
    }, 5000, "two live agents in the list widget");
    const lastAgentWidget = [...uiHarness.widgets].reverse().find((entry) => entry.name === AGENT_LIST_WIDGET)!;
    assert.equal(typeof lastAgentWidget.value, "function",
      "TUI below-editor list is a component factory, not a padded string array");
    const widgetComponent = lastAgentWidget.value(
      { terminal: { rows: 24, columns: 80 }, requestRender() {} },
      { fg: (_c: string, text: string) => text, bold: (text: string) => text });
    for (const line of widgetComponent.render(80)) {
      assert.ok(visibleWidth(line) <= 80, `widget component render(80) fits: ${JSON.stringify(line)}`);
    }

    // While the editor has focus, the hint points down and no row carries ">".
    let widgetText = uiHarness.text(AGENT_LIST_WIDGET);
    assert.match(widgetText, /^↓ to select an agent$/m);
    assert.equal(/^>/m.test(widgetText), false, "no selection marker while prompt has focus");
    assert.match(widgetText, /^  ● main$/m, "open dot stays visible while prompt has focus");

    // Down enters the list and keeps main selected; down moves to the first agent.
    editor.handleInput("\x1b[B");
    assert.equal(editor.getText(), "draft text", "half-typed text preserved while list has focus");
    widgetText = uiHarness.text(AGENT_LIST_WIDGET);
    assert.match(widgetText, /^enter to view · x stop · ctrl\+x ctrl\+k stop all · ←\/→ scripts · esc back$/m);
    assert.match(widgetText, /^> ● main$/m);
    editor.handleInput("\x1b[B");
    assert.match(uiHarness.text(AGENT_LIST_WIDGET), /^> ○ worker/m);
    editor.handleInput("\x1b[B");
    editor.handleInput("\x1b[A"); // back to first agent
    assert.match(uiHarness.text(AGENT_LIST_WIDGET), /^> ○ worker/m);

    // Enter opens the selected agent in the shared open state (item 11 hook point).
    editor.handleInput("\r");
    assert.ok(uiHarness.text(AGENT_LIST_WIDGET).includes("●"), "open marker shared in list state");
    assert.match(uiHarness.text(AGENT_LIST_WIDGET), /^> ● worker/m, "open marker moved to selected agent");

    // Escape returns to the editor without stopping agents or aborting main.
    editor.handleInput("\x1b");
    assert.equal(editor.escapes, 0, "escape in list never aborts main");
    let rows = loadIssue(project, session, "i1").spawns;
    assert.equal(rows.find((row) => row.id === firstId)?.state, "running");
    assert.equal(rows.find((row) => row.id === secondId)?.state, "running");
    widgetText = uiHarness.text(AGENT_LIST_WIDGET);
    assert.match(widgetText, /^↓ to select an agent$/m, "escape switches hint back to editor focus");
    assert.equal(/^>/m.test(widgetText), false, "selection marker disappears when editor regains focus");
    assert.match(widgetText, /^  ● worker/m, "open dot remains on the open agent");
    assert.match(widgetText, /^  ○ coder/m);

    // x stops only the selected agent through the subagent runtime API.
    editor.handleInput("\x1b[B"); // editor -> list (selection still first agent)
    editor.handleInput("x");
    await waitFor(() => {
      rows = loadIssue(project, session, "i1").spawns;
      const stopped = rows.find((row) => row.id === firstId);
      return Boolean(stopped && stopped.state !== "running")
        && uiHarness.text(AGENT_LIST_WIDGET).includes("coder")
        && !uiHarness.text(AGENT_LIST_WIDGET).includes("worker");
    }, 6000, "x stopped the selected agent only");
    rows = loadIssue(project, session, "i1").spawns;
    assert.equal(rows.find((row) => row.id === firstId)?.state, "handoff", "stopped agent marked handoff");
    assert.equal(rows.find((row) => row.id === secondId)?.state, "running", "other agent keeps running");
    await waitFor(() => uiHarness.notifications.some((message) => message === "Stopped worker: hold one"),
      2000, "single stop notice names the agent and its task");

    // ctrl+x ctrl+k stops all remaining agents in this session.
    await waitFor(() => uiHarness.text(AGENT_LIST_WIDGET).includes("coder"), 3000, "remaining agent visible");
    // Focus is in the list already unless the vanished row reset it; ensure by pressing down from editor.
    editor.handleInput("\x1b[B");
    editor.handleInput("\x18");
    assert.equal(editor.inputs.includes("\x18"), false, "ctrl+x is consumed only while the list has focus");
    editor.handleInput("\x0b");
    await waitFor(() => {
      rows = loadIssue(project, session, "i1").spawns;
      const stopped = rows.find((row) => row.id === secondId);
      return Boolean(stopped && stopped.state !== "running")
        && !uiHarness.text(AGENT_LIST_WIDGET).includes("coder");
    }, 6000, "ctrl+x ctrl+k stopped all remaining agents");
    rows = loadIssue(project, session, "i1").spawns;
    assert.equal(rows.find((row) => row.id === secondId)?.state, "handoff");
    await waitFor(() => uiHarness.notifications.some((message) => message === "Stopped coder: hold two"),
      2000, "single-agent stop-all names the stopped agent and its task");

    // Two-agent stop-all emits one aggregate line, not one Stopped line per agent.
    await waitFor(() => uiHarness.text(AGENT_LIST_WIDGET) === "", 3000, "agent list hidden when empty");
    const beforeTwoAgentStop = uiHarness.notifications.length;
    const third = await tools.get("subagent").execute("call-keys-3",
      { agent: "worker", prompt: "hold three", description: "hold three" }, undefined, undefined, ctx);
    const fourth = await tools.get("subagent").execute("call-keys-4",
      { agent: "coder", prompt: "hold four", description: "hold four" }, undefined, undefined, ctx);
    assert.equal(third.details.status, "running");
    assert.equal(fourth.details.status, "running");
    await waitFor(() => {
      const text = uiHarness.text(AGENT_LIST_WIDGET);
      return text.includes("worker") && text.includes("coder");
    }, 5000, "two live agents visible before two-agent stop-all");
    editor.handleInput("\x1b[B");
    editor.handleInput("\x18");
    editor.handleInput("\x0b");
    await waitFor(() => {
      rows = loadIssue(project, session, "i1").spawns;
      const thirdRow = rows.find((row) => row.id === third.details.spawnId);
      const fourthRow = rows.find((row) => row.id === fourth.details.spawnId);
      return Boolean(thirdRow && thirdRow.state !== "running"
        && fourthRow && fourthRow.state !== "running")
        && uiHarness.text(AGENT_LIST_WIDGET) === "";
    }, 6000, "ctrl+x ctrl+k stopped both live agents");
    await waitFor(() => uiHarness.notifications.slice(beforeTwoAgentStop)
      .some((message) => message.startsWith("Stopped ")), 2000, "two-agent stop notice emitted");
    const stoppedNotices = uiHarness.notifications.slice(beforeTwoAgentStop)
      .filter((message) => message.startsWith("Stopped "));
    assert.deepEqual(stoppedNotices, ["Stopped 2 agents: hold three, hold four"],
      "two-agent stop-all emits exactly one aggregate line and no per-agent Stopped lines");

    // List focus resets to editor when the list hides; typing keeps the preserved draft.
    editor.handleInput("!");
    assert.equal(editor.getText(), "draft text!", "typing after the list closes goes to the preserved editor text");

    await emit("session_shutdown", { reason: "quit" });
    shutdown = true;
    assert.equal(uiHarness.getFactory(), undefined, "session_shutdown restores the default editor");
    assert.equal(uiHarness.text(AGENT_LIST_WIDGET), "", "session_shutdown clears the agent list widget");
  } finally {
    if (!existsSync(release)) writeFileSync(release, "go\n");
    if (!shutdown) {
      try { await emit("session_shutdown", { reason: "test-cleanup" }); } catch { /* best-effort */ }
    }
  }
});
