#!/usr/bin/env python3
"""Source-derived host command, lint/preflight, and owned-retirement tests."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
PWF = ROOT / "bin" / "pwf"
sys.path.insert(0, str(ROOT / "pwf" / "bin"))
import host_engine


def write(root, rel, text):
    path = Path(root) / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwf-host-test-")
        self.root = Path(self.tmp.name)
        self.project = self.root / "project"
        self.project.mkdir()
        self.env = dict(os.environ, HOME=str(self.root / "home"),
                        PI_CODING_AGENT_DIR=str(self.root / "agent"), PI_OFFLINE="1")

    def tearDown(self):
        self.tmp.cleanup()

    def pwf(self, *args):
        proc = subprocess.Popen([str(PWF)] + list(args) + ["--project", str(self.project)],
                                cwd=str(ROOT), env=self.env, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, universal_newlines=True)
        out, err = proc.communicate(timeout=30)
        return proc.returncode, out, err


class HostCommands(Base):
    def test_version_and_doctor_are_read_only(self):
        proc = subprocess.Popen([str(PWF), "version"], cwd=str(ROOT), env=self.env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                universal_newlines=True)
        out, err = proc.communicate(timeout=15)
        self.assertEqual(proc.returncode, 0, err)
        self.assertEqual(out.strip(), "pwf " + (ROOT / "VERSION").read_text().strip())
        before = set(self.project.rglob("*"))
        code, out, err = self.pwf("doctor")
        self.assertEqual(code, 0, err)
        for label in ("pwf", "host", "python", "model", "skill discovery roots",
                      "agent roots", "command roots", "duplicate skill IDs"):
            self.assertIn(label, out)
        self.assertEqual(before, set(self.project.rglob("*")))

    def test_flags_reads_pi_gate_records(self):
        write(self.project, ".pi/workforce/gate/s1.i1.jsonl", json.dumps({
            "version": 1, "timestamp": "2026-12-27T00:00:00Z", "issue": "i1",
            "action": "continue", "missing": ["hearing"],
            "counts": {"sight": {"successes": 2}, "hearing": {"successes": 0}}}) + "\n")
        code, out, err = self.pwf("flags")
        self.assertEqual(code, 0, err)
        self.assertIn("missing hearing", out)
        self.assertIn("hearing 0", out)
        code, out, _ = self.pwf("flags", "--json")
        self.assertEqual(json.loads(out)[0]["action"], "continue")

    def test_jury_last_prints_only_latest_turn(self):
        records = [
            {"record": "verdict", "at": "2026-12-27T00:00:00Z", "turn": 2,
             "seats": ["sight"], "verdict": {"ok": "yes", "reason": "earlier", "notes": "none"}},
            {"record": "verdict", "at": "2026-12-27T00:01:00Z", "turn": 3,
             "seats": ["hearing"], "verdict": {"ok": "no", "reason": "not read", "notes": "look again"}},
        ]
        write(self.project, ".pi/workforce/jury/s1.jsonl",
              "".join(json.dumps(record) + "\n" for record in records))
        code, out, err = self.pwf("jury", "--last")
        self.assertEqual(code, 0, err)
        self.assertIn("turn 3", out)
        self.assertIn("ok: no", out)
        self.assertIn("not read", out)
        self.assertNotIn("turn 2", out)
        code, out, _ = self.pwf("jury", "--last", "--json")
        self.assertEqual(len(json.loads(out)), 1)

    def test_hooks_walks_typescript_imports_and_names_orphans(self):
        write(self.project, "pwf/plugin/index.ts",
              'import { x } from "./direct.ts";\n'
              '// import "./orphan.ts";\n'
              'pi.on("tool_call", x);\n')
        write(self.project, "pwf/plugin/direct.ts",
              'export { y as x } from "./chained.ts";\n')
        write(self.project, "pwf/plugin/chained.ts", "export const y = 1;\n")
        write(self.project, "pwf/plugin/orphan.ts", "export const z = 1;\n")
        code, out, err = self.pwf("hooks", "--json")
        self.assertEqual(code, 0, err)
        data = json.loads(out)
        self.assertEqual(data[0]["events"], ["tool_call"])
        self.assertEqual(data[0]["modules"], ["chained.ts", "direct.ts"])
        self.assertEqual(data[0]["orphans"], ["orphan.ts"])
        code, out, _ = self.pwf("hooks")
        self.assertIn("ORPHAN", out)
        self.assertIn("tool_call", out)


class LintAndPreflight(Base):
    def agent(self, name="engineering", check="bash tests/run.sh"):
        return write(self.project, ".pi/agents/%s.md" % name, """---
name: %s
description: A generated role
tools: [read, bash]
steps: 5
spawn: false
readonly: false
---

## Verification

- Check: `%s` - expect exit 0.

## Guardrails

Stay scoped.
""" % (name, check))

    def test_lint_accepts_literal_check_and_writes_nothing(self):
        self.agent()
        write(self.project, "tests/run.sh", "#!/bin/sh\nexit 0\n")
        before = {path: sha(path) for path in self.project.rglob("*") if path.is_file()}
        code, out, err = self.pwf("lint")
        self.assertEqual(code, 0, err)
        self.assertIn("agents  1 checked", out)
        self.assertIn("lint: OK", out)
        after = {path: sha(path) for path in self.project.rglob("*") if path.is_file()}
        self.assertEqual(before, after)

    def test_lint_rejects_prose_missing_scripts_and_empty_none_found(self):
        self.agent(check="Review the output for quality")
        code, out, _ = self.pwf("lint")
        self.assertEqual(code, 1)
        self.assertIn("not on PATH: Review", out)
        self.agent(check="bash missing.sh")
        code, out, _ = self.pwf("lint")
        self.assertEqual(code, 1)
        self.assertIn("does not exist: missing.sh", out)
        path = self.project / ".pi" / "agents" / "engineering.md"
        text = path.read_text()
        path.write_text(text.replace("- Check: `bash missing.sh` - expect exit 0.",
                                    "Verification: none found"))
        code, out, _ = self.pwf("lint")
        self.assertEqual(code, 1)
        self.assertIn("without the reason", out)

    def test_preflight_checks_native_agent_shape_json_skills_and_chart(self):
        self.agent()
        write(self.project, ".pi/skills/demo/SKILL.md", "x\n")
        write(self.project, ".pi/settings.json", "{}\n")
        code, out, err = self.pwf("preflight")
        self.assertEqual(code, 0, out + err)
        write(self.project, ".pi/settings.json", "{not json\n")
        write(self.project, ".pi/skills/empty/.keep", "x\n")
        path = self.project / ".pi" / "agents" / "engineering.md"
        path.write_text(path.read_text().replace("tools: [read, bash]", "tools: read\nwork: poetry"))
        code, out, _ = self.pwf("preflight")
        self.assertEqual(code, 1)
        self.assertIn("not valid JSON", out)
        self.assertIn("inline list", out)
        self.assertIn("work must be coding, design or general", out)
        path.write_text(path.read_text().replace("work: poetry", "work: design"))
        self.assertNotIn("work must be", self.pwf("preflight")[1])
        self.assertIn("empty", out)


class Retire(Base):
    def setUp(self):
        Base.setUp(self)
        write(self.project, "tests/run.sh", "#!/bin/sh\nexit 0\n")
        for role in ("engineering", "quality"):
            code, out, err = self.pwf("hire", "--name", role, "--description", role,
                                      "--tools", "read,bash", "--check", "bash tests/run.sh")
            self.assertEqual(code, 0, out + err)
        self.agent = self.project / ".pi" / "agents" / "engineering.md"
        self.chart = self.project / ".pi" / "workforce" / "org-chart.md"

    def test_retire_removes_owned_agent_and_chart_row(self):
        code, out, err = self.pwf("retire", "engineering")
        self.assertEqual(code, 0, out + err)
        self.assertFalse(self.agent.exists())
        self.assertNotIn("| engineering |", self.chart.read_text())
        self.assertIn("| quality |", self.chart.read_text())

    def test_retire_dry_run_and_hand_edit_refusals_preserve_files(self):
        before = sha(self.agent)
        code, out, err = self.pwf("retire", "engineering", "--dry-run")
        self.assertEqual(code, 0, err)
        self.assertIn("would delete", out)
        self.assertEqual(before, sha(self.agent))
        self.agent.write_text(self.agent.read_text() + "\nhand edit\n")
        code, _, err = self.pwf("retire", "engineering")
        self.assertEqual(code, 1)
        self.assertIn("edited since", err)
        self.assertTrue(self.agent.exists())

    def test_retire_refuses_unowned_agent_and_unknown_role(self):
        record_path = self.project / ".pi" / "workforce" / "audit.json"
        record = json.loads(record_path.read_text())
        record["generated"].pop(".pi/agents/quality.md")
        record_path.write_text(json.dumps(record))
        code, _, err = self.pwf("retire", "quality")
        self.assertEqual(code, 1)
        self.assertIn("not owned", err)
        code, _, err = self.pwf("retire", "sales")
        self.assertEqual(code, 2)
        self.assertIn("not in the chart", err)


if __name__ == "__main__":
    unittest.main(verbosity=2)
