#!/usr/bin/env python3
"""Pi Workforce Phase 4 org/audit/checksum CLI engine (Python 3.6+ stdlib)."""
from __future__ import print_function

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
PACKAGE_ROOT = str(Path(__file__).resolve().parents[1])
if PACKAGE_ROOT not in sys.path:
    sys.path.insert(0, PACKAGE_ROOT)
import workforce_install
from audit import agent_dir, LinkedFolder, pwf_command as pwf_cmd, refuse_linked_folders

ROOT = workforce_install.ROOT
PAYLOAD = workforce_install.PAYLOAD


def digest(path):
    value = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for block in iter(lambda: handle.read(65536), b""):
            value.update(block)
    return value.hexdigest()


def atomic_write(project, path, text):
    path = Path(path)
    refuse_linked_folders(project, path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".%s." % path.name, dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, str(path))
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def parse_agent(path):
    text = Path(path).read_text(encoding="utf-8")
    match = re.match(r"^---\s*\n([\s\S]*?)\n---\s*\n?", text)
    fields = {}
    if match:
        for line in match.group(1).splitlines():
            row = re.match(r"^([A-Za-z][A-Za-z0-9_-]*):\s*(.*?)\s*$", line)
            if row:
                fields[row.group(1)] = row.group(2)
    return {"file": Path(path).name, "name": fields.get("name"), "description": fields.get("description", ""),
            "tools": fields.get("tools", ""), "steps": fields.get("steps"),
            "spawn": fields.get("spawn"), "readonly": fields.get("readonly"),
            "forbidden": [key for key in ("model", "thinking", "effort") if key in fields]}


def agent_dirs(project):
    dirs = [project / ".pi" / "agents"]
    if os.environ.get("PI_CODING_AGENT_DIR"):
        dirs.append(Path(agent_dir()) / "workforce" / "agents")
    return dirs


def roster(project):
    agents = []
    for directory in agent_dirs(project):
        if directory.is_dir():
            for path in sorted(directory.glob("*.md")):
                agents.append(parse_agent(path))
    return agents


def cmd_roster(args):
    project = Path(args.project).resolve()
    agents = roster(project)
    if args.json:
        print(json.dumps(agents, indent=2, sort_keys=True))
    else:
        if not agents:
            print("No agent handbooks found.")
        for agent in agents:
            print("%s\t%s\ttools=%s\tsteps=%s\tspawn=%s\treadonly=%s" % (
                agent["name"], agent["description"], agent["tools"], agent["steps"],
                agent["spawn"], agent["readonly"]))
    bad = [agent for agent in agents if agent["forbidden"]]
    if bad:
        for agent in bad:
            print("INVALID %s names forbidden field(s): %s" % (agent["file"], ",".join(agent["forbidden"])), file=sys.stderr)
        return 1
    return 0


def cmd_org(args):
    project = Path(args.project).resolve()
    agents = roster(project)
    if args.action == "chart":
        if (project / CHART_REL).exists():
            print((project / CHART_REL).read_text(encoding="utf-8"), end="")
            return 0
        print("main")
        for agent in agents:
            name = agent["name"] or agent["file"]
            parent = "lead" if name in ("worker", "coder", "designer", "writer", "tester") else "main"
            print("  %s -> %s" % (parent, name))
        print("  main -> juror, advisor (read-only review)")
        return 0
    recorded = chart_roles(project)
    if recorded is None:
        return cmd_roster(argparse.Namespace(project=str(project), json=args.json))
    actual = sorted(agent["name"] for agent in agents if agent["name"])
    missing = sorted(set(recorded) - set(actual))
    uncharted = sorted(set(actual) - set(recorded))
    report = {"chart": recorded, "agents": actual, "missingAgents": missing, "uncharted": uncharted}
    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
    else:
        print("org: %d chart role(s), %d agent file(s)" % (len(recorded), len(actual)))
        for name in missing:
            print("  MISSING AGENT %s" % name)
        for name in uncharted:
            print("  UNCHARTED     %s" % name)
        if not missing and not uncharted:
            print("org: OK")
    return 1 if missing or uncharted else 0


def read_index(project):
    path = project / ".pi" / "workforce" / "issues" / "index.json"
    if not path.exists():
        return {"version": 1, "sessions": {}}
    return json.loads(path.read_text(encoding="utf-8"))


def cmd_issues(args):
    project = Path(args.project).resolve()
    index = read_index(project)
    rows = []
    for session, value in sorted(index.get("sessions", {}).items()):
        for issue in value.get("issues", []):
            rows.append({"session": session, **issue})
    if args.json:
        print(json.dumps(rows, indent=2, sort_keys=True))
    else:
        if not rows:
            print("No issues recorded.")
        for row in rows:
            print("%s/%s\t%s\t%s\topen=%s/%s\t%s" % (
                row["session"], row["id"], row.get("state"), row.get("title"),
                row.get("openCount", 0), row.get("askCount", 0), row.get("sha256", "")[:12]))
    return 0


def cmd_ledger(args):
    project = Path(args.project).resolve()
    directory = project / ".pi" / "workforce" / "ledger"
    summary = {"records": 0, "byKind": {}, "tools": {}, "toolErrors": 0, "gate": 0}
    for path in sorted(directory.glob("*.jsonl")) if directory.is_dir() else []:
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line:
                continue
            record = json.loads(line)
            summary["records"] += 1
            kind = record.get("kind", "?")
            summary["byKind"][kind] = summary["byKind"].get(kind, 0) + 1
            if kind == "tool":
                name = record.get("toolName", "?")
                summary["tools"][name] = summary["tools"].get(name, 0) + 1
                if record.get("isError"):
                    summary["toolErrors"] += 1
            if kind == "gate":
                summary["gate"] += 1
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0


def payload_hashes():
    rows = []
    for source, mode in workforce_install.read_manifest():
        path = workforce_install.payload_file(source)
        rows.append({"source": source, "mode": "%04o" % mode, "sha256": digest(path) if path.exists() else None})
    return rows


def cmd_checksums(args):
    project = Path(args.project).resolve()
    rows = payload_hashes()
    result = {"payload": rows, "payloadFiles": len(rows), "payloadHash": hashlib.sha256(
        "".join(row["sha256"] or "" for row in rows).encode("utf-8")).hexdigest()}
    root, user, kind = workforce_install.active_install(project)
    problems = []
    if kind == "checkout":
        result["installedVerify"] = "NONE"
    else:
        try:
            problems = workforce_install.verify_failures(root, user=user)
        except workforce_install.InstallError as error:
            problems = [str(error)]
        result["installedVerify"] = "PASS" if not problems else "FAIL"
        result["installedScope"] = kind
        if problems:
            result["installedProblems"] = problems
    if args.json:
        print(json.dumps(result, indent=2, sort_keys=True))
    else:
        for row in rows:
            print("%s  %s" % (row["sha256"], row["source"]))
        for problem in problems:
            print("FAIL %s" % problem)
        print("installedVerify=%s" % result["installedVerify"])
    return 1 if problems else 0


def platform_counts():
    path = PAYLOAD / "platform.md"
    text = path.read_text(encoding="utf-8") if path.exists() else ""
    measured = re.findall(r"^\| `(P[^`]+)` \| \*\*(PASS|FAIL|UNAVAILABLE)\*\*", text, re.M)
    documented = re.findall(r"^\| `(D[^`]+)` \|", text, re.M)
    return {"measured": len(measured), "pass": sum(1 for _, status in measured if status == "PASS"),
            "fail": sum(1 for _, status in measured if status == "FAIL"),
            "unavailable": sum(1 for _, status in measured if status == "UNAVAILABLE"),
            "documented": len(documented)}


def provenance_counts():
    path = PAYLOAD / "provenance.md"
    if not path.exists():
        return {"rows": 0}
    rows = [line for line in path.read_text(encoding="utf-8").splitlines()
            if line.startswith("|") and not line.startswith("| Mechanism") and not line.startswith("|---")]
    return {"rows": len(rows)}


def claude_paths_present(project):
    return any((project / rel).exists() or (project / rel).is_symlink()
               for rel in (".claude", "CLAUDE.md"))


def owned_claude_targets(project):
    """Ownership rows or audit-generated records that place Workforce files in Claude paths."""
    owned = set()
    scopes = [(Path(project), False)]
    user_root = workforce_install.user_install_root()
    if user_root is not None and Path(user_root) != Path(project):
        scopes.append((Path(user_root), True))
    for root, user in scopes:
        try:
            rows = workforce_install.parse_ownership(root, user)
            for target in rows:
                rel = Path(target).as_posix()
                if rel == "CLAUDE.md" or rel == ".claude" or rel.startswith(".claude/"):
                    owned.add(rel)
        except Exception:
            pass
    try:
        record = load_audit_record(project)
        for target in (record.get("generated") or {}):
            rel = Path(target).as_posix()
            if rel == "CLAUDE.md" or rel == ".claude" or rel.startswith(".claude/"):
                owned.add(rel)
    except Exception:
        pass
    return sorted(owned)


def active_install_problems(project):
    root, user, kind = workforce_install.active_install(project)
    if kind == "checkout":
        return kind, []
    try:
        return kind, workforce_install.verify_failures(root, user=user)
    except workforce_install.InstallError as error:
        return kind, [str(error)]


def conformance_notes(project):
    notes = []
    owned = owned_claude_targets(project)
    if claude_paths_present(project) and not owned:
        notes.append("Claude files present, left alone")
    if workforce_install.active_install(project)[2] == "checkout":
        notes.append("no installed payload to verify (checkout)")
    return notes


def conformance_failures(project):
    failures = []
    if (project / ".opencode").exists() or (project / ".opencode").is_symlink():
        failures.append("forbidden path present: %s" % (project / ".opencode"))
    for rel in owned_claude_targets(project):
        failures.append("Workforce-owned file in Claude path: %s" % (project / rel))
    kind, problems = active_install_problems(project)
    if problems:
        failures.append("installed payload verification failed")
        for problem in problems:
            failures.append("installed payload: %s" % problem)
    for agent in roster(project):
        if agent["forbidden"]:
            failures.append("agent %s names forbidden model/thinking field" % agent["file"])
    return failures


def cmd_conform(args):
    project = Path(args.project).resolve()
    notes = conformance_notes(project)
    failures = conformance_failures(project)
    for note in notes:
        print("NOTE %s" % note)
    if failures:
        for failure in failures:
            print("FAIL %s" % failure)
        return 1
    print("OK native layout, payload, and agent handbooks conform")
    return 0


REQUIRED_AGENTS = ["lead", "worker", "juror", "coder", "designer", "writer", "advisor", "researcher", "reviewer", "tester"]
CHART_REL = Path(".pi") / "workforce" / "org-chart.md"
AUDIT_REL = Path(".pi") / "workforce" / "audit.json"


def load_audit_record(project):
    path = project / AUDIT_REL
    if not path.exists():
        return {"version": 1, "generated": {}}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (IOError, ValueError):
        return {"version": 1, "generated": {}, "unreadable": True}
    value.setdefault("generated", {})
    return value


def chart_roles(project):
    path = project / CHART_REL
    if not path.is_file():
        return None
    text = path.read_text(encoding="utf-8")
    section = re.search(r"(?ms)^## Roles\s*$(.*?)(?=^## |\Z)", text)
    if not section:
        return []
    roles = []
    for line in section.group(1).splitlines():
        line = line.strip()
        if not line.startswith("|"):
            continue
        first = line.strip("|").split("|")[0].strip()
        if not first or first.lower() == "role" or set(first) <= set("-: "):
            continue
        roles.append(first)
    return roles


def verification_for(path):
    text = path.read_text(encoding="utf-8")
    check = re.search(r"(?m)^[-*+]\s+Check:\s*`([^`]+)`", text)
    if check:
        return check.group(1)
    honest = re.search(r"(?m)^Verification:\s*none found\s*-\s*(.+)$", text)
    return "none found - " + honest.group(1).strip() if honest else "none found - no verification declared"


def render_chart(project):
    agents = roster(project)
    release = (ROOT / "VERSION").read_text(encoding="utf-8").strip() if (ROOT / "VERSION").exists() else "unknown"
    lines = ["# Org Chart", "", "<!-- AUTO-GENERATED by pwf audit. Do not hand-edit. -->",
             "<!-- Generated: %s | harness: pi | pwf-version: %s -->" % (
                 datetime.date.today().isoformat(), release),
             "<!-- headcount: %d -->" % len(agents), "", "## Chain of Command", ""]
    if agents:
        lines.extend("- %s" % agent["name"] for agent in agents if agent["name"])
    else:
        lines.append("No roles were proposed.")
    lines.extend(["", "## Roles", "", "| Role | Description | Verification |", "|---|---|---|"])
    for agent in agents:
        path = project / ".pi" / "agents" / agent["file"]
        verification = verification_for(path) if path.exists() else "none found - user-installed handbook"
        description = agent["description"].replace("|", "\\|")
        lines.append("| %s | %s | %s |" % (agent["name"] or agent["file"], description,
                                            verification.replace("|", "\\|")))
    lines.extend(["", "## Mechanicals", "", "| Kind | Command |", "|---|---|",
                  "| verification | `pwf lint --project DIR` |", ""])
    return "\n".join(lines)


def write_chart_owned(project, content, record, dry=False):
    path = project / CHART_REL
    refuse_linked_folders(project, path, project / AUDIT_REL)
    key = str(CHART_REL)
    entry = record["generated"].get(key)
    if path.exists():
        current = digest(path)
        if not entry or current != entry.get("sha256"):
            return "conflict"
        if current == hashlib.sha256(content.encode("utf-8")).hexdigest():
            return "same"
    if dry:
        return "would write"
    atomic_write(project, path, content)
    record["generated"][key] = dict(entry or {}, sha256=digest(path))
    return "written"


def cmd_retire(args):
    project = Path(args.project).resolve()
    role = args.role
    if not re.match(r"^[a-z0-9][a-z0-9-]*$", role):
        print("pwf retire: %r is not a role slug" % role, file=sys.stderr)
        return 2
    roles = chart_roles(project)
    if roles is None:
        print("pwf retire: no chart under %s; run `%s` first"
              % (project, pwf_cmd("audit --execute")), file=sys.stderr)
        return 2
    if role not in roles:
        print("pwf retire: %s is not in the chart (%s)" % (role, ", ".join(roles) or "no roles"), file=sys.stderr)
        return 2
    record = load_audit_record(project)
    agent_rel = Path(".pi") / "agents" / (role + ".md")
    agent_path = project / agent_rel
    entry = record["generated"].get(str(agent_rel))
    refuse_linked_folders(project, agent_path, project / CHART_REL, project / AUDIT_REL)
    if agent_path.exists():
        if not entry:
            print("pwf retire: %s is not owned by this project; refusing to delete it" % agent_rel, file=sys.stderr)
            return 1
        if digest(agent_path) != entry.get("sha256"):
            print("pwf retire: %s was edited since the hire wrote it; refusing to delete it" % agent_rel, file=sys.stderr)
            return 1
    lines = (project / CHART_REL).read_text(encoding="utf-8").splitlines(True)
    kept = []
    removed = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("|") and stripped.strip("|").split("|")[0].strip() == role:
            removed = True
            continue
        kept.append(line)
    if not removed:
        print("pwf retire: the chart lists %s but no row matched it" % role, file=sys.stderr)
        return 1
    if args.dry_run:
        print("would write  %s (row %s removed)" % (CHART_REL, role))
        if agent_path.exists():
            print("would delete %s" % agent_rel)
        print("dry run      nothing was written")
        return 0
    outcome = write_chart_owned(project, "".join(kept), record)
    if outcome == "conflict":
        print("pwf retire: the chart was edited by hand; refusing to rewrite it", file=sys.stderr)
        return 1
    if agent_path.exists():
        agent_path.unlink()
    record["generated"].pop(str(agent_rel), None)
    atomic_write(project, project / AUDIT_REL, json.dumps(record, indent=2, sort_keys=True) + "\n")
    print("retired      %s" % role)
    print("chart        %s (row removed)" % CHART_REL)
    print("agent        %s" % ("not present" if not agent_path.exists() else "present"))
    return 0


def cmd_audit(args):
    project = Path(args.project).resolve()
    action = getattr(args, "action", "run")
    if action == "survey":
        agents = roster(project)
        skills = list((project / ".pi" / "skills").glob("*/SKILL.md")) if (project / ".pi" / "skills").is_dir() else []
        index = read_index(project)
        issues = [issue for value in index.get("sessions", {}).values() for issue in value.get("issues", [])]
        report = {"agents": len(agents), "agentNames": sorted(a["name"] for a in agents if a["name"]),
                  "skills": len(skills), "issues": len(issues),
                  "openIssues": sum(1 for row in issues if row.get("state") == "open"),
                  "openAsks": sum(int(row.get("openCount", 0)) for row in issues)}
        if getattr(args, "json", False):
            print(json.dumps(report, indent=2, sort_keys=True))
        else:
            print("Survey: %d agents, %d skills, %d issues (%d open), %d open asks" % (
                report["agents"], report["skills"], report["issues"], report["openIssues"], report["openAsks"]))
        return 0
    if action == "design":
        names = sorted(a["name"] for a in roster(project) if a["name"])
        missing = [name for name in REQUIRED_AGENTS if name not in names]
        report = {"present": names, "required": REQUIRED_AGENTS, "missing": missing,
                  "suggestedHires": ["%s --name %s --description '...' --tools read"
                                       % (pwf_cmd("hire"), name) for name in missing]}
        if getattr(args, "json", False):
            print(json.dumps(report, indent=2, sort_keys=True))
        else:
            print("Design: present=%s missing=%s" % (",".join(names), ",".join(missing) or "none"))
        return 0
    if action == "execute":
        record = load_audit_record(project)
        outcome = write_chart_owned(project, render_chart(project), record)
        if outcome == "conflict":
            print("pwf audit: org-chart.md was hand-edited; refusing to overwrite it", file=sys.stderr)
            return 1
        atomic_write(project, project / AUDIT_REL, json.dumps(record, indent=2, sort_keys=True) + "\n")
        print("audit: %s %s" % (outcome, project / CHART_REL))
        return 0
    index = read_index(project)
    issues = [issue for value in index.get("sessions", {}).values() for issue in value.get("issues", [])]
    report = {
        "version": (ROOT / "VERSION").read_text(encoding="utf-8").strip() if (ROOT / "VERSION").exists() else "unknown",
        "project": str(project),
        "platform": platform_counts(),
        "provenance": provenance_counts(),
        "issues": {"total": len(issues), "open": sum(1 for row in issues if row.get("state") == "open"),
                   "closed": sum(1 for row in issues if row.get("state") == "closed")},
        "conformance": conformance_failures(project),
        "notes": conformance_notes(project),
        "payloadFiles": len(workforce_install.read_manifest()),
    }
    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
    else:
        print("Pi Workforce %s" % report["version"])
        print("platform measured=%d pass=%d fail=%d unavailable=%d documented=%d" % (
            report["platform"]["measured"], report["platform"]["pass"], report["platform"]["fail"],
            report["platform"]["unavailable"], report["platform"]["documented"]))
        print("provenance rows=%d" % report["provenance"]["rows"])
        print("issues total=%d open=%d closed=%d" % (
            report["issues"]["total"], report["issues"]["open"], report["issues"]["closed"]))
        print("payload files=%d" % report["payloadFiles"])
        for note in report["notes"]:
            print("note: %s" % note)
    for failure in report["conformance"]:
        print("FAIL %s" % failure, file=sys.stderr)
    return 1 if report["conformance"] else 0


def cmd_companion(args):
    project = Path(args.project).resolve()
    root, user, kind = workforce_install.active_install(project)
    if kind == "project":
        extension = root / ".pi" / "extensions" / "workforce" / "index.ts"
        wf_heavy = root / ".pi" / "workforce" / "bin" / "wf-heavy"
        wf_bg_watch = root / ".pi" / "workforce" / "bin" / "wf-bg-watch"
    elif kind == "user":
        extension = root / "extensions" / "workforce" / "index.ts"
        wf_heavy = root / "workforce" / "bin" / "wf-heavy"
        wf_bg_watch = root / "workforce" / "bin" / "wf-bg-watch"
    else:
        extension = PAYLOAD / "plugin" / "index.ts"
        wf_heavy = PAYLOAD / "bin" / "wf-heavy"
        wf_bg_watch = PAYLOAD / "bin" / "wf-bg-watch"
    checks = {
        "extension": extension.is_file(),
        "wf-heavy": wf_heavy.is_file() and os.access(str(wf_heavy), os.X_OK),
        "wf-bg-watch": wf_bg_watch.is_file() and os.access(str(wf_bg_watch), os.X_OK),
        "platform": (PAYLOAD / "platform.md").is_file(),
        "provenance": (PAYLOAD / "provenance.md").is_file(),
    }
    skills = len(list((project / ".pi" / "skills").glob("*/SKILL.md"))) if (project / ".pi" / "skills").is_dir() else 0
    agents = len(roster(project))
    report = {"checks": checks, "skills": skills, "agents": agents}
    print(json.dumps(report, indent=2, sort_keys=True) if args.json else
          "companion: " + ", ".join("%s=%s" % item for item in sorted(checks.items()))
          + ", skills=%d agents=%d" % (skills, agents))
    return 0 if all(checks.values()) else 1


def cmd_ratchet(args):
    project = Path(args.project).resolve()
    current = {"platform": platform_counts(), "provenance": provenance_counts(),
               "payloadFiles": len(workforce_install.read_manifest())}
    path = project / ".pi" / "workforce" / "ratchet.json"
    previous = json.loads(path.read_text(encoding="utf-8")) if path.exists() else None
    baseline = previous.get("current", previous) if isinstance(previous, dict) else None
    regressions = []
    if baseline:
        for area in ("platform", "provenance", "payloadFiles"):
            if isinstance(current[area], dict):
                for key, value in current[area].items():
                    if isinstance(value, int) and baseline.get(area, {}).get(key, 0) > value:
                        regressions.append("%s.%s %d -> %d" % (area, key, baseline[area][key], value))
            elif baseline.get(area, 0) > current[area]:
                regressions.append("%s %d -> %d" % (area, baseline[area], current[area]))
    body = {"version": 1, "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
            "current": current, "previous": previous}
    if regressions:
        print("RATCHET FAIL: " + "; ".join(regressions))
        return 1
    atomic_write(project, path, json.dumps(body, indent=2, sort_keys=True) + "\n")
    print("RATCHET OK: " + json.dumps(current, sort_keys=True))
    return 0


def cmd_stamp(args):
    project = Path(args.project).resolve()
    stamp_path = project / ".pi" / "workforce" / "stamp.json"
    value = {"version": (ROOT / "VERSION").read_text(encoding="utf-8").strip() if (ROOT / "VERSION").exists() else "unknown",
             "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
             "platformHash": digest(PAYLOAD / "platform.md") if (PAYLOAD / "platform.md").exists() else None,
             "payloadHash": hashlib.sha256("".join(row["sha256"] or "" for row in payload_hashes()).encode()).hexdigest()}
    text = json.dumps(value, indent=2, sort_keys=True) + "\n"
    if stamp_path.exists() and stamp_path.read_text(encoding="utf-8") != text and not args.force:
        print("STAMP refuses to overwrite existing differing stamp (use --force)")
        return 1
    atomic_write(project, stamp_path, text)
    print("STAMP OK %s" % stamp_path)
    return 0


def cmd_hire(args):
    name = args.name
    if not re.match(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", name) or len(name) > 64:
        print("invalid agent name: use lowercase letters, numbers, single hyphens", file=sys.stderr)
        return 1
    project = Path(args.project).resolve()
    directory = project / ".pi" / "agents"
    path = directory / (name + ".md")
    refuse_linked_folders(project, path, project / CHART_REL, project / AUDIT_REL)
    if path.exists():
        print("agent already exists: %s" % path, file=sys.stderr)
        return 1
    if args.steps < 1 or args.steps > 100:
        print("invalid steps: must be 1..100", file=sys.stderr)
        return 1
    tools = ",".join(part.strip() for part in args.tools.split(",") if part.strip())
    lines = ["---", "name: %s" % name, "description: %s" % args.description,
             "tools: [%s]" % tools, "steps: %d" % args.steps,
             "spawn: %s" % ("true" if args.spawn else "false"),
             "readonly: %s" % ("true" if args.readonly else "false")]
    if args.work:
        lines.append("work: %s" % args.work)
    lines.extend(["---", "", args.description, "", "## Verification", ""])
    if args.check:
        lines.append("- Check: `%s` - expect exit 0." % args.check)
        if args.regression:
            lines.append("- Regression: `%s` - expect the defect to fail." % args.regression)
    else:
        lines.append("Verification: none found - no role-specific check was declared at hire time")
    lines.extend(["", "## Guardrails", "", "Stay within the delegated scope and report any missing evidence.", ""])
    atomic_write(project, path, "\n".join(lines))
    record = load_audit_record(project)
    record["generated"][str(Path(".pi") / "agents" / (name + ".md"))] = {"sha256": digest(path)}
    outcome = write_chart_owned(project, render_chart(project), record)
    if outcome == "conflict":
        path.unlink()
        print("pwf hire: org-chart.md was hand-edited; the agent was not hired", file=sys.stderr)
        return 1
    atomic_write(project, project / AUDIT_REL, json.dumps(record, indent=2, sort_keys=True) + "\n")
    print("HIRED %s -> %s" % (name, path))
    return 0


def cmd_legacy(args):
    import legacy_bridge
    return legacy_bridge.legacy_cli(args.project, args.apply)


def org_cli(argv):
    parser = argparse.ArgumentParser(prog="pwf", description="Pi Workforce org/audit CLI")
    sub = parser.add_subparsers(dest="command")

    def add(name):
        p = sub.add_parser(name)
        p.add_argument("--project", default=".")
        return p

    roster_p = add("roster")
    roster_p.add_argument("--json", action="store_true")
    org_p = sub.add_parser("org")
    org_p.add_argument("action", nargs="?", default="chart", choices=["chart", "roster"])
    org_p.add_argument("--project", default=".")
    org_p.add_argument("--json", action="store_true")
    issues_p = add("issues")
    issues_p.add_argument("--json", action="store_true")
    add("ledger")
    checksums_p = add("checksums")
    checksums_p.add_argument("--json", action="store_true")
    audit_p = add("audit")
    audit_p.add_argument("action", nargs="?", default="run", choices=["run", "survey", "design", "execute"])
    audit_p.add_argument("--execute", action="store_true")
    audit_p.add_argument("--json", action="store_true")
    add("conform")
    comp = add("companion")
    comp.add_argument("--json", action="store_true")
    add("ratchet")
    stamp = add("stamp")
    stamp.add_argument("--force", action="store_true")
    hire = add("hire")
    hire.add_argument("--name", required=True)
    hire.add_argument("--description", required=True)
    hire.add_argument("--tools", default="read")
    hire.add_argument("--steps", type=int, default=5)
    hire.add_argument("--spawn", action="store_true")
    hire.add_argument("--readonly", action="store_true")
    hire.add_argument("--work", choices=["coding", "design", "general"],
                      help="Which of the user's picks the agent runs on in multi mode (default: general)")
    hire.add_argument("--check", help="Literal verification command")
    hire.add_argument("--regression", help="Literal negative regression command")
    retire = add("retire")
    retire.add_argument("role")
    retire.add_argument("--dry-run", "--review", action="store_true")
    legacy = add("legacy")
    legacy.add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    commands = {
        "roster": cmd_roster, "org": cmd_org, "issues": cmd_issues, "ledger": cmd_ledger,
        "checksums": cmd_checksums, "audit": cmd_audit, "conform": cmd_conform,
        "companion": cmd_companion, "ratchet": cmd_ratchet, "stamp": cmd_stamp, "hire": cmd_hire,
        "legacy": cmd_legacy, "retire": cmd_retire,
    }
    if args.command not in commands:
        parser.print_help()
        return 2
    if args.command == "audit" and getattr(args, "execute", False):
        args.action = "execute"
    try:
        return commands[args.command](args)
    except LinkedFolder as error:
        print("pwf %s: %s" % (args.command, error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(org_cli(sys.argv[1:]))
