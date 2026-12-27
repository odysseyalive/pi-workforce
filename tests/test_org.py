#!/usr/bin/env python3
"""Phase 4 org engine, skills/agents, and CLI audit tests."""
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
import workforce_install


class OrgCliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pwf-org-test-")
        self.root = Path(self.tmp.name)
        self.project = self.root / "project"
        self.env = dict(os.environ)
        self.env["HOME"] = str(self.root / "home")
        self.env["PI_CODING_AGENT_DIR"] = str(self.root / "agent")
        self.env["PI_OFFLINE"] = "1"

    def tearDown(self):
        self.tmp.cleanup()

    def setup_project(self):
        self.assertEqual(workforce_install.install(self.project), 0)

    def run_pwf(self, *args):
        return subprocess.run([str(PWF)] + list(args) + ["--project", str(self.project)],
                              env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False, timeout=15)

    def test_roster_chart_hire_and_shipped_handbooks(self):
        self.setup_project()
        agents = list((self.project / ".pi" / "agents").glob("*.md"))
        self.assertEqual(len(agents), 13)
        for path in agents:
            text = path.read_text(encoding="utf-8")
            for forbidden in ("\nmodel:", "\nthinking:", "\neffort:"):
                self.assertNotIn(forbidden, text)
        roster = self.run_pwf("roster", "--json")
        self.assertEqual(roster.returncode, 0, roster.stderr.decode())
        names = {row["name"] for row in json.loads(roster.stdout.decode())}
        self.assertTrue({"worker", "lead", "juror", "coder", "designer", "writer", "advisor"}.issubset(names))
        chart = self.run_pwf("org", "chart")
        self.assertEqual(chart.returncode, 0)
        self.assertIn("main", chart.stdout.decode())
        self.assertIn("worker", chart.stdout.decode())
        hired = self.run_pwf("hire", "--name", "demo-agent", "--description", "Demo handbook", "--tools", "read,bash", "--steps", "4")
        self.assertEqual(hired.returncode, 0, hired.stderr.decode())
        agent_file = self.project / ".pi" / "agents" / "demo-agent.md"
        self.assertTrue(agent_file.exists())
        self.assertNotIn("model:", agent_file.read_text(encoding="utf-8"))
        again = self.run_pwf("hire", "--name", "demo-agent", "--description", "Overwrite", "--tools", "read")
        self.assertNotEqual(again.returncode, 0)
        self.assertIn("Demo handbook", agent_file.read_text(encoding="utf-8"))
        bad = self.run_pwf("hire", "--name", "Bad Name", "--description", "x")
        self.assertNotEqual(bad.returncode, 0)
        skills = list((self.project / ".pi" / "skills").glob("*/SKILL.md"))
        self.assertEqual(len(skills), 28)
        for path in skills:
            text = path.read_text(encoding="utf-8")
            self.assertTrue(text.startswith("---\nname: "))
            self.assertIn("\ndescription: ", text)

    def test_issues_ledger_checksums_audit_companion_conform(self):
        self.setup_project()
        state = self.project / ".pi" / "workforce"
        (state / "issues").mkdir(parents=True, exist_ok=True)
        (state / "ledger").mkdir(parents=True, exist_ok=True)
        (state / "issues" / "index.json").write_text(json.dumps({"version": 1, "sessions": {"s1": {"issues": [
            {"id": "i1", "title": "Fixture", "sha256": "abc", "chars": 7, "state": "open",
             "askCount": 2, "openCount": 1, "updatedAt": "2026-12-26T00:00:00Z"}]}}}), encoding="utf-8")
        (state / "ledger" / "s1.jsonl").write_text(
            json.dumps({"version": 1, "kind": "input"}) + "\n" +
            json.dumps({"version": 1, "kind": "tool", "toolName": "read", "isError": False}) + "\n" +
            json.dumps({"version": 1, "kind": "tool", "toolName": "bash", "isError": True}) + "\n" +
            json.dumps({"version": 1, "kind": "gate"}) + "\n", encoding="utf-8")
        issues = self.run_pwf("issues")
        self.assertEqual(issues.returncode, 0)
        self.assertIn("s1/i1", issues.stdout.decode())
        ledger = self.run_pwf("ledger")
        data = json.loads(ledger.stdout.decode())
        self.assertEqual(data["records"], 4)
        self.assertEqual(data["toolErrors"], 1)
        self.assertEqual(data["gate"], 1)
        checksums = self.run_pwf("checksums", "--json")
        self.assertEqual(checksums.returncode, 0, checksums.stderr.decode())
        cdata = json.loads(checksums.stdout.decode())
        self.assertEqual(cdata["payloadFiles"], len(workforce_install.read_manifest()))
        self.assertEqual(cdata["installedVerify"], "PASS")
        audit = self.run_pwf("audit", "--json")
        self.assertEqual(audit.returncode, 0, audit.stderr.decode())
        adata = json.loads(audit.stdout.decode())
        self.assertGreater(adata["platform"]["pass"], 0)
        self.assertEqual(adata["conformance"], [])
        self.assertEqual(adata["issues"]["total"], 1)
        companion = self.run_pwf("companion")
        self.assertEqual(companion.returncode, 0, companion.stdout.decode())
        self.assertEqual(self.run_pwf("conform").returncode, 0)

    def test_stamp_and_ratchet(self):
        self.setup_project()
        stamp = self.run_pwf("stamp")
        self.assertEqual(stamp.returncode, 0, stamp.stderr.decode())
        stamp_path = self.project / ".pi" / "workforce" / "stamp.json"
        self.assertTrue(stamp_path.exists())
        second = self.run_pwf("stamp")
        self.assertNotEqual(second.returncode, 0)
        forced = self.run_pwf("stamp", "--force")
        self.assertEqual(forced.returncode, 0)
        ratchet = self.run_pwf("ratchet")
        self.assertEqual(ratchet.returncode, 0, ratchet.stderr.decode())
        self.assertIn("NO BASELINE", ratchet.stdout.decode())
        captured = self.run_pwf("ratchet", "--capture")
        self.assertEqual(captured.returncode, 0, captured.stderr.decode())
        baseline = self.project / ".pi" / "workforce" / "pass-baseline.md"
        self.assertTrue(baseline.exists())
        (self.project / ".pi" / "settings.json").write_text("{not json", encoding="utf-8")
        regressed = self.run_pwf("ratchet")
        self.assertNotEqual(regressed.returncode, 0)
        self.assertIn("REGRESSION", regressed.stdout.decode())

    def test_conform_fails_on_tampered_payload(self):
        self.setup_project()
        (self.project / ".pi" / "extensions" / "workforce" / "index.ts").write_text("tampered\n", encoding="utf-8")
        conform = self.run_pwf("conform")
        self.assertNotEqual(conform.returncode, 0)
        self.assertIn("verification failed", conform.stdout.decode())
        audit = self.run_pwf("audit")
        self.assertNotEqual(audit.returncode, 0)


if __name__ == "__main__":
    unittest.main()
