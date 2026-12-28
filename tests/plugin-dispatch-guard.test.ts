// Main-session first-file-change dispatch guard and repeating delegation reminder.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absorbSessionChecklist, createIssue, loadLatestWork, writeQueueFile } from "../pwf/plugin/issues.ts";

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

function isolated(t: any, options: { agents?: boolean; env?: Record<string, string> } = {}) {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_WORKFORCE_") || key === "PWF_WORKFORCE_EXTENSION") {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  for (const key of ["HOME", "PI_CODING_AGENT_DIR"]) saved.set(key, process.env[key]);
  const root = mkdtempSync(join(tmpdir(), "pwf-dispatch-guard-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  for (const directory of [home, agent, project, join(project, ".pi", "agents")]) {
    mkdirSync(directory, { recursive: true });
  }
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_GATE = "off";
  process.env.PI_WORKFORCE_JURY = "off";
  process.env.PI_WORKFORCE_BG = "off";
  for (const [key, value] of Object.entries(options.env || {})) process.env[key] = value;
  if (options.agents !== false) {
    for (const [name, description] of [
      ["coder", "implement or repair code"],
      ["writer", "draft or revise prose"],
      ["designer", "design interface and layout"],
    ]) {
      writeFileSync(join(project, ".pi", "agents", `${name}.md`),
        `---\nname: ${name}\ndescription: ${description}\ntools: [read, edit]\nspawn: false\nreadonly: false\n---\n${description}\n`);
    }
  }
  t.after(() => {
    for (const [key, value] of saved) restoreEnv(key, value);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, agent, project, session: "ses-guard" };
}

async function createHost(t: any, options: { agents?: boolean; env?: Record<string, string> } = {}) {
  const { root, project, session, agent } = isolated(t, options);
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const ctx = {
    cwd: project, hasUI: false, mode: "print",
    model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: { getSessionId: () => session },
    ui: { notify() {}, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
    abort: async () => {},
  };
  const pi = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(_tool: any) {},
    registerCommand(_name: string, _command: any) {},
    sendUserMessage: async () => {},
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce(pi as any);
  let calls = 0;
  return {
    root, project, agent, ctx, session,
    async emit(name: string, event: any) {
      let result: any;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
    async input(text: string) {
      await this.emit("input", { source: "interactive", text });
      return loadLatestWork(project, session)!.issue.id;
    },
    async toolCall(toolName: string, input: any) {
      calls += 1;
      return this.emit("tool_call", { toolCallId: `call-${calls}`, toolName, input });
    },
    async toolResult(toolName: string, content: any[] = [{ type: "text", text: "ok" }]) {
      calls += 1;
      return this.emit("tool_result", {
        toolCallId: `call-${calls}`, toolName, content,
      });
    },
    async turnEnd(reply: string) {
      const event: any = {
        message: { role: "assistant", content: [{ type: "text", text: reply }] },
        entries: [], toolResults: [],
      };
      const result = await this.emit("turn_end", event);
      return { result, entries: result?.entries ?? event.entries };
    },
  };
}

test("first edit is blocked once, the exact retry and later edits pass", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  await host.input("Implement the feature");
  const input = { path: "src/app.ts", oldText: "a", newText: "b" };
  const first = await host.toolCall("edit", input);
  assert.equal(first?.block, true);
  assert.match(first?.reason ?? "", /coder/);
  assert.match(first?.reason ?? "", /writer/);
  assert.match(first?.reason ?? "", /designer/);
  assert.match(first?.reason ?? "", /retry is allowed/i);
  assert.match(first?.reason ?? "", /no later change/i);

  const retry = await host.toolCall("edit", input);
  assert.equal(retry, undefined, "the exact retry passes");
  const later = await host.toolCall("edit", { path: "src/other.ts", oldText: "a", newText: "b" });
  assert.equal(later, undefined, "later changes in the same work item pass");
});

test("write-style tools and bash file writes are guarded", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  const cases: Array<[string, any]> = [
    ["write", { path: "notes.md", content: "x" }],
    ["bash", { command: "sed -i 's/a/b/' src/app.ts" }],
    ["bash", { command: "perl -pi -e 's/a/b/' src/app.ts" }],
    ["bash", { command: "echo hi > out.txt" }],
    ["bash", { command: "echo hi >> out.txt" }],
    ["bash", { command: "cat > out.txt <<'EOF'\nhello\nEOF" }],
    ["bash", { command: "python3 - <<'EOF'\nopen('x.py', 'w').write('a')\nEOF" }],
    ["bash", { command: "node -e \"require('fs').writeFileSync('x.js','a')\"" }],
    ["bash", { command: "ruby -e \"File.write('x.rb','a')\"" }],
    ["bash", { command: "perl -e \"open(my $f, '>', 'x.pl'); print $f 'a'\"" }],
    ["bash", { command: "printf hi | tee out.txt" }],
  ];
  for (const [tool, input] of cases) {
    await host.input("Work on " + JSON.stringify(input));
    const result = await host.toolCall(tool, input);
    assert.equal(result?.block, true, `${tool} ${JSON.stringify(input)}`);
  }
});

test("children and projects with no agents are never blocked", { concurrency: false }, async (t) => {
  for (const env of [
    { PI_WORKFORCE_DEPTH: "1" },
    { PI_WORKFORCE_CHILD: "coder" },
    { PI_WORKFORCE_JUROR: "1" },
  ]) {
    const host = await createHost(t, { env });
    createIssue(host.project, host.session, "Implement the feature");
    const result = await host.toolCall("edit", { path: "src/app.ts", oldText: "a", newText: "b" });
    assert.equal(result, undefined, JSON.stringify(env));
  }
  const noAgents = await createHost(t, { agents: false });
  await noAgents.input("Implement the feature");
  const edit = await noAgents.toolCall("edit", { path: "src/app.ts", oldText: "a", newText: "b" });
  assert.equal(edit, undefined);
  const bash = await noAgents.toolCall("bash", { command: "echo hi > out.txt" });
  assert.equal(bash, undefined);
});

test("Workforce files, wf-asks, outside-project and scratch paths are exempt", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  const outside = join(host.root, "elsewhere", "file.ts");
  const scratch = join(host.project, ".tmp-scratch", "note.txt");
  const cases: Array<[string, any]> = [
    ["edit", { path: ".pi/workforce/asks/ses-guard.i1.json", oldText: "a", newText: "b" }],
    ["write", { path: ".pi/workforce/notes.md", content: "x" }],
    ["edit", { path: "wf-asks.notes.txt", oldText: "a", newText: "b" }],
    ["edit", { path: outside, oldText: "a", newText: "b" }],
    ["edit", { path: scratch, oldText: "a", newText: "b" }],
    ["bash", { command: "echo hi > .pi/workforce/notes.txt" }],
    ["bash", { command: `sed -i 's/a/b/' ${outside}` }],
    ["bash", { command: `echo hi > ${scratch}` }],
    ["bash", { command: "echo hi > /tmp/pwf-outside-scratch.txt" }],
    ["bash", { command: "echo hi > wf-asks.out" }],
    ["bash", { command: 'echo hi > "$OUT_FILE"' }],
    ["bash", { command: 'cat > "$OUT_FILE" <<\'EOF\'\nhello\nEOF' }],
  ];
  for (const [tool, input] of cases) {
    await host.input("Exempt target " + JSON.stringify(input));
    const result = await host.toolCall(tool, input);
    assert.equal(result, undefined, `${tool} ${JSON.stringify(input)}`);
  }
});

test("a subagent call counts as dispatching for the work item", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  await host.input("Implement the feature");
  await host.toolCall("subagent", { agent: "coder", prompt: "do it", description: "code" });
  assert.equal(await host.toolCall("edit", { path: "src/app.ts", oldText: "a", newText: "b" }), undefined);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(await host.toolResult(i % 2 ? "bash" : "read"), undefined, "no reminder after dispatch");
  }

  await host.input("Implement another feature");
  await host.toolResult("subagent");
  assert.equal(await host.toolCall("write", { path: "src/app.ts", content: "x" }), undefined);
});

test("the guard re-arms for each new work-list item, not per turn or prompt wording", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  const issueId = await host.input("Continue from the handoff");
  const asksPath = join(host.project, ".pi", "workforce", "asks", `${host.session}.${issueId}.json`);
  const asks = JSON.parse(readFileSync(asksPath, "utf8"));
  asks.items = [
    { ask: "alpha", status: "open" },
    { ask: "beta", status: "open" },
  ];
  writeFileSync(asksPath, JSON.stringify(asks, null, 2) + "\n");
  absorbSessionChecklist(host.project, host.session, issueId);
  writeQueueFile(host.project, host.session, issueId);

  await host.turnEnd("Ready.");
  const alpha = await host.toolCall("edit", { path: "src/alpha.ts", oldText: "a", newText: "b" });
  assert.equal(alpha?.block, true, "first work-list item is guarded");
  assert.equal(await host.toolCall("edit", { path: "src/alpha.ts", oldText: "a", newText: "b" }), undefined);
  await host.turnEnd("Plan alpha.");
  const alphaWork = await host.toolCall("edit", { path: "src/alpha.ts", oldText: "b", newText: "c" });
  assert.equal(alphaWork, undefined, "plan-to-work transition for the same item does not re-arm");

  const after = JSON.parse(readFileSync(asksPath, "utf8"));
  after.items = after.items.map((item: any) => item.ask === "alpha"
    ? { ...item, status: "done", proof: "test" } : item);
  writeFileSync(asksPath, JSON.stringify(after, null, 2) + "\n");
  absorbSessionChecklist(host.project, host.session, issueId);
  writeQueueFile(host.project, host.session, issueId);
  await host.turnEnd("Finished alpha.");
  await host.turnEnd("Plan beta.");
  const beta = await host.toolCall("edit", { path: "src/beta.ts", oldText: "a", newText: "b" });
  assert.equal(beta?.block, true, "second work-list item re-arms the guard");
  assert.equal(await host.toolCall("edit", { path: "src/beta.ts", oldText: "a", newText: "b" }), undefined);

  await host.input("[agent-msg from=peer re=12345678/i1] look at src/peer.ts");
  const peer = await host.toolCall("edit", { path: "src/peer.ts", oldText: "a", newText: "b" });
  assert.equal(peer?.block, true, "peer wording behaves the same as a direct ask");

  await host.input("Fix the typo in README.md.");
  const direct = await host.toolCall("edit", { path: "README.md", oldText: "a", newText: "b" });
  assert.equal(direct?.block, true, "direct ask behaves the same");
});

test("the reminder repeats every 15 bash/read/edit calls without a dispatch and re-arms per item", { concurrency: false }, async (t) => {
  const host = await createHost(t);
  await host.input("Implement the feature");
  const names = ["read", "bash", "edit"];
  for (let i = 0; i < 14; i += 1) {
    assert.equal(await host.toolResult(names[i % names.length]), undefined, `call ${i + 1}`);
  }
  const fifteenth = await host.toolResult("bash");
  assert.match(JSON.stringify(fifteenth ?? {}), /\[workforce delegation\]/);
  assert.match(JSON.stringify(fifteenth ?? {}), /15 tool calls/);
  for (let i = 0; i < 14; i += 1) {
    assert.equal(await host.toolResult(names[i % names.length]), undefined, `after first reminder ${i + 1}`);
  }
  const thirtieth = await host.toolResult("edit");
  assert.match(JSON.stringify(thirtieth ?? {}), /\[workforce delegation\]/);
  assert.match(JSON.stringify(thirtieth ?? {}), /30 tool calls/);

  await host.toolResult("subagent");
  for (let i = 0; i < 20; i += 1) {
    assert.equal(await host.toolResult("bash"), undefined, "dispatch suppresses reminders");
  }

  await host.input("A new issue with the same wording");
  for (let i = 0; i < 14; i += 1) {
    assert.equal(await host.toolResult(names[i % names.length]), undefined, `new item ${i + 1}`);
  }
  const fresh = await host.toolResult("read");
  assert.match(JSON.stringify(fresh ?? {}), /\[workforce delegation\]/);
  assert.match(JSON.stringify(fresh ?? {}), /15 tool calls/);
});
