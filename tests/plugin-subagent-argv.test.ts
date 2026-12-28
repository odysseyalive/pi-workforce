import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("runChild omits --no-context-files for write/test agents and keeps it for readonly agents", { concurrency: false, timeout: 10000 }, async (t) => {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH,
    CHILD: process.env.PI_WORKFORCE_CHILD,
    JUROR: process.env.PI_WORKFORCE_JUROR,
    DEPTH: process.env.PI_WORKFORCE_DEPTH,
    PARENT: process.env.PI_WORKFORCE_PARENT,
    STEPS: process.env.PI_WORKFORCE_STEPS,
    LOCKS: process.env.GIT_OPTIONAL_LOCKS,
    PROVIDER_EXTENSION: process.env.PWF_PROVIDER_EXTENSION,
    WORKFORCE_EXTENSION: process.env.PWF_WORKFORCE_EXTENSION,
  };
  const root = mkdtempSync(join(tmpdir(), "pwf-subagent-argv-"));
  const project = join(root, "project");
  const agent = join(root, "agent");
  const bin = join(root, "bin");
  const argvFile = join(root, "argv.jsonl");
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
    restoreEnv("GIT_OPTIONAL_LOCKS", saved.LOCKS);
    restoreEnv("PWF_PROVIDER_EXTENSION", saved.PROVIDER_EXTENSION);
    restoreEnv("PWF_WORKFORCE_EXTENSION", saved.WORKFORCE_EXTENSION);
    rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.GIT_OPTIONAL_LOCKS;
  for (const name of ["PI_WORKFORCE_CHILD", "PI_WORKFORCE_JUROR", "PI_WORKFORCE_DEPTH",
    "PI_WORKFORCE_PARENT", "PI_WORKFORCE_STEPS", "PWF_PROVIDER_EXTENSION", "PWF_WORKFORCE_EXTENSION"]) {
    delete process.env[name];
  }

  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    `fs.appendFileSync(${JSON.stringify(join(root, "git-settings"))}, (process.env.GIT_OPTIONAL_LOCKS ?? "") + "\\n");`,
    `fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    `process.stdout.write(${JSON.stringify(JSON.stringify({ type: "session", id: "child-argv" }) + "\n")});`,
    `process.stdout.write(${JSON.stringify(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "OK" }] },
    }) + "\n")});`,
    "process.exitCode = 0;",
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + (process.env.PATH || "");

  const coder = {
    name: "coder",
    description: "write code",
    tools: ["read", "bash", "edit", "write"],
    spawn: false,
    readonly: false,
    systemPrompt: "Implement.",
    filePath: join(agent, "coder.md"),
  };
  const researcher = {
    name: "researcher",
    description: "read only research",
    tools: ["read"],
    spawn: false,
    readonly: true,
    systemPrompt: "Research.",
    filePath: join(agent, "researcher.md"),
  };

  const coderResult = await runChild({
    cwd: project, agentDir: agent, model: "stub/model", thinking: "off",
    agent: coder, prompt: "write it", spawnId: "spawn-argv-coder",
  });
  const researcherResult = await runChild({
    cwd: project, agentDir: agent, model: "stub/model", thinking: "off",
    agent: researcher, prompt: "read it", spawnId: "spawn-argv-researcher",
  });
  assert.equal(coderResult.status, "completed");
  assert.equal(researcherResult.status, "completed");

  const calls = readFileSync(argvFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  assert.equal(calls.length, 2);
  const [coderArgs, researcherArgs] = calls;
  assert.equal(coderArgs.includes("--no-context-files"), false,
    "write/test agents must load project context files");
  assert.equal(coderArgs.includes("--no-skills"), true, "children run without skills");
  assert.equal(researcherArgs.includes("--no-skills"), true, "children run without skills");
  assert.equal(coderArgs.includes("--append-system-prompt"), true);
  assert.equal(coderArgs[coderArgs.length - 1], "write it");
  assert.equal(researcherArgs.includes("--no-context-files"), true,
    "readonly agents must keep --no-context-files");
  assert.equal(researcherArgs[researcherArgs.length - 1], "read it");

  await runChild({
    cwd: project, agentDir: agent, model: "stub/model", thinking: "off",
    agent: { ...researcher, name: "juror" }, prompt: "judge it", spawnId: "spawn-argv-juror",
  });
  const settings = readFileSync(join(root, "git-settings"), "utf8").split("\n").slice(0, 3);
  assert.deepEqual(settings, ["", "", "0"], "only a juror gets the git settings that keep reading commands from writing");
});
