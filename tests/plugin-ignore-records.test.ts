/** Session records stay out of git, and everything a project may want to share does not. Real git. */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { saveLastGood } from "../pwf/plugin/asks-recovery.ts";
import { claimWidenFire, persistGate } from "../pwf/plugin/gate.ts";
import { createHandoff } from "../pwf/plugin/handoff.ts";
import { createIssue } from "../pwf/plugin/issues.ts";
import { ledgerInput } from "../pwf/plugin/ledger.ts";
import { gitCleanReaches } from "../pwf/plugin/removal-check.ts";
import { appendOwnedJsonl, paths, withStateLock, writeOwnedText } from "../pwf/plugin/state.ts";

const PWF = fileURLToPath(new URL("../bin/pwf", import.meta.url));
const SHARED = [".pi/agents/tester.md", ".pi/skills/own/SKILL.md", ...["claude-hooks.json", "model-modes.json", "timezone",
  "memory.json", "outcomes.md", "org-chart.md", "roster.md", "org-config.md", "audit.json", "ratchet.json", "stamp.json",
  "installed.tsv", "directives.md", "convert-report.json", "last-good/claude-hooks.json", "bin/pwf", "references/jury.md",
  "data/thresholds.json", "personnel/tester.md", "design/plan.md", "work/run/report.md", "agents/jobs/a.md",
  "references/ledger/a.md"].map((name) => `.pi/workforce/${name}`)].sort();

const HANDOFF = { version: 1, items: [{ id: "h1", kind: "open", title: "A", ask: "Do a", done_when: "a is there" }] };

const git = (project: string, ...args: string[]): string => execFileSync("git", args, { cwd: project, encoding: "utf8" });
const put = (path: string, text = "x\n"): void => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

function isolated(t: any): string {
  const root = mkdtempSync(join(tmpdir(), "pwf-ignore-test-"));
  const project = join(root, "project");
  const set: Record<string, string> = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"),
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"), PI_CODING_AGENT_DIR: join(root, "agent") };
  const before = Object.fromEntries(Object.keys(set).map((name) => [name, process.env[name]]));
  Object.assign(process.env, set);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(set.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.invalid\n");
  mkdirSync(project);
  git(project, "init", "-q");
  return project;
}

/** What the runtime writes, with its own functions where they need no Pi. */
function records(project: string): void {
  createIssue(project, "s1", "Look at a", "interactive");
  ledgerInput(project, "s1", "interactive", "Look at a", "i1");
  persistGate(project, "s1", "i1", "correct" as any, { required: [], corrected: false, counts: {}, reply: "" } as any, []);
  claimWidenFire(project, "s1", "i1", "Look at a", "stuck");
  const at = paths(project);
  withStateLock(project, () => {
    assert.ok(saveLastGood(project, join(at.asks, "s1.i1.json"), '{"version":1,"issue":"i1","title":"","items":[{"ask":"a","status":"open"}]}'));
    appendOwnedJsonl(project, join(at.jury, "s1.i1.jsonl"), { version: 1 }, "test");
    writeOwnedText(project, join(at.root, "children", "wf-1.jsonl"), "{}\n", "test");
    // As git sees it while a session writes or after a crash.
    for (const name of [".0123456789ab.tmp", ".model-modes.json.0123456789ab.tmp", "writer.lock.recover.0123456789abcdef", "asks/s1.i1.json.77.tmp"]) put(join(at.root, name));
    assert.ok(existsSync(join(at.root, "writer.lock")));
    unlisted(project);
  });
}

const listed = (project: string): string[] =>
  git(project, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean).map((line) => line.slice(3)).sort();
const staged = (project: string): string[] =>
  git(project, "add", "-A", "-n").split("\n").filter(Boolean).map((line) => /^add '(.*)'$/.exec(line)?.[1] ?? line).sort();
function unlisted(project: string, but: string[] = []): void {
  assert.deepEqual(listed(project), but);
  assert.deepEqual(staged(project), but);
}

test("git shows no record, also during a write, and every file a project may share", (t) => {
  const project = isolated(t);
  records(project);
  createHandoff(project, HANDOFF, "one");
  const root = paths(project).root;
  const folders = readdirSync(root).filter((name) => lstatSync(join(root, name)).isDirectory()).sort();
  assert.deepEqual(folders, ["asks", "children", "gate", "issues", "jobs", "jury", "last-good", "ledger", "owners", "widen"]);
  assert.deepEqual(readdirSync(join(root, "last-good")).sort(), ["asks", "row-states"]);
  for (const name of SHARED) put(join(project, name));
  unlisted(project, SHARED);
});

test("a project that has records already gets the file with the next record; what git tracks stays tracked", (t) => {
  const project = isolated(t);
  put(join(project, ".pi/workforce/ledger/old.jsonl"));
  put(join(project, ".pi/workforce/jury/old.jsonl"));
  git(project, "add", "-f", ".pi/workforce/jury");
  git(project, "commit", "-qm", "one");
  assert.deepEqual(listed(project), [".pi/workforce/ledger/old.jsonl"]);
  ledgerInput(project, "s1", "interactive", "a", "i1");
  unlisted(project);
  put(join(project, ".pi/workforce/jury/old.jsonl"), "changed\n");
  assert.deepEqual(listed(project), [".pi/workforce/jury/old.jsonl"]);
});

test("the file comes back after git clean -fdx in a running session; one that is there stays as it is", (t) => {
  const project = isolated(t);
  const file = join(project, ".pi/workforce/.gitignore");
  const record = () => ledgerInput(project, "s1", "interactive", "a", "i1");
  record();
  const text = readFileSync(file, "utf8");
  git(project, "clean", "-fdxq");
  assert.equal(existsSync(file), false);
  record();
  assert.equal(readFileSync(file, "utf8"), text);
  unlisted(project);
  for (const own of ["", "/children/\n"]) {
    writeFileSync(file, own);
    record();
    assert.equal(readFileSync(file, "utf8"), own, "edited or emptied during the session");
    const other = isolated(t);
    put(join(other, ".pi/workforce/.gitignore"), own);
    ledgerInput(other, "s1", "interactive", "a", "i1");
    assert.equal(readFileSync(join(other, ".pi/workforce/.gitignore"), "utf8"), own);
  }
  // A link in its place counts as there, also when it leads nowhere.
  rmSync(file);
  symlinkSync("../../elsewhere", file);
  record();
  assert.equal(readlinkSync(file), "../../elsewhere");
  assert.equal(existsSync(join(project, "elsewhere")), false);
});

test("the command in COMMANDS.md stops tracking the committed records and nothing else", (t) => {
  const project = isolated(t);
  records(project);
  createHandoff(project, HANDOFF, "one");
  for (const name of SHARED) put(join(project, name));
  git(project, "add", "-f", ".pi");
  git(project, "reset", "-q", "--", ".pi/workforce/.gitignore", ".pi/workforce/.0123456789ab.tmp", ".pi/workforce/.model-modes.json.0123456789ab.tmp",
    ".pi/workforce/writer.lock.recover.0123456789abcdef");
  git(project, "commit", "-qm", "one");
  const tracked = () => git(project, "ls-files").split("\n").filter(Boolean).sort();
  const onDisk = readdirSync(join(project, ".pi"), { recursive: true }).length;
  assert.ok(tracked().length > SHARED.length + 10);
  const text = readFileSync(new URL("../COMMANDS.md", import.meta.url), "utf8");
  const command = /^\(cd \.pi\/workforce && git rm .*\)$/m.exec(text)![0];
  execFileSync("sh", ["-c", command], { cwd: project });
  assert.deepEqual(tracked(), SHARED);
  git(project, "commit", "-qm", "two");
  assert.deepEqual(listed(project), []);
  assert.equal(readdirSync(join(project, ".pi"), { recursive: true }).length, onDisk);
});

test("this repository ignores its own .pi folder and none below it", () => {
  const ignored = (path: string) => spawnSync("git", ["check-ignore", "-q", "--no-index", path], { cwd: dirname(dirname(PWF)) }).status;
  assert.equal(ignored(".pi/workforce/ledger/a.jsonl"), 0);
  assert.equal(ignored("tests/fixtures/example/.pi/agents/a.md"), 1);
});

test("a link or a folder at that path stays, and nothing is written through a link", (t) => {
  for (const to of ["../../elsewhere", "../../there"]) {
    const project = isolated(t);
    put(join(project, "there"), "mine\n");
    mkdirSync(join(project, ".pi/workforce"), { recursive: true });
    symlinkSync(to, join(project, ".pi/workforce/.gitignore"));
    ledgerInput(project, "s1", "interactive", "a", "i1");
    assert.equal(readlinkSync(join(project, ".pi/workforce/.gitignore")), to);
    assert.equal(existsSync(join(project, "elsewhere")), false);
    assert.equal(readFileSync(join(project, "there"), "utf8"), "mine\n");
  }
  const folder = isolated(t);
  mkdirSync(join(folder, ".pi/workforce/.gitignore"), { recursive: true });
  ledgerInput(folder, "s1", "interactive", "a", "i1");
  assert.deepEqual(readdirSync(join(folder, ".pi/workforce/.gitignore")), []);
  for (const link of [".pi", ".pi/workforce"]) {
    const project = isolated(t);
    mkdirSync(join(project, "..", "real", "workforce"), { recursive: true });
    mkdirSync(dirname(join(project, link)), { recursive: true });
    symlinkSync(join(project, "..", "real"), join(project, link));
    assert.throws(() => ledgerInput(project, "s1", "interactive", "a", "i1"), /is a link/);
    assert.deepEqual(readdirSync(join(project, "..", "real"), { recursive: true }), ["workforce"], link);
  }
});

test("a file that cannot be written whole stops no record and leaves no half", (t) => {
  const project = isolated(t);
  // A limit of 100 bytes for a file: the lock fits, the .gitignore breaks off as on a full disk.
  const script = `import { withStateLock } from ${JSON.stringify(new URL("../pwf/plugin/state.ts", import.meta.url).href)};
    process.on("SIGXFSZ", () => {});
    withStateLock(process.argv[1], () => process.stdout.write("recorded"));`;
  const limit = "import os, resource, sys; resource.setrlimit(resource.RLIMIT_FSIZE, (100, 100)); os.execv(sys.argv[1], sys.argv[1:])";
  const run = spawnSync("python3", ["-c", limit, process.execPath, "--input-type=module", "-e", script, project], { encoding: "utf8" });
  assert.equal(run.stdout, "recorded", run.stderr);
  assert.deepEqual(readdirSync(join(project, ".pi/workforce")), []);
  ledgerInput(project, "s1", "interactive", "a", "i1");
  unlisted(project);
});

test("git clean: the hook list is still found where the command reaches it", (t) => {
  const project = isolated(t);
  records(project);
  const list = join(project, ".pi/workforce/claude-hooks.json");
  put(list);
  const reaches = (...args: string[]) => gitCleanReaches(["clean", ...args], project, [list]);
  assert.equal(reaches("-fd"), true);
  assert.equal(reaches("-fdx"), true);
  assert.equal(reaches("-fdX"), false);
  git(project, "add", ".pi");
  assert.deepEqual(git(project, "ls-files").split("\n").filter(Boolean), [".pi/workforce/claude-hooks.json"]);
  assert.equal(reaches("-fdx"), false);
});

test("where a handoff comes from: an ignored one was written here, a tracked one was not", (t) => {
  const project = isolated(t);
  records(project);
  const folder = createHandoff(project, HANDOFF, "one").dir;
  const asks = join(paths(project).asks, "s1.i1.json");
  const run = (...args: string[]) => spawnSync(PWF, ["handoff", ...args], { encoding: "utf8" });
  unlisted(project);
  assert.equal(run("origin", folder).status, 0);
  const loaded = run("load", folder, "--asks", asks);
  assert.equal(loaded.status, 0, loaded.stderr);
  git(project, "add", "-f", folder);
  assert.equal(run("origin", folder).status, 3);
  assert.equal(run("load", folder, "--asks", asks).status, 3);
});

test("a release counts no record as an uncommitted file", (t) => {
  const project = isolated(t);
  put(join(project, "VERSION"), "1.0.0\n");
  git(project, "add", "VERSION");
  git(project, "commit", "-qm", "one");
  records(project);
  const tree = () => /^tree +(.*)$/m.exec(spawnSync(PWF, ["release", "1.1.0", "--review", "--root", project], { encoding: "utf8" }).stdout)?.[1];
  assert.equal(tree(), "clean");
  put(join(project, ".pi/workforce/timezone"), "UTC\n");
  assert.equal(tree(), "1 uncommitted");
});
