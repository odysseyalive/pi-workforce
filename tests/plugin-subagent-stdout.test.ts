import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { JsonlLineParser, runChild } = await import("../pwf/plugin/subagent.ts");

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("JSONL parser is line-buffered across arbitrary chunk boundaries and ignores malformed lines", () => {
  const expected = [
    { type: "session", id: "child-1" },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final π 🙂" }] } },
  ];
  const raw = [
    JSON.stringify(expected[0]),
    "{not-json",
    "",
    JSON.stringify(expected[1]),
  ].join("\n");
  const bytes = Buffer.from(raw, "utf8");

  const oneByte: any[] = [];
  const byteParser = new JsonlLineParser((event) => oneByte.push(event));
  for (let index = 0; index < bytes.length; index += 1) byteParser.push(bytes.subarray(index, index + 1));
  byteParser.end();
  assert.deepEqual(oneByte, expected);

  // Arbitrary partial-line chunks, CRLF row endings, malformed rows, and a trailing line without newline.
  const mixed = Buffer.from([
    JSON.stringify(expected[0]) + "\r",
    "{bad row",
    JSON.stringify(expected[1]),
  ].join("\n"), "utf8");
  const chunked: any[] = [];
  const mixedParser = new JsonlLineParser((event) => chunked.push(event));
  const sizes = [3, 1, 4, 1, 5, 9, 2, 6];
  let offset = 0;
  let sizeIndex = 0;
  while (offset < mixed.length) {
    const size = sizes[sizeIndex % sizes.length];
    sizeIndex += 1;
    mixedParser.push(mixed.subarray(offset, offset + size));
    offset += size;
  }
  mixedParser.end();
  assert.deepEqual(chunked, expected);

  // String chunks with a trailing line lacking a newline.
  const stringEvents: any[] = [];
  const stringParser = new JsonlLineParser((event) => stringEvents.push(event));
  stringParser.push(JSON.stringify(expected[0]) + "\n" + JSON.stringify(expected[1]));
  stringParser.end();
  assert.deepEqual(stringEvents, expected);
});

test("runChild keeps the final assistant message after more than 2,000,000 stdout chars", { concurrency: false, timeout: 20000 }, async (t) => {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH,
    CHILD: process.env.PI_WORKFORCE_CHILD,
    JUROR: process.env.PI_WORKFORCE_JUROR,
    DEPTH: process.env.PI_WORKFORCE_DEPTH,
    PARENT: process.env.PI_WORKFORCE_PARENT,
    STEPS: process.env.PI_WORKFORCE_STEPS,
    PROVIDER_EXTENSION: process.env.PWF_PROVIDER_EXTENSION,
    WORKFORCE_EXTENSION: process.env.PWF_WORKFORCE_EXTENSION,
  };
  const root = mkdtempSync(join(tmpdir(), "pwf-subagent-stdout-"));
  const project = join(root, "project");
  const agent = join(root, "agent");
  const bin = join(root, "bin");
  mkdirSync(project, { recursive: true });
  mkdirSync(agent, { recursive: true });
  mkdirSync(bin, { recursive: true });
  t.after(() => {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("PATH", saved.PATH);
    restoreEnv("PI_WORKFORCE_CHILD", saved.CHILD);
    restoreEnv("PI_WORKFORCE_JUROR", saved.JUROR);
    restoreEnv("PI_WORKFORCE_DEPTH", saved.DEPTH);
    restoreEnv("PI_WORKFORCE_PARENT", saved.PARENT);
    restoreEnv("PI_WORKFORCE_STEPS", saved.STEPS);
    restoreEnv("PWF_PROVIDER_EXTENSION", saved.PROVIDER_EXTENSION);
    restoreEnv("PWF_WORKFORCE_EXTENSION", saved.WORKFORCE_EXTENSION);
    rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  for (const name of ["PI_WORKFORCE_CHILD", "PI_WORKFORCE_JUROR", "PI_WORKFORCE_DEPTH",
    "PI_WORKFORCE_PARENT", "PI_WORKFORCE_STEPS", "PWF_PROVIDER_EXTENSION", "PWF_WORKFORCE_EXTENSION"]) {
    delete process.env[name];
  }

  const finalEvent = {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "FINAL_AFTER_LONG_STREAM" }] },
  };
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    `process.stdout.write(${JSON.stringify(JSON.stringify({ type: "session", id: "child-long-stream" }) + "\n")});`,
    'const filler = "A".repeat(1024);',
    "for (let index = 0; index < 2200; index += 1) {",
    '  process.stdout.write(JSON.stringify({ type: "tool_result", index, text: filler }) + "\\n");',
    "}",
    'process.stdout.write("{malformed row\\n");',
    `process.stdout.write(${JSON.stringify(JSON.stringify(finalEvent))});`,
    'process.stderr.write("stderr-note\\n");',
    "process.exitCode = 0;",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");

  const result = await runChild({
    cwd: project,
    agentDir: agent,
    model: "stub/model",
    thinking: "off",
    agent: {
      name: "worker",
      description: "long stdout test",
      tools: ["read"],
      spawn: false,
      readonly: true,
      systemPrompt: "Work.",
      filePath: join(agent, "worker.md"),
    },
    prompt: "go",
    spawnId: "spawn-long-stdout",
  });

  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "FINAL_AFTER_LONG_STREAM");
  assert.equal(result.childSessionId, "child-long-stream");
  assert.equal(result.exitCode, 0);
  assert.equal(result.error, undefined);
  assert.ok(result.transcriptPath);

  const transcript = readFileSync(result.transcriptPath);
  const text = transcript.toString("utf8");
  assert.ok(transcript.length > 2_000_000);
  assert.ok(text.startsWith(JSON.stringify({ type: "session", id: "child-long-stream" }) + "\n"));
  assert.ok(text.includes('"index":2199'));
  assert.ok(text.includes("\n{malformed row\n"));
  assert.ok(text.endsWith(JSON.stringify(finalEvent)));
  assert.equal(readFileSync(join(project, ".pi", "workforce", "children", "spawn-long-stdout.stderr"), "utf8"),
    "stderr-note\n");
  const ownerPath = join(project, ".pi", "workforce", "owners", "children__spawn-long-stdout.jsonl.json");
  assert.equal(existsSync(ownerPath), true);
  const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
  assert.equal(owner.sha256, createHash("sha256").update(transcript).digest("hex"));
});
