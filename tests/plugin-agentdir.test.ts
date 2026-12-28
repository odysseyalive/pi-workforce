// A normal Pi launch does not set PI_CODING_AGENT_DIR; the user's files are then in ~/.pi/agent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { agentDir } from "../pwf/plugin/config.ts";
import { discoverAgents } from "../pwf/plugin/agents.ts";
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

function isolatedUnset(t: any): { root: string; home: string; project: string } {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH,
    ARGS: process.env.PWF_TEST_ARGS_FILE,
    SUBAGENTS_DIR: process.env.WORKFORCE_SUBAGENTS_DIR,
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwf-agentdir-test-"));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  process.env.HOME = home;
  delete process.env.PI_CODING_AGENT_DIR;
  process.env.WORKFORCE_SUBAGENTS_DIR = path.join(root, "subagents");
  t.after(() => {
    restoreEnv("HOME", saved.HOME);
    restoreEnv("PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR);
    restoreEnv("PATH", saved.PATH);
    restoreEnv("PWF_TEST_ARGS_FILE", saved.ARGS);
    restoreEnv("WORKFORCE_SUBAGENTS_DIR", saved.SUBAGENTS_DIR);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, home, project };
}

test("agentDir falls back to ~/.pi/agent when PI_CODING_AGENT_DIR is unset", { concurrency: false }, (t) => {
  const { home, project } = isolatedUnset(t);
  const expected = path.join(home, ".pi", "agent");
  assert.equal(agentDir(), expected);

  const agentsDir = path.join(expected, "workforce", "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, "fallback.md"),
    "---\nname: fallback\ndescription: fallback test\ntools: [read]\n---\nBody\n");
  assert.equal(discoverAgents(project).some((agent) => agent.name === "fallback"), true);
});

test("agentDir honors PI_CODING_AGENT_DIR when it is set", { concurrency: false }, (t) => {
  const { root } = isolatedUnset(t);
  const configured = path.join(root, "configured-agent");
  process.env.PI_CODING_AGENT_DIR = configured;
  assert.equal(agentDir(), configured);
});

test("agentDir reads a ~ and a file address as Pi does", { concurrency: false }, (t) => {
  const { root, home } = isolatedUnset(t);
  for (const [written, meant] of [["~", home], ["~/x", path.join(home, "x")], ["~//x", path.join(home, "x")],
    ["~/../y", path.join(root, "y")], ["~x", "~x"], ["a/~/x", "a/~/x"], ["agent", "agent"],
    ["file:///a%20b/c", "/a b/c"], ["", path.join(home, ".pi", "agent")]]) {
    process.env.PI_CODING_AGENT_DIR = written;
    assert.equal(agentDir(), meant, written);
  }
});

test("no plugin module reads PI_CODING_AGENT_DIR without the fallback helper", () => {
  const directory = path.dirname(agentDirSource());
  for (const name of fs.readdirSync(directory).filter((file) => file.endsWith(".ts") && file !== "config.ts")) {
    const source = fs.readFileSync(path.join(directory, name), "utf8");
    assert.equal(source.includes("PI_CODING_AGENT_DIR"), false,
      `${name} builds a path directly from PI_CODING_AGENT_DIR`);
  }
});

function agentDirSource(): string {
  return path.join(import.meta.dirname, "..", "pwf", "plugin", "config.ts");
}

test("subagent spawn passes the fallback agent dir when the variable is unset", { concurrency: false }, async (t) => {
  const { root, home, project } = isolatedUnset(t);
  const expectedAgentDir = path.join(home, ".pi", "agent");
  const agentsDir = path.join(expectedAgentDir, "workforce", "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, "worker.md"),
    "---\nname: worker\ndescription: fallback worker\ntools: [read]\nspawn: false\nreadonly: true\n---\nWork.\n");

  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const argsFile = path.join(root, "args.txt");
  const stub = [
    "#!/bin/sh",
    "printf '%s\\n' \"$@\" > \"$PWF_TEST_ARGS_FILE\"",
    "printf '%s\\n' '{\"type\":\"session\",\"id\":\"child-1\"}' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}'",
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(bin, "pi"), stub, { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");
  process.env.PWF_TEST_ARGS_FILE = argsFile;

  createIssue(project, "session-one", "Spawn a worker");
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
  const result = await tools.get("subagent").execute("call-1",
    { agent: "worker", prompt: "say ok", description: "fallback dir test" }, undefined, undefined, ctx);
  assert.equal(result.details.status, "completed");
  const args = fs.readFileSync(argsFile, "utf8").trim().split("\n");
  const at = args.indexOf("--agent-dir");
  assert.ok(at >= 0, "child invocation has no --agent-dir");
  assert.equal(args[at + 1], expectedAgentDir);
  assert.equal(args.includes("undefined"), false);
  assert.equal(fs.existsSync(path.join(project, "undefined")), false);
});
