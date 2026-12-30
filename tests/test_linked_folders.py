#!/usr/bin/env python3
"""The programs do not write through a linked folder of a project.

Each case makes the project as a program leaves it, moves one of its folders outside, puts a link
in its place and runs the program: nothing may change on either side, and the message names the link.
Python 3.6 floor: no f-strings, no capture_output=, no text=.
"""

import contextlib
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
for folder in ("pwf", os.path.join("pwf", "bin")):
    sys.path.insert(0, os.path.join(ROOT, folder))

import audit  # noqa: E402
from audit import chart, ledger, org_sync, passages, ratchet, stamp, verdicts  # noqa: E402
import handoff_engine  # noqa: E402
import legacy_bridge  # noqa: E402

CHART = """# Org chart

## Roles

| Role | Department | Tier | Scope (in) | Verification |
|---|---|---|---|---|
| writer | content | 3 (IC) | copy | `pwf lint` |
"""
HANDBOOK = """---
name: writer
description: Writes
---
<!-- ORG-RECORD START -->
tier: 3
workforce-version: 0.1.0
<!-- ORG-RECORD END -->
"""
TEMPLATE = "```markdown\n# <Role>\n\n## Scope\n\n- Edit only the files that your order names here.\n```\n"


def tree(top):
    """Every path below `top`, with what a link names or the hash of a file."""
    seen = {}
    for base, folders, files in os.walk(top):
        for name in folders + files:
            path = os.path.join(base, name)
            if os.path.islink(path):
                what = "-> " + os.readlink(path)
            elif os.path.isdir(path):
                what = "folder"
            else:
                with open(path, "rb") as handle:
                    what = hashlib.sha256(handle.read()).hexdigest()
            seen[os.path.relpath(path, top)] = what
    return seen


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="pwf-linked-"))
        self.addCleanup(shutil.rmtree, self.tmp)
        self.project = os.path.join(self.tmp, "a project")
        self.outside = os.path.join(self.tmp, "outside")
        self.agent = os.path.join(self.tmp, "agent")
        os.mkdir(self.project)
        os.mkdir(self.outside)
        self.env = dict(os.environ, HOME=os.path.join(self.tmp, "home"), PI_CODING_AGENT_DIR=self.agent,
                        PYTHONDONTWRITEBYTECODE="1")

    def put(self, rel, text):
        path = os.path.join(self.project, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def pwf(self, *args):
        proc = subprocess.Popen([sys.executable, os.path.join(ROOT, "bin", "pwf")] + list(args), env=self.env,
                                cwd=self.tmp, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, universal_newlines=True)
        out, err = proc.communicate()
        return proc.returncode, out, err

    def ok(self, *args):
        code, out, err = self.pwf(*args)
        self.assertEqual(0, code, out + err)

    @contextlib.contextmanager
    def linked(self, rel, inside=False):
        """The folder (or file) `rel` is a link to where it now stands, beside a file of its owner."""
        link = os.path.join(self.project, rel)
        target = os.path.join(self.project if inside else self.outside, "moved")
        made = not os.path.lexists(link)
        if made:
            os.makedirs(link)
        os.rename(link, target)
        os.symlink(target, link)
        theirs = os.path.join(target, "theirs.txt")
        if os.path.isdir(target):
            with open(theirs, "w") as handle:
                handle.write("theirs\n")
        before = tree(self.tmp)
        try:
            yield link
            self.assertEqual(before, tree(self.tmp))
        finally:
            if os.path.isdir(target):
                os.unlink(theirs)
            os.unlink(link)
            os.rename(target, link)

    def refuses(self, levels, code, *args):
        for level in levels:
            for inside in (False, True):
                with self.subTest(command=args[0], link=level, inside=inside):
                    with self.linked(level, inside) as link:
                        got, out, err = self.pwf(*args)
                        self.assertEqual(code, got, out + err)
                        self.assertIn(link + " is a link", err)
                        self.assertIn("othing was changed", err)
                        self.assertNotIn("Traceback", err)

    def raises(self, levels, call):
        for level in levels:
            for inside in (False, True):
                with self.subTest(link=level, inside=inside), self.linked(level, inside) as link:
                    with self.assertRaises(OSError) as caught:
                        call()
                    self.assertIn(link + " is a link", str(caught.exception))


class Check(Case):
    def test_each_folder_between_the_project_and_the_target_counts(self):
        target = os.path.join(self.project, ".pi", "workforce", "work", "x.md")
        audit.refuse_linked_folders(self.project, target)  # none of them is there
        os.makedirs(os.path.dirname(target))
        audit.refuse_linked_folders(self.project, target)
        self.raises((".pi", ".pi/workforce", ".pi/workforce/work"),
                    lambda: audit.refuse_linked_folders(self.project, os.path.join(self.project, "x"), target))
        os.symlink(os.path.join(self.tmp, "nowhere"), os.path.join(self.project, "dangling"))
        with self.assertRaises(audit.LinkedFolder):
            audit.refuse_linked_folders(self.project, os.path.join(self.project, "dangling", "x"))

    def test_the_project_what_is_above_it_and_the_target_do_not_count(self):
        above = os.path.join(self.tmp, "above")
        os.symlink(self.tmp, above)
        named = os.path.join(self.tmp, "named")
        os.symlink(self.project, named)
        os.symlink(self.outside, os.path.join(self.project, "last"))
        for project in (named, os.path.join(above, "a project"), os.path.join(above, "named")):
            audit.refuse_linked_folders(project, os.path.join(project, ".pi", "x"), os.path.join(project, "last"))
            audit.refuse_linked_folders(project, os.path.join(self.project, ".pi", "x"))

    def test_a_target_that_is_not_in_the_project_is_refused(self):
        with self.assertRaises(OSError):
            audit.refuse_linked_folders(self.project, os.path.join(self.outside, "x"))


class Org(Case):
    AGENTS = (".pi", ".pi/agents", ".pi/workforce")

    def test_hire(self):
        self.refuses(self.AGENTS, 1, "hire", "--name", "helper", "--description", "Helps", "--project", self.project)

    def test_retire(self):
        self.ok("hire", "--name", "helper", "--description", "Helps", "--project", self.project)
        self.refuses(self.AGENTS, 1, "retire", "helper", "--project", self.project)
        self.ok("retire", "helper", "--project", self.project)

    def test_audit_execute(self):
        self.refuses((".pi", ".pi/workforce"), 1, "audit", "--execute", "--project", self.project)

    def test_stamp(self):
        self.refuses((".pi", ".pi/workforce"), 1, "stamp", "--project", self.project)

    def test_a_project_that_is_reached_through_a_link(self):
        named = os.path.join(self.tmp, "named")
        os.symlink(self.project, named)
        self.ok("hire", "--name", "helper", "--description", "Helps", "--project", named)
        self.assertTrue(os.path.isfile(os.path.join(self.project, ".pi", "agents", "helper.md")))


class Legacy(Case):
    def setUp(self):
        Case.setUp(self)
        self.put(".claude/agents/one.md", "---\nname: one\n---\nBody\n")
        self.put(".claude/skills/two/SKILL.md", "---\nname: two\n---\nBody\n")
        self.put(".claude/commands/three.md", "Body\n")
        self.put(".claude/CLAUDE.md", "Rules\n")

    def test_no_folder_of_the_project_may_be_a_link(self):
        levels = (".pi", ".pi/agents", ".pi/skills", ".pi/skills/two", ".pi/prompts", ".pi/workforce")
        self.refuses(levels, 1, "legacy", "--apply", "--project", self.project)
        self.refuses(levels, 1, "legacy", "--project", self.project)
        self.raises(levels, lambda: legacy_bridge.bridge(self.project, apply=True))
        self.ok("legacy", "--apply", "--project", self.project)
        self.assertTrue(os.path.isfile(os.path.join(self.project, ".pi", "skills", "two", "SKILL.md")))


class Install(Case):
    LEVELS = (".pi", ".pi/extensions", ".pi/extensions/workforce", ".pi/skills", ".pi/skills/handoff", ".pi/agents",
              ".pi/prompts", ".pi/workforce", ".pi/workforce/bin", ".pi/workforce/audit")

    def test_a_new_install(self):
        self.refuses(self.LEVELS, 1, "install", "--project", self.project)

    def test_a_second_install_and_an_uninstall(self):
        self.ok("install", "--project", self.project)
        self.refuses(self.LEVELS, 1, "install", "--project", self.project)
        self.refuses(self.LEVELS, 1, "uninstall", "--project", self.project)
        self.ok("uninstall", "--project", self.project)

    def test_a_file_that_a_new_version_no_longer_has(self):
        self.ok("install", "--project", self.project)
        old = self.put(".pi/skills/old/SKILL.md", "old\n")
        with open(old, "rb") as handle:
            row = ".pi/skills/old/SKILL.md\tpwf/skills/old/SKILL.md\t%s\t0644\n" % hashlib.sha256(handle.read()).hexdigest()
        with open(os.path.join(self.project, ".pi", "workforce", "installed.tsv"), "a") as handle:
            handle.write(row)
        self.refuses((".pi/skills/old",), 1, "install", "--project", self.project)
        self.ok("install", "--project", self.project)
        self.assertFalse(os.path.exists(old))

    def test_a_personal_install_works_with_linked_folders(self):
        os.mkdir(self.agent)
        for name in ("skills", "extensions", "workforce"):
            os.mkdir(os.path.join(self.outside, name))
            os.symlink(os.path.join(self.outside, name), os.path.join(self.agent, name))
        self.ok("install", "--user")
        self.ok("install", "--user")
        self.assertTrue(os.path.isfile(os.path.join(self.outside, "skills", "handoff", "SKILL.md")))
        self.ok("uninstall", "--user")
        self.assertFalse(os.path.exists(os.path.join(self.outside, "skills", "handoff", "SKILL.md")))

    def test_an_installed_copy_has_the_check(self):
        self.ok("install", "--project", self.project)
        other = os.path.join(self.tmp, "other")
        os.mkdir(other)
        os.symlink(self.outside, os.path.join(other, ".pi"))
        programs = os.path.join(self.project, ".pi", "workforce", "bin")
        for args in (["pwf", "stamp"], ["org_engine.py", "stamp"], ["legacy_bridge.py", "--apply"]):
            proc = subprocess.Popen([sys.executable, os.path.join(programs, args[0])] + args[1:] + ["--project", other],
                                    env=self.env, cwd=self.tmp, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    universal_newlines=True)
            out = proc.communicate()[0]
            self.assertEqual(1, proc.returncode, out)
            self.assertIn(os.path.join(other, ".pi") + " is a link", out)
        self.assertEqual([], os.listdir(self.outside))


class Handoff(Case):
    def setUp(self):
        Case.setUp(self)
        self.folder = os.path.join(self.project, ".pi", "workforce", "jobs", "handoff-1")
        shutil.copytree(os.path.join(ROOT, "tests", "fixtures", "handoff-bundled"), self.folder)
        self.asks = self.put(".pi/workforce/asks/ses_a.i1.json", '{"version": 1, "issue": "i1", "title": "", "items": []}')

    def test_render(self):
        self.refuses((".pi", ".pi/workforce", ".pi/workforce/jobs", ".pi/workforce/jobs/handoff-1"), 2,
                     "handoff", "render", self.folder)
        self.ok("handoff", "render", self.folder)

    def test_render_copies_the_words_of_a_held_row(self):
        """They go into items.json, before JOB.md is written: that is not written through a link either."""
        folder = os.path.join(self.project, ".pi", "workforce", "jobs", "handoff-held")
        self.put(".pi/workforce/jobs/handoff-held/JOB.md",
                 "session: ses_a\n\n## Stopped at handoff\n\n## Open items\n\n## Waiting on the user\n")
        items = self.put(".pi/workforce/jobs/handoff-held/items.json", json.dumps({"version": 1, "items": [
            {"id": "docs", "title": "Docs", "kind": "open", "ask": "Update the docs", "done_when": "it is done",
             "replaces": [{"issue": "i1", "ask": "Update the docs"}]}]}))
        self.put(".pi/workforce/issues/ses_a.i1.json", json.dumps({"id": "i1", "items": [
            {"ask": "Update the docs", "status": "held", "quote": "wait with the docs"}]}))
        self.refuses((".pi", ".pi/workforce", ".pi/workforce/jobs", ".pi/workforce/jobs/handoff-held"), 2,
                     "handoff", "render", folder)
        self.ok("handoff", "render", folder)
        with open(items, encoding="utf-8") as handle:
            self.assertEqual("wait with the docs", json.load(handle)["items"][0]["held"])

    def test_load(self):
        self.refuses((".pi", ".pi/workforce", ".pi/workforce/asks"), 2,
                     "handoff", "load", self.folder, "--asks", self.asks, "--tracked-ok")
        self.ok("handoff", "load", self.folder, "--asks", self.asks)

    def test_a_path_from_a_folder_entered_through_a_link(self):
        """The path itself shows no link then. Only $PWD, as the shell keeps it, names the way."""
        self.put(".pi/workforce/jobs/ses_a.i1.json", '{"version": 1, "issue": "i1", "title": "", "items": []}')
        jobs = ".pi/workforce/jobs"
        for at, folder in ((jobs, ""), (jobs, "./"), (".pi/workforce", "jobs/"), (".pi", "workforce/jobs/")):
            for args in (("render", folder + "handoff-1"),
                         ("load", folder + "handoff-1", "--asks", folder + "ses_a.i1.json", "--tracked-ok")):
                with self.subTest(at=at, args=args), self.linked(at) as link:
                    self.assertEqual((2, True), self.inside(link, *args))
                with self.subTest(at=at, args=args, link=None):
                    self.assertEqual((0, False), self.inside(os.path.join(self.project, at), *args))
        with self.linked(jobs) as link:
            self.assertEqual((2, True), self.inside(link, "render", "../moved/handoff-1"))

    def test_a_relative_path_in_a_project_that_is_reached_through_a_link(self):
        named = os.path.join(self.tmp, "named")
        os.symlink(self.project, named)
        for at, folder in (("", ".pi/workforce/jobs/handoff-1"), (".pi/workforce/jobs", "handoff-1")):
            self.assertEqual((0, False), self.inside(os.path.join(named, at), "render", folder))

    def test_a_pwd_that_names_another_folder_does_not_count(self):
        self.env["PWD"] = self.outside
        proc = subprocess.Popen([sys.executable, os.path.join(ROOT, "bin", "pwf"), "handoff", "render", "handoff-1"],
                                env=self.env, cwd=os.path.dirname(self.folder), stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, universal_newlines=True)
        self.assertIn("JOB.md written", proc.communicate()[0])
        self.assertEqual([], os.listdir(self.outside))

    def inside(self, folder, *args):
        """`pwf handoff` in a shell that went to `folder`: the exit code, and whether it named a link."""
        proc = subprocess.Popen(["sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", folder, sys.executable,
                                 os.path.join(ROOT, "bin", "pwf"), "handoff"] + list(args), env=self.env,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
        out = proc.communicate()[0]
        return proc.returncode, " is a link, and Workforce does not write" in out

    def test_the_temporary_file_is_a_new_one(self):
        target = os.path.join(self.outside, "theirs")
        with open(target, "w") as handle:
            handle.write("theirs\n")
        os.symlink(target, "%s.%d.tmp" % (self.asks, os.getpid()))
        before = tree(self.tmp)
        with self.assertRaises(OSError):
            handoff_engine.write(self.asks, "new\n")
        self.assertEqual(before, tree(self.tmp))


class Audit(Case):
    """The modules in pwf/audit. A file that is a link to one outside is not written through either."""

    def setUp(self):
        Case.setUp(self)
        self.put(org_sync.CHART, CHART)
        self.put(".pi/agents/writer.md", HANDBOOK)
        self.put(org_sync.RECORD, json.dumps({"version": 1, "generated": {
            org_sync.CHART: {"sha256": org_sync.sha_bytes(CHART)}}}))

    def silently(self, call):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return call()

    def test_the_chart_and_its_record(self):
        def write():
            record = chart.load_record(self.project)
            chart.write_owned(self.project, chart.CHART, CHART + "more\n", record)
            chart.save_record(self.project, record)
        self.raises((".pi", ".pi/workforce"), write)
        self.raises((".pi", ".pi/workforce"), lambda: chart.save_record(self.project, {}))
        for rel in (chart.CHART, chart.RECORD):
            with self.subTest(file=rel), self.linked(rel), self.assertRaises(OSError):
                write()

    def test_an_agent_file(self):
        def write():
            chart.write_owned(self.project, ".pi/agents/new.md", "new\n", chart.load_record(self.project))
        self.raises((".pi", ".pi/agents", ".pi/workforce"), write)

    def test_roster(self):
        self.refuses((".pi", ".pi/workforce"), 1, "roster", "--write", "--root", self.project)

    def test_a_file_with_a_second_name_says_how_to_go_on(self):
        path, copy = self.put(".pi/workforce/roster.md", "old\n"), os.path.join(self.outside, "copy")
        os.link(path, copy)
        with self.assertRaises(OSError) as caught:
            ledger.atomic_write(self.project, path, b"new\n")
        remedy = re.search(r"plain copy \((.*?)\) and run this again", str(caught.exception))
        self.assertTrue(remedy, caught.exception)
        subprocess.check_call(["sh", "-ec", remedy.group(1).replace("FILE", '"$1"'), "sh", path])
        ledger.atomic_write(self.project, path, b"new\n")
        for name, text in ((path, "new\n"), (copy, "old\n")):
            with open(name) as handle:
                self.assertEqual(text, handle.read())

    def test_org_sync(self):
        self.put(".pi/agents/added.md", HANDBOOK)
        args = ("org", "--sync", "--execute", "--root", self.project)
        self.refuses((".pi", ".pi/workforce"), 2, *args)
        for rel in (org_sync.CHART, org_sync.RECORD):
            with self.subTest(file=rel), self.linked(rel):
                code, _out, err = self.pwf(*args)
                self.assertEqual((2, False), (code, "Traceback" in err), err)
        self.ok(*args)

    def test_ratchet(self):
        args = ("ratchet", "--capture", "--root", self.project)
        self.refuses((".pi", ".pi/workforce"), 2, *args)
        self.put(ratchet.BASELINE, "")
        with self.linked(ratchet.BASELINE):
            self.assertEqual(2, self.pwf(*args)[0])
        self.ok(*args)

    def test_passages(self):
        second = self.put(".pi/agents/writer2.md", HANDBOOK)
        self.assertTrue(os.path.isfile(second))
        args = type("Args", (object,), {"agent": "writer", "passage": None, "all": True, "execute": True,
                                        "authority": None})()
        cur = passages.parse(TEMPLATE)

        def record():
            return self.silently(lambda: passages.record(self.project, args, cur=cur, hist=None, staged=["writer"]))
        for level in (".pi", ".pi/agents", ".pi/agents/writer.md"):
            for inside in (False, True)[:1 if level.endswith(".md") else 2]:
                with self.subTest(link=level, inside=inside), self.linked(level, inside):
                    self.assertEqual(1, record())
        self.assertEqual(0, record())
        with open(os.path.join(self.project, ".pi", "agents", "writer.md")) as handle:
            self.assertIn("passages:", handle.read())

    def test_personnel(self):
        levels = (".pi", ".pi/workforce", ".pi/workforce/personnel")
        root = ("--root", self.project)
        self.refuses(levels, 2, "personnel", *(root + ("new", "DEC", "--slug", "one", "--execute")))
        for slug in ("one", "two"):
            self.ok("personnel", *(root + ("new", "DEC", "--slug", slug, "--execute")))
        for args in (("accept", "DEC-one"), ("supersede", "DEC-one", "--by", "DEC-two"), ("index",)):
            self.refuses(levels, 2, "personnel", *(root + args + ("--execute",)))

    def test_the_record_of_a_probe(self):
        def write():
            try:
                verdicts.write_probe(self.project, "probe-20260101T000000Z", "writer", "PASS", "", "body\n")
            except verdicts.Refused as error:
                raise OSError(str(error))
        work = ".pi/workforce/work/probe-20260101T000000Z"
        self.raises((".pi", ".pi/workforce", ".pi/workforce/work", work), write)
        report = os.path.join(self.project, work, "probe-writer")
        os.symlink(os.path.join(self.outside, "missing"), report)
        before = tree(self.tmp)
        with self.assertRaises(OSError):
            write()
        self.assertEqual(before, tree(self.tmp), "the table is not written without the report")
        os.unlink(report)
        write()

    def test_the_ledger_of_stamps(self):
        self.raises((".pi", ".pi/workforce"),
                    lambda: stamp.ledger_append(self.project, [{"event": "amended", "file": "x"}]))


class Release(Case):
    def test_the_note_and_the_version(self):
        self.put("VERSION", "1.0.0\n")
        self.refuses(("changes",), 2, "release", "1.1.0", "--root", self.project)
        with self.linked("VERSION"):
            self.assertEqual(2, self.pwf("release", "1.1.0", "--root", self.project)[0])
        note = os.path.join(self.project, "changes", "1.1.0.md")
        os.symlink(os.path.join(self.outside, "missing.md"), note)
        before = tree(self.tmp)
        self.assertEqual(2, self.pwf("release", "1.1.0", "--root", self.project)[0])
        self.assertEqual(before, tree(self.tmp))
        os.unlink(note)
        self.ok("release", "1.1.0", "--root", self.project)
        self.assertTrue(os.path.isfile(note))


class CodeEval(Case):
    def test_the_marks_of_a_review(self):
        loader = importlib.machinery.SourceFileLoader("wf_code_eval", os.path.join(ROOT, "pwf", "bin", "wf-code-eval"))
        program = importlib.util.module_from_spec(importlib.util.spec_from_loader("wf_code_eval", loader))
        loader.exec_module(program)
        program.canonical_hash = lambda root: "0" * 64
        gate = [{"present": True, "self_stamps": False, "script": "gate"}]
        steps = {"on": lambda: program.active(self.project, "on"), "off": lambda: program.active(self.project, "off"),
                 "stamp": lambda: program.stamp(self.project, gate)}

        def run(name):
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                return steps[name](), out.getvalue()
        self.put(".pi/" + program.ACTIVE, "")
        self.put(".pi/" + program.DEBT[0], "")
        for name in sorted(steps):
            for inside in (False, True):
                with self.subTest(step=name, inside=inside), self.linked(".pi", inside) as link:
                    code, said = run(name)
                    self.assertEqual(1, code)
                    self.assertIn(link + " is a link", said)
        with self.linked(".pi/" + program.ACTIVE):
            self.assertEqual(1, run("on")[0])
        for name in ("on", "stamp", "off"):
            self.assertEqual(0, run(name)[0], name)
        self.assertEqual([program.MARKER], os.listdir(os.path.join(self.project, ".pi")))


if __name__ == "__main__":
    unittest.main()
