// RPC child mode: prompt over stdin, settle boundary, UI cancellation, and abort.
import test from "node:test";
import assert from "node:assert/strict";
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

const { runChild } = await import("../pwf/plugin/subagent.ts");

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function isolated(t: any) {
  const keys = new Set<string>(["HOME", "PI_CODING_AGENT_DIR", "PATH"]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PWF_") || key.startsWith("PI_WORKFORCE_")) keys.add(key);
  }
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PWF_") || key.startsWith("PI_WORKFORCE_")) delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-subagent-rpc-"));
  const project = join(root, "project");
  const agent = join(root, "agent");
  const bin = join(root, "bin");
  for (const directory of [project, agent, bin]) mkdirSync(directory, { recursive: true });
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PATH = bin + ":" + (process.env.PATH || "");
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, agent, bin };
}

async function waitFor(check: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const WORKER = {
  name: "worker", description: "rpc test", tools: ["read"], spawn: false, readonly: true,
  systemPrompt: "Work.", filePath: "/tmp/worker.md",
};

test("runChild rpc sends prompt on stdin, cancels dialogs, settles at agent_settled, and falls back session id", { concurrency: false, timeout: 10000 }, async (t) => {
  const { root, project, agent, bin } = isolated(t);
  const argsFile = join(root, "args.json");
  const promptFile = join(root, "prompt.json");
  const uiFile = join(root, "ui.json");
  const endFile = join(root, "end.txt");
  process.env.PWF_ARGS_FILE = argsFile;
  process.env.PWF_PROMPT_FILE = promptFile;
  process.env.PWF_UI_FILE = uiFile;
  process.env.PWF_END_FILE = endFile;
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    `fs.writeFileSync(process.env.PWF_ARGS_FILE, JSON.stringify(process.argv.slice(2)));`,
    "let buffer = '';",
    "let prompted = false;",
    "let settled = false;",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync(process.env.PWF_END_FILE, settled ? 'after_settle' : 'before_settle');",
    "  process.exit(0);",
    "});",
    "process.stdin.on('data', (chunk) => {",
    "  buffer += chunk;",
    "  let index;",
    "  while ((index = buffer.indexOf('\\n')) >= 0) {",
    "    const line = buffer.slice(0, index);",
    "    buffer = buffer.slice(index + 1);",
    "    if (!line.trim()) continue;",
    "    let record; try { record = JSON.parse(line); } catch { continue; }",
    "    if (record.type === 'prompt' && !prompted) {",
    "      prompted = true;",
    "      fs.writeFileSync(process.env.PWF_PROMPT_FILE, JSON.stringify(record));",
    "      emit({ type: 'response', id: record.id, command: 'prompt', success: true, data: { disposition: 'started' } });",
    "      emit({ type: 'extension_ui_request', id: 'dlg-1', method: 'select', title: 'Pick', options: ['A', 'B'] });",
    "    } else if (record.type === 'extension_ui_response') {",
    "      fs.writeFileSync(process.env.PWF_UI_FILE, JSON.stringify(record));",
    "      emit({ type: 'agent_end', messages: [] });",
    "      setTimeout(() => {",
    "        emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'RPC_DONE' }] } });",
    "        settled = true;",
    "        emit({ type: 'agent_settled', aborted: false });",
    "      }, 50);",
    "    }",
    "  }",
    "});",
  ].join("\n") + "\n", { mode: 0o755 });

  const result = await runChild({
    cwd: project, agentDir: agent, model: "stub/model", thinking: "off",
    agent: WORKER, prompt: "rpc task prompt", mode: "rpc", spawnId: "spawn-rpc",
  });
  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "RPC_DONE");
  assert.equal(result.childSessionId, "spawn-rpc", "RPC has no session header and falls back to spawnId");
  const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
  assert.equal(args[args.indexOf("--mode") + 1], "rpc");
  assert.equal(args.includes("rpc task prompt"), false, "RPC prompt is not a positional arg");
  assert.equal(JSON.parse(readFileSync(promptFile, "utf8")).message, "rpc task prompt");
  assert.deepEqual(JSON.parse(readFileSync(uiFile, "utf8")),
    { type: "extension_ui_response", id: "dlg-1", cancelled: true });
  assert.equal(readFileSync(endFile, "utf8"), "after_settle", "stdin stays open until agent_settled");
  const events = readFileSync(result.transcriptPath!, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(events.some((event) => event.type === "agent_settled"));
  assert.equal(events.some((event) => event.type === "session"), false);
});

test("runChild rpc abort closes stdin and sends SIGTERM", { concurrency: false, timeout: 10000 }, async (t) => {
  const { root, project, agent, bin } = isolated(t);
  const readyFile = join(root, "ready.txt");
  const stdinEndFile = join(root, "stdin-end.txt");
  const sigtermFile = join(root, "sigterm.txt");
  process.env.PWF_READY = readyFile;
  process.env.PWF_STDIN_END = stdinEndFile;
  process.env.PWF_SIGTERM = sigtermFile;
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    "let buffer = '';",
    "let prompted = false;",
    "let stdinEnded = false;",
    "let sigtermSeen = false;",
    "const keepAlive = setInterval(() => {}, 1000);",
    "const maybeExit = () => {",
    "  if (!stdinEnded || !sigtermSeen) return;",
    "  clearInterval(keepAlive);",
    "  process.exit(143);",
    "};",
    "process.stdin.resume();",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync(process.env.PWF_STDIN_END, 'ended');",
    "  stdinEnded = true;",
    "  maybeExit();",
    "});",
    "process.stdin.on('data', (chunk) => {",
    "  buffer += chunk;",
    "  let index;",
    "  while ((index = buffer.indexOf('\\n')) >= 0) {",
    "    const line = buffer.slice(0, index);",
    "    buffer = buffer.slice(index + 1);",
    "    if (!line.trim()) continue;",
    "    let record; try { record = JSON.parse(line); } catch { continue; }",
    "    if (record.type === 'prompt' && !prompted) {",
    "      prompted = true;",
    "      fs.writeFileSync(process.env.PWF_READY, 'ready');",
    "    }",
    "  }",
    "});",
    "process.on('SIGTERM', () => {",
    "  fs.writeFileSync(process.env.PWF_SIGTERM, 'sigterm');",
    "  sigtermSeen = true;",
    "  maybeExit();",
    "});",
  ].join("\n") + "\n", { mode: 0o755 });

  const controller = new AbortController();
  const pending = runChild({
    cwd: project, agentDir: agent, model: "stub/model", thinking: "off",
    agent: WORKER, prompt: "abort task", mode: "rpc", spawnId: "spawn-rpc-abort",
    signal: controller.signal,
  });
  await waitFor(() => existsSync(readyFile), 4000, "rpc child prompt ready");
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "aborted");
  assert.equal(existsSync(stdinEndFile), true, "abort closed stdin");
  assert.equal(existsSync(sigtermFile), true, "abort sent SIGTERM");
});

test("runChild rpc ends immediately when the prompt is refused instead of waiting for agent_settled", { concurrency: false, timeout: 6000 }, async (t) => {
  const { project, agent, bin } = isolated(t);
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");',
    "let buffer = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    "  buffer += chunk;",
    "  let index;",
    "  while ((index = buffer.indexOf('\\n')) >= 0) {",
    "    const line = buffer.slice(0, index);",
    "    buffer = buffer.slice(index + 1);",
    "    if (!line.trim()) continue;",
    "    let record; try { record = JSON.parse(line); } catch { continue; }",
    "    if (record.type === 'prompt') {",
    "      emit({ type: 'response', id: record.id, command: 'prompt', success: false, error: 'provider unavailable' });",
    "    }",
    "  }",
    "});",
    "process.on('SIGTERM', () => {});",
    "setInterval(() => {}, 1000);",
  ].join("\n") + "\n", { mode: 0o755 });
  const started = Date.now();
  const result = await runChild({
    cwd: project, agentDir: agent, model: "stub/model", thinking: "off",
    agent: WORKER, prompt: "refused task", mode: "rpc", spawnId: "spawn-rpc-refused",
  });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /provider unavailable/);
  assert.ok(Date.now() - started < 3000, "refused prompt must not hang until agent_settled");
});

test("runChild rpc ends immediately on a handled prompt disposition and returns the note", { concurrency: false, timeout: 6000 }, async (t) => {
  const { project, agent, bin } = isolated(t);
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");',
    "let buffer = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    "  buffer += chunk;",
    "  let index;",
    "  while ((index = buffer.indexOf('\\n')) >= 0) {",
    "    const line = buffer.slice(0, index);",
    "    buffer = buffer.slice(index + 1);",
    "    if (!line.trim()) continue;",
    "    let record; try { record = JSON.parse(line); } catch { continue; }",
    "    if (record.type === 'prompt') {",
    "      emit({ type: 'response', id: record.id, command: 'prompt', success: true, data: { disposition: 'handled' } });",
    "    }",
    "  }",
    "});",
    "setInterval(() => {}, 1000);",
  ].join("\n") + "\n", { mode: 0o755 });
  const started = Date.now();
  const result = await runChild({
    cwd: project, agentDir: agent, model: "stub/model", thinking: "off",
    agent: WORKER, prompt: "handled task", mode: "rpc", spawnId: "spawn-rpc-handled",
  });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /handled/i);
  assert.match(result.error ?? "", /no run|without starting/i);
  assert.ok(Date.now() - started < 3000, "handled prompt must not wait for agent_settled");
});
