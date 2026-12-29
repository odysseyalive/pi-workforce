#!/usr/bin/env python3
"""Workforce update helper tests: project/user update, content refresh, no-create."""
import json
import os
from pathlib import Path
import resource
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


class ScopeTests(UpdateCase):
    """Which copy an update takes when it is not told, with a newer checkout as the source."""

    def setUp(self):
        super().setUp()
        self.env["PI_WORKFORCE_REPO_DIR"] = str(self.checkout)
        self.env.pop("PI_CODING_AGENT", None)  # The suite may itself run inside Pi.
        self.old = (self.checkout / "VERSION").read_text(encoding="utf-8").strip()

    def both(self, *scopes):
        self.project.mkdir(exist_ok=True)
        for scope in scopes or ("user", "project"):
            where = ["--user"] if scope == "user" else ["--project", str(self.project)]
            result = self.run_cmd([str(self.checkout / "install")] + where + ["--quiet"])
            self.assertEqual(result.returncode, 0, result.stderr.decode())
        (self.checkout / "VERSION").write_text("99.0.0\n", encoding="utf-8")

    def version(self, base):
        return (base / "workforce" / "VERSION").read_text(encoding="utf-8").strip()

    def files(self, base):
        return {str(path.relative_to(base)): (path.read_bytes(), path.stat().st_mtime_ns)
                for path in base.rglob("*") if path.is_file() and "__pycache__" not in path.parts}

    def update_from(self, base, *args, **options):
        """Run the updater that lies in `base` from the project folder; returns (exit code, output).
        A read without end stops at the memory limit instead of filling the computer."""
        result = subprocess.run([sys.executable, "-B", str(base / "bin" / "workforce_update.py")] + list(args),
                                env=dict(self.env, **options.get("env", {})), cwd=str(options.get("cwd", self.project)),
                                preexec_fn=lambda: resource.setrlimit(resource.RLIMIT_AS, (2 ** 30, 2 ** 30)),
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
        return result.returncode, result.stdout.decode()

    def test_with_both_installs_each_updater_updates_its_own_copy(self):
        for own, other, name, scope in ((self.agent, self.project / ".pi", "This project's own copy", "--project"),
                                        (self.project / ".pi", self.agent, "Your personal copy", "--user")):
            with self.subTest(own=own.name):
                self.both()
                before = self.files(other)
                code, out = self.update_from(own / "workforce")
                self.assertEqual(code, 0, out)
                self.assertEqual(self.version(own), "99.0.0")
                self.assertEqual(self.files(other), before)
                command = "%s update %s" % (own / "workforce" / "bin" / "pwf", scope)
                line = "%s (version %s) was not updated. To update it: " % (name, self.old)
                self.assertEqual(out.splitlines()[-1], line + command)
                # In Pi the user types the command there.
                code, out = self.update_from(own / "workforce", env={"PI_CODING_AGENT": "true"})
                self.assertEqual((code, out.splitlines()[-1]), (0, line + "/workforce update " + scope))
                shutil.rmtree(str(self.agent))
                shutil.rmtree(str(self.project))
                (self.checkout / "VERSION").write_text(self.old + "\n", encoding="utf-8")

    def test_check_and_dry_run_choose_the_same_copy_and_write_nothing(self):
        self.both()
        before = self.files(self.agent), self.files(self.project)
        for own, shown in ((self.agent, "installed   %s (%s)" % (self.agent, self.old)),
                           (self.project / ".pi", "installed   %s (%s)" % (self.project, self.old))):
            code, out = self.update_from(own / "workforce", "--check")
            self.assertEqual(code, 1, out)
            self.assertIn(shown, out)
            self.assertEqual(out.count("installed   "), 1)
            self.assertIn("update: %s -> 99.0.0 available" % self.old, out)
            code, out = self.update_from(own / "workforce", "--dry-run")
            self.assertEqual(code, 0, out)
            self.assertIn("(user scope)" if own == self.agent else "(project: %s)" % self.project, out)
            self.assertEqual(out.count("Updating Pi Workforce"), 1)
            self.assertNotIn("was not updated", out)
        self.assertEqual((self.files(self.agent), self.files(self.project)), before)

    def test_one_install_alone_is_updated_and_no_other_is_named(self):
        for scope, base in (("user", self.agent), ("project", self.project / ".pi")):
            with self.subTest(scope=scope):
                self.both(scope)
                code, out = self.update_from(base / "workforce")
                self.assertEqual((code, self.version(base)), (0, "99.0.0"), out)
                self.assertNotIn("was not updated", out)
                shutil.rmtree(str(base))
                (self.checkout / "VERSION").write_text(self.old + "\n", encoding="utf-8")

    def test_an_explicit_scope_and_a_checkout_choose_as_before(self):
        self.both()
        code, out = self.update_from(self.agent / "workforce", "--project")
        self.assertEqual((code, self.version(self.project / ".pi"), self.version(self.agent)), (0, "99.0.0", self.old), out)
        self.assertNotIn("was not updated", out)
        (self.checkout / "VERSION").write_text("99.0.1\n", encoding="utf-8")
        code, out = self.update_from(self.checkout / "pwf")
        self.assertEqual((code, self.version(self.project / ".pi"), self.version(self.agent)), (0, "99.0.1", self.old), out)
        self.assertNotIn("was not updated", out)

    def test_the_project_copy_updates_itself_from_another_folder(self):
        self.both()
        below = self.project / "src"
        below.mkdir()
        code, out = self.update_from(self.project / ".pi" / "workforce", cwd=below)
        self.assertEqual((code, self.version(self.project / ".pi"), self.version(self.agent)), (0, "99.0.0", self.old), out)

    def test_linked_folders_do_not_change_the_copy(self):
        self.both()
        away = self.root / "dotfiles"
        shutil.move(str(self.agent), str(away))
        self.agent.symlink_to(away)
        before = self.files(self.project)
        code, out = self.update_from(self.agent / "workforce")
        self.assertEqual((code, self.version(self.agent)), (0, "99.0.0"), out)
        self.assertEqual(self.files(self.project), before)
        self.assertIn("This project's own copy", out)
        # A project folder that only links to the personal install is no other copy.
        shutil.rmtree(str(self.project / ".pi"))
        (self.project / ".pi").symlink_to(away)
        code, out = self.update_from(self.project / ".pi" / "workforce", "--dry-run")
        self.assertIn("(user scope)", out)
        code, out = self.update_from(self.agent / "workforce")
        self.assertEqual(code, 0, out)
        self.assertNotIn("was not updated", out)

    def test_a_project_install_in_the_agent_folder_stays_a_project_install(self):
        self.both("project")
        code, out = self.update_from(self.project / ".pi" / "workforce", env={"PI_CODING_AGENT_DIR": str(self.project / ".pi")})
        self.assertEqual((code, self.version(self.project / ".pi")), (0, "99.0.0"), out)
        self.assertIn("(project: %s)" % self.project, out)
        self.assertNotIn("was not updated", out)
        self.assertEqual(workforce_install.verify(self.project), 0)

    def test_a_personal_copy_with_a_broken_list_does_not_turn_to_the_project(self):
        self.both()
        (self.agent / "workforce" / "installed.tsv").write_text("broken\n", encoding="utf-8")
        before = self.files(self.project)
        code, out = self.update_from(self.agent / "workforce")
        self.assertNotEqual(code, 0, out)
        self.assertIn("malformed ownership row", out)
        self.assertEqual(self.files(self.project), before)

    def test_only_a_version_is_shown_of_what_the_project_says(self):
        self.both()
        (self.project / ".pi" / "workforce" / "VERSION").write_bytes(b"1.0\x1b[2J run this\xff\n")
        code, out = self.update_from(self.agent / "workforce")
        self.assertEqual(code, 0, out)
        self.assertIn("This project's own copy (version unknown) was not updated.", out)

    def test_no_file_of_the_other_copy_can_fail_or_hold_up_an_update(self):
        def endless(path):
            path.symlink_to("/dev/zero")
        files = {"a link to an endless file": endless, "a link to itself": lambda path: path.symlink_to(path),
                 "a pipe": lambda path: os.mkfifo(str(path)), "a folder": lambda path: path.mkdir(),
                 "a big file": lambda path: path.write_bytes(b"1.0.0" + b"0" * 5000)}
        self.both()
        workforce = self.project / ".pi" / "workforce"
        for name in ("VERSION", "installed.tsv"):
            (workforce / name).rename(workforce / (name + ".kept"))
            for what, plant in sorted(files.items()):
                with self.subTest(file=name, what=what):
                    plant(workforce / name)
                    code, out = self.update_from(self.agent / "workforce")
                    self.assertEqual((code, self.version(self.agent)), (0, "99.0.0"), out)
                    self.assertNotIn("failed", out)
                    if name == "VERSION":
                        self.assertIn("This project's own copy (version unknown) was not updated.", out)
                (shutil.rmtree if what == "a folder" else os.unlink)(str(workforce / name))
            (workforce / (name + ".kept")).rename(workforce / name)

    def refused(self, updater, *args, **options):
        """An installed updater that finds no install of its own changes nothing and says so."""
        before = self.files(self.root)
        for mode, expected in (((), 1), (("--dry-run",), 1), (("--check",), 2)):
            code, out = self.update_from(updater, *(mode + args), **options)
            self.assertEqual(code, expected, out)
            self.assertEqual(len(out.splitlines()), 1, out)
            self.assertIn("Nothing was changed. Say which copy to update: --user or --project DIR.", out)
        self.assertEqual(self.files(self.root), before)

    def test_an_installed_updater_without_its_install_does_not_guess(self):
        self.both()
        # A personal install elsewhere, and a terminal that does not name its folder.
        default = self.root / "home" / ".pi" / "agent"
        self.refused(self.agent / "workforce", env={"PI_CODING_AGENT_DIR": ""})
        shutil.copytree(str(self.agent), str(default))
        self.refused(self.agent / "workforce", env={"PI_CODING_AGENT_DIR": ""}, cwd=self.root)
        shutil.rmtree(str(self.root / "home"))
        # The ownership list is gone.
        listed = self.agent / "workforce" / "installed.tsv"
        listed.rename(self.root / "listed")
        self.refused(self.agent / "workforce")
        (self.root / "listed").rename(listed)
        # The project's folder is a link, and the terminal is in a folder below.
        below = self.project / "src"
        below.mkdir()
        (self.project / ".pi" / "workforce").rename(self.root / "linked")
        (self.project / ".pi" / "workforce").symlink_to(self.root / "linked")
        self.refused(self.project / ".pi" / "workforce", cwd=below)
        # From the project's own folder it is found.
        code, out = self.update_from(self.project / ".pi" / "workforce", "--dry-run")
        self.assertIn("(project: %s)" % self.project, out)

    def test_an_ownership_list_that_cannot_be_read_gives_one_message(self):
        self.both()
        listed = self.agent / "workforce" / "installed.tsv"
        for content in (b"a\tb\tc\trw-r--r--\n", b"\xff\xfe\n"):
            listed.write_bytes(content)
            before = self.files(self.project)
            code, out = self.update_from(self.agent / "workforce")
            self.assertEqual(code, 1, out)
            self.assertNotIn("Traceback", out)
            self.assertEqual([line for line in out.splitlines() if str(listed) in line],
                             [line for line in out.splitlines() if not line.startswith(("Updating", "using"))], out)
            self.assertEqual(self.files(self.project), before)

    def test_check_reads_the_version_of_the_install_and_not_of_the_project(self):
        self.both()
        (self.checkout / "VERSION").write_text(self.old + "\n", encoding="utf-8")
        (self.project / "VERSION").write_text("7.7.7\n", encoding="utf-8")
        for scope, place in (("--user", self.agent), ("--project", self.project)):
            code, out = self.update_from(self.agent / "workforce", "--check", scope)
            self.assertIn("installed   %s (%s)" % (place, self.old), out)
            self.assertEqual(code, 0, out)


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
                               ("", self.home / ".pi" / "agent"), ("file:///a%20b/c", "/a b/c"), ("file:///a/%2e%2e/b?c", "/b")):
            self.env["PI_CODING_AGENT_DIR"] = written
            self.assertEqual(self.at_project("-c", code, ROOT / "pwf"), (0, "%s\n" % meant), written)

    def test_an_address_that_pi_refuses_is_refused_with_one_message(self):
        self.assertEqual(self.at_project(self.checkout / "pwf" / "bin" / "workforce_install.py", "--project", ".", "--quiet")[0], 0)
        programs = self.project / ".pi" / "workforce" / "bin"
        before = sorted(self.root.rglob("*"))
        for address in ("file://~/x", "file://host/x", "file:///a%2Fb", "file:///a%2fb", "file:///a%zz", "file:///a%", "file:///a%ff",
                        "file:///a%00", "file:///a\\b", "file://"):
            self.env["PI_CODING_AGENT_DIR"] = address
            said = "PI_CODING_AGENT_DIR does not name a folder on this computer: %s\n" % address
            for command, code in (((programs / "workforce_install.py", "--user", "--dry-run"), 1), ((programs / "pwf", "verify", "--user"), 1),
                                  ((programs / "host_engine.py", "doctor"), 1), ((programs / "workforce_update.py",), 1),
                                  ((programs / "workforce_update.py", "--check", "--user"), 2)):
                found, out = self.at_project(*command)
                self.assertEqual(found, code, out)
                self.assertTrue(out.endswith(said) and "Traceback" not in out, out)
        self.assertEqual(sorted(self.root.rglob("*")), before)
        self.env["PI_CODING_AGENT_DIR"] = "file://localhost" + str(self.agent)
        self.assertEqual(self.at_project(self.checkout / "pwf" / "bin" / "workforce_install.py", "--user", "--quiet")[0], 0)
        self.assertTrue((self.agent / "workforce" / "VERSION").is_file())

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
