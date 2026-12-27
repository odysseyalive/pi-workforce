import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAskFile } from "../pwf/plugin/asks.ts";
import { extractBackgroundPid, isBackgroundCommand, wrapBackgroundCommand } from "../pwf/plugin/background.ts";
import { dispatchBlockReason } from "../pwf/plugin/dispatch.ts";
import { evaluateBrowserProof, evaluateEvidence, isBrowserProofTool } from "../pwf/plugin/evaluators.ts";
import { isFetchCommand, isProtectedBashWrite, needsStdinWarning, protectedPathReason } from "../pwf/plugin/guards.ts";
import { commandDigest, heavyAdvisory, isHeavyCommand, releaseAdvisory } from "../pwf/plugin/heavy.ts";
import { readMemory } from "../pwf/plugin/memory.ts";
import { parsePeerEnvelope } from "../pwf/plugin/peer.ts";

function isolated(t: any): string {
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    WORKFORCE_HEAVY_DIR: process.env.WORKFORCE_HEAVY_DIR };
  const root = mkdtempSync(join(tmpdir(), "pwf-guard-test-"));
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.WORKFORCE_HEAVY_DIR = join(root, "heavy");
  t.after(() => {
    for (const key of ["HOME", "PI_CODING_AGENT_DIR", "WORKFORCE_HEAVY_DIR"] as const) {
      const value = previous[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("protected paths cover Claude/OpenCode, CLAUDE.md, directives and ownership", () => {
  const root = "/tmp/example-project";
  assert.match(protectedPathReason(root, "CLAUDE.md") ?? "", /forbidden/);
  assert.match(protectedPathReason(root, ".claude/settings.json") ?? "", /claude/);
  assert.match(protectedPathReason(root, ".opencode/plugin.ts") ?? "", /opencode/);
  assert.match(protectedPathReason(root, ".pi/workforce/installed.tsv") ?? "", /protected/);
  assert.match(protectedPathReason(root, ".pi/workforce/directives.md") ?? "", /protected/);
  assert.equal(protectedPathReason(root, ".pi/workforce/issues/session.i1.json"), undefined);
  assert.equal(protectedPathReason(root, "src/index.ts"), undefined);
});

test("fetch and bash protected-write guards are narrow and explicit", () => {
  assert.equal(isFetchCommand("curl https://example.com/page"), true);
  assert.equal(isFetchCommand("wget -q http://127.0.0.1/x"), true);
  assert.equal(isFetchCommand("curl --version"), false);
  assert.equal(isFetchCommand("printf ok"), false);
  assert.match(isProtectedBashWrite("printf bad > CLAUDE.md") ?? "", /CLAUDE/);
  assert.match(isProtectedBashWrite("touch .claude/x") ?? "", /protected/);
  assert.match(isProtectedBashWrite("rm .opencode/x") ?? "", /protected/);
  assert.match(isProtectedBashWrite("echo x > .pi/workforce/installed.tsv") ?? "", /protected/);
  assert.equal(isProtectedBashWrite("printf ok > out.txt"), undefined);
  assert.equal(needsStdinWarning("cat"), true);
  assert.equal(needsStdinWarning("read x; echo $x"), true);
  assert.equal(needsStdinWarning("cat file.txt"), false);
  assert.equal(needsStdinWarning("printf ok"), false);
});

test("heavy prefilter only handles candidate commands and records advisory tickets", { concurrency: false }, (t) => {
  const root = isolated(t);
  assert.equal(isHeavyCommand("ffmpeg -i in.mp4 out.mp4"), true);
  assert.equal(isHeavyCommand("make -j4"), true);
  assert.equal(isHeavyCommand("pytest"), true);
  assert.equal(isHeavyCommand("printf ok"), false);
  assert.equal(isHeavyCommand("sleep 1"), false);
  assert.equal(commandDigest("ffmpeg"), commandDigest("ffmpeg"));
  const bin = join(root, ".pi", "workforce", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(process.cwd(), "pwf", "bin", "wf-heavy"), join(bin, "wf-heavy"));
  chmodSync(join(bin, "wf-heavy"), 0o755);
  const advisory = heavyAdvisory(root, "session-one", "ffmpeg -i x", process.pid);
  assert.equal(advisory.acquired, true);
  assert.ok(advisory.ticketId);
  const status = JSON.parse(readFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), "utf8"));
  assert.equal(status.active.length, 1);
  releaseAdvisory(root, advisory.ticketId!);
  const after = JSON.parse(readFileSync(join(process.env.WORKFORCE_HEAVY_DIR!, "state.json"), "utf8"));
  assert.equal(after.active.length, 0);
});

test("memory is optional, valid arrays load, and malformed degrades loudly", { concurrency: false }, (t) => {
  const root = isolated(t);
  assert.deepEqual(readMemory(root), { lines: [] });
  const dir = join(root, ".pi", "workforce");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "memory.json"), JSON.stringify(["Carry invariant A", "Carry invariant B"]));
  assert.deepEqual(readMemory(root), { lines: ["Carry invariant A", "Carry invariant B"] });
  writeFileSync(join(dir, "memory.json"), "{not json");
  assert.ok(readMemory(root).error);
  writeFileSync(join(dir, "memory.json"), JSON.stringify({ wrong: true }));
  assert.match(readMemory(root).error ?? "", /array|lines/);
});

test("dispatch guard enforces known roles, depth, and parent spawn permission", { concurrency: false }, (t) => {
  const root = isolated(t);
  const dir = join(root, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "worker.md"), "---\nname: worker\ndescription: w\ntools: [read]\nspawn: false\n---\nW\n");
  writeFileSync(join(dir, "lead.md"), "---\nname: lead\ndescription: l\ntools: [read, subagent]\nspawn: true\n---\nL\n");
  assert.equal(dispatchBlockReason(root, "read", {}, 0, undefined), undefined);
  assert.equal(dispatchBlockReason(root, "subagent", { agent: "worker" }, 0, undefined), undefined);
  assert.match(dispatchBlockReason(root, "subagent", { agent: "missing" }, 0, undefined) ?? "", /unknown agent/);
  assert.equal(dispatchBlockReason(root, "subagent", { agent: "worker" }, 1, "lead"), undefined);
  assert.match(dispatchBlockReason(root, "subagent", { agent: "worker" }, 1, "worker") ?? "", /cannot dispatch/);
  assert.match(dispatchBlockReason(root, "subagent", { agent: "worker" }, 2, "lead") ?? "", /cannot dispatch/);
});

test("background wrapping and evaluators are deterministic", () => {
  assert.equal(isBackgroundCommand("sleep 1 &"), true);
  assert.equal(isBackgroundCommand("sleep 1 && true"), false);
  assert.equal(isBackgroundCommand("printf ok"), false);
  const wrapped = wrapBackgroundCommand("(sleep 1) &");
  assert.ok(wrapped.includes("(sleep 1) & child=$!"));
  assert.equal(extractBackgroundPid("x\nPWF_BG_PID=4242\n"), 4242);
  assert.equal(extractBackgroundPid("none"), undefined);
  assert.equal(evaluateEvidence(["sight"], { sight: { successes: 1 } }).ok, true);
  assert.equal(evaluateEvidence(["sight"], { sight: { successes: 0 } }).ok, false);
  assert.equal(isBrowserProofTool("mcp__e2e_proof_mcp__web_fetch"), true);
  assert.equal(evaluateBrowserProof(["mcp__e2e_proof_mcp__web_fetch"]).ok, true);
  assert.match(evaluateBrowserProof(["read"]).checks[0].detail ?? "", /UNAVAILABLE/);
});

test("peer envelopes become work rows without changing the exact issue prompt", () => {
  const envelope = "[agent-msg from=peer-1 depth=2] Inspect the fixture";
  assert.deepEqual(parsePeerEnvelope(envelope), { from: "peer-1", depth: "2", body: "Inspect the fixture" });
  assert.equal(parsePeerEnvelope("normal user prompt"), undefined);
  const file = createAskFile("i1", envelope);
  assert.equal(file.prompt, envelope);
  assert.equal(file.items.length, 1);
  assert.equal(file.items[0].ask, "Inspect the fixture");
  assert.equal(file.items[0].from, "peer:peer-1");
  assert.equal(file.title, "Inspect the fixture");
  const normal = createAskFile("i2", "Normal ask");
  assert.equal(normal.items[0].from, undefined);
});
