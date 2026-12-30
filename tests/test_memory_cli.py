#!/usr/bin/env python3
"""pwf memory: which carried rules the project already holds.
Python 3.6 floor: no f-strings, no capture_output=, no text=.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
with open(os.path.join(ROOT, "tests", "fixtures", "memory-lines.json"), encoding="utf-8") as handle:
    CASES = json.load(handle)
PLAIN = CASES["lines"][0]
RULE = PLAIN["line"]
sys.path.insert(0, os.path.join(ROOT, "pwf", "bin"))
import memory_engine  # noqa: E402


def short(line):
    return hashlib.sha256(line.encode("utf-8")).hexdigest()[:8]


class Memory(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="pwf-memory-")
        self.addCleanup(shutil.rmtree, self.tmp)
        self.project = os.path.join(self.tmp, "project")
        self.folder = os.path.join(self.project, ".pi", "workforce")
        os.makedirs(self.folder)
        self.carried = os.path.join(self.folder, "carried-memory")
        self.ledger = os.path.join(self.carried, "ledger.json")

    def lines(self, value):
        with open(os.path.join(self.folder, "memory.json"), "w", encoding="utf-8") as handle:
            json.dump(value, handle)

    def run_pwf(self, *args, **more):
        env = {"PATH": os.environ.get("PATH", ""), "HOME": self.tmp, "PYTHONDONTWRITEBYTECODE": "1",
               "PI_CODING_AGENT_DIR": os.path.join(self.tmp, "agent"), "PYTHONIOENCODING": more.get("encoding", "utf-8")}
        done = subprocess.Popen([sys.executable, os.path.join(ROOT, "bin", "pwf"), "memory"] + list(args),
                                cwd=more.get("cwd", self.project), env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        out, err = done.communicate()
        return done.returncode, out.decode("utf-8"), err.decode("utf-8")

    def read(self, path=None):
        with open(path or self.ledger, encoding="utf-8") as handle:
            return handle.read()

    def agents(self, text, name="AGENTS.md"):
        with open(os.path.join(self.project, name), "w", encoding="utf-8", newline="") as handle:
            handle.write(text)

    def apply(self, line=RULE, name="AGENTS.md", words=None, **more):
        return self.run_pwf("applied", short(line), "--file", name, "--words", line if words is None else words, **more)

    def refused(self, done, say, code=2):
        self.assertEqual(done[:2], (code, ""))
        self.assertIn(say, done[2])
        self.assertIn("nothing changed", done[2])
        self.assertNotIn("Traceback", done[2])

    def test_the_table_of_lines(self):
        self.lines([case["text"] for case in CASES["lines"]])
        self.agents("The rules stand here\n")
        code, out, err = self.run_pwf()
        self.assertEqual((code, err), (0, ""))
        want = ["%s  not applied  %s" % (case["sha256"][:8], case["line"]) if case["line"] else "-  empty, never sent"
                for case in CASES["lines"]]
        self.assertEqual(out[:-1].split("\n"), want)
        for case in CASES["lines"]:
            if case["line"]:
                self.assertEqual(self.apply(case["line"], words="The rules stand here")[0], 0, case["name"])
                self.assertIn(case["sha256"], json.loads(self.read())["applied"], case["name"])

    def test_applied_and_again(self):
        self.lines({"lines": [PLAIN["text"], "Second rule", "", PLAIN["text"] + "\n", 7]})
        self.agents("- Never push\n  without a yes\n- Second rule\n")
        before = time.strftime("%Y-%m-%d")
        row = "%s  applied  %s\n" % (short(RULE), RULE)
        self.assertEqual(self.apply(words=" Never push\nwithout a yes"), (0, row + row, ""))
        ledger = json.loads(self.read())
        date = ledger["applied"][PLAIN["sha256"]].pop("date")
        self.assertIn(date, (before, time.strftime("%Y-%m-%d")))
        self.assertEqual(ledger, {"version": 1, "applied": {PLAIN["sha256"]: {"file": "AGENTS.md", "words": RULE}}})
        self.assertEqual(self.read(os.path.join(self.carried, ".gitignore")), "*\n")
        self.assertEqual(sorted(os.listdir(self.carried)), [".gitignore", "ledger.json"])
        self.assertEqual(self.run_pwf("--words", "Second rule", "applied", "--project", self.project, short("Second rule"),
                                      "--file", "AGENTS.md", cwd=self.tmp)[0], 0)
        self.assertEqual(self.run_pwf("again", short(RULE))[1].split("\n")[0], "%s  not applied  %s" % (short(RULE), RULE))
        self.assertEqual(self.run_pwf("--project", self.project, cwd=self.tmp)[1],
                         "{0}  not applied  {1}\n{2}  applied  Second rule\n-  empty, never sent\n"
                         "{0}  not applied  {1}\n-  not text, never sent\n".format(short(RULE), RULE, short("Second rule")))

    def test_a_new_record_replaces_the_old_one(self):
        self.lines([RULE])
        self.agents("Never push without a yes from the user\n")
        self.assertEqual(self.apply()[0], 0)
        self.assertEqual(self.apply(words="without a yes from the user")[0], 0)
        self.assertEqual(json.loads(self.read())["applied"][PLAIN["sha256"]]["words"], "without a yes from the user")

    def test_a_hash_means_the_same_line_after_the_file_changed(self):
        self.lines(["Old rule of the project", RULE])
        self.agents("Old rule of the project\n")
        first = self.run_pwf()[1].split()[0]
        self.lines([RULE, "Old rule of the project"])
        done = self.run_pwf("applied", first, "--file", "AGENTS.md", "--words", "Old rule of the project")
        self.assertEqual(done, (0, "%s  applied  Old rule of the project\n" % first, ""))
        self.lines([RULE])
        self.refused(self.run_pwf("again", first), "no hash of one rule")

    def test_an_unknown_or_ambiguous_hash_changes_nothing(self):
        same = CASES["sameStart"]
        self.lines([RULE, "", 7] + same["texts"])
        self.agents("\n".join([RULE] + same["texts"]))
        for bad in ("1", "0", "4", "", "x", "\u00b2", "00000000", short(RULE)[:7], short(RULE).upper(), short(""), same["hash"],
                    PLAIN["sha256"] + "0"):
            self.refused(self.run_pwf("applied", bad, "--file", "AGENTS.md", "--words", RULE), "no hash of one rule")
            self.refused(self.run_pwf("again", bad), "no hash of one rule")
            self.assertFalse(os.path.lexists(self.carried), bad)
        # The list shows as much of them as it takes to tell them apart, and that much is taken.
        rows = self.run_pwf()[1].split("\n")
        self.assertEqual([row.split()[0] for row in rows[3:5]], same["longer"])
        self.assertEqual(self.run_pwf("applied", same["longer"][0], "--file", "AGENTS.md", "--words", same["texts"][0])[:2],
                         (0, "%s  applied  %s\n" % (same["longer"][0], same["texts"][0])))
        self.assertEqual(self.run_pwf("again", PLAIN["sha256"])[0], 0)

    def test_wrong_arguments(self):
        self.lines([RULE])
        self.agents(RULE)
        key = short(RULE)
        where, words = ("--file", "AGENTS.md"), ("--words", RULE)
        for args in (("applied",), ("again",), ("other",), (key,), ("applied", key), ("applied", key) + where,
                     ("applied", key) + words, ("applied", key, key) + where + words, ("applied",) + where + words,
                     ("applied", key) + where + words + ("--project",), ("applied", key) + where + where + words,
                     ("again", key) + where, ("again", key) + words, where, words, ("applied", key, "--file", "--words", RULE)):
            code, _out, err = self.run_pwf(*args)
            self.assertEqual(code, 2, args)
            self.assertIn("usage", err, args)
            self.assertFalse(os.path.lexists(self.carried), args)

    def test_the_table_of_words(self):
        self.lines([RULE])
        for case in CASES["words"]:
            self.agents(case["text"])
            done = self.apply(words=case["words"])
            if case["held"]:
                self.assertEqual(done[0], 0, (case["name"], done))
                shutil.rmtree(self.carried)
            else:
                self.refused(done, "words")
                self.assertFalse(os.path.lexists(self.carried), case["name"])

    def test_only_a_file_that_pi_loads_from_the_project(self):
        self.lines([RULE])
        os.makedirs(os.path.join(self.project, "docs"))
        self.agents(RULE)
        for name in ("README.md", "docs/AGENTS.md", "../AGENTS.md", "./AGENTS.md", "agents.md", "",
                     os.path.join(self.project, "AGENTS.md")):
            if name:
                self.agents(RULE, name)
            self.refused(self.apply(name=name), "Pi loads AGENTS.md from the project's folder, not ")
        path = os.path.join(self.project, "AGENTS.md")
        os.unlink(path)
        self.refused(self.apply(), "AGENTS.md")
        os.symlink("README.md", path)
        self.refused(self.apply(), "AGENTS.md is a link")
        for make in (os.mkfifo, os.mkdir):
            os.unlink(path)
            make(path)
            self.refused(self.apply(), "Pi loads no rules file")
        os.rmdir(path)
        with open(path, "w") as handle:
            handle.write(RULE)
            handle.truncate(memory_engine.LIMIT + 1)
        self.refused(self.apply(), "AGENTS.md is larger than")
        self.assertFalse(os.path.lexists(self.carried))

    def test_the_table_of_rules_files(self):
        for number, case in enumerate(CASES["rulesFiles"]):
            if "unreadable" in case and os.getuid() == 0:
                continue
            self.project = os.path.join(self.tmp, str(number), "project")
            self.carried = os.path.join(self.project, ".pi", "workforce", "carried-memory")
            self.folder = os.path.dirname(self.carried)
            os.makedirs(self.folder)
            self.lines([RULE])
            for name, text in case["files"].items():
                os.makedirs(os.path.dirname(os.path.join(self.project, name)), exist_ok=True)
                self.agents(text, name)
            for name, target in case.get("links", {}).items():
                os.symlink(target, os.path.join(self.project, name))
            if "unreadable" in case:
                os.chmod(os.path.join(self.project, case["unreadable"]), 0)
            before = sorted(os.listdir(self.project))
            done = self.apply(name=case["file"])
            if case["held"]:
                self.assertEqual(done, (0, "%s  applied  %s\n" % (short(RULE), RULE), ""), case["name"])
            else:
                self.refused(done, case["say"])
                self.assertFalse(os.path.lexists(self.carried), case["name"])
            self.assertEqual(sorted(os.listdir(self.project)), before, case["name"])
            for name, text in case["files"].items():
                if name != case.get("unreadable"):
                    self.assertEqual(self.read(os.path.join(self.project, name)), text, case["name"])

    def test_a_file_that_an_override_replaces(self):
        self.lines([RULE])
        self.agents(RULE)
        self.assertEqual(self.apply()[0], 0)
        self.agents("", "AGENTS.override.md")
        before = self.read()
        self.refused(self.apply(), "Pi loads AGENTS.override.md ")
        self.assertEqual(self.read(), before)
        self.assertIn("  not applied (AGENTS.md does not hold its words now)  ", self.run_pwf()[1])
        self.agents(RULE, "AGENTS.override.md")
        self.assertEqual(self.apply(name="AGENTS.override.md")[0], 0)

    def test_the_list_says_when_the_words_are_gone(self):
        self.lines([RULE])
        self.agents(RULE)
        self.assertEqual(self.apply()[0], 0)
        self.agents("other rules\n")
        gone = (0, "%s  not applied (AGENTS.md does not hold its words now)  %s\n" % (short(RULE), RULE), "")
        self.assertEqual(self.run_pwf(), gone)
        os.unlink(os.path.join(self.project, "AGENTS.md"))
        self.assertEqual(self.run_pwf(), gone)
        self.agents(RULE)
        self.assertEqual(self.run_pwf()[1], "%s  applied  %s\n" % (short(RULE), RULE))

    def test_missing_and_malformed_memory(self):
        self.assertEqual(self.run_pwf(), (0, "memory: no lines in .pi/workforce/memory.json\n", ""))
        self.assertEqual(self.apply()[0], 2)
        for text in ("{not json", '{"wrong": true}', "[" * 100000, '["A", NaN]'):
            with open(os.path.join(self.folder, "memory.json"), "w") as handle:
                handle.write(text)
            self.refused(self.apply(), "memory.json", 1)

    def test_a_memory_file_over_the_limit_is_not_read(self):
        path = os.path.join(self.folder, "memory.json")
        self.lines([RULE])
        self.agents(RULE)
        with open(path, "a") as handle:
            handle.write(" " * (memory_engine.LIMIT - os.path.getsize(path)))
        self.assertEqual(self.apply()[0], 0)
        before = self.read()
        with open(path, "a") as handle:
            handle.write(" ")
        for done in (self.run_pwf(), self.apply(), self.run_pwf("again", short(RULE))):
            self.refused(done, "memory.json is larger than 1048576 bytes", 1)
        self.assertEqual(self.read(), before)

    @unittest.skipUnless(os.path.exists("/dev/full"), "needs /dev/full")
    def test_a_record_that_was_written_is_never_called_unchanged(self):
        self.lines([RULE])
        self.agents(RULE)
        env = {"PATH": os.environ.get("PATH", ""), "HOME": self.tmp, "PYTHONDONTWRITEBYTECODE": "1"}
        for unbuffered in ("", "1"):
            for args, held in ((("applied", short(RULE), "--file", "AGENTS.md", "--words", RULE), 1), (("again", short(RULE)), 0)):
                for both in (False, True):
                    with open("/dev/full", "w") as full:
                        done = subprocess.Popen([sys.executable, os.path.join(ROOT, "bin", "pwf"), "memory"] + list(args),
                                                cwd=self.project, env=dict(env, PYTHONUNBUFFERED=unbuffered), stdout=full,
                                                stderr=full if both else subprocess.PIPE)
                        err = (done.communicate()[1] or b"").decode("utf-8")
                    self.assertEqual(len(json.loads(self.read())["applied"]), held)
                    if both:  # nobody can be told; the exit code still does not say that nothing changed
                        self.assertNotIn(done.returncode, (0, 1, 2))
                        continue
                    self.assertEqual(done.returncode, 3, err)
                    self.assertIn("the record was written", err)
                    self.assertNotIn("nothing changed", err)
                    self.assertEqual(err.count("\n"), 1, err)

    def test_a_damaged_ledger_is_reported_and_kept(self):
        self.lines([RULE])
        self.agents(RULE)
        os.makedirs(self.carried)
        for text in CASES["damagedLedgers"]:
            with open(self.ledger, "w") as handle:
                handle.write(text)
            code, out, err = self.run_pwf()
            self.assertEqual((code, out), (1, "%s  not applied  %s\n" % (short(RULE), RULE)), text)
            self.assertIn("ledger.json", err)
            self.refused(self.apply(), "ledger.json", 1)
            self.refused(self.run_pwf("again", short(RULE)), "ledger.json", 1)
            self.assertEqual(self.read(), text)

    def test_a_ledger_over_the_limit_is_not_read(self):
        self.lines([RULE])
        self.agents(RULE)
        self.assertEqual(self.apply()[0], 0)
        text = self.read()
        with open(self.ledger, "w") as handle:
            handle.write(text.ljust(memory_engine.LIMIT))
        self.assertIn("  applied  ", self.run_pwf()[1])
        with open(self.ledger, "a") as handle:
            handle.write(" ")
        code, out, err = self.run_pwf()
        self.assertEqual((code, "  not applied  " in out), (1, True))
        self.assertIn("ledger.json is larger than", err)
        self.refused(self.apply(), "ledger.json is larger than", 1)

    def test_a_ledger_is_never_written_over_the_limit(self):
        self.lines([RULE])
        words = "yes " * (memory_engine.LIMIT // 8)
        self.agents(words)
        self.lines([RULE, "Another rule"])
        with open(os.devnull, "w") as quiet, mock.patch.multiple(sys, stdout=quiet, stderr=quiet):
            for line, code in ((RULE, 0), ("Another rule", 1)):
                self.assertEqual(memory_engine.run(["applied", short(line), "--file", "AGENTS.md", "--words", words,
                                                    "--project", self.project]), code)
        self.assertEqual(len(json.loads(self.read())["applied"]), 1)
        self.assertEqual(sorted(os.listdir(self.carried)), [".gitignore", "ledger.json"])

    def test_no_link_is_followed(self):
        self.lines([RULE])
        self.agents(RULE)
        other = os.path.join(self.tmp, "other")
        os.makedirs(other)
        os.symlink(other, self.carried)
        self.assertEqual(self.apply()[0], 1)
        self.assertEqual(os.listdir(other), [])
        os.unlink(self.carried)
        os.makedirs(self.carried)
        target = os.path.join(other, "target")
        with open(target, "w") as handle:
            json.dump({"version": 1, "applied": {}}, handle)
        os.symlink(target, self.ledger)
        self.assertEqual(self.apply()[0], 1)
        self.assertEqual(json.loads(self.read(target))["applied"], {})
        os.unlink(self.ledger)
        os.mkfifo(self.ledger)
        self.assertEqual(self.apply()[0], 1)
        shutil.move(self.folder, os.path.join(other, "workforce"))
        os.symlink(os.path.join(other, "workforce"), self.folder)
        os.unlink(self.ledger)
        self.assertEqual(self.apply()[0], 1)
        self.assertFalse(os.path.lexists(self.ledger))

    def test_a_linked_pi_folder(self):
        self.lines([RULE])
        self.agents(RULE)
        pi, other = os.path.join(self.project, ".pi"), os.path.join(self.tmp, "other")
        shutil.move(pi, other)
        os.symlink(other, pi)
        self.refused(self.apply(), ".pi is a link", 1)
        self.assertEqual(os.listdir(os.path.join(other, "workforce")), ["memory.json"])
        os.unlink(pi)
        shutil.move(other, pi)
        self.assertEqual(self.apply()[0], 0)
        shutil.move(pi, other)
        os.symlink(other, pi)
        code, out, err = self.run_pwf()
        self.assertEqual((code, out), (1, "%s  not applied  %s\n" % (short(RULE), RULE)))
        self.assertIn(".pi is a link", err)

    def test_another_first_write_makes_the_folder(self):
        self.lines([RULE])
        self.agents(RULE)
        real = os.makedirs

        def second(path, *args, **more):
            os.mkdir(path)  # the other process was faster
            return real(path, *args, **more)
        with mock.patch.object(memory_engine.os, "makedirs", second):
            known = memory_engine.change_ledger(self.project, [PLAIN["sha256"]], {"date": "2026-12-29", "file": "AGENTS.md", "words": RULE})
        self.assertEqual(list(known), [PLAIN["sha256"]])

    def test_four_first_writes_at_once(self):
        rules = ["Rule number %d" % n for n in range(8)]
        self.lines(rules)
        self.agents("\n".join(rules))
        for start in (0, 4):  # four at a time
            shutil.rmtree(self.carried, ignore_errors=True)
            running = [subprocess.Popen([sys.executable, os.path.join(ROOT, "bin", "pwf"), "memory", "applied", short(rule),
                                         "--file", "AGENTS.md", "--words", rule], cwd=self.project, stdout=subprocess.PIPE,
                                        env=dict(os.environ, HOME=self.tmp, PYTHONDONTWRITEBYTECODE="1"))
                       for rule in rules[start:start + 4]]
            for one in running:
                one.communicate()
                self.assertEqual(one.returncode, 0)
            self.assertEqual(len(json.loads(self.read())["applied"]), 4)

    def test_a_terminal_that_cannot_show_the_text(self):
        self.lines(["Gr\u00fc\u00dfe zuerst"])
        self.agents("Gr\u00fc\u00dfe zuerst")
        self.assertEqual(self.apply("Gr\u00fc\u00dfe zuerst", encoding="ascii")[:2],
                         (0, "%s  applied  Gr\\xfc\\xdfe zuerst\n" % short("Gr\u00fc\u00dfe zuerst")))

    def test_the_skill_uses_the_command(self):
        with open(os.path.join(ROOT, "pwf", "skills", "reconcile-memory", "SKILL.md"), encoding="utf-8") as handle:
            steps = re.split(r"\n(?=[0-9]\. )", handle.read())
        self.assertIn('"$PWF" memory\n', steps[1])
        self.assertIn("yes", steps[3])
        self.assertIn('"$PWF" memory applied <hash> --file AGENTS.md --words "<quoted words>"', steps[4])
        for code in (1, 2, 3):
            self.assertIn("Exit %d" % code, steps[4])
        self.assertIn("no longer sent", steps[5])


if __name__ == "__main__":
    unittest.main()
