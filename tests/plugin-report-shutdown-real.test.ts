// A real Pi process ended with SIGTERM, SIGINT or SIGKILL while the report-check juror reads,
// foreground and background: one SIGINT ends Pi as in 1.6.0, the finished report is on disk,
// the ledger row names it, and a new session id is told once (a later restart is not).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE = join(ROOT, "tests", "e2e", "fixtures", "report-check-shutdown-provider.ts");
const INSTALL = join(ROOT, "install");
const WORKER_REPORT = "SHUTDOWN_WORKER_REPORT: changed x.ts and handed in the finished report.";

const WORKER = "---\nname: worker\ndescription: checks reports\ntools: [read, bash]\nspawn: false\nreadonly: false\nsteps: 10\n---\nWork and report.\n";
const JUROR = "---\nname: juror\ndescription: checks reports\ntools: [read]\nspawn: false\nreadonly: true\n---\nJudge the report.\n";

function readJsonLines(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

async function waitFor<T>(check: () => T | undefined | false, label: string, timeoutMs = 20000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function killPid(pid: number): void {
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

async function runScenario(t: any, scenario: "foreground" | "background", signal: "SIGTERM" | "SIGINT" | "SIGKILL", probeLive = false) {
  const root = mkdtempSync(join(tmpdir(), `pwf-rc-shutdown-${scenario}-${signal}-`));
  const [home, agentDir, sessions, project] = ["home", "agent", "sessions", "project"].map((name) => join(root, name));
  for (const directory of [home, agentDir, sessions, project,
    join(agentDir, "workforce", "agents"), join(project, ".pi", "agents")]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(agentDir, "workforce", "agents", "worker.md"), WORKER);
  writeFileSync(join(agentDir, "workforce", "agents", "juror.md"), JUROR);
  writeFileSync(join(project, ".pi", "agents", "worker.md"), WORKER);
  writeFileSync(join(project, ".pi", "agents", "juror.md"), JUROR);
  writeFileSync(join(project, "x.ts"), "export const x = 1;\n");
  const trace = join(root, "trace.jsonl");
  writeFileSync(trace, "", { mode: 0o600 });
  const env: any = {
    PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: sessions, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
    TMPDIR: join(root, "tmp"), XDG_CONFIG_HOME: join(root, "xdg", "config"),
    XDG_CACHE_HOME: join(root, "xdg", "cache"), PWF_PROBE_TRACE: trace,
    PWF_PROVIDER_EXTENSION: FIXTURE,
    PI_WORKFORCE_BG: "off", PI_WORKFORCE_HEAVY: "off",
    PI_WORKFORCE_GATE: "off", PI_WORKFORCE_JURY: "off", PI_WORKFORCE_LOOP: "off",
    WORKFORCE_SUBAGENTS_DIR: join(root, "slots"),
  };
  mkdirSync(join(root, "tmp"), { recursive: true });
  mkdirSync(env.XDG_CONFIG_HOME, { recursive: true });
  mkdirSync(env.XDG_CACHE_HOME, { recursive: true });
  execFileSync("bash", [INSTALL, "--project", project], { env, stdio: "ignore" });
  const extension = join(project, ".pi", "extensions", "workforce", "index.ts");
  const session = `rc-shutdown-${scenario}-${signal.toLowerCase()}`;
  const commonFor = (sid: string) => ["--agent-dir", agentDir, "--session-dir", sessions, "--session-id", sid,
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
    "--no-mcp", "--offline", "--model", "pwf-shutdown/scripted-shutdown", "--thinking", "low",
    "-e", FIXTURE, "-e", extension];
  const spawned: Array<ReturnType<typeof spawn>> = [];
  const tracedPids: number[] = [];
  t.after(() => {
    for (const child of spawned) killPid(child.pid ?? 0);
    for (const pid of tracedPids) killPid(pid);
    rmSync(root, { recursive: true, force: true });
  });
  const recordTracedPids = () => {
    for (const row of readJsonLines(trace)) {
      if (typeof row.pid === "number" && row.role) tracedPids.push(row.pid);
    }
  };
  const startNext = async (sid: string): Promise<string> => {
    const next = spawn("pi", ["--mode", "json", ...commonFor(sid), "--tools", "read", "NEXT_START_CHECK"],
      { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    spawned.push(next);
    let nextOutput = "";
    next.stdout?.on("data", (chunk) => { nextOutput += chunk.toString(); });
    next.stderr?.on("data", (chunk) => { nextOutput += chunk.toString(); });
    const nextExited = new Promise<void>((resolve) => next.once("exit", () => resolve()));
    await Promise.race([nextExited, new Promise((resolve) => setTimeout(resolve, 15000))]);
    if (next.exitCode === null && next.signalCode === null) killPid(next.pid ?? 0);
    return nextOutput;
  };
  const issueSnapshot = (): Record<string, string> => {
    const dir = join(project, ".pi", "workforce", "issues");
    return Object.fromEntries(readdirSync(dir).filter((name) => name.startsWith(session + ".") && name.endsWith(".json"))
      .map((name) => [name, readFileSync(join(dir, name)).toString("base64")]));
  };

  const prompt = "SHUTDOWN_RUN Change x.ts and hand in a report about it to the main session.";
  let main: ReturnType<typeof spawn>;
  let output = "";
  if (scenario === "foreground") {
    main = spawn("pi", ["--mode", "json", ...commonFor(session), "--tools", "read,bash,subagent,question,write", prompt],
      { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
  } else {
    main = spawn("pi", ["--mode", "rpc", ...commonFor(session), "--tools", "read,bash,subagent,question,write"],
      { cwd: project, env, stdio: ["pipe", "pipe", "pipe"] });
  }
  spawned.push(main);
  main.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  main.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  if (scenario === "background") {
    await waitFor(() => readJsonLines(trace).some((row) => row.kind === "session_start" && row.role === undefined),
      "parent session_start", 20000);
    main.stdin?.write(JSON.stringify({ type: "prompt", id: "p1", message: prompt }) + "\n");
  }
  const jurorRow = await waitFor(() => {
    const rows = readJsonLines(trace);
    return rows.find((row) => row.kind === "juror_wait") ?? undefined;
  }, "juror waiting", 30000);
  assert.equal(jurorRow.juror, true, "the report-check juror is waiting");
  if (probeLive) {
    const beforeIssues = issueSnapshot();
    const liveOutput = await startNext(`other-while-running-${scenario}-${signal.toLowerCase()}`);
    const liveShown = liveOutput.split("\n").filter((line) => line.includes("undelivered report"));
    assert.equal(liveShown.length, 0, `a second session while the first runs says nothing: ${liveShown.join(" | ")}`);
    assert.deepEqual(issueSnapshot(), beforeIssues, "the running session's records are unchanged");
  }
  const exited = new Promise<void>((resolve) => main.once("exit", () => resolve()));
  try { main.kill(signal); } catch { /* already gone */ }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 8000))]);
  const exitedInTime = main.exitCode !== null || main.signalCode !== null;
  const how = main.exitCode !== null ? "exit " + main.exitCode : main.signalCode ?? "STILL ALIVE";
  if (!exitedInTime) killPid(main.pid ?? 0);
  recordTracedPids();
  assert.equal(exitedInTime, true, `one ${signal} ends pi as in 1.6.0 (${scenario}): ${how}`);

  const childrenDir = join(project, ".pi", "workforce", "children");
  const reportFiles = readdirSync(childrenDir).filter((name) => name.endsWith(".report.md"));
  const reportName = reportFiles.find((name) => readFileSync(join(childrenDir, name), "utf8").includes("SHUTDOWN_WORKER_REPORT"));
  assert.ok(reportName, `a finished report is on disk: ${reportFiles.join(",")} ${output.slice(0, 500)}`);
  assert.match(readFileSync(join(childrenDir, reportName), "utf8"), /SHUTDOWN_WORKER_REPORT/);
  const spawnId = reportName.replace(/\.report\.md$/, "");
  const relative = join(".pi", "workforce", "children", reportName);
  const issuesDir = join(project, ".pi", "workforce", "issues");
  const issueFiles = readdirSync(issuesDir).filter((name) => name.startsWith(session + ".") && name.endsWith(".json"));
  const spawns = issueFiles.flatMap((name) => {
    const issue = JSON.parse(readFileSync(join(issuesDir, name), "utf8"));
    return Array.isArray(issue.spawns) ? issue.spawns : [];
  });
  const row = spawns.find((candidate: any) => candidate.id === spawnId);
  assert.ok(row, `ledger has the spawn row: ${JSON.stringify(spawns)}`);
  assert.notEqual(row.state, "returned");
  const rowText = `${row.note ?? ""} ${row.error ?? ""}`;
  assert.ok(rowText.includes(relative), `the row names the report: ${rowText}`);
  assert.equal(row.pid, main.pid, `the row records the saving pi process pid: ${row.pid} vs ${main.pid}`);
  assert.equal(Number.isInteger(row.startTime), true, `the row records the saving pi process start time: ${row.startTime}`);

  const freshOutput = await startNext(`fresh-${scenario}-${signal.toLowerCase()}`);
  const shown = freshOutput.split("\n").filter((line) => line.includes("undelivered report"));
  assert.equal(shown.length, 1, `one line at a new session start: ${shown.join(" | ")} :: ${freshOutput.slice(0, 1500)}`);
  assert.match(shown[0], /agent worker/);
  assert.match(shown[0], /task: Report check shutdown/);
  assert.ok(shown[0].includes(relative), shown[0]);
  const secondOutput = await startNext(`restart-${scenario}-${signal.toLowerCase()}`);
  const repeated = secondOutput.split("\n").filter((line) => line.includes("undelivered report"));
  assert.equal(repeated.length, 0, `a second restart shows nothing: ${repeated.join(" | ")}`);
  recordTracedPids();
}

for (const scenario of ["foreground", "background"] as const) {
  test(`real pi ${scenario}: SIGTERM during the juror leaves the report on disk, named by the row, shown once to a new session`, { concurrency: false, timeout: 120000 }, async (t) => {
    await runScenario(t, scenario, "SIGTERM", scenario === "foreground");
  });
  test(`real pi ${scenario}: one SIGINT ends pi as in 1.6.0, with the report on disk and shown once next start`, { concurrency: false, timeout: 120000 }, async (t) => {
    await runScenario(t, scenario, "SIGINT");
  });
}
test("real pi foreground: SIGKILL during the juror leaves the report on disk and a new session id is shown it once", { concurrency: false, timeout: 120000 }, async (t) => {
  await runScenario(t, "foreground", "SIGKILL");
});
