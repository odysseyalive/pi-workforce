#!/usr/bin/env python3
"""Payload parity: the OpenCode skills, commands, references, and helpers are shipped."""
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "pwf" / "bin"))
import workforce_install

SKILLS = [
    "app-demo", "blueprint", "build-as-you-go", "code-evaluator", "decompile",
    "handoff", "notebooklm-prep", "reconcile-memory", "records-code-map",
    "security-evaluator", "shared-artifact", "text-eval", "timezone", "ui-design",
    "working-files",
]
COMMANDS = [
    "app-demo", "blueprint", "build-as-you-go", "code-eval", "decompile", "handoff",
    "notebooklm-prep", "reconcile-memory", "records-code-map",
    "security-evaluator", "shared-artifact", "text-eval", "timezone", "ui-design",
    "workforce", "working-files", "wrap",
]
REFERENCES = [
    "cost", "enforcement", "evaluators", "handbook", "juror-prompt", "senses",
    "verification", "work-list",
]


class PayloadParityTests(unittest.TestCase):
    def test_all_source_skills_commands_and_references_exist(self):
        for name in SKILLS:
            self.assertTrue((ROOT / "pwf" / "skills" / name / "SKILL.md").is_file(), name)
        for name in COMMANDS:
            self.assertTrue((ROOT / "pwf" / "commands" / (name + ".md")).is_file(), name)
        for name in REFERENCES:
            self.assertTrue((ROOT / "pwf" / "references" / (name + ".md")).is_file(), name)
        for helper in ("wf-code-eval", "wf-map"):
            self.assertTrue((ROOT / "pwf" / "bin" / helper).is_file(), helper)
        self.assertTrue((ROOT / "pwf" / "skills" / "text-eval" / "bin" / "wf-text-scan").is_file())
        self.assertTrue((ROOT / "pwf" / "skills" / "decompile" / "bin" / "wf-decompile-id").is_file())
        self.assertTrue((ROOT / "pwf" / "skills" / "code-evaluator" / "references" / "guards.md").is_file())

    def test_the_port_tool_keeps_our_list_of_review_gates(self):
        """Run in a copy, with a source whose every text says that it is the source's."""
        import os, shutil, subprocess
        ours = ["bin/wf-code-eval", "commands/code-eval.md", "skills/code-evaluator/SKILL.md"]
        with tempfile.TemporaryDirectory(prefix="pwf-port-") as tmp:
            here, source = Path(tmp) / "here", Path(tmp) / "home" / "lab" / "opencode-workforce" / "owf"
            shutil.copytree(str(ROOT / "pwf"), str(here / "pwf"))
            shutil.copytree(str(ROOT / "pwf"), str(source))
            (here / "tools").mkdir()
            shutil.copy(str(ROOT / "tools" / "port_opencode.py"), str(here / "tools"))
            (source / "commands" / "workforce.md").rename(source / "commands" / "owf.md")
            (source / "bin" / "wf-memory").write_text("", encoding="utf-8")
            theirs = ours + ["bin/wf-map", "commands/wrap.md", "skills/code-evaluator/references/guards.md"]
            for name in theirs:
                (source / name).write_text("theirs\n", encoding="utf-8")
            done = subprocess.Popen([sys.executable, str(here / "tools" / "port_opencode.py")],
                                    env=dict(os.environ, HOME=str(Path(tmp) / "home")), stdout=subprocess.PIPE)
            self.assertIn(b"kept ours: bin/wf-code-eval", done.communicate()[0])
            self.assertEqual(0, done.returncode)
            for name in theirs:
                kept = (here / "pwf" / name).read_bytes()
                self.assertEqual((ROOT / "pwf" / name).read_bytes() if name in ours else b"theirs\n", kept, name)
            self.assertTrue(os.access(str(here / "pwf" / "bin" / "wf-code-eval"), os.X_OK))

    def test_source_skill_procedures_and_row_splitting_are_carried(self):
        handoff = (ROOT / "pwf" / "skills" / "handoff" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("## Pick up", handoff)
        self.assertIn("Never one summary row", handoff)
        self.assertIn("one entry per separate thing", handoff)
        blueprint = (ROOT / "pwf" / "skills" / "blueprint" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("current stage's open items", blueprint)
        self.assertIn("One row per open item", blueprint)
        for skill in ("handoff", "blueprint", "working-files"):
            text = (ROOT / "pwf" / "skills" / skill / "SKILL.md").read_text(encoding="utf-8")
            self.assertIn("../../references/work-list.md", text, skill)
        work_list = (ROOT / "pwf" / "references" / "work-list.md").read_text(encoding="utf-8")
        self.assertIn(".pi/workforce/asks/", work_list)
        self.assertIn("never one row for the block", work_list)

    def test_frontmatter_descriptions_have_no_nested_mapping_colon(self):
        paths = list((ROOT / "pwf" / "commands").glob("*.md"))
        paths += list((ROOT / "pwf" / "skills").glob("*/SKILL.md"))
        for path in paths:
            text = path.read_text(encoding="utf-8")
            head = text.split("\n---\n", 1)[0]
            for line in head.splitlines():
                if not line.startswith("description:"):
                    continue
                value = line.split(":", 1)[1].strip()
                if value[:1] not in ("'", '"'):
                    self.assertNotIn(": ", value, "%s has an unquoted colon in description" % path)

    def test_none_of_the_payload_selects_a_model_or_effort(self):
        for path in list((ROOT / "pwf" / "agents").glob("*.md")) + [
                ROOT / "pwf" / "skills" / name / "SKILL.md" for name in SKILLS]:
            head = path.read_text(encoding="utf-8").split("\n---\n", 1)[0]
            for field in ("model:", "thinking:", "effort:"):
                self.assertNotIn(field, head, "%s selects %s" % (path, field))

    def test_install_ships_the_prompts_and_skills(self):
        with tempfile.TemporaryDirectory(prefix="pwf-payload-") as tmp:
            root = Path(tmp)
            self.assertEqual(workforce_install.install(root / "project"), 0)
            prompts = list((root / "project" / ".pi" / "prompts").glob("*.md"))
            self.assertEqual(len(prompts), len(COMMANDS))
            skills = list((root / "project" / ".pi" / "skills").glob("*/SKILL.md"))
            self.assertEqual(len(skills), 30)
            self.assertTrue((root / "project" / ".pi" / "prompts" / "wrap.md").is_file())
            self.assertTrue((root / "project" / ".pi" / "prompts" / "code-eval.md").is_file())
            self.assertTrue((root / "project" / ".pi" / "skills" / "text-eval" / "references" / "text-tells.md").is_file())
            self.assertTrue((root / "project" / ".pi" / "skills" / "convert-claude" / "SKILL.md").is_file())

    def test_convert_claude_skill_is_shipped_in_manifest_and_docs(self):
        skill = ROOT / "pwf" / "skills" / "convert-claude" / "SKILL.md"
        self.assertTrue(skill.is_file())
        text = skill.read_text(encoding="utf-8")
        self.assertTrue(text.startswith("---\nname: convert-claude\ndescription: "))
        frontmatter = text.split("\n---\n", 1)[0]
        description = [line for line in frontmatter.splitlines()
                       if line.startswith("description:")][0]
        self.assertIn("convert this Claude project to Pi", description)
        manifest = dict(workforce_install.read_manifest())
        self.assertEqual(manifest.get("pwf/skills/convert-claude/SKILL.md"), 0o644)
        body = text.split("\n---\n", 1)[1]
        for needle in (
                "convert --project", "--text", "--apply", "--accept-agents-md",
                "--accept-org-chart", "--accept-model-rows", "--copy-handoff NAME", "--undo",
                "plain words", "secrets", "hooks and deny rules", "open handoffs",
                "never writes or edits", "CLAUDE.md", "org chart", "## Roles",
                "keeps working unchanged", "loads in Pi", "path named"):
            self.assertIn(needle, body, needle)
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        commands = (ROOT / "COMMANDS.md").read_text(encoding="utf-8")
        for name, doc in (("README.md", readme), ("COMMANDS.md", commands)):
            lowered = doc.lower()
            for needle in (
                    "convert --project", "/workforce/bin/pwf", "--apply", "--accept-agents-md",
                    "--accept-org-chart", "--accept-model-rows", "--copy-handoff", "--undo",
                    "/skill:convert-claude", "secrets", "never printed",
                    "not enforced", "source", "proposed from", "converted agents"):
                self.assertIn(needle, lowered, "%s missing %r" % (name, needle))
        self.assertIn("plain words", readme)
        self.assertIn("plain words", commands)

    def test_model_mode_skill_and_data_map_are_shipped(self):
        skill = (ROOT / "pwf" / "skills" / "model-mode" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("Switch the agents to Anthropic models, back to one model, or show which models my agents use.", skill)
        self.assertNotIn("model:", skill.split("\n---\n", 1)[0])
        self.assertIn("model_mode", skill)
        self.assertIn("action", skill)
        self.assertIn("scope", skill)
        self.assertIn("Billing: with a Claude subscription login", skill)
        self.assertNotIn("Disable this warning", skill)
        data = json.loads((ROOT / "pwf" / "data" / "agent-models.json").read_text(encoding="utf-8"))
        self.assertEqual(data["defaultMode"], "single")
        self.assertEqual(data["provider"], "anthropic")
        self.assertEqual(data["agents"]["code-design-advisor"], {"model": "claude-opus-5-6", "thinking": "high"})
        self.assertEqual(data["agents"]["deadcode-gardener"], {"model": "claude-opus-5-6", "thinking": "high"})
        self.assertEqual(data["agents"]["juror"], {"model": "session", "thinking": "session"})

    def test_thresholds_and_task_kinds_carry_the_source_tables(self):
        thresholds = json.loads((ROOT / "pwf" / "data" / "thresholds.json").read_text(encoding="utf-8"))
        self.assertEqual(thresholds["samples"]["blind"], 20)
        self.assertEqual(thresholds["samples"]["audit"], 5)
        self.assertTrue(thresholds["jury"]["enabled"])
        kinds = json.loads((ROOT / "pwf" / "data" / "task-kinds.json").read_text(encoding="utf-8"))
        names = [row["name"] for row in kinds["kinds"]]
        self.assertEqual(names, ["history", "world", "behaviour", "judgment", "existence", "incident", "work"])
        self.assertEqual(kinds["jury_only"], ["work"])


if __name__ == "__main__":
    unittest.main()
