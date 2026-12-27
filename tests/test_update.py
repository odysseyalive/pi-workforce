#!/usr/bin/env python3
"""Workforce update helper tests: project/user update, content refresh, no-create."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pwf" / "bin"))
import workforce_install


class UpdateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwf-update-test-")
        self.root = Path(self.tmp.name)
        self.project = self.root / "project"
        self.agent = self.root / "agent"
        self.env = dict(os.environ)
        self.env["HOME"] = str(self.root / "home")
        self.env["PI_CODING_AGENT_DIR"] = str(self.agent)
        self.env["PI_OFFLINE"] = "1"
        self.checkout = self.root / "checkout"
        self.checkout.mkdir()
        shutil.copy2(ROOT / "manifest.txt", self.checkout / "manifest.txt")
        shutil.copy2(ROOT / "install", self.checkout / "install")
        shutil.copy2(ROOT / "VERSION", self.checkout / "VERSION")
        shutil.copytree(ROOT / "pwf", self.checkout / "pwf")

    def tearDown(self):
        self.tmp.cleanup()

    def run_cmd(self, args, check=False):
        return subprocess.run(args, env=self.env, cwd=str(self.root), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=30, check=check)

    def install_project(self):
        result = self.run_cmd([str(self.checkout / "install"), "--project", str(self.project), "--quiet"])
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_project_update_refreshes_payload_and_verifies(self):
        self.install_project()
        installed = self.project / ".pi" / "extensions" / "workforce" / "worklist.ts"
        self.assertNotIn("// update-marker", installed.read_text(encoding="utf-8"))
        source = self.checkout / "pwf" / "plugin" / "worklist.ts"
        source.write_text(source.read_text(encoding="utf-8") + "\n// update-marker\n", encoding="utf-8")
        helper = self.project / ".pi" / "workforce" / "bin" / "workforce_update.py"
        self.assertTrue(helper.exists())
        env = dict(self.env, PI_WORKFORCE_REPO_DIR=str(self.checkout))
        result = subprocess.run([sys.executable, str(helper), "--project", str(self.project)],
                                env=env, cwd=str(self.project), stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=30, check=False)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertIn(b"Updating Pi Workforce", result.stdout)
        self.assertIn("// update-marker", installed.read_text(encoding="utf-8"))
        self.assertEqual(workforce_install.verify(self.project), 0)

    def test_user_update_refreshes_existing_install(self):
        result = self.run_cmd([str(self.checkout / "install"), "--user", "--quiet"])
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        helper = self.agent / "workforce" / "bin" / "workforce_update.py"
        self.assertTrue(helper.exists())
        source = self.checkout / "pwf" / "plugin" / "worklist.ts"
        source.write_text(source.read_text(encoding="utf-8") + "\n// user-update-marker\n", encoding="utf-8")
        env = dict(self.env, PI_WORKFORCE_REPO_DIR=str(self.checkout))
        updated = subprocess.run([sys.executable, str(helper), "--user"], env=env,
                                 cwd=str(self.root), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
        self.assertEqual(updated.returncode, 0, updated.stderr.decode())
        self.assertIn("// user-update-marker",
                      (self.agent / "extensions" / "workforce" / "worklist.ts").read_text(encoding="utf-8"))
        self.assertEqual(workforce_install.verify(self.agent, user=True), 0)

    def test_update_never_creates_missing_install(self):
        helper_source = ROOT / "pwf" / "bin" / "workforce_update.py"
        env = dict(self.env, PI_WORKFORCE_REPO_DIR=str(self.checkout))
        missing = subprocess.run([sys.executable, str(helper_source), "--project", str(self.project)],
                                 env=env, cwd=str(self.root), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 timeout=30, check=False)
        self.assertNotEqual(missing.returncode, 0)
        self.assertFalse((self.project / ".pi").exists())


if __name__ == "__main__":
    unittest.main()
