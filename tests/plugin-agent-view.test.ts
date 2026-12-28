// Part 2 item 11: agent conversation overlay, shared list state, drafts, transcript, title notes.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAIN_AGENT_ID,
  buildAgentListRows,
  createAgentListState,
  renderAgentListLines,
} from "../pwf/plugin/agents-ui.ts";
import {
  AGENT_VIEW_COMMAND_HINT,
  AGENT_VIEW_KNOWN_COMMANDS,
  AgentViewComponent,
  agentDisplayInfo,
  agentOverlayMaxRows,
  agentOverlayOptions,
  agentViewSlashCommandName,
  formatAgentViewTitle,
  mainPromptNote,
  renderAgentViewHintLine,
  renderAgentViewTitleLine,
  renderTranscriptLines,
  withRetainedAgentSnapshots,
} from "../pwf/plugin/agent-view.ts";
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

const {
  applyAgentTranscriptEvent,
  createAgentTranscript,
  finalizeAgentTranscript,
  registerSubagentTool,
} = await import("../pwf/plugin/subagent.ts");
const { createIssue } = await import("../pwf/plugin/issues.ts");

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolated(t: any) {
  const keys = new Set<string>([
    "HOME", "PI_CODING_AGENT_DIR", "PATH", "WORKFORCE_SUBAGENTS_DIR",
    "PWF_TEST_RELEASE", "PWF_TEST_STARTS",
  ]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-agent-view-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  const subagents = join(root, "subagents");
  for (const directory of [home, agent, project, subagents]) mkdirSync(directory, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.WORKFORCE_SUBAGENTS_DIR = subagents;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, subagents };
}

async function waitFor(check: () => boolean, timeoutMs = 5000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function themeStub() {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    borderColor: (text: string) => text,
  };
}

function makeTui(rows = 24, columns = 80) {
  return {
    terminal: { rows, columns },
    renders: 0,
    requestRender() { this.renders += 1; },
  };
}

function assertLinesFit(lines: string[], width: number, label = "lines") {
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= width, `${label} fit ${width}: ${JSON.stringify(line)}`);
    assert.equal(line.includes("\x1b[3J"), false, `${label} never emits CSI 3J`);
  }
}

function makeComponent(overrides: any = {}) {
  const state = overrides.state ?? createAgentListState({ selectedId: "a1", openId: "a1" });
  const agents = overrides.agents ?? [
    { spawnId: "a1", agent: "coder", task: "Implement overlay", description: "Implement overlay",
      state: "running", startedAt: Date.now() - 13_000, tokens: 1000 },
    { spawnId: "a2", agent: "tester", task: "Check overlay", description: "Check overlay",
      state: "queued", startedAt: Date.now() - 4_000, tokens: 0 },
  ];
  const transcripts = overrides.transcripts ?? new Map<string, any>();
  const drafts = overrides.drafts ?? new Map<string, string>([
    ["a1", ""],
    ["a2", ""],
  ]);
  const calls = { done: [] as any[], stop: [] as string[], stopAll: 0, changes: 0 };
  const tui = overrides.tui ?? makeTui();
  const component = new AgentViewComponent({
    tui,
    theme: themeStub(),
    keybindings: { matches: () => false },
    state,
    initialAgentId: overrides.initialAgentId ?? state.openId,
    getAgents: () => (typeof overrides.getAgents === "function" ? overrides.getAgents() : agents),
    getTranscript: (id: string) => (typeof overrides.getTranscript === "function"
      ? overrides.getTranscript(id) : transcripts.get(id)),
    getDraft: (id: string) => drafts.get(id) ?? "",
    setDraft: (id: string, text: string) => {
      if (text) drafts.set(id, text);
      else drafts.delete(id);
    },
    getMainPrompt: () => (typeof overrides.getMainPrompt === "function"
      ? overrides.getMainPrompt() : overrides.pending),
    onStopAgent: (id: string) => calls.stop.push(id),
    onStopAll: () => { calls.stopAll += 1; },
    onChange: () => { calls.changes += 1; },
    done: (result: any) => calls.done.push(result),
  });
  return { component, state, agents, transcripts, drafts, calls, tui };
}

function transcriptWith(lines: string[]) {
  const transcript = createAgentTranscript({ spawnId: "a1", agent: "coder", task: "Implement overlay" });
  for (const line of lines) {
    applyAgentTranscriptEvent(transcript, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: line }] },
    });
  }
  return transcript;
}

test("overlay options, sizing, resize, and markers never go full height or show a main strip above", { concurrency: false }, () => {
  const options = agentOverlayOptions();
  assert.equal(options.overlay, true);
  assert.equal(options.overlayOptions.anchor, "top-left");
  assert.equal(options.overlayOptions.width, "100%");
  assert.equal(options.overlayOptions.maxHeight, "90%");
  assert.notEqual(options.overlayOptions.maxHeight, "100%");
  assert.equal(options.overlayOptions.margin.top, 0, "no main transcript strip above the overlay");
  assert.ok(options.overlayOptions.margin.bottom >= 1, "leaves a viewport margin row");
  assert.equal(agentOverlayMaxRows(24), 21);
  assert.ok(agentOverlayMaxRows(24) <= 23);
  assert.equal(agentOverlayMaxRows(45), 40);
  assert.ok(agentOverlayMaxRows(45) <= 44);
  assert.equal(agentDisplayInfo("a1", [{ spawnId: "a1", agent: "coder", task: "T", state: "running" }], undefined).state, "running");

  const transcript = transcriptWith(Array.from({ length: 80 }, (_, i) => `TRANSCRIPT_LINE_${i}`));
  const drafts = new Map<string, string>([["a1", ""]]);
  const harness = makeComponent({ transcripts: new Map([["a1", transcript]]), drafts, tui: makeTui(24, 80) });
  const at24 = harness.component.render(80);
  assert.ok(at24.length <= 23, "80x24 leaves viewport margin");
  assert.equal(at24.length, 21);
  assertLinesFit(at24, 80, "80x24");
  assert.match(at24[0], /Agent view · @coder · Implement overlay · running/);
  assert.ok(at24.some((line) => line.includes("main") && line.includes("○")),
    "main row stays in the shared list");
  assert.ok(at24.some((line) => /^  ● coder/.test(line)), "open agent dot stays visible while prompt has focus");
  assert.equal(at24.some((line) => /^>/.test(line)), false, "no selection marker while overlay prompt has focus");
  assert.ok(at24.some((line) => line.includes("↓ to select an agent")), "editor focus hint above list");
  assert.ok(at24.some((line) => line.includes("tester") && line.includes("○")), "all agents stay visible");
  assert.ok(at24.some((line) => line.includes("Message @coder…")), "placeholder shown");
  assert.ok(at24.some((line) => line.includes("@coder · Implement overlay")), "editor border carries task title");

  harness.component.handleInput("\x1b");
  const listFocused = harness.component.render(80);
  assert.ok(listFocused.some((line) => /> ● coder/.test(line)), "overlay list focus marks the selected row");
  assert.ok(listFocused.some((line) => line.includes(
    "enter to view · x stop · ctrl+x ctrl+k stop all · ←/→ scripts · esc back")),
    "list focus hint above overlay list");
  assertLinesFit(listFocused, 80, "overlay list focus");
  harness.component.handleInput("\x1b");

  harness.tui.terminal.rows = 45;
  harness.tui.terminal.columns = 130;
  const at45 = harness.component.render(130);
  assert.equal(at45.length, 40, "45-row terminal recomputes viewport size");
  assert.ok(at45.length <= 44);
  assertLinesFit(at45, 130, "130x45");
  harness.tui.terminal.rows = 24;
  const resizedBack = harness.component.render(80);
  assert.equal(resizedBack.length, 21, "resize back recomputes size");
  assertLinesFit(resizedBack, 80, "resize back");
  for (const [width, lines] of [[80, at24], [130, at45], [80, resizedBack]] as const) {
    const tokenRows = lines.filter((line) => line.includes("tokens"));
    assert.ok(tokenRows.length >= 2, `overlay list rows present at ${width}`);
    for (const row of tokenRows) {
      assert.ok(row.endsWith("tokens"), `overlay row tokens stay at the right edge at ${width}`);
      assert.equal(visibleWidth(row), width, `overlay row uses full render width ${width}`);
    }
    const hint = lines.at(-1)!;
    assert.match(hint, /esc back/, `overlay hint keeps esc back at ${width}`);
    assert.ok(visibleWidth(hint) <= width);
  }
  for (const width of [80, 110]) {
    const hint = renderAgentViewHintLine({ width, start: 1, end: 20, total: 100 });
    assert.match(hint, /esc back/);
    assert.ok(visibleWidth(hint) <= width);
    assert.equal(hint.trimEnd().endsWith("..."), false, `hint is not truncated at ${width}`);
  }

  const completedTranscript = transcriptWith(Array.from({ length: 4 }, (_, i) => `DONE_${i}`));
  finalizeAgentTranscript(completedTranscript, { status: "completed" });
  const retained = withRetainedAgentSnapshots(
    [{ spawnId: "a2", agent: "tester", task: "Check", state: "queued" }],
    "a1",
    () => completedTranscript,
    1_700_000_000_000,
  );
  assert.equal(retained.length, 2);
  assert.equal(retained[1].spawnId, "a1");
  assert.equal(retained[1].state, "finished");
  const rows = buildAgentListRows(retained, createAgentListState({ selectedId: "a1", openId: "a1" }));
  assert.deepEqual(rows.map((row) => [row.id, row.open]), [["main", false], ["a2", false], ["a1", true]]);
  assert.match(renderAgentListLines(retained, createAgentListState({ selectedId: "a1", openId: "a1" }), 80)[4], /finished/);

  assert.match(renderTranscriptLines(undefined, { width: 80, name: "coder", spawnId: "gone" }).join("\n"),
    /Transcript unavailable.*gone/);
  assert.match(renderTranscriptLines(createAgentTranscript({ spawnId: "a1", agent: "coder" }),
    { width: 80, name: "coder", spawnId: "a1" }).join("\n"), /Transcript empty.*waiting/);
  const completedEmpty = createAgentTranscript({ spawnId: "a1", agent: "coder" });
  finalizeAgentTranscript(completedEmpty, { status: "completed" });
  assert.match(renderTranscriptLines(completedEmpty, { width: 80, name: "coder", spawnId: "a1" }).join("\n"),
    /Transcript empty.*no recorded events/);
});

test("overlay keys share list state, switch agents, preserve drafts, close on main, and stop only in list", { concurrency: false }, () => {
  const drafts = new Map<string, string>([["a1", "draft one"], ["a2", "draft two"]]);
  const harness = makeComponent({ drafts });
  const { component, state, calls } = harness;
  let lines = component.render(80);
  assert.ok(lines.some((line) => line.includes("draft one")));
  assert.ok(lines.some((line) => /^  ● coder/.test(line)), "open dot is shown without selection marker in editor focus");
  assert.equal(lines.some((line) => /^>/.test(line)), false, "no selection marker while overlay prompt has focus");
  assert.ok(lines.some((line) => line.includes("↓ to select an agent")));

  // Escape in the overlay editor goes to the list, never closes or stops anything.
  component.handleInput("\x1b");
  lines = component.render(80);
  assert.ok(lines.some((line) => /> ● coder/.test(line)), "list focus shows selection marker");
  assert.ok(lines.some((line) => line.includes(
    "enter to view · x stop · ctrl+x ctrl+k stop all · ←/→ scripts · esc back")));
  assert.equal(calls.done.length, 0);
  assert.equal(calls.stop.length, 0);
  // Down moves to tester; Enter switches/opens tester and loads its draft.
  component.handleInput("\x1b[B");
  assert.equal(state.selectedId, "a2");
  component.handleInput("\r");
  assert.equal(state.openId, "a2");
  assert.equal(state.selectedId, "a2");
  lines = component.render(80);
  assert.match(lines[0], /@tester/);
  assert.ok(lines.some((line) => line.includes("draft two")));
  // Typing updates the tester draft only.
  component.handleInput("!");
  assert.equal(drafts.get("a2"), "draft two!");
  assert.equal(drafts.get("a1"), "draft one");

  // Escape to list, up to coder, enter switches back and keeps coder's draft.
  component.handleInput("\x1b");
  component.handleInput("\x1b[A");
  assert.equal(state.selectedId, "a1");
  component.handleInput("\r");
  assert.equal(state.openId, "a1");
  lines = component.render(80);
  assert.ok(lines.some((line) => line.includes("draft one")));
  // Up from the top row (main) returns to the overlay editor; enter on main closes to main.
  component.handleInput("\x1b");
  component.handleInput("\x1b[A"); // coder -> main
  assert.equal(state.selectedId, MAIN_AGENT_ID);
  component.handleInput("\x1b[A"); // main -> editor
  lines = component.render(80);
  assert.ok(lines.some((line) => line.includes("draft one")), "returned to overlay editor keeping draft");
  component.handleInput("\x1b");
  component.handleInput("\r"); // enter on main
  assert.equal(calls.done.at(-1)?.action, "main");
  assert.equal(state.selectedId, MAIN_AGENT_ID);
  assert.equal(state.openId, MAIN_AGENT_ID);
  assert.equal(calls.stop.length, 0, "escape/close never stops an agent");
  assert.equal(drafts.get("a1"), "draft one");
  assert.equal(drafts.get("a2"), "draft two!");

  // Stop keys act only in the list: x stops selected agent, main no-op, chord stops all.
  const second = makeComponent({ drafts: new Map([["a1", ""], ["a2", ""]]) });
  second.component.handleInput("\x1b"); // editor -> list on a1
  second.component.handleInput("x");
  assert.deepEqual(second.calls.stop, ["a1"]);
  second.component.handleInput("\x18");
  second.component.handleInput("\x0b");
  assert.equal(second.calls.stopAll, 1);
  second.component.handleInput("\x1b[A"); // a1 -> main
  assert.equal(second.state.selectedId, MAIN_AGENT_ID);
  second.component.handleInput("x");
  assert.deepEqual(second.calls.stop, ["a1"], "x on main does not stop anything");
  // Typing a printable character from the list returns to editor and keeps the character.
  second.component.handleInput("\x1b[B"); // main -> a1
  second.component.handleInput("z");
  assert.equal(second.drafts.get("a1"), "z");
  assert.ok(second.component.render(80).some((line) => line.includes("z")));
});

test("overlay title announces pending main questions/dialogs and keeps agent facts visible", { concurrency: false }, () => {
  assert.equal(mainPromptNote({ kind: "question", question: "Continue now?" }), "MAIN QUESTION: Continue now?");
  assert.equal(mainPromptNote({ kind: "select", title: "Pick one" }), "MAIN SELECT: Pick one");
  assert.equal(formatAgentViewTitle({ name: "coder", task: "Fix", state: "running" }),
    "Agent view · @coder · Fix · running");
  const pending = { kind: "question", question: "Continue now?" } as const;
  const harness = makeComponent({ pending });
  const lines = harness.component.render(80);
  assert.match(lines[0], /MAIN QUESTION: Continue now\?/);
  assert.match(lines[0], /@coder/);
  assert.match(lines[0], /Implement overlay/);
  assert.match(lines[0], /running/);
  assertLinesFit(lines, 80, "pending title");
  const narrow = renderAgentViewTitleLine({
    name: "coder", task: "A long task title that would otherwise push the note away",
    state: "running", pending: { kind: "select", title: "Pick a target from main" },
    width: 48, theme: themeStub(),
  });
  assert.match(narrow, /MAIN SELECT: Pick/);
  assert.ok(visibleWidth(narrow) <= 48);
});

test("transcript capture keeps start-to-live events, bounds memory, and renders scrollable lines", { concurrency: false }, () => {
  const transcript = createAgentTranscript({ spawnId: "a1", agent: "coder", task: "Work" });
  assert.equal(applyAgentTranscriptEvent(transcript, {
    type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "src/a.ts" },
  }), true);
  assert.equal(transcript.entries[0].kind, "tool");
  assert.equal(transcript.entries[0].status, "running");
  assert.match(transcript.entries[0].text, /read src\/a\.ts/);
  applyAgentTranscriptEvent(transcript, {
    type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hel" },
  });
  applyAgentTranscriptEvent(transcript, {
    type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "lo" },
  });
  assert.equal(transcript.entries.find((entry) => entry.kind === "assistant")?.text, "Hello");
  applyAgentTranscriptEvent(transcript, {
    type: "tool_execution_end", toolCallId: "t1", toolName: "read",
    result: { content: [{ type: "text", text: "TOOL_RESULT_ONE" }] }, isError: false,
  });
  applyAgentTranscriptEvent(transcript, {
    type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Hello world" }] },
  });
  assert.equal(transcript.entries.filter((entry) => entry.kind === "assistant").length, 1,
    "streaming text is replaced by the final authoritative message");
  assert.equal(transcript.entries.find((entry) => entry.kind === "assistant")?.text, "Hello world");
  applyAgentTranscriptEvent(transcript, {
    type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Second answer" }] },
  });
  applyAgentTranscriptEvent(transcript, {
    type: "message_end", message: { role: "user", content: "user prompt" },
  });
  assert.deepEqual(transcript.entries.map((entry) => entry.kind), ["tool", "assistant", "assistant", "user"]);
  assert.equal(transcript.entries[0].status, "done");
  assert.match(transcript.entries[0].result ?? "", /TOOL_RESULT_ONE/);

  const rendered = renderTranscriptLines(transcript, { width: 64, theme: themeStub(), name: "coder", spawnId: "a1" });
  assertLinesFit(rendered, 64, "transcript");
  const joined = rendered.join("\n");
  for (const sentinel of ["read src/a.ts", "TOOL_RESULT_ONE", "Hello world", "Second answer", "user prompt"]) {
    assert.ok(joined.includes(sentinel), `rendered transcript contains ${sentinel}`);
  }

  const bounded = createAgentTranscript({ spawnId: "bounded", agent: "coder" });
  for (let index = 0; index < 10; index += 1) {
    applyAgentTranscriptEvent(bounded, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: `BOUNDED_${index}_` + "x".repeat(80) }] },
    }, { maxEntries: 3, maxChars: 260, maxEntryChars: 120 });
  }
  assert.ok(bounded.entries.length <= 3, "bounded entry count");
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.droppedEntries > 0);
  assert.ok(bounded.entries.at(-1).text.includes("BOUNDED_9"));
  finalizeAgentTranscript(bounded, { status: "completed", childSessionId: "child-1" });
  assert.equal(bounded.complete, true);
  assert.equal(bounded.status, "completed");
  assert.equal(bounded.childSessionId, "child-1");

  const many = createAgentTranscript({ spawnId: "a1", agent: "coder", task: "Scroll" });
  for (let index = 0; index < 50; index += 1) {
    applyAgentTranscriptEvent(many, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: `SCROLL_LINE_${String(index).padStart(2, "0")}` }] },
    });
  }
  const drafts = new Map<string, string>([["a1", ""]]);
  const harness = makeComponent({
    agents: [{ spawnId: "a1", agent: "coder", task: "Scroll", state: "running", startedAt: Date.now() }],
    transcripts: new Map([["a1", many]]),
    drafts,
    tui: makeTui(24, 80),
  });
  let lines = harness.component.render(80);
  assert.ok(lines.some((line) => line.includes("SCROLL_LINE_49")), "follows live tail by default");
  assert.ok(lines.some((line) => line.includes("PgUp/PgDn scroll")));
  harness.component.handleInput("\x1b[5~");
  harness.component.handleInput("\x1b[5~");
  harness.component.handleInput("\x1b[5~");
  lines = harness.component.render(80);
  assert.ok(lines.some((line) => /SCROLL_LINE_0[4-7]/.test(line)), "PgUp scrolls to earlier events");
  const beforeType = harness.component.render(80).join("\n");
  harness.component.handleInput("a");
  assert.equal(drafts.get("a1"), "a", "typing reaches the editor, not scrolling");
  assert.ok(beforeType.includes("SCROLL_LINE_0") || beforeType.includes("SCROLL_LINE_1")
    || beforeType.includes("SCROLL_LINE_2") || beforeType.includes("SCROLL_LINE_3"),
    "scrolling keeps earlier transcript lines available");
  harness.component.handleInput("\x1b[6~");
  harness.component.handleInput("\x1b[6~");
  harness.component.handleInput("\x1b[6~");
  harness.component.handleInput("\x1b[6~");
  lines = harness.component.render(80);
  assert.ok(lines.some((line) => line.includes("SCROLL_LINE_49")), "PgDn returns to live tail");
  applyAgentTranscriptEvent(many, {
    type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "SCROLL_LINE_LIVE" }] },
  });
  lines = harness.component.render(80);
  assert.ok(lines.some((line) => line.includes("SCROLL_LINE_LIVE")), "live transcript update renders");
  assertLinesFit(lines, 80, "scrolled");
});

test("a command that a juror may not run shows as refused, not as failed", () => {
  const transcript = createAgentTranscript({ spawnId: "a1", agent: "juror", task: "Judge" });
  const result = { content: [{ type: "text", text: "Not run, command \"python3\"." }], details: { status: "refused" } };
  applyAgentTranscriptEvent(transcript, { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "python3 x.py" } });
  applyAgentTranscriptEvent(transcript, { type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result, isError: false });
  applyAgentTranscriptEvent(transcript, { type: "message_end", message: { role: "toolResult", toolCallId: "t1", ...result, isError: false } });
  const entry = transcript.entries.find((candidate) => candidate.kind === "tool")!;
  assert.equal(entry.status, "refused");
  const text = renderTranscriptLines(transcript, { width: 80, theme: themeStub(), name: "juror", spawnId: "a1" }).join("\n");
  assert.match(text, /– .*python3 x\.py/);
  assert.doesNotMatch(text, /✗|✓/);
});

test("transcript streams tool output and assistant text live, replaces with finals, and folds long results", { concurrency: false }, () => {
  const transcript = createAgentTranscript({ spawnId: "a1", agent: "coder", task: "Stream" });
  applyAgentTranscriptEvent(transcript, {
    type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "long-job" },
  });
  let cumulative = "";
  for (let index = 0; index < 20; index += 1) {
    cumulative += `STREAM_${String(index).padStart(2, "0")}\n`;
    assert.equal(applyAgentTranscriptEvent(transcript, {
      type: "tool_execution_update", toolCallId: "t1", toolName: "bash", args: { command: "long-job" },
      partialResult: { content: [{ type: "text", text: cumulative }], details: {} },
    }), true);
  }
  const toolEntry = transcript.entries.find((entry) => entry.kind === "tool")!;
  assert.equal(toolEntry.status, "running");
  assert.match(toolEntry.partialResult ?? "", /STREAM_19/);
  assert.match(toolEntry.result ?? "", /STREAM_19/);
  let rendered = renderTranscriptLines(transcript, { width: 80, theme: themeStub(), name: "coder", spawnId: "a1" });
  let joined = rendered.join("\n");
  assert.match(joined, /STREAM_19/, "latest streaming tool output is visible");
  assert.match(joined, /STREAM_10/, "last ten streaming lines are kept");
  assert.equal(joined.includes("STREAM_00"), false, "older streaming lines fall off the tail");
  assertLinesFit(rendered, 80, "streaming tool output");

  const finalTool = Array.from({ length: 40 }, (_, index) =>
    `FINAL_${String(index).padStart(2, "0")}`).join("\n");
  applyAgentTranscriptEvent(transcript, {
    type: "tool_execution_end", toolCallId: "t1", toolName: "bash",
    result: { content: [{ type: "text", text: finalTool }] }, isError: false,
  });
  assert.equal(toolEntry.status, "done");
  assert.equal(toolEntry.partialResult, undefined, "final tool result replaces streaming output");
  assert.match(toolEntry.result ?? "", /FINAL_00/);
  assert.match(toolEntry.result ?? "", /FINAL_39/);
  rendered = renderTranscriptLines(transcript, { width: 80, theme: themeStub(), name: "coder", spawnId: "a1" });
  joined = rendered.join("\n");
  assert.match(joined, /FINAL_00/);
  assert.match(joined, /FINAL_39/);
  assert.match(joined, /30 more lines omitted \(folded\)/);
  assert.equal(joined.includes("FINAL_20"), false, "middle of long final result is folded");
  assert.equal(joined.includes("STREAM_"), false, "old streaming output is gone after completion");
  assertLinesFit(rendered, 80, "folded tool result");

  const partialAssistant = Array.from({ length: 15 }, (_, index) =>
    `PARTIAL_${String(index).padStart(2, "0")}`).join("\n");
  applyAgentTranscriptEvent(transcript, {
    type: "message_update", assistantMessageEvent: { type: "text_delta", delta: partialAssistant },
  });
  const streamingEntry = transcript.entries.find((entry) => entry.kind === "assistant")!;
  assert.equal(streamingEntry.status, "running");
  rendered = renderTranscriptLines(transcript, { width: 80, theme: themeStub(), name: "coder", spawnId: "a1" });
  joined = rendered.join("\n");
  assert.match(joined, /PARTIAL_14/, "assistant partial text renders while streaming");
  assert.match(joined, /PARTIAL_05/);
  assert.equal(joined.includes("PARTIAL_00"), false, "streaming assistant text keeps the recent tail");

  const finalAssistant = Array.from({ length: 30 }, (_, index) =>
    `ANSWER_${String(index).padStart(2, "0")}`).join("\n");
  applyAgentTranscriptEvent(transcript, {
    type: "message_end", message: { role: "assistant", content: [{ type: "text", text: finalAssistant }] },
  });
  const assistants = transcript.entries.filter((entry) => entry.kind === "assistant");
  assert.equal(assistants.length, 1, "final assistant message replaces the streaming entry");
  assert.equal(assistants[0].status, "done");
  assert.equal(assistants[0].text, finalAssistant);
  rendered = renderTranscriptLines(transcript, { width: 80, theme: themeStub(), name: "coder", spawnId: "a1" });
  joined = rendered.join("\n");
  assert.match(joined, /ANSWER_00/);
  assert.match(joined, /ANSWER_29/);
  assert.match(joined, /20 more lines omitted \(folded\)/);
  assert.equal(joined.includes("ANSWER_15"), false, "long final assistant message is folded");
  assert.equal(joined.includes("PARTIAL_"), false, "streaming assistant text is replaced by the final");
  assertLinesFit(rendered, 80, "folded assistant final");
});

async function createRuntimeHost(project: string, session: string) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendMessage(message: any) { messages.push(message); },
  };
  const runtime = registerSubagentTool(pi);
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc",
    model: { provider: "stub", id: "model" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  return { pi, runtime, ctx, tools, messages, handlers };
}

test("subagent tool renderers fit the supplied terminal width", { concurrency: false }, async () => {
  const { renderSubagentCall, renderSubagentResult } = await import("../pwf/plugin/subagent.ts");
  const result = {
    content: [{ type: "text", text: "Subagent coder started in background as wf-1234567890-abcdef (status: running; it may wait for a slot first). Do not poll this agent." }],
    details: { status: "running", agent: "coder", spawnId: "wf-1234567890-abcdef" },
  };
  for (const width of [60, 80]) {
    const call = renderSubagentCall({ agent: "coder", description: "x".repeat(140), prompt: "p".repeat(140) }, themeStub());
    const rendered = [...call.render(width), ...renderSubagentResult(result, {}, themeStub()).render(width)];
    for (const line of rendered) {
      assert.ok(visibleWidth(line) <= width, `subagent renderer fits ${width}: ${JSON.stringify(line)}`);
    }
  }
});

test("runtime captures agent transcript from start to live, retains it after finish, and keeps slot release", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  const agentsDir = join(agent, "workforce", "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, "worker.md"),
    "---\nname: worker\ndescription: transcript test\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");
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
    "const start = () => {",
    "  if (started) return;",
    "  started = true;",
    "  emit({ type: 'session', id: 'child-transcript' });",
    "  emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/start.ts' } });",
    "  emit({ type: 'message_update', usage: { totalTokens: 12 }, assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' } });",
    "  emit({ type: 'message_update', usage: { totalTokens: 20 }, assistantMessageEvent: { type: 'text_delta', delta: 'world' } });",
    "  const wait = () => {",
    "    if (fs.existsSync(process.env.PWF_TEST_RELEASE)) {",
    "      emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', result: { content: [{ type: 'text', text: 'TOOL_RESULT_OK' }] }, isError: false });",
    "      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello world' }], usage: { totalTokens: 20 } } });",
    "      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'FINAL_TRANSCRIPT_LINE' }] } });",
    "      emit({ type: 'agent_settled', aborted: false });",
    "      if (mode === 'rpc') { process.stdin.pause(); process.stdin.destroy(); }",
    "    } else setTimeout(wait, 20);",
    "  };",
    "  wait();",
    "};",
    "if (mode === 'rpc') {",
    "  let buffer = '';",
    "  let prompted = false;",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    "    buffer += chunk;",
    "    let index;",
    "    while ((index = buffer.indexOf('\\n')) >= 0) {",
    "      const line = buffer.slice(0, index);",
    "      buffer = buffer.slice(index + 1);",
    "      if (!line.trim()) continue;",
    "      let record; try { record = JSON.parse(line); } catch { continue; }",
    "      if (record.type === 'prompt' && !prompted) { prompted = true; start(); }",
    "    }",
    "  });",
    "} else { start(); }",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = fakeBin + ":" + (process.env.PATH || "");
  createIssue(project, "session-transcript", "Capture transcript");
  const host = await createRuntimeHost(project, "session-transcript");
  const started = await host.tools.get("subagent").execute("call-transcript",
    { agent: "worker", prompt: "hold", description: "transcript child" },
    undefined, undefined, host.ctx);
  assert.equal(started.details.status, "running");
  const spawnId = started.details.spawnId;
  await waitFor(() => {
    const transcript = host.runtime.agentTranscript(spawnId);
    return Boolean(transcript && transcript.entries.length >= 2
      && transcript.entries.some((entry) => entry.kind === "assistant" && entry.text === "Hello world"));
  }, 4000, "live transcript from start");
  const live = host.runtime.agentTranscript(spawnId)!;
  assert.equal(live.complete, false);
  assert.equal(live.agent, "worker");
  assert.match(live.entries[0].text, /read src\/start\.ts/);
  assert.equal(live.tokens, 20);
  assert.ok(host.runtime.agentTranscripts().some((entry) => entry.spawnId === spawnId));

  writeFileSync(release, "go\n");
  await waitFor(() => host.messages.length === 1, 6000, "transcript child result");
  await waitFor(() => host.runtime.liveAgents().length === 0, 4000, "slot/live agent released");
  const final = host.runtime.agentTranscript(spawnId)!;
  assert.equal(final.complete, true);
  assert.equal(final.status, "completed");
  assert.equal(final.childSessionId, "child-transcript");
  const texts = final.entries.map((entry) => `${entry.text}\n${entry.result ?? ""}`).join("\n");
  for (const sentinel of ["read src/start.ts", "TOOL_RESULT_OK", "Hello world", "FINAL_TRANSCRIPT_LINE"]) {
    assert.ok(texts.includes(sentinel), `final transcript keeps ${sentinel}`);
  }
  // Slot release and spawn cleanup stay intact.
  const row = JSON.parse(readFileSync(join(project, ".pi", "workforce", "issues",
    "session-transcript.i1.json"), "utf8")).spawns.find((spawn: any) => spawn.id === spawnId);
  assert.equal(row?.state, "returned");
  await host.handlers.get("session_shutdown")?.[0]?.({}, host.ctx);
});

function makeUiHarness(initialFactory?: any) {
  let factory = initialFactory;
  const widgets: Array<{ name: string; value: any; options?: any }> = [];
  const statuses: Array<{ name: string; value: any }> = [];
  const notifications: string[] = [];
  const customCalls: Array<{ factory: any; options: any }> = [];
  let customComponent: any;
  let customTui: any;
  let customDone: ((value: any) => void) | undefined;
  let customResolve: ((value: any) => void) | undefined;
  let customPromise: Promise<any> | undefined;
  let rendered = 0;
  const ui: any = {
    notify(message: string) { notifications.push(message); },
    setWidget(name: string, value: any, options?: any) { widgets.push({ name, value, options }); },
    setStatus(name: string, value: any) { statuses.push({ name, value }); },
    setEditorComponent(next: any) { factory = next; },
    getEditorComponent() { return factory; },
    select: async () => undefined,
    input: async () => undefined,
    custom(componentFactory: any, options: any) {
      customCalls.push({ factory: componentFactory, options });
      customPromise = new Promise((resolve, reject) => {
        customResolve = resolve;
        try {
          const tui = { terminal: { rows: 24, columns: 80 }, requestRender() { rendered += 1; } };
          const done = (value: any) => {
            const finish = () => resolve(value);
            if (customResolve === finish) customResolve = undefined;
            try { resolve(value); } catch { /* settled */ }
          };
          customTui = tui;
          customDone = done;
          customComponent = componentFactory(tui, themeStub(), { matches: () => false }, done);
        } catch (error) { reject(error); }
      });
      return customPromise;
    },
  };
  const renderWidget = (name: string, width = 80): string[] | undefined => {
    let value: any;
    for (let index = widgets.length - 1; index >= 0; index--) {
      if (widgets[index].name === name) { value = widgets[index].value; break; }
    }
    if (typeof value === "function") {
      const component = value({ terminal: { rows: 24, columns: width }, requestRender() {} }, themeStub());
      return component?.render?.(width) ?? [];
    }
    if (Array.isArray(value)) return value;
    return undefined;
  };
  const text = (name: string, width = 80) => renderWidget(name, width)?.join("\n") ?? "";
  return {
    ui, widgets, statuses, notifications, customCalls, text, renderWidget,
    getFactory: () => factory,
    getCustom: () => ({ component: customComponent, tui: customTui, promise: customPromise, done: customDone }),
    getRendered: () => rendered,
  };
}

test("index opens overlay from list, shares list/drafts, announces main questions, returns to main list, and preserves main editor draft", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  const agentsDir = join(agent, "workforce", "agents");
  mkdirSync(agentsDir, { recursive: true });
  for (const name of ["worker", "coder"]) {
    writeFileSync(join(agentsDir, `${name}.md`),
      `---\nname: ${name}\ndescription: agent view test\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n`);
  }
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-agents"), join(bin, "wf-agents"));
  chmodSync(join(bin, "wf-agents"), 0o755);
  process.env.PI_WORKFORCE_SUBAGENTS = "2";
  process.env.PI_WORKFORCE_FINISHED_TTL_MS = "0";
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
    "  emit({ type: 'session', id: 'child-view-' + process.pid });",
    "  emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/view.ts' } });",
    "  emit({ type: 'tool_execution_update', toolCallId: 't1', toolName: 'read', partialResult: { content: [{ type: 'text', text: 'LIVE_OUTPUT_' + prompt }] } });",
    "  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'LIVE_' + prompt } });",
    "  const wait = () => {",
    "    if (fs.existsSync(process.env.PWF_TEST_RELEASE)) {",
    "      emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', result: { content: [{ type: 'text', text: 'VIEW_RESULT' }] }, isError: false });",
    "      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'LIVE_' + prompt }] } });",
    "      emit({ type: 'agent_settled', aborted: false });",
    "      if (mode === 'rpc') { process.stdin.pause(); process.stdin.destroy(); }",
    "    } else setTimeout(wait, 20);",
    "  };",
    "  wait();",
    "};",
    "if (mode === 'rpc') {",
    "  let buffer = '';",
    "  let prompted = false;",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    "    buffer += chunk;",
    "    let index;",
    "    while ((index = buffer.indexOf('\\n')) >= 0) {",
    "      const line = buffer.slice(0, index);",
    "      buffer = buffer.slice(index + 1);",
    "      if (!line.trim()) continue;",
    "      let record; try { record = JSON.parse(line); } catch { continue; }",
    "      if (record.type === 'prompt' && !prompted) { prompted = true; start(String(record.message ?? '')); }",
    "    }",
    "  });",
    "} else { start(args[args.length - 1] || ''); }",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = fakeBin + ":" + (process.env.PATH || "");

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const uiHarness = makeUiHarness(undefined);
  const session = "ses-agent-view-index";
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
    const mainEditor: any = uiHarness.getFactory()(
      { terminal: { rows: 24, columns: 80 }, requestRender() {} },
      themeStub(), { matches: () => false });
    assert.ok(mainEditor instanceof (globalThis as any).__pwfCustomEditorStub);
    mainEditor.setText("main draft text");

    await emit("input", { source: "interactive", text: "Please implement agent view" });
    const first = await tools.get("subagent").execute("call-view-1",
      { agent: "worker", prompt: "one", description: "worker task" }, undefined, undefined, ctx);
    const second = await tools.get("subagent").execute("call-view-2",
      { agent: "coder", prompt: "two", description: "coder task" }, undefined, undefined, ctx);
    assert.equal(first.details.status, "running");
    assert.equal(second.details.status, "running");
    const firstId = first.details.spawnId;
    const secondId = second.details.spawnId;
    await waitFor(() => {
      const text = uiHarness.text("workforce-agents");
      return text.includes("worker") && text.includes("coder");
    }, 5000, "live agents visible in main list");
    await waitFor(() => {
      const list = uiHarness.text("workforce-agents");
      return /worker\s+worker task\s+\d+s/.test(list) && /coder\s+coder task\s+\d+s/.test(list);
    }, 4000, "agent descriptions in list");
    const normalWidgetLines = uiHarness.renderWidget("workforce-agents", 80)!;
    assert.ok(normalWidgetLines?.some((line) => line.includes("worker")),
      "normal below-editor list renders rows before the overlay opens");

    // Down enters main list, down selects worker, Enter opens the overlay.
    mainEditor.handleInput("\x1b[B");
    mainEditor.handleInput("\x1b[B");
    mainEditor.handleInput("\r");
    assert.equal(uiHarness.customCalls.length, 1, "overlay opened");
    assert.equal(uiHarness.customCalls[0].options.overlay, true);
    assert.equal(uiHarness.customCalls[0].options.overlayOptions.maxHeight, "90%");
    assert.equal(uiHarness.customCalls[0].options.overlayOptions.margin.top, 0);
    const custom = uiHarness.getCustom();
    const component: AgentViewComponent = custom.component;
    assert.ok(component instanceof AgentViewComponent);
    const hiddenWidget = [...uiHarness.widgets].reverse()
      .find((entry) => entry.name === "workforce-agents");
    assert.notEqual(hiddenWidget?.value, undefined,
      "below-editor agent list stays mounted under the overlay so regular scrollback is not cleared");
    assert.equal(typeof hiddenWidget?.value, "function",
      "overlay keeps the dynamic below-editor widget mounted instead of unsetting it");
    for (const width of [80, 110]) {
      const hiddenLines = uiHarness.renderWidget("workforce-agents", width)!;
      assert.equal(hiddenLines.length, normalWidgetLines.length,
        `mounted widget keeps the same line height while overlay is open at ${width}`);
      assert.ok(hiddenLines.every((line) => line.trim() === ""),
        `hidden list renders only blank lines at ${width}: ${JSON.stringify(hiddenLines)}`);
      assert.equal(hiddenLines.join("\n").includes("○"), false, "hidden list has no ○ markers");
      assert.equal(hiddenLines.join("\n").includes("●"), false, "hidden list has no ● markers");
      assert.equal(hiddenLines.join("\n").includes(">"), false, "hidden list has no selection marker");
    }
    let lines = component.render(80);
    assertLinesFit(lines, 80, "opened overlay");
    assert.ok(lines.length <= 23);
    assert.match(lines[0], /@worker/);
    assert.ok(lines.some((line) => line.includes("worker task")));
    assert.ok(lines.some((line) => /^  ● worker/.test(line)),
      "shared state marks open agent with dot while overlay prompt has focus");
    assert.equal(lines.some((line) => /^>/.test(line)), false,
      "overlay prompt focus hides the selection marker");
    assert.ok(lines.some((line) => line.includes("↓ to select an agent")),
      "overlay prompt focus hint is above the list");
    assert.ok(lines.some((line) => line.includes("coder")), "other agent stays in shared list");
    assert.ok(lines.some((line) => line.includes("Message @worker…")));
    await waitFor(() => {
      const rendered = component.render(80);
      return rendered.some((line) => line.includes("read src/view.ts") || line.includes("LIVE_one"));
    }, 4000, "transcript from agent start/live is rendered");
    lines = component.render(80);
    assert.equal(mainEditor.getText(), "main draft text", "main draft untouched while overlay open");

    // Type a per-agent draft, Escape goes to list, switch to coder and type its draft.
    component.handleInput("o");
    component.handleInput("v");
    component.handleInput("\x1b");
    assert.equal(uiHarness.customCalls.length, 1, "escape does not close overlay");
    lines = component.render(80);
    assert.ok(lines.some((line) => /> ● worker/.test(line)), "overlay list focus marks the selected worker");
    assert.ok(lines.some((line) => line.includes(
      "enter to view · x stop · ctrl+x ctrl+k stop all · ←/→ scripts · esc back")));
    component.handleInput("\x1b[B"); // worker -> coder
    component.handleInput("\r"); // switch/open coder
    lines = component.render(80);
    assert.match(lines[0], /@coder/);
    assert.ok(lines.some((line) => line.includes("Message @coder…")));
    component.handleInput("c");
    // Live transcript update for the open agent appears while overlay is open.
    await waitFor(() => component.render(80).some((line) => line.includes("LIVE_two"))
      && component.render(80).some((line) => line.includes("LIVE_OUTPUT_two")),
      4000, "live transcript lines and streaming tool output for open agent");
    lines = component.render(80);
    assert.ok(lines.some((line) => line.includes("LIVE_two")), "live transcript lines visible");
    assert.ok(lines.some((line) => line.includes("LIVE_OUTPUT_two")), "live tool output visible while running");
    assert.ok(lines.at(-1)?.includes("esc back"), "overlay hint keeps esc back at 80 columns");
    // Main widgets still update underneath, while the below-editor agent copy stays hidden.
    const widgetsBefore = uiHarness.widgets.length;
    await emit("tool_execution_end", {
      toolCallId: "main-output", toolName: "read", isError: false, result: "ok", durationMs: 1,
    });
    assert.ok(uiHarness.widgets.length >= widgetsBefore, "main UI refresh continues under overlay");
    const hiddenUnderOverlay = [...uiHarness.widgets].reverse()
      .find((entry) => entry.name === "workforce-agents");
    assert.notEqual(hiddenUnderOverlay?.value, undefined,
      "below-editor agent list stays mounted while overlay is open");
    const hiddenRefreshLines = uiHarness.renderWidget("workforce-agents", 80)!;
    assert.equal(hiddenRefreshLines.length, normalWidgetLines.length,
      "widget refresh under overlay still keeps the list height");
    assert.ok(hiddenRefreshLines.every((line) => line.trim() === ""),
      "widget refresh under overlay still renders blank lines only");

    // Main question/dialog while overlay open is announced in the title line.
    await emit("ui_prompt_start", { kind: "select", title: "Pick a target" });
    lines = component.render(80);
    assert.match(lines[0], /MAIN SELECT: Pick a target/);
    assert.match(lines[0], /@coder/);
    await emit("ui_prompt_end", { kind: "select" });
    lines = component.render(80);
    assert.equal(lines[0].includes("MAIN SELECT"), false);

    let resolveSelect: ((value: any) => void) | undefined;
    const originalSelect = ctx.ui.select;
    ctx.ui.select = () => new Promise((resolve) => { resolveSelect = resolve; });
    const pendingQuestion = tools.get("question").execute("call-question",
      { question: "Proceed now?", options: ["Yes", "No"] }, undefined, undefined, ctx);
    await waitFor(() => Boolean(resolveSelect), 2000, "question dialog pending");
    lines = component.render(80);
    assert.match(lines[0], /MAIN QUESTION: Proceed now\?/);
    resolveSelect!("Yes");
    const questionResult = await pendingQuestion;
    assert.equal(questionResult.details.status, "OK");
    lines = component.render(80);
    assert.equal(lines[0].includes("MAIN QUESTION"), false);
    ctx.ui.select = originalSelect;
    assert.equal(uiHarness.customCalls.length, 1, "question dialog keeps overlay open");

    // Switch back to worker: its draft survived.
    component.handleInput("\x1b"); // editor -> list
    component.handleInput("\x1b[A"); // coder -> worker
    component.handleInput("\r");
    assert.match(component.render(80)[0], /@worker/);
    assert.ok(component.render(80).some((line) => line.includes("ov")), "worker draft preserved through switch");

    // Select main and Enter closes the overlay, leaves focus in list on main.
    component.handleInput("\x1b"); // editor -> list
    component.handleInput("\x1b[A"); // worker -> main
    component.handleInput("\r");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(uiHarness.customCalls.length, 1);
    assert.match(uiHarness.text("workforce-agents"), /^> ● main$/m, "focus in list on main after close");
    const restoredWidget = [...uiHarness.widgets].reverse()
      .find((entry) => entry.name === "workforce-agents");
    assert.notEqual(restoredWidget?.value, undefined, "closing the overlay restores the below-editor list widget");
    const restoredLines = uiHarness.renderWidget("workforce-agents", 80)!;
    assert.ok(restoredLines.some((line) => /> ● main/.test(line)),
      "closing the overlay resumes normal list rendering with markers");
    assert.ok(restoredLines.some((line) => line.includes("worker")),
      "closing the overlay resumes normal list rendering with agent rows");
    assert.equal(restoredLines.join("\n").includes("○"), true,
      "non-open rows show their normal ○ marker after close");
    assert.equal(mainEditor.getText(), "main draft text", "main draft preserved after close");
    // Up from main row returns to main editor with draft intact.
    mainEditor.handleInput("\x1b[A");
    mainEditor.handleInput("!");
    assert.equal(mainEditor.getText(), "main draft text!");
    // Reopen worker from the main list: its draft still there.
    mainEditor.handleInput("\x1b[B"); // editor -> list on main
    mainEditor.handleInput("\x1b[B"); // main -> worker
    mainEditor.handleInput("\r");
    assert.equal(uiHarness.customCalls.length, 2, "overlay reopens");
    const reopened = uiHarness.getCustom().component;
    assert.ok(reopened.render(80).some((line) => line.includes("ov")), "agent draft preserved through close/reopen");
    assert.equal(reopened.render(80)[0].includes("@worker"), true);

    // Escape in overlay view never stops an agent.
    reopened.handleInput("\x1b");
    reopened.handleInput("\x1b");
    const spawns = JSON.parse(readFileSync(join(project, ".pi", "workforce", "issues",
      `${session}.i1.json`), "utf8")).spawns;
    assert.equal(spawns.find((row: any) => row.id === firstId)?.state, "running");
    assert.equal(spawns.find((row: any) => row.id === secondId)?.state, "running");

    // Finished agent view remains open with its final transcript.
    writeFileSync(release, "go\n");
    await waitFor(() => reopened.render(80).some((line) => line.includes("VIEW_RESULT"))
      && /finished/.test(reopened.render(80)[0]), 6000, "finished overlay keeps final transcript");
    reopened.handleInput("\x1b"); // editor -> list
    // Step onto main explicitly: another live or finished agent row can sit between
    // main and the open worker, so one Up does not always reach main.
    for (let step = 0; step < 8; step++) {
      if (reopened.render(80).some((line) => /^> [●○] main\b/.test(line))) break;
      reopened.handleInput("\x1b[A");
    }
    assert.ok(reopened.render(80).some((line) => /^> [●○] main\b/.test(line)),
      "list selection reaches main before closing");
    reopened.handleInput("\r"); // close to main
    await waitFor(() => reopened.disposed, 2000, "overlay closes to main");
    await waitFor(() => uiHarness.text("workforce-agents") === "", 3000,
      "main list clears after closing finished overlay without live agents");
    const clearedWidget = [...uiHarness.widgets].reverse()
      .find((entry) => entry.name === "workforce-agents");
    assert.equal(clearedWidget?.value, undefined,
      "main list widget is removed after the last agent ends");
    await emit("session_shutdown", { reason: "tests-done" });
    shutdown = true;
  } finally {
    if (!existsSync(release)) writeFileSync(release, "go\n");
    if (!shutdown) {
      try { await emit("session_shutdown", { reason: "test-cleanup" }); } catch { /* best effort */ }
    }
  }
});

test("12b slash commands in an agent view are refused and kept in the draft while paths are sent", { concurrency: false }, async () => {
  assert.equal(AGENT_VIEW_COMMAND_HINT,
    "Commands work in main only. esc, then main, to go back.");
  assert.ok(AGENT_VIEW_KNOWN_COMMANDS.has("help"));
  assert.ok(AGENT_VIEW_KNOWN_COMMANDS.has("new"));
  assert.ok(AGENT_VIEW_KNOWN_COMMANDS.has("workforce"));
  assert.ok(AGENT_VIEW_KNOWN_COMMANDS.has("subagent-stop"));
  assert.ok(AGENT_VIEW_KNOWN_COMMANDS.has("handoff"));
  assert.equal(agentViewSlashCommandName("/help"), "help");
  assert.equal(agentViewSlashCommandName("/new"), "new");
  assert.equal(agentViewSlashCommandName("/skill:handoff"), "skill:handoff");
  assert.equal(agentViewSlashCommandName("/home/user/file"), undefined,
    "a path first word is not a known command");
  assert.equal(agentViewSlashCommandName("/tmp/notes.txt"), undefined);
  assert.equal(agentViewSlashCommandName("/unknown"), undefined);
  assert.equal(agentViewSlashCommandName("check /help"), undefined,
    "only the first word can be a command");

  const state = createAgentListState({ selectedId: "a1", openId: "a1" });
  const agents = [{ spawnId: "a1", agent: "coder", task: "Implement", description: "Implement",
    state: "running", startedAt: Date.now(), tokens: 10 }];
  const drafts = new Map<string, string>([["a1", ""]]);
  const transcript = createAgentTranscript({ spawnId: "a1", agent: "coder", task: "Implement" });
  const calls: Array<{ id: string; text: string }> = [];
  const component = new AgentViewComponent({
    tui: { terminal: { rows: 24, columns: 80 }, requestRender() {} },
    theme: themeStub(), keybindings: { matches: () => false },
    state, initialAgentId: "a1",
    getAgents: () => agents,
    getTranscript: () => transcript,
    getDraft: (id: string) => drafts.get(id) ?? "",
    setDraft: (id: string, text: string) => { if (text) drafts.set(id, text); else drafts.delete(id); },
    onSendMessage: async (id: string, text: string) => {
      calls.push({ id, text });
      return { ok: true };
    },
    getMainPrompt: () => undefined,
    onStopAgent: () => {}, onStopAll: () => {}, onChange: () => {}, done: () => {},
  });
  const typeSubmit = async (text: string) => {
    component.handleInput("\x15");
    for (const char of text) component.handleInput(char);
    assert.equal(drafts.get("a1"), text);
    component.handleInput("\r");
    await Promise.resolve();
    await Promise.resolve();
  };
  await typeSubmit("/help");
  assert.equal(calls.length, 0, "/help is not sent to the child");
  assert.equal(drafts.get("a1"), "/help", "/help stays in the editor draft");
  let lines = component.render(80);
  assert.equal(lines.filter((line) => line.includes(AGENT_VIEW_COMMAND_HINT)).length, 1,
    "one short hint line");
  assert.ok(lines.some((line) => line.trim() === AGENT_VIEW_COMMAND_HINT));
  assert.ok(lines.some((line) => line.includes("/help")), "command text visible in editor");

  await typeSubmit("/new");
  assert.equal(calls.length, 0, "/new is not sent to the child");
  assert.equal(drafts.get("a1"), "/new", "/new stays in the editor draft");
  lines = component.render(80);
  assert.equal(lines.filter((line) => line.includes(AGENT_VIEW_COMMAND_HINT)).length, 1);

  await typeSubmit("/home/user/file");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, [{ id: "a1", text: "/home/user/file" }],
    "a path message is still sent");
  assert.equal(drafts.get("a1"), undefined, "draft cleared after the path message is sent");
  assert.equal(component.render(80).some((line) => line.includes(AGENT_VIEW_COMMAND_HINT)), false);
});
