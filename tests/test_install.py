#!/usr/bin/env python3
"""Phase 1a installer ownership and verification tests."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pwf" / "bin"))
import workforce_install


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="pwf-install-test-")
        self.root = Path(self.temporary.name)
        self.project = self.root / "project"
        self.old_env = os.environ.copy()
        os.environ["HOME"] = str(self.root / "home")
        os.environ["PI_CODING_AGENT_DIR"] = str(self.root / "agent")

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.old_env)
        self.temporary.cleanup()

    def test_install_verify_and_idempotent_reinstall(self):
        self.assertEqual(workforce_install.install(self.project), 0)
        self.assertEqual(workforce_install.verify(self.project), 0)
        ownership = self.project / workforce_install.OWNERSHIP
        rows = [line for line in ownership.read_text().splitlines() if line and not line.startswith("#")]
        self.assertEqual(len(rows), len(workforce_install.read_manifest()))
        self.assertEqual(workforce_install.install(self.project), 0)
        self.assertEqual(workforce_install.verify(self.project), 0)
        self.assertFalse((self.project / ".claude").exists())
        self.assertFalse((self.project / ".opencode").exists())
        self.assertFalse((self.project / "CLAUDE.md").exists())

    def test_unowned_collision_is_not_overwritten(self):
        target = self.project / ".pi" / "extensions" / "workforce" / "index.ts"
        target.parent.mkdir(parents=True)
        target.write_text("hand-written\n")
        with self.assertRaisesRegex(workforce_install.InstallError, "unowned file"):
            workforce_install.install(self.project)
        self.assertEqual(target.read_text(), "hand-written\n")

    def test_hand_edit_verify_reinstall_and_uninstall(self):
        workforce_install.install(self.project)
        target = self.project / ".pi" / "extensions" / "workforce" / "index.ts"
        target.write_text("hand edit\n")
        self.assertEqual(workforce_install.verify(self.project), 1)
        with self.assertRaisesRegex(workforce_install.InstallError, "hand-edited file"):
            workforce_install.install(self.project)
        self.assertEqual(target.read_text(), "hand edit\n")
        self.assertEqual(workforce_install.uninstall(self.project), 1)
        self.assertEqual(target.read_text(), "hand edit\n")
        self.assertFalse((self.project / ".pi" / "extensions" / "workforce" / "state.ts").exists())
        self.assertTrue((self.project / workforce_install.OWNERSHIP).exists())

    def test_verify_checks_mode(self):
        workforce_install.install(self.project)
        target = self.project / ".pi" / "extensions" / "workforce" / "index.ts"
        target.chmod(0o600)
        self.assertEqual(workforce_install.verify(self.project), 1)

    def test_unchanged_uninstall_removes_ownership(self):
        workforce_install.install(self.project)
        self.assertEqual(workforce_install.uninstall(self.project), 0)
        self.assertFalse((self.project / ".pi" / "extensions" / "workforce" / "index.ts").exists())
        self.assertFalse((self.project / workforce_install.OWNERSHIP).exists())

    def test_user_scope_uses_isolated_agent_dir(self):
        agent = workforce_install.user_agent_root()
        self.assertEqual(agent, self.root / "agent")
        self.assertEqual(workforce_install.install(agent, user=True), 0)
        self.assertTrue((agent / "extensions" / "workforce" / "index.ts").exists())
        self.assertTrue((agent / "skills" / "workforce" / "SKILL.md").exists())
        self.assertEqual(workforce_install.verify(agent, user=True), 0)
        self.assertEqual(workforce_install.uninstall(agent, user=True), 0)
        self.assertFalse((agent / workforce_install.USER_OWNERSHIP).exists())

    def test_edited_agent_is_kept_and_install_continues(self):
        self.assertEqual(workforce_install.install(self.project), 0)
        worker = self.project / ".pi" / "agents" / "worker.md"
        worker.write_text("my edited worker\n")
        self.assertEqual(workforce_install.install(self.project), 0)
        self.assertEqual(worker.read_text(), "my edited worker\n")
        self.assertEqual(workforce_install.verify(self.project), 0)
        self.assertEqual(workforce_install.uninstall(self.project), 0)
        self.assertTrue(worker.exists())

    def test_dry_run_quiet_and_restore_agents(self):
        dry = subprocess.run([str(ROOT / "install"), "--project", str(self.project), "--dry-run"],
                             env=os.environ.copy(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertEqual(dry.returncode, 0, dry.stderr.decode())
        self.assertIn(b"would install", dry.stdout)
        self.assertFalse((self.project / ".pi").exists())
        quiet = subprocess.run([str(ROOT / "install"), "--project", str(self.project), "--quiet"],
                               env=os.environ.copy(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertEqual(quiet.returncode, 0, quiet.stderr.decode())
        self.assertEqual(quiet.stdout, b"")
        worker = self.project / ".pi" / "agents" / "worker.md"
        worker.unlink()
        restored = subprocess.run([str(ROOT / "install"), "--project", str(self.project), "--restore-agents", "--quiet"],
                                  env=os.environ.copy(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertEqual(restored.returncode, 0, restored.stderr.decode())
        self.assertTrue(worker.exists())
        self.assertEqual(workforce_install.verify(self.project), 0)

    def test_single_line_piped_install_uses_local_checkout_when_configured(self):
        script = (ROOT / "install").read_text()
        env = os.environ.copy()
        env["PI_WORKFORCE_REPO_DIR"] = str(ROOT)
        piped = subprocess.run(["bash", "-c", script, "--", "--project", str(self.project)],
                               env=env, cwd=str(self.root), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertEqual(piped.returncode, 0, piped.stderr.decode())
        self.assertTrue((self.project / ".pi" / "extensions" / "workforce" / "index.ts").exists())
        self.assertEqual(workforce_install.verify(self.project), 0)

    def test_cli_entry_points(self):
        env = os.environ.copy()
        install = subprocess.run([str(ROOT / "install"), "--project", str(self.project)],
                                 env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertEqual(install.returncode, 0, install.stderr.decode())
        verify = subprocess.run([str(ROOT / "bin" / "pwf"), "verify", "--project", str(self.project)],
                                env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertEqual(verify.returncode, 0, verify.stderr.decode())
        expected = "OK %d owned files" % len(workforce_install.read_manifest())
        self.assertIn(expected.encode("utf-8"), verify.stdout)


if __name__ == "__main__":
    unittest.main()
