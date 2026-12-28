// T1: one reporting path, ledger details, UI dedupe, queued contextless lines, no direct terminal writes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bindReportContext, reportDegrade, resetReportState } from "../pwf/plugin/report.ts";
import { ownInstall } from "./own-install.ts";

const PLUGIN_DIR = fileURLToPath(new URL("../pwf/plugin/", import.meta.url));

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function isolate(t: any) {
  const saved = {
    HOME: process.env.HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_WORKFORCE_BG: process.env.PI_WORKFORCE_BG,
    PI_WORKFORCE_HEAVY: process.env.PI_WORKFORCE_HEAVY,
  };
  const root = mkdtempSync(join(tmpdir(), "pwf-report-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const project = join(root, "project");
  for (const dir of [home, agent, project]) mkdirSync(dir, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WORKFORCE_BG = "off";
  process.env.PI_WORKFORCE_HEAVY = "off";
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
    resetReportState();
  });
  return { root, home, agent, project };
}

function captureStderr(t: any): string[] {
  const chunks: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: any) => {
    chunks.push(String(chunk));
    return true;
  }) as any;
  t.after(() => { process.stderr.write = original; });
  return chunks;
}

function ledgerRecords(project: string, session: string): any[] {
  const path = join(project, ".pi", "workforce", "ledger", `${session}.jsonl`);
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { return []; }
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("no pwf/plugin source writes to stderr or console outside report.ts", () => {
  const forbidden = /\bprocess\s*\.\s*stderr\b|\bconsole\s*\.\s*(?:log|warn|error|info|debug|trace|dir)\b/;
  const files = readdirSync(PLUGIN_DIR).filter((name) => name.endsWith(".ts"));
  assert.ok(files.includes("report.ts"), "shared report module exists");
  const violations: string[] = [];
  for (const name of files) {
    if (name === "report.ts") continue;
    const code = stripComments(readFileSync(join(PLUGIN_DIR, name), "utf8"));
    if (forbidden.test(code)) violations.push(name);
  }
  assert.deepEqual(violations, [], `direct stderr/console writes outside report.ts: ${violations.join(", ")}`);
  const reportCode = stripComments(readFileSync(join(PLUGIN_DIR, "report.ts"), "utf8"));
  assert.match(reportCode, /process\.stderr\.write\(/, "report.ts owns the single stderr fallback");
});

test("child processes and sidecars pin stderr to a pipe or ignore, never inherit it", () => {
  const files = readdirSync(PLUGIN_DIR).filter((name) => name.endsWith(".ts"));
  const callRe = /\b(?:execFileSync|execFile|spawn)\s*\(/g;
  for (const name of files) {
    const code = stripComments(readFileSync(join(PLUGIN_DIR, name), "utf8"));
    const calls = code.match(callRe)?.length ?? 0;
    if (!calls) continue;
    const pinned = code.match(/\bstdio\s*:/g)?.length ?? 0;
    assert.ok(pinned >= calls, `${name}: ${calls} child process call(s), only ${pinned} stdio setting(s)`);
    assert.match(code, /"pipe"\s*,\s*"pipe"\]|"pipe"\s*,\s*"ignore"\]|"ignore"\s*,\s*"pipe"\s*,\s*"pipe"\]/,
      `${name}: stderr must be piped or ignored`);
  }
});

test("same degrade is shown once, short and plain, while the ledger keeps the details", { concurrency: false }, (t) => {
  const { project } = isolate(t);
  resetReportState();
  const chunks = captureStderr(t);
  const notifications: Array<{ message: string; kind: string }> = [];
  const session = "ses-report-dedupe";
  const ctx = {
    cwd: project, hasUI: true,
    sessionManager: { getSessionId: () => session },
    ui: { notify(message: string, kind: string) { notifications.push({ message, kind }); } },
  };
  const detail = "hand-edited state would be overwritten: /tmp/secret/asks/i1.json";
  reportDegrade({ ctx, where: "peer_show", message: detail });
  reportDegrade({ ctx, where: "peer_show", message: detail });
  assert.equal(notifications.length, 1, "the same warning is shown once per session");
  assert.equal(notifications[0].kind, "warning");
  assert.match(notifications[0].message, /^Workforce warning:/);
  assert.match(notifications[0].message, /Details are in the ledger\./);
  assert.doesNotMatch(notifications[0].message, /hand-edited|secret\/asks/);
  assert.equal(chunks.join(""), "", "a UI session never writes raw warnings to the terminal");
  const degraded = ledgerRecords(project, session).filter((record) => record.kind === "degraded");
  assert.equal(degraded.length, 2, "every occurrence is recorded in the ledger");
  assert.equal(degraded[0].where, "peer_show");
  assert.match(degraded[0].message, /hand-edited state would be overwritten/);
});

test("a line reported without a ctx waits for the next ctx and notifies then", { concurrency: false }, (t) => {
  const { project } = isolate(t);
  resetReportState();
  const chunks = captureStderr(t);
  const session = "ses-report-queue";
  const notifications: Array<{ message: string; kind: string }> = [];
  const detail = "queued warning detail";
  reportDegrade({ cwd: project, session, where: "tool_result", message: detail });
  assert.equal(chunks.join(""), "", "no stderr before a context is known");
  assert.equal(notifications.length, 0);
  assert.equal(ledgerRecords(project, session).filter((record) => record.kind === "degraded").length, 1,
    "the ledger still receives the details immediately");
  const ctx = {
    cwd: project, hasUI: true,
    sessionManager: { getSessionId: () => session },
    ui: { notify(message: string, kind: string) { notifications.push({ message, kind }); } },
  };
  bindReportContext(ctx);
  assert.equal(notifications.length, 1, "the queued line is notified on the next ctx");
  assert.match(notifications[0].message, /Details are in the ledger\./);
  assert.equal(chunks.join(""), "");
});

test("without a UI the shared reporter writes the raw line to stderr", { concurrency: false }, (t) => {
  const { project } = isolate(t);
  resetReportState();
  const chunks = captureStderr(t);
  const notifications: string[] = [];
  const session = "ses-report-noui";
  const ctx = {
    cwd: project, hasUI: false,
    sessionManager: { getSessionId: () => session },
    ui: { notify(message: string) { notifications.push(message); } },
  };
  reportDegrade({ ctx, where: "heavy", message: "sidecar unavailable; running without the queue" });
  assert.equal(notifications.length, 0);
  assert.match(chunks.join(""), /Workforce degraded at heavy: sidecar unavailable; running without the queue/);
  const degraded = ledgerRecords(project, session).filter((record) => record.kind === "degraded");
  assert.equal(degraded.length, 1);
  assert.match(degraded[0].message, /sidecar unavailable/);
});

test("a UI session degrade from a missing heavy sidecar keeps stderr empty and notifies once", { concurrency: false }, async (t) => {
  const { root, project } = isolate(t);
  const { registerGuards } = await ownInstall(root)("guards.ts");
  process.env.PI_WORKFORCE_HEAVY = "on";
  const chunks = captureStderr(t);
  const handlers = new Map<string, any>();
  const pi = { on(name: string, handler: any) { handlers.set(name, handler); } };
  registerGuards(pi as any, {});
  const notifications: Array<{ message: string; kind: string }> = [];
  const session = "ses-report-ui-harness";
  const ctx = {
    cwd: project, hasUI: true,
    sessionManager: { getSessionId: () => session },
    ui: { notify(message: string, kind: string) { notifications.push({ message, kind }); } },
  };
  const input = { command: "npm test" };
  const first = await handlers.get("tool_call")({
    toolName: "bash", toolCallId: "call-degrade-1", input,
  }, ctx);
  assert.equal(first, undefined);
  assert.equal(input.command, "npm test", "the user's command still runs");
  assert.equal(chunks.join(""), "", "the prompt row stays empty: no raw warning on stderr");
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].message, /^Workforce warning:/);
  assert.doesNotMatch(notifications[0].message, /sidecar unavailable/);
  const degraded = ledgerRecords(project, session).filter((record) => record.kind === "degraded");
  assert.ok(degraded.some((record) => record.where === "heavy" && /sidecar unavailable/.test(record.message)));
});
