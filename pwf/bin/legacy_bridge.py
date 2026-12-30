#!/usr/bin/env python3
"""Optional Phase 5 legacy bridge: read-only project .claude/ -> .pi/ (Python 3.6+).

Only an explicit project/.claude directory is read. Symlinks are never followed,
home Claude/OpenCode directories are never consulted, source files are never
modified, and existing project .pi targets are never overwritten. No folder of the
project that a target is in may be a link.
"""
from __future__ import print_function

import json
import os
from pathlib import Path
import sys
import tempfile

PACKAGE_ROOT = str(Path(__file__).resolve().parents[1])
if PACKAGE_ROOT not in sys.path:
    sys.path.insert(0, PACKAGE_ROOT)
from audit import LinkedFolder, refuse_linked_folders

REPORT = Path(".pi") / "workforce" / "legacy-report.json"
ALLOWED_AGENT_FIELDS = {"name", "description", "tools", "steps", "spawn", "readonly"}
ALLOWED_SKILL_FIELDS = {"name", "description", "license", "compatibility", "metadata",
                        "allowed-tools", "disable-model-invocation"}
ALLOWED_COMMAND_FIELDS = {"description"}


def atomic_write(path, text):
    path = Path(path)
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


def inside(path, root):
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except Exception:
        return False


def safe_file(path, source_root):
    if path.is_symlink() or not path.is_file():
        return False
    if not inside(path, source_root):
        return False
    parent = path.parent
    while parent != source_root and parent != parent.parent:
        if parent.is_symlink():
            return False
        parent = parent.parent
    return True


def transform_frontmatter(text, allowed, additions=None):
    match = None
    if text.startswith("---\n") or text.startswith("---\r\n"):
        end = text.find("\n---", 4)
        if end != -1:
            match = (text[4:end], text[end + 4:].lstrip("\r\n"))
    if match is None:
        return text
    fields, body = match
    kept = []
    for line in fields.splitlines():
        if ":" not in line:
            continue
        key = line.split(":", 1)[0].strip()
        if key in allowed:
            kept.append(line.rstrip())
    for key, value in (additions or {}).items():
        if not any(line.startswith(key + ":") for line in kept):
            kept.append("%s: %s" % (key, value))
    return "---\n" + "\n".join(kept) + "\n---\n" + body


def convert_settings(source, report):
    try:
        value = json.loads(source.read_text(encoding="utf-8"))
    except Exception as error:
        report["skipped"].append({"kind": "settings", "source": str(source), "reason": "invalid JSON: %s" % error})
        return
    keys = sorted(value.keys()) if isinstance(value, dict) else []
    report["manualReview"].append({"kind": "settings", "source": str(source),
                                   "keys": keys, "reason": "settings and hooks require manual review; not executed"})


def convert_tree(project, source_root, apply=False):
    """Convert an explicit source tree; used with project/.claude by bridge()."""
    project = Path(project).resolve()
    source_root = Path(source_root).resolve()
    report = {"version": 1, "project": str(project), "source": str(source_root),
              "converted": [], "skipped": [], "conflicts": [], "manualReview": [], "dryRun": not apply}
    if not source_root.exists():
        report["skipped"].append({"kind": "directory", "source": str(source_root), "reason": "not present"})
        return report
    if source_root.is_symlink() or not source_root.is_dir() or not inside(source_root, project):
        report["skipped"].append({"kind": "directory", "source": str(source_root), "reason": "unsafe directory or symlink"})
        return report

    pending = []

    def write_target(kind, source, target, text):
        if target.exists() or target.is_symlink():
            report["conflicts"].append({"kind": kind, "source": str(source), "target": str(target),
                                        "reason": "target exists; not overwritten"})
            return
        pending.append((target, text))
        report["converted"].append({"kind": kind, "source": str(source), "target": str(target)})

    agents_dir = source_root / "agents"
    for source in sorted(agents_dir.glob("*.md")) if agents_dir.is_dir() else []:
        if not safe_file(source, source_root):
            report["skipped"].append({"kind": "agent", "source": str(source), "reason": "symlink or unsafe path"})
            continue
        text = transform_frontmatter(source.read_text(encoding="utf-8"), ALLOWED_AGENT_FIELDS, {"spawn": "false"})
        write_target("agent", source.relative_to(project), project / ".pi" / "agents" / source.name, text)

    skills_dir = source_root / "skills"
    for skill in sorted(skills_dir.iterdir()) if skills_dir.is_dir() else []:
        if skill.is_symlink() or not skill.is_dir() or not inside(skill, source_root):
            report["skipped"].append({"kind": "skill", "source": str(skill), "reason": "symlink or unsafe path"})
            continue
        source = skill / "SKILL.md"
        if not source.exists():
            continue
        if not safe_file(source, source_root):
            report["skipped"].append({"kind": "skill", "source": str(source), "reason": "symlink or unsafe path"})
            continue
        text = transform_frontmatter(source.read_text(encoding="utf-8"), ALLOWED_SKILL_FIELDS)
        write_target("skill", source.relative_to(project),
                     project / ".pi" / "skills" / skill.name / "SKILL.md", text)

    commands = source_root / "commands"
    for source in sorted(commands.glob("*.md")) if commands.is_dir() else []:
        if not safe_file(source, source_root):
            report["skipped"].append({"kind": "command", "source": str(source), "reason": "symlink or unsafe path"})
            continue
        text = transform_frontmatter(source.read_text(encoding="utf-8"), ALLOWED_COMMAND_FIELDS)
        write_target("prompt", source.relative_to(project), project / ".pi" / "prompts" / source.name, text)

    for name in ("CLAUDE.md", "AGENTS.md"):
        source = source_root / name
        if not source.exists():
            continue
        if not safe_file(source, source_root):
            report["skipped"].append({"kind": "instructions", "source": str(source), "reason": "symlink or unsafe path"})
            continue
        target = project / ".pi" / "workforce" / ("legacy-instructions.md" if name == "CLAUDE.md" else "legacy-agents.md")
        content = "# Legacy instructions converted read-only from %s\n\n%s" % (
            source.relative_to(project), source.read_text(encoding="utf-8"))
        write_target("instructions", source.relative_to(project), target, content)

    for name in ("settings.json", "settings.local.json", "permissions.json"):
        source = source_root / name
        if not source.exists():
            continue
        if not safe_file(source, source_root):
            report["skipped"].append({"kind": "settings", "source": str(source), "reason": "symlink or unsafe path"})
            continue
        convert_settings(source, report)

    # All of them before the first write. The preview says it too.
    refuse_linked_folders(project, *[target for target, _text in pending])
    for target, text in pending if apply else []:
        atomic_write(target, text)
    return report


def bridge(project, apply=False):
    project = Path(project).resolve()
    refuse_linked_folders(project, project / REPORT)
    return convert_tree(project, project / ".claude", apply)


def legacy_cli(project, apply=False):
    try:
        report = bridge(project, apply)
    except LinkedFolder as error:
        print("pwf legacy: %s" % error, file=sys.stderr)
        return 1
    if apply:
        atomic_write(Path(project).resolve() / REPORT, json.dumps(report, indent=2, sort_keys=True) + "\n")
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


# ---------------------------------------------------------------------------
# New Claude -> Pi converter entry points (engine lives in claude_convert.py).
# `pwf legacy` keeps its old Phase 5 behavior above; `pwf convert` uses the new
# full converter with dry-run default and --undo.
def parse_frontmatter(text):
    import claude_convert
    return claude_convert.parse_frontmatter(text)


def dump_frontmatter(fields, flatten_keys=()):
    import claude_convert
    return claude_convert.dump_frontmatter(fields, flatten_keys=flatten_keys)


def convert_project(project, apply=False, accept_instructions=False,
                    accept_org_chart=False, accept_agents_md=False,
                    accept_model_rows=False, accept_hooks=False,
                    copy_handoffs=None, copy_handoff=None, rename_clashes=None,
                    project_wins=None, keep_clashes=None):
    import claude_convert
    return claude_convert.convert_project(
        project, apply=apply, accept_instructions=accept_instructions,
        accept_org_chart=accept_org_chart, accept_agents_md=accept_agents_md,
        accept_model_rows=accept_model_rows, accept_hooks=accept_hooks,
        copy_handoffs=copy_handoffs, copy_handoff=copy_handoff,
        rename_clashes=rename_clashes, project_wins=project_wins,
        keep_clashes=keep_clashes)


def convert(project, apply=False, **kwargs):
    return convert_project(project, apply=apply, **kwargs)


def undo_project(project):
    import claude_convert
    return claude_convert.undo_project(project)


def convert_cli(argv=None):
    import claude_convert
    return claude_convert.convert_cli(argv)


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(prog="pwf legacy")
    parser.add_argument("--project", default=".")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    raise SystemExit(legacy_cli(args.project, args.apply))
