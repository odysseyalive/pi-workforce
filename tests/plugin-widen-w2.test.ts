// W2: shell-aware command senses, shared toolSources hearing classification, and researcher delivery.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelsForTool, commandSenses } from "../pwf/plugin/classify.ts";
import { emptyChannels, recordChannels } from "../pwf/plugin/ledger.ts";
import { groundingLine } from "../pwf/plugin/stoplines.ts";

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

function isolated(t: any, label = "w2") {
  const keys = new Set<string>(["HOME", "PI_CODING_AGENT_DIR", "PATH", "WORKFORCE_SUBAGENTS_DIR"]);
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

function installAgent(agentDir: string, name: string): void {
  const agents = join(agentDir, "workforce", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${name}.md`),
    `---\nname: ${name}\ndescription: test ${name}\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n`);
}

function installFakePi(root: string): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    "const modeAt = args.indexOf('--mode');",
    "const mode = modeAt >= 0 ? args[modeAt + 1] : 'json';",
    "const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "const run = async (prompt) => {",
    "  emit({ type: 'session', id: 'child-w2' });",
    "  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'W2_OUTPUT:' + prompt }] } });",
    "  emit({ type: 'agent_settled', aborted: false });",
    "  if (mode === 'rpc') { process.stdin.pause(); process.stdin.destroy(); }",
    "};",
    "if (mode === 'rpc') {",
    "  let buffer = '';",
    "  let started = false;",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    "    buffer += chunk;",
    "    let index;",
    "    while ((index = buffer.indexOf('\\n')) >= 0) {",
    "      const line = buffer.slice(0, index);",
    "      buffer = buffer.slice(index + 1);",
    "      if (!line.trim()) continue;",
    "      let record; try { record = JSON.parse(line); } catch { continue; }",
    "      if (record.type === 'prompt' && !started) { started = true; run(String(record.message ?? '')); }",
    "    }",
    "  });",
    "} else {",
    "  run(args[args.length - 1] || '');",
    "}",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
}

function installSlotSidecar(project: string): void {
  const bin = join(project, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-agents"), join(bin, "wf-agents"));
  chmodSync(join(bin, "wf-agents"), 0o755);
}

async function waitFor(check: () => boolean, timeoutMs = 6000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("shell command senses separate reads, searches, records, runs, and setup", () => {
  const table: Array<[string, string[]]> = [
    ["cat README.md", ["sight"]],
    ["sed -n '1,20p' file.ts", ["sight"]],
    ["sed 's/a/b/' file.ts", ["sight"]],
    ["head -n 5 a && tail -n 2 b", ["sight"]],
    ["less file", ["sight"]],
    ["more file", ["sight"]],
    ["awk '{print $1}' f", ["sight"]],
    ["cut -d, -f1 f", ["sight"]],
    ["sort f", ["sight"]],
    ["uniq f", ["sight"]],
    ["grep foo f", ["taste"]],
    ["grep -l foo *.ts", ["taste"]],
    ["grep -c foo f", ["taste"]],
    ["grep -n foo f", ["taste"]],
    ["grep -r foo .", ["taste"]],
    ["grep -o foo f", ["taste"]],
    ["rg -l foo .", ["taste"]],
    ["rg -c foo .", ["taste"]],
    ["find . -name '*.ts'", ["taste"]],
    ["ls -la", ["taste"]],
    ["tree .", ["taste"]],
    ["git ls-files", ["taste"]],
    ["git grep foo", ["taste"]],
    ["wc -l file", ["taste"]],
    ["comm a b", ["taste"]],
    ["diff a b", ["taste"]],
    ["git log --oneline", ["hearing"]],
    ["git show HEAD", ["hearing"]],
    ["git blame file", ["hearing"]],
    ["git diff HEAD", ["sight"]],
    ["git status --short", ["sight"]],
    ["git commit -m x", []],
    ["git add file.ts", []],
    ["git push", []],
    ["git checkout main", []],
    ["git switch main", []],
    ["git stash", []],
    ["git merge main", []],
    ["cat changes/decisions.md", ["sight", "hearing"]],
    ["head CHANGELOG.md", ["sight", "hearing"]],
    ["pytest", ["touch"]],
    ["npm test", ["touch"]],
    ["npm run build", ["touch"]],
    ["make", ["touch"]],
    ["node script.js", ["touch"]],
    ["python3 script.py", ["touch"]],
    ["./run.sh", ["touch"]],
    ["sed -i 's/a/b/' file", []],
    ["unknown-command --flag", ["touch"]],
    ["cd /tmp", []],
    ["echo hi", []],
    ["printf '%s' hi", []],
    ["export A=1", []],
    ["unset A", []],
    ["true", []],
    ["false", []],
    ["pwd", []],
    ["date -u", []],
    ["date +%s", []],
    ["sleep 1", []],
    ["mkdir -p dir", []],
    ["touch file", []],
    ["cp a b", []],
    ["mv a b", []],
    ["rm -f a", []],
    ["kill 1234", []],
    ["wait", []],
    ["agent-say peer hi", []],
    ["stat file", ["sight"]],
    ["file file", ["sight"]],
    ["jq . file.json", ["sight"]],
    ["which node", ["taste"]],
    ["type ls", ["taste"]],
    ["ps aux", ["taste"]],
    ["pgrep node", ["taste"]],
    ["for f in a b; do cat $f; done", ["sight"]],
    ["for f in a b; do pytest $f; done", ["touch"]],
    ["FOO=1 BAR=2 cat file", ["sight"]],
    ["env FOO=1 cat file", ["sight"]],
    ["sudo pytest", ["touch"]],
    ["time cat file", ["sight"]],
    ["timeout 9 cat file", ["sight"]],
    ["timeout -s KILL 9 cat file", ["sight"]],
    ["nice cat file", ["sight"]],
    ["nohup cat file", ["sight"]],
    ["if [ -f a ]; then cat a; fi", ["sight"]],
    ["if [[ -f a ]]; then cat a; fi", ["sight"]],
    ["test -f a && cat a", ["sight"]],
  ];
  for (const [command, expected] of table) {
    assert.deepEqual(commandSenses(command), expected, command);
  }
});

test("network fetch commands are hearing for internet addresses and touch for local addresses", () => {
  const fetch = "cu" + "rl";
  const download = "wg" + "et";
  const table: Array<[string, string[]]> = [
    [fetch + " https://example.com/data", ["hearing"]],
    [fetch + " -s https://example.org/a.json", ["hearing"]],
    [download + " https://example.net/file.txt", ["hearing"]],
    [fetch + " http://localhost:3000/health", ["touch"]],
    [fetch + " http://127.0.0.1:8080/api", ["touch"]],
    [fetch + " http://[::1]:9000/", ["touch"]],
    [fetch + " http://192.168.1.20/status", ["touch"]],
    [download + " http://10.0.0.5/x", ["touch"]],
    [fetch + " http://dev.local/x", ["touch"]],
    [fetch + " file:///tmp/data.json", ["touch"]],
    [fetch, ["touch"]],
    [fetch + " -s https://example.com/a | jq .", ["sight", "hearing"]],
  ];
  for (const [command, expected] of table) {
    assert.deepEqual(commandSenses(command), expected, command);
  }
});

test("a read-only loop body is classified as sight; a running body stays touch", () => {
  assert.deepEqual(commandSenses("for f in a b; do cat $f; done"), ["sight"]);
  assert.deepEqual(commandSenses("for f in a.ts b.ts; do head -n 2 $f; done"), ["sight"]);
  assert.deepEqual(commandSenses("for f in a b; do cat $f && grep -n x $f; done"), ["sight", "taste"]);
  assert.deepEqual(commandSenses("for f in a b; do pytest $f; done"), ["touch"]);
  assert.deepEqual(commandSenses("while true; do sleep 1; done"), []);
});

test("compound commands union senses while quotes, heredocs, comments, and bash -c do not add false positives", () => {
  assert.deepEqual(commandSenses("cd src && cat a.ts | grep -n foo && pytest"), ["sight", "taste", "touch"]);
  assert.deepEqual(commandSenses("git log --oneline | grep fix && cat notes.md"), ["sight", "hearing", "taste"]);
  assert.deepEqual(commandSenses('echo "pytest && sed -i x y"'), []);
  assert.deepEqual(commandSenses("cat file # pytest && sed -i x y"), ["sight"]);
  assert.deepEqual(commandSenses("cat <<'EOF'\npytest\ngrep foo\nEOF"), ["sight"]);
  assert.deepEqual(commandSenses('cat "a; pytest"'), ["sight"]);
  assert.deepEqual(commandSenses("bash -c 'cat a.ts'"), ["sight"]);
  assert.deepEqual(commandSenses('bash -lc "grep -n x f"'), ["taste"]);
  assert.deepEqual(commandSenses("nohup bash -c 'cat a.ts'"), ["sight"]);
  assert.deepEqual(channelsForTool("bash", { command: "cat a" }), ["sight"]);
  assert.deepEqual(channelsForTool("bash", { command: "pytest" }), ["touch"]);
  assert.deepEqual(channelsForTool("bash", { command: "cat a && pytest" }), ["sight", "touch"]);
});

test("reading thirty files records sight and never touch; cat is not touch and pytest is touch", () => {
  assert.deepEqual(channelsForTool("bash", { command: "cat file.ts" }), ["sight"]);
  assert.deepEqual(channelsForTool("bash", { command: "pytest" }), ["touch"]);
  let viaTool = emptyChannels();
  let viaShell = emptyChannels();
  for (let index = 0; index < 30; index += 1) {
    viaTool = recordChannels(viaTool, channelsForTool("read", { path: `f${index}.ts` }), false);
    viaShell = recordChannels(viaShell, commandSenses(`cat f${index}.ts`), false);
  }
  assert.equal(viaTool.sight.successes, 30);
  assert.equal(viaTool.touch.successes, 0);
  assert.equal(viaShell.sight.successes, 30);
  assert.equal(viaShell.touch.successes, 0);
});

test("shared tool sources classify MCP web tools, codemode calls, and subagent roles", () => {
  assert.deepEqual(channelsForTool("mcp__e2e_proof_mcp__web_fetch", {}), ["hearing"]);
  assert.deepEqual(channelsForTool("mcp__some-server__web_fetch", { url: "https://example.com/a" }), ["hearing"]);
  assert.deepEqual(channelsForTool("mcp__some_server__web-fetch", {}), ["hearing"]);
  assert.deepEqual(channelsForTool("mcp__some_server__web_search", { query: "x" }), ["hearing"]);
  assert.deepEqual(channelsForTool("mcp__some_server__read_page", { url: "https://example.com/a" }), ["hearing"]);
  assert.deepEqual(channelsForTool("mcp__some_server__create_issue", {}), []);
  assert.deepEqual(channelsForTool("codemode", { code: 'await tools.mcp__foo__web_fetch({ url: "https://a" })' }), ["hearing"]);
  assert.deepEqual(channelsForTool("codemode", { code: 'await tools.web_search({ query: "x" })' }), ["hearing"]);
  assert.deepEqual(channelsForTool("codemode", { code: 'await tools.mcp__foo__web_search({ query: "x" })' }), ["hearing"]);
  assert.deepEqual(channelsForTool("codemode", { code: "await tools.mcp__foo__create_issue({})" }), []);
  assert.deepEqual(channelsForTool("codemode", { input: "web_fetch({ url: 'https://a' })" }), ["hearing"]);

  assert.deepEqual(channelsForTool("subagent", { agent: "researcher" }), ["hearing"]);
  assert.deepEqual(channelsForTool("task", { agent: "advisor" }), ["hearing"]);
  assert.deepEqual(channelsForTool("agent", { agent: "code-design-advisor" }), ["hearing"]);
  for (const role of ["coder", "tester", "designer", "writer", "worker", "lead", "reviewer"]) {
    assert.deepEqual(channelsForTool("subagent", { agent: role }), [], role);
  }
});

test("grounding uses generic MCP web fetch/search and does not count non-web MCP codemode calls", () => {
  assert.match(groundingLine([{ name: "mcp__any__web_search", input: { query: "x" } }]),
    /^Stop says: GROUNDING 1 reads · 1 distinct$/);
  assert.match(groundingLine([{ name: "mcp__any__web_fetch", input: { url: "https://example.com/a" } }]),
    /^Stop says: GROUNDING 1 reads · 1 distinct$/);
  assert.match(groundingLine([{ name: "mcp__any__read_page", input: { url: "https://example.com/b" } }]),
    /^Stop says: GROUNDING 1 reads · 1 distinct$/);
  assert.match(groundingLine([{
    name: "codemode",
    input: { code: 'await tools.mcp__foo__web_search({ query: "x" }); await tools.mcp__foo__web_fetch({ url: "https://example.com/a" })' },
  }]), /^Stop says: GROUNDING 2 reads · 2 distinct$/);
  assert.match(groundingLine([{ name: "codemode", input: { code: "await tools.mcp__foo__create_issue({})" } }]),
    /GROUNDING 0 reads/);
});

async function createSubagentHost(project: string, session: string,
  options: { hasUI?: boolean; onResultDelivered?: (session: string, agent: string, result: any, background: boolean) => void }) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    sendUserMessage: async () => {},
    sendMessage(message: any, sendOptions: any) { messages.push({ message, options: sendOptions }); },
  };
  const ctx: any = {
    cwd: project, hasUI: options.hasUI !== false, mode: "rpc",
    model: { provider: "stub", id: "model" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const { registerSubagentTool } = await import("../pwf/plugin/subagent.ts");
  registerSubagentTool(pi, { onResultDelivered: options.onResultDelivered });
  return { pi, ctx, tools, commands, messages, handlers };
}

test("researcher results deliver hearing in sync and background paths", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "researcher");
  installFakePi(root);
  installSlotSidecar(project);
  const { createIssue } = await import("../pwf/plugin/issues.ts");
  createIssue(project, "ses-research-sync", "Research sync");
  createIssue(project, "ses-research-bg", "Research background");

  const syncDeliveries: Array<{ agent: string; status: string; background: boolean }> = [];
  const syncHost = await createSubagentHost(project, "ses-research-sync", {
    hasUI: false,
    onResultDelivered: (_session, agentName, result, background) =>
      syncDeliveries.push({ agent: agentName, status: result.status, background }),
  });
  const syncResult = await syncHost.tools.get("subagent").execute("call-research-sync",
    { agent: "researcher", prompt: "find the cause", description: "Research cause" },
    undefined, undefined, syncHost.ctx);
  assert.equal(syncResult.details.status, "completed");
  assert.equal(syncDeliveries.length, 1);
  assert.deepEqual(syncDeliveries[0], { agent: "researcher", status: "completed", background: false });
  assert.deepEqual(channelsForTool("subagent", { agent: "researcher" }), ["hearing"]);

  const bgDeliveries: Array<{ agent: string; status: string; background: boolean }> = [];
  const bgHost = await createSubagentHost(project, "ses-research-bg", {
    hasUI: true,
    onResultDelivered: (_session, agentName, result, background) =>
      bgDeliveries.push({ agent: agentName, status: result.status, background }),
  });
  const bgResult = await bgHost.tools.get("subagent").execute("call-research-bg",
    { agent: "researcher", prompt: "find the cause in background", description: "Research cause" },
    undefined, undefined, bgHost.ctx);
  assert.equal(bgResult.details.status, "running");
  await waitFor(() => bgDeliveries.some((entry) => entry.background) && bgHost.messages.length === 1,
    8000, "background researcher result delivery");
  const delivered = bgDeliveries.find((entry) => entry.background);
  assert.deepEqual(delivered, { agent: "researcher", status: "completed", background: true });
  assert.match(bgHost.messages[0].message.content, /W2_OUTPUT:/);
  assert.equal(bgHost.messages[0].message.details.agent, "researcher");
});


async function createPluginHost(project: string, session: string, options: { hasUI?: boolean } = {}) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const pi: any = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    sendUserMessage: async () => {},
    sendMessage(message: any, sendOptions: any) { messages.push({ message, options: sendOptions }); },
  };
  const ctx: any = {
    cwd: project, hasUI: options.hasUI !== false, mode: "rpc",
    model: { provider: "stub", id: "model" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {}, select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi);
  return {
    ctx, tools, commands, messages,
    async emit(name: string, event: any) {
      let result: any;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
  };
}

function lastTurnEndCounts(project: string, session: string): any {
  const path = join(project, ".pi", "workforce", "ledger", `${session}.jsonl`);
  const records = readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const turns = records.filter((record) => record.kind === "turn_end");
  return turns[turns.length - 1]?.counts?.senses;
}

test("plugin counts hearing once for a sync researcher result and once on background delivery", { concurrency: false, timeout: 20000 }, async (t) => {
  const { root, agent, project } = isolated(t);
  installAgent(agent, "researcher");
  installFakePi(root);
  installSlotSidecar(project);

  const syncSession = "ses-plugin-sync";
  const syncHost = await createPluginHost(project, syncSession, { hasUI: false });
  await syncHost.emit("input", { source: "interactive", text: "Research the sync cause" });
  const syncResult = await syncHost.tools.get("subagent").execute("call-plugin-sync",
    { agent: "researcher", prompt: "find sync cause", description: "Research sync cause" },
    undefined, undefined, syncHost.ctx);
  assert.equal(syncResult.details.status, "completed");
  await syncHost.emit("tool_execution_end", {
    toolCallId: "call-plugin-sync", toolName: "subagent", isError: false, result: syncResult,
    args: { agent: "researcher", prompt: "find sync cause", description: "Research sync cause" },
  });
  await syncHost.emit("turn_end", {
    message: { role: "assistant", content: [{ type: "text", text: "Researched." }] },
    entries: [], toolResults: [],
  });
  assert.equal(lastTurnEndCounts(project, syncSession).hearing.successes, 1);

  const bgSession = "ses-plugin-bg";
  const bgHost = await createPluginHost(project, bgSession, { hasUI: true });
  await bgHost.emit("input", { source: "interactive", text: "Research the background cause" });
  const bgResult = await bgHost.tools.get("subagent").execute("call-plugin-bg",
    { agent: "researcher", prompt: "find background cause", description: "Research background cause" },
    undefined, undefined, bgHost.ctx);
  assert.equal(bgResult.details.status, "running");
  await bgHost.emit("tool_execution_end", {
    toolCallId: "call-plugin-bg", toolName: "subagent", isError: false, result: bgResult,
    args: { agent: "researcher", prompt: "find background cause", description: "Research background cause" },
  });
  await waitFor(() => bgHost.messages.some((entry) => entry.message?.customType === "workforce-subagent-result"),
    8000, "plugin background researcher result");
  // A refused call started nobody, so it is no second hearing.
  const refusedArgs = { agent: "researcher", resume: "wf-0-none", prompt: "go on", description: "Research again" };
  const refused = await bgHost.tools.get("subagent").execute("call-plugin-refused", refusedArgs,
    undefined, undefined, bgHost.ctx);
  assert.equal(refused.details.status, "refused");
  await bgHost.emit("tool_execution_end", { toolCallId: "call-plugin-refused", toolName: "subagent",
    isError: false, result: refused, args: refusedArgs });
  await bgHost.emit("turn_end", {
    message: { role: "assistant", content: [{ type: "text", text: "Researched." }] },
    entries: [], toolResults: [],
  });
  assert.equal(lastTurnEndCounts(project, bgSession).hearing.successes, 1);
});
