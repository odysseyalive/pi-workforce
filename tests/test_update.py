#!/usr/bin/env python3
"""Workforce update helper tests: project/user update, content refresh, no-create."""
import json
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
        (self.checkout / "bin").mkdir()
        shutil.copy2(ROOT / "bin" / "pwf", self.checkout / "bin" / "pwf")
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

    def run_check(self):
        helper = self.project / ".pi" / "workforce" / "bin" / "workforce_update.py"
        env = dict(self.env, PI_WORKFORCE_REPO_DIR=str(self.checkout))
        return subprocess.run([sys.executable, str(helper), "--check", "--project", str(self.project)],
                              env=env, cwd=str(self.project), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=30, check=False)

    def test_update_check_accepts_current_install_and_writes_nothing(self):
        self.install_project()
        ownership = self.project / ".pi" / "workforce" / "installed.tsv"
        before = ownership.read_bytes()
        result = self.run_check()
        self.assertEqual(result.returncode, 0, result.stdout.decode() + result.stderr.decode())
        self.assertIn(b"up to date", result.stdout)
        self.assertEqual(before, ownership.read_bytes())

    def test_update_check_detects_source_change_under_same_version(self):
        self.install_project()
        source = self.checkout / "pwf" / "plugin" / "worklist.ts"
        source.write_text(source.read_text(encoding="utf-8") + "\n// check-marker\n", encoding="utf-8")
        installed = self.project / ".pi" / "extensions" / "workforce" / "worklist.ts"
        before = installed.read_bytes()
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout.decode() + result.stderr.decode())
        self.assertIn(b"would change", result.stdout)
        self.assertNotIn(b"check-marker", before)
        self.assertEqual(before, installed.read_bytes())

    def test_update_check_detects_installed_hand_edit(self):
        self.install_project()
        installed = self.project / ".pi" / "extensions" / "workforce" / "worklist.ts"
        installed.write_text(installed.read_text(encoding="utf-8") + "\n// hand edit\n", encoding="utf-8")
        result = self.run_check()
        self.assertEqual(result.returncode, 1)
        self.assertIn(b"would change", result.stdout)
        self.assertIn("hand edit", installed.read_text(encoding="utf-8"))

    def test_update_never_overwrites_model_mode_overrides(self):
        self.install_project()
        self.assertEqual(self.run_cmd([str(self.checkout / "install"), "--user", "--quiet"]).returncode, 0)
        project_override = self.project / ".pi" / "workforce" / "model-modes.json"
        user_override = self.agent / "workforce" / "model-modes.json"
        project_payload = json.dumps({"mode": "anthropic", "provider": "radius",
                                      "agents": {"worker": {"model": "claude-opus-5-6"}}}) + "\n"
        user_payload = json.dumps({"mode": "single", "agents": {"coder": {"thinking": "low"}}}) + "\n"
        project_override.write_text(project_payload, encoding="utf-8")
        user_override.parent.mkdir(parents=True, exist_ok=True)
        user_override.write_text(user_payload, encoding="utf-8")
        source = self.checkout / "pwf" / "plugin" / "worklist.ts"
        source.write_text(source.read_text(encoding="utf-8") + "\n// override-safe-update\n", encoding="utf-8")
        helper = self.project / ".pi" / "workforce" / "bin" / "workforce_update.py"
        env = dict(self.env, PI_WORKFORCE_REPO_DIR=str(self.checkout))
        result = subprocess.run([sys.executable, str(helper), "--all"], env=env, cwd=str(self.project),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(project_override.read_text(encoding="utf-8"), project_payload)
        self.assertEqual(user_override.read_text(encoding="utf-8"), user_payload)
        self.assertIn("override-safe-update",
                      (self.project / ".pi" / "extensions" / "workforce" / "worklist.ts").read_text(encoding="utf-8"))
        self.assertEqual(workforce_install.verify(self.project), 0)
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
