// Two parallel subagent calls with a limit of one: the second child must not start until the first ends.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { createIssue } from "../pwf/plugin/issues.ts";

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

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("subagent tool queues a spawn past the concurrency cap", { concurrency: false, timeout: 10000 }, async (t) => {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH,
    LIMIT: process.env.PI_WORKFORCE_SUBAGENTS,
    STARTS: process.env.PWF_TEST_STARTS,
    RELEASE: process.env.PWF_TEST_RELEASE,
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwf-subagent-limit-"));
  const project = path.join(root, "project");
  const agent = path.join(root, "agent");
  fs.mkdirSync(project, { recursive: true });
  t.after(() => {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("PATH", saved.PATH);
    restoreEnv("PI_WORKFORCE_SUBAGENTS", saved.LIMIT);
    restoreEnv("PWF_TEST_STARTS", saved.STARTS);
    restoreEnv("PWF_TEST_RELEASE", saved.RELEASE);
    fs.rmSync(root, { recursive: true, force: true });
  });

  process.env.HOME = path.join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_SUBAGENTS = "1";
  const agents = path.join(agent, "workforce", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, "worker.md"),
    "---\nname: worker\ndescription: queue test\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");

  const starts = path.join(root, "starts.txt");
  const release = path.join(root, "release");
  process.env.PWF_TEST_STARTS = starts;
  process.env.PWF_TEST_RELEASE = release;
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "pi"), [
    "#!/bin/sh",
    "prompt=\"\"",
    "for arg in \"$@\"; do prompt=\"$arg\"; done",
    "printf '%s\\n' \"$prompt\" >> \"$PWF_TEST_STARTS\"",
    "if [ \"$prompt\" = \"hold\" ]; then",
    "  while [ ! -f \"$PWF_TEST_RELEASE\" ]; do sleep 0.02; done",
    "fi",
    "printf '%s\\n' '{\"type\":\"session\",\"id\":\"child-1\"}' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}'",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");

  createIssue(project, "session-one", "Run two workers");
  const tools = new Map<string, any>();
  const pi = {
    on() {},
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    sendUserMessage: async () => {},
  };
  const { registerSubagentTool } = await import("../pwf/plugin/subagent.ts");
  registerSubagentTool(pi as any);
  const ctx = {
    cwd: project,
    sessionManager: { getSessionId: () => "session-one" },
    model: { provider: "stub", id: "stub" },
    thinkingLevel: "off",
  };
  const run = (prompt: string) => tools.get("subagent").execute(
    "call-" + prompt, { agent: "worker", prompt, description: "queue test" }, undefined, undefined, ctx);
  const first = run("hold");
  try {
    await waitFor(() => fs.existsSync(starts) && fs.readFileSync(starts, "utf8").includes("hold\n"));
    const second = run("second");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(fs.readFileSync(starts, "utf8").trim().split("\n"), ["hold"]);
    fs.writeFileSync(release, "go\n");
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.details.status, "completed");
    assert.equal(two.details.status, "completed");
    assert.equal(one.details.limit, 1);
    assert.equal(two.details.limit, 1);
    assert.deepEqual(fs.readFileSync(starts, "utf8").trim().split("\n"), ["hold", "second"]);
  } finally {
    fs.writeFileSync(release, "go\n");
    await first.catch(() => undefined);
  }
});
