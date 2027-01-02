// A real Pi process ended with SIGTERM while the report-check juror reads, foreground and background:
// the finished report is on disk, the ledger row names it, and the next session start shows one line.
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

for (const scenario of ["foreground", "background"] as const) {
  test(`real pi ${scenario}: SIGTERM during the juror leaves the report on disk, named by the row, shown next start`, { concurrency: false, timeout: 120000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `pwf-rc-shutdown-${scenario}-`));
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
    };
    mkdirSync(join(root, "tmp"), { recursive: true });
    mkdirSync(env.XDG_CONFIG_HOME, { recursive: true });
    mkdirSync(env.XDG_CACHE_HOME, { recursive: true });
    execFileSync("bash", [INSTALL, "--project", project], { env, stdio: "ignore" });
    const extension = join(project, ".pi", "extensions", "workforce", "index.ts");
    const session = `rc-shutdown-${scenario}`;
    const common = ["--agent-dir", agentDir, "--session-dir", sessions, "--session-id", session,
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

    const prompt = "SHUTDOWN_RUN Change x.ts and hand in a report about it to the main session.";
    let main: ReturnType<typeof spawn>;
    let output = "";
    if (scenario === "foreground") {
      main = spawn("pi", ["--mode", "json", ...common, "--tools", "read,bash,subagent,question,write", prompt],
        { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    } else {
      main = spawn("pi", ["--mode", "rpc", ...common, "--tools", "read,bash,subagent,question,write"],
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
    const exited = new Promise<void>((resolve) => main.once("exit", () => resolve()));
    try { main.kill("SIGTERM"); } catch { /* already gone */ }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 8000))]);
    if (main.exitCode === null && main.signalCode === null) killPid(main.pid ?? 0);
    recordTracedPids();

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

    const next = spawn("pi", ["--mode", "json", ...common, "--tools", "read", "NEXT_START_CHECK"],
      { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    spawned.push(next);
    let nextOutput = "";
    next.stdout?.on("data", (chunk) => { nextOutput += chunk.toString(); });
    next.stderr?.on("data", (chunk) => { nextOutput += chunk.toString(); });
    const nextExited = new Promise<void>((resolve) => next.once("exit", () => resolve()));
    await Promise.race([nextExited, new Promise((resolve) => setTimeout(resolve, 15000))]);
    if (next.exitCode === null && next.signalCode === null) killPid(next.pid ?? 0);
    const shown = nextOutput.split("\n").filter((line) => line.includes("undelivered report"));
    assert.equal(shown.length, 1, `one line at next session start: ${shown.join(" | ")} :: ${nextOutput.slice(0, 1500)}`);
    assert.match(shown[0], /agent worker/);
    assert.match(shown[0], /task: Report check shutdown/);
    assert.ok(shown[0].includes(relative), shown[0]);
  });
}
