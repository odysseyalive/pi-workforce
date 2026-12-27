#!/usr/bin/env python3
"""Provenance/census audit for Pi Workforce (Python 3.6+ stdlib)."""
from __future__ import print_function

import argparse
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
FORBIDDEN = (".claude", ".opencode", "CLAUDE.md")


def count_platform():
    path = ROOT / "pwf" / "platform.md"
    text = path.read_text(encoding="utf-8") if path.exists() else ""
    facts = re.findall(r"^\| `(P[^`]+)` \| \*\*(PASS|FAIL|UNAVAILABLE)\*\*", text, re.M)
    docs = re.findall(r"^\| `(D[^`]+)` \|", text, re.M)
    return {"measured": len(facts), "pass": sum(1 for _, status in facts if status == "PASS"),
            "fail": sum(1 for _, status in facts if status == "FAIL"),
            "unavailable": sum(1 for _, status in facts if status == "UNAVAILABLE"),
            "documented": len(docs)}


def count_provenance():
    path = ROOT / "pwf" / "provenance.md"
    rows = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.startswith("|"):
                continue
            cells = [cell.strip() for cell in line.strip("|").split("|")]
            if len(cells) >= 4 and cells[0] not in ("Mechanism", "---") and not set(cells[0]) <= {"-"}:
                rows.append(cells)
    carried = partial = open_rows = not_applicable = 0
    for row in rows:
        text = " ".join(row).lower()
        if "not-applicable" in text or "not applicable" in text:
            not_applicable += 1
        elif "partial" in text:
            partial += 1
        elif "open" in row[0].lower() and "phase" in text:
            open_rows += 1
        else:
            carried += 1
    return {"total": len(rows), "carried": carried, "partial": partial,
            "open": open_rows, "notApplicable": not_applicable}


def manifest_files():
    path = ROOT / "manifest.txt"
    rows = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                rows.append(line.split("\t", 1)[0])
    return rows


def forbidden_in(path):
    found = []
    if not path.exists():
        return found
    for name in FORBIDDEN:
        candidate = path / name
        if candidate.exists() or candidate.is_symlink():
            found.append(str(candidate))
    return found


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", help="Optional project to check for forbidden layout paths")
    args = parser.parse_args()
    payload = manifest_files()
    agents = list((ROOT / "pwf" / "agents").glob("*.md"))
    skills = list((ROOT / "pwf" / "skills").glob("*/SKILL.md"))
    invalid_agents = []
    for path in agents:
        text = path.read_text(encoding="utf-8")
        for field in ("model:", "thinking:", "effort:"):
            if re.search(r"(?m)^%s" % re.escape(field), text[:1000]):
                invalid_agents.append("%s:%s" % (path.name, field.rstrip(":")))
    forbidden = forbidden_in(ROOT)
    if args.project:
        forbidden += forbidden_in(Path(args.project).resolve())
    report = {
        "manifestFiles": len(payload),
        "payload": {
            "agents": len(agents), "skills": len(skills),
            "invalidAgents": invalid_agents,
            "references": len(list((ROOT / "pwf" / "references").glob("*.md"))),
            "data": len(list((ROOT / "pwf" / "data").glob("*"))),
        },
        "platform": count_platform(),
        "provenance": count_provenance(),
        "forbiddenPaths": forbidden,
        "ok": not invalid_agents and not forbidden and len(payload) > 0,
    }
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
