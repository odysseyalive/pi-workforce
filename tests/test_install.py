#!/usr/bin/env python3
"""Phase 1a installer ownership and verification tests."""
import contextlib
import io
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pwf" / "bin"))
import workforce_install

# Deliberately short ignore list for payload completeness: build caches and
# editor/OS junk only. Anything else under pwf/ must be shipped by manifest.txt.
IGNORED_PAYLOAD_DIRS = {"__pycache__"}
IGNORED_PAYLOAD_NAMES = {".DS_Store", "Thumbs.db"}
IGNORED_PAYLOAD_SUFFIXES = (".pyc", ".pyo", ".swp", ".swo", "~")


def payload_manifest_gaps(root, entries):
    listed = set(entries)
    gaps = []
    payload = root / "pwf"
    if not payload.is_dir():
        return gaps
    for path in sorted(payload.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(root)
        parts = relative.parts
        if any(part in IGNORED_PAYLOAD_DIRS for part in parts[:-1]):
            continue
        if path.name in IGNORED_PAYLOAD_NAMES or path.name.endswith(IGNORED_PAYLOAD_SUFFIXES):
            continue
        source = relative.as_posix()
        if source not in listed:
            gaps.append(source)
    return gaps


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

    def test_uninstall_removes_the_bytecode_of_its_own_scripts_only(self):
        workforce_install.install(self.project)
        script = next((self.project / ".pi").rglob("workforce_update.py"))
        cache = script.parent / "__pycache__"
        cache.mkdir(exist_ok=True)
        (cache / "workforce_update.cpython-314.pyc").write_bytes(b"x")
        (cache / "someone_else.cpython-314.pyc").write_bytes(b"x")
        self.assertEqual(workforce_install.uninstall(self.project), 0)
        self.assertEqual([p.name for p in cache.iterdir()], ["someone_else.cpython-314.pyc"])

    def test_an_ownership_list_that_cannot_be_read_is_one_message(self):
        ownership = self.project / workforce_install.OWNERSHIP
        ownership.parent.mkdir(parents=True)
        for content in (b"a\tb\tc\trw-r--r--\n", b"\xff\n"):
            ownership.write_bytes(content)
            with self.assertRaisesRegex(workforce_install.InstallError, "installed.tsv"):
                workforce_install.parse_ownership(self.project)

    def test_uninstall_names_the_users_own_files_that_stay(self):
        folder = self.project / ".pi" / "workforce"
        workforce_install.install(self.project)
        for name in ("model-modes.json", "accepted-models.json"):
            (folder / name).write_text("{}")
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            workforce_install.uninstall(self.project)
        self.assertIn("KEEP your own .pi/workforce/model-modes.json, .pi/workforce/accepted-models.json\n", output.getvalue())
        self.assertTrue((folder / "accepted-models.json").is_file())

    def test_the_ignore_file_of_the_session_records_is_not_the_installers(self):
        ignore = self.project / ".pi" / "workforce" / ".gitignore"
        ignore.parent.mkdir(parents=True)
        ignore.write_text("/ledger/\n")
        with contextlib.redirect_stdout(io.StringIO()) as said:
            self.assertEqual(workforce_install.install(self.project), 0)
            self.assertEqual(workforce_install.install(self.project), 0)
            self.assertEqual(workforce_install.verify(self.project), 0)
            self.assertEqual(workforce_install.uninstall(self.project), 0)
        self.assertNotIn(".gitignore", said.getvalue())
        self.assertEqual(ignore.read_text(), "/ledger/\n")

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


    def test_manifest_lists_every_payload_file(self):
        entries = [source for source, _ in workforce_install.read_manifest()]
        self.assertEqual(len(entries), len(set(entries)), "duplicate manifest entries")
        self.assertEqual([], payload_manifest_gaps(ROOT, entries))
        with tempfile.TemporaryDirectory(prefix="pwf-manifest-test-") as temporary:
            tree = Path(temporary)
            (tree / "pwf" / "plugin").mkdir(parents=True)
            (tree / "pwf" / "plugin" / "shipped.ts").write_text("export {};\n")
            (tree / "pwf" / "plugin" / "unlisted.ts").write_text("export {};\n")
            (tree / "pwf" / "plugin" / "__pycache__").mkdir()
            (tree / "pwf" / "plugin" / "__pycache__" / "x.pyc").write_bytes(b"x")
            (tree / "pwf" / "plugin" / ".DS_Store").write_bytes(b"x")
            self.assertEqual(["pwf/plugin/unlisted.ts"],
                             payload_manifest_gaps(tree, ["pwf/plugin/shipped.ts"]))

    def test_relative_import_scanner_forms(self):
        source = """
import { a } from "./a.ts";
import type { B } from './b.ts';
export * from "./c.ts";
const d = await import("./d.ts");
const e = require("./e.ts");
import "./side.ts";
import { fs } from "node:fs";
import { lib } from "@scope/lib";
// import { gone } from "./commented.ts";
/* export * from "./block-commented.ts"; */
const text = "from './inside-string.ts'";
"""
        found = workforce_install.relative_import_specifiers(source)
        for specifier in ("./a.ts", "./b.ts", "./c.ts", "./d.ts", "./e.ts", "./side.ts"):
            self.assertIn(specifier, found)
        for specifier in ("./commented.ts", "./block-commented.ts", "./inside-string.ts",
                          "node:fs", "@scope/lib"):
            self.assertNotIn(specifier, found)
        with tempfile.TemporaryDirectory(prefix="pwf-import-test-") as temporary:
            base = Path(temporary)
            (base / "target.ts").write_text("export {};\n")
            self.assertEqual(base / "target.ts",
                             workforce_install.resolve_relative_import(base, "./target.js"))
            self.assertIsNone(workforce_install.resolve_relative_import(base, "./absent.ts"))

    def test_verify_fails_on_missing_relative_import_project(self):
        self.assertEqual(workforce_install.install(self.project), 0)
        self.assertEqual(workforce_install.verify(self.project), 0)
        missing = self.project / ".pi" / "extensions" / "workforce" / "asks-recovery.ts"
        missing.unlink()
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(workforce_install.verify(self.project), 1)
        text = output.getvalue()
        self.assertIn("index.ts", text)
        self.assertIn("./asks-recovery.ts", text)
        self.assertIn("missing relative import", text)
        cli = subprocess.run([str(ROOT / "bin" / "pwf"), "verify", "--project", str(self.project)],
                             env=os.environ.copy(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertNotEqual(cli.returncode, 0)
        self.assertIn("./asks-recovery.ts", cli.stdout.decode())

    def test_verify_fails_on_missing_relative_import_user(self):
        agent = workforce_install.user_agent_root()
        self.assertEqual(workforce_install.install(agent, user=True), 0)
        self.assertEqual(workforce_install.verify(agent, user=True), 0)
        missing = agent / "extensions" / "workforce" / "asks-recovery.ts"
        missing.unlink()
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(workforce_install.verify(agent, user=True), 1)
        text = output.getvalue()
        self.assertIn("extensions/workforce/index.ts", text)
        self.assertIn("./asks-recovery.ts", text)
        self.assertIn("missing relative import", text)
        cli = subprocess.run([str(ROOT / "bin" / "pwf"), "verify", "--user"],
                             env=os.environ.copy(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertNotEqual(cli.returncode, 0)
        self.assertIn("./asks-recovery.ts", cli.stdout.decode())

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


class InstalledLauncherTests(unittest.TestCase):
    """I1: the installed launcher works without a checkout and every skill command runs."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="pwf-launcher-test-")
        self.root = Path(self.temporary.name)
        self.home = self.root / "home"
        self.agent = self.root / "agent"
        self.project = self.root / "project"
        self.home.mkdir()
        self.project.mkdir()
        (self.root / "tmp").mkdir()
        python_dir = str(Path(sys.executable).resolve().parent)
        self.clean_path = python_dir + ":/usr/bin:/bin"
        self.env = {
            "HOME": str(self.home),
            "PI_CODING_AGENT_DIR": str(self.agent),
            "PATH": self.clean_path,
            "PI_OFFLINE": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "TMPDIR": str(self.root / "tmp"),
        }
        self.launcher = self.agent / "workforce" / "bin" / "pwf"
        self.project_launcher = self.project / ".pi" / "workforce" / "bin" / "pwf"

    def tearDown(self):
        self.temporary.cleanup()

    def quiet_install(self, target, user=False):
        sink = io.StringIO()
        with contextlib.redirect_stdout(sink):
            self.assertEqual(workforce_install.install(target, user=user), 0, sink.getvalue())

    def run_pwf(self, *args, launcher=None, cwd=None):
        launcher = launcher or self.launcher
        return subprocess.run([str(launcher)] + [str(arg) for arg in args],
                              cwd=str(cwd or self.project), env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              universal_newlines=True, timeout=60, check=False)

    def assert_launcher_ok(self, proc, expected_codes=(0,), label=""):
        text = (proc.stdout or "") + "\n" + (proc.stderr or "")
        self.assertNotIn("No such file or directory", text, label + text)
        self.assertNotIn("ModuleNotFoundError", text, label + text)
        self.assertNotIn("ImportError", text, label + text)
        self.assertNotIn("Traceback (most recent call last)", text, label + text)
        self.assertIn(proc.returncode, expected_codes,
                      "%s exit %s\n%s" % (label, proc.returncode, text))

    def test_user_install_owns_verifies_and_uninstalls_the_launcher(self):
        self.quiet_install(self.agent, user=True)
        self.assertTrue(self.launcher.is_file())
        self.assertEqual(self.launcher.stat().st_mode & 0o777, 0o755)
        rows = workforce_install.parse_ownership(self.agent, user=True)
        self.assertIn("workforce/bin/pwf", rows)
        self.assertEqual(rows["workforce/bin/pwf"]["source"], "bin/pwf")
        self.assertEqual(rows["workforce/bin/pwf"]["mode"], 0o755)
        self.assertTrue((self.agent / "workforce" / "VERSION").is_file())
        verified = self.run_pwf("verify", "--user")
        self.assert_launcher_ok(verified, label="verify --user")
        self.assertIn("OK %d owned files" % len(workforce_install.read_manifest()), verified.stdout)
        version = self.run_pwf("version")
        self.assert_launcher_ok(version, label="version")
        self.assertEqual(version.stdout.strip(),
                         "pwf " + (ROOT / "VERSION").read_text(encoding="utf-8").strip())
        self.assertEqual(workforce_install.uninstall(self.agent, user=True), 0)
        self.assertFalse(self.launcher.exists())
        self.assertFalse((self.agent / workforce_install.USER_OWNERSHIP).exists())

    def test_an_installed_copy_installs_into_a_project(self):
        """From a personal copy, and from that project's copy into a third one, without a checkout."""
        self.quiet_install(self.agent, user=True)
        third = self.root / "third"
        for launcher, project in ((self.launcher, self.project), (self.project_launcher, third)):
            self.assert_launcher_ok(self.run_pwf("install", "--project", project, launcher=launcher), label="install")
            verified = self.run_pwf("verify", "--project", project, launcher=project / ".pi" / "workforce" / "bin" / "pwf")
            self.assert_launcher_ok(verified, label="verify")
            for target, row in workforce_install.parse_ownership(project).items():
                self.assertEqual(row["sha256"], workforce_install.digest(ROOT / row["source"]), target)
                self.assertEqual(row["mode"], (project / target).stat().st_mode & 0o777, target)
        agent = self.agent / "workforce" / "agents" / "writer.md"
        agent.write_text(agent.read_text(encoding="utf-8") + "My own line.\n", encoding="utf-8")
        refused = self.run_pwf("install", "--project", self.root / "fourth")
        self.assertEqual(refused.returncode, 1, refused.stdout + refused.stderr)
        self.assertIn("has its own %s, and an install hands on only the original" % agent, refused.stderr)
        self.assertFalse((self.root / "fourth" / ".pi").exists())
        # A project that had an agent of that name keeps it, so its copy never got ours.
        fifth = self.root / "fifth"
        own = fifth / ".pi" / "agents" / "advisor.md"
        own.parent.mkdir(parents=True)
        own.write_text("mine\n", encoding="utf-8")
        self.assertIn("kept .pi/agents/advisor.md", self.run_pwf("install", "--project", fifth, launcher=self.project_launcher).stdout)
        lost = third / ".pi" / "agents" / "advisor.md"
        lost.unlink()
        for project, words in ((fifth, "has its own agents/advisor.md"), (third, "does not have %s" % lost)):
            refused = self.run_pwf("install", "--project", self.root / "sixth", launcher=project / ".pi" / "workforce" / "bin" / "pwf")
            self.assertEqual(refused.returncode, 1, refused.stdout + refused.stderr)
            self.assertIn("this installed copy %s, and an install hands on only the original. Install from a checkout or "
                          "with the one-line installer" % words, refused.stderr)
            self.assertFalse((self.root / "sixth" / ".pi").exists())

    def test_project_install_places_launcher_at_pi_workforce_bin(self):
        self.quiet_install(self.project)
        self.assertTrue(self.project_launcher.is_file())
        self.assertEqual(self.project_launcher.stat().st_mode & 0o777, 0o755)
        rows = workforce_install.parse_ownership(self.project, user=False)
        self.assertIn(".pi/workforce/bin/pwf", rows)
        self.assertEqual(rows[".pi/workforce/bin/pwf"]["source"], "bin/pwf")
        verified = self.run_pwf("verify", "--project", self.project,
                                launcher=self.project_launcher)
        self.assert_launcher_ok(verified, label="project verify")

    def named_commands(self, paths):
        """Every subcommand invoked through the installed launcher path or $PWF."""
        rx = re.compile(
            r'(?:\$\{PI_CODING_AGENT_DIR:-\$HOME/\.pi/agent\}/workforce/bin/pwf|\$PWF)'
            r'"?[ \t]+([a-z][a-z0-9-]*)')
        found = {}
        for path in paths:
            text = path.read_text(encoding="utf-8")
            for match in rx.finditer(text):
                found.setdefault(match.group(1), []).append(str(path.relative_to(ROOT)))
                # User-facing texts must not keep a bare pwf/bin-pwf command mention.
                for line in text.splitlines():
                    self.assertNotRegex(
                        line, r'(?<![/\w$.-])(?:bin/)?pwf[ \t]+(?:audit|conform|ratchet|roster|org|hire|verify|checksums|handoff|convert|stamp|lint|release)\b',
                        "%s keeps a bare command mention: %s" % (path.relative_to(ROOT), line))
        return found

    def test_installed_launcher_runs_every_skill_and_command_named_subcommand(self):
        self.quiet_install(self.agent, user=True)
        self.quiet_install(self.project)

        # Fixtures live under the isolated temp root; no checkout is on PATH or cwd.
        handoff = self.root / "handoff"
        shutil.copytree(ROOT / "tests" / "fixtures" / "handoff-bundled", handoff)
        asks = self.root / "asks" / "ses_launcher.i1.json"
        asks.parent.mkdir()
        asks.write_text('{"version": 1, "issue": "i1", "title": "", "items": [], "carried": []}\n',
                        encoding="utf-8")
        claude_project = self.root / "claude-project"
        shutil.copytree(ROOT / "tests" / "fixtures" / "convert-project", claude_project)
        release_repo = self.root / "release-repo"
        release_repo.mkdir()
        (release_repo / "VERSION").write_text("0.1.0\n", encoding="utf-8")
        jury_dir = self.project / ".pi" / "workforce" / "jury"
        jury_dir.mkdir(parents=True, exist_ok=True)
        (jury_dir / "s1.jsonl").write_text(
            '{"record":"verdict","at":"2026-12-27T00:00:00Z","turn":1,'
            '"seats":["sight"],"verdict":{"ok":"yes","reason":"ok","notes":"none"}}\n',
            encoding="utf-8")

        skill_docs = sorted((ROOT / "pwf" / "skills").rglob("*.md"))
        command_docs = sorted((ROOT / "pwf" / "commands").glob("*.md"))
        reference_docs = sorted((ROOT / "pwf" / "references").glob("*.md"))
        found = self.named_commands(skill_docs + command_docs + reference_docs)
        required = {
            "audit", "conform", "ratchet", "roster", "org", "hire", "verify",
            "checksums", "handoff", "convert", "stamp", "lint", "release",
        }
        self.assertTrue(required.issubset(set(found)), sorted(found))

        help_proc = self.run_pwf("--help")
        self.assert_launcher_ok(help_proc, expected_codes=(0,), label="--help")
        help_text = help_proc.stdout + help_proc.stderr
        match = re.search(r"(?ms)^commands:\s*(.*?)(?:\n\s*\n|\Z)", help_text)
        self.assertIsNotNone(match, help_text)
        supported = set(match.group(1).split())
        self.assertEqual([], sorted(set(found) - supported),
                         "skills name subcommands the installed launcher does not handle")

        scenarios = {
            "version": [((), (0,))],
            "verify": [(("verify", "--user"), (0,)),
                       (("verify", "--project", self.project), (0,))],
            "checksums": [(("checksums", "--project", self.project), (0,))],
            "audit": [(("audit", "--project", self.project), (0,)),
                      (("audit", "survey", "--project", self.project), (0,)),
                      (("audit", "design", "--project", self.project), (0,))],
            "conform": [(("conform", "--project", self.project), (0,))],
            "ratchet": [(("ratchet", "--project", self.project), (0,))],
            "roster": [(("roster", "--project", self.project), (0, 1))],
            "org": [(("org", "chart", "--project", self.project), (0,))],
            "hire": [(("hire", "--name", "launcher-demo", "--description",
                       "Launcher smoke test", "--tools", "read",
                       "--project", self.project), (0,))],
            "stamp": [(("stamp", "--project", self.project), (0,))],
            "lint": [(("lint", "--project", self.project), (0,))],
            "doctor": [(("doctor", "--project", self.project), (0,))],
            "release": [(("release", "--review", "--bump", "patch",
                          "--root", release_repo), (0,))],
            "handoff": [
                (("handoff", "check", handoff), (0,)),
                (("handoff", "render", handoff), (0,)),
                (("handoff", "load", handoff, "--asks", asks), (0,)),
            ],
            "convert": [
                (("convert", "--project", claude_project), (0,)),
                (("convert", "--project", claude_project, "--apply"), (0,)),
                (("convert", "--project", claude_project, "--check"), (0,)),
                (("convert", "--project", claude_project, "--undo"), (0,)),
            ],
            "checkrun": [(("checkrun", "--project", self.project), (0, 1))],
            "memory": [(("memory", "--project", self.project), (0,))],
            "jury": [(("jury", "--project", self.project, "--last"), (0,))],
        }
        for name in sorted(found):
            self.assertIn(name, scenarios, "no installed-launcher scenario for %s" % name)
            for args, codes in scenarios[name]:
                proc = self.run_pwf(*args)
                self.assert_launcher_ok(proc, expected_codes=codes,
                                        label="%s %s" % (name, args))


if __name__ == "__main__":
    unittest.main()
