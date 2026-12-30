// Whose lines are in the file just edited: said once, from git history, without starting anything
// that the project's own .git names.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { AI_MARK, carryLines, isAi, MAX_LINES, originReport, ranges, registerCodeOrigin } from "../pwf/plugin/code-origin.ts";
import { gitCall, gitInTime, MAX_READ, readPlain } from "../pwf/plugin/git.ts";
import { cameWithRepository } from "../pwf/plugin/handoff-model.ts";
import { gitCleanReaches } from "../pwf/plugin/removal-check.ts";
import { staleHandoffLine } from "../pwf/plugin/stale.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "typebox"
    ? { url: "data:text/javascript," + encodeURIComponent("export const Type = new Proxy({}, { get: () => () => ({}) });"), shortCircuit: true }
    : next(specifier, context),
});
for (const key of Object.keys(process.env)) if (/^(PI_WORKFORCE_|PWF_|OWF_|WORKFORCE_|GIT_)/.test(key)) delete process.env[key];
const HOME = realpathSync(mkdtempSync(join(tmpdir(), "pwf-origin-")));
for (const [key, name] of [["HOME", "home"], ["PI_CODING_AGENT_DIR", "agent"], ["WORKFORCE_SUBAGENTS_DIR", "sub"], ["XDG_CONFIG_HOME", "config"]]) {
  mkdirSync(join(HOME, name));
  process.env[key] = join(HOME, name);
}
process.env.GIT_CONFIG_GLOBAL = join(HOME, "gitconfig");
writeFileSync(process.env.GIT_CONFIG_GLOBAL, "");
test.after(() => rmSync(HOME, { recursive: true, force: true }));
// No git of this file takes more than 2 GiB, also one that prepares a case or runs without the plugin's own limit.
mkdirSync(join(HOME, "bin"));
writeFileSync(join(HOME, "bin", "git"), `#!/bin/sh
ulimit -v 2097152 2>/dev/null
exec '${execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()}' "$@"
`, { mode: 0o755 });
process.env.PATH = `${join(HOME, "bin")}:${process.env.PATH}`;

const AI = "\n\nCo-Authored-By: Claude <noreply@anthropic.com>";
let clock = 1700000000;

function repo(root = mkdtempSync(join(HOME, "repo-"))) {
  const git = (...args: string[]) => {
    const date = `@${clock} +0000`;
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  };
  git("init", "-q");
  git("config", "user.email", "probe@example.com");
  git("config", "user.name", "probe");
  const write = (file: string, text: string | Buffer) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const commit = (file: string, text: string | Buffer, message = "x") => {
    clock += 2;
    write(file, text);
    git("add", "-f", file);
    git("commit", "-qm", message);
  };
  return { root, git, write, commit,
    /** A file with these human lines and one AI line after them. Its human commit is older than any AI commit. */
    both(file: string, text: string) {
      clock -= 1e6;
      commit(file, text);
      clock += 1e6;
      commit(file, text + "ai = 1\n", "x" + AI);
    } };
}
type Repo = ReturnType<typeof repo>;

const faults: string[] = [];
const say = (r: { root: string }, file: string, cwd = r.root) => originReport(cwd, file, (why) => faults.push(why));
const setting = (r: Repo, text: string) => r.write(".pi/workforce/code-origin.json", text);
const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => `line ${from + at}\n`).join("");

test("human lines come first, then the AI lines, then the rule", async () => {
  const r = repo();
  r.commit("a.txt", "one\ntwo\n");
  r.commit("a.txt", "one\ntwo\nthree\n", "second" + AI);
  assert.equal(await say(r, "a.txt"), "[workforce] By commit marks in git, this file as it is now: human lines 1-2; AI lines 3. " +
    "Write new code the way the human lines do.");
  r.write("a.txt", "one\ntwo\nthree\nfour\n");
  assert.equal(await say(r, "a.txt"), "[workforce] By commit marks in git, this file as it is now: human lines 1-2; AI lines 3; " +
    "other lines are not committed or not marked. Write new code the way the human lines do.");
});

test("only a file with human and AI lines gets a report; a lone bracket or a blank line is neither", async () => {
  const r = repo();
  r.commit("human.txt", "one\ntwo\n");
  r.commit("bracket.txt", "one\n");
  r.commit("reverse.txt", "}\n\n");
  r.commit("ai.txt", "one\ntwo\n", "x" + AI);
  r.commit("bracket.txt", "one\n}\n\n•\n", "x" + AI);
  r.commit("reverse.txt", "}\n\none\n", "x" + AI);
  for (const name of ["human.txt", "ai.txt", "bracket.txt", "reverse.txt"]) assert.equal(await say(r, name), "", name);
  r.commit("bracket.txt", "one\n}\n\n•\né\n", "x" + AI);
  assert.match(await say(r, "bracket.txt"), /human lines 1; AI lines 2-5\. /);
});

const MARKS = JSON.parse(readFileSync(new URL("fixtures/ai-mark.json", import.meta.url), "utf8"));

test("the mark of an AI commit is the one that the three projects share, and Pi's own", async () => {
  assert.equal(AI_MARK.source, new RegExp(MARKS.js).source);
  assert.equal(AI_MARK.flags, "im");
  for (const [mark, ai] of [...MARKS.match.map((line: string) => ["x\n\n" + line, true]),
    ...MARKS.no_match.flatMap((line: string) => [["x\n\n" + line, false], [line, false]]),
    ["[pi] Add a file", true], ["[pi] " + "x".repeat(50) + "...", true], ["fix the [pi] prefix", false], ["x\n\n[pi] y", false],
    ["[pi] Add GPIO support\n\nfor the new board", false], ["[pi] " + "x".repeat(51), false]] as [string, boolean][]) {
    assert.equal(isAi(mark), ai, mark);
    const r = repo();
    r.commit("a.txt", "one\n");
    r.commit("a.txt", "one\ntwo\n", mark);
    assert.equal((await say(r, "a.txt")).includes("AI lines 2"), ai, mark);
  }
});

test("a very long commit message is tested fast, and its last lines count", () => {
  const long = 3_000_000;
  const from = Date.now();
  for (const part of ["\r", "\u2028", "Co-Authored-By: Claude ", "Co-Authored-By: Claude\r", "Co-Authored-By: Claude 1 1 1 1 (", "\n", " "]) {
    assert.equal(isAi("x\n" + part.repeat(long / part.length)), false, JSON.stringify(part));
  }
  const took = Date.now() - from;
  assert.ok(took < 300, `${took} ms`);
  assert.equal(isAi("x\n".repeat(long / 2) + AI), true);
  assert.equal(isAi("x" + AI + "\nx".repeat(long / 2)), false, "only the end of it is looked at");
});

test("after the first AI commit an unmarked one is unknown, or what the project's setting says", async () => {
  const r = repo();
  r.commit("a.txt", "one\n");
  r.commit("a.txt", "one\ntwo\n", "x" + AI);
  r.commit("a.txt", "one\ntwo\nthree\n");
  assert.match(await say(r, "a.txt"), /human lines 1; AI lines 2; other lines are not committed or not marked\./);
  setting(r, '{"unmarked_after_ai": "human"}');
  assert.match(await say(r, "a.txt"), /human lines 1, 3; AI lines 2\. /);
  setting(r, '{"unmarked_after_ai": "ai"}');
  assert.match(await say(r, "a.txt"), /human lines 1; AI lines 2-3\. /);
  assert.deepEqual(faults, []);
  for (const bad of ["{", "[]", "null", '{"unmarked_after_ai": "both"}']) {
    setting(r, bad);
    assert.match(await say(r, "a.txt"), /human lines 1; AI lines 2; other lines are not committed or not marked\./);
    assert.equal(faults.length, 1, bad);
    faults.length = 0;
  }
  rmSync(join(r.root, ".pi"), { recursive: true });
  r.write(".claude/code-origin.json", '{"unmarked_after_ai": "human"}');
  assert.match(await say(r, "a.txt"), /other lines are not/);
});

test("lines moved, changed, inserted and deleted since HEAD keep or lose their author, also with CRLF", async () => {
  const r = repo();
  r.commit("a.txt", "one\ntwo\nthree\nfour\n");
  r.commit("a.txt", "one\ntwo\nthree\nfour\nfive\n", "x" + AI);
  r.write("a.txt", "new\r\none\r\nTWO\r\nthree\r\nfour\r\nfive\r\n");
  assert.match(await say(r, "a.txt"), /human lines 2, 4-5; AI lines 6; other lines are not committed or not marked\./);
  r.write("a.txt", "three\nfour\nfive\none\n");
  assert.match(await say(r, "a.txt"), /human lines 1-2; AI lines 3; other lines are not committed or not marked\./);
  r.write("a.txt", "four\nfive");
  assert.match(await say(r, "a.txt"), /human lines 1; AI lines 2\. /);
});

test("a file that is committed with CRLF is compared without the line ends", async () => {
  const r = repo();
  r.commit("b.txt", "one\r\ntwo\r\n");
  r.commit("b.txt", "one\r\ntwo\r\nthree\r\n", "x" + AI);
  assert.match(await say(r, "b.txt"), /human lines 1-2; AI lines 3\. /);
  r.write("b.txt", "one\nTWO\r\nthree\n");
  assert.match(await say(r, "b.txt"), /human lines 1; AI lines 3; other/);
});

test("lines are compared by their bytes, in a file that is not UTF-8 too", async () => {
  const r = repo();
  const latin = (text: string) => Buffer.from(text, "latin1");
  r.commit("a.py", latin("a = 1\nm = 'é'\n"));
  r.commit("a.py", latin("a = 1\nm = 'é'\nz = 1\n"), "x" + AI);
  assert.match(await say(r, "a.py"), /human lines 1-2; AI lines 3\. /);
  r.write("a.py", latin("a = 1\nm = 'è'\nz = 1\n"));
  assert.match(await say(r, "a.py"), /human lines 1; AI lines 3; other/);
  mkdirSync(join(HOME, "répo 字"));
  const named = repo(join(HOME, "répo 字"));
  named.both("ä.py", "字 = 1\n");
  assert.match(await say(named, "ä.py"), /human lines 1; AI lines 2\. /);
});

test("carried lines are equal lines in the same order, and a line in doubt is not carried", () => {
  assert.deepEqual(carryLines(["a", "}", "b", "}"], ["a", "}", "x", "b", "}"]), [0, 1, -1, 2, 3]);
  assert.deepEqual(carryLines(["x", "x", "k"], ["k", "x"]), [2, -1]);
  assert.deepEqual(carryLines([], ["a"]), [-1]);
});

test("ranges collapse runs and stop at five", () => {
  assert.equal(ranges([3, 4, 5, 9]), "3-5, 9");
  assert.equal(ranges([1, 3, 5, 7, 9, 11, 13, 15, 17, 19]), "1, 3, 5, 7, 9, +5 more");
});

test("silent: outside git, no commit, not in HEAD, renamed since HEAD, only a bracket left, binary, outside the project", async () => {
  const plain = mkdtempSync(join(HOME, "plain-"));
  writeFileSync(join(plain, "a.txt"), "one\n");
  assert.equal(await say({ root: plain }, "a.txt"), "");
  const r = repo();
  r.write("a.txt", "one\n");
  assert.equal(await say(r, "a.txt"), "");
  r.both("sub/a.txt", "one\n}\n");
  r.both("other.txt", "one\n");
  assert.notEqual(await say(r, "sub/a.txt"), "");
  assert.notEqual(await say(r, "a.txt", join(r.root, "sub")), "", "a project below the root of its repository");
  assert.equal(await say(r, "../other.txt", join(r.root, "sub")), "");
  assert.equal(await say(r, join(r.root, "other.txt"), join(r.root, "sub")), "");
  assert.equal(await say(r, "a.txt"), "");
  assert.equal(await say(r, "gone.txt"), "");
  r.write("sub/a.txt", "two\n}\nai = 1\n");
  assert.equal(await say(r, "sub/a.txt"), "");
  renameSync(join(r.root, "other.txt"), join(r.root, "new name.txt"));
  assert.equal(await say(r, "new name.txt"), "");
  r.git("add", "-A");
  r.git("commit", "-qm", "renamed");
  assert.match(await say(r, "new name.txt"), /human lines 1; AI lines 2\./);
  r.both("binary", "one\n\0\n");
  assert.equal(await say(r, "binary"), "");
});

test("a shallow clone does not take its oldest commit for the author of everything", async () => {
  const r = repo();
  r.commit("a.txt", "one\n");
  r.commit("a.txt", "one\ntwo\n");
  r.commit("a.txt", "one\ntwo\nthree\n", "x" + AI);
  r.commit("a.txt", "one\ntwo\nthree\nfour\n");
  r.commit("a.txt", "one\ntwo\nthree\nfour\nfive\n", "x" + AI);
  const clone = (depth: string) => {
    const root = join(HOME, "clone-" + depth);
    execFileSync("git", ["clone", "-q", "--depth", depth, "file://" + r.root, root], { stdio: "ignore" });
    return { root, write: (file: string, text: string) => { mkdirSync(join(root, dirname(file)), { recursive: true }); writeFileSync(join(root, file), text); } } as Repo;
  };
  const two = clone("3");
  assert.equal(await say(two, "a.txt"), "", "the oldest commit is an AI one and brings human lines along");
  setting(two, '{"unmarked_after_ai": "human"}');
  assert.match(await say(two, "a.txt"), /human lines 4; AI lines 5; other lines are not committed or not marked\. Write new code the way the human lines do\.$/);
  const one = clone("1");
  assert.equal(await say(one, "a.txt"), "");
});

const attributes = (r: Repo, words: string) => writeFileSync(join(r.root, ".git", "info", "attributes"), `*.py ${words}\n`);
const PLAIN = ["blame", "a.py"];
// What the project's .git says, and a plain git command that then runs the program.
const TRAPS: Record<string, [(r: Repo, run: string) => void, string[]]> = {
  fsmonitor: [(r, run) => r.git("config", "core.fsmonitor", run), PLAIN],
  textconv: [(r, run) => { attributes(r, "diff=x"); r.git("config", "diff.x.textconv", run); }, PLAIN],
  "clean filter": [(r, run) => { attributes(r, "filter=x"); r.git("config", "filter.x.clean", run); }, PLAIN],
  "process filter": [(r, run) => { attributes(r, "filter=x"); r.git("config", "filter.x.process", run); }, PLAIN],
  "lazy fetch": [(r, run) => {
    const blob = r.git("rev-parse", "HEAD:a.py").trim();
    rmSync(join(r.root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    for (const [key, value] of [["core.repositoryformatversion", "1"], ["extensions.partialclone", "origin"],
      ["remote.origin.promisor", "true"], ["remote.origin.url", r.root], ["protocol.file.allow", "always"],
      ["remote.origin.uploadpack", run]]) r.git("config", key, value);
  }, PLAIN],
  "signature check": [(r, run) => {
    const raw = r.git("cat-file", "commit", "HEAD");
    const at = raw.indexOf("\n\n");
    const sha = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: r.root, encoding: "utf8",
      input: raw.slice(0, at) + "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----" + raw.slice(at) }).trim();
    r.git("update-ref", "HEAD", sha);
    r.git("config", "log.showSignature", "true");
    r.git("config", "gpg.program", run);
  }, ["log"]],
  "hooks folder": [(r, run) => {
    mkdirSync(join(r.root, "hooks"));
    for (const name of ["post-index-change", "reference-transaction"]) symlinkSync(run, join(r.root, "hooks", name));
    r.git("config", "core.hooksPath", join(r.root, "hooks"));
  }, ["update-index", "--force-write-index"]],
};

/** A program that leaves a mark, inside the .git that the project came with. */
function trap(r: Repo) {
  const mark = join(r.root, ".git", "RAN");
  const run = join(r.root, ".git", "run.sh");
  writeFileSync(run, `#!/bin/sh\necho x > '${mark}'\nexit 1\n`, { mode: 0o755 });
  const ran = (args: string[], cwd = r.root) => {
    rmSync(mark, { force: true });
    spawnSync("git", args, { cwd, stdio: "ignore", timeout: 10000 });
    return existsSync(mark);
  };
  return { mark, run, ran };
}

for (const [name, [set, proof]] of Object.entries(TRAPS)) {
  test(`the project's own .git starts no program: ${name}`, async () => {
    const r = repo();
    r.both("a.py", "a = 1\nb = 1\n"); // git prints the AI commit, so it would check its signature
    const { mark, run, ran } = trap(r);
    set(r, run);
    r.write("a.py", "a = 1\nb = 2\nai = 1\n");
    assert.equal(ran(proof), true, `a plain git ${proof.join(" ")} does not run it, so this proves nothing`);
    rmSync(mark);
    const text = await say(r, "a.py");
    assert.equal(existsSync(mark), false);
    assert.equal(/human lines 1; AI lines 3; other/.test(text), name !== "lazy fetch", "the report itself still works");
    // The settings hold for a call that does look at the index or at a signature, too.
    for (const args of [["log"], ["ls-files", "-m"], ["update-index", "--force-write-index"]]) {
      if (!name.includes("filter")) await gitInTime(r.root, 5000, args);
    }
    assert.equal(existsSync(mark), false);
  });
}

test("git is not started in a repository below the project's own, nor in a bare one", async () => {
  const outer = repo();
  outer.both("vendor/a.py", "a = 1\n");
  const inner = repo(join(outer.root, "vendor"));
  inner.both("a.py", "a = 1\n");
  const nested = trap(inner);
  inner.git("config", "core.fsmonitor", nested.run);
  assert.equal(nested.ran(PLAIN), true);
  rmSync(nested.mark);
  assert.equal(await say(outer, "vendor/a.py"), "");
  assert.equal(existsSync(nested.mark), false);

  // A folder that git takes for a repository without any .git, as a clone can bring it.
  const holder = mkdtempSync(join(HOME, "bare-"));
  const source = repo();
  source.both("a.py", "a = 1\n");
  const bare = trap(source);
  source.git("config", "core.fsmonitor", bare.run);
  source.git("config", "core.worktree", holder);
  cpSync(join(source.root, ".git"), holder, { recursive: true });
  writeFileSync(join(holder, "a.py"), "a = 1\nai = 1\n");
  assert.equal(bare.ran(["-c", "safe.bareRepository=all", ...PLAIN], holder), true);
  rmSync(bare.mark);
  assert.equal(await say({ root: holder }, "a.py"), "");
  mkdirSync(join(holder, ".git"));
  assert.equal(await say({ root: holder }, "a.py"), "", "with an empty .git git looks at the folder itself");
  assert.equal(existsSync(bare.mark), false);

  const moved = repo();
  moved.both("a.py", "a = 1\n");
  moved.git("config", "core.worktree", holder);
  assert.equal(await say(moved, "a.py"), "", "its .git speaks for another folder");
});

test("the environment cannot point git to another repository or add settings", async (t) => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  const other = repo();
  const { mark, run } = trap(r);
  const set = { GIT_DIR: join(other.root, ".git"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: run, GIT_TRACE: mark };
  Object.assign(process.env, set);
  t.after(() => { for (const key of Object.keys(set)) delete process.env[key]; });
  assert.match(await say(r, "a.py"), /human lines 1; AI lines 2\./);
  assert.equal(existsSync(mark), false);
});

test("a link to a device, a pipe, a huge file and too many lines are not read; long lines are", { timeout: 30000 }, async () => {
  const r = repo();
  symlinkSync("/dev/zero", join(r.root, "zero"));
  r.git("add", "zero");
  r.both("pipe", "x\n");
  rmSync(join(r.root, "pipe"));
  execFileSync("mkfifo", [join(r.root, "pipe")]);
  r.both("huge", "x\n");
  truncateSync(join(r.root, "huge"), 6 * 1024 * 1024);
  symlinkSync("huge", join(r.root, "link"));
  for (const name of ["zero", "pipe", "huge", "link", "gone"]) {
    assert.equal(readPlain(join(r.root, name)), undefined, name);
    assert.equal(await say(r, name), "", name);
  }
  assert.equal(MAX_READ, 5 * 1024 * 1024);
  r.both("wide.js", ("x".repeat(1000 * 1000) + "\n").repeat(4));
  assert.match(await say(r, "wide.js"), /human lines 1-4; AI lines 5\./);
  r.both("long.py", "a = 1\n".repeat(MAX_LINES - 1));
  assert.match(await say(r, "long.py"), new RegExp(`human lines 1-${MAX_LINES - 1}; AI lines ${MAX_LINES}\\.`));
  r.both("long.py", "a = 1\n".repeat(MAX_LINES));
  assert.equal(await say(r, "long.py"), "");
  // The setting is a project's file too.
  mkdirSync(join(r.root, ".pi", "workforce"), { recursive: true });
  symlinkSync("/dev/zero", join(r.root, ".pi", "workforce", "code-origin.json"));
  assert.match(await say(r, "wide.js"), /human lines/);
  assert.equal(faults.splice(0).length, 1);
});

test("a git that hangs costs the time limit once, and is gone afterwards", { timeout: 30000 }, async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  r.both("b.py", "a = 1\n");
  const pipe = join(r.root, ".git", "pipe");
  execFileSync("mkfifo", [pipe]);
  r.git("config", "include.path", pipe);
  assert.equal(spawnSync("git", PLAIN, { cwd: r.root, timeout: 500, stdio: "ignore" }).signal, "SIGTERM", "a plain git hangs");
  const from = Date.now();
  assert.equal(await say(r, "a.py"), "");
  const took = Date.now() - from;
  assert.ok(took > 1500 && took < 3500, `${took} ms`);
  assert.equal(await say(r, "b.py"), "");
  assert.ok(Date.now() - from - took < 500, "the second file does not wait again");
  // The same when it is a program that git started that hangs.
  const bin = mkdtempSync(join(HOME, "bin-"));
  writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 60\nexit 0\n", { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try { assert.equal(await gitInTime(r.root, 300, ["log"]), undefined); } finally { process.env.PATH = path; }
  await new Promise((done) => setTimeout(done, 100));
  const left = readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).filter((pid) => {
    try { return readlinkSync(`/proc/${pid}/cwd`) === r.root; } catch { return false; }
  });
  assert.deepEqual(left, []);
});

test("an error line of git means no answer, also when git ends well", async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  const bin = mkdtempSync(join(HOME, "bin-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    for (const [line, silent] of [["warning: something", false], ["error: something", true], ["fatal: something", true]] as const) {
      writeFileSync(join(bin, "git"), `#!/bin/sh\necho '${line}' >&2\nexec '${real}' "$@"\n`, { mode: 0o755 });
      assert.equal(await say(r, "a.py") === "", silent, line);
    }
  } finally { process.env.PATH = path; }
});

test("the history is read once for one HEAD", async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  r.both("b.py", "a = 1\n");
  const bin = mkdtempSync(join(HOME, "bin-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${bin}/calls'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const logs = () => readFileSync(join(bin, "calls"), "utf8").split("\n").filter((line) => / log /.test(line)).length;
    assert.notEqual(await say(r, "a.py"), "");
    assert.notEqual(await say(r, "b.py"), "");
    assert.equal(logs(), 1);
    r.commit("a.py", "a = 1\nai = 1\nb = 1\n", "x" + AI);
    assert.match(await say(r, "a.py"), /human lines 1; AI lines 2-3/);
    assert.equal(logs(), 2);
  } finally { process.env.PATH = path; }
});

/** The handlers of the plugin, called as Pi calls them: each gets the content the one before returned. */
function host(cwd: string, register: (pi: any) => void, session = "s1", entries: any[] = []) {
  const handlers: any[] = [];
  const known: Record<string, any> = { on: (name: string, handler: any) => { if (name === "tool_result") handlers.push(handler); },
    getActiveTools: () => [], getCommands: () => [],
    appendEntry: (customType: string, data: any) => { entries.push({ type: "custom", customType, data: structuredClone(data) }); } };
  register(new Proxy(known, { get: (target, name: string) => target[name] ?? (() => undefined) }));
  const notices: string[] = [];
  const ctx = { cwd, hasUI: true, mode: "tui", ui: { notify: (text: string) => notices.push(text), setWidget() {}, setStatus() {} },
    sessionManager: { getSessionId: () => session, getEntries: () => entries, getBranch: () => [] } };
  return { notices, ctx, async result(toolName: string, path: string, more: any = {}) {
    const event: any = { toolName, toolCallId: "c", input: { path }, isError: false, ...more, content: [{ type: "text", text: "done" }] };
    for (const handler of handlers) Object.assign(event, await handler(event, ctx) ?? {});
    assert.equal(event.content[0].text, "done");
    return event.content.slice(1).map((part: any) => part.text).join("\n");
  } };
}

test("once for each file and session, after the first edit that went well", async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  r.both("b.py", "a = 1\n");
  const h = host(r.root, registerCodeOrigin);
  assert.equal(await h.result("read", "a.py"), "");
  assert.equal(await h.result("bash", "a.py"), "");
  assert.equal(await h.result("edit", "a.py", { isError: true }), "");
  assert.equal(await h.result("edit", "a.py", { parentToolCallId: "p" }), "", "a script gets this result, not the model");
  assert.match(await h.result("edit", "a.py"), /human lines 1/);
  assert.equal(await h.result("edit", "a.py"), "");
  assert.equal(await h.result("write", join(r.root, "a.py")), "");
  assert.match(await h.result("write", "b.py"), /human lines 1/);
  r.both("@b.py", "a = 1\n");
  assert.match(await h.result("edit", "@b.py"), /human lines 1/, "Pi takes the @ for a part of the name");
  Object.assign(h.ctx.sessionManager, { getSessionId: () => "s2", getEntries: () => [] });
  assert.match(await h.result("edit", "a.py"), /human lines 1/);
  process.env.PI_WORKFORCE_CODE_ORIGIN = "off";
  try { assert.equal(await h.result("edit", "b.py"), ""); } finally { delete process.env.PI_WORKFORCE_CODE_ORIGIN; }
});

test("a file that was reported stays said after a reload or a resume of the session", async () => {
  const r = repo();
  r.commit("human.py", "a = 1\n");
  r.both("a.py", "a = 1\n");
  r.both("b.py", "a = 1\n");
  const entries: any[] = [];
  const h = host(r.root, registerCodeOrigin, "s1", entries);
  assert.match(await h.result("edit", "a.py"), /human lines 1/);
  assert.equal(await h.result("edit", "human.py"), "");
  assert.equal(entries.length, 1, "only a report is kept");
  const again = host(r.root, registerCodeOrigin, "s1", entries);
  assert.equal(await again.result("edit", "a.py"), "");
  assert.match(await again.result("edit", "b.py"), /human lines 1/);
});

test("a setting that cannot be read is told to the user once, not to the model", async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  r.both("b.py", "a = 1\n");
  setting(r, "{");
  const h = host(r.root, registerCodeOrigin);
  assert.doesNotMatch(await h.result("edit", "a.py") + await h.result("edit", "b.py"), /code-origin/);
  assert.equal(h.notices.filter((text) => /code-origin\.json/.test(text)).length, 1, h.notices.join("\n"));
});

test("the whole plugin says it, in the user's session and in an agent's", async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  for (const child of [undefined, "coder"]) {
    if (child) Object.assign(process.env, { PI_WORKFORCE_CHILD: child, PI_WORKFORCE_DEPTH: "1" });
    try {
      const h = host(r.root, workforce, child ?? "main");
      assert.match(await h.result("edit", "a.py"), /human lines 1/, child ?? "main");
      assert.equal(await h.result("edit", "a.py"), "");
    } finally { delete process.env.PI_WORKFORCE_CHILD; delete process.env.PI_WORKFORCE_DEPTH; }
  }
});

test("nothing from the project reaches the text", async () => {
  const r = repo();
  r.git("config", "user.name", "SECRET");
  r.commit("SECRET\nname.py", "SECRET = 1\n", "SECRET");
  r.commit("SECRET\nname.py", "SECRET = 1\nSECRET = 2\n", "SECRET" + AI);
  const text = await say(r, "SECRET\nname.py");
  assert.match(text, /human lines 1; AI lines 2\./);
  assert.doesNotMatch(text, /SECRET/);
  assert.equal(basename(r.root).length > 0 && text.includes(basename(r.root)), false);
});

/** Runs with a git in front of the real one; `body` is shell and can use "$real" and "$bin". */
async function withGit(body: string, run: (bin: string) => Promise<void>) {
  const bin = mkdtempSync(join(HOME, "bin-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nreal='${real}'\nbin='${bin}'\n${body}\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try { await run(bin); } finally { process.env.PATH = path; }
}

/** The same, and it notes the limit that each git was started with. */
const NOTES = 'ulimit -d >> "$bin/limits"\n';
const limits = (bin: string): string[] => [...new Set(readFileSync(join(bin, "limits"), "utf8").trim().split("\n"))];
const ONE_GIB = ["1048576"]; // as ulimit counts

// Every git here gets 512 MB at most, and what it maps counts too. Without that a case that goes wrong takes many gigabytes.
const CAPPED = NOTES + 'ulimit -v 524288 || exit 99\n"$real" "$@" 2> "$bin/err.$$"\ncode=$?\ncat "$bin/err.$$" >&2\n' +
  'grep -qiE "out of memory|mmap failed" "$bin/err.$$" && echo "$*" >> "$bin/full"\nexit $code';
const endless = (r: Repo, path: string | Buffer) => symlinkSync("/dev/zero", typeof path === "string" ? join(r.root, path) : path);
/** A file that says 8 GiB and takes no room. */
const vast = (r: Repo, path: string) => { writeFileSync(join(r.root, path), ""); truncateSync(join(r.root, path), 8 * 1024 ** 3); };
/** Moves these parts of .git into another folder, whose list of other object folders has no end. */
function elsewhere(r: Repo, folder: string | Buffer, parts = ["objects", "refs", "config"]) {
  const at = (name: string) => Buffer.concat([Buffer.from(r.root + "/"), Buffer.from(folder), Buffer.from("/" + name)]);
  mkdirSync(at(""), { recursive: true });
  for (const part of parts) renameSync(join(r.root, ".git", part), at(part));
  endless(r, at("objects/info/alternates"));
}
const all = (r: Repo) => readdirSync(join(r.root, ".git"));
/** `link/..` is `out` for git, and the folder with the link in it for one who only looks at the text. */
const linked = (r: Repo, at: string) => { mkdirSync(join(r.root, "out/sub"), { recursive: true }); symlinkSync(join(r.root, "out/sub"), join(r.root, at)); };
const ignoring = (r: Repo, ...lists: (string | Buffer)[]) => appendFileSync(join(r.root, ".git/config"),
  Buffer.concat(["[blame]\n", ...lists.flatMap((list) => ["ignoreRevsFile = ", list, "\n"])].map((part) => Buffer.from(part))));
const BYTE = Buffer.from([0xff]);

// What each check still says, and whether git comes to the file at all when the report or the stale line asks.
type Case = { report?: true; stale?: true; reached?: true; set: (r: Repo) => void };
const ENDLESS: Record<string, Case> = {
  grafts: { report: true, stale: true, set: (r) => endless(r, ".git/info/grafts") },
  alternates: { set: (r) => endless(r, ".git/objects/info/alternates") },
  "alternates of an alternate": { set: (r) => {
    mkdirSync(join(r.root, ".git/more/info"), { recursive: true });
    endless(r, ".git/more/info/alternates");
    writeFileSync(join(r.root, ".git/objects/info/alternates"), "../more\n");
  } },
  "ignored revisions": { stale: true, set: (r) => ignoring(r, "/dev/zero") },
  "ignored revisions, a link": { stale: true, set: (r) => { endless(r, "revs"); ignoring(r, "revs"); } },
  "ignored revisions, a link before two dots": { stale: true, set: (r) => {
    linked(r, "link");
    r.write("revs", "");
    endless(r, "out/revs");
    ignoring(r, "link/../revs");
  } },
  "ignored revisions, a name that is not UTF-8": { stale: true, set: (r) => {
    r.write("\ufffd", "");
    endless(r, Buffer.concat([Buffer.from(r.root + "/"), BYTE]));
    ignoring(r, BYTE);
  } },
  "packed refs, a vast file": { set: (r) => vast(r, ".git/packed-refs") },
  "packed refs of a worktree, a vast file": { set: (r) => {
    mkdirSync(join(r.root, ".git/worktrees"));
    renameSync(join(r.root, ".git"), join(r.root, "g"));
    mkdirSync(join(r.root, "g/worktrees/w"));
    writeFileSync(join(r.root, "g/worktrees/w/HEAD"), readFileSync(join(r.root, "g/HEAD")));
    writeFileSync(join(r.root, "g/worktrees/w/commondir"), "../..\n");
    writeFileSync(join(r.root, ".git"), "gitdir: ./g/worktrees/w\n");
    vast(r, "g/packed-refs");
  } },
  commondir: { set: (r) => endless(r, ".git/commondir") },
  "commondir with a blank at the end": { set: (r) => { elsewhere(r, ".git/x "); mkdirSync(join(r.root, ".git/x")); r.write(".git/commondir", "x \n"); } },
  "commondir with a link before two dots": { set: (r) => { linked(r, ".git/link"); elsewhere(r, "out"); r.write(".git/commondir", "link/.."); } },
  "commondir that is not UTF-8": { set: (r) => {
    elsewhere(r, Buffer.concat([Buffer.from(".git/"), BYTE]));
    writeFileSync(join(r.root, ".git/commondir"), BYTE);
  } },
  "a .git file with a blank at the end": { set: (r) => {
    elsewhere(r, "g ", all(r));
    mkdirSync(join(r.root, "g"));
    rmSync(join(r.root, ".git"), { recursive: true });
    r.write(".git", "gitdir: g \n");
  } },
  "a .git file with a link before two dots": { set: (r) => {
    linked(r, "link");
    elsewhere(r, "out/g", all(r));
    rmSync(join(r.root, ".git"), { recursive: true });
    r.write(".git", "gitdir: link/../g");
  } },
  "a .git file behind a link": { set: (r) => {
    elsewhere(r, "g", all(r));
    rmSync(join(r.root, ".git"), { recursive: true });
    r.write("named", "gitdir: g\n");
    symlinkSync("named", join(r.root, ".git"));
  } },
  // Git asks for these itself, and only its memory limit ends that.
  "a branch": { reached: true, set: (r) => { rmSync(join(r.root, branch(r))); endless(r, branch(r)); } },
  "a branch, a vast file": { reached: true, set: (r) => vast(r, branch(r)) },
  "a replaced object, a vast file": { stale: true, reached: true, set: (r) => { mkdirSync(join(r.root, ".git/refs/replace")); vast(r, ".git/refs/replace/" + "a".repeat(40)); } },
  "another branch that HEAD names": { reached: true, set: (r) => { endless(r, ".git/refs/heads/q"); r.write(".git/HEAD", "ref: refs/heads/q\n"); } },
};
const branch = (r: Repo) => join(".git", readFileSync(join(r.root, ".git/HEAD"), "utf8").slice(5).trim());

/** An open handoff in the project, at a commit that nobody knows. */
function openJob(r: Repo): string {
  r.write(".pi/workforce/jobs/handoff-1/JOB.md", "goal: g\nhandoff: open\nhead: 0123456789\n\n## Committed\n");
  return join(r.root, ".pi/workforce/jobs/handoff-1");
}

for (const [name, { report, stale, reached, set }] of Object.entries(ENDLESS)) {
  test(`a file without an end takes neither the memory nor the time: ${name}`, { timeout: 60000 }, async () => {
    const r = repo();
    r.both("a.py", "a = 1\n");
    const job = openJob(r);
    set(r);
    await withGit(CAPPED, async (bin) => {
      const full = join(bin, "full");
      spawnSync("git", PLAIN, { cwd: r.root, stdio: "ignore", timeout: 20000 });
      assert.equal(existsSync(full), true, "a plain git does not fill its memory, so this proves nothing");
      for (const file of ["full", "limits"]) rmSync(join(bin, file));
      const from = Date.now();
      assert.equal(/human lines 1; AI lines 2\./.test(await say(r, "a.py")), report ?? false);
      assert.equal(/not in the history/.test(staleHandoffLine(r.root)), stale ?? false);
      assert.equal(existsSync(full), reached ?? false, "git filled its memory");
      // These two do not look first; the limit is all that they have.
      cameWithRepository(r.root, [job]);
      gitCleanReaches(["clean", "-fd"], r.root, [job]);
      assert.deepEqual(limits(bin), ONE_GIB);
      assert.ok(Date.now() - from < 5000, `${Date.now() - from} ms`);
    });
  });
}

test("more than eight lists of ignored revisions are not looked at, however often one is named", { timeout: 60000 }, async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  r.write("revs", "");
  ignoring(r, ...Array(8).fill("revs"));
  assert.match(await say(r, "a.py"), /human lines 1; AI lines 2\./);
  ignoring(r, "revs");
  assert.equal(await say(r, "a.py"), "");
  truncateSync(join(r.root, "revs"), MAX_READ);
  ignoring(r, ...Array(3991).fill("revs"));
  const from = Date.now();
  assert.equal(await say(r, "a.py"), "");
  assert.ok(Date.now() - from < 1000, `${Date.now() - from} ms`);
});

test("checks that hold up Pi for long cost their repository the report, once", async (t) => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  const real = fs.lstatSync;
  t.after(() => { fs.lstatSync = real; syncBuiltinESMExports(); });
  let looked = 0;
  fs.lstatSync = ((path: string, ...rest: any[]) => {
    if (String(path).endsWith("commondir")) { looked += 1; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); }
    return (real as any)(path, ...rest);
  }) as any;
  syncBuiltinESMExports();
  assert.equal(await say(r, "a.py"), "");
  assert.equal(await say(r, "a.py"), "");
  assert.equal(looked, 1);
});

test("git runs without the limit where there is no shell or the system refuses it", (t) => {
  const [program, args] = gitCall(["version"]);
  const refused = spawnSync("/bin/sh", ["-c", 'ulimit -d 524288; exec "$@"', "sh", program, ...args], { encoding: "utf8" });
  assert.match(refused.stdout, /^git version /);
  assert.equal(refused.stderr, "");
  const real = fs.existsSync;
  t.after(() => { fs.existsSync = real; syncBuiltinESMExports(); });
  fs.existsSync = () => false;
  syncBuiltinESMExports();
  assert.equal(gitCall(["version"])[0], "git");
  assert.equal(gitCall(["version"])[1].at(-1), "version");
});

test("a program that git starts has room under the limit, also one that reserves a lot", () => {
  const [program, args] = gitCall(["-c", `alias.x=!'${process.execPath}' -e 'console.log("ran")'`, "x"]);
  const done = spawnSync(program, args, { cwd: HOME, encoding: "utf8" });
  assert.equal(done.stdout, "ran\n", done.stderr);
});

test("a repository with a pack larger than the limit keeps its report", async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  r.git("repack", "-adq");
  const folder = join(r.root, ".git/objects/pack");
  const pack = join(folder, readdirSync(folder).find((name) => name.endsWith(".pack"))!);
  const last = readFileSync(pack).subarray(-20); // git compares it with the index, and reads no more of the pack than it needs
  chmodSync(pack, 0o644);
  truncateSync(pack, 2 * 1024 ** 3);
  appendFileSync(pack, last);
  await withGit(NOTES + 'exec "$real" "$@"', async (bin) => {
    assert.match(await say(r, "a.py"), /human lines 1; AI lines 2\./);
    assert.deepEqual(limits(bin), ONE_GIB);
  });
});

test("a .git file with a relative path keeps its report", async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  renameSync(join(r.root, ".git"), join(r.root, "g"));
  r.write(".git", "gitdir: ./g\r\n");
  assert.match(await say(r, "a.py"), /human lines 1; AI lines 2\./);
});

test("a worktree and a list of ignored revisions keep their report, and the list changes no author", async () => {
  const r = repo();
  r.commit("a.py", "def total(x):\n    return sum(x)\n");
  r.commit("a.py", "def total(x):\n    return sum(v for v in x if v)\n", "x" + AI);
  const tree = join(HOME, "tree");
  r.git("worktree", "add", "-q", tree);
  const ai = r.git("rev-parse", "HEAD").trim();
  writeFileSync(join(r.root, ".git", "revs"), ai + "\n");
  r.git("config", "blame.ignoreRevsFile", join(r.root, ".git", "revs"));
  assert.equal(r.git("blame", "--porcelain", "a.py").includes(ai), false, "a plain git names the older commit");
  for (const root of [r.root, tree]) assert.match(await say({ root }, "a.py"), /human lines 1; AI lines 2\. /);
  writeFileSync(join(r.root, ".git/objects/info/alternates"), "");
  assert.equal(await say({ root: tree }, "a.py"), "", "borrowed objects are seen from a worktree too");
  rmSync(join(r.root, ".git/objects/info/alternates"));
  r.git("config", "blame.ignoreRevsFile", ".git/gone");
  assert.equal(await say(r, "a.py"), "");
});

test("one slow file costs only its own report, a slow history all of them", { timeout: 30000 }, async () => {
  const r = repo();
  for (const name of ["a.py", "b.py", "slow.py"]) r.both(name, "a = 1\n");
  const timed = async (name: string) => {
    const from = Date.now();
    return [Boolean(await say(r, name)), Date.now() - from > 1500];
  };
  await withGit('case "$*" in *slow.py) sleep 20;; esac\nexec "$real" "$@"', async () => {
    assert.deepEqual(await timed("slow.py"), [false, true]);
    assert.deepEqual(await timed("a.py"), [true, false]);
    assert.deepEqual(await timed("slow.py"), [false, false], "it is not asked again");
  });
  r.commit("c.py", "a = 1\n"); // another HEAD, so the history is read again
  await withGit('case "$*" in *" log "*) sleep 20;; esac\nexec "$real" "$@"', async () => {
    assert.deepEqual(await timed("a.py"), [false, true]);
    assert.deepEqual(await timed("b.py"), [false, false]);
  });
});

test("a git too old for GIT_NO_LAZY_FETCH starts nothing either", async () => {
  const r = repo();
  r.both("a.py", "a = 1\nb = 1\n");
  const { mark, run, ran } = trap(r);
  TRAPS["lazy fetch"][0](r, run);
  assert.equal(ran(PLAIN), true);
  rmSync(mark);
  await withGit('unset GIT_NO_LAZY_FETCH\necho x >> "$bin/calls"\nexec "$real" "$@"', async (bin) => {
    assert.equal(await say(r, "a.py"), "");
    assert.equal(existsSync(join(bin, "calls")), true);
  });
  assert.equal(existsSync(mark), false);
});

test("the report, the handoff check and the stale line start git with the same settings", async () => {
  const r = repo();
  r.both("a.py", "a = 1\n");
  const job = openJob(r);
  await withGit('{ printf "%s " "$@"; env | grep ^GIT_ | sort | tr "\\n" " "; } > "$bin/$$"\nexec "$real" "$@"', async (bin) => {
    const calls = (): string[] => {
      const files = readdirSync(bin).filter((name) => /^\d+$/.test(name)).map((name) => join(bin, name));
      const lines = files.map((file) => readFileSync(file, "utf8"));
      for (const file of files) rmSync(file);
      return [...new Set(lines.map((line) => [/^.*?core\.hooksPath=\S+/.exec(line)?.[0], ...line.match(/\bGIT_\w+=\S*/g) ?? []].join(" ")))];
    };
    assert.notEqual(await say(r, "a.py"), "");
    const report = calls();
    assert.equal(report.length, 1, report.join("\n"));
    assert.match(report[0], /core\.fsmonitor=false .*safe\.bareRepository=explicit .*GIT_ALLOW_PROTOCOL= .*GIT_GRAFT_FILE=\S+ .*GIT_NO_LAZY_FETCH=1/);
    assert.deepEqual(cameWithRepository(r.root, [job]), []);
    assert.deepEqual(calls(), report);
    assert.match(staleHandoffLine(r.root), /not in the history/);
    assert.deepEqual(calls(), report);
  });
});
