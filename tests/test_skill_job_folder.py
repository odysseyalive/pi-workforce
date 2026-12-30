#!/usr/bin/env python3
"""The shell blocks of the skills write, move and delete nothing through a linked folder of a project.

Each block is taken from the shipped text and run as it stands there.
Python 3.6 floor: no f-strings, no capture_output=, no text=.
"""

import glob
import os
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
SHELLS = [s for s in (["bash", "-c"], ["zsh", "-f", "-c"]) if shutil.which(s[0])]
LEVELS = (".pi", ".pi/workforce", ".pi/workforce/jobs")
RULE = ".pi/workforce/jobs/.gitignore"
CHANGES = r"(?m)(?:^|[;&|({]|\bthen|\belse|\bdo)\s*(?:mkdir|rm|mv|touch)\s|>>?\s*\"?(?:\$[A-Z]|\.pi)"


def blocks(pattern=r">\s*\S*\.gitignore"):
    """Every shell block under pwf/ that writes a .gitignore, or has `pattern`, by the file it stands in."""
    found = {}
    for path in sorted(glob.glob(os.path.join(ROOT, "pwf", "**", "*.md"), recursive=True)):
        with open(path, encoding="utf-8") as handle:
            for block in re.findall(r"(?ms)^ *```(?:bash|sh)\n(.*?)^ *```", handle.read()):
                if re.search(pattern, block):
                    found.setdefault(os.path.relpath(path, ROOT), []).append(block)
    return found


def tree(top):
    """Every path below `top`, with what a link names or a file holds."""
    seen = {}
    for base, folders, files in os.walk(top):
        for name in folders + files:
            path = os.path.join(base, name)
            if os.path.islink(path):
                what = "-> " + os.readlink(path)
            elif os.path.isdir(path):
                what = "folder"
            else:
                with open(path) as handle:
                    what = handle.read()
            seen[os.path.relpath(path, top)] = what
    return seen


class JobFolder(unittest.TestCase):
    def test_a_job_folder_that_is_a_link_stops_working_files(self):
        def check():
            if "handoff-" in self.block:
                return  # its folder is a new one, with the time in its name
            os.makedirs(os.path.join(self.project, LEVELS[2]))
            os.symlink(self.outside, os.path.join(self.project, LEVELS[2], "a-job"))
            before = tree(self.project)
            self.assertRegex(self.run_block(), r"\Astop: .* is a link; nothing made\n")
            self.assertEqual(before, tree(self.project))
        self.each(check)

    def test_a_job_file_that_is_a_link_stops_working_files(self):
        def check(there):
            if "handoff-" in self.block:
                return
            target = os.path.join(self.outside, "JOB.md")
            if there:
                with open(target, "w") as handle:
                    handle.write("theirs\n")
            job = os.path.join(self.project, LEVELS[2], "a-job")
            os.makedirs(job)
            os.symlink(target, os.path.join(job, "JOB.md"))
            before = tree(self.tmp)
            self.assertEqual("stop: %s is a link; nothing made\nshell still open\n" % os.path.join(job, "JOB.md"),
                             self.run_block())
            self.assertEqual(before, tree(self.tmp))
        for there in (True, False):
            self.each(lambda: check(there), target_exists=there)

    def each(self, check, **more):
        """Run `check` for each block in each shell, with a new project and a new folder outside it."""
        for path, found in blocks().items():
            for block in found:
                for shell in SHELLS:
                    with self.subTest(file=path, shell=shell[0], **more):
                        self.tmp = tempfile.mkdtemp(prefix="pwf-job-folder-")
                        self.addCleanup(shutil.rmtree, self.tmp)
                        self.project = os.path.join(self.tmp, "a project")
                        self.outside = os.path.join(self.tmp, "outside")
                        os.mkdir(self.project)
                        os.mkdir(self.outside)
                        self.shell, self.block = shell, block.replace("<job-id>", "a-job")
                        check()

    def run_block(self, **more):
        env = dict(os.environ, HOME=self.tmp, PI_WORKFORCE_PROJECT_DIR=self.project)
        env.update(more)
        env = dict((k, v) for k, v in env.items() if v is not None)
        proc = subprocess.Popen(self.shell + [self.block + "\necho shell still open"], env=env, cwd=self.project,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
        out = proc.communicate()[0]
        self.assertIn("shell still open", out)
        return out

    def made(self):
        """The one job folder, and nothing else but the ignore rule beside it."""
        jobs = os.path.join(self.project, ".pi", "workforce", "jobs")
        name, = [n for n in os.listdir(jobs) if n != ".gitignore"]
        self.assertTrue(os.path.isdir(os.path.join(jobs, name)))
        return os.path.join(jobs, name)

    def test_the_skills_that_make_a_job_folder_are_found(self):
        self.assertEqual({"pwf/skills/handoff/SKILL.md": 1, "pwf/skills/working-files/SKILL.md": 1},
                         dict((path, len(found)) for path, found in blocks().items()))

    def test_missing_folders_are_made_with_the_ignore_rule(self):
        def check():
            for more in ({}, {"PI_WORKFORCE_PROJECT_DIR": None}):
                out = self.run_block(**more)
                self.assertEqual("*\n", tree(self.project)[RULE])
                folder = self.made()
                if "handoff-" in self.block:
                    self.assertEqual(folder, out.splitlines()[0])
                else:
                    self.assertEqual("shell still open\n", out)
                shutil.rmtree(os.path.join(self.project, ".pi"))
        self.each(check)

    def test_a_project_reached_through_a_link_works_as_before(self):
        def check():
            link = os.path.join(self.tmp, "link")
            os.symlink(self.project, link)
            self.run_block(PI_WORKFORCE_PROJECT_DIR=link)
            self.made()
            self.assertEqual("*\n", tree(self.project)[RULE])
        self.each(check)

    def test_an_ignore_rule_that_is_there_stays_as_it_is(self):
        def check():
            os.makedirs(os.path.join(self.project, LEVELS[2]))
            with open(os.path.join(self.project, RULE), "w") as handle:
                handle.write("mine\n")
            self.run_block()
            self.made()
            self.assertEqual("mine\n", tree(self.project)[RULE])
        self.each(check)

    def test_no_ignore_rule_is_written_through_a_link(self):
        def check(there):
            target = os.path.join(self.outside, "ignore")
            if there:
                with open(target, "w") as handle:
                    handle.write("theirs\n")
            before = tree(self.outside)
            os.makedirs(os.path.join(self.project, LEVELS[2]))
            os.symlink(target, os.path.join(self.project, RULE))
            self.run_block()
            self.assertEqual(before, tree(self.outside))
            self.assertEqual("-> " + target, tree(self.project)[RULE])
            self.made()
        for there in (False, True):
            self.each(lambda: check(there), target_exists=there)

    def test_a_linked_folder_stops_it_before_anything_is_made(self):
        def check(level, there):
            target = self.outside if there else os.path.join(self.outside, "missing")
            link = os.path.join(self.project, level)
            if level != LEVELS[0]:
                os.makedirs(os.path.dirname(link))
            os.symlink(target, link)
            before = tree(self.project)
            out = self.run_block()
            self.assertEqual({}, tree(self.outside))
            self.assertEqual(before, tree(self.project))
            self.assertEqual("stop: %s is a link; nothing made\nshell still open\n" % link, out)
        for level in LEVELS:
            for there in (True, False):
                self.each(lambda: check(level, there), level=level, target_exists=there)


class Changes(unittest.TestCase):
    """The other blocks that write, move or delete. Each finds all it needs in place, so without the
    look at the folders it would change what the link leads to."""

    FILES = {"pwf/skills/timezone/SKILL.md": 2, "pwf/skills/working-files/SKILL.md": 2,
             "pwf/skills/handoff/SKILL.md": 2}
    WORDS = (("<job-id>", "old"), ("<folder>", "old"), ("<the folder from step 2>", '"$J/new"'),
             ("<a name the listing printed after ==>", "old"), ("<what changed>, <where>", "done, here"),
             ("<each path inside the folder the work needs, single-quoted: a file, a directory, or . for all of it>",
              "'part/kept.txt'"))
    KEEP = {".pi/workforce/timezone": "Europe/Berlin\n",
            ".pi/workforce/outcomes.md": "# Job outcomes\n", ".pi/workforce/jobs/old/JOB.md": "goal: x\n",
            ".pi/workforce/jobs/old/part/kept.txt": "kept\n", ".pi/workforce/jobs/new/JOB.md": "goal: y\n"}

    def found(self):
        made = blocks()
        return dict((path, [b for b in found if b not in made.get(path, [])])
                    for path, found in blocks(CHANGES).items() if set(found) - set(made.get(path, [])))

    def each(self, check):
        for path, found in self.found().items():
            for number, block in enumerate(found):
                for shell in SHELLS:
                    with self.subTest(file=path, block=number, shell=shell[0]):
                        tmp = tempfile.mkdtemp(prefix="pwf-skill-block-")
                        try:
                            self.project = os.path.join(tmp, "a project")
                            self.outside = os.path.join(tmp, "outside")
                            os.mkdir(self.outside)
                            os.makedirs(os.path.join(tmp, "zones", "America"))
                            with open(os.path.join(tmp, "zones", "America", "New_York"), "wb") as handle:
                                handle.write(b"TZif2")
                            for name, text in self.KEEP.items():
                                file = os.path.join(self.project, name)
                                os.makedirs(os.path.dirname(file), exist_ok=True)
                                with open(file, "w") as handle:
                                    handle.write(text)
                                os.utime(file, (1, 1))
                            for word, value in self.WORDS:
                                block = block.replace(word, value)
                            self.shell, self.block = shell, block
                            check(tmp)
                        finally:
                            shutil.rmtree(tmp)

    def run_block(self, tmp, **more):
        proc = subprocess.Popen(self.shell + [self.block + "\necho shell still open"], cwd=self.project,
                                env=dict(dict(os.environ, HOME=tmp, TZDIR=os.path.join(tmp, "zones"),
                                              PI_WORKFORCE_PROJECT_DIR=self.project), **more),
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
        out = proc.communicate()[0]
        self.assertIn("shell still open", out)
        return out

    def state(self, tmp):
        times = [(name, os.stat(os.path.join(self.project, name)).st_mtime) for name in sorted(self.KEEP)
                 if os.path.exists(os.path.join(self.project, name))]
        return tree(tmp), times

    def test_the_blocks_that_change_something_are_found(self):
        self.assertEqual(self.FILES, dict((path, len(found)) for path, found in self.found().items()))

    def test_no_such_command_stands_outside_a_block(self):
        for path in glob.glob(os.path.join(ROOT, "pwf", "skills", "**", "*.md"), recursive=True):
            with open(path, encoding="utf-8") as handle:
                text = re.sub(r"(?ms)^ *```.*?^ *```", "", handle.read())
            self.assertEqual([], re.findall(r"`(?:rm|mkdir|mv|touch) [^`]*\.pi/[^`]*`", text), path)

    def test_they_do_their_work_in_folders_that_are_no_links(self):
        def check(tmp):
            before = self.state(tmp)
            out = self.run_block(tmp)
            self.assertNotIn("stop:", out)
            self.assertNotEqual(before, self.state(tmp), out)
        self.each(check)

    def test_a_linked_folder_stops_them(self):
        for level in LEVELS:
            def check(tmp):
                if level == LEVELS[2] and "jobs" not in self.block:
                    return
                link, target = os.path.join(self.project, level), os.path.join(self.outside, "moved")
                os.rename(link, target)
                os.symlink(target, link)
                before = self.state(tmp)
                out = self.run_block(tmp)
                self.assertEqual(before, self.state(tmp), level + ": " + out)
                self.assertIn("stop: %s is a link; " % link, out)
                self.assertRegex(out, r"\Astop: .* is a link; nothing (?:written|moved|deleted)\nshell still open\n\Z")
            self.each(check)

    def test_a_folder_that_is_not_there_leaves_the_shell_open(self):
        def check(tmp):
            if "mv -n" in self.block:
                for old, new in (("n=old", "n=../old"), ("n=old", "n=missing"), ('"$J/new"', '"$J/missing"')):
                    self.assertIn(old, self.block)
                    block, self.block = self.block, self.block.replace(old, new)
                    before = self.state(tmp)
                    self.run_block(tmp)
                    self.assertEqual(before, self.state(tmp))
                    self.block = block
        self.each(check)

    def test_a_zone_that_the_host_does_not_know_is_not_written(self):
        """`date` takes any name and prints UTC, so the zone database is asked."""
        def check(tmp):
            if "unknown zone" not in self.block:
                return
            zones = os.path.join(tmp, "zones")
            for name, text in (("Asia/Tokyo", b"TZif2\0\0"), ("leapseconds", b"# a list"), ("Odd/a b", b"TZif2"), ("Empty", b"")):
                os.makedirs(os.path.dirname(os.path.join(zones, name)), exist_ok=True)
                with open(os.path.join(zones, name), "wb") as handle:
                    handle.write(text)
            block = self.block
            for zone in ("Nonsense/Zone", "Asia", "leapseconds", "Empty", "Odd/a b", "", "../zones/Asia/Tokyo", "Asia/Tokyo"):
                self.block = block.replace("America/New_York", zone)
                self.assertNotEqual(block, self.block)
                before = self.state(tmp)
                out = self.run_block(tmp)
                if zone == "Asia/Tokyo":
                    self.assertEqual("shell still open\n", out)
                    with open(os.path.join(self.project, ".pi/workforce/timezone")) as handle:
                        self.assertEqual("Asia/Tokyo\n", handle.read())
                else:
                    self.assertEqual("unknown zone: %s; nothing written\nshell still open\n" % zone, out)
                    self.assertEqual(before, self.state(tmp), zone)
        self.each(check)

    def test_the_zone_that_the_skill_names_is_known_here(self):
        if not os.path.isfile("/usr/share/zoneinfo/America/New_York"):
            self.skipTest("no zone database")

        def check(tmp):
            if "unknown zone" in self.block:
                self.assertEqual("shell still open\n", self.run_block(tmp, TZDIR=""))
        self.each(check)

    def test_each_skill_says_what_to_do_after_a_stop(self):
        for path in self.FILES:
            with open(os.path.join(ROOT, path), encoding="utf-8") as handle:
                text = handle.read()
            said = " ".join(text[text.index("is a link; nothing"):].split())
            self.assertRegex(said, r"After a `stop:` line[^.]* save nothing under `\.pi`, do no[^.]*, "
                                   r"and tell the user which folder is a link\.", path)

    def test_the_listing_of_a_handoff_shows_nothing_behind_a_link(self):
        """In a project without git, where git cannot say what came with it."""
        listing, = [b for b in blocks(r"handoff origin \"\$J").get("pwf/skills/handoff/SKILL.md")]
        for level in LEVELS + (None,):
            for shell in SHELLS:
                with self.subTest(link=level, shell=shell[0]):
                    tmp = tempfile.mkdtemp(prefix="pwf-skill-list-")
                    self.addCleanup(shutil.rmtree, tmp)
                    self.project, self.shell = os.path.join(tmp, "a project"), shell
                    self.block = listing.replace("<the folder from step 2>", '"$J/new"')
                    os.makedirs(os.path.join(self.project, LEVELS[2], "Photos"))
                    with open(os.path.join(self.project, LEVELS[2], "Photos", "beach.txt"), "w"):
                        pass
                    if level:
                        link = os.path.join(self.project, level)
                        os.rename(link, os.path.join(tmp, "outside"))
                        os.symlink(os.path.join(tmp, "outside"), link)
                    program = os.path.join(tmp, "agent", "workforce", "bin", "pwf")
                    os.makedirs(os.path.dirname(program))
                    os.symlink(os.path.join(ROOT, "bin", "pwf"), program)
                    out = self.run_block(tmp, PI_CODING_AGENT_DIR=os.path.join(tmp, "agent"))
                    self.assertIn("== Photos\n", out)
                    self.assertEqual(level is None, "beach.txt" in out, out)
                    self.assertEqual(level is not None, "not from here: leave it" in out, out)

    def test_a_linked_file_or_a_link_in_the_handoff_stops_them(self):
        links = {"timezone": ".pi/workforce/timezone", "outcomes.md": ".pi/workforce/outcomes.md",
                 "mv -n": ".pi/workforce/jobs/new/from-old"}

        def check(tmp):
            name = next((rel for word, rel in links.items() if word in self.block), None)
            if name is None or re.search(r"(?m)\brm ", self.block):
                return  # to delete a link takes only the link away
            link, target = os.path.join(self.project, name), os.path.join(self.outside, "theirs")
            if os.path.exists(link):
                os.rename(link, target)
            else:
                os.mkdir(target)
            os.symlink(target, link)
            before = self.state(tmp)
            out = self.run_block(tmp)
            self.assertEqual(before, self.state(tmp), out)
            self.assertIn("stop:", out)
        self.each(check)


if __name__ == "__main__":
    unittest.main()
