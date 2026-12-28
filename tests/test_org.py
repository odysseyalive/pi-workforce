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
        self.assertNotIn("\nwork:", agent_file.read_text(encoding="utf-8"))
        painter = self.run_pwf("hire", "--name", "painter", "--description", "Pages", "--work", "design")
        self.assertEqual(painter.returncode, 0, painter.stderr.decode())
        self.assertIn("\nwork: design\n---\n", (self.project / ".pi" / "agents" / "painter.md").read_text(encoding="utf-8"))
        self.assertNotEqual(self.run_pwf("hire", "--name", "poet", "--description", "x", "--work", "poetry").returncode, 0)
        skills = list((self.project / ".pi" / "skills").glob("*/SKILL.md"))
        self.assertEqual(len(skills), 30)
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

    def test_audit_and_conform_leave_converted_claude_files_alone_with_note(self):
        self.setup_project()
        (self.project / ".claude" / "skills" / "demo").mkdir(parents=True)
        (self.project / ".claude" / "skills" / "demo" / "SKILL.md").write_text("---\nname: demo\n---\n", encoding="utf-8")
        (self.project / "CLAUDE.md").write_text("# Legacy Claude notes\n", encoding="utf-8")
        audit = self.run_pwf("audit")
        self.assertEqual(audit.returncode, 0, audit.stderr.decode())
        self.assertIn("Claude files present, left alone", audit.stdout.decode())
        audit_json = self.run_pwf("audit", "--json")
        self.assertEqual(audit_json.returncode, 0, audit_json.stderr.decode())
        data = json.loads(audit_json.stdout.decode())
        self.assertEqual(data["conformance"], [])
        self.assertIn("Claude files present, left alone", data["notes"])
        conform = self.run_pwf("conform")
        self.assertEqual(conform.returncode, 0, conform.stderr.decode())
        self.assertIn("Claude files present, left alone", conform.stdout.decode())

    def test_audit_and_conform_fail_for_workforce_owned_claude_file_and_opencode(self):
        self.setup_project()
        owned = self.project / ".claude" / "owned.md"
        owned.parent.mkdir(parents=True, exist_ok=True)
        owned.write_text("written by workforce\n", encoding="utf-8")
        ownership = self.project / ".pi" / "workforce" / "installed.tsv"
        import hashlib
        digest = hashlib.sha256(owned.read_bytes()).hexdigest()
        ownership.write_text(ownership.read_text(encoding="utf-8")
                             + ".claude/owned.md\tbin/pwf\t%s\t0644\n" % digest, encoding="utf-8")
        audit = self.run_pwf("audit")
        self.assertNotEqual(audit.returncode, 0)
        self.assertIn("Workforce-owned file in Claude path", audit.stderr.decode())
        conform = self.run_pwf("conform")
        self.assertNotEqual(conform.returncode, 0)
        self.assertIn("Workforce-owned file in Claude path", conform.stdout.decode())
        # .opencode stays a forbidden failure while Claude files become a note.
        (self.project / ".opencode").mkdir()
        (self.project / ".claude").mkdir(exist_ok=True)
        audit_opencode = self.run_pwf("audit")
        self.assertNotEqual(audit_opencode.returncode, 0)
        self.assertIn("forbidden path present", audit_opencode.stderr.decode())
        self.assertIn(".opencode", audit_opencode.stderr.decode())

    def test_roster_without_chart_names_installed_launcher_path(self):
        self.setup_project()
        chart = self.project / ".pi" / "workforce" / "org-chart.md"
        if chart.exists():
            chart.unlink()
        roster = self.run_pwf("roster")
        self.assertEqual(roster.returncode, 2)
        err = roster.stderr.decode()
        self.assertIn("workforce/bin/pwf audit --execute", err)

    def test_audit_and_conform_use_user_install_when_project_has_none(self):
        self.project.mkdir()
        agent = Path(self.env["PI_CODING_AGENT_DIR"])
        self.assertEqual(workforce_install.install(agent, user=True), 0)
        installed_pwf = agent / "workforce" / "bin" / "pwf"

        audit = subprocess.run([str(installed_pwf), "audit", "--project", str(self.project)],
                               env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               check=False, timeout=15)
        self.assertEqual(audit.returncode, 0, audit.stdout.decode() + audit.stderr.decode())
        combined = audit.stdout.decode() + audit.stderr.decode()
        self.assertNotIn("verification failed", combined)
        checkout_audit = self.run_pwf("audit")
        self.assertEqual(checkout_audit.returncode, 0,
                         checkout_audit.stdout.decode() + checkout_audit.stderr.decode())

        conform = self.run_pwf("conform")
        self.assertEqual(conform.returncode, 0, conform.stdout.decode() + conform.stderr.decode())
        companion = self.run_pwf("companion")
        self.assertEqual(companion.returncode, 0,
                         companion.stdout.decode() + companion.stderr.decode())
        checksums = self.run_pwf("checksums", "--json")
        self.assertEqual(checksums.returncode, 0,
                         checksums.stdout.decode() + checksums.stderr.decode())
        self.assertEqual(json.loads(checksums.stdout.decode())["installedVerify"], "PASS")

        changed = agent / "extensions" / "workforce" / "index.ts"
        changed.write_text(changed.read_text(encoding="utf-8") + "\n// changed\n", encoding="utf-8")
        tampered = subprocess.run([str(installed_pwf), "audit", "--project", str(self.project)],
                                  env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  check=False, timeout=15)
        self.assertEqual(tampered.returncode, 1)
        text = tampered.stdout.decode() + tampered.stderr.decode()
        self.assertIn("installed payload verification failed", text)
        self.assertIn("extensions/workforce/index.ts", text)
        self.assertIn("sha256 differs", text)
        conform = self.run_pwf("conform")
        self.assertEqual(conform.returncode, 1)
        self.assertIn("extensions/workforce/index.ts", conform.stdout.decode())

    def test_audit_checkout_without_install_gives_note_not_failure(self):
        self.project.mkdir()
        audit = self.run_pwf("audit")
        self.assertEqual(audit.returncode, 0, audit.stdout.decode() + audit.stderr.decode())
        text = audit.stdout.decode() + audit.stderr.decode()
        self.assertNotIn("verification failed", text)
        self.assertIn("no installed payload to verify (checkout)", text)
        conform = self.run_pwf("conform")
        self.assertEqual(conform.returncode, 0, conform.stdout.decode() + conform.stderr.decode())
        self.assertIn("NOTE no installed payload to verify (checkout)", conform.stdout.decode())
        checksums = self.run_pwf("checksums", "--json")
        self.assertEqual(checksums.returncode, 0,
                         checksums.stdout.decode() + checksums.stderr.decode())
        self.assertEqual(json.loads(checksums.stdout.decode())["installedVerify"], "NONE")


if __name__ == "__main__":
    unittest.main()
