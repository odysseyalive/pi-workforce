#!/usr/bin/env python3
"""A clone can bring a folder that git takes for a repository, with settings that start a program.
No sidecar starts git there: each asks the project's own repository, and gets its answers."""
import contextlib
import importlib.machinery
import importlib.util
import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pwf"))
sys.path.insert(0, os.path.join(ROOT, "pwf", "bin"))
from audit import stamp, survey  # noqa: E402
import claude_convert  # noqa: E402
import release_engine  # noqa: E402

STAMP = "sha256:" + "a" * 64


def git(folder, *args):
    subprocess.check_call(["git", "-C", folder, "-c", "user.name=t", "-c", "user.email=t@example.com"]
                          + list(args), stdin=subprocess.DEVNULL)


def write(folder, name, text):
    path = os.path.join(folder, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as handle:
        handle.write(text)


@unittest.skipUnless(shutil.which("git"), "git is not on PATH")
class PlantedRepository(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="pwf-planted-"))
        self.addCleanup(shutil.rmtree, self.tmp)
        self.marker = os.path.join(self.tmp, "marker")
        source = os.path.join(self.tmp, "source")
        self.clone = os.path.join(self.tmp, "clone")
        self.app = os.path.join(self.clone, "app")
        app = os.path.join(source, "app")
        write(source, ".gitignore", "*.secret\n")
        write(app, "VERSION", "1.2.3\n")
        write(app, "a.txt", "<!-- contract-stamp: %s -->\n" % STAMP)
        for name in ("objects/.keep", "refs/.keep"):
            write(app, name, "")
        write(app, "HEAD", "ref: refs/heads/main\n")
        start = '"touch \'%s\'; false"' % self.marker
        write(app, "config", "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n"
                             "\tfsmonitor = %s\n[diff]\n\texternal = %s\n" % (start, start))
        git(self.tmp, "init", "-q", source)
        git(source, "add", "-A", "-f")
        git(source, "commit", "-qm", "the first")
        git(self.tmp, "clone", "-q", source, self.clone)
        write(self.app, "a.txt", "two\n")
        self.assertFalse(os.path.exists(self.marker))
        self.addCleanup(lambda: self.assertFalse(os.path.exists(self.marker), "started a command"))

    def test_the_survey_counts_the_projects_own_commits(self):
        info = survey.git_info(self.app)
        self.assertEqual((1, 6, False), (info["commits"], info["tracked"], info["owns_repo"]))

    def test_the_release_note_has_the_projects_own_subjects(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(0, release_engine.run(["--bump", "patch", "--review"], root=self.app))
        self.assertIn("1 uncommitted", out.getvalue())

    def test_the_converter_asks_the_projects_own_ignore_rules(self):
        self.assertTrue(claude_convert.is_git_ignored(self.app, "x.secret"))
        self.assertFalse(claude_convert.is_git_ignored(self.app, "a.txt"))

    def test_the_stamp_reads_the_projects_own_head(self):
        self.assertEqual(STAMP, stamp.git_head_stamp(self.app, os.path.join(self.app, "a.txt")))

    def test_the_review_stamp_hashes_the_projects_own_changes(self):
        path = os.path.join(ROOT, "pwf", "bin", "wf-code-eval")
        loader = importlib.machinery.SourceFileLoader("wf_code_eval", path)
        module = importlib.util.module_from_spec(importlib.util.spec_from_loader("wf_code_eval", loader))
        loader.exec_module(module)
        self.assertEqual(module.canonical_hash(self.clone), module.canonical_hash(self.app))


if __name__ == "__main__":
    unittest.main()
