#!/usr/bin/env python3
"""Phase 5 legacy bridge tests using an explicit non-.claude fixture tree."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pwf" / "bin"))
import legacy_bridge


class LegacyBridgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwf-legacy-test-")
        self.root = Path(self.tmp.name)
        self.project = self.root / "project"
        self.project.mkdir()
        self.env = dict(os.environ)
        self.env["HOME"] = str(self.root / "home")
        self.env["PI_CODING_AGENT_DIR"] = str(self.root / "agent")

    def tearDown(self):
        self.tmp.cleanup()

    def test_missing_project_claude_is_noop_and_writes_no_claude_path(self):
        report = legacy_bridge.bridge(self.project, apply=True)
        self.assertFalse(report["dryRun"])
        self.assertEqual(report["skipped"][0]["reason"], "not present")
        self.assertFalse((self.project / ".claude").exists())
        self.assertFalse((self.project / "CLAUDE.md").exists())
        cli = subprocess.run([str(ROOT / "bin" / "pwf"), "legacy", "--project", str(self.project), "--apply"],
                             env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        self.assertEqual(cli.returncode, 0, cli.stderr.decode())
        self.assertTrue((self.project / ".pi" / "workforce" / "legacy-report.json").exists())
        self.assertFalse((self.project / ".claude").exists())
        self.assertFalse((self.project / "CLAUDE.md").exists())

    def test_convert_tree_strips_forbidden_fields_and_preserves_conflicts(self):
        source = self.project / "legacy-input"
        (source / "agents").mkdir(parents=True)
        (source / "skills" / "foo").mkdir(parents=True)
        (source / "commands").mkdir(parents=True)
        (source / "agents" / "reviewer.md").write_text(
            "---\nname: reviewer\ndescription: Legacy reviewer\ntools: [read]\nmodel: forbidden\nthinking: high\nhooks: bad\n---\nReview body.\n",
            encoding="utf-8")
        (source / "skills" / "foo" / "SKILL.md").write_text(
            "---\nname: foo\ndescription: Foo skill\nhooks: bad\nlicense: MIT\n---\nSkill body.\n", encoding="utf-8")
        (source / "commands" / "bar.md").write_text(
            "---\ndescription: Bar command\nmodel: forbidden\n---\nCommand body.\n", encoding="utf-8")
        (source / "CLAUDE.md").write_text("Legacy instructions\n", encoding="utf-8")
        (source / "settings.json").write_text(json.dumps({"permissions": {"allow": ["read"]}, "hooks": {"bad": 1}}), encoding="utf-8")
        report = legacy_bridge.convert_tree(self.project, source, apply=True)
        self.assertIn("reviewer", (self.project / ".pi" / "agents" / "reviewer.md").read_text(encoding="utf-8"))
        agent_text = (self.project / ".pi" / "agents" / "reviewer.md").read_text(encoding="utf-8")
        self.assertNotIn("model:", agent_text)
        self.assertNotIn("thinking:", agent_text)
        self.assertNotIn("hooks:", agent_text)
        self.assertIn("spawn: false", agent_text)
        skill_text = (self.project / ".pi" / "skills" / "foo" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("license: MIT", skill_text)
        self.assertNotIn("hooks:", skill_text)
        prompt_text = (self.project / ".pi" / "prompts" / "bar.md").read_text(encoding="utf-8")
        self.assertNotIn("model:", prompt_text)
        self.assertTrue((self.project / ".pi" / "workforce" / "legacy-instructions.md").exists())
        self.assertFalse((self.project / "CLAUDE.md").exists())
        self.assertEqual(report["manualReview"][0]["kind"], "settings")
        self.assertIn("Legacy instructions", (self.project / ".pi" / "workforce" / "legacy-instructions.md").read_text(encoding="utf-8"))
        # Source tree is untouched and existing target is never overwritten.
        before = (source / "agents" / "reviewer.md").read_text(encoding="utf-8")
        (self.project / ".pi" / "agents" / "reviewer.md").write_text("keep me\n", encoding="utf-8")
        second = legacy_bridge.convert_tree(self.project, source, apply=True)
        self.assertEqual((self.project / ".pi" / "agents" / "reviewer.md").read_text(encoding="utf-8"), "keep me\n")
        self.assertTrue(any(item["target"].endswith("reviewer.md") for item in second["conflicts"]))
        self.assertEqual(before, (source / "agents" / "reviewer.md").read_text(encoding="utf-8"))

    def test_symlink_source_is_skipped_without_following(self):
        source = self.project / "legacy-input"
        (source / "agents").mkdir(parents=True)
        outside = self.root / "outside.md"
        outside.write_text("SECRET_OUTSIDE\n", encoding="utf-8")
        link = source / "agents" / "linked.md"
        os.symlink(str(outside), str(link))
        self.assertFalse(legacy_bridge.safe_file(link, source))
        report = legacy_bridge.convert_tree(self.project, source, apply=True)
        self.assertTrue(any(item["kind"] == "agent" and "symlink" in item["reason"] for item in report["skipped"]))
        self.assertFalse((self.project / ".pi" / "agents" / "linked.md").exists())

    def test_dry_run_reports_without_writing_targets(self):
        source = self.project / "legacy-input"
        (source / "agents").mkdir(parents=True)
        (source / "agents" / "a.md").write_text("---\nname: a\ndescription: A\n---\nbody\n", encoding="utf-8")
        report = legacy_bridge.convert_tree(self.project, source, apply=False)
        self.assertTrue(report["dryRun"])
        self.assertEqual(len(report["converted"]), 1)
        self.assertFalse((self.project / ".pi").exists())


if __name__ == "__main__":
    unittest.main()
