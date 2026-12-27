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
