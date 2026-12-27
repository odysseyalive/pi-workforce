#!/usr/bin/env python3
"""Copy a bounded OpenCode audit slice into Pi, with native path/name substitutions."""
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT.parent / "opencode-workforce"
sys.path.insert(0, str(ROOT / "tools"))
import port_opencode

MODULES = [
    "apply.py", "canary.py", "chart.py", "checkrun.py", "census.py", "checksums.py",
    "cli.py", "companion.py", "conform.py", "dead_scripts.py", "design.py", "hire.py",
    "hooks.py", "ledger.py", "lint.py", "org.py", "org_chart.py", "org_sync.py",
    "passages.py", "probe.py", "ratchet.py", "release.py", "retire.py", "roster.py",
    "skill_match.py", "stamp.py", "survey.py", "verdicts.py",
]
TESTS = [
    "test_checkrun.py", "test_ledger_records.py", "test_passages.py",
    "test_ratchet.py", "test_skill_match.py", "test_org_chart.py", "test_org_release.py",
    "test_release_chain.py", "test_stamp.py", "test_audit_verdicts.py",
    "test_audit_lint.py", "test_audit_hire.py", "test_audit_survey.py",
    "test_audit_design.py", "test_audit_org.py", "test_audit_roster.py",
    "test_apply.py", "test_canary.py", "test_companion.py", "test_conform.py",
    "test_org_sync.py",
]


def rewrite(text):
    text = port_opencode.rewrite(text)
    text = text.replace("from owf.audit", "from audit")
    text = text.replace("from owf.bridge", "from bridge")
    text = text.replace("import owf.audit", "import audit")
    text = text.replace('("owf", "references"', '("pwf", "references"')
    text = text.replace('"owf.audit."', '"audit."')
    text = text.replace('python3 -m owf.audit.companion', 'python3 -m audit.companion')
    text = re.sub(r"\bOWF_([A-Z_]+)", r"PWF_\1", text)
    text = text.replace("sys.path.insert(0, ROOT)",
                        "sys.path.insert(0, ROOT)\nsys.path.insert(0, os.path.join(ROOT, \"pwf\"))")
    return text


def main():
    if not SOURCE.is_dir():
        raise SystemExit("missing source checkout: %s" % SOURCE)
    destination = ROOT / "pwf" / "audit"
    destination.mkdir(parents=True, exist_ok=True)
    init = destination / "__init__.py"
    if not init.exists():
        init.write_text('"""Pi Workforce audit mechanisms ported from OpenCode 0.6.0."""\n', encoding="utf-8")
    for name in MODULES:
        source = SOURCE / "owf" / "audit" / name
        target = destination / name
        if target.exists():
            print("kept existing port: %s" % target)
            continue
        target.write_text(rewrite(source.read_text(encoding="utf-8")), encoding="utf-8")
    for name in TESTS:
        source = SOURCE / "tests" / name
        target = ROOT / "tests" / name.replace("test_", "test_source_", 1)
        if target.exists():
            print("kept existing test: %s" % target)
            continue
        target.write_text(rewrite(source.read_text(encoding="utf-8")), encoding="utf-8")
    data_source = SOURCE / "owf" / "data" / "org-config.md"
    data_target = ROOT / "pwf" / "data" / "org-config.md"
    if not data_target.exists() and data_source.exists():
        data_target.write_text(rewrite(data_source.read_text(encoding="utf-8")), encoding="utf-8")
    print("ported %d audit modules and %d source-derived tests" % (len(MODULES), len(TESTS)))


if __name__ == "__main__":
    main()
