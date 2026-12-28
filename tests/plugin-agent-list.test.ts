// Part 2 item 9: shared agent list model, rendering, token tracking, below-editor wiring.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_LIST_HINT_EDITOR, AGENT_LIST_HINT_LIST, AGENT_LIST_WIDGET, MAIN_AGENT_ID,
  buildAgentListRows, createAgentListState, createAgentListWidgetComponent, formatAgentElapsed,
  formatAgentTokens, formatStoppedAgentLine, formatStoppedAgentsLine, formatTokenCount, renderAgentListLines,
  renderAgentListRow, syncAgentListState,
} from "../pwf/plugin/agents-ui.ts";
import {
  firstPromptSentence, normalizeAgentDescription, shortAgentDescription,
} from "../pwf/plugin/worklist.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

function visibleLineWidth(line: string): number {
  const plain = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-_]/g, "");
  let width = 0;
  for (const char of Array.from(plain)) {
    const cp = char.codePointAt(0)!;
    if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) continue;
    if (cp >= 0x300 && cp <= 0x36f) continue;
    if ((cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
    const wide = cp >= 0x1100 && (
      cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
    );
    width += wide ? 2 : 1;
  }
  return width;
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolated(t: any) {
  const keys = new Set<string>(["HOME", "PI_CODING_AGENT_DIR", "PATH", "WORKFORCE_SUBAGENTS_DIR", "PWF_TEST_RELEASE"]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-agent-list-"));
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

test("agent list is hidden with no agents and puts main first with selection/open markers", { concurrency: false }, () => {
  assert.deepEqual(renderAgentListLines([], undefined, 80), []);
  assert.deepEqual(renderAgentListLines(undefined, undefined, 80), []);
  assert.deepEqual(buildAgentListRows([], createAgentListState()), []);
  assert.equal(MAIN_AGENT_ID, "main");

  const now = 1_700_000_000_000;
  const agents = [
    { spawnId: "a1", agent: "coder", task: "Implement feature X", description: "Implement feature X",
      state: "running" as const, startedAt: now - 815_000, latestTool: "read src/app.ts", tokens: 175_300 },
    { spawnId: "a2", agent: "tester", task: "Run the test suite", state: "queued" as const,
      startedAt: now - 45_000, tokens: 0 },
    { spawnId: "a3", agent: "writer", task: "Wait for the heavy slot", state: "waiting-heavy" as const,
      startedAt: now - 4_000, latestTool: "bash npm test", tokens: 193_200 },
    { spawnId: "a4", agent: "researcher", task: "Read notes", state: "running" as const,
      startedAt: now - 3_000 },
  ];
  const lines = renderAgentListLines(agents, createAgentListState(), 120, now, { focused: true });
  assert.equal(lines.length, 7);
  assert.equal(lines[0], "[Agents 4] · Scripts 0");
  assert.equal(lines[1], AGENT_LIST_HINT_LIST);
  assert.equal(lines[2], "> ● main");
  assert.match(lines[3], /^  ○ coder  Implement feature X\s+13m 35s · ↓ 175\.3k tokens$/);
  assert.match(lines[4], /^  ○ tester  Run the test suite  queued\s+45s · ↓ 0 tokens$/);
  assert.match(lines[5], /^  ○ writer  Wait for the heavy slot  waiting for the heavy queue\s+4s · ↓ 193\.2k tokens$/);
  assert.match(lines[6], /^  ○ researcher  Read notes\s+3s · ↓ — tokens$/);

  const selected = createAgentListState({ selectedId: "a2", openId: "a1" });
  const selectedLines = renderAgentListLines(agents, selected, 120, now, { focused: true });
  assert.equal(selectedLines[1], AGENT_LIST_HINT_LIST);
  assert.equal(selectedLines[2], "  ○ main");
  assert.ok(selectedLines[3].startsWith("  ● coder"));
  assert.ok(selectedLines[4].startsWith("> ○ tester"));
  const rows = buildAgentListRows(agents, selected, now);
  assert.deepEqual(rows.map((row) => [row.kind, row.name, row.selected, row.open]), [
    ["main", "main", false, false],
    ["agent", "coder", false, true],
    ["agent", "tester", true, false],
    ["agent", "writer", false, false],
    ["agent", "researcher", false, false],
  ]);

  const synced = createAgentListState({ selectedId: "gone", openId: "also-gone" });
  syncAgentListState(synced, agents);
  assert.equal(synced.selectedId, MAIN_AGENT_ID);
  assert.equal(synced.openId, MAIN_AGENT_ID);
});

test("elapsed and token formatting stay compact and explicit when usage is absent", { concurrency: false }, () => {
  assert.equal(formatAgentElapsed(0), "0s");
  assert.equal(formatAgentElapsed(45), "45s");
  assert.equal(formatAgentElapsed(815), "13m 35s");
  assert.equal(formatAgentElapsed(3720), "1h 2m");
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(999), "999");
  assert.equal(formatTokenCount(1000), "1k");
  assert.equal(formatTokenCount(1500), "1.5k");
  assert.equal(formatTokenCount(175_300), "175.3k");
  assert.equal(formatTokenCount(193_200), "193.2k");
  assert.equal(formatTokenCount(1_000_000), "1M");
  assert.equal(formatAgentTokens(0), "↓ 0 tokens");
  assert.equal(formatAgentTokens(175_300), "↓ 175.3k tokens");
  assert.equal(formatAgentTokens(undefined), "↓ — tokens");
  assert.equal(formatAgentTokens(null), "↓ — tokens");
});

test("agent list rows fit narrow and 80-column terminals including ANSI and wide characters", { concurrency: false }, () => {
  const now = 1_700_000_000_000;
  const longName = "agent-" + "n".repeat(80);
  const longTask = "task " + "t".repeat(220);
  const longTool = "bash " + "x".repeat(120) + " TOOL_TAIL_SENTINEL";
  const agents = [
    { spawnId: "a1", agent: longName, task: longTask, state: "running" as const,
      startedAt: now - 815_000, latestTool: longTool, tokens: 175_300 },
    { spawnId: "a2", agent: "coder", task: "short task", state: "running" as const,
      startedAt: now - 3_000, latestTool: "\x1b[32m" + longTool + "\x1b[0m", tokens: 0 },
    { spawnId: "a3", agent: "writer", task: "wide " + "工具调用".repeat(20), state: "running" as const,
      startedAt: now - 3_000, latestTool: "工具调用".repeat(20), tokens: 12_300 },
  ];
  for (const width of [60, 80]) {
    const lines = renderAgentListLines(agents, createAgentListState(), width, now, { focused: true });
    assert.equal(lines.length, 6);
    for (const line of lines) {
      assert.ok(visibleLineWidth(line) <= width, `fits ${width}: ${JSON.stringify(line)}`);
      assert.equal(line.includes("TOOL_TAIL_SENTINEL"), false, "long activity tail is cut");
    }
    assert.equal(lines[0], "[Agents 3] · Scripts 0");
    assert.ok(lines[1].startsWith("enter to view"));
    assert.equal(lines[2], "> ● main");
    assert.ok(lines[3].includes("13m 35s"), "elapsed stays visible at narrow widths");
    assert.ok(lines[3].includes("↓ 175.3k tokens"), "tokens stay visible at narrow widths");
  }
});

test("agent rows put the short description first, show state only when not running, and omit tool calls", { concurrency: false }, () => {
  const now = 1_700_000_000_000;
  const agents = [
    { spawnId: "a1", agent: "tester", task: "run API tests", description: "Run API tests",
      state: "running" as const, startedAt: now - 12_000, latestTool: "bash for i in 1 2 3", tokens: 1200 },
    { spawnId: "a2", agent: "tester", task: "run UI tests", description: "Run UI tests",
      state: "running" as const, startedAt: now - 12_000, latestTool: "bash for i in 1 2 3", tokens: 2400 },
    { spawnId: "a3", agent: "writer", task: "Hold for the slot", description: "Hold for the slot",
      state: "waiting-heavy" as const, startedAt: now - 4_000, latestTool: "bash npm test", tokens: 0 },
    { spawnId: "a4", agent: "helper", state: "running" as const,
      startedAt: now - 2_000, latestTool: "read README.md", tokens: 300 },
  ];
  const lines = renderAgentListLines(agents, createAgentListState(), 120, now, { focused: true }).slice(3);
  assert.match(lines[0], /^  ○ tester  Run API tests\s+/);
  assert.match(lines[1], /^  ○ tester  Run UI tests\s+/);
  assert.doesNotMatch(lines[0], /bash for i in 1 2 3/, "raw tool call is not in the list row");
  assert.notEqual(lines[0].slice(0, 50), lines[1].slice(0, 50), "two similar testers stay distinguishable");
  assert.match(lines[2], /^  ○ writer  Hold for the slot  waiting for the heavy queue\s+4s · ↓ 0 tokens$/);
  assert.match(lines[3], /^  ○ helper\s+2s · ↓ 300 tokens$/,
    "missing task shows no raw activity");
  const queued = renderAgentListLines([
    { spawnId: "q1", agent: "tester", task: "Run queued checks", state: "queued", startedAt: now, tokens: 0 },
  ], createAgentListState(), 80, now, { focused: true })[3];
  assert.match(queued, /^  ○ tester  Run queued checks  queued\s+0s · ↓ 0 tokens$/);
});

test("elapsed and token metrics right-align to the edge across rows and widths", { concurrency: false }, () => {
  const now = 1_700_000_000_000;
  const agents = [
    { spawnId: "a1", agent: "coder", task: "Implement feature X", description: "Implement feature X",
      state: "running" as const, startedAt: now - 815_000, latestTool: "read src/app.ts", tokens: 175_300 },
    { spawnId: "a2", agent: "tester", task: "Run the test suite", state: "queued" as const,
      startedAt: now - 45_000, tokens: 0 },
    { spawnId: "a3", agent: "writer", task: "wide 工具调用", description: "wide 工具调用", state: "running" as const,
      startedAt: now - 4_000, latestTool: "\x1b[32mbash npm test\x1b[0m", tokens: 193_200 },
    { spawnId: "a4", agent: "researcher", task: "Read notes", state: "running" as const,
      startedAt: now - 3_000 },
  ];
  for (const width of [60, 80, 130]) {
    const lines = renderAgentListLines(agents, createAgentListState(), width, now, { focused: true });
    const rows = lines.slice(3);
    assert.equal(rows.length, 4);
    for (const line of rows) {
      assert.ok(visibleLineWidth(line) <= width, `fits ${width}: ${JSON.stringify(line)}`);
      assert.equal(visibleLineWidth(line), width, `agent row fills to right edge at ${width}: ${JSON.stringify(line)}`);
      assert.match(line, /\d+[smh].* · ↓ .* tokens$/);
    }
    const tokenColumns = rows.map((line) => visibleLineWidth(line.slice(0, line.lastIndexOf("tokens"))));
    assert.equal(new Set(tokenColumns).size, 1, `token text column aligns at width ${width}`);
    assert.equal(tokenColumns[0], width - "tokens".length);
    assert.ok(rows[0].endsWith("13m 35s · ↓ 175.3k tokens"));
    assert.ok(rows[1].endsWith("45s · ↓ 0 tokens"));
  }
  const standalone = renderAgentListRow(buildAgentListRows(agents, createAgentListState(), now)[1], 80, { focused: false });
  assert.ok(visibleLineWidth(standalone) <= 80);
  assert.ok(standalone.endsWith("13m 35s · ↓ 175.3k tokens"));
});

test("widget component uses render(width) at 80 and 110, right-aligns rows, and survives resize", { concurrency: false }, () => {
  const now = 1_700_000_000_000;
  const agents = [
    { spawnId: "a1", agent: "coder", task: "Implement feature X", description: "Implement feature X",
      state: "running" as const, startedAt: now - 815_000, latestTool: "read src/app.ts", tokens: 175_300 },
    { spawnId: "a2", agent: "tester", task: "Run the test suite", state: "queued" as const,
      startedAt: now - 45_000, tokens: 0 },
    { spawnId: "a3", agent: "writer", task: "wide 工具调用", description: "wide 工具调用", state: "running" as const,
      startedAt: now - 4_000, tokens: 193_200 },
  ];
  const state = createAgentListState({ selectedId: "a1", openId: "a1" });
  const widget = createAgentListWidgetComponent({
    getAgents: () => agents, state, getOptions: () => ({ focused: true }), now: () => now,
  });
  for (const width of [80, 110, 80]) {
    const lines = widget.render(width);
    assert.ok(lines.length >= 4);
    for (const line of lines) {
      assert.ok(visibleLineWidth(line) <= width, `render(${width}) line fits: ${JSON.stringify(line)}`);
    }
    assert.equal(lines.some((line) => line.trim() === "tokens"), false,
      "tokens never wraps onto its own line");
    const rows = lines.filter((line) => line.includes("tokens"));
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.ok(visibleLineWidth(row) <= width);
      assert.ok(row.endsWith("tokens"), "token metric ends at the right edge");
      assert.equal(visibleLineWidth(row), width, "row fills exactly the render width");
    }
    const tokenColumns = rows.map((line) => visibleLineWidth(line.slice(0, line.lastIndexOf("tokens"))));
    assert.equal(new Set(tokenColumns).size, 1, `tokens right-align at width ${width}`);
    assert.equal(tokenColumns[0], width - "tokens".length);
  }
  assert.equal(formatStoppedAgentLine({ name: "tester", task: "Run 75-step loop" }),
    "Stopped tester: Run 75-step loop");
  assert.equal(formatStoppedAgentLine({ name: "tester", task: "line one\nline two" }),
    "Stopped tester: line one", "stop notice first line stays on one line");
  assert.ok(formatStoppedAgentLine({ name: "tester", task: "x".repeat(200) }, 40).length <= 42);
  assert.equal(formatStoppedAgentsLine([
    { name: "worker", task: "hold one" },
    { name: "coder", task: "hold two" },
  ]), "Stopped 2 agents: hold one, hold two", "stop-all stays one aggregate line");
  assert.equal(formatStoppedAgentsLine([{ name: "coder", task: "hold two" }]),
    "Stopped coder: hold two", "single stop-all keeps the single-agent format");
  assert.equal(formatStoppedAgentsLine([
    { name: "worker", task: "line one\nline two" },
    { name: "coder", task: "hold\ttwo" },
  ]), "Stopped 2 agents: line one, hold two", "aggregate notice stays on one line");
  assert.ok(formatStoppedAgentsLine([
    { name: "worker", task: "x".repeat(200) },
    { name: "coder", task: "y".repeat(200) },
  ], 60).length <= 62, "aggregate notice clips to the width");
});

test("selection marker and hint follow list focus; hint is hidden with no agents and clipped by width", { concurrency: false }, () => {
  const now = 1_700_000_000_000;
  const agents = [
    { spawnId: "a1", agent: "coder", task: "Implement feature X", state: "running", startedAt: now, tokens: 10 },
    { spawnId: "a2", agent: "tester", task: "Run tests", state: "running", startedAt: now, tokens: 20 },
  ];
  const state = createAgentListState({ selectedId: "a2", openId: "a1" });
  const unfocused = renderAgentListLines(agents, state, 80, now, { focused: false });
  assert.equal(unfocused[0], "[Agents 2] · Scripts 0");
  assert.equal(unfocused[1], AGENT_LIST_HINT_EDITOR);
  assert.equal(unfocused.some((line) => /^>/.test(line)), false, "no > while editor has focus");
  assert.equal(unfocused[2], "  ○ main");
  assert.ok(unfocused[3].startsWith("  ● coder"), "open dot stays visible without selection marker");
  assert.ok(unfocused[4].startsWith("  ○ tester"));

  const focused = renderAgentListLines(agents, state, 80, now, { focused: true });
  assert.match(focused[1], /←\/→ scripts/);
  assert.equal(focused[2], "  ○ main");
  assert.ok(focused[3].startsWith("  ● coder"));
  assert.ok(focused[4].startsWith("> ○ tester"), "> marks the selected row while list has focus");

  // Focus can also be supplied as a plain boolean or focus-mode option.
  assert.equal(renderAgentListLines(agents, state, 80, now, false).some((line) => line.includes(AGENT_LIST_HINT_EDITOR)), true);
  assert.equal(renderAgentListLines(agents, state, 80, now, true).some((line) => line.includes("←/→ scripts")), true);
  assert.equal(renderAgentListLines(agents, state, 80, now, { focus: "list" }).some((line) => line.includes("←/→ scripts")), true);
  assert.equal(renderAgentListLines(agents, state, { focused: true }).some((line) => line.includes("←/→ scripts")), true);

  for (const width of [80, 110]) {
    const hint = renderAgentListLines(agents, state, width, now, { focused: true })[1];
    assert.match(hint, /esc/, `list hint keeps esc at ${width}`);
    assert.match(hint, /back|go back/, `list hint keeps the way back at ${width}`);
    assert.ok(visibleLineWidth(hint) <= width);
    assert.equal(hint.trimEnd().endsWith("..."), false, `list hint is not truncated at ${width}`);
  }
  const clipped = renderAgentListLines(agents, state, 28, now, { focused: true });
  assert.ok(clipped[1].includes("esc back"), "narrow hint keeps the return path");
  assert.ok(visibleLineWidth(clipped[1]) <= 28);
  assert.deepEqual(renderAgentListLines([], state, 80, now, { focused: true }), []);
});

test("subagent token tracking reads usage from message_update and message_end events", { concurrency: false }, async () => {
  const { applyTokenUsageEvent, createTokenUsageState, totalTokenUsage, usageTokens } =
    await import("../pwf/plugin/subagent.ts");
  assert.equal(usageTokens(null), undefined);
  assert.equal(usageTokens({}), undefined);
  assert.equal(usageTokens({ totalTokens: 0 }), 0);
  assert.equal(usageTokens({ input: 100, output: 20, cacheRead: 30, cacheWrite: 0 }), 150);
  assert.equal(usageTokens({ input: 100, output: 20, cacheRead: 30, cacheWrite: 0, totalTokens: 175 }), 175);

  const state = createTokenUsageState();
  assert.equal(applyTokenUsageEvent(state, {
    type: "message_update", usage: { totalTokens: 1200 },
  }), true);
  assert.equal(totalTokenUsage(state), 1200);
  assert.equal(applyTokenUsageEvent(state, {
    type: "message_end", message: { role: "assistant", usage: { totalTokens: 1200 } },
  }), false, "finalizing the same response does not double count or change the total");
  assert.equal(totalTokenUsage(state), 1200);
  assert.equal(applyTokenUsageEvent(state, {
    type: "message_end", message: { role: "assistant", usage: { input: 100, output: 50 } },
  }), true);
  assert.equal(totalTokenUsage(state), 1350);
  assert.equal(applyTokenUsageEvent(state, {
    type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }] },
  }), false);
});

test("workforce refresh renders agents below the editor with tokens and clears the widget when empty", { concurrency: false, timeout: 15000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  const agentsDir = join(agent, "workforce", "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, "worker.md"),
    "---\nname: worker\ndescription: agent list test\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-agents"), join(bin, "wf-agents"));
  chmodSync(join(bin, "wf-agents"), 0o755);
  const release = join(root, "release");
  process.env.PWF_TEST_RELEASE = release;
  process.env.PI_WORKFORCE_FINISHED_TTL_MS = "0";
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
    "  emit({ type: 'session', id: 'child-agent-list' });",
    "  emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/tokens.ts' } });",
    "  emit({ type: 'message_update', usage: { input: 900, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1200 }, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'working' } });",
    "  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }], usage: { input: 900, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1200 } } });",
    "  const wait = () => {",
    "    if (fs.existsSync(process.env.PWF_TEST_RELEASE)) {",
    "      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'DONE:agent-list' }], usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 } } });",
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
    "      if (record.type === 'prompt' && !startedPrompt) { startedPrompt = true; start(); }",
    "    }",
    "  });",
    "} else {",
    "  start();",
    "}",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = fakeBin + ":" + (process.env.PATH || "");

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const widgets: Array<{ name: string; value: any; options: any }> = [];
  const session = "ses-agent-list";
  const ctx: any = {
    cwd: project, hasUI: true, mode: "print",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: {
      notify() {},
      setWidget(name: string, value: any, options?: any) { widgets.push({ name, value, options }); },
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
  const emit = async (name: string, event: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, ctx);
      if (value !== undefined) result = value;
    }
    return result;
  };
  const lastCall = (name: string) => {
    for (let index = widgets.length - 1; index >= 0; index--) {
      if (widgets[index].name === name) return widgets[index];
    }
    return undefined;
  };
  const callText = (name: string) => {
    const value = lastCall(name)?.value;
    return Array.isArray(value) ? value.join("\n") : String(value ?? "");
  };

  let shutdown = false;
  try {
    await emit("input", { source: "interactive", text: "Please implement the agent list widget" });
    const started = await tools.get("subagent").execute("call-agent-list",
      { agent: "worker", prompt: "hold token task", description: "hold token task" },
      undefined, undefined, ctx);
    assert.equal(started.details.status, "running");

    await waitFor(() => {
      const call = lastCall(AGENT_LIST_WIDGET);
      const text = callText(AGENT_LIST_WIDGET);
      return Boolean(call) && Array.isArray(call.value)
        && text.includes("● main") && text.includes("worker")
        && text.includes("hold token task") && text.includes("↓ 1.2k tokens");
    }, 5000, "below-editor agent list with live tokens");
    const liveCall = lastCall(AGENT_LIST_WIDGET)!;
    assert.deepEqual(liveCall.options, { placement: "belowEditor" });
    const liveLines = liveCall.value as string[];
    assert.equal(liveLines[0], "[Agents 1] · Scripts 0");
    assert.equal(liveLines[1], AGENT_LIST_HINT_EDITOR, "editor focus hint sits above the list");
    assert.equal(liveLines[2], "  ● main", "main row is first with no selection marker until list focus");
    assert.ok(liveLines.some((line) =>
      /^  ○ worker  hold token task\s+\d+s · ↓ 1\.2k tokens$/.test(line)));
    assert.equal(liveLines.some((line) => line.includes("read src/tokens.ts")), false,
      "raw tool call is not in the list row");
    assert.equal(callText("workforce").includes("agent  worker"), false,
      "plain agent row is no longer in the main above-editor widget");

    writeFileSync(release, "go\n");
    await waitFor(() => {
      const call = lastCall(AGENT_LIST_WIDGET);
      return Boolean(call) && call.value === undefined;
    }, 5000, "agent list cleared after the agent finishes");

    await emit("session_shutdown", {});
    shutdown = true;
    const agentClear = lastCall(AGENT_LIST_WIDGET);
    const mainClear = lastCall("workforce");
    assert.equal(agentClear?.value, undefined, "shutdown clears the agent list widget");
    assert.equal(mainClear?.value, undefined, "shutdown clears the main workforce widget");
  } finally {
    if (!existsSync(release)) writeFileSync(release, "go\n");
    if (!shutdown) {
      try { await emit("session_shutdown", {}); } catch { /* best-effort cleanup */ }
    }
  }
});


test("U2 description guard drops leading item codes, keeps the first line, and cuts at a word near 50 columns", { concurrency: false }, () => {
  assert.equal(normalizeAgentDescription("I1: Implement installed pwf launcher"), "Implement installed pwf launcher");
  assert.equal(normalizeAgentDescription("[L1b] Fix missing row"), "Fix missing row");
  assert.equal(normalizeAgentDescription("L2. Do not hand passed rows out"), "Do not hand passed rows out");
  assert.equal(normalizeAgentDescription("First line only\nsecond line"), "First line only");
  assert.equal(normalizeAgentDescription("Fix the missing pwf command"), "Fix the missing pwf command");
  const long = normalizeAgentDescription("Fix the long misnamed runner output without cutting any word in half anywhere");
  assert.ok(long.length <= 50, `cut description stays near 50 columns: ${long.length}`);
  assert.ok(long.endsWith("..."), "cut description carries an ellipsis");
  assert.equal(long.includes("... ..."), false);
  const stoppedRow = renderAgentListLines([
    { spawnId: "s1", agent: "tester", description: "I1: Fix the widget layout with a very long phrase that goes past fifty columns", state: "stopped", startedAt: 1_700_000_000_000 - 4_000, tokens: 5 },
  ], createAgentListState(), 120, 1_700_000_000_000, { focused: true })[3];
  assert.match(stoppedRow, /^  ○ tester  Fix the widget layout with a very long phrase\.\.\.  stopped\s+4s · ↓ 5 tokens$/);
});

test("U2 description fallback uses the held work-list row, then the prompt's first sentence", { concurrency: false }, () => {
  assert.equal(shortAgentDescription("", "I1: Add retry loop", "Prompt text. More."), "Add retry loop");
  assert.equal(shortAgentDescription(undefined, undefined, "I1: Fix the widget. Second sentence."), "Fix the widget.");
  assert.equal(shortAgentDescription("", "", "L1b: First line only\nsecond line ignored"), "First line only");
  const longPrompt = "I1: " + "word ".repeat(20) + ". More.";
  assert.equal(shortAgentDescription("", "", longPrompt), normalizeAgentDescription(firstPromptSentence(longPrompt)));
  assert.ok(shortAgentDescription("", "", longPrompt).length <= 50);
});
