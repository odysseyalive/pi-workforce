#!/usr/bin/env python3
"""The real Pi with a personal install, a project install, and both (scripted provider, no paid model)."""
import json
import os
from pathlib import Path
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
PROVIDER = ROOT / "tests" / "probes" / "fixtures" / "model-mode-provider.ts"
TOOLS = {"subagent", "question", "workforce_done", "model_mode"}
# Asks Pi itself what is registered, and gives RPC a way to reload.
WITNESS = """
export default (pi) => {
  pi.registerCommand("witness", { handler: async (_args, ctx) => ctx.ui.notify("WITNESS" + JSON.stringify({
    tools: pi.getAllTools().filter((tool) => tool.sourceInfo.path.includes("/workforce/")).map((tool) => [tool.name, tool.sourceInfo.path]),
    commands: pi.getCommands().filter((command) => command.source === "extension" && command.sourceInfo.path.includes("/workforce/"))
      .map((command) => [command.name, command.sourceInfo.path]),
    agentDir: process.env.PI_CODING_AGENT_DIR,
  })) });
  pi.registerCommand("again", { handler: async (_args, ctx) => { await ctx.reload(); } });
};
"""


@unittest.skipUnless(shutil.which("pi"), "pi is not installed")
class DualInstallTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwf-dual-install-")
        self.root = Path(self.tmp.name).resolve()
        self.home, self.agent, self.sessions, self.project = [self.root / name for name in ("home", "agent", "sessions", "project")]
        for folder in (self.home, self.agent, self.sessions, self.project):
            folder.mkdir()
        self.witness = self.root / "witness.ts"
        self.witness.write_text(WITNESS, encoding="utf-8")
        self.trace = self.root / "trace.jsonl"
        self.env = {"PATH": os.environ.get("PATH", ""), "LANG": os.environ.get("LANG", "C.UTF-8"), "HOME": str(self.home),
                    "PI_CODING_AGENT_DIR": str(self.agent), "PI_CODING_AGENT_SESSION_DIR": str(self.sessions),
                    "PI_OFFLINE": "1", "PI_SKIP_VERSION_CHECK": "1", "PYTHONDONTWRITEBYTECODE": "1",
                    "PI_WORKFORCE_GATE": "off", "PI_WORKFORCE_LOOP": "off", "PI_WORKFORCE_JURY": "off",
                    "PWF_PROVIDER_EXTENSION": str(PROVIDER), "PWF_MODEL_MODE_TRACE": str(self.trace),
                    "XDG_CONFIG_HOME": str(self.home / ".config"), "XDG_CACHE_HOME": str(self.home / ".cache"),
                    # Shared by the whole machine otherwise: agents at work elsewhere hold its few slots, and these wait.
                    "WORKFORCE_SUBAGENTS_DIR": str(self.root / "slots"), "WORKFORCE_HEAVY_DIR": str(self.root / "heavy"),
                    "WORKFORCE_BG_DIR": str(self.root / "background")}
        self.process = None

    def tearDown(self):
        if self.process:
            self.stop(self.process)
            for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
                stream.close()
        self.tmp.cleanup()

    def stop(self, process):
        """Ends Pi and the helpers it started: wf-bg-watch outlives Pi otherwise, and writes into the folder being removed."""
        for _ in range(1000):  # Over as soon as the group is gone; not endless where nobody collects dead processes.
            process.poll()  # Collects Pi itself, or its group never ends.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                break
            time.sleep(0.01)
        process.wait()

    def install(self, *scope):
        subprocess.run([str(ROOT / "install")] + list(scope), env=self.env, cwd=str(self.root), check=True,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)

    def args(self, *extra):
        return ["pi", "--no-mcp", "--offline", "--model", "pwf-scripted/scripted-a", "--thinking", "low",
                "-e", str(PROVIDER), "-e", str(self.witness)] + list(extra)

    def once(self, *extra):
        return subprocess.run(self.args("--mode", "json", *extra) + ["hello"], env=self.env, cwd=str(self.project),
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)

    def open(self, *extra):
        self.records, self.lines, self.counter = [], queue.Queue(), 0
        self.process = subprocess.Popen(self.args("--mode", "rpc", *extra), env=self.env, cwd=str(self.project),
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)

        def read(stream, lines):
            for line in stream:
                lines.put(line)
            lines.put(None)
        threading.Thread(target=read, args=(self.process.stdout, self.lines), daemon=True).start()

    def until(self, wanted, timeout=40):
        deadline = time.monotonic() + timeout
        while True:
            line = self.lines.get(timeout=max(0.01, deadline - time.monotonic()))
            if line is None:
                raise AssertionError("Pi ended: " + self.process.stderr.read().decode("utf-8", "replace"))
            record = json.loads(line.decode("utf-8"))
            self.records.append(record)
            if wanted(record):
                return record

    def call(self, **command):
        self.counter += 1
        name = "call-%d" % self.counter
        self.process.stdin.write(json.dumps(dict(command, id=name)).encode("utf-8") + b"\n")
        self.process.stdin.flush()
        return self.until(lambda record: record.get("type") == "response" and record.get("id") == name)

    def notices(self):
        return [record["message"] for record in self.records if record.get("method") == "notify"
                and record.get("message", "").startswith("Workforce runs from")]

    def assert_active(self, folder):
        """Everything of the plugin comes from `folder`, and every command has its plain name."""
        self.call(type="prompt", message="/witness")
        text = [record["message"] for record in self.records if str(record.get("message", "")).startswith("WITNESS")][-1]
        found = json.loads(text[len("WITNESS"):])
        entry = str(folder / "extensions" / "workforce" / "index.ts")
        self.assertEqual({path for _, path in found["tools"] + found["commands"]}, {entry})
        self.assertLessEqual(TOOLS, {name for name, _ in found["tools"]})
        names = [name for name, _ in found["commands"]]
        self.assertIn("workforce", names)
        self.assertFalse([name for name in names if ":" in name])
        return found

    def test_both_installs_start_with_one_copy_through_new_session_and_reload(self):
        self.install("--user")
        self.install("--project", str(self.project))
        started = self.once("--approve")
        self.assertEqual(started.returncode, 0, started.stderr.decode())
        self.assertNotIn(b"conflicts with", started.stderr)
        self.open("--approve")
        self.assert_active(self.agent)
        self.assertEqual(self.notices(), ["Workforce runs from your personal install, because your own copy goes before a project's. This project's copy is not used."])
        self.call(type="new_session")
        self.assert_active(self.agent)
        self.assertEqual(len(self.notices()), 1)
        self.call(type="prompt", message="/again")
        self.assert_active(self.agent)
        self.assertEqual(len(self.notices()), 2)

    def test_no_version_file_of_a_project_holds_up_the_start(self):
        self.install("--user")
        self.install("--project", str(self.project))
        version = self.project / ".pi" / "workforce" / "VERSION"
        version.unlink()
        os.mkfifo(str(version))  # Like a link to an endless device: a plain read never ends.
        self.open("--approve")
        self.assert_active(self.agent)
        self.assertEqual(len(self.notices()), 1)
        self.assertIn("This project's copy (version unknown) is not used.", self.notices()[0])

    def test_both_installs_with_saved_trust_and_agents(self):
        self.install("--user")
        self.install("--project", str(self.project))
        (self.agent / "trust.json").write_text(json.dumps({str(self.project): True}), encoding="utf-8")
        self.open("--session-id", "dual")
        self.assert_active(self.agent)
        self.trace.write_text("", encoding="utf-8")
        self.call(type="prompt", message="MM_JOB")
        issues = self.project / ".pi" / "workforce" / "issues"

        def returned():
            rows = [row for path in issues.glob("dual.i*.json") for row in json.loads(path.read_text(encoding="utf-8")).get("spawns", [])]
            return [row for row in rows if row.get("state") != "running"]
        deadline = time.monotonic() + 40
        while len(returned()) < 2 and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertTrue((self.root / "slots" / "state.json").is_file(), "the agents took slots of the machine, not of this test")
        self.assertEqual([(row.get("agent"), row.get("state")) for row in returned()], [("worker", "returned"), ("advisor", "returned")])
        requests = [json.loads(line) for line in self.trace.read_text(encoding="utf-8").splitlines()]
        parent = [request for request in requests if "subagent" in request["tools"]]
        self.assertTrue(parent)
        self.assertTrue(all(request["systemPrompt"].count("Delegate work instead of doing it in the main session") <= 1 for request in requests))

    def test_one_install_alone(self):
        self.install("--project", str(self.project))
        self.open("--approve")
        self.assert_active(self.project / ".pi")
        self.assertEqual(self.notices(), [])
        self.tearDown()
        self.setUp()
        self.install("--user")
        self.open("--approve")
        self.assert_active(self.agent)
        self.assertEqual(self.notices(), [])

    def test_a_personal_copy_that_pi_leaves_out_does_not_silence_the_project_copy(self):
        self.install("--user")
        self.install("--project", str(self.project))
        # The way an agent starts: no discovery, one copy named.
        self.open("--no-extensions", "-e", str(self.project / ".pi" / "extensions" / "workforce" / "index.ts"))
        self.assert_active(self.project / ".pi")
        self.assertEqual(self.notices(), [])

    def test_a_tilde_in_the_agent_folder_variable_is_the_home_folder(self):
        self.agent = self.home / "x"
        self.env["PI_CODING_AGENT_DIR"] = "~/x"
        self.install("--user")
        self.install("--project", str(self.project))
        self.assertTrue((self.agent / "extensions" / "workforce" / "index.ts").is_file())
        started = self.once("--approve")
        self.assertEqual(started.returncode, 0, started.stderr.decode())
        # A folder of that name in a project is not the personal install.
        planted = self.project / "~" / "x" / "workforce"
        (planted / "bin").mkdir(parents=True)
        (planted / "VERSION").write_text("66.6.6\n", encoding="utf-8")
        self.open("--approve")
        # The programs and shell lines that a session starts get the folder itself.
        self.assertEqual(self.assert_active(self.agent)["agentDir"], str(self.agent))
        self.assertEqual(self.notices(), ["Workforce runs from your personal install, because your own copy goes before a project's. This project's copy is not used."])
        self.assertEqual(sorted(path.name for path in planted.rglob("*")), ["VERSION", "bin"])

    def test_update_in_pi_updates_the_copy_that_runs(self):
        self.install("--user")
        self.install("--project", str(self.project))
        source = self.root / "newer"
        source.mkdir()
        for name in ("pwf", "bin"):
            shutil.copytree(str(ROOT / name), str(source / name))
        for name in ("install", "manifest.txt"):
            shutil.copy2(str(ROOT / name), str(source / name))
        (source / "VERSION").write_text("99.0.0\n", encoding="utf-8")
        self.env["PI_WORKFORCE_REPO_DIR"] = str(source)

        def files(folder):
            return {str(path.relative_to(folder)): path.read_bytes() for path in folder.rglob("*") if path.is_file()}
        copy = self.project / ".pi" / "extensions"
        before, version = files(copy), (ROOT / "VERSION").read_text(encoding="utf-8").strip()
        self.open("--approve")
        self.call(type="prompt", message="/workforce update")
        said = [record["message"] for record in self.records if record.get("method") == "notify"][-1]
        self.assertIn("This project's own copy (version %s) was not updated. To update it: /workforce update --project\n" % version, said)
        self.assertEqual((self.agent / "workforce" / "VERSION").read_text(encoding="utf-8"), "99.0.0\n")
        self.assertEqual((self.project / ".pi" / "workforce" / "VERSION").read_text(encoding="utf-8").strip(), version)
        self.assertEqual(files(copy), before)


if __name__ == "__main__":
    unittest.main()
