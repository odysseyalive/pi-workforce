#!/usr/bin/env python3
"""A clone can bring a folder that git takes for a repository, with settings that start a program.
No sidecar starts git there: each asks the project's own repository, and gets its answers.
An archive can bring the project's own .git with such settings. No question to git starts one."""
import contextlib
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
from audit import checksums, git_at, stamp, survey, why_not_ask  # noqa: E402
import claude_convert  # noqa: E402
import handoff_engine  # noqa: E402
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


def read(path):
    with open(path) as handle:
        return handle.read()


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


NO_FILES = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"  # the name of the empty tree
# What a .git that comes with the project can name. `%s` starts a program.
READS_FILES = {
    "external": '[diff]\n\texternal = "%s"\n',
    "textconv": '[diff "d"]\n\ttextconv = "%s"\n',
    "command": '[diff "d"]\n\tcommand = "%s"\n',
    "clean": '[filter "f"]\n\tclean = "%s"\n',
    "process": '[filter "f"]\n\tprocess = "%s"\n',
    "hook": '[HooK "My.Y"]\n\tCommand = "%s"\n\tEvent = post-index-change\n',
    "git-lfs": '[lfs "extension.x"]\n\tclean = "%s"\n\tpriority = 0\n',
}
OTHER = {
    "monitor": '[core]\n\tfsmonitor = "%s"\n',
    "signature": '[log]\n\tshowSignature = true\n[gpg]\n\tprogram = %s\n',
    "fetch": '[remote "o"]\n\turl = /nowhere\n\tpromisor = true\n\tuploadpack = "%s"\n',
}


@unittest.skipUnless(shutil.which("git"), "git is not on PATH")
class OwnRepository(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="pwf-own-git-"))
        self.addCleanup(shutil.rmtree, self.tmp)
        self.ran = os.path.join(self.tmp, "ran")
        self.user = os.path.join(self.tmp, "user.cfg")
        write(self.tmp, "user.cfg", "")
        saved = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(saved)))
        os.environ.update(GIT_CONFIG_GLOBAL=self.user, GIT_CONFIG_SYSTEM=os.devnull)
        self.new_project()

    def new_project(self):
        self.project = tempfile.mkdtemp(dir=self.tmp)
        git(self.project, "init", "-q")
        write(self.project, "a.txt", "one\n")
        write(self.project, "VERSION", "1.2.3\n")
        write(self.project, "workforce/bin/b.txt", "one\n")
        write(self.project, ".pi/workforce/jobs/handoff-1/JOB.md", "handoff: open\n")
        git(self.project, "add", "a.txt", "workforce")
        git(self.project, "commit", "-qm", "one")
        write(self.project, ".git/info/attributes", "* diff=d filter=f\n")
        write(self.project, "a.txt", "two\n")
        os.utime(os.path.join(self.project, "workforce", "bin", "b.txt"), (1, 1))  # git writes its index then

    def script(self, name):
        write(self.tmp, name, "#!/bin/sh\ntouch '%s'\nexit 1\n" % self.ran)
        os.chmod(os.path.join(self.tmp, name), 0o755)
        return os.path.join(self.tmp, name)

    def plant(self, text, where=None):
        with open(where or os.path.join(self.project, ".git", "config"), "a") as handle:
            handle.write(text % self.script("start.sh"))

    def quiet(self, what):
        self.assertFalse(os.path.exists(self.ran), "%s started a program" % (what,))

    def released(self):
        """What `pwf release` says of the commits and of the tree."""
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(0, release_engine.run(["--bump", "patch", "--review"], root=self.project))
        said = dict(line.split(None, 1) for line in out.getvalue().splitlines() if line.startswith(("commits", "tree")))
        return said["commits"], said["tree"], out.getvalue()

    def listed(self):
        """What wf-code-eval says, run as the program it is, in a project with a gate."""
        write(self.project, "g.sh", "touch '%s'\ncat .code-eval-reviewed\n" % self.ran)
        write(self.project, ".pi/settings.json", '{"hooks": {"PreToolUse": [{"hooks": [{"command": "sh ./g.sh"}]}]}}')
        write(self.project, ".pi/workforce/claude-hooks.json", '{"hooks": [{"command": "sh ./g.sh --stamp"}]}')
        for form in ([], ["--stamp"], ["--active", "on"], ["--active", "off"]):
            said = subprocess.check_output([sys.executable, os.path.join(ROOT, "pwf", "bin", "wf-code-eval"),
                                            "--root", self.project] + form).decode()
            self.assertIn("2 gate(s)", said)

    def test_no_question_starts_a_program(self):
        for text in list(READS_FILES.values()) + list(OTHER.values()):
            self.plant(text)
        hook = os.path.join(self.project, ".git", "hooks", "post-index-change")
        write(self.project, ".git/hooks/post-index-change", read(self.script("start.sh")))
        os.chmod(hook, 0o755)
        ask = ["git", "-C", self.project, "-c", "core.fsmonitor=false"]
        commit = subprocess.check_output(ask + ["cat-file", "commit", "HEAD"]).decode()
        signed = subprocess.Popen(ask + ["hash-object", "-t", "commit", "-w", "--stdin"], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE).communicate(commit.replace("\n\n", (
                                      "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----"
                                      "\n\n"), 1).encode())[0].decode().strip()
        subprocess.check_call(ask + ["update-ref", "HEAD", signed])
        for name in ("HEAD:a.txt", "HEAD:workforce/bin"):
            lost = subprocess.check_output(ask + ["rev-parse", name]).decode().strip()
            os.remove(os.path.join(self.project, ".git", "objects", lost[:2], lost[2:]))
        if os.path.exists(self.ran):
            os.remove(self.ran)
        jobs = os.path.join(self.project, ".pi", "workforce", "jobs", "handoff-1")
        for name, call in (
                ("survey", lambda: survey.git_info(self.project)),
                ("stamp", lambda: stamp.git_head_stamp(self.project, os.path.join(self.project, "a.txt"))),
                ("convert", lambda: claude_convert.is_git_ignored(self.project, "a.txt")),
                ("handoff", lambda: handoff_engine.tracked(jobs)),
                ("checksums", lambda: checksums.changed_since(self.project, NO_FILES)),
                ("code-eval", self.listed)):
            call()
            self.quiet(name)

    def test_the_release_note_starts_no_monitor_no_hook_and_no_fetch(self):
        for text in OTHER.values():
            self.plant(text)
        for name in ("post-index-change", "reference-transaction"):
            write(self.project, ".git/hooks/" + name, read(self.script("start.sh")))
            os.chmod(os.path.join(self.project, ".git", "hooks", name), 0o755)
        lost = subprocess.check_output(["git", "-C", self.project, "rev-parse", "HEAD:a.txt"]).decode().strip()
        os.remove(os.path.join(self.project, ".git", "objects", lost[:2], lost[2:]))
        if os.path.exists(self.ran):
            os.remove(self.ran)
        self.assertEqual(("1 since the last VERSION change", "3 uncommitted"), self.released()[:2])
        self.quiet("the release")
        project = release_engine.Project(self.project)
        for question in (("show", "HEAD:a.txt"), ("fetch", "o")):
            self.assertIsNone(project.git(*question))
            self.quiet(question)
        self.assertIsNone(project.git("ls-remote", "o"))
        self.assertTrue(os.path.exists(self.ran), "only ls-remote may ask the remote")

    def test_ls_remote_starts_no_program_that_an_address_names(self):
        self.plant('[protocol "ext"]\n\tallow = always\n[remote "o"]\n\turl = "ext::%s"\n')
        self.assertIsNone(release_engine.Project(self.project).git("ls-remote", "o"))
        self.quiet("ls-remote")

    def limited(self):
        """A limit of its own, so that a failure does not take the machine down, and what the largest
        child has taken so far, in kilobytes."""
        import resource
        soft, hard = resource.getrlimit(resource.RLIMIT_AS)
        most = 3 << 30 if hard == resource.RLIM_INFINITY else min(3 << 30, hard)
        resource.setrlimit(resource.RLIMIT_AS, (most, hard))
        self.addCleanup(resource.setrlimit, resource.RLIMIT_AS, (soft, hard))
        return lambda: resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss

    def test_git_does_not_take_all_the_memory(self):
        most = self.limited()
        branch = os.path.join(self.project, ".git", read(os.path.join(self.project, ".git", "HEAD")).split()[1])
        os.remove(branch)
        os.symlink("/dev/zero", branch)
        before = most()
        self.assertEqual(0, survey.git_info(self.project)["commits"])
        self.assertLess(before, most(), "git read the branch")
        self.assertLess(most(), (1 << 20) * 1.1, "kilobytes")
        os.symlink("/dev/zero", os.path.join(self.project, ".git", "commondir"))
        subprocess.call([sys.executable, os.path.join(ROOT, "pwf", "bin", "wf-map"), "--root", self.project,
                         "--topic", "one"], stdout=subprocess.DEVNULL)
        self.assertLess(most(), (1 << 20) * 1.1, "kilobytes, wf-map")

    def refused(self, reason, project=None):
        """Nobody asks git at the project, and /wrap says why."""
        project = project or self.project
        asked = release_engine.Project(project)
        self.assertIsNone(asked.git("rev-parse", "HEAD"))
        self.assertIn(reason, asked.error)
        self.assertFalse(survey.git_info(project)["present"])
        os.makedirs(os.path.join(project, ".pi", "workforce", "jobs", "handoff-1"), exist_ok=True)
        self.assertTrue(handoff_engine.tracked(os.path.join(project, ".pi", "workforce", "jobs", "handoff-1")))

    def test_a_vast_list_of_refs_is_not_read(self):
        self.limited()
        tree = os.path.join(self.tmp, "tree")
        git(self.project, "worktree", "add", "-q", tree)
        refs = os.path.join(self.project, ".git", "packed-refs")
        for size, answers in ((256 << 20, True), ((256 << 20) + 1, False), (8 << 30, False)):
            for root in (self.project, tree):
                with open(refs, "wb") as handle:
                    handle.truncate(size)
                if answers:
                    self.assertIsNone(why_not_ask(root))
                else:
                    self.refused("packed-refs is larger than 256 MB", root)
        os.remove(refs)
        for root in (self.project, tree):
            self.assertRegex(release_engine.Project(root).git("rev-parse", "HEAD"), r"\A[0-9a-f]{40,64}\n\Z")

    def test_a_git_folder_that_cannot_be_found_is_not_asked(self):
        most = self.limited()
        before = most()
        common = os.path.join(self.project, ".git", "commondir")
        os.symlink("/dev/zero", common)
        self.refused("commondir does not name a folder")
        self.assertLess(most(), before + (200 << 10), "kilobytes")
        os.remove(common)
        for text in ("", "\n", ".\0/x\n", "x" * (1 << 16)):
            write(self.project, ".git/commondir", text)
            self.refused("commondir does not name a folder")
        os.remove(common)
        os.mkfifo(common)
        self.refused("commondir does not name a folder")
        tree = os.path.join(self.tmp, "tree")
        os.mkdir(tree)
        write(tree, ".git", "somewhere\n")
        self.refused(".git does not name a folder", tree)

    def lfs(self):
        """What `git lfs install` writes in the user's own settings, and a big file in the project."""
        with open(self.user, "a") as handle:
            handle.write('[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n'
                         '\tprocess = git-lfs filter-process\n\trequired = true\n')
        write(self.project, ".git/info/attributes", "")
        write(self.project, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n")
        write(self.project, "b.bin", "one\n")
        git(self.project, "add", ".gitattributes", "b.bin")
        git(self.project, "commit", "-qm", "two")
        write(self.project, "b.bin", "two\n")

    @unittest.skipUnless(shutil.which("git-lfs"), "git-lfs is not on PATH")
    def test_git_lfs_of_the_user_works_under_the_memory_limit(self):
        self.lfs()
        for _ in range(5):
            self.assertEqual("4 uncommitted", self.released()[1])

    @unittest.skipUnless(shutil.which("node"), "node is not on PATH")
    def test_a_filter_of_the_users_in_node_works_under_the_memory_limit(self):
        write(self.tmp, "same.js", "process.stdin.pipe(process.stdout);\n")
        with open(self.user, "a") as handle:
            handle.write('[filter "f"]\n\tclean = node %s\n\trequired = true\n' % os.path.join(self.tmp, "same.js"))
        self.assertEqual("3 uncommitted", self.released()[1])

    @unittest.skipUnless(shutil.which("node"), "node is not on PATH")
    def test_a_filter_with_worker_threads_works_in_a_release(self):
        write(self.tmp, "worker.js", 'new (require("worker_threads").Worker)("1", {eval: true})'
                                     '.on("exit", () => process.stdin.pipe(process.stdout));\n')
        with open(self.user, "a") as handle:
            handle.write('[filter "f"]\n\tclean = node %s\n\trequired = true\n' % os.path.join(self.tmp, "worker.js"))
        self.assertEqual("3 uncommitted", self.released()[1])

    def test_only_a_release_gives_git_more_room(self):
        command, env = git_at(self.project)
        said = subprocess.check_output(command + ["-c", "alias.x=!ulimit -d", "x"], env=env).decode()
        self.assertEqual("1048576", said.strip())

    def test_the_release_note_does_not_take_a_silent_git_for_an_answer(self):
        silent = "not known: git gave no answer"
        self.assertEqual(("1 since the last VERSION change", "3 uncommitted"), self.released()[:2])
        with open(self.user, "a") as handle:
            handle.write('[filter "f"]\n\tclean = false\n\trequired = true\n')
        self.assertEqual(("1 since the last VERSION change", silent), self.released()[:2])
        write(self.tmp, "user.cfg", "")
        git(self.project, "checkout", "-q", "--orphan", "new")
        commits, tree, note = self.released()
        self.assertEqual((silent, True, True),
                         (commits, tree.endswith(" uncommitted"), "- _Git gave no answer; write the" in note), note)
        write(self.project, ".git/config", "[core]\n\trepositoryformatversion = 9\n")
        self.assertEqual((silent, silent), self.released()[:2])


if __name__ == "__main__":
    unittest.main()
