#!/usr/bin/env python3
"""Recorded live e2e-proof-mcp browser proof and its platform fact."""
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


class BrowserProofEvidence(unittest.TestCase):
    def test_live_mcp_proof_is_recorded(self):
        proof = json.loads((ROOT / "tests" / "e2e" / "evidence" / "browser-proof" / "result.json")
                           .read_text(encoding="utf-8"))
        self.assertEqual("PASS", proof["status"])
        self.assertEqual("P11.BROWSER", proof["factId"])
        self.assertEqual("E2E_PROOF_MCP_BROWSER_OK",
                         proof["observations"]["evaluate"].strip())
        self.assertIn("mcp__e2e_proof_mcp__browser_navigate", proof["tools"])
        self.assertTrue(proof["evaluator"]["ok"])
        self.assertTrue((ROOT / proof["fixture"]).is_file())

    def test_platform_names_the_measured_browser_fact(self):
        platform = (ROOT / "pwf" / "platform.md").read_text(encoding="utf-8")
        self.assertIn("`P11.BROWSER` | **PASS**", platform)
        self.assertIn("tests/e2e/evidence/browser-proof/result.json", platform)


if __name__ == "__main__":
    unittest.main()
