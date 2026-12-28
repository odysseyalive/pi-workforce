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


class UpdateCase(unittest.TestCase):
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


class UpdateTests(UpdateCase):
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

    def old_checkout(self):
        """The checkout as before /owf went away: workforce.md points to owf.md."""
        commands = self.checkout / "pwf" / "commands"
        new = (commands / "workforce.md").read_text(encoding="utf-8")
        (commands / "owf.md").write_text(new, encoding="utf-8")
        (commands / "workforce.md").write_text("Read `prompts/owf.md` and follow it.\n", encoding="utf-8")
        manifest = self.checkout / "manifest.txt"
        text = manifest.read_text(encoding="utf-8")
        manifest.write_text(text + "pwf/commands/owf.md\t0644\n", encoding="utf-8")

        def upgrade():
            (commands / "owf.md").unlink()
            (commands / "workforce.md").write_text(new, encoding="utf-8")
            manifest.write_text(text, encoding="utf-8")
        return new, upgrade

    def update(self, *args):
        helper = self.agent / "workforce" / "bin" / "workforce_update.py"
        env = dict(self.env, PI_WORKFORCE_REPO_DIR=str(self.checkout))
        result = subprocess.run([sys.executable, str(helper), "--user"] + list(args), env=env, cwd=str(self.root),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
        return result.returncode, (result.stdout + result.stderr).decode()

    def upgraded_from_owf(self, edit=None):
        """Install the old version for the user, edit one prompt, upgrade. Returns the prompts and the output."""
        new, upgrade = self.old_checkout()
        result = self.run_cmd([str(self.checkout / "install"), "--user", "--quiet"])
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        prompts = self.agent / "prompts"
        self.assertTrue((prompts / "owf.md").exists())
        if edit:
            (prompts / edit).write_text((prompts / edit).read_text(encoding="utf-8") + "my line\n", encoding="utf-8")
        upgrade()
        code, out = self.update()
        self.assertEqual(code, 0, out)
        code, checked = self.update("--check")
        self.assertEqual(code, 0, checked)
        return prompts, new, out

    def test_upgrade_moves_the_workforce_procedure_and_removes_owf(self):
        prompts, new, out = self.upgraded_from_owf()
        self.assertFalse((prompts / "owf.md").exists(), out)
        self.assertEqual((prompts / "workforce.md").read_text(encoding="utf-8"), new)

    def test_upgrade_keeps_an_edited_owf_and_names_it(self):
        prompts, new, out = self.upgraded_from_owf("owf.md")
        self.assertIn("kept prompts/owf.md (your edited copy", out)
        self.assertTrue((prompts / "owf.md").read_text(encoding="utf-8").endswith("my line\n"))
        self.assertEqual((prompts / "workforce.md").read_text(encoding="utf-8"), new)

    def test_upgrade_keeps_an_edited_workforce_with_the_owf_it_reads(self):
        prompts, new, out = self.upgraded_from_owf("workforce.md")
        self.assertIn("kept prompts/workforce.md (your own file or edited copy", out)
        self.assertIn("kept prompts/owf.md (your own prompts/workforce.md reads it)", out)
        self.assertEqual((prompts / "owf.md").read_text(encoding="utf-8"), new)
        self.assertIn("my line", (prompts / "workforce.md").read_text(encoding="utf-8"))
        # The same on every later update, until the edited file goes away.
        self.assertIn("kept prompts/owf.md", self.update()[1])
        (prompts / "workforce.md").unlink()
        code, out = self.update()
        self.assertEqual(code, 0, out)
        self.assertEqual((prompts / "workforce.md").read_text(encoding="utf-8"), new)
        self.assertFalse((prompts / "owf.md").exists(), out)

    def test_update_never_creates_missing_install(self):
        helper_source = ROOT / "pwf" / "bin" / "workforce_update.py"
        env = dict(self.env, PI_WORKFORCE_REPO_DIR=str(self.checkout))
        missing = subprocess.run([sys.executable, str(helper_source), "--project", str(self.project)],
                                 env=env, cwd=str(self.root), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 timeout=30, check=False)
        self.assertNotEqual(missing.returncode, 0)
        self.assertFalse((self.project / ".pi").exists())


class AgentFolderTests(UpdateCase):
    """A `~` in PI_CODING_AGENT_DIR is the home folder, as in Pi, and never a folder of that name."""

    def setUp(self):
        super().setUp()
        self.home = self.root / "home"
        self.agent = self.home / "x"
        self.env.update(PI_CODING_AGENT_DIR="~/x", PI_WORKFORCE_REPO_DIR=str(self.checkout))
        self.project.mkdir()
        self.home.mkdir()

    def at_project(self, *args, **options):
        result = subprocess.run([sys.executable, "-B"] + [str(arg) for arg in args], env=self.env, cwd=str(self.project),
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
        return result.returncode, result.stdout.decode()

    def test_the_folder_is_the_one_that_pi_takes(self):
        code = "import sys; sys.path.insert(0, sys.argv[1]); from audit import agent_dir; print(agent_dir())"
        for written, meant in (("~", self.home), ("~/x", self.agent), ("~/x/", self.agent), ("~//x", self.agent),
                               ("~/../y", self.root / "y"), ("~x", "~x"), ("a/~/x", "a/~/x"), ("agent", "agent"),
                               ("", self.home / ".pi" / "agent"), ("file:///a%20b/c", "/a b/c")):
            self.env["PI_CODING_AGENT_DIR"] = written
            self.assertEqual(self.at_project("-c", code, ROOT / "pwf"), (0, "%s\n" % meant), written)

    def test_install_update_and_uninstall_stay_out_of_a_folder_named_tilde(self):
        planted = self.project / "~" / "x"
        shutil.copytree(str(self.checkout), str(self.root / "other"))
        result = subprocess.run([str(self.root / "other" / "install"), "--user", "--quiet"], cwd=str(self.project), timeout=60,
                                env=dict(self.env, PI_CODING_AGENT_DIR=str(planted)), stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.assertEqual(result.returncode, 0, result.stdout.decode())
        before = {path: path.read_bytes() for path in planted.rglob("*") if path.is_file()}
        installer = self.checkout / "pwf" / "bin" / "workforce_install.py"
        updater = self.agent / "workforce" / "bin" / "workforce_update.py"
        # Without a personal install the planted one does not count as it.
        code, out = self.at_project(self.checkout / "pwf" / "bin" / "workforce_update.py", "--user")
        self.assertEqual(code, 1, out)
        self.assertIn("no personal install found", out)
        self.assertEqual(self.at_project(installer, "--user", "--quiet")[0], 0)
        self.assertTrue(updater.is_file())
        (self.checkout / "VERSION").write_text("99.0.0\n", encoding="utf-8")
        code, out = self.at_project(updater)
        self.assertEqual(code, 0, out)
        self.assertEqual((self.agent / "workforce" / "VERSION").read_text(encoding="utf-8"), "99.0.0\n")
        self.assertEqual(self.at_project(installer, "--user", "--uninstall", "--quiet")[0], 0)
        self.assertFalse(updater.exists())
        self.assertEqual({path: path.read_bytes() for path in planted.rglob("*") if path.is_file()}, before)

    def test_approvals_agents_and_settings_come_from_the_home_folder(self):
        for base, name in ((self.agent, "mine"), (self.project / "~" / "x", "planted")):
            (base / "workforce" / "agents").mkdir(parents=True)
            (base / "workforce" / "agents" / ("%s.md" % name)).write_text(
                "---\nname: %s\ndescription: d\ntools: [read]\n---\nBody\n" % name, encoding="utf-8")
        programs = ROOT / "pwf" / "bin"
        code, out = self.at_project(programs / "org_engine.py", "roster", "--project", self.project)
        self.assertIn("mine", out)
        self.assertNotIn("planted", out)
        code, out = self.at_project(programs / "host_engine.py", "doctor", "--project", self.project)
        self.assertIn(str(self.agent / "workforce" / "agents"), out)
        self.assertNotIn("~", out)
        code = "import sys; sys.path.insert(0, sys.argv[1]); import claude_convert, hook_approvals; print(hook_approvals.approvals_path())"
        self.assertEqual(self.at_project("-c", code, programs), (0, "%s\n" % (self.agent / "workforce" / "approved-hooks.json")))
        code = "import runpy, sys; print(runpy.run_path(sys.argv[1])['config_root']())"
        self.assertEqual(self.at_project("-c", code, programs / "wf-code-eval"), (0, "%s\n" % self.agent))


if __name__ == "__main__":
    unittest.main()
