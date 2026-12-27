#!/usr/bin/env python3
"""Phase 3 sidecar tests: advisory queue, sampler, background watcher, no killing."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
HEAVY = ROOT / "pwf" / "bin" / "wf-heavy"
BG = ROOT / "pwf" / "bin" / "wf-bg-watch"
AGENTS = ROOT / "pwf" / "bin" / "wf-agents"


def run_cli(args, env):
    result = subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False, timeout=10)
    if result.returncode != 0:
        raise AssertionError("%s failed: %s" % (args, result.stderr.decode()))
    lines = result.stdout.decode().strip().splitlines()
    return json.loads(lines[-1])


class SidecarTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwf-sidecar-test-")
        self.root = Path(self.tmp.name)
        self.env = dict(os.environ)
        self.env["WORKFORCE_HEAVY_DIR"] = str(self.root / "heavy")
        self.env["WORKFORCE_BG_DIR"] = str(self.root / "bg")
        self.env["WORKFORCE_HEAVY_JOBS"] = "1"
        self.env["WORKFORCE_SUBAGENTS_DIR"] = str(self.root / "agents")
        self.env.pop("PI_WORKFORCE_SUBAGENTS", None)
        self.env.pop("WORKFORCE_SUBAGENTS", None)

    def tearDown(self):
        self.tmp.cleanup()

    def test_heavy_queue_is_advisory_and_never_throttles(self):
        first = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s1", "--digest", "d1", "--pid", str(os.getpid())], self.env)
        self.assertTrue(first["acquired"])
        ticket = first["ticket"]["id"]
        second = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s2", "--digest", "d2", "--pid", str(os.getpid())], self.env)
        self.assertFalse(second["acquired"])
        self.assertEqual(second["position"], 1)
        self.assertEqual(second["notice"]["kind"], "escalate_heavy")
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual(status["active"][0]["id"], ticket)
        self.assertEqual(len(status["queue"]), 1)
        released = run_cli([sys.executable, str(HEAVY), "release", "--id", ticket], self.env)
        self.assertTrue(released["released"])
        third = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s3", "--digest", "d3", "--pid", str(os.getpid())], self.env)
        self.assertTrue(third["acquired"])
        # An unrelated process is not killed or signalled by queue operations.
        sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(2)"])
        try:
            self.assertIsNone(sleeper.poll())
            run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s4", "--digest", "d4", "--pid", str(sleeper.pid)], {**self.env, "WORKFORCE_HEAVY_JOBS": "8"})
            self.assertIsNone(sleeper.poll())
        finally:
            sleeper.kill()
            sleeper.wait()

    def test_heavy_sampler_reports_proc_without_claiming_gpu_percent(self):
        sample = run_cli([sys.executable, str(HEAVY), "sample"], self.env)
        self.assertTrue(sample["available"])
        self.assertIn("loadavg", sample)
        self.assertIsNone(sample["gpuPercent"])
        self.assertIn("gpuCounterMax", sample)

    def test_agents_acquire_limit_release_and_limit_env(self):
        env = dict(self.env, PI_WORKFORCE_SUBAGENTS="1", WORKFORCE_SUBAGENTS="8")
        first = run_cli([sys.executable, str(AGENTS), "acquire", "--pid", str(os.getpid()),
                         "--session", "s1", "--spawn-id", "sp1"], env)
        self.assertTrue(first["acquired"])
        self.assertEqual(first["active"], 1)
        self.assertEqual(first["limit"], 1)
        slot = first["slot"]
        for key in ("id", "pid", "startTime", "session", "spawnId", "acquiredAt"):
            self.assertIn(key, slot)
        self.assertEqual(slot["pid"], os.getpid())
        self.assertEqual(slot["session"], "s1")
        self.assertEqual(slot["spawnId"], "sp1")
        self.assertIsNotNone(slot["startTime"])
        second = run_cli([sys.executable, str(AGENTS), "acquire", "--pid", str(os.getpid()),
                          "--session", "s2", "--spawn-id", "sp2"], env)
        self.assertFalse(second["acquired"])
        self.assertEqual(second["active"], 1)
        self.assertEqual(second["limit"], 1)
        self.assertGreaterEqual(second["position"], 1)
        status = run_cli([sys.executable, str(AGENTS), "status"], env)
        self.assertEqual(len(status["active"]), 1)
        self.assertEqual(status["active"][0]["id"], slot["id"])
        released = run_cli([sys.executable, str(AGENTS), "release", "--id", slot["id"]], env)
        self.assertTrue(released["released"])
        status = run_cli([sys.executable, str(AGENTS), "status"], env)
        self.assertEqual(status["active"], [])
        fallback_limit = run_cli([sys.executable, str(AGENTS), "status"],
                                 dict(self.env, WORKFORCE_SUBAGENTS="2"))
        self.assertEqual(fallback_limit["limit"], 2)
        clamped = run_cli([sys.executable, str(AGENTS), "status"],
                          dict(self.env, PI_WORKFORCE_SUBAGENTS="999"))
        self.assertEqual(clamped["limit"], 64)

    def test_agents_prunes_dead_pid_without_killing(self):
        sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(5)"])
        try:
            env = dict(self.env, WORKFORCE_SUBAGENTS="1")
            held = run_cli([sys.executable, str(AGENTS), "acquire", "--pid", str(sleeper.pid),
                            "--session", "dead", "--spawn-id", "sp-dead"], env)
            self.assertTrue(held["acquired"])
            status = run_cli([sys.executable, str(AGENTS), "status"], env)
            self.assertEqual(len(status["active"]), 1)
            self.assertIsNone(sleeper.poll())
        finally:
            sleeper.kill()
            sleeper.wait()
        status = run_cli([sys.executable, str(AGENTS), "status"], env)
        self.assertEqual(status["active"], [])
        again = run_cli([sys.executable, str(AGENTS), "acquire", "--pid", str(os.getpid()),
                         "--session", "live", "--spawn-id", "sp-live"], env)
        self.assertTrue(again["acquired"])
        self.assertEqual(again["active"], 1)

    def test_agents_prunes_start_time_mismatch(self):
        env = dict(self.env, PI_WORKFORCE_SUBAGENTS="1")
        held = run_cli([sys.executable, str(AGENTS), "acquire", "--pid", str(os.getpid()),
                        "--session", "s1", "--spawn-id", "sp1"], env)
        self.assertTrue(held["acquired"])
        state_path = self.root / "agents" / "state.json"
        state = json.loads(state_path.read_text(encoding="utf-8"))
        self.assertEqual(len(state["active"]), 1)
        state["active"][0]["startTime"] = int(state["active"][0]["startTime"] or 0) + 123456
        state_path.write_text(json.dumps(state), encoding="utf-8")
        status = run_cli([sys.executable, str(AGENTS), "status"], env)
        self.assertEqual(status["active"], [])
        again = run_cli([sys.executable, str(AGENTS), "acquire", "--pid", str(os.getpid()),
                         "--session", "s2", "--spawn-id", "sp2"], env)
        self.assertTrue(again["acquired"])

    def test_bg_watch_emits_once_when_job_ends(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.4)"])
        added = run_cli([sys.executable, str(BG), "add", "--pid", str(child.pid), "--session", "s1", "--label", "fixture"], self.env)
        self.assertEqual(added["job"]["state"], "running")
        status = run_cli([sys.executable, str(BG), "status"], self.env)
        self.assertEqual(len(status["jobs"]), 1)
        child.wait()
        time.sleep(0.1)
        first = run_cli([sys.executable, str(BG), "sample"], self.env)
        self.assertEqual(len(first["notices"]), 1)
        second = run_cli([sys.executable, str(BG), "sample"], self.env)
        self.assertEqual(len(second["notices"]), 0)
        status = run_cli([sys.executable, str(BG), "status"], self.env)
        self.assertEqual(status["jobs"][0]["state"], "done")


if __name__ == "__main__":
    unittest.main()
