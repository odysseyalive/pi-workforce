// The write and edit tools and a block that the user marked immutable, through the registered
// tool_call handler. The guard only answers: the file on disk is never changed here.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { immutableBlocks } from "../pwf/plugin/directives.ts";
import { registerGuards } from "../pwf/plugin/guards.ts";

const OPEN = "<!-- origin: user | immutable: true -->";
const CLOSE = "<!-- /origin -->";
const BLOCK = [OPEN, "This paragraph belongs to the user.", "A second protected line.", CLOSE].join("\n");
const DOC = ["# Notes", "", BLOCK, "", "Free text below.", ""].join("\n");

const VARIABLES = ["HOME", "PI_CODING_AGENT_DIR", "PI_WORKFORCE_CHILD", "PI_WORKFORCE_DEPTH", "PI_WORKFORCE_JUROR"];

function host(t: any) {
  const previous = new Map(VARIABLES.map((name) => [name, process.env[name]]));
  const root = mkdtempSync(join(tmpdir(), "pwf-directives-test-"));
  for (const name of VARIABLES) delete process.env[name];
  process.env.HOME = join(root, "person");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const project = join(root, "project");
  mkdirSync(process.env.HOME, { recursive: true });
  mkdirSync(project);
  const handlers = new Map<string, any>();
  registerGuards({ on(event: string, handler: any) { handlers.set(event, handler); } } as any, {});
  const ctx = { cwd: project, hasUI: false, sessionManager: { getSessionId: () => "directives" }, ui: { notify() {} } };
  const file = join(project, "notes.md");
  const call = (toolName: string, input: any, more: any = {}) =>
    handlers.get("tool_call")({ toolName, toolCallId: "call-1", input, ...more }, ctx);
  return { root, project, file, call,
    async refused(before: string, toolName: string, input: any, more?: any) {
      writeFileSync(file, before);
      const result = await call(toolName, { path: "notes.md", ...input }, more);
      assert.equal(result?.block, true, JSON.stringify(input));
      assert.match(result.reason, /^P03_GUARD_IMMUTABLE_BLOCK: /);
      assert.equal(readFileSync(file, "utf8"), before);
      return result.reason as string;
    },
    async allowed(before: string, toolName: string, input: any) {
      writeFileSync(file, before);
      assert.equal(await call(toolName, { path: "notes.md", ...input }), undefined, JSON.stringify(input));
    } };
}

const edit = (oldText: string, newText: string) => ({ edits: [{ oldText, newText }] });

test("a change inside the block is refused, and the refusal names the block", { concurrency: false }, async (t) => {
  const { refused } = host(t);
  const reason = await refused(DOC, "edit", edit("second protected", "second changed"));
  assert.match(reason, /notes\.md/);
  assert.match(reason, /lines 3-6/);
  assert.match(reason, /"This paragraph belongs to the user\."/);
  assert.match(reason, /Do not retry this edit; edit around the block\. Only the user changes it, by hand in the file: not from the shell either, even when the user asked for the change\. If it must change, tell the user in one line what and why\.$/);
  await refused(DOC, "edit", { oldText: "second protected", newText: "second changed" });
  const long = DOC.replace("This paragraph", "word ".repeat(80));
  assert.ok((await refused(long, "edit", edit("second protected", "x"))).length < 500);
});

test("an insertion, a deletion and a removed marker are refused", { concurrency: false }, async (t) => {
  const { refused } = host(t);
  await refused(DOC, "edit", edit("user.\nA second", "user.\nInjected.\nA second"));
  await refused(DOC, "edit", edit(BLOCK + "\n", ""));
  await refused(DOC, "edit", edit(OPEN + "\n", ""));
  await refused(DOC, "edit", edit(CLOSE, ""));
  await refused(DOC, "edit", edit("immutable: true", "immutable: false"));
  await refused(DOC, "edit", edit(OPEN, "  " + OPEN));
});

test("a whole-file write that drops, changes, reorders or thins out blocks is refused", { concurrency: false }, async (t) => {
  const { refused, allowed } = host(t);
  await refused(DOC, "write", { content: "# Notes\n" });
  await refused(DOC, "write", { content: DOC.replace("second", "third") });
  const other = BLOCK.replace("second", "other");
  await refused(BLOCK + "\n" + other + "\n", "write", { content: other + "\n" + BLOCK + "\n" });
  await refused(BLOCK + "\n" + BLOCK + "\n", "write", { content: BLOCK + "\n" });
  await allowed(BLOCK + "\n" + other + "\n", "write", { content: "New top.\n" + BLOCK + "\nBetween.\n" + other });
});

test("one of two edits inside the block refuses the call", { concurrency: false }, async (t) => {
  const { refused } = host(t);
  await refused(DOC, "edit", { edits: [
    { oldText: "Free text", newText: "Other text" }, { oldText: "belongs to", newText: "is for" }] });
  await refused(DOC, "edit", { ...edit("Free text", "Other text"), oldText: "belongs to", newText: "is for" });
});

test("an edit whose result cannot be told is refused only in a file with a block", { concurrency: false }, async (t) => {
  const { refused, allowed } = host(t);
  for (const oldText of ["not there", "o", "Free text  below."]) {
    assert.match(await refused(DOC, "edit", edit(oldText, "x")), /each old text exactly as it is there, once/);
    await allowed("Free text below. o o\n", "edit", edit(oldText, "x"));
  }
});

test("changes outside the block, next to it, and new blocks are allowed", { concurrency: false }, async (t) => {
  const { allowed } = host(t);
  await allowed(DOC, "edit", edit("Free text below.", "Changed."));
  await allowed(DOC, "edit", edit("# Notes\n\n", "# Notes\nDirectly before.\n"));
  await allowed(DOC, "edit", edit("\n\nFree", "\nDirectly after.\nFree"));
  await allowed(DOC, "edit", edit("Free text below.", BLOCK.replace("second", "new")));
  await allowed(DOC, "edit", edit(BLOCK, "Before.\n" + BLOCK + "\nAfter."));
  await allowed(DOC, "write", { content: BLOCK });
});

test("a file without a block, an indented marker and an unclosed block are free", { concurrency: false }, async (t) => {
  const { allowed, call } = host(t);
  await allowed("# Notes\ntext\n", "edit", edit("text", "x"));
  await allowed("# Notes\ntext\n", "write", { content: "" });
  await allowed(BLOCK.replace(/^/gm, "  "), "edit", edit("second", "x"));
  await allowed(OPEN + "\ntext\n", "edit", edit("text", "x"));
  await allowed(DOC.replace("immutable: true", "immutable: false"), "edit", edit("second", "x"));
  assert.equal(await call("write", { path: "new.md", content: BLOCK }), undefined);
});

test("a CRLF file and one with a byte order mark: outside is free, inside is not", { concurrency: false }, async (t) => {
  const { allowed, refused } = host(t);
  for (const before of [DOC.replace(/\n/g, "\r\n"), "\uFEFF" + BLOCK + "\n\nFree text below.\n"]) {
    await allowed(before, "edit", edit(CLOSE + "\n\nFree text", CLOSE + "\n\nOther\ntext"));
    await allowed(before, "edit", edit("Free text", "Other text"));
    assert.match(await refused(before, "edit", edit("user.\nA second", "user.\nA third")), /"This paragraph/);
    await allowed(before, "write", { content: DOC });
  }
});

test("blanks after a marker leave the block protected", { concurrency: false }, async (t) => {
  const { refused } = host(t);
  for (const [open, close] of [[OPEN + " ", CLOSE], [OPEN, CLOSE + "  "], [OPEN + "\t", CLOSE + " \t"]]) {
    const before = DOC.replace(OPEN, open).replace(CLOSE, close);
    await refused(before, "edit", edit("second protected", "x"));
    await refused(before, "write", { content: "" });
  }
  assert.deepEqual(immutableBlocks([OPEN + " text", "a", CLOSE].join("\n")), []);
  assert.deepEqual(immutableBlocks([OPEN, "a", CLOSE + " text"].join("\n")), []);
});

test("a byte order mark in the new text of an edit does not take a marker away", { concurrency: false }, async (t) => {
  const { refused, allowed } = host(t);
  await refused(DOC, "edit", edit(OPEN, "\uFEFF" + OPEN));
  await refused(DOC, "edit", edit(CLOSE, "\uFEFF" + CLOSE));
  await refused(DOC, "edit", { edits: [...edit("Free", "Other").edits, ...edit(OPEN, "\uFEFF" + OPEN).edits] });
  await allowed(DOC, "edit", edit("Free", "\uFEFFFree"));
  await allowed(BLOCK, "write", { content: "\uFEFF" + BLOCK });
});

test("a hostile line of 512 KB is read in well under a second", { concurrency: false }, () => {
  const fill = (text: string) => text.repeat(Math.ceil(512 * 1024 / text.length));
  const head = "<!-- origin: user | ";
  const lines = [head + fill("immutable: true "), head + fill("immutable: true ") + "-->", head + fill("immutable:"),
    head + fill("immutable: true --"), head + "immutable:" + fill(" "), "<!--" + fill(" "), "<!-- /origin" + fill(" "),
    OPEN + fill(" ") + "x", CLOSE + fill(" \t") + "x", fill("<!--"), fill(">"), fill(" ")];
  for (const line of lines) {
    const start = performance.now();
    immutableBlocks([line, line, CLOSE].join("\n"));
    immutableBlocks([OPEN, line, CLOSE].join("\n"));
    const took = performance.now() - start;
    assert.ok(took < 500, `${line.slice(0, 40)}: ${took.toFixed(0)} ms`);
  }
});

test("the file is found the way Pi finds it", { concurrency: false }, async (t) => {
  const { root, project, call } = host(t);
  const inside = edit("second protected", "x");
  writeFileSync(join(root, "person", "own.md"), DOC);
  writeFileSync(join(project, "@at.md"), DOC);
  symlinkSync(join(root, "person", "own.md"), join(project, "link.md"));
  for (const path of ["~/own.md", join(root, "person", "own.md"), "../person/own.md", "link.md", "@at.md"]) {
    assert.match((await call("edit", { path, ...inside }))?.reason ?? "", /^P03_GUARD_IMMUTABLE_BLOCK: /, path);
  }
});

test("a file that cannot be read says nothing", { concurrency: false }, async (t) => {
  const { project, file, call } = host(t);
  mkdirSync(join(project, "folder"));
  assert.equal(await call("edit", { path: "folder", ...edit("a", "b") }), undefined);
  writeFileSync(file, DOC);
  chmodSync(file, 0);
  if (process.getuid?.() !== 0) assert.equal(await call("edit", { path: "notes.md", ...edit("second", "x") }), undefined);
  chmodSync(file, 0o600);
});

test("a failure of the check is reported and does not stop the write", { concurrency: false }, async (t) => {
  const { project, file, call } = host(t);
  writeFileSync(file, DOC);
  const input = { path: "notes.md", get edits(): any { throw new Error("no edits today"); } };
  assert.equal(await call("edit", input), undefined);
  assert.match(readFileSync(join(project, ".pi", "workforce", "ledger", "directives.jsonl"), "utf8"), /"directives".*no edits today/);
});

test("a call from codemode and one in a child agent are refused too", { concurrency: false }, async (t) => {
  const { refused } = host(t);
  await refused(DOC, "edit", edit("second", "x"), { parentToolCallId: "call-codemode" });
  await refused(DOC, "write", { content: "" }, { parentToolCallId: "call-codemode" });
  process.env.PI_WORKFORCE_CHILD = "coder";
  process.env.PI_WORKFORCE_DEPTH = "1";
  await refused(DOC, "edit", edit("second", "x"));
  await refused(DOC, "write", { content: "" });
});
