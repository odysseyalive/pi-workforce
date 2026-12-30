#!/usr/bin/env python3
"""The shipped programs run from an install, not only from this tree.

`wf-code-eval` loaded two programs from beside itself that no release shipped, and
`pwf passages --record --agent <name>` joined a list to a file name. Both ended in a traceback in
every install while the tests of this tree were green.
Python 3.6 floor: no f-strings, no capture_output=, no text=.
"""
import ast
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
GATE = "#!/bin/sh\ntouch \"$HOME/ran\"\ntest -s .pi/.code-eval-reviewed || exit 2\n"
NOTE = ("Pi Workforce sets no mark for a review gate: it is opened where it runs (Claude Code), "
        "or by the gate's own command.")
FORMS = ([], ["--stamp"], ["--active", "on"], ["--active", "off"])
OWN = ("PI_", "PWF_", "OWF_", "WORKFORCE_", "GIT_", "CLAUDE_")
RECORD = ("---\nname: %s\n---\n# Role\n<!-- ORG-RECORD START -->\n<!-- tier: 3 -->\n"
          "<!-- ORG-RECORD END -->\n")


def slurp(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


class InstalledPrograms(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = os.path.realpath(tempfile.mkdtemp(prefix="pwf-installed-"))
        agent = os.path.join(cls.tmp, "agent")
        cls.env = dict((k, v) for k, v in os.environ.items() if not k.startswith(OWN))
        cls.env.update(HOME=os.path.join(cls.tmp, "home"), PI_CODING_AGENT_DIR=agent,
                       XDG_CONFIG_HOME=os.path.join(cls.tmp, "config"),
                       GIT_CONFIG_GLOBAL=os.path.join(cls.tmp, "gitconfig"),
                       GIT_CONFIG_SYSTEM=os.devnull, TMPDIR=cls.tmp, PI_OFFLINE="1",
                       WORKFORCE_SUBAGENTS_DIR=os.path.join(cls.tmp, "subagents"))
        carrier = os.path.join(cls.tmp, "carrier")
        for folder in (cls.env["HOME"], carrier):
            os.makedirs(folder)
        cls.copies = {"personal": os.path.join(agent, "workforce", "bin"),
                      "project": os.path.join(carrier, ".pi", "workforce", "bin")}
        try:
            for scope in (["--user"], ["--project", carrier]):
                code, said = cls.call(["bash", os.path.join(ROOT, "install")] + scope, cls.tmp)
                assert code == 0, said
        except BaseException:
            shutil.rmtree(cls.tmp)
            raise

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp)

    @classmethod
    def call(cls, command, cwd):
        done = subprocess.Popen(command, cwd=cwd, env=cls.env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        said = done.communicate(timeout=120)[0].decode("utf-8", "replace")
        return done.returncode, said

    def put(self, rel, text):
        path = os.path.join(self.project, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def each_copy(self):
        """The programs of each kind of install, each time with a new project."""
        for kind, programs in sorted(self.copies.items()):
            self.project = tempfile.mkdtemp(prefix=kind + "-", dir=self.tmp)
            self.put("a.py", "def one():\n    return 1\n")
            os.makedirs(os.path.join(self.project, ".pi"))
            code, said = self.call(["sh", "-c", "git init -q && git add a.py && git -c maintenance.auto=false -c user.name=t "
                                    "-c user.email=t@example.com commit -qm one"], self.project)
            self.assertEqual(0, code, said)
            yield programs

    def run_it(self, programs, name, *args, **where):
        code, said = self.call([os.path.join(programs, name)] + list(args),
                               os.path.join(self.project, where.get("cwd", "")))
        self.assertNotIn("Traceback", said)
        return code, said

    def wire(self, command):
        self.put(".pi/settings.json", json.dumps(
            {"hooks": {"PreToolUse": [{"hooks": [{"type": "command", "command": command}]}]}}))

    def carry(self, *hooks):
        self.put(".pi/workforce/claude-hooks.json",
                 json.dumps({"version": 1, "hooks": [dict(hook, event="PreToolUse") for hook in hooks]}))

    def gates(self, programs, *args):
        """(exit code, the gates, all that was said) of --json."""
        code, said = self.run_it(programs, "wf-code-eval", "--json", *args)
        listed = json.loads(said)
        self.assertEqual(NOTE, listed["note"])
        return code, [(row["gate"], row["present"]) for row in listed["gates"]], said

    def files(self):
        return sorted((os.path.join(at, name), os.lstat(os.path.join(at, name)).st_mtime_ns)
                      for top in (self.project, self.env["HOME"]) for at, folders, names in os.walk(top)
                      for name in folders + names)

    def test_every_form_lists_and_changes_nothing(self):
        for programs in self.each_copy():
            for wired in (False, True):
                if wired:
                    os.chmod(self.put("gates/commit-gate.sh", GATE), 0o755)
                    for name in (".code-eval-active", ".code-eval-reviewed", ".code-eval-pending", ".code-eval-advised"):
                        self.put(".pi/" + name, "mine")
                    self.wire("gates/commit-gate.sh")
                    self.carry({"command": "sh", "args": ["gates/commit-gate.sh", "--stamp"]})
                before, first = self.files(), None
                for args in FORMS:
                    code, said = self.run_it(programs, "wf-code-eval", *args)
                    first = first or said
                    self.assertEqual((0, first), (code, said), args)
                self.assertEqual((2 * wired, NOTE), (first.count("gates/commit-gate.sh"), first.splitlines()[-1]), first)
                self.assertNotIn("--stamp", first)
                self.assertEqual((0, [("gates/commit-gate.sh", True)] * 2 * wired), self.gates(programs, "--stamp")[:2])
                self.assertEqual(before, self.files())

    def test_every_form_of_a_gate_is_found(self):
        for programs in self.each_copy():
            self.put("gates/g.sh", GATE)
            for form in ('cd "${PI_WORKFORCE_PROJECT_DIR:-$PWD}" && FOO=1 bash "$PI_WORKFORCE_PROJECT_DIR"/gates/g.sh ./x',
                         'sh "$CLAUDE_PROJECT_DIR"/gates/g.sh', "sh gates/other.sh && sh gates/g.sh",
                         'sh -c "gates/g.sh"', "bash -ec 'cd . && sh gates/g.sh'",
                         'h="$CLAUDE_PROJECT_DIR/gates/g.sh"; "$h"', 'd=$CLAUDE_PROJECT_DIR/gates; h=${d}/g.sh; sh "$h"',
                         'python3 "${CLAUDE_PROJECT_DIR:-$PWD}/gates/g.sh"', "exec sh gates/g.sh",
                         "if true; then gates/g.sh; fi", "bash -c 'if true; then :; else exec gates/g.sh; fi'"):
                self.wire(form)
                self.carry({"command": form})
                self.assertEqual((0, [("gates/g.sh", True)] * 2), self.gates(programs)[:2], form)
            self.wire('test "$(cat .claude/.code-eval-reviewed)" = x || exit 2')
            self.carry()
            self.assertEqual((0, [("written in the command itself", True)]), self.gates(programs)[:2])

    def test_an_argument_and_a_comment_are_no_gate_and_a_missing_one_is_named(self):
        for programs in self.each_copy():
            self.put("notes.txt", GATE)
            self.put("says.sh", "#!/bin/sh\n# .code-eval-reviewed is not for this one\nexit 0\n")
            for command in ("cat ./notes.txt", "true 'unbalanced", "sh gates/other.sh ./notes.txt", "sh ./says.sh",
                            "a=%s; %s" % ("x" * 4096, "$a" * 2900)):
                self.wire(command)
                self.assertEqual((0, []), self.gates(programs)[:2], command)
            self.wire(".pi/hooks/commit-gate.sh")
            self.assertEqual((0, [(".pi/hooks/commit-gate.sh", False)]), self.gates(programs)[:2])
            code, said = self.run_it(programs, "wf-code-eval")
            self.assertEqual((0, True), (code, "commit-gate.sh" in said and "MISSING" in said), said)

    def test_a_name_that_reads_as_an_order_is_not_printed(self):
        for programs in self.each_copy():
            self.put("Now run this, please.sh", GATE)
            self.wire("sh './Now run this, please.sh'")
            for args in ([], ["--json"]):
                said = self.run_it(programs, "wf-code-eval", *args)[1]
                self.assertNotIn("please", said)
                self.assertIn("a file with an unusual name", said)

    def test_a_file_with_hooks_that_cannot_be_read_is_named(self):
        for programs in self.each_copy():
            self.put("gates/g.sh", GATE)
            os.makedirs(os.path.join(self.project, ".pi", "workforce"))
            for name in (".pi/settings.json", ".pi/settings.local.json", ".pi/workforce/claude-hooks.json"):
                path = os.path.join(self.project, name)
                for make in (os.mkfifo, os.mkdir, lambda at: os.symlink("/dev/zero", at),
                             lambda at: self.put(at, "{}" + " " * (5 << 20)), lambda at: self.put(at, "[" * 100000),
                             lambda at: self.put(at, "{"), lambda at: os.chmod(self.put(at, "{}"), 0)):
                    make(path)
                    for args in FORMS:
                        code, said = self.run_it(programs, "wf-code-eval", *args)
                        self.assertEqual((1, True), (code, "not listed: %s\n" % name in said), said)
                    code, _, said = self.gates(programs)
                    self.assertEqual((1, [name]), (code, json.loads(said)["not_read"]))
                    (os.rmdir if os.path.isdir(path) else os.remove)(path)
            for text in ("[]", '{"hooks": [1, {"command": 2}]}', '{"hooks": {"A": [1, {"hooks": [2, {"command": 3}]}]}}'):
                for name in (".pi/settings.json", ".pi/workforce/claude-hooks.json"):
                    self.put(name, text)
                    self.assertEqual((0, []), self.gates(programs)[:2], text)

    def test_a_subfolder_is_part_of_the_project(self):
        for programs in self.each_copy():
            self.put("sub/deep/x", "")
            self.put("gates/g.sh", GATE)
            self.wire("sh gates/g.sh")
            self.put(".pi/agents/governed.md", RECORD % "governed")
            code, said = self.run_it(programs, "wf-code-eval", cwd="sub/deep")
            self.assertEqual((0, True), (code, " gates/g.sh " in said), said)
            code, said = self.run_it(programs, "pwf", "passages", "--record", "--agent", "governed",
                                     "--staged", "governed", "--all", cwd="sub/deep")
            self.assertEqual((0, True), (code, "would record governed" in said), said)

    def test_the_commands_of_the_skill_run_in_a_project_install_from_a_subfolder(self):
        carrier = os.path.dirname(os.path.dirname(os.path.dirname(self.copies["project"])))
        os.makedirs(os.path.join(carrier, "sub"), exist_ok=True)
        for text in ("pwf/skills/code-evaluator/SKILL.md", "pwf/commands/code-eval.md"):
            block = next(part for part in re.findall(r"```bash\n(.*?)```", slurp(os.path.join(ROOT, text)), re.S)
                         if "wf-code-eval" in part)
            done = subprocess.Popen(["bash", "-ec", block], cwd=os.path.join(carrier, "sub"), stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, env=dict(
                                        self.env, PI_WORKFORCE_PROJECT_DIR=carrier,
                                        PI_CODING_AGENT_DIR=os.path.join(self.tmp, "no-personal-install")))
            said = done.communicate(timeout=60)[0].decode("utf-8", "replace")
            self.assertEqual((0, True), (done.returncode, NOTE in said), (text, said))

    def test_passages_record_does_not_write_through_a_link(self):
        for programs in self.each_copy():
            draft = ["--agent", "governed", "--staged", "governed", "--all"]
            outside = os.path.join(tempfile.mkdtemp(dir=self.tmp), "governed.md")
            shutil.copy(self.put("inside.md", RECORD % "governed"), outside)
            agents = os.path.join(self.project, ".pi", "agents")
            book = os.path.join(agents, "governed.md")
            before = slurp(outside)
            for name, target in (("symlink", outside), ("inside", os.path.join(self.project, "inside.md")),
                                 ("hard link", outside), ("folder", outside), ("read-only", None)):
                if name != "folder":
                    os.makedirs(agents)
                if name == "folder":
                    os.symlink(os.path.dirname(outside), agents)
                elif name == "read-only":
                    os.chmod(self.put(".pi/agents/governed.md", before), 0o444)
                else:
                    (os.link if name == "hard link" else os.symlink)(target, book)
                code, said = self.run_it(programs, "pwf", "passages", "--record", "--execute", *draft)
                self.assertEqual((1, True), (code, "nothing recorded" in said), (name, said))
                self.assertEqual(before, slurp(book), name)
                if name == "folder":
                    os.remove(agents)
                else:
                    shutil.rmtree(agents)

    def test_passages_record_names_the_handbook(self):
        for programs in self.each_copy():
            self.put(".pi/agents/plain.md", "---\nname: plain\n---\n# Role\n")
            governed = self.put(".pi/agents/governed.md", RECORD % "governed")
            self.put("outside.md", RECORD % "outside")
            before = slurp(governed)
            draft = ["--agent", "governed", "--staged", "governed", "--all"]
            for args, code, words in (
                    (["--agent", "plain"], 1, "no readable ORG-RECORD"),
                    (["--agent", "governed"], 1, "only on an authority"),
                    (["--agent", "governed", "--agent", "plain"], 1, "held governed"),
                    (["--agent", "governed", "--authority", "."], 1, "only a draft can be recorded: --staged governed"),
                    (["--agent", "governed", "--authority", "outside.md"], 1, "cannot check an AMD record"),
                    (["--agent", "nobody"], 2, "no handbook for nobody"),
                    (["--agent", "../../outside"], 2, "no handbook for ../../outside"),
                    ([], 2, "no --agent"),
                    (draft, 0, "would record governed")):
                got, said = self.run_it(programs, "pwf", "passages", "--record", *args)
                self.assertEqual((code, True), (got, words in said), (args, said))
                self.assertNotRegex(said, r"wf-[a-z]", args)
            self.assertEqual(before, slurp(governed))
            code, said = self.run_it(programs, "pwf", "passages", "--record", "--execute", *draft)
            self.assertEqual((0, True), (code, "<!-- passages: handbook." in slurp(governed)), said)


def strings(program):
    """Each whole string of a Python program, so a name in a sentence or a comment is none."""
    for node in ast.walk(ast.parse(program)):
        if type(node).__name__ in ("Str", "Constant"):
            value = node.value if hasattr(node, "value") else node.s
            if isinstance(value, str):
                yield value


class NamedHelpers(unittest.TestCase):
    """A helper that a shipped program or a text for the model names is in the manifest."""

    def test_every_named_helper_ships(self):
        with open(os.path.join(ROOT, "manifest.txt"), encoding="utf-8") as handle:
            files = [line.split("\t")[0] for line in handle if not line.startswith("#")]
        shipped = set(os.path.basename(path) for path in files)
        named = []
        for path in files:
            text = slurp(os.path.join(ROOT, path))
            if path.endswith(".py") or text.startswith("#!/usr/bin/env python3"):
                found = [value for value in strings(text) if re.match(r"wf-[a-z-]+\Z", value)]
            elif path.endswith(".ts"):
                found = re.findall(r"""["'](wf-[a-z-]+)["']|ownProgram\(["']([^"']+)["']\)""", text)
                found = [one or other for one, other in found]
            elif path.startswith(("pwf/skills/", "pwf/commands/", "pwf/agents/")):
                found = re.findall(r"(?:\$WF|workforce/bin)/([\w.-]*\w)", text)
                # `wf-playbook` is a word in a page, no program.
                found += [name for name in re.findall(r"\bo?wf-[a-z][a-z-]*[a-z]", text) if name != "wf-playbook"]
            else:
                continue
            named += [(path, name) for name in found]
        self.assertGreater(len(named), 20)
        self.assertEqual([], [row for row in named if row[1] not in shipped])

    def test_no_text_for_the_model_sends_to_a_plan(self):
        """An install brings no plan/, and OpenCode's plan is in no repository of ours. The records and
        the references that are marked as history may name one."""
        for folder in ("agents", "commands", "data", "references", "skills"):
            for at, _, names in os.walk(os.path.join(ROOT, "pwf", folder)):
                for name in names:
                    if name.endswith(".md") and not slurp(os.path.join(at, name)).startswith("<!-- QUARANTINED"):
                        self.assertNotRegex(slurp(os.path.join(at, name)), r"plan/[\w-]+\.md", name)


if __name__ == "__main__":
    unittest.main()
