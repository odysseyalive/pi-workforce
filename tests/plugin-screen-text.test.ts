// Text from a handoff, a peer message or another file reaches the terminal without escape or
// control characters: the work list, the transcript lines, the notices, the status and the agents.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { renderAgentListLines } from "../pwf/plugin/agents-ui.ts";
import { renderTranscriptLines } from "../pwf/plugin/agent-view.ts";
import { blueprintAskItems, currentBlueprintSteps } from "../pwf/plugin/blueprint.ts";
import { reportNotice, resetReportState } from "../pwf/plugin/report.ts";
import { screenText } from "../pwf/plugin/short-text.ts";
import { lineSpecsFor, verdictEntryData } from "../pwf/plugin/tui-lines.ts";
import { renderCommand, renderVisibleList, renderWidget } from "../pwf/plugin/worklist.ts";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const UNSAFE = /[\x00-\x1f\x7f-\x9f]/;
/** Colour, window title, clear screen, 8-bit CSI, bell, backspace, carriage return, an unfinished sequence. */
const BAD = "\x1b[31mRepair\x1b[0m \x1b]0;owned\x07the \x1b[2Jpump\x9b1m\x07\b\r of\x1bc the well \x1b[";
const clean = (lines: string[]) => {
  for (const line of lines) assert.doesNotMatch(line, UNSAFE, JSON.stringify(line));
  return lines.join("\n");
};

test("screenText drops sequences and controls, makes whitespace a space and keeps ordinary text", () => {
  assert.equal(screenText("\x1b[1;31mred\x1b[0m \x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\ \x1b]0;title\x07end"), "red link end");
  assert.equal(screenText("a\tb\nc\r\nd\x00\x07\x7f\x85e"), "a b c de");
  assert.equal(screenText("  two  spaces stay  "), "  two  spaces stay  ");
  const plain = "Zażółć größe 日本語 עברית \u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u2764\uFE0F e\u0301 — “ok”";
  assert.equal(screenText(plain), plain);
  assert.equal(screenText(undefined), "");
  assert.doesNotMatch(screenText(BAD), UNSAFE);
});

test("the work list and its command show rows, titles and reasons without them", () => {
  const issue: any = { id: "i1", title: BAD, sha256: "x", chars: 1, state: "open", items: [] };
  const item = { ask: BAD, status: "blocked", reason: BAD };
  const queued: any = { issue, asks: { items: [], carried: [] }, queueRows: [
    { issue: "i1", ask: BAD, short: BAD, status: "open", item, label: "open", rank: 0, at: "", order: 0 },
    { issue: "i1", ask: BAD, short: "", status: "open", item, label: "open", rank: 0, at: "", order: 1 }] };
  const plain: any = { issue, asks: { items: [item], carried: [] }, carried: [{ issue: "i2", ask: BAD + " again", status: "open" }] };
  for (const view of [queued, plain]) {
    assert.match(clean(renderWidget(view)), /Repair the pump/);
    assert.match(clean(renderCommand(view)), /Repair the pump/);
    assert.match(clean(renderVisibleList(view).split("\n")), /Repair the pump/);
  }
});

test("a long title is cut by what is seen, not in the middle of a sequence", () => {
  const ask = "\x1b[38;5;196m".repeat(10) + "Repair the pump";
  const view: any = { issue: { id: "i1", title: "", items: [] }, asks: { items: [{ ask, status: "open" }] } };
  assert.match(renderWidget(view).join("\n"), /\[ \] open  Repair the pump$/m);
});

test("transcript lines, stored ones too, and agent lines are clean", () => {
  assert.match(clean(lineSpecsFor({ kind: "handoff", text: `handoff: 1 row(s) added\n  open  ${BAD}` })
    .flatMap((spec) => [spec.label, spec.rest])), /1 row\(s\) added[^]*  open  Repair the pump/);
  clean(lineSpecsFor({ lines: [BAD] }).flatMap((spec) => [spec.label, spec.rest]));
  clean(lineSpecsFor(verdictEntryData({ verdict: { ok: "no", reason: BAD } })).flatMap((spec) => [spec.label, spec.rest]));
  const agent = { spawnId: "wf-1", agent: BAD, description: BAD, state: "running", startedAt: Date.now() };
  assert.match(clean(renderAgentListLines([agent], { tab: "agents" } as any, 120)), /Repair the pump/);
  const transcript: any = { spawnId: "wf-1", agent: BAD, task: BAD, state: "running",
    entries: [{ kind: "user", text: BAD }, { kind: "assistant", text: `one\n${BAD}` }], error: BAD };
  clean(renderTranscriptLines(transcript, { width: 100, name: BAD } as any));
});

test("notices keep their lines and lose the rest, with and without a screen", (t) => {
  t.after(resetReportState);
  const shown: string[] = [];
  const ctx = { cwd: "/p", hasUI: true, sessionManager: { getSessionId: () => "s" }, ui: { notify: (text: string) => shown.push(text) } };
  reportNotice({ ctx, message: `handoff: 1 row(s) added\n  open  ${BAD}` });
  assert.equal(shown.length, 1);
  const [first, second, ...rest] = shown[0].split("\n");
  assert.equal(first, "handoff: 1 row(s) added");
  assert.match(clean([second]), /^  open  Repair the pump/);
  assert.deepEqual(rest, []);
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (text: any) => { written.push(String(text)); return true; });
  reportNotice({ ctx: { ...ctx, hasUI: false }, message: BAD });
  t.mock.restoreAll();
  assert.equal(written.length, 1);
  clean([written[0].replace(/\n$/, "")]);
});

// Marks that turn the direction of the text round them, so that it reads as something else.
const TURN = ["\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069", "\u200e", "\u200f", "\u061c"];

test("direction marks are gone from every row, and a line or paragraph separator is a space", () => {
  for (const mark of TURN) assert.equal(screenText(`pay ${mark}001 to Eve`), "pay 001 to Eve", mark.codePointAt(0)!.toString(16));
  assert.equal(screenText("one\u2028two\u2029three"), "one two three");
  const turned = `Repair ${TURN.join("")}the pump`;
  const issue: any = { id: "i1", title: turned, items: [] };
  const view: any = { issue, asks: { items: [{ ask: turned, status: "blocked", reason: turned }] },
    carried: [{ issue: "i2", ask: turned + " again", status: "open" }] };
  for (const lines of [renderWidget(view), renderCommand(view), renderVisibleList(view).split("\n")]) {
    assert.match(lines.join("\n"), /Repair the pump/);
    assert.doesNotMatch(lines.join("\n"), new RegExp(`[${TURN.join("")}]`));
  }
});

test("a blueprint step or heading with a line separator in it is loaded", () => {
  const steps = currentBlueprintSteps("## Now\u2028here\n- [ ] Order\u2028the wood\n- [ ] Set\u2029the posts\n- [x] Paint\u2028it\nHUMAN GATE\n- [ ] Later\n");
  assert.deepEqual(steps.map((step) => step.section), ["Now\u2028here", "Now\u2028here"]);
  assert.deepEqual(blueprintAskItems(steps, "plan/x.md").map((row) => row.ask), ["Order the wood", "Set the posts"]);
});

test("the steps of a blueprint are loaded clean", () => {
  const steps = currentBlueprintSteps(`## Now ${BAD}\n- [ ] ${BAD}\n`);
  for (const row of blueprintAskItems(steps, "plan/x.md")) clean([row.ask, String(row.from)]);
});

test("the question dialog shows its question and options clean, and still gives the answer back", async () => {
  const { registerQuestionTool } = await import("../pwf/plugin/question.ts");
  const shown: string[] = [];
  const picks = [1, 2];
  const ctx: any = { hasUI: true, mode: "tui", sessionManager: { getSessionId: () => "s" }, ui: {
    select: async (question: string, options: string[]) => { shown.push(...question.split("\n"), ...options); return options[picks.shift()!]; },
    input: async (question: string) => { shown.push(...question.split("\n")); return "Both"; },
  } };
  let tool: any;
  registerQuestionTool({ registerTool: (value: any) => { tool = value; } } as any, () => {});
  const params = { question: `Which one?\n${BAD}`, options: ["Red \u{1F534}", BAD] };
  const picked = await tool.execute("c", params, undefined, undefined, ctx);
  assert.deepEqual(shown.slice(0, 1), ["Which one?"], "the lines of a question stay");
  assert.ok(shown.includes("Red \u{1F534}"));
  assert.match(clean([picked.content[0].text]), /^User answered: Repair the pump/);
  const typed = await tool.execute("c", params, undefined, undefined, ctx);
  assert.deepEqual([typed.content[0].text, typed.details.custom], ["User answered: Both", true]);
  clean(shown);
});
