#!/usr/bin/env python3
"""Phase 3 sidecar tests: heavy queue, load sampler, background watcher, no killing."""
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
        self.env.pop("WORKFORCE_GPU_SYSFS", None)
        self.env.pop("WORKFORCE_LOADAVG_FILE", None)
        self.env.pop("WORKFORCE_HEAVY_CPU_LOAD", None)
        self.env.pop("WORKFORCE_HEAVY_WAIT_TIMEOUT_MS", None)
        self.env.pop("PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS", None)

    def tearDown(self):
        self.tmp.cleanup()

    def test_heavy_queue_queues_and_never_kills_running_jobs(self):
        first = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s1", "--digest", "d1", "--pid", str(os.getpid())], self.env)
        self.assertTrue(first["acquired"])
        ticket = first["ticket"]["id"]
        second = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s2", "--digest", "d2", "--pid", str(os.getpid())], self.env)
        self.assertFalse(second["acquired"])
        self.assertEqual(second["position"], 1)
        self.assertEqual(second["notice"]["kind"], "escalate_heavy")
        self.assertIn("waiting", second["notice"]["message"])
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

    def test_heavy_request_id_reuses_queue_row_and_promotes_same_ticket(self):
        holder = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "holder", "--digest", "dh", "--pid", str(os.getpid())], self.env)
        self.assertTrue(holder["acquired"])
        first = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "waiter", "--digest", "dw",
                         "--pid", str(os.getpid()), "--request-id", "req-wait"], self.env)
        self.assertFalse(first["acquired"])
        queued_id = first["ticket"]["id"]
        self.assertEqual(first["position"], 1)
        repeated = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "waiter", "--digest", "dw",
                            "--pid", str(os.getpid()), "--request-id", "req-wait"], self.env)
        self.assertFalse(repeated["acquired"])
        self.assertEqual(repeated["ticket"]["id"], queued_id)
        self.assertEqual(repeated["position"], 1)
        for _ in range(3):
            again = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "waiter", "--digest", "dw",
                             "--pid", str(os.getpid()), "--request-id", "req-wait"], self.env)
            self.assertFalse(again["acquired"])
            self.assertEqual(again["notice"]["id"], first["notice"]["id"])
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual(len(status["queue"]), 1)
        self.assertEqual(status["queue"][0]["id"], queued_id)
        escalate = [n for n in status["notices"] if n["kind"] == "escalate_heavy"
                    and n["message"].find("waiter") >= 0]
        self.assertEqual(len(escalate), 1, "one wait notice per request id")
        released_holder = run_cli([sys.executable, str(HEAVY), "release", "--id", holder["ticket"]["id"]], self.env)
        self.assertTrue(released_holder["released"])
        promoted = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "waiter", "--digest", "dw",
                            "--pid", str(os.getpid()), "--request-id", "req-wait"], self.env)
        self.assertTrue(promoted["acquired"])
        self.assertTrue(promoted.get("promoted"))
        self.assertEqual(promoted["ticket"]["id"], queued_id)
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual([row["id"] for row in status["active"]], [queued_id])
        self.assertEqual(status["queue"], [])
        released = run_cli([sys.executable, str(HEAVY), "release", "--id", queued_id], self.env)
        self.assertTrue(released["released"])
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual(status["active"], [])
        self.assertEqual(status["queue"], [])

        holder = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "holder2", "--digest", "dh2", "--pid", str(os.getpid())], self.env)
        queued = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "waiter2", "--digest", "dw2",
                          "--pid", str(os.getpid()), "--request-id", "req-wait2"], self.env)
        self.assertFalse(queued["acquired"])
        released_queue = run_cli([sys.executable, str(HEAVY), "release", "--id", queued["ticket"]["id"]], self.env)
        self.assertTrue(released_queue["released"])
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual(status["queue"], [])
        self.assertEqual([row["id"] for row in status["active"]], [holder["ticket"]["id"]])
        run_cli([sys.executable, str(HEAVY), "release", "--id", holder["ticket"]["id"]], self.env)

    def test_heavy_prunes_dead_pids_from_active_and_queue(self):
        sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(5)"])
        dead_pid = sleeper.pid
        sleeper.kill()
        sleeper.wait()
        live = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "live", "--digest", "dl", "--pid", str(os.getpid())], self.env)
        self.assertTrue(live["acquired"])
        queued = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "deadq", "--digest", "dq",
                          "--pid", str(dead_pid), "--request-id", "req-dead"], self.env)
        self.assertFalse(queued["acquired"])
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual([row["id"] for row in status["active"]], [live["ticket"]["id"]])
        self.assertEqual(status["queue"], [])
        self.assertTrue(any(notice["kind"] == "released_dead" for notice in status["notices"]))
        run_cli([sys.executable, str(HEAVY), "release", "--id", live["ticket"]["id"]], self.env)
        dead_active = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "deada", "--digest", "da", "--pid", str(dead_pid)], self.env)
        self.assertTrue(dead_active["acquired"])
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual(status["active"], [])
        self.assertEqual(status["queue"], [])

    def test_heavy_reown_updates_pid_start_time_and_prunes_new_pid(self):
        old = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(5)"])
        new = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(5)"])
        try:
            acquired = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s1",
                                "--digest", "d1", "--pid", str(old.pid)], self.env)
            self.assertTrue(acquired["acquired"])
            ticket = acquired["ticket"]
            self.assertIn("startTime", ticket)
            old.kill()
            old.wait()
            # Reown must find the ticket even though the old pid is already dead.
            reowned = run_cli([sys.executable, str(HEAVY), "reown", "--id", ticket["id"],
                               "--pid", str(new.pid)], self.env)
            self.assertTrue(reowned["reowned"])
            self.assertEqual(reowned["id"], ticket["id"])
            self.assertEqual(reowned["ticket"]["pid"], new.pid)
            self.assertIsNotNone(reowned["ticket"]["startTime"])
            status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
            self.assertEqual([row["id"] for row in status["active"]], [ticket["id"]])
            self.assertEqual(status["active"][0]["pid"], new.pid)
            self.assertEqual(status["active"][0]["startTime"], reowned["ticket"]["startTime"])
            self.assertFalse(any(notice["kind"] == "released_dead" for notice in status["notices"]))
            self.assertIsNone(new.poll())
            new.kill()
            new.wait()
        finally:
            for child in (old, new):
                if child.poll() is None:
                    child.kill()
                child.wait()
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual(status["active"], [])
        self.assertEqual(status["queue"], [])
        self.assertTrue(any(notice["kind"] == "released_dead" for notice in status["notices"]))
        again = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "after",
                         "--digest", "da", "--pid", str(os.getpid())], self.env)
        self.assertTrue(again["acquired"])
        run_cli([sys.executable, str(HEAVY), "release", "--id", again["ticket"]["id"]], self.env)

    def test_heavy_prunes_start_time_mismatch(self):
        held = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s1",
                        "--digest", "d1", "--pid", str(os.getpid())], self.env)
        self.assertTrue(held["acquired"])
        state_path = self.root / "heavy" / "state.json"
        state = json.loads(state_path.read_text(encoding="utf-8"))
        self.assertEqual(len(state["active"]), 1)
        self.assertIsNotNone(state["active"][0]["startTime"])
        state["active"][0]["startTime"] = int(state["active"][0]["startTime"]) + 123456
        state_path.write_text(json.dumps(state), encoding="utf-8")
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual(status["active"], [])
        self.assertEqual(status["queue"], [])
        self.assertTrue(any(notice["kind"] == "released_dead" for notice in status["notices"]))
        again = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s2",
                         "--digest", "d2", "--pid", str(os.getpid())], self.env)
        self.assertTrue(again["acquired"])
        run_cli([sys.executable, str(HEAVY), "release", "--id", again["ticket"]["id"]], self.env)

    def test_heavy_sampler_reports_proc_and_unknown_gpu_fallback(self):
        missing = self.root / "missing-drm"
        sample = run_cli([sys.executable, str(HEAVY), "sample"], {**self.env, "WORKFORCE_GPU_SYSFS": str(missing)})
        self.assertTrue(sample["available"])
        self.assertIn("loadavg", sample)
        self.assertIsNone(sample["gpuPercent"])
        self.assertEqual(sample["gpuSource"], "unknown")
        self.assertIn("gpuCounterMax", sample)

        malformed = self.root / "malformed-drm"
        for card, value in (("card0", "not-a-number"), ("card1", "NaN"), ("card2", "")):
            device = malformed / card / "device"
            device.mkdir(parents=True)
            (device / "gpu_busy_percent").write_text(value, encoding="utf-8")
        (malformed / "card3" / "device").mkdir(parents=True)
        sample = run_cli([sys.executable, str(HEAVY), "sample"], {**self.env, "WORKFORCE_GPU_SYSFS": str(malformed)})
        self.assertIsNone(sample["gpuPercent"])
        self.assertEqual(sample["gpuSource"], "unknown")

    def test_heavy_sampler_reads_multi_card_max_and_clamps_gpu_percent(self):
        drm = self.root / "drm"
        for card, value in (("card0", "35"), ("card1", "87"), ("card2", "100"), ("card3", "4")):
            device = drm / card / "device"
            device.mkdir(parents=True)
            (device / "gpu_busy_percent").write_text(value + "\n", encoding="utf-8")
        (drm / "card4" / "device").mkdir(parents=True)
        sample = run_cli([sys.executable, str(HEAVY), "sample"], {**self.env, "WORKFORCE_GPU_SYSFS": str(drm)})
        self.assertEqual(sample["gpuPercent"], 100)
        self.assertEqual(sample["gpuSource"], "drm-sysfs")
        self.assertIn("gpuCounterMax", sample)

        clamped = self.root / "clamped-drm"
        device = clamped / "card0" / "device"
        device.mkdir(parents=True)
        (device / "gpu_busy_percent").write_text("150\n", encoding="utf-8")
        sample = run_cli([sys.executable, str(HEAVY), "sample"], {**self.env, "WORKFORCE_GPU_SYSFS": str(clamped)})
        self.assertEqual(sample["gpuPercent"], 100)
        self.assertEqual(sample["gpuSource"], "drm-sysfs")
        (device / "gpu_busy_percent").write_text("-5\n", encoding="utf-8")
        sample = run_cli([sys.executable, str(HEAVY), "sample"], {**self.env, "WORKFORCE_GPU_SYSFS": str(clamped)})
        self.assertEqual(sample["gpuPercent"], 0)
        self.assertEqual(sample["gpuSource"], "drm-sysfs")

    def test_heavy_gpu_lane_waits_for_gpu_busy_while_cpu_lane_runs(self):
        drm = self.root / "busy-drm"
        device = drm / "card0" / "device"
        device.mkdir(parents=True)
        busy = device / "gpu_busy_percent"
        busy.write_text("95\n", encoding="utf-8")
        env = dict(self.env, WORKFORCE_GPU_SYSFS=str(drm), WORKFORCE_HEAVY_JOBS="2")
        blocked = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "gpu1", "--digest", "dg",
                           "--lane", "gpu", "--pid", str(os.getpid()), "--request-id", "req-gpu"], env)
        self.assertFalse(blocked["acquired"])
        self.assertEqual(blocked["gpuPercent"], 95)
        self.assertEqual(blocked["gpuSource"], "drm-sysfs")
        self.assertEqual(blocked["notice"]["kind"], "escalate_heavy")
        self.assertIn("GPU busy", blocked["notice"]["message"])
        self.assertIn("95%", blocked["notice"]["message"])
        self.assertIn("waiting for GPU load below 80%", blocked["notice"]["message"])
        cpu = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "cpu1", "--digest", "dc",
                       "--lane", "cpu", "--pid", str(os.getpid())], env)
        self.assertTrue(cpu["acquired"])
        self.assertEqual(cpu["gpuPercent"], 95)
        self.assertEqual(cpu["gpuSource"], "drm-sysfs")
        self.assertEqual(cpu["ticket"]["lane"], "cpu")
        busy.write_text("20\n", encoding="utf-8")
        promoted = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "gpu1", "--digest", "dg",
                            "--lane", "gpu", "--pid", str(os.getpid()), "--request-id", "req-gpu"], env)
        self.assertTrue(promoted["acquired"])
        self.assertTrue(promoted.get("promoted"))
        self.assertEqual(promoted["ticket"]["id"], blocked["ticket"]["id"])
        self.assertEqual(promoted["ticket"]["lane"], "gpu")
        self.assertEqual(promoted["gpuPercent"], 20)
        self.assertEqual(promoted["gpuSource"], "drm-sysfs")
        self.assertIn("Heavy slot acquired", promoted["notice"]["message"])

    def test_heavy_gpu_lane_jobs_limit_while_cpu_lane_runs_beside(self):
        drm = self.root / "low-drm"
        device = drm / "card0" / "device"
        device.mkdir(parents=True)
        (device / "gpu_busy_percent").write_text("10\n", encoding="utf-8")
        env = dict(self.env, WORKFORCE_GPU_SYSFS=str(drm), WORKFORCE_HEAVY_JOBS="3",
                   WORKFORCE_HEAVY_GPU_JOBS="1")
        first = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "g1", "--digest", "d1",
                         "--lane", "gpu", "--pid", str(os.getpid()), "--request-id", "req-g1"], env)
        self.assertTrue(first["acquired"])
        self.assertEqual(first["ticket"]["lane"], "gpu")
        second = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "g2", "--digest", "d2",
                          "--lane", "gpu", "--pid", str(os.getpid()), "--request-id", "req-g2"], env)
        self.assertFalse(second["acquired"])
        self.assertEqual(second["gpuActive"], 1)
        self.assertEqual(second["gpuLimit"], 1)
        self.assertIn("GPU lane busy (1/1 active)", second["notice"]["message"])
        cpu = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "c1", "--digest", "d3",
                       "--lane", "cpu", "--pid", str(os.getpid())], env)
        self.assertTrue(cpu["acquired"])
        self.assertEqual(cpu["active"], 2)
        status = run_cli([sys.executable, str(HEAVY), "status"], env)
        self.assertEqual(status["gpuPercent"], 10)
        self.assertEqual(status["gpuSource"], "drm-sysfs")
        self.assertEqual(status["gpuActive"], 1)
        self.assertEqual(status["gpuLimit"], 1)
        self.assertEqual(len(status["active"]), 2)
        released = run_cli([sys.executable, str(HEAVY), "release", "--id", first["ticket"]["id"]], env)
        self.assertTrue(released["released"])
        promoted = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "g2", "--digest", "d2",
                            "--lane", "gpu", "--pid", str(os.getpid()), "--request-id", "req-g2"], env)
        self.assertTrue(promoted["acquired"])
        self.assertTrue(promoted.get("promoted"))
        self.assertEqual(promoted["ticket"]["lane"], "gpu")
        clamped = run_cli([sys.executable, str(HEAVY), "status"],
                          dict(env, WORKFORCE_HEAVY_GPU_JOBS="999"))
        self.assertEqual(clamped["gpuLimit"], 64)
        floored = run_cli([sys.executable, str(HEAVY), "status"],
                          dict(env, WORKFORCE_HEAVY_GPU_JOBS="0"))
        self.assertEqual(floored["gpuLimit"], 1)

    def test_heavy_gpu_lane_unknown_reading_proceeds_with_notice(self):
        missing = self.root / "missing-drm"
        env = dict(self.env, WORKFORCE_GPU_SYSFS=str(missing))
        acquired = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "gu", "--digest", "du",
                            "--lane", "gpu", "--pid", str(os.getpid())], env)
        self.assertTrue(acquired["acquired"])
        self.assertIsNone(acquired["gpuPercent"])
        self.assertEqual(acquired["gpuSource"], "unknown")
        self.assertEqual(acquired["ticket"]["lane"], "gpu")
        self.assertIn("Heavy slot acquired", acquired["notice"]["message"])
        self.assertIn("GPU load unknown", acquired["notice"]["message"])
        status = run_cli([sys.executable, str(HEAVY), "status"], env)
        self.assertIsNone(status["gpuPercent"])
        self.assertEqual(status["gpuSource"], "unknown")
        self.assertEqual(status["gpuActive"], 1)

    def test_heavy_cpu_load_gate_and_unknown_fallback(self):
        high = self.root / "load-high"
        low = self.root / "load-low"
        high.write_text("999.0 0.0 0.0 1/1 1\n", encoding="utf-8")
        low.write_text("0.0 0.0 0.0 1/1 1\n", encoding="utf-8")
        base = dict(self.env, WORKFORCE_HEAVY_CPU_LOAD="0.5")
        busy_env = dict(base, WORKFORCE_LOADAVG_FILE=str(high), WORKFORCE_HEAVY_DIR=str(self.root / "h-busy"))
        blocked = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "cpu", "--digest", "d1",
                           "--pid", str(os.getpid())], busy_env)
        self.assertFalse(blocked["acquired"])
        self.assertEqual(blocked["ticket"]["state"], "queued")
        self.assertIn("CPU load busy", blocked["notice"]["message"])
        self.assertEqual(blocked["loadSource"], "file")
        self.assertGreater(blocked["loadPerThread"], 0.5)
        # GPU lane ignores CPU load and is admitted when its GPU reading is low.
        gpu_root = self.root / "drm-low"
        dev = gpu_root / "card0" / "device"
        dev.mkdir(parents=True)
        (dev / "gpu_busy_percent").write_text("5\n", encoding="utf-8")
        gpu = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "gpu", "--digest", "d2",
                       "--lane", "gpu", "--pid", str(os.getpid())],
                      dict(busy_env, WORKFORCE_GPU_SYSFS=str(gpu_root), WORKFORCE_HEAVY_DIR=str(self.root / "h-gpu")))
        self.assertTrue(gpu["acquired"])
        self.assertNotIn("CPU load busy", gpu["notice"]["message"])
        # Lowering load lets the CPU job acquire; missing load gate reports unknown and allows.
        low_env = dict(base, WORKFORCE_LOADAVG_FILE=str(low), WORKFORCE_HEAVY_DIR=str(self.root / "h-low"))
        allowed = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "cpu", "--digest", "d3",
                           "--pid", str(os.getpid())], low_env)
        self.assertTrue(allowed["acquired"])
        missing_env = dict(base, WORKFORCE_LOADAVG_FILE=str(self.root / "no-such-load"),
                           WORKFORCE_HEAVY_DIR=str(self.root / "h-missing"))
        unknown = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "cpu", "--digest", "d4",
                           "--pid", str(os.getpid())], missing_env)
        self.assertTrue(unknown["acquired"])
        self.assertEqual(unknown["loadSource"], "unknown")
        self.assertIn("CPU load unknown", unknown["notice"]["message"])
        sample = run_cli([sys.executable, str(HEAVY), "sample"], dict(missing_env, WORKFORCE_GPU_SYSFS=str(self.root / "no-drm")))
        self.assertIsNone(sample["loadPerThread"])
        self.assertEqual(sample["loadSource"], "unknown")
        self.assertIn("loadThreshold", sample)

    def test_heavy_run_waits_for_cpu_load_and_optional_timeout(self):
        high = self.root / "load-high2"
        low = self.root / "load-low2"
        low.write_text("0.0 0.0 0.0 1/1 1\n", encoding="utf-8")
        high.write_text("999.0 0.0 0.0 1/1 1\n", encoding="utf-8")
        log = self.root / "run.log"
        env = dict(self.env, WORKFORCE_HEAVY_DIR=str(self.root / "h-run"),
                   WORKFORCE_LOADAVG_FILE=str(high), WORKFORCE_HEAVY_CPU_LOAD="0.5",
                   WORKFORCE_HEAVY_POLL_SECONDS="0.05", WORKFORCE_HEAVY_WAIT_TIMEOUT_MS="150")
        timed = subprocess.run([sys.executable, str(HEAVY), "run", "--session", "run", "--digest", "d",
                                "--log", str(log), "--command", "printf SHOULD_NOT_RUN"],
                               env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10, check=False)
        self.assertEqual(timed.returncode, 75)
        self.assertIn("timed out", log.read_text(encoding="utf-8"))
        self.assertNotIn("SHOULD_NOT_RUN", log.read_text(encoding="utf-8"))
        status = run_cli([sys.executable, str(HEAVY), "status"], env)
        self.assertEqual(status["active"], [])
        self.assertEqual(status["queue"], [])

    def test_heavy_sampler_and_status_include_cpu_load(self):
        low = self.root / "load-low3"
        low.write_text("1.6 0.5 0.2 1/1 1\n", encoding="utf-8")
        env = dict(self.env, WORKFORCE_LOADAVG_FILE=str(low), WORKFORCE_HEAVY_CPU_LOAD="0.75")
        sample = run_cli([sys.executable, str(HEAVY), "sample"], {**env, "WORKFORCE_GPU_SYSFS": str(self.root / "none")})
        self.assertEqual(sample["loadSource"], "file")
        self.assertAlmostEqual(sample["loadavg"][0], 1.6)
        self.assertAlmostEqual(sample["loadThreshold"], 0.75)
        self.assertIsNotNone(sample["loadPerThread"])
        status = run_cli([sys.executable, str(HEAVY), "status"], env)
        self.assertAlmostEqual(status["loadavg"], 1.6)
        self.assertIn("loadPerThread", status)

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

    def test_heavy_run_waits_for_held_slot_logs_output_cleans_ticket_and_propagates_exit(self):
        holder = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "holder-run",
                          "--digest", "dh", "--pid", str(os.getpid())], self.env)
        self.assertTrue(holder["acquired"])
        log_path = self.root / "logs" / "nested" / "run.log"
        cmd = [sys.executable, str(HEAVY), "run", "--session", "run-session",
               "--digest", "dr", "--label", "test", "--lane", "cpu", "--log", str(log_path),
               "--request-id", "req-run",
               "--command", "printf 'run-out'; printf 'run-err' >&2; exit 7"]
        proc = subprocess.Popen(cmd, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline = time.time() + 5
            saw_queue = False
            while time.time() < deadline:
                status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
                rows = [row for row in status["queue"] if row.get("requestId") == "req-run"]
                if rows:
                    saw_queue = True
                    self.assertEqual(rows[0]["session"], "run-session")
                    self.assertEqual(rows[0]["pid"], proc.pid)
                    break
                if proc.poll() is not None:
                    break
                time.sleep(0.05)
            self.assertTrue(saw_queue, "run should queue behind the held slot")
            self.assertIsNone(proc.poll())
            self.assertFalse(log_path.exists())
            run_cli([sys.executable, str(HEAVY), "release", "--id", holder["ticket"]["id"]], self.env)
            stdout, stderr = proc.communicate(timeout=5)
            self.assertEqual(proc.returncode, 7)
            self.assertEqual(stdout, b"")
            self.assertEqual(stderr, b"")
            output = log_path.read_text(encoding="utf-8")
            self.assertIn("run-out", output)
            self.assertIn("run-err", output)
            status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
            self.assertEqual(status["active"], [])
            self.assertEqual(status["queue"], [])
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()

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


    def test_bg_watch_reads_exit_file_and_includes_tail_in_notice(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.2)"])
        log_path = self.root / "logs" / "nested" / "job.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        lines = ["old-1", "old-2", "old-3", "keep-1", "keep-2", "keep-3", "marker-one", "marker-two"]
        log_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        exit_path = self.root / "logs" / "nested" / "job.log.status"
        exit_path.write_text("7\n", encoding="utf-8")
        try:
            added = run_cli([sys.executable, str(BG), "add", "--pid", str(child.pid),
                             "--session", "s-exit", "--label", "with-exit",
                             "--log", str(log_path), "--exit-file", str(exit_path)], self.env)
            self.assertEqual(added["job"]["exitFile"], str(exit_path))
            child.wait()
            time.sleep(0.1)
            sampled = run_cli([sys.executable, str(BG), "sample"], self.env)
            self.assertEqual(len(sampled["notices"]), 1)
            notice = sampled["notices"][0]
            self.assertEqual(notice["exitCode"], 7)
            self.assertEqual(notice["log"], str(log_path))
            self.assertIn("keep-1", notice["tail"])
            self.assertIn("marker-one", notice["tail"])
            self.assertIn("marker-two", notice["tail"])
            self.assertNotIn("old-1", notice["tail"])
            self.assertIn((str(log_path)), notice["message"])
            self.assertIn("exit code: 7", notice["message"])
            self.assertIn("marker-two", notice["message"])
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()

    def test_bg_watch_tail_is_bounded_to_last_lines_and_chars(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.2)"])
        log_path = self.root / "logs" / "big.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text("first-line\n" + ("A" * 1200) + "ENDMARK\n", encoding="utf-8")
        exit_path = self.root / "logs" / "big.log.status"
        exit_path.write_text("3\n", encoding="utf-8")
        try:
            run_cli([sys.executable, str(BG), "add", "--pid", str(child.pid),
                     "--session", "s-tail", "--label", "big-tail",
                     "--log", str(log_path), "--exit-file", str(exit_path)], self.env)
            child.wait()
            time.sleep(0.1)
            sampled = run_cli([sys.executable, str(BG), "sample"], self.env)
            notice = sampled["notices"][0]
            self.assertEqual(notice["exitCode"], 3)
            self.assertLessEqual(len(notice["tail"]), 800)
            self.assertIn("ENDMARK", notice["tail"])
            self.assertNotIn("first-line", notice["tail"])
            self.assertNotIn("first-line", notice["message"])
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()

    def test_bg_watch_add_accepts_optional_log_and_includes_it_in_notice(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.2)"])
        log_path = str(self.root / "logs" / "bg.log")
        try:
            added = run_cli([sys.executable, str(BG), "add", "--pid", str(child.pid),
                             "--session", "s-log", "--label", "logged", "--log", log_path], self.env)
            self.assertEqual(added["job"]["log"], log_path)
            status = run_cli([sys.executable, str(BG), "status"], self.env)
            self.assertEqual(status["jobs"][0]["log"], log_path)
            child.wait()
            time.sleep(0.1)
            sampled = run_cli([sys.executable, str(BG), "sample"], self.env)
            self.assertEqual(len(sampled["notices"]), 1)
            self.assertIn(log_path, sampled["notices"][0]["message"])
            self.assertEqual(sampled["notices"][0]["log"], log_path)
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()

    def test_bg_watch_add_persists_optional_description(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.2)"])
        try:
            added = run_cli([sys.executable, str(BG), "add", "--pid", str(child.pid),
                             "--session", "s-desc", "--label", "fixture",
                             "--description", "Run the fixture"], self.env)
            self.assertEqual(added["job"]["description"], "Run the fixture")
            status = run_cli([sys.executable, str(BG), "status"], self.env)
            self.assertEqual(status["jobs"][0]["description"], "Run the fixture")
            child.wait()
            plain = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.2)"])
            try:
                added_plain = run_cli([sys.executable, str(BG), "add", "--pid", str(plain.pid),
                                       "--session", "s-desc", "--label", "plain"], self.env)
                self.assertNotIn("description", added_plain["job"])
            finally:
                if plain.poll() is None:
                    plain.kill()
                plain.wait()
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()

    def test_bg_watch_add_persists_optional_command_and_digest(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.2)"])
        try:
            added = run_cli([sys.executable, str(BG), "add", "--pid", str(child.pid),
                             "--session", "s-match", "--label", "fixture",
                             "--description", "Run the fixture", "--command", "pytest -q",
                             "--digest", "db6a8f"], self.env)
            self.assertEqual(added["job"]["command"], "pytest -q")
            self.assertEqual(added["job"]["digest"], "db6a8f")
            status = run_cli([sys.executable, str(BG), "status"], self.env)
            self.assertEqual(status["jobs"][0]["command"], "pytest -q")
            self.assertEqual(status["jobs"][0]["digest"], "db6a8f")
            child.wait()
            plain = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.2)"])
            try:
                added_plain = run_cli([sys.executable, str(BG), "add", "--pid", str(plain.pid),
                                       "--session", "s-match", "--label", "plain"], self.env)
                self.assertNotIn("command", added_plain["job"])
                self.assertNotIn("digest", added_plain["job"])
            finally:
                if plain.poll() is None:
                    plain.kill()
                plain.wait()
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()

    def test_heavy_acquire_and_run_persist_optional_description(self):
        acquired = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s-desc",
                            "--digest", "d-desc", "--label", "test", "--description",
                            "Run the heavy tests", "--pid", str(os.getpid())], self.env)
        self.assertTrue(acquired["acquired"])
        self.assertEqual(acquired["ticket"]["description"], "Run the heavy tests")
        status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
        self.assertEqual(status["active"][0]["description"], "Run the heavy tests")
        run_cli([sys.executable, str(HEAVY), "release", "--id", acquired["ticket"]["id"]], self.env)
        plain = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "s-desc",
                         "--digest", "d-plain", "--label", "test", "--pid", str(os.getpid())], self.env)
        self.assertNotIn("description", plain["ticket"])
        run_cli([sys.executable, str(HEAVY), "release", "--id", plain["ticket"]["id"]], self.env)

        holder = run_cli([sys.executable, str(HEAVY), "acquire", "--session", "holder-desc",
                          "--digest", "dh-desc", "--pid", str(os.getpid())], self.env)
        log_path = self.root / "logs" / "desc-run.log"
        cmd = [sys.executable, str(HEAVY), "run", "--session", "run-desc",
               "--digest", "dr-desc", "--label", "test", "--lane", "cpu", "--log", str(log_path),
               "--request-id", "req-run-desc", "--description", "Run the description test",
               "--command", "printf run-desc"]
        proc = subprocess.Popen(cmd, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline = time.time() + 5
            saw = False
            while time.time() < deadline:
                status = run_cli([sys.executable, str(HEAVY), "status"], self.env)
                rows = [row for row in status["queue"] if row.get("requestId") == "req-run-desc"]
                if rows:
                    self.assertEqual(rows[0]["description"], "Run the description test")
                    saw = True
                    break
                if proc.poll() is not None:
                    break
                time.sleep(0.05)
            self.assertTrue(saw, "queued run ticket should persist its description")
            run_cli([sys.executable, str(HEAVY), "release", "--id", holder["ticket"]["id"]], self.env)
            proc.communicate(timeout=5)
            self.assertEqual(proc.returncode, 0)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()


if __name__ == "__main__":
    unittest.main()
