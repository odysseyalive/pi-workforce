#!/usr/bin/env python3
"""Final acceptance: two-scope fresh installs, release assets, and census."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
PWF = ROOT / "bin" / "pwf"
sys.path.insert(0, str(ROOT / "pwf" / "bin"))
import workforce_install


class ReleaseAcceptanceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwf-release-test-")
        self.root = Path(self.tmp.name)
        self.project = self.root / "project"
        self.agent = self.root / "agent"
        self.env = dict(os.environ)
        self.env["HOME"] = str(self.root / "home")
        self.env["PI_CODING_AGENT_DIR"] = str(self.agent)
        self.env["PI_OFFLINE"] = "1"

    def tearDown(self):
        self.tmp.cleanup()

    def run_cmd(self, args, check=True):
        result = subprocess.run(args, env=self.env, cwd=str(ROOT), stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=30, check=False)
        if check and result.returncode != 0:
            raise AssertionError("%s failed: %s" % (args, result.stderr.decode()))
        return result

    def test_release_assets_and_census(self):
        for name in ["LICENSE", "DOCTRINE.md", "README.md", "COMMANDS.md", "VERSION", "manifest.txt"]:
            self.assertTrue((ROOT / name).is_file(), name)
        self.assertTrue((ROOT / "assets" / "images").is_dir())
        self.assertGreaterEqual(len(list((ROOT / "assets" / "images").glob("*"))), 1)
        self.assertFalse((ROOT / ".claude").exists())
        self.assertFalse((ROOT / ".opencode").exists())
        self.assertFalse((ROOT / "CLAUDE.md").exists())
        result = self.run_cmd([sys.executable, str(ROOT / "tools" / "audit_rules.py")])
        report = json.loads(result.stdout.decode())
        self.assertTrue(report["ok"], report)
        self.assertEqual(report["manifestFiles"], len(workforce_install.read_manifest()))
        self.assertEqual(report["payload"]["invalidAgents"], [])
        self.assertGreater(report["platform"]["pass"], 0)
        self.assertGreater(report["provenance"]["total"], 0)

    def test_fresh_user_and_project_install_acceptance(self):
        self.assertEqual(workforce_install.install(self.agent, user=True), 0)
        self.assertEqual(workforce_install.verify(self.agent, user=True), 0)
        self.assertTrue((self.agent / "extensions" / "workforce" / "index.ts").is_file())
        self.assertTrue((self.agent / "workforce" / "bin" / "wf-heavy").is_file())
        self.assertTrue((self.agent / "workforce" / "data" / "thresholds.json").is_file())
        self.assertFalse((self.agent / "CLAUDE.md").exists())
        self.assertNotIn("model:", (self.agent / "workforce" / "agents" / "worker.md").read_text(encoding="utf-8"))
        self.assertEqual(workforce_install.uninstall(self.agent, user=True), 0)

        installed = self.run_cmd([str(ROOT / "install"), "--project", str(self.project)])
        self.assertIn(b"installed", installed.stdout)
        verified = self.run_cmd([str(PWF), "verify", "--project", str(self.project)])
        self.assertIn(("OK %d owned files" % len(workforce_install.read_manifest())).encode(), verified.stdout)
        survey = self.run_cmd([str(PWF), "audit", "survey", "--json", "--project", str(self.project)])
        sdata = json.loads(survey.stdout.decode())
        self.assertEqual(sdata["agents"], 10)
        self.assertEqual(sdata["skills"], 15)
        design = self.run_cmd([str(PWF), "audit", "design", "--json", "--project", str(self.project)])
        ddata = json.loads(design.stdout.decode())
        self.assertEqual(ddata["missing"], [])
        audit = self.run_cmd([str(PWF), "audit", "--json", "--project", str(self.project)])
        self.assertEqual(json.loads(audit.stdout.decode())["conformance"], [])
        self.assertFalse((self.project / ".claude").exists())
        self.assertFalse((self.project / ".opencode").exists())
        self.assertFalse((self.project / "CLAUDE.md").exists())


if __name__ == "__main__":
    unittest.main()
