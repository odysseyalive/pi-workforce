#!/usr/bin/env python3
"""Claude project -> Pi project converter (Python 3.6+ stdlib).

The converter reads only the explicit project directory (never home Claude/OpenCode
directories), never follows symlinks, never modifies or deletes source files, and never
overwrites an existing target. Dry run is the default. Every source file is classified
into exactly one of converted, needsDecision, or notCarried with a reason; dropped and
changed frontmatter fields are recorded as well.

Secrets from .mcp.json (env, headers, args, url) are replaced with ${NAME} placeholders
and are never copied into output, reports, stdout, stderr, or error messages.
"""
from __future__ import print_function

from collections import OrderedDict
import copy
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

import hook_approvals
import hook_limits

_pkg = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _pkg not in sys.path:
    sys.path.insert(0, _pkg)
from audit import git_at, git_root

# ---------------------------------------------------------------------------
# constants / real Pi tool names

PI_BUILTIN_TOOLS = ("read", "bash", "powershell", "edit", "write", "grep", "find", "ls")
PI_EXTENSION_TOOLS = ("codemode", "tool_search", "subagent", "question", "workforce_done")
PI_TOOLS = set(PI_BUILTIN_TOOLS) | set(PI_EXTENSION_TOOLS)

CLAUDE_TOOL_MAP = {
    "Read": "read",
    "Write": "write",
    "Edit": "edit",
    "MultiEdit": "edit",
    "Bash": "bash",
    "Grep": "grep",
    "Glob": "find",
    "LS": "ls",
    "Task": "subagent",
    "AskUserQuestion": "question",
    "Question": "question",
}
READONLY_TOOLS = {"read", "grep", "find", "ls", "question", "tool_search"}
CLAUDE_UNKNOWN_TOOL_NAMES = (
    "AskUserQuestion", "TodoWrite", "TodoRead", "Task", "TaskStop", "TaskOutput",
    "WebFetch", "WebSearch", "NotebookEdit", "NotebookRead", "BashOutput",
    "KillShell", "KillBash", "SlashCommand", "Skill", "MultiEdit", "Glob",
    "EnterPlanMode", "ExitPlanMode", "Read", "Write", "Edit", "Bash", "Grep", "LS",
)
STRONG_UNKNOWN_TOOLS = set([
    "AskUserQuestion", "TodoWrite", "TodoRead", "Task", "TaskStop", "TaskOutput",
    "WebFetch", "WebSearch", "NotebookEdit", "NotebookRead", "BashOutput",
    "KillShell", "KillBash", "SlashCommand", "Skill", "MultiEdit", "EnterPlanMode",
    "ExitPlanMode",
])
CLAUDE_TOOL_PI_EQUIVALENT = dict(CLAUDE_TOOL_MAP)
CLAUDE_TOOL_PI_EQUIVALENT.update({"WebFetch": None, "WebSearch": None, "TodoWrite": None,
                                  "TaskStop": None, "TaskOutput": None,
                                  "NotebookEdit": None, "NotebookRead": None,
                                  "BashOutput": None, "KillShell": None, "KillBash": None,
                                  "SlashCommand": None, "Skill": None,
                                  "EnterPlanMode": None, "ExitPlanMode": None})

ALLOWED_SKILL_FIELDS = ("name", "description", "license", "compatibility", "metadata",
                        "allowed-tools", "disable-model-invocation")
ALLOWED_AGENT_FIELDS = ("name", "description", "tools", "steps", "spawn", "readonly")
ALLOWED_COMMAND_FIELDS = ("description", "argument-hint")
MODEL_RULE_FIELDS = ("model", "effort", "thinking")
MODEL_MODES_REL = os.path.join(".pi", "workforce", "model-modes.json")
THINKING_LEVELS = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
ANTHROPIC_MODEL_RX = re.compile(r"^(?:anthropic/)?claude-[A-Za-z0-9][A-Za-z0-9._-]*$", re.I)
SHORT_MODEL_FAMILIES = ("opus", "sonnet", "fable")

EXCLUDED_SKILL_DIRS = frozenset([".git", "node_modules", "__pycache__"])
MAX_SKILL_FILE = 5 * 1024 * 1024

REPORT_JSON = os.path.join(".pi", "workforce", "convert-report.json")
REPORT_MD = os.path.join(".pi", "workforce", "convert-report.md")
CLAUDE_HOOKS_REL = os.path.join(".pi", "workforce", "claude-hooks.json")
CLAUDE_HOOKS_MODE = 0o600
# The files that apply changes, each with its one backup.
CHANGED_FILES = {
    "AGENTS.md": ".pi/workforce/convert-backup/AGENTS.md",
    ".pi/workforce/model-modes.json": ".pi/workforce/convert-backup/model-modes.json",
}
# The files that apply creates, by kind. A name given with --rename-clash may hold folders.
CREATED_FILES = {
    "skill": r"\.pi/skills/.+/SKILL\.md",
    "skill-file": r"\.pi/skills/[^/]+/.+",
    "agent": r"\.pi/agents/.*\.md",
    "prompt": r"\.pi/prompts/[^/]+\.md",
    "mcp": r"\.pi/mcp\.json",
    "handoff-file": r"\.pi/workforce/jobs/handoff-[^/]*/.+",
    "claude-hooks-manifest": r"\.pi/workforce/claude-hooks\.json",
    "model-modes": r"\.pi/workforce/model-modes\.json",
    "org-chart": r"\.pi/workforce/org-chart\.md",
}
CLAUDE_HOOK_TIMEOUT_DEFAULTS = {
    "UserPromptSubmit": 30,
    "SessionEnd": 1.5,
}
CLAUDE_HOOK_DEFAULT_TIMEOUT_SEC = 600
CLAUDE_HOOK_CHECK_TIMEOUT_CAP_SEC = 5.0
CLAUDE_HOOK_CHECK_SESSION_ID = "pwf-convert-check-session"

# Claude hook events that have a measured Pi event surface. PostCompact and
# Notification are explicitly unavailable until a Pi event exists (P13).
CLAUDE_HOOK_EVENT_MAP = {
    "PreToolUse": "tool_call",
    "PostToolUse": "tool_result",
    "UserPromptSubmit": "input",
    "SessionStart": "session_start",
    "Stop": "turn_end",
    "SubagentStop": "turn_end",
    "SessionEnd": "session_shutdown",
    "PreCompact": "session_before_compact",
}
CLAUDE_HOOK_UNSUPPORTED_EVENTS = ("Notification", "PostCompact")

# Event-specific matcher domains. Tool events match Claude tool names; other
# events match their own source/reason/agent/trigger value, never a tool name.
CLAUDE_HOOK_EVENT_INFO = {
    "PreToolUse": {
        "kind": "tool", "matchOn": "tool_name",
        "piEvents": ["tool_call"],
    },
    "PostToolUse": {
        "kind": "tool", "matchOn": "tool_name",
        "piEvents": ["tool_result"],
    },
    "UserPromptSubmit": {
        "kind": "none", "matchOn": None,
        "piEvents": ["input"],
    },
    "Stop": {
        "kind": "none", "matchOn": None,
        "piEvents": ["turn_end"],
    },
    "SubagentStart": {
        "kind": "agent-type", "matchOn": "agent_type",
        "piEvents": [],
    },
    "SubagentStop": {
        "kind": "agent-type", "matchOn": "agent_type",
        "piEvents": ["turn_end"],
    },
    "PreCompact": {
        "kind": "compact-trigger", "matchOn": "reason",
        "allowed": ["manual", "auto"],
        "piEvents": ["session_before_compact"],
        "valueMap": {
            "manual": {"piEvent": "session_before_compact",
                       "reason": "manual", "piReasons": ["manual"]},
            "auto": {"piEvent": "session_before_compact",
                     "reason": ["threshold", "overflow"],
                     "piReasons": ["threshold", "overflow"]},
        },
    },
    "PostCompact": {
        "kind": "compact-trigger", "matchOn": "reason",
        "allowed": ["manual", "auto"],
        "piEvents": [],
        "valueMap": {
            "manual": {"piEvent": "session_compact",
                       "reason": "manual", "piReasons": ["manual"]},
            "auto": {"piEvent": "session_compact",
                     "reason": ["threshold", "overflow"],
                     "piReasons": ["threshold", "overflow"]},
        },
    },
    "SessionStart": {
        "kind": "start-source", "matchOn": "reason",
        "allowed": ["startup", "resume", "clear", "fork", "compact"],
        "piEvents": ["session_start", "session_compact"],
        "valueMap": {
            "startup": {"piEvent": "session_start",
                        "reason": "startup", "piReasons": ["startup"]},
            "resume": {"piEvent": "session_start",
                       "reason": "resume", "piReasons": ["resume"]},
            "clear": {"piEvent": "session_start",
                      "reason": "new", "piReasons": ["new"]},
            "fork": {"piEvent": "session_start",
                     "reason": "fork", "piReasons": ["fork"]},
            "compact": {"piEvent": "session_compact",
                        "reason": None, "piReasons": []},
        },
    },
    "SessionEnd": {
        "kind": "end-reason", "matchOn": "reason",
        "allowed": ["clear", "resume", "logout", "prompt_input_exit",
                    "bypass_permissions_disabled", "other"],
        "piEvents": ["session_shutdown"],
    },
    "Notification": {
        "kind": "notification-type", "matchOn": "notification_type",
        "allowed": ["permission_prompt", "idle_prompt", "auth_success",
                    "elicitation_dialog"],
        "piEvents": [],
    },
}

HOOK_EVENT_LABELS = {
    "PreToolUse": "Before",
    "PostToolUse": "After",
    "UserPromptSubmit": "Prompt",
    "SessionStart": "Session start",
    "Stop": "Stop",
    "SubagentStart": "Subagent start",
    "SubagentStop": "Subagent stop",
    "SessionEnd": "Session end",
    "PreCompact": "Before compact",
    "PostCompact": "After compact",
    "Notification": "Notification",
}


def hook_display_context(event, matcher):
    label = HOOK_EVENT_LABELS.get(str(event), str(event))
    text = "" if matcher is None else str(matcher).strip()
    if text and text != "*":
        return "%s %s" % (label, text)
    return label


def _report_line(line):
    """One line of a report as the terminal may get it: a command shows its line breaks and every
    control character, so it cannot look like another line."""
    line = line.encode("utf-8", "replace").decode("utf-8")  # a file name may hold other bytes
    return hook_approvals.show_hidden(line).replace("\n", "\n      \\n ")


def hook_display_script(item):
    script = item.get("script")
    if script:
        return str(script)
    return "inline shell: %s" % (item.get("command") or "<empty>")

# Claude tool names that map to Pi tools for hook matchers and deny rules.
HOOK_TOOL_MAP = dict(CLAUDE_TOOL_MAP)
HOOK_TOOL_MAP.update({"Agent": "subagent", "Question": "question"})
BARE_DENY_TOOL_MAP = {
    "Bash": "bash", "Edit": "edit", "MultiEdit": "edit", "Write": "write",
    "Read": "read", "Grep": "grep", "Glob": "find", "LS": "ls",
    "Task": "subagent", "Agent": "subagent", "AskUserQuestion": "question",
    "Question": "question",
}
HOOK_KNOWN_FIELDS = (
    "type", "command", "args", "env", "timeout", "statusMessage", "async",
    "asyncUserApproved", "onFailure",
)
GENERAL_HOOK_LIMIT_NOTE = (
    "Commands typed with `!` and edits made outside Pi tools are not checked "
    "by carried hooks or deny rules (same as Claude Code).")
CLAUDE_WORKFORCE_MARKER_RXS = (
    re.compile(r"(?im)^\s*<!--\s*origin:\s*workforce\b"),
    re.compile(r"(?im)\bGenerated by\s+`?wf-"),
    re.compile(r"(?i)\bclaude-workforce\b"),
)
CLAUDE_PATH_IN_BODY_RX = re.compile(
    r"(?<![A-Za-z0-9_./-])\.claude/[A-Za-z0-9_./<>:{}$*?@+~-]+")
PI_PATH_IN_BODY_RX = re.compile(
    r"(?<![A-Za-z0-9_.-])(\.pi/[A-Za-z0-9_./<>{}*?$@+~-]+)")
SKILL_REL_PATH_RX = re.compile(
    r"(?<![A-Za-z0-9_./-])((?:\./)?(?:references|scripts|assets|templates|bin)/"
    r"[A-Za-z0-9_./<>{}*?$@+~-]+)")

PLACEHOLDER_RX = re.compile(r"^\$\{[A-Za-z_][A-Za-z0-9_]*\}$")
ENV_REF_RX = re.compile(r"^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$")
SENSITIVE_KEY_RX = re.compile(
    r"(?i)(?:secret|token|password|passwd|api[_-]?key|apikey|authorization|cookie|"
    r"credential|private[_-]?key|access[_-]?key|bearer)")
SENSITIVE_FLAG_RX = re.compile(
    r"(?i)^--?(?:.*(?:token|secret|password|passwd|api[_-]?key|apikey|auth|key|bearer|"
    r"credential|cookie|signature|sig).*)$")
SENSITIVE_NAME_RX = re.compile(
    r"(?i)(?:^|[^a-z0-9])(?:secret|token|password|passwd|pwd|api[_-]?key|apikey|"
    r"authorization|auth|cookie|credential|private[_-]?key|access[_-]?key|bearer|key|"
    r"sig|signature)(?:[^a-z0-9]|$)")
SECRET_WORD_RX = re.compile(
    r"(?i)(?:^|[^a-z0-9])(?:token|secret|password|passwd|api[_-]?key|apikey|"
    r"authorization|cookie|credential|auth|signature|sig|key|bearer)(?:[^a-z0-9]|$)")
TOKEN_VALUE_RX = re.compile(
    r"(?i)(?:bearer\s+\S+|(?:sk|pk|rk|ghp|gho|ghs|ghu|glpat|xox[baprs]|AIza)[-_A-Za-z0-9]{8,}|"
    r"[A-Za-z0-9_\-]{24,})")
URL_SECRET_RX = re.compile(
    r"(?i)(?:://[^/\s:@]+:[^/\s@]+@|[?&](?:token|access_token|api[_-]?key|apikey|key|"
    r"secret|password|passwd|auth|signature|sig)=)")
ATFILE_RX = re.compile(r"(?<![\w@])@([A-Za-z0-9_./-]+)")
IMPORT_RX = re.compile(r"(^|\s)@([A-Za-z0-9_./-]+)")
BANG_RX = re.compile(r"!`([^`]+)`")


# ---------------------------------------------------------------------------
# small utilities

def sha_bytes(data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def sha_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(65536), b""):
            h.update(block)
    return h.hexdigest()


def atomic_write_bytes(path, data, mode=0o644):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, str):
        data = data.encode("utf-8")
    fd, temporary = tempfile.mkstemp(prefix=".%s." % path.name, dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, mode & 0o777)
        os.replace(temporary, str(path))
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def atomic_write(path, text):
    atomic_write_bytes(path, text, 0o644)


def rel_to(path, root):
    return os.path.relpath(str(path), str(root)).replace(os.sep, "/")


def inside(path, root):
    real_root = os.path.realpath(str(root))
    real = os.path.realpath(str(path))
    try:
        return os.path.commonpath([real_root, real]) == real_root
    except ValueError:
        return False


def safe_source_file(path, root):
    """Regular, non-symlink file inside root with no symlink parents under root."""
    path = str(path)
    if os.path.islink(path) or not os.path.isfile(path):
        return False
    if not inside(path, root):
        return False
    parent = os.path.dirname(os.path.abspath(path))
    root_abs = os.path.abspath(str(root))
    while parent != root_abs and parent != os.path.dirname(parent):
        if os.path.islink(parent):
            return False
        parent = os.path.dirname(parent)
    return True


def resolve_claude_source(path, project):
    """Resolve a project .claude source file, following only an in-tree file link.

    A symlink is followed when its resolved target is a regular file inside the same
    project's .claude tree; the target content is copied and the link itself is never
    copied. A link resolving outside .claude (or to a non-file) is refused with the
    target named. Returns (actual_path, link_info, error_reason).
    """
    path = str(path)
    project_abs = os.path.abspath(str(project))
    claude_root = os.path.join(project_abs, ".claude")
    if os.path.islink(path):
        raw_target = os.readlink(path)
        resolved = os.path.realpath(path)
        info = {"followedSymlink": True, "linkTarget": raw_target,
                "resolvedTarget": (rel_to(resolved, project_abs)
                                   if inside(resolved, project_abs) else resolved)}
        if not inside(resolved, claude_root):
            return None, info, "symlink resolves outside .claude: %s" % raw_target
        if os.path.islink(resolved) or not os.path.isfile(resolved):
            return None, info, "symlink target is not a regular file inside .claude: %s" % raw_target
        return resolved, info, None
    if not os.path.isfile(path):
        return None, {}, "not a regular file"
    if not safe_source_file(path, claude_root):
        return None, {}, "unsafe source path or symlink parent"
    return path, {}, None


def _read_frontmatter_name(path):
    try:
        text = safe_read_text(path)
    except Exception:
        return ""
    if not text.startswith("---"):
        return ""
    end = text.find("\n---", 3)
    head = text[3:end if end != -1 else len(text)]
    match = re.search(r"(?m)^name:\s*['\"]?([^'\"\n]+?)['\"]?\s*$", head)
    return match.group(1).strip() if match else ""


def shipped_workforce_names(root=None):
    """Derive the skill and agent names shipped by this Pi Workforce worktree/install."""
    package = Path(__file__).resolve().parents[1]
    if root is None:
        if package.name == "pwf" and (package.parent / "manifest.txt").is_file():
            root = package.parent
        else:
            # Installed: the package root carries manifest.txt and installed.tsv.
            root = package
    else:
        root = Path(root)
    skills, agents = set(), set()
    manifest = root / "manifest.txt"
    if manifest.is_file():
        try:
            for raw in manifest.read_text(encoding="utf-8").splitlines():
                line = raw.strip()
                if not line or line.startswith("#"):
                    continue
                source = line.split("\t", 1)[0].strip()
                if source.startswith("pwf/skills/"):
                    parts = source.split("/")
                    if len(parts) >= 3 and parts[2]:
                        skills.add(parts[2])
                elif source.startswith("pwf/agents/"):
                    name = os.path.splitext(os.path.basename(source))[0]
                    if name:
                        agents.add(name)
        except Exception:
            pass
    for skill_dir in sorted((root / "pwf" / "skills").glob("*")) if (root / "pwf" / "skills").is_dir() else []:
        if skill_dir.is_dir() and (skill_dir / "SKILL.md").is_file():
            skills.add(skill_dir.name)
            name = _read_frontmatter_name(skill_dir / "SKILL.md")
            if name:
                skills.add(name)
    for agent_file in sorted((root / "pwf" / "agents").glob("*.md")) if (root / "pwf" / "agents").is_dir() else []:
        if agent_file.is_file():
            agents.add(agent_file.stem)
            name = _read_frontmatter_name(agent_file)
            if name:
                agents.add(name)
    # Installed copies carry installed.tsv instead of the checkout manifest/pwf tree.
    for ownership in (root / "workforce" / "installed.tsv",
                      root / ".pi" / "workforce" / "installed.tsv",
                      root / "installed.tsv"):
        if not ownership.is_file() or ownership.is_symlink():
            continue
        try:
            for raw in ownership.read_text(encoding="utf-8").splitlines():
                if not raw or raw.startswith("#"):
                    continue
                fields = raw.split("\t")
                for field in fields[:2]:
                    value = field.replace("\\", "/")
                    if value.startswith("pwf/skills/"):
                        parts = value.split("/")
                        if len(parts) >= 3 and parts[2]:
                            skills.add(parts[2])
                    elif value.startswith("pwf/agents/"):
                        name = os.path.splitext(os.path.basename(value))[0]
                        if name:
                            agents.add(name)
                    elif value.startswith(".pi/skills/") or value.startswith("skills/"):
                        parts = value.split("/")
                        if len(parts) >= 3 and parts[1] == "skills":
                            skills.add(parts[2])
                        elif len(parts) >= 2 and parts[0] == "skills":
                            skills.add(parts[1])
                    elif value.startswith(".pi/agents/") and value.endswith(".md"):
                        agents.add(os.path.basename(value)[:-3])
        except Exception:
            pass
    return skills, agents


def no_link(path, project):
    """No component of path below project is a link, path itself included."""
    cur = os.path.normpath(os.path.abspath(str(path)))
    project_abs = os.path.abspath(str(project))
    while cur != project_abs and cur != os.path.dirname(cur):
        if os.path.islink(cur):
            return False
        cur = os.path.dirname(cur)
    return True


def safe_target(path, project):
    norm = os.path.normpath(os.path.abspath(str(path)))
    pi_root = os.path.join(os.path.abspath(str(project)), ".pi")
    if norm != pi_root and not norm.startswith(pi_root + os.sep):
        return False
    return no_link(norm, project)


def created_by_apply(kind, rel):
    """Whether apply creates files of this kind at this path of the project."""
    if not (isinstance(kind, str) and kind in CREATED_FILES and isinstance(rel, str)):
        return False
    try:
        os.fsencode(rel)
    except UnicodeError:
        return False
    return ("\0" not in rel and os.path.normpath(rel) == rel
            and re.match("(?s)(?:%s)\\Z" % CREATED_FILES[kind], rel) is not None
            and not (kind == "skill-file" and EXCLUDED_SKILL_DIRS & set(rel.split("/")[3:])))


def json_object(pairs):
    """Hook for json: an object that names a key twice is an error, not its last value."""
    found = OrderedDict(pairs)
    if len(found) != len(pairs):
        raise ValueError("an object names a key twice")
    return found


def only_adds(rel, old, new):
    """Whether new is old with nothing but the additions that apply makes to that file."""
    try:
        if rel == "AGENTS.md":
            old, new = [data.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n").rstrip("\n")
                        for data in (old, new)]
            return not old or new.startswith(old + "\n\n")
        old, new = [json.loads(data.decode("utf-8"), object_pairs_hook=json_object)
                    for data in (old, new)]
        old = dict(old, agents=dict(new["agents"], **(old.get("agents") or {})))
        # As text, because 1, 1.0 and true are equal in Python.
        return json.dumps(old, sort_keys=True) == json.dumps(new, sort_keys=True)
    except Exception:
        return False


def read_report(project):
    """The report of an earlier apply, or None."""
    path = os.path.join(project, REPORT_JSON)
    if not safe_target(path, project) or not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            report = json.load(handle)
    except Exception:
        return None
    return report if isinstance(report, dict) else None


def report_entries(report, key):
    """The entries of a list in an earlier report that have the form apply writes."""
    items = report.get(key) if report else None
    return [item for item in (items if isinstance(items, list) else [])
            if isinstance(item, dict) and not any(
                isinstance(item.get(name), (dict, list))
                for name in ("targetRelative", "kind", "path", "line"))]


def undo_step(key, item, project):
    """What undo does with an entry of the report: (step, detail), without doing it.

    "restore" with the bytes of the original, "remove", "missing", "kept" with the reason, or
    "unsafe" when apply does not write such an entry or left another backup."""
    item = item if isinstance(item, dict) else {}
    rel, digest, mode = item.get("target"), item.get("sha256"), item.get("mode", "")
    changed = key == "modifiedFiles"
    if changed:
        known = (isinstance(rel, str) and rel in CHANGED_FILES
                 and item.get("backup") == CHANGED_FILES[rel])
    else:
        known = created_by_apply(item.get("kind"), rel)
    if not known or not isinstance(digest, str) or not isinstance(mode, str):
        return "unsafe", None
    target = os.path.join(project, rel)
    backup = os.path.join(project, CHANGED_FILES[rel]) if changed else target
    if (not no_link(target, project) or not no_link(backup, project)
            or os.path.lexists(backup) and changed and not os.path.isfile(backup)):
        return "unsafe", None
    if not os.path.lexists(target):
        return "missing", None
    if not os.path.isfile(target):
        return "kept", "not a regular file any more; kept as-is"
    if mode and "%04o" % mode_of(target) != mode:
        return "kept", "mode changed since apply; kept as-is (not removed)"
    try:
        with open(target, "rb") as handle:
            data = handle.read()
        if not changed:
            return ("remove", None) if sha_bytes(data) == digest else (
                "kept", "edited since apply; kept as-is (not removed)")
        by_hand = ("kept as-is (not restored from backup). To have the file from before apply back, "
                   "look at %s and copy it over %s by hand if it is your own file" % (CHANGED_FILES[rel], rel))
        # A file that is the original again needs no more than its backup taken away.
        if sha_bytes(data) not in (digest, item.get("originalSha256")):
            return "kept", "edited since apply; " + (
                by_hand if os.path.isfile(backup) else "kept as-is (its backup is gone)")
        if not os.path.isfile(backup):
            return "missing", None
        with open(backup, "rb") as handle:
            original = handle.read()
    except OSError:
        return "unsafe", None
    if sha_bytes(original) != item.get("originalSha256"):
        return "unsafe", None
    if original != data and not only_adds(rel, original, data):
        return "kept", "differs from its backup by more than additions; " + by_hand
    return "restore", original


def prune_empty(directory, project):
    """Remove directory and its parents up to .pi while they are empty; never through a link."""
    while safe_target(directory, project):
        try:
            os.rmdir(directory)
        except OSError:
            break
        directory = os.path.dirname(directory)


def same_bytes(path, other):
    """Whether both are regular files with the same content."""
    try:
        return os.path.isfile(path) and os.path.isfile(other) and sha_file(path) == sha_file(other)
    except OSError:
        return False


def mode_of(path):
    return stat.S_IMODE(os.stat(str(path)).st_mode) & 0o777


def safe_read_text(path):
    with open(str(path), "r", encoding="utf-8") as handle:
        return handle.read()


def walk_no_follow(root, errors=None):
    """Yield (kind, path) with kind file/symlink/dir; never follows symlinks."""
    root = str(root)
    if os.path.islink(root):
        yield ("symlink", root)
        return
    if not os.path.isdir(root):
        return
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            names = sorted(os.listdir(current))
        except OSError:
            if errors is not None:
                errors.append(current)
            continue
        dirs = []
        for name in names:
            path = os.path.join(current, name)
            if os.path.islink(path):
                yield ("symlink", path)
            elif os.path.isdir(path):
                yield ("dir", path)
                dirs.append(path)
            else:
                yield ("file", path)
        for directory in reversed(dirs):
            stack.append(directory)


# ---------------------------------------------------------------------------
# YAML frontmatter parser / serializer (subset sufficient for Claude/Pi files)

class FrontmatterError(ValueError):
    pass


def _strip_yaml_comment(text):
    quote = None
    escape = False
    for index, ch in enumerate(text):
        if escape:
            escape = False
            continue
        if quote:
            if quote == '"' and ch == "\\":
                escape = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"'):
            quote = ch
        elif ch == "#" and (index == 0 or text[index - 1] in " \t"):
            return text[:index].rstrip()
    return text


def parse_scalar(raw):
    s = raw.strip()
    if not s:
        return ""
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        inner = s[1:-1]
        if s[0] == "'":
            return inner.replace("''", "'")
        try:
            return json.loads(s)
        except Exception:
            return (inner.replace('\\"', '"').replace("\\n", "\n")
                    .replace("\\t", "\t").replace("\\\\", "\\"))
    return _strip_yaml_comment(s).strip()


def split_flow_items(inner):
    items, buf = [], []
    quote = None
    escape = False
    depth = 0
    for ch in inner:
        if escape:
            buf.append(ch)
            escape = False
            continue
        if quote:
            buf.append(ch)
            if quote == '"' and ch == "\\":
                escape = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"'):
            quote = ch
            buf.append(ch)
        elif ch in "[{":
            depth += 1
            buf.append(ch)
        elif ch in "]}":
            depth -= 1
            buf.append(ch)
        elif ch == "," and depth == 0:
            items.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        items.append(tail)
    return items


def parse_flow_list(text):
    inner = text.strip()
    if inner.startswith("[") and inner.endswith("]"):
        inner = inner[1:-1]
    if not inner.strip():
        return []
    out = []
    for item in split_flow_items(inner):
        item = item.strip()
        if item.startswith("[") and item.endswith("]"):
            out.append(parse_flow_list(item))
        else:
            out.append(parse_scalar(item))
    return out


def parse_flow_map(text):
    inner = text.strip()
    if inner.startswith("{") and inner.endswith("}"):
        inner = inner[1:-1]
    result = OrderedDict()
    if not inner.strip():
        return result
    for item in split_flow_items(inner):
        if ":" not in item:
            continue
        key, value = item.split(":", 1)
        result[str(parse_scalar(key))] = parse_scalar(value)
    return result


def _indent_of(line):
    return len(line) - len(line.lstrip(" "))


def _parse_block_scalar(lines, index, key_indent, indicator):
    # lines: list of (text, line_no); index at first line after indicator
    n = len(lines)
    start = index
    collected = []
    min_indent = None
    while index < n:
        text, _ = lines[index]
        if text.strip() == "":
            collected.append((text, index))
            index += 1
            continue
        ind = _indent_of(text)
        if ind <= key_indent:
            break
        if min_indent is None or ind < min_indent:
            min_indent = ind
        collected.append((text, index))
        index += 1
    if min_indent is None:
        min_indent = key_indent + 1
    # Drop trailing blank lines only for non-keep chomping semantics below.
    raw = []
    for text, _ in collected:
        if text.strip() == "":
            raw.append("")
        else:
            raw.append(text[min_indent:] if len(text) >= min_indent else "")
    while raw and raw[-1] == "" and not indicator.endswith("+"):
        raw.pop()
    style = indicator[0]
    chomp = "-" if "-" in indicator else ("+" if "+" in indicator else "")
    if style == "|":
        value = "\n".join(raw)
    else:
        out = []
        prev = False
        for line in raw:
            if line == "":
                out.append("\n")
                prev = False
            elif line.startswith((" ", "\t")):
                if prev:
                    out.append("\n")
                out.append(line)
                prev = True
            else:
                if prev:
                    out.append(" ")
                out.append(line)
                prev = True
        value = "".join(out)
    if chomp == "-":
        value = value.rstrip("\n")
    elif chomp == "+":
        if raw:
            value = value + "\n"
    else:
        if value.strip():
            value = value.rstrip("\n") + "\n"
        else:
            value = ""
    return value, index


def _skip_yaml_blanks(lines, index):
    n = len(lines)
    while index < n:
        text = lines[index][0]
        if text.strip() == "" or text.lstrip().startswith("#"):
            index += 1
            continue
        break
    return index


def _parse_yaml_value(lines, index, key_indent, raw):
    """Parse the value after ``key:`` using the nested YAML subset."""
    n = len(lines)
    raw = raw.strip()
    if raw and re.match(r"^[>|][+-]?[0-9]*$", raw):
        return _parse_block_scalar(lines, index, key_indent, raw)
    if raw.startswith("[") and not raw.rstrip().endswith("]"):
        joined = raw
        while index < n and not joined.rstrip().endswith("]"):
            joined += " " + lines[index][0].strip()
            index += 1
        return parse_flow_list(joined), index
    if raw.startswith("[") and raw.rstrip().endswith("]"):
        return parse_flow_list(raw), index
    if raw.startswith("{") and raw.rstrip().endswith("}"):
        return parse_flow_map(raw), index
    if raw == "":
        probe = _skip_yaml_blanks(lines, index)
        if probe < n and _indent_of(lines[probe][0]) > key_indent:
            if lines[probe][0].lstrip().startswith("-"):
                return _parse_block_list(lines, probe, key_indent)
            return _parse_nested_map(lines, probe, key_indent)
        return "", index
    if raw[0] in ("'", '"') and not (len(raw) >= 2 and raw[-1] == raw[0]):
        quote = raw[0]
        joined = raw
        while index < n:
            joined += "\n" + lines[index][0].strip()
            index += 1
            if joined.rstrip().endswith(quote):
                break
        return parse_scalar(joined.replace("\n", " ")), index
    return parse_scalar(raw), index


def _parse_block_list(lines, index, key_indent):
    items = []
    n = len(lines)
    item_indent = None
    while index < n:
        text, _ = lines[index]
        if text.strip() == "" or text.lstrip().startswith("#"):
            index += 1
            continue
        ind = _indent_of(text)
        if ind <= key_indent:
            break
        stripped = text.lstrip()
        if not stripped.startswith("-"):
            break
        if item_indent is None:
            item_indent = ind
        if ind != item_indent:
            if ind < item_indent:
                break
            index += 1
            continue
        dash_index = len(text) - len(stripped)
        raw = stripped[1:]
        if raw.startswith(" "):
            raw = raw[1:]
        raw = raw.strip()
        index += 1
        if raw == "":
            probe = _skip_yaml_blanks(lines, index)
            if probe < n and _indent_of(lines[probe][0]) > item_indent:
                if lines[probe][0].lstrip().startswith("-"):
                    value, index = _parse_block_list(lines, probe, item_indent)
                else:
                    value, index = _parse_nested_map(lines, probe, item_indent)
                items.append(value)
            else:
                items.append("")
            continue
        key_match = re.match(r"^([A-Za-z0-9_.-]+)\s*:\s*(.*)$", raw)
        looks_like_map = (key_match is not None and
                          not raw.startswith(("[", "{", "'", '"')) and
                          not re.match(r"^[A-Za-z][A-Za-z0-9+.-]*://", raw))
        if looks_like_map:
            key = key_match.group(1)
            val_raw = key_match.group(2).strip()
            key_col = dash_index + 2
            value, index = _parse_yaml_value(lines, index, key_col, val_raw)
            obj = OrderedDict()
            obj[key] = value
            rest, index = _parse_nested_map(lines, index, item_indent)
            for rest_key in rest:
                obj[rest_key] = rest[rest_key]
            items.append(obj)
            continue
        value, index = _parse_yaml_value(lines, index, item_indent, raw)
        items.append(value)
    return items, index


def _parse_nested_map(lines, index, parent_indent):
    result = OrderedDict()
    n = len(lines)
    child_indent = None
    while index < n:
        text, _ = lines[index]
        if text.strip() == "" or text.lstrip().startswith("#"):
            index += 1
            continue
        ind = _indent_of(text)
        if ind <= parent_indent:
            break
        if child_indent is None:
            child_indent = ind
        if ind != child_indent:
            index += 1
            continue
        match = re.match(r"^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$", text)
        if not match:
            index += 1
            continue
        key, value_raw = match.group(1), match.group(2).strip()
        index += 1
        value, index = _parse_yaml_value(lines, index, child_indent, value_raw)
        result[key] = value
    return result, index


def parse_frontmatter_meta(text):
    """Return (OrderedDict fields, body, meta). meta has raw lines and offsets."""
    text = text or ""
    if text.startswith("\ufeff"):
        text = text[1:]
    raw_lines = text.splitlines(True)
    if not raw_lines or raw_lines[0].strip() != "---":
        return OrderedDict(), text, {"start": 0, "end": 0, "lines": []}
    closing = None
    for idx in range(1, len(raw_lines)):
        if raw_lines[idx].strip() == "---":
            closing = idx
            break
    if closing is None:
        return OrderedDict(), text, {"start": 0, "end": 0, "lines": []}
    body = "".join(raw_lines[closing + 1:])
    fm_raw = "".join(raw_lines[1:closing])
    fm_lines = [(line.rstrip("\r\n"), idx + 2) for idx, line in enumerate(raw_lines[1:closing])]
    fields = OrderedDict()
    n = len(fm_lines)
    index = 0
    while index < n:
        text_line, line_no = fm_lines[index]
        stripped = text_line.strip()
        if not stripped or stripped.startswith("#"):
            index += 1
            continue
        if _indent_of(text_line) != 0:
            index += 1
            continue
        match = re.match(r"^([A-Za-z0-9_.-]+)\s*:\s*(.*)$", text_line)
        if not match:
            index += 1
            continue
        key, raw = match.group(1), match.group(2).strip()
        index += 1
        if raw and re.match(r"^[>|][+-]?[0-9]*$", raw):
            value, index = _parse_block_scalar(fm_lines, index, 0, raw)
        elif raw.startswith("[") and not raw.rstrip().endswith("]"):
            joined = raw
            while index < n and not joined.rstrip().endswith("]"):
                joined += " " + fm_lines[index][0].strip()
                index += 1
            value = parse_flow_list(joined)
        elif raw.startswith("[") and raw.rstrip().endswith("]"):
            value = parse_flow_list(raw)
        elif raw.startswith("{") and raw.rstrip().endswith("}"):
            value = parse_flow_map(raw)
        elif raw == "":
            # look ahead for block list or nested map
            probe = index
            while probe < n and (fm_lines[probe][0].strip() == "" or fm_lines[probe][0].lstrip().startswith("#")):
                probe += 1
            if probe < n and _indent_of(fm_lines[probe][0]) > 0:
                if fm_lines[probe][0].lstrip().startswith("-"):
                    value, index = _parse_block_list(fm_lines, probe, 0)
                else:
                    value, index = _parse_nested_map(fm_lines, probe, 0)
            else:
                value = ""
        elif raw[0] in ("'", '"') and not (len(raw) >= 2 and raw[-1] == raw[0]):
            quote = raw[0]
            joined = raw
            while index < n:
                joined += "\n" + fm_lines[index][0].strip()
                index += 1
                if joined.rstrip().endswith(quote):
                    break
            value = parse_scalar(joined.replace("\n", " "))
        else:
            # plain scalar with possible indented continuation lines
            value_parts = [raw]
            while index < n:
                nxt = fm_lines[index][0]
                if nxt.strip() == "":
                    break
                if _indent_of(nxt) <= 0:
                    break
                value_parts.append(nxt.strip())
                index += 1
            value = parse_scalar(" ".join(value_parts))
        fields[key] = value
    meta = {"start": 1, "end": closing + 1, "lines": fm_lines,
            "rawText": fm_raw, "bodyStart": closing + 2}
    return fields, body, meta


def parse_frontmatter(text):
    fields, body, _meta = parse_frontmatter_meta(text)
    return fields, body


PLAIN_SAFE_RX = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_./()+,@%' -]*$")


def _scalar_looks_non_string(s):
    return bool(re.match(r"^(?:true|false|null|~|[-+]?(?:\d+\.?\d*|\.\d+))$", s, re.I))


def yaml_inline_scalar(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    s = "" if value is None else str(value)
    s = " ".join(s.split())
    if s == "":
        return '""'
    if ":" in s and ": " in s:
        return json.dumps(s, ensure_ascii=False)
    if " #" in s or "\t" in s:
        return json.dumps(s, ensure_ascii=False)
    if PLAIN_SAFE_RX.match(s) and not _scalar_looks_non_string(s):
        return s
    return json.dumps(s, ensure_ascii=False)


def dump_frontmatter(fields, flatten_keys=()):
    lines = ["---"]
    for key in fields:
        value = fields[key]
        flatten = key in flatten_keys
        if isinstance(value, dict):
            if not value:
                lines.append("%s: {}" % key)
            else:
                lines.append("%s:" % key)
                for sub_key in value:
                    sub_value = value[sub_key]
                    if isinstance(sub_value, (dict, list)):
                        lines.append("  %s: %s" % (sub_key, json.dumps(
                            sub_value, ensure_ascii=False)))
                    else:
                        lines.append("  %s: %s" % (sub_key, yaml_inline_scalar(sub_value)))
            continue
        if isinstance(value, list):
            if not value:
                lines.append("%s: []" % key)
            elif all(not isinstance(item, (dict, list)) for item in value):
                lines.append("%s: [%s]" % (
                    key, ", ".join(yaml_inline_scalar(item) for item in value)))
            else:
                lines.append("%s:" % key)
                for item in value:
                    if isinstance(item, dict):
                        lines.append("  -")
                        for sub_key in item:
                            lines.append("    %s: %s" % (
                                sub_key, yaml_inline_scalar(item[sub_key])))
                    else:
                        lines.append("  - %s" % yaml_inline_scalar(item))
            continue
        if isinstance(value, (bool, int, float)):
            lines.append("%s: %s" % (key, yaml_inline_scalar(value)))
            continue
        s = "" if value is None else str(value)
        if "\n" in s and not flatten:
            trailing = s.endswith("\n")
            content = s[:-1] if trailing else s
            header = "|" if trailing else "|-"
            lines.append("%s: %s" % (key, header))
            for part in content.split("\n"):
                lines.append(("  " + part) if part else "")
        else:
            lines.append("%s: %s" % (key, yaml_inline_scalar(s)))
    lines.append("---")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# reference / tool scanning

def flatten_whitespace(value):
    return " ".join(str(value or "").split())


def split_string_list(value):
    if isinstance(value, list):
        out = []
        for item in value:
            if isinstance(item, list):
                out.extend(split_string_list(item))
            elif item is not None and str(item).strip():
                out.append(str(item).strip())
        return out
    if value is None:
        return []
    text = str(value).strip()
    if not text:
        return []
    if text.startswith("[") and text.endswith("]"):
        return [str(x).strip() for x in parse_flow_list(text) if str(x).strip()]
    return [part.strip() for part in text.split(",") if part.strip()]


def map_claude_tool_names(value):
    names = split_string_list(value)
    mapped, changes, dropped = [], [], []
    seen = set()
    for name in names:
        if name == "*":
            for tool in PI_BUILTIN_TOOLS:
                if tool not in seen:
                    mapped.append(tool)
                    seen.add(tool)
            changes.append("* -> all built-in Pi tools")
            continue
        if name in CLAUDE_TOOL_MAP:
            target = CLAUDE_TOOL_MAP[name]
            if target not in seen:
                mapped.append(target)
                seen.add(target)
            if target != name:
                changes.append("%s->%s" % (name, target))
            continue
        if name.startswith("mcp__"):
            if name not in seen:
                mapped.append(name)
                seen.add(name)
            continue
        if name in PI_TOOLS:
            if name not in seen:
                mapped.append(name)
                seen.add(name)
            continue
        dropped.append(name)
    return mapped, changes, dropped


def body_line_offset(meta):
    return meta.get("bodyStart", 1)


def _is_mapped_tool_phrase(line, name, start, end):
    """True for phrases like "the Bash tool" whose name maps to a real Pi tool."""
    known = (name in CLAUDE_TOOL_MAP or name in PI_TOOLS or
             name.lower() in PI_TOOLS or name in CLAUDE_TOOL_PI_EQUIVALENT)
    if not known:
        return False
    after = line[end:end + 16]
    if not re.match(r"(?i)^`?\s+tool\b", after):
        return False
    return True


def scan_unknown_tools(source_text, fields_meta, file_rel, source_abs):
    found = []
    if not source_text:
        return found
    lines = source_text.splitlines()
    body_start = fields_meta.get("bodyStart", 1) if fields_meta else 1
    # Scan only the body (frontmatter already handled separately).
    for number, line in enumerate(lines, 1):
        if number < body_start:
            continue
        for name in CLAUDE_UNKNOWN_TOOL_NAMES:
            if name not in line:
                continue
            occurrences = []
            for match in re.finditer(
                    r"(?<![A-Za-z0-9_])%s(?![A-Za-z0-9_])" % re.escape(name), line):
                if _is_mapped_tool_phrase(line, name, match.start(), match.end()):
                    continue
                occurrences.append(match)
            if not occurrences:
                continue
            if name not in STRONG_UNKNOWN_TOOLS:
                # Simple names only count in tool context or backticks.
                if not (("`%s`" % name) in line or
                        re.search(r"(?i)\b(?:the|use|using|with|via|call|calling)\s+%s\b"
                                  % re.escape(name), line) or
                        re.search(r"\b%s\s+tool\b" % re.escape(name), line)):
                    continue
            entry = {"file": file_rel, "source": str(source_abs), "line": number,
                     "name": name,
                     "reason": "name does not exist as a Pi tool; inspect and rewrite this line",
                     "piEquivalent": CLAUDE_TOOL_PI_EQUIVALENT.get(name)}
            found.append(entry)
    return found


def _clean_body_path_token(token):
    token = token.rstrip(".,;:!?)]}'\"")
    if not token or token in (".claude", ".claude/", ".pi", ".pi/"):
        return None
    if any(ch in token for ch in "<>{}$*?[]"):
        return None
    if "..." in token:
        return None
    if ".." in token.split("/"):
        return None
    return token


def scan_leftover_claude_paths(text, file_rel, source_abs, project, line_offset=0,
                               target_rel=None):
    """List real .claude/... paths left in a converted body whose source path exists."""
    found = []
    if not text:
        return found
    seen = set()
    for number, line in enumerate(text.splitlines(), 1):
        for match in CLAUDE_PATH_IN_BODY_RX.finditer(line):
            token = _clean_body_path_token(match.group(0))
            if not token or not token.startswith(".claude/"):
                continue
            key = (number + line_offset, token)
            if key in seen:
                continue
            candidate = os.path.join(os.path.abspath(str(project)), token)
            if not inside(candidate, project):
                continue
            if not os.path.exists(candidate):
                continue
            seen.add(key)
            item = {
                "kind": "body-claude-path",
                "file": file_rel,
                "source": str(source_abs),
                "sourceRelative": file_rel,
                "line": number + line_offset,
                "path": token,
                "exists": True,
                "reason": ("converted body still names %s and that path exists in the "
                           "source; decide whether to rewrite it for Pi or keep a "
                           "Claude-only reference" % token),
            }
            if target_rel:
                item["targetRelative"] = target_rel
            found.append(item)
    return found


def scan_imports(source_text, file_rel, source_abs, meta):
    found = []
    body_start = meta.get("bodyStart", 1) if meta else 1
    for number, line in enumerate(source_text.splitlines(), 1):
        if number < body_start:
            continue
        for match in IMPORT_RX.finditer(line):
            path = match.group(2)
            if not path or path.startswith(("." , "/")):
                # keep relative-looking paths too, but skip lone @
                if not path:
                    continue
            found.append({"file": file_rel, "source": str(source_abs), "line": number,
                          "path": path, "text": "@" + path,
                          "reason": "Pi context files do not expand Claude @path imports; "
                                    "include the file content or read it explicitly"})
    return found


def scan_command_expansions(source_text, file_rel, source_abs, meta):
    shell_lines, file_lines = [], []
    body_start = meta.get("bodyStart", 1) if meta else 1
    for number, line in enumerate(source_text.splitlines(), 1):
        if number < body_start:
            continue
        for match in BANG_RX.finditer(line):
            shell_lines.append({
                "file": file_rel, "source": str(source_abs), "line": number,
                "text": match.group(0), "command": match.group(1),
                "reason": "Claude !`command` expansion does not run in Pi prompt templates"})
        for match in ATFILE_RX.finditer(line):
            file_lines.append({
                "file": file_rel, "source": str(source_abs), "line": number,
                "text": match.group(0), "path": match.group(1),
                "reason": "Claude @file expansion does not run in Pi prompt templates"})
    return shell_lines, file_lines


def rewrite_body_paths(text, converted_skills, converted_agents):
    """Rewrite .claude/skills, .claude/agents and CLAUDE_PROJECT_DIR paths that point
    at converted items. Returns (new_text, rewrites)."""
    rewrites = []
    if not text:
        return text, rewrites
    var = "${CLAUDE_PROJECT_DIR}"
    pi_var = "${PI_WORKFORCE_PROJECT_DIR:-$PWD}"

    def replace_pattern(pattern, replacement_func, label):
        nonlocal text
        new = re.sub(pattern, replacement_func, text)
        if new != text:
            # record a compact before/after at line granularity
            old_lines = text.splitlines()
            new_lines = new.splitlines()
            for idx, (old, cur) in enumerate(zip(old_lines, new_lines), 1):
                if old != cur:
                    rewrites.append({"line": idx, "from": old.strip(), "to": cur.strip(),
                                     "change": label})
            text = new

    # ${CLAUDE_PROJECT_DIR}/.claude/skills/<name>... and agents
    def skill_var(match):
        name = match.group(1)
        if name not in converted_skills:
            return match.group(0)
        return pi_var + "/.pi/skills/" + name

    def agent_var(match):
        name = match.group(1)
        stem = name[:-3] if name.endswith(".md") else name
        if name not in converted_agents and stem not in converted_agents:
            return match.group(0)
        return pi_var + "/.pi/agents/" + name

    for prefix, label in ((re.escape(var), "${CLAUDE_PROJECT_DIR}"),
                          (r"\$CLAUDE_PROJECT_DIR", "$CLAUDE_PROJECT_DIR")):
        replace_pattern(prefix + r"/\.claude/skills/([A-Za-z0-9_.-]+)",
                        skill_var, label + " skill path")
        replace_pattern(prefix + r"/\.claude/agents/([A-Za-z0-9_.-]+)",
                        agent_var, label + " agent path")
        replace_pattern(prefix + r"/\.pi/",
                        lambda m: pi_var + "/.pi/", label + " path")
    # bare .claude/skills/<name> and agents paths (avoid ones already replaced)
    def bare_skill(match):
        name = match.group(1)
        if name not in converted_skills:
            return match.group(0)
        return ".pi/skills/" + name

    def bare_agent(match):
        name = match.group(1)
        stem = name[:-3] if name.endswith(".md") else name
        if name not in converted_agents and stem not in converted_agents:
            return match.group(0)
        return ".pi/agents/" + name

    replace_pattern(r"(?<![\w./-])\.claude/skills/([A-Za-z0-9_.-]+)",
                    bare_skill, "skill path")
    replace_pattern(r"(?<![\w./-])\.claude/agents/([A-Za-z0-9_.-]+)",
                    bare_agent, "agent path")
    return text, rewrites


# ---------------------------------------------------------------------------
# git ignore warnings

def _fallback_gitignore(project, rel):
    path = os.path.join(project, ".gitignore")
    if os.path.islink(path) or not os.path.isfile(path):
        return False
    try:
        lines = safe_read_text(path).splitlines()
    except Exception:
        return False
    rel = rel.replace(os.sep, "/")
    ignored = False
    for raw in lines:
        pattern = raw.strip()
        if not pattern or pattern.startswith("#"):
            continue
        negate = pattern.startswith("!")
        if negate:
            pattern = pattern[1:]
        dir_only = pattern.endswith("/")
        if dir_only:
            pattern = pattern.rstrip("/")
        anchored = pattern.startswith("/")
        if anchored:
            pattern = pattern[1:]
        candidates = [rel]
        if not anchored and "/" not in pattern:
            candidates.extend(rel.split("/"))
        matched = False
        for cand in candidates:
            if dir_only:
                if cand == pattern or rel == pattern or rel.startswith(pattern + "/"):
                    matched = True
                    break
            elif fnmatch.fnmatch(cand, pattern) or fnmatch.fnmatch(rel, pattern):
                matched = True
                break
            elif not anchored and "/" not in pattern and any(
                    fnmatch.fnmatch(part, pattern) for part in rel.split("/")):
                matched = True
                break
        if matched:
            ignored = not negate
    return ignored


def is_git_ignored(project, rel):
    rel = rel.replace(os.sep, "/")
    try:
        own = git_root(project)
        if own is None:
            return _fallback_gitignore(project, rel)
        git, env = git_at(own)
        name = os.path.join(os.path.relpath(os.path.realpath(project), own), rel)
        with open(os.devnull, "r+") as null:
            proc = subprocess.Popen(git + ["check-ignore", "-q", "--", name], env=env,
                                    stdin=null, stdout=null, stderr=null)
            code = proc.wait()
        if code == 0:
            return True
        if code == 1:
            return False
    except Exception:
        pass
    return _fallback_gitignore(project, rel)


def ignored_source_warning(project, source_rel, target_rel):
    try:
        if not is_git_ignored(project, source_rel):
            return None
        if is_git_ignored(project, target_rel):
            return None
    except Exception:
        return None
    return {
        "kind": "ignored-source",
        "source": source_rel,
        "target": target_rel,
        "message": ("source path %s is git-ignored, but the converted target %s is not; "
                    "check .gitignore so generated .pi files are not committed by accident"
                    % (source_rel, target_rel)),
    }


# ---------------------------------------------------------------------------
# MCP conversion with secret redaction

class SecretRedactor(object):
    def __init__(self, server_name):
        self.server_name = server_name
        self.used = set()
        self.variables = []

    def _token_base(self, hint):
        base = re.sub(r"[^A-Za-z0-9]+", "_", str(hint or "")).strip("_").upper()
        if not base or not re.match(r"^[A-Za-z_]", base):
            base = (re.sub(r"[^A-Za-z0-9]+", "_", self.server_name).strip("_").upper()
                    or "MCP") + "_SECRET"
        return base

    def new_variable(self, hint, path, field, reason):
        base = self._token_base(hint)
        name = base
        suffix = 2
        while name in self.used:
            name = "%s_%d" % (base, suffix)
            suffix += 1
        self.used.add(name)
        record = {"variable": name, "path": path, "server": self.server_name,
                  "field": field, "reason": reason}
        self.variables.append(record)
        return "${%s}" % name

    def placeholder_for_existing(self, placeholder, path, field):
        name = placeholder[2:-1]
        record = {"variable": name, "path": path, "server": self.server_name,
                  "field": field, "reason": "already a ${NAME} placeholder in source"}
        if not any(v["variable"] == name and v["path"] == path for v in self.variables):
            self.variables.append(record)
        self.used.add(name)
        return placeholder


def _name_is_sensitive(name):
    text = str(name or "").strip()
    if not text:
        return False
    if SENSITIVE_KEY_RX.search(text) or SENSITIVE_NAME_RX.search(text):
        return True
    return bool(SENSITIVE_FLAG_RX.match("--" + text.lstrip("-")))


def _looks_tokenish(value):
    text = str(value or "").strip()
    if len(text) < 6 or re.search(r"[\s/\\]", text):
        return False
    has_alpha = bool(re.search(r"[A-Za-z]", text))
    has_lower = bool(re.search(r"[a-z]", text))
    has_upper = bool(re.search(r"[A-Z]", text))
    has_digit = bool(re.search(r"\d", text))
    return has_alpha and (has_digit or (has_lower and has_upper))


def _looks_like_url_secret(value):
    if not isinstance(value, str):
        return False
    if URL_SECRET_RX.search(value):
        return True
    if SECRET_WORD_RX.search(value):
        return True
    if "://" in value:
        after = value.split("://", 1)[1]
        authority = re.match(r"^[^/?#]*", after)
        if authority:
            if "@" in authority.group(0):
                return True
            for host_part in re.split(r"[.:]", authority.group(0)):
                if _looks_tokenish(host_part):
                    return True
        if "?" in value or "#" in value:
            return True
        pathish = after.split("/", 1)[1] if "/" in after else ""
        for segment in re.split(r"[/?#&=]", pathish):
            if _looks_tokenish(segment) or len(segment.strip()) >= 8:
                return True
    return False


def _text_looks_secret(value):
    """Conservative detector for secret-like text in messages, hooks, and values."""
    if not isinstance(value, str):
        return False
    text = value.strip()
    if not text or PLACEHOLDER_RX.match(text):
        return False
    if TOKEN_VALUE_RX.search(text) or URL_SECRET_RX.search(text):
        return True
    if _looks_tokenish(text):
        return True
    if "://" in text and _looks_like_url_secret(text):
        return True
    for match in re.finditer(
            r"(?i)(?:^|[\s;&|,(])([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(\S+)", text):
        name, raw_value = match.group(1), match.group(2).strip("'\"")
        if _name_is_sensitive(name) and not PLACEHOLDER_RX.match(raw_value):
            return True
    if re.search(
            r"(?i)(?:^|\s)--?[A-Za-z0-9_-]*(?:token|secret|password|passwd|"
            r"api[_-]?key|apikey|auth|key|bearer)[A-Za-z0-9_-]*(?:\s+|=)\S+", text):
        return True
    return False


def _looks_like_header_secret(name, value):
    if not isinstance(value, str):
        return False
    if not value.strip():
        return False
    if PLACEHOLDER_RX.match(value.strip()):
        return False
    # When in doubt whether a header value is a secret, treat it as one.
    return True


def _arg_is_secret_value(flag, value):
    if not isinstance(value, str):
        return False
    if PLACEHOLDER_RX.match(value.strip()):
        return False
    if flag and (SENSITIVE_FLAG_RX.match(flag) or _name_is_sensitive(flag)):
        return True
    if TOKEN_VALUE_RX.search(value):
        return True
    if _looks_like_url_secret(value):
        return True
    if _looks_tokenish(value):
        return True
    if _text_looks_secret(value):
        return True
    return False


def _record_secrets(redactor, report_secrets):
    for item in redactor.variables:
        if item not in report_secrets:
            report_secrets.append(item)


def sanitize_mcp_config(config, report_secrets):
    """Return sanitized deep-copied config; never keep secret values anywhere."""
    if not isinstance(config, dict):
        return config
    servers = config.get("mcpServers")
    if not isinstance(servers, dict):
        # Still sanitize sensitive keys at top level conservatively.
        return _sanitize_generic(config, "mcp", "", report_secrets)
    out = {}
    for key in config:
        if key == "mcpServers":
            continue
        out[key] = _sanitize_generic(config[key], "mcp", key, report_secrets)
    out["mcpServers"] = {}
    for server_name in servers:
        server = servers[server_name]
        redactor = SecretRedactor(server_name)
        if not isinstance(server, dict):
            if isinstance(server, str) and PLACEHOLDER_RX.match(server.strip()):
                out["mcpServers"][server_name] = redactor.placeholder_for_existing(
                    server.strip(), "mcpServers.%s" % server_name, "server")
            else:
                out["mcpServers"][server_name] = redactor.new_variable(
                    server_name + "_CONFIG", "mcpServers.%s" % server_name, "server",
                    "non-object server configuration treated as secret")
            _record_secrets(redactor, report_secrets)
            continue
        clean = {}
        preferred = ["env", "headers", "url", "args"]
        ordered_fields = [f for f in preferred if f in server]
        ordered_fields.extend([f for f in server if f not in ordered_fields])
        for field in ordered_fields:
            value = server[field]
            path_base = "mcpServers.%s.%s" % (server_name, field)
            if field == "env":
                if isinstance(value, dict):
                    env = {}
                    for env_key in value:
                        env_val = value[env_key]
                        path = path_base + "." + env_key
                        if isinstance(env_val, str) and PLACEHOLDER_RX.match(env_val.strip()):
                            env[env_key] = redactor.placeholder_for_existing(
                                env_val.strip(), path, "env")
                        else:
                            env[env_key] = redactor.new_variable(
                                env_key, path, "env", "literal env value treated as secret")
                    clean[field] = env
                elif isinstance(value, str) and PLACEHOLDER_RX.match(value.strip()):
                    clean[field] = redactor.placeholder_for_existing(
                        value.strip(), path_base, "env")
                else:
                    clean[field] = redactor.new_variable(
                        server_name + "_ENV", path_base, "env",
                        "malformed env value treated as secret")
            elif field == "headers":
                if isinstance(value, dict):
                    headers = {}
                    for header_key in value:
                        header_val = value[header_key]
                        path = path_base + "." + header_key
                        if isinstance(header_val, str) and PLACEHOLDER_RX.match(header_val.strip()):
                            headers[header_key] = redactor.placeholder_for_existing(
                                header_val.strip(), path, "headers")
                        elif not isinstance(header_val, str) or _looks_like_header_secret(
                                header_key, header_val):
                            headers[header_key] = redactor.new_variable(
                                header_key, path, "headers",
                                "literal header value treated as secret")
                    clean[field] = headers
                elif isinstance(value, str) and PLACEHOLDER_RX.match(value.strip()):
                    clean[field] = redactor.placeholder_for_existing(
                        value.strip(), path_base, "headers")
                else:
                    clean[field] = redactor.new_variable(
                        server_name + "_HEADERS", path_base, "headers",
                        "malformed headers value treated as secret")
            elif field == "args":
                if not isinstance(value, list):
                    if isinstance(value, str) and PLACEHOLDER_RX.match(value.strip()):
                        clean[field] = redactor.placeholder_for_existing(
                            value.strip(), path_base, "args")
                    else:
                        clean[field] = redactor.new_variable(
                            server_name + "_ARGS", path_base, "args",
                            "malformed args value treated as secret")
                else:
                    args = []
                    pending_flag = None
                    for idx, arg in enumerate(value):
                        path = "%s[%d]" % (path_base, idx)
                        if not isinstance(arg, str):
                            args.append(_sanitize_generic(arg, server_name, path,
                                                          redactor.variables))
                            pending_flag = None
                            continue
                        if PLACEHOLDER_RX.match(arg.strip()):
                            args.append(redactor.placeholder_for_existing(
                                arg.strip(), path, "args"))
                            pending_flag = None
                            continue
                        eq = re.match(r"^(--?[A-Za-z][A-Za-z0-9_-]*)=(.*)$", arg)
                        if eq:
                            flag, eq_value = eq.group(1), eq.group(2)
                            if PLACEHOLDER_RX.match(eq_value.strip()):
                                placeholder = redactor.placeholder_for_existing(
                                    eq_value.strip(), path, "args")
                                args.append(flag + "=" + placeholder)
                            elif _arg_is_secret_value(flag, eq_value):
                                placeholder = redactor.new_variable(
                                    flag.lstrip("-"), path, "args",
                                    "literal argument value treated as secret")
                                args.append(flag + "=" + placeholder)
                            else:
                                args.append(arg)
                            pending_flag = None
                            continue
                        assign = re.match(r"^([A-Za-z_][A-Za-z0-9_.-]*)=(.*)$", arg)
                        if assign:
                            assign_name, assign_value = assign.group(1), assign.group(2)
                            if PLACEHOLDER_RX.match(assign_value.strip()):
                                placeholder = redactor.placeholder_for_existing(
                                    assign_value.strip(), path, "args")
                                args.append(assign_name + "=" + placeholder)
                            elif (_name_is_sensitive(assign_name) or
                                  _arg_is_secret_value(None, assign_value)):
                                placeholder = redactor.new_variable(
                                    assign_name, path, "args",
                                    "literal argument value treated as secret")
                                args.append(assign_name + "=" + placeholder)
                            else:
                                args.append(arg)
                            pending_flag = None
                            continue
                        flag_only = re.match(r"^(--?[A-Za-z][A-Za-z0-9_-]*)$", arg)
                        if flag_only:
                            args.append(arg)
                            pending_flag = arg
                            continue
                        if _arg_is_secret_value(pending_flag, arg):
                            hint = pending_flag.lstrip("-") if pending_flag else (
                                "%s_arg_%d" % (server_name, idx + 1))
                            args.append(redactor.new_variable(
                                hint, path, "args", "literal argument value treated as secret"))
                            pending_flag = None
                            continue
                        args.append(arg)
                        pending_flag = None
                    clean[field] = args
            elif field == "url":
                if isinstance(value, str):
                    if PLACEHOLDER_RX.match(value.strip()):
                        clean[field] = redactor.placeholder_for_existing(
                            value.strip(), path_base, "url")
                    elif _looks_like_url_secret(value) or TOKEN_VALUE_RX.search(value):
                        clean[field] = redactor.new_variable(
                            server_name + "_URL", path_base, "url",
                            "literal secret in url treated as secret")
                    else:
                        clean[field] = value
                elif isinstance(value, str) and PLACEHOLDER_RX.match(value.strip()):
                    clean[field] = redactor.placeholder_for_existing(
                        value.strip(), path_base, "url")
                else:
                    clean[field] = redactor.new_variable(
                        server_name + "_URL", path_base, "url",
                        "non-string url treated as secret")
            elif isinstance(value, (dict, list)):
                clean[field] = _sanitize_generic(value, server_name, path_base,
                                                 redactor.variables)
            elif isinstance(value, str):
                if PLACEHOLDER_RX.match(value.strip()):
                    if _name_is_sensitive(field):
                        clean[field] = redactor.placeholder_for_existing(
                            value.strip(), path_base, field)
                    else:
                        clean[field] = value
                elif _name_is_sensitive(field) or _text_looks_secret(value):
                    clean[field] = redactor.new_variable(
                        field, path_base, field,
                        "sensitive field value treated as secret")
                else:
                    clean[field] = value
            else:
                clean[field] = value
        out["mcpServers"][server_name] = clean
        _record_secrets(redactor, report_secrets)
    return out


def _sanitize_generic(value, server_name, path, secrets_out):
    redactor = SecretRedactor(server_name)
    redactor.variables = secrets_out
    redactor.used = set(item.get("variable") for item in secrets_out
                        if isinstance(item, dict) and item.get("variable"))

    def looks_secret(text):
        return (_text_looks_secret(text) or _looks_tokenish(text)
                or bool(SECRET_WORD_RX.search(str(text or ""))))

    def walk(node, prefix):
        if isinstance(node, dict):
            out = {}
            for key in node:
                child = node[key]
                child_path = prefix + "." + str(key) if prefix else str(key)
                if isinstance(child, str):
                    if PLACEHOLDER_RX.match(child.strip()):
                        if _name_is_sensitive(str(key)):
                            out[key] = redactor.placeholder_for_existing(
                                child.strip(), child_path, "generic")
                        else:
                            out[key] = child
                    elif _name_is_sensitive(str(key)) or looks_secret(child):
                        out[key] = redactor.new_variable(
                            str(key), child_path, "generic",
                            "sensitive value treated as secret")
                    else:
                        out[key] = child
                else:
                    out[key] = walk(child, child_path)
            return out
        if isinstance(node, list):
            return [walk(item, "%s[%d]" % (prefix, idx)) for idx, item in enumerate(node)]
        if isinstance(node, str) and looks_secret(node):
            return redactor.new_variable(
                server_name + "_VALUE", prefix, "generic",
                "secret-like value treated as secret")
        return node

    return walk(value, path)


# ---------------------------------------------------------------------------
# project conversion

def agent_model_row(fields, agent_name, source_rel):
    """Offer an Anthropic project row only when model and effort/thinking are both valid."""
    if not isinstance(fields, dict):
        return None
    model_raw = fields.get("model")
    if model_raw is None:
        return None
    model = str(model_raw).strip()
    if not ANTHROPIC_MODEL_RX.match(model):
        return None
    thinking_raw = fields.get("effort")
    if thinking_raw is None:
        thinking_raw = fields.get("thinking")
    if thinking_raw is None:
        return None
    thinking = str(thinking_raw).strip().lower()
    if thinking not in THINKING_LEVELS:
        return None
    return {"agent": str(agent_name), "model": model, "thinking": thinking,
            "sourceRelative": str(source_rel)}


def _numeric_version(text):
    return tuple(int(part) for part in re.findall(r"\d+", str(text or "")))


def load_agent_model_families():
    """Return (family -> newest model from the agent model map, error string)."""
    explicit = os.environ.get("PWF_AGENT_MODELS_FILE")
    if explicit:
        path = Path(explicit)
    else:
        path = Path(__file__).resolve().parents[1] / "data" / "agent-models.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as error:
        return {}, "agent model map %s is unreadable: %s" % (path, error)
    if not isinstance(data, dict):
        return {}, "agent model map %s is not a JSON object" % path
    model_values = []
    agents = data.get("agents")
    if isinstance(agents, dict):
        for row in agents.values():
            if isinstance(row, dict) and isinstance(row.get("model"), str):
                model_values.append(row["model"].strip())
    default_agent = data.get("defaultAgent")
    if isinstance(default_agent, dict) and isinstance(default_agent.get("model"), str):
        model_values.append(default_agent["model"].strip())
    families = {}
    for family in SHORT_MODEL_FAMILIES:
        rx = re.compile(r"^(?:anthropic/)?claude-%s-(.+)$" % re.escape(family), re.I)
        best = None
        for model in model_values:
            match = rx.match(model)
            if not match:
                continue
            version = _numeric_version(match.group(1))
            if not version:
                continue
            if best is None or version > best[0]:
                best = (version, model)
        if best is not None:
            families[family] = best[1]
    return families, None


def newest_pi_haiku_model(output):
    """Pick the newest Claude Haiku model from `pi --list-models` output."""
    best = None
    for line in str(output or "").splitlines():
        parts = line.split()
        if len(parts) < 2:
            continue
        if parts[0].strip().lower() == "provider" and parts[1].strip().lower() == "model":
            continue
        model_token = parts[1].strip().lower()
        if "claude-haiku" not in model_token:
            continue
        base = model_token.rsplit("/", 1)[-1].lstrip("~")
        match = re.match(r"^claude-haiku[-._](.+)$", base)
        if not match:
            continue
        suffix = match.group(1)
        if "latest" in suffix or ":" in suffix:
            continue
        numbers = [int(part) for part in re.findall(r"\d+", suffix)]
        if not numbers:
            continue
        version = tuple(numbers)
        major = numbers[0]
        minor = numbers[1] if len(numbers) > 1 else 0
        normalized = "claude-haiku-%d-%d" % (major, minor)
        if best is None or version > best[0]:
            best = (version, normalized)
    return best[1] if best is not None else None


def _choice_names(value):
    """Normalize a repeated CLI/API choice option to a set of names."""
    names = set()
    if isinstance(value, dict):
        for key, enabled in value.items():
            if enabled and str(key).strip():
                names.add(str(key).strip())
        return names
    if not value:
        return names
    if isinstance(value, str):
        value = [value]
    for item in value:
        for part in str(item).split(","):
            part = part.strip()
            if part:
                names.add(part)
    return names


def hook_dedupe_key(event, matcher, command, args, env):
    payload = [event, matcher, command, args, env]
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"),
                           ensure_ascii=False)
    return sha_bytes(canonical)


_SCRIPT_PATH_RX = re.compile(
    r"^(?:\$\{?CLAUDE_PROJECT_DIR\}?/|\.?\.?/|/)?[A-Za-z0-9_./${}-]+"
    r"\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php|lua|ps1)$")


def _redacted_text(value):
    return "<redacted: contains a secret-like value>"


def _plain_path_like(text):
    return bool(_SCRIPT_PATH_RX.match(str(text).strip()) and
                "=" not in str(text) and "--" not in str(text))


_HOOK_SECRET_TOKEN_RX = re.compile(
    r"(?i)(?:bearer\s+\S+|(?:sk|pk|rk|ghp|gho|ghs|ghu|glpat|xox[baprs]|AIza)"
    r"[-_A-Za-z0-9]{8,})")
_HOOK_SECRET_FLAG_RX = re.compile(
    r"(?i)^--?(?:token|secret|password|passwd|api[_-]?key|apikey|authorization|"
    r"auth|cookie|credential|private[_-]?key|access[_-]?key|bearer|key|sig|"
    r"signature)$")
_HOOK_ASSIGN_RX = re.compile(
    r"(?i)(?:^|[\s;&|,(])([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(\S+)")
_HOOK_PATH_EXTS = (
    ".sh", ".bash", ".zsh", ".py", ".js", ".mjs", ".cjs", ".ts", ".rb",
    ".pl", ".php", ".lua", ".ps1", ".txt", ".json", ".jsonl", ".md",
    ".yaml", ".yml", ".toml", ".lock", ".log",
)


def _hook_token_is_pathlike(token):
    text = str(token or "").strip().strip("'\"")
    if not text:
        return False
    if "/" in text or "\\" in text:
        return True
    if text.startswith(("$", "~", "./", "../", ".")):
        return True
    lower = text.lower()
    return any(lower.endswith(ext) for ext in _HOOK_PATH_EXTS)


def _hook_secret_flag_name(token):
    flag = str(token or "").split("=", 1)[0]
    return bool(_HOOK_SECRET_FLAG_RX.match(flag))


def _hook_command_looks_secret(command):
    """Narrow secret detector for hook commands (no false path/filename hits)."""
    if not isinstance(command, str):
        return False
    text = command.strip()
    if not text:
        return False
    if _plain_path_like(text):
        return False
    if _HOOK_SECRET_TOKEN_RX.search(text):
        return True
    if URL_SECRET_RX.search(text):
        return True
    for match in _HOOK_ASSIGN_RX.finditer(text):
        name, raw_value = match.group(1), match.group(2).strip("'\"")
        if (_name_is_sensitive(name) and raw_value and
                not PLACEHOLDER_RX.match(raw_value)):
            return True
    try:
        tokens = shlex.split(text, posix=True)
    except Exception:
        tokens = [part.strip("'\"") for part in
                  re.findall(r'"[^"]*"|\'[^\']*\'|[^\s;&|()<>]+', text)]
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token in ("&&", "||", ";", "|", "&", "(", ")", "{", "}"):
            index += 1
            continue
        if token.startswith("-") and token not in ("-", "--"):
            if "=" in token:
                flag, value = token.split("=", 1)
                if (_hook_secret_flag_name(flag) and value and
                        not PLACEHOLDER_RX.match(value.strip())):
                    return True
            elif _hook_secret_flag_name(token):
                if index + 1 < len(tokens):
                    value = tokens[index + 1]
                    if (value and not value.startswith("-") and
                            not PLACEHOLDER_RX.match(value.strip()) and
                            not _hook_token_is_pathlike(value)):
                        return True
            index += 1
            continue
        if (not _hook_token_is_pathlike(token) and
                not PLACEHOLDER_RX.match(token.strip()) and
                len(token) >= 16 and _looks_tokenish(token)):
            return True
        index += 1
    return False


def _script_path_looks_secret(value):
    if not isinstance(value, str):
        return False
    if _plain_path_like(value):
        return False
    return _text_looks_secret(value)


def _deny_rule_looks_secret(raw):
    if not isinstance(raw, str):
        return False
    if not _text_looks_secret(raw):
        return False
    match = re.match(r"^([A-Za-z][A-Za-z0-9_]*)\s*\((.*)\)$", raw.strip())
    inner = match.group(2) if match else raw
    if TOKEN_VALUE_RX.search(inner) or URL_SECRET_RX.search(raw):
        return True
    if re.search(r"(?i)(?:token|secret|password|passwd|api[_-]?key|apikey|"
                 r"authorization|cookie|credential)\s*[=:]\s*\S+", raw):
        return True
    return False


def _display_command(command):
    if _hook_command_looks_secret(command):
        return "<redacted: command contains a secret-like value>"
    return command


def _display_text(value):
    if isinstance(value, str) and _text_looks_secret(value):
        return _redacted_text(value)
    return value


def _display_path(value):
    if isinstance(value, str) and _script_path_looks_secret(value):
        return _redacted_text(value)
    return value


def _display_deny_rule(value):
    if _deny_rule_looks_secret(value):
        return _redacted_text(value)
    return value


def _display_args(args):
    out = []
    for item in args or []:
        if isinstance(item, str) and _script_path_looks_secret(item):
            out.append(_redacted_text(item))
        else:
            out.append(item)
    return out


def _display_env(env):
    out = {}
    for key in sorted(env or {}):
        value = env[key]
        if isinstance(value, str) and (_text_looks_secret(value) or
                                       (_name_is_sensitive(str(key)) and
                                        not PLACEHOLDER_RX.match(value.strip()))):
            if _name_is_sensitive(str(key)):
                out[key] = _redacted_text(value)
            else:
                out[key] = _display_text(value)
        else:
            out[key] = value
    return out


def hook_value_looks_secret(command, args, env):
    if _hook_command_looks_secret(command):
        return True
    for item in args or []:
        if isinstance(item, str) and _script_path_looks_secret(item):
            return True
    for key in (env or {}):
        value = env[key]
        if isinstance(value, str):
            if _text_looks_secret(value):
                return True
            if (_name_is_sensitive(str(key)) and value.strip() and
                    not PLACEHOLDER_RX.match(value.strip())):
                return True
    return False


def _hook_script_token(token):
    if not token:
        return False
    tok = str(token).strip()
    if not tok or tok.startswith("-") or "://" in tok:
        return False
    if tok.startswith(("$CLAUDE_PROJECT_DIR/", "${CLAUDE_PROJECT_DIR}/",
                       "./", "../", "/", ".claude/", ".pi/")):
        return True
    if tok.startswith("~"):
        return True
    lower = tok.lower()
    for ext in (".sh", ".bash", ".zsh", ".py", ".js", ".mjs", ".cjs", ".ts",
                ".rb", ".pl", ".php", ".lua", ".ps1"):
        if lower.endswith(ext):
            return True
    return False


HOOK_INTERPRETER_LANGS = {
    "sh": "bash", "bash": "bash", "dash": "bash", "zsh": "bash",
    "ksh": "bash", "fish": "bash",
    "python": "python", "python2": "python", "python3": "python", "py": "python",
    "node": "node", "nodejs": "node",
    "ruby": "ruby", "perl": "perl", "php": "php", "lua": "lua",
    "pwsh": "powershell", "powershell": "powershell",
}
HOOK_INLINE_FLAGS = {
    "python": ("-c", "-m"),
    "node": ("-e", "--eval", "-p", "--print"),
    "bash": ("-c", "-s"),
    "ruby": ("-e",),
    "perl": ("-e", "-E"),
    "php": ("-r",),
    "lua": ("-e",),
    "powershell": ("-Command", "-c", "-EncodedCommand", "-e"),
}
HOOK_OPTION_ARG_FLAGS = {
    "python": ("-X", "-W", "--check-hash-based-pycs"),
    "node": ("-r", "--require", "--loader", "--import", "--experimental-loader",
             "--conditions", "-C", "--inspect-port"),
    "bash": ("-o", "+o", "--rcfile", "--init-file"),
    "ruby": ("-I", "-r", "-C"),
    "perl": ("-I", "-M", "-m"),
}
HOOK_SHELL_SEPARATORS = ("&&", "||", ";", "|", "&", "(", ")", "{", "}")


def _hook_split_shell(command):
    try:
        parts = shlex.split(command, posix=True)
    except Exception:
        parts = [part.strip("'\"") for part in
                 re.findall(r'"[^"]*"|\'[^\']*\'|[^\s;&|()<>]+', command)]
    segments = [[]]
    skip_next = False
    for part in parts:
        if part in HOOK_SHELL_SEPARATORS:
            if segments[-1]:
                segments.append([])
            skip_next = False
            continue
        if part in (">", ">>", "<", "<<", "2>", "2>>", "&>"):
            skip_next = True
            continue
        if skip_next:
            skip_next = False
            continue
        if re.match(r"^\d*[<>]", part):
            continue
        segments[-1].append(part)
    return [segment for segment in segments if segment]


def _interpreter_script_arg(lang, args):
    inline_flags = HOOK_INLINE_FLAGS.get(lang, ())
    with_arg = HOOK_OPTION_ARG_FLAGS.get(lang, ())
    index = 0
    while index < len(args):
        arg = args[index]
        if arg == "--":
            index += 1
            continue
        if arg == "-":
            return None
        if arg in inline_flags:
            return None
        if arg.startswith("-") and not arg.startswith("--"):
            short_inline = [flag for flag in inline_flags
                            if flag.startswith("-") and not flag.startswith("--")
                            and len(flag) == 2]
            if any(flag[1] in arg[1:] for flag in short_inline):
                return None
        if arg in with_arg:
            index += 2
            continue
        if arg.startswith("-"):
            index += 1
            continue
        return arg
    return None


def _analyze_hook_command_scripts(command, args):
    """Return ordered descriptors with role script/interpreter + invocation."""
    command = command if isinstance(command, str) else str(command or "")
    descriptors = []

    def add_descriptor(token, role, invocation):
        token = str(token or "").strip()
        if not token:
            return
        for existing in descriptors:
            if (existing["path"], existing["role"], existing["invocation"]) == (
                    token, role, invocation):
                return
        descriptors.append({"path": token, "role": role,
                            "invocation": invocation})

    def handle_words(words):
        if not words:
            return
        while words and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", words[0]):
            words = words[1:]
        if not words:
            return
        first = words[0]
        base = os.path.basename(first)
        if base == "env":
            rest = words[1:]
            while rest:
                if rest[0] in ("-i", "-0", "--ignore-environment", "--null"):
                    rest = rest[1:]
                    continue
                if rest[0] == "-u" and len(rest) > 1:
                    rest = rest[2:]
                    continue
                if rest[0].startswith("-"):
                    rest = rest[1:]
                    continue
                if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", rest[0]):
                    rest = rest[1:]
                    continue
                break
            if rest:
                handle_words(rest)
            return
        if first in ("source", "."):
            if len(words) > 1 and not words[1].startswith("-"):
                add_descriptor(words[1], "script", "interpreter")
            return
        if base in HOOK_INTERPRETER_LANGS:
            add_descriptor(first, "interpreter", "executable")
            lang = HOOK_INTERPRETER_LANGS[base]
            script = _interpreter_script_arg(lang, words[1:])
            if script:
                add_descriptor(script, "script", "interpreter")
            return
        if _hook_script_token(first) or "/" in first:
            add_descriptor(first, "script", "direct")

    if args:
        handle_words([command.strip()] + [str(arg) for arg in args])
        return descriptors
    for segment in _hook_split_shell(command):
        handle_words(segment)
    return descriptors


def extract_hook_scripts(command, args):
    """Return script/path tokens as written that a hook command invokes."""
    return [item["path"] for item in _analyze_hook_command_scripts(command, args)
            if item.get("role") == "script"]


def _resolve_script_for_check(token, project):
    text = str(token or "").strip()
    if not text:
        return None
    if text.startswith("~/") or text.startswith("$HOME/") or text.startswith(
            "${HOME}/"):
        return None
    text = text.replace("${CLAUDE_PROJECT_DIR}", str(project))
    text = text.replace("$CLAUDE_PROJECT_DIR", str(project))
    if "$" in text:
        return None
    if os.path.isabs(text):
        return os.path.normpath(text)
    return os.path.normpath(os.path.join(str(project), text))


def _bare_command_name(token):
    text = str(token or "").strip()
    if not text:
        return False
    return not any(ch in text for ch in ("/", "\\", "$", "~")) and not text.startswith(".")


def validate_script_token(token, project, mode="direct", role="script"):
    if role == "interpreter" and _bare_command_name(token):
        name = str(token).strip()
        found = shutil.which(name)
        if not found:
            for directory in (os.environ.get("PATH") or "").split(os.pathsep):
                if not directory:
                    continue
                candidate = os.path.join(directory, name)
                if os.path.islink(candidate):
                    status = "symlink"
                    reason = "hook interpreter %s is a symlink" % token
                elif not os.path.exists(candidate):
                    continue
                elif not os.path.isfile(candidate):
                    status = "notRegular"
                    reason = "hook interpreter %s is not a regular file" % token
                elif (os.stat(candidate).st_mode & 0o111) == 0:
                    status = "notExecutable"
                    reason = "hook interpreter %s is not executable" % token
                elif (os.stat(candidate).st_mode & 0o444) == 0:
                    status = "notReadable"
                    reason = "hook interpreter %s is not readable" % token
                else:
                    status = "ok"
                    reason = "hook interpreter %s is present and executable" % token
                return {
                    "path": token, "role": role, "invocation": "executable",
                    "status": status, "reason": reason,
                }
            return {
                "path": token, "role": role, "invocation": "executable",
                "status": "missing",
                "reason": "hook interpreter %s is missing (not found on PATH)" % token,
            }
        return {
            "path": token, "role": role, "invocation": "executable",
            "status": "ok",
            "reason": "hook interpreter %s is present and executable" % token,
        }
    abs_path = _resolve_script_for_check(token, project)
    if abs_path is None:
        return {
            "path": token, "role": role, "invocation": mode,
            "status": "inline",
            "reason": "script path uses an unresolved or home variable; not checked as a file",
        }
    label = "hook interpreter" if role == "interpreter" else "hook script"
    if os.path.islink(abs_path):
        status = "symlink"
        reason = "%s %s is a symlink" % (label, token)
    elif not os.path.exists(abs_path):
        status = "missing"
        reason = "%s %s is missing" % (label, token)
    elif not os.path.isfile(abs_path):
        status = "notRegular"
        reason = "%s %s is not a regular file" % (label, token)
    else:
        bits = os.stat(abs_path).st_mode
        requires_exec = role == "interpreter" or mode == "direct"
        if requires_exec and (bits & 0o111) == 0:
            status = "notExecutable"
            reason = "%s %s is not executable" % (label, token)
        elif (bits & 0o444) == 0:
            status = "notReadable"
            reason = "%s %s is not readable" % (label, token)
        else:
            status = "ok"
            if requires_exec:
                reason = "%s %s is present and executable" % (label, token)
            else:
                reason = ("%s %s is present and readable (run by interpreter)" %
                          (label, token))
    return {"path": token, "role": role, "invocation": mode,
            "status": status, "reason": reason}


def validate_hook_scripts(command, args, project):
    descriptors = _analyze_hook_command_scripts(command, args)
    scripts = [item for item in descriptors if item.get("role") == "script"]
    if not scripts:
        reason = ("inline shell command" if not args
                  else "direct command without a script path")
        return [{"path": None, "role": "inline", "invocation": "inline",
                 "status": "inline", "reason": reason}]
    results = []
    for item in descriptors:
        results.append(validate_script_token(
            item["path"], project,
            mode=item.get("invocation", "direct"), role=item.get("role", "script")))
    return results


def analyze_hook_matcher(event, matcher):
    """Analyze a Claude matcher in the domain of its event."""
    text = "" if matcher is None else str(matcher)
    info = CLAUDE_HOOK_EVENT_INFO.get(
        str(event), {"kind": "unknown", "matchOn": None, "piEvents": []})
    kind = info.get("kind", "unknown")
    stripped = text.strip()
    is_wildcard = stripped in ("", "*")
    tokens = None
    unsupported = []
    matcher_error = None
    is_regex = False
    if is_wildcard:
        tokens = []
    elif re.match(r"^(?:[A-Za-z0-9_\-\s,|]|(?<![^\s,|])\*(?![^\s,|]))+$", text):
        tokens = [part.strip() for part in re.split(r"[|,]", text) if part.strip()]
        if kind == "tool":
            for token in tokens:
                if token == "*":
                    continue
                if token in HOOK_TOOL_MAP:
                    continue
                if re.match(r"^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$", token):
                    continue
                unsupported.append(token)
        elif kind in ("start-source", "compact-trigger", "end-reason",
                      "notification-type"):
            allowed = set(info.get("allowed") or [])
            for token in tokens:
                if token == "*":
                    continue
                if token not in allowed:
                    unsupported.append(token)
        elif kind in ("agent-type", "unknown"):
            pass
    else:
        is_regex = True
        try:
            re.compile(text)
        except re.error as error:
            matcher_error = "invalid matcher regex %r: %s" % (text, error)
        if not matcher_error and kind == "tool":
            for name in sorted(set(list(CLAUDE_UNKNOWN_TOOL_NAMES) + ["Artifact"])):
                if name in HOOK_TOOL_MAP:
                    continue
                if re.search(r"(?<![A-Za-z0-9_])%s(?![A-Za-z0-9_])" % re.escape(name),
                             text):
                    unsupported.append(name)
    wildcard_match = is_wildcard or (tokens is not None and "*" in tokens) or is_regex
    supported_tokens = []
    if tokens is not None:
        for token in tokens:
            if token == "*" or token in unsupported:
                continue
            if kind == "none":
                continue
            supported_tokens.append(token)
    value_map = info.get("valueMap") or {}
    allowed_values = list(info.get("allowed") or []) or None
    pi_events = []
    if kind == "tool":
        pi_events = list(info.get("piEvents") or [])
    elif kind == "agent-type":
        if wildcard_match or supported_tokens:
            pi_events = list(info.get("piEvents") or [])
    elif kind == "none":
        # Claude Code ignores a matcher on an event that has none.
        pi_events = list(info.get("piEvents") or [])
    elif kind in ("start-source", "compact-trigger", "end-reason",
                  "notification-type"):
        if wildcard_match:
            pi_events = list(info.get("piEvents") or [])
        elif supported_tokens:
            if kind == "start-source":
                for token in supported_tokens:
                    ev = (value_map.get(token) or {}).get("piEvent")
                    if ev and ev not in pi_events:
                        pi_events.append(ev)
            else:
                pi_events = list(info.get("piEvents") or [])
    return {
        "kind": kind,
        "matchOn": info.get("matchOn"),
        "tokens": tokens,
        "unsupported": unsupported,
        "invalid": matcher_error,
        "isRegex": is_regex,
        "isWildcard": is_wildcard,
        "wildcardMatch": wildcard_match,
        "supportedTokens": supported_tokens,
        "allowedValues": allowed_values,
        "valueMap": value_map,
        "piEvents": pi_events,
    }


def analyze_claude_matcher(matcher, event="PreToolUse"):
    """Return (exact_tokens_or_None, unsupported_tokens, invalid_reason, is_regex)."""
    result = analyze_hook_matcher(event, matcher)
    return (result["tokens"], result["unsupported"], result["invalid"],
            result["isRegex"])


def unsupported_claude_tool_names():
    names = set(CLAUDE_UNKNOWN_TOOL_NAMES)
    names.update(["Artifact"])
    return sorted(name for name in names if name not in HOOK_TOOL_MAP)


def parse_claude_deny_rule(raw):
    """Return (parsed, supported, not_protected_reason)."""
    if not isinstance(raw, str):
        text = json.dumps(raw, sort_keys=True, ensure_ascii=False)
        return ({"tool": None, "kind": "unknown", "pattern": text,
                 "match": "unreadable"}, False,
                "deny rule value is not a string; unreadable")
    text = raw.strip()
    if not text:
        return ({"tool": None, "kind": "unknown", "pattern": raw,
                 "match": "unreadable"}, False, "deny rule is empty; unreadable")
    if re.match(r"^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$", text):
        return ({"tool": text, "kind": "mcp-exact", "pattern": text,
                 "match": "exact"}, True, None)
    fault = hook_limits.pattern_fault(text)
    if fault:
        return ({"tool": None, "kind": "unknown", "pattern": raw,
                 "match": "unreadable"}, False, fault)
    match = re.match(r"^([A-Za-z][A-Za-z0-9_]*)\s*(?:\((.*)\))?$", text)
    if not match:
        return ({"tool": None, "kind": "unknown", "pattern": raw,
                 "match": "unreadable"}, False,
                "deny rule syntax is not recognized; unreadable")
    tool_raw = match.group(1)
    inner = match.group(2)
    if inner is None:
        mapped = BARE_DENY_TOOL_MAP.get(tool_raw)
        if mapped:
            return ({"tool": mapped, "kind": "tool", "pattern": tool_raw,
                     "match": "exact"}, True, None)
        return ({"tool": tool_raw.lower(), "kind": "tool",
                 "pattern": tool_raw, "match": "exact"}, False,
                "bare deny tool %s has no Pi equivalent" % tool_raw)
    inner_text = inner.strip()
    if not inner_text:
        return ({"tool": tool_raw.lower(), "kind": "unknown", "pattern": inner,
                 "match": "unreadable"}, False,
                "deny rule for %s has an empty pattern; unreadable" % tool_raw)
    if tool_raw.lower() == "bash":
        if inner_text.endswith(":*"):
            pattern = inner_text[:-2].strip()
            if not pattern:
                return ({"tool": "bash", "kind": "unknown", "pattern": inner,
                         "match": "unreadable"}, False,
                        "Bash deny rule has an empty prefix; unreadable")
            if any(ch in pattern for ch in "*?["):
                return ({"tool": "bash", "kind": "bash-glob",
                         "pattern": pattern, "match": "glob"}, True, None)
            return ({"tool": "bash", "kind": "bash-prefix",
                     "pattern": pattern, "match": "prefix"}, True, None)
        if any(ch in inner_text for ch in "*?["):
            return ({"tool": "bash", "kind": "bash-glob",
                     "pattern": inner_text, "match": "glob"}, True, None)
        return ({"tool": "bash", "kind": "bash-prefix",
                 "pattern": inner_text, "match": "exact"}, True, None)
    if tool_raw in ("Edit", "MultiEdit", "Write", "Read"):
        mapped = {"Edit": "edit", "MultiEdit": "edit",
                  "Write": "write", "Read": "read"}[tool_raw]
        match_kind = "glob" if any(ch in inner_text for ch in "*?[") else "exact"
        return ({"tool": mapped, "kind": "path-glob",
                 "pattern": inner_text, "match": match_kind}, True, None)
    mapped = BARE_DENY_TOOL_MAP.get(tool_raw)
    return ({"tool": mapped or tool_raw.lower(),
             "kind": "tool" if mapped else "unknown",
             "pattern": inner_text,
             "match": "unreadable" if not mapped else "exact"},
            False,
            "deny rule for tool %s is not supported in Pi" % tool_raw)


def flat_text(value):
    """A JSON value as one text that comes out the same in the extension (flatText in
    pwf/plugin/hook-list.ts)."""
    if isinstance(value, str):
        return '"' + value
    if isinstance(value, (int, float)) and not isinstance(value, bool) and abs(value) < float("inf"):
        return hook_limits.milliseconds(value)
    if isinstance(value, list):
        return "[%s]" % "\0".join(flat_text(item) for item in value)
    if isinstance(value, dict):
        return "{%s}" % "\0".join("%s\0%s" % (key, flat_text(value[key])) for key in sorted(value))
    return json.dumps(value)


def settings_hook_key(event, matcher, hook):
    return sha_bytes(flat_text([event, matcher, hook]).encode("utf-8", "replace"))


class Converter(object):
    def __init__(self, project, apply=False, accept_instructions=False,
                 accept_org_chart=False, accept_agents_md=False,
                 accept_model_rows=False, accept_hooks=False,
                 copy_handoffs=None, rename_clashes=None,
                 project_wins=None, keep_clashes=None):
        self.project = os.path.abspath(str(project))
        self.project_wins = _choice_names(project_wins)
        self.keep_clashes = _choice_names(keep_clashes)
        self.rename_clashes = {}
        if isinstance(rename_clashes, dict):
            for key, value in rename_clashes.items():
                if str(key).strip() and str(value).strip():
                    self.rename_clashes[str(key).strip()] = str(value).strip()
        elif rename_clashes:
            if isinstance(rename_clashes, str):
                rename_clashes = [rename_clashes]
            for entry in rename_clashes:
                if "=" not in str(entry):
                    continue
                old, new = str(entry).split("=", 1)
                old, new = old.strip(), new.strip()
                if old and new:
                    self.rename_clashes[old] = new
        self.apply = bool(apply)
        self.accept_agents_md = bool(accept_instructions or accept_agents_md)
        self.accept_instructions = self.accept_agents_md
        self.accept_org_chart = bool(accept_org_chart)
        self.accept_model_rows = bool(accept_model_rows)
        self.accept_hooks = bool(accept_hooks)
        if copy_handoffs is None:
            copy_handoffs = []
        elif isinstance(copy_handoffs, str):
            copy_handoffs = [copy_handoffs]
        self.copy_handoffs = set(
            str(name).strip() for name in copy_handoffs if str(name).strip())
        self.classified = {}
        self.report = {
            "version": 1,
            "tool": "pwf convert",
            "project": self.project,
            "dryRun": not self.apply,
            "apply": self.apply,
            "converted": [],
            "needsDecision": [],
            "notCarried": [],
            "conflicts": [],
            "warnings": [],
            "imports": [],
            "bodyRewrites": [],
            "unknownToolNames": [],
            "hookScripts": [],
            "hooks": [],
            "denyRules": [],
            "unavailable": [],
            "manifest": None,
            "generalNote": GENERAL_HOOK_LIMIT_NOTE,
            "droppedSettings": [],
            "commandShellLines": [],
            "commandFileLines": [],
            "variablesToSet": [],
            "droppedByRule": [],
            "handoffs": [],
            "modifiedFiles": [],
            "created": [],
            "generated": [],
            "unchanged": [],
            "changedSince": [],
            "leftoverClaudePaths": [],
            "bodyPathSourceChecks": [],
            "sourceMissingPaths": [],
        }
        self._global_drops = OrderedDict()
        self._seen_hook_decisions = {}
        self._shipped_skills, self._shipped_agents = shipped_workforce_names()
        self._previous = read_report(self.project)
        self._earlier, self._earlier_left_out = {}, 0
        for key in ("created", "modifiedFiles"):
            items = (self._previous or {}).get(key)
            items = items if isinstance(items, list) else []
            self._earlier[key] = [item for item in items
                                  if undo_step(key, item, self.project)[0] != "unsafe"]
            self._earlier_left_out += len(items) - len(self._earlier[key])
        self._prior_created = {item["target"]: item for item in self._earlier["created"]}
        self._claude_workforce_record_paths = None
        self._planned = []           # dicts: entry, target, data, mode, kind
        self._planned_targets = set()
        self._pending_text = []      # body rewrite / tool scan tasks
        self._context_files = {}     # rel -> {text, meta, entry}
        self._rule_entries = []      # entries + text for proposal
        self._proposal_agents_text = ""
        self._proposed_agents_addition = ""
        self._agent_profiles = []
        self._model_row_candidates = []
        self._model_row_skipped = []
        self._agent_model_families = None
        self._agent_model_families_error = None
        self._agent_model_families_loaded = False
        self._pi_haiku_loaded = False
        self._pi_haiku_model = None
        self._pi_haiku_error = None
        self._handoff_names_seen = set()
        self._converted_skills = set()
        self._converted_agents = set()
        self._workforce_org_chart_seen = False
        self._org_chart_entry = None
        self._context_claude_entry = None
        self._agents_existing_text = ""
        self._claude_existing_text = ""
        self._claude_path = None
        self._agents_path = None
        self._extra_warnings_seen = set()
        self._manifest_hooks = OrderedDict()
        self._manifest_hook_groups = {}
        self._manifest_deny = []
        self._settings_hook_keys = OrderedDict()
        self._manifest_unavailable = []
        self._manifest_source_records = OrderedDict()
        self._manifest_script_validations = []
        self._manifest_settings_files = []
        self._manifest_existing_bytes = None
        self._manifest_existing_data = None
        self._manifest_existing_sha = None
        self._manifest_existing_mode = None
        self._manifest_existing_symlink = False
        self._manifest_bytes = None
        self._manifest_data = None
        self._manifest_conflict = None
        self._manifest_planned = False
        self._secret_warning_sources = set()
        self._load_existing_manifest()

    # -- classification helpers -------------------------------------------
    def _rel(self, path):
        return rel_to(path, self.project)

    def _load_existing_manifest(self):
        path = os.path.join(self.project, CLAUDE_HOOKS_REL)
        if os.path.islink(path):
            self._manifest_existing_symlink = True
            return
        if not os.path.isfile(path):
            return
        try:
            with open(path, "rb") as handle:
                data = handle.read()
            self._manifest_existing_bytes = data
            self._manifest_existing_sha = sha_bytes(data)
            self._manifest_existing_mode = "%04o" % (mode_of(path) & 0o777)
            try:
                self._manifest_existing_data = json.loads(data.decode("utf-8"))
            except Exception:
                self._manifest_existing_data = None
        except Exception:
            self._manifest_existing_bytes = None

    def _short_alias_model(self, alias):
        if not self._agent_model_families_loaded:
            self._agent_model_families_loaded = True
            self._agent_model_families, self._agent_model_families_error = (
                load_agent_model_families())
        if self._agent_model_families_error:
            return None, self._agent_model_families_error
        model = self._agent_model_families.get(alias)
        if not model:
            return None, "no %s family model in the agent model map" % alias
        return model, None

    def _pi_haiku(self):
        if self._pi_haiku_loaded:
            return self._pi_haiku_model, self._pi_haiku_error
        self._pi_haiku_loaded = True
        try:
            proc = subprocess.Popen(
                ["pi", "--list-models"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                universal_newlines=True)
        except Exception as error:
            self._pi_haiku_error = "could not run pi --list-models: %s" % error
            return None, self._pi_haiku_error
        try:
            try:
                output, error_output = proc.communicate(timeout=30)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate()
                self._pi_haiku_error = "pi --list-models timed out"
                return None, self._pi_haiku_error
        except Exception as error:
            self._pi_haiku_error = "could not read pi --list-models output: %s" % error
            return None, self._pi_haiku_error
        if proc.returncode != 0:
            detail = (error_output or "").strip().splitlines()
            self._pi_haiku_error = "pi --list-models failed (%s)" % (
                detail[0] if detail else "exit code %d" % proc.returncode)
            return None, self._pi_haiku_error
        model = newest_pi_haiku_model(output)
        if not model:
            self._pi_haiku_error = "Pi's model list has no Claude Haiku model"
            return None, self._pi_haiku_error
        self._pi_haiku_model = model
        return model, None

    def _agent_model_row_and_skip(self, fields, agent_name, source_rel):
        if not isinstance(fields, dict):
            return None, None
        model_raw = fields.get("model")
        if model_raw is None:
            return None, None
        raw_model = str(model_raw).strip()
        if not raw_model:
            return None, None
        lower = raw_model.lower()
        if lower == "inherit":
            return None, None
        source_rel = str(source_rel)

        def skipped(reason):
            return None, OrderedDict([
                ("agent", str(agent_name)),
                ("model", raw_model),
                ("reason", reason),
                ("sourceRelative", source_rel),
            ])

        resolved = raw_model
        if lower in SHORT_MODEL_FAMILIES:
            model, error = self._short_alias_model(lower)
            if error:
                return skipped("could not map short model name %s: %s; no model row" % (
                    raw_model, error))
            resolved = model
        elif lower == "haiku":
            model, error = self._pi_haiku()
            if error:
                return skipped("could not resolve haiku from Pi's model list: %s; no model row" % error)
            resolved = model
        elif not ANTHROPIC_MODEL_RX.match(raw_model):
            return skipped(
                "unrecognized model %s; expected a claude-* or anthropic/claude-* name, "
                "or opus/sonnet/haiku/fable/inherit; no model row" % raw_model)
        thinking_raw = fields.get("effort")
        if thinking_raw is None:
            thinking_raw = fields.get("thinking")
        if thinking_raw is None:
            extra = "" if resolved == raw_model else " (resolved to %s)" % resolved
            return skipped("model %s%s has no effort/thinking field; no model row" % (
                raw_model, extra))
        thinking = str(thinking_raw).strip().lower()
        if thinking not in THINKING_LEVELS:
            return skipped(
                "thinking level %s is invalid for model %s (expected one of %s); no model row" % (
                    thinking_raw, raw_model, ", ".join(THINKING_LEVELS)))
        return {"agent": str(agent_name), "model": resolved, "thinking": thinking,
                "sourceRelative": source_rel}, None

    def _claude_workforce_recorded_paths_set(self):
        if self._claude_workforce_record_paths is not None:
            return self._claude_workforce_record_paths
        found = set()
        record = os.path.join(self.project, ".claude", "skills", "workforce",
                              ".installed-external")
        if os.path.isfile(record) and not os.path.islink(record):
            try:
                text = safe_read_text(record)
            except Exception:
                text = ""
            for raw in text.splitlines():
                line = raw.strip()
                if not line or line.startswith("#"):
                    continue
                line = line.replace("\\", "/")
                if line.startswith("${TREE}/"):
                    line = line[len("${TREE}/"):]
                if "/.claude/" in line:
                    line = ".claude/" + line.split("/.claude/", 1)[1]
                elif line.startswith(".claude/"):
                    pass
                else:
                    continue
                found.add(line)
        self._claude_workforce_record_paths = found
        return found

    def _claude_workforce_origin(self, logical_source, resolved_source=None,
                                 text=None, folder=None):
        reasons = []
        paths = [self._rel(logical_source)]
        if resolved_source:
            paths.append(self._rel(resolved_source))
        recorded = self._claude_workforce_recorded_paths_set()
        for rel in paths:
            if rel.startswith(".claude/skills/workforce/") or "/.claude/skills/workforce/" in rel:
                reasons.append("path under .claude/skills/workforce")
            if "claude-workforce" in rel.lower():
                reasons.append("path names claude-workforce")
            if rel in recorded:
                reasons.append(".claude/skills/workforce/.installed-external lists this path")
        if folder:
            for marker in (".installed-external", ".immutable.sha"):
                if os.path.exists(os.path.join(folder, marker)):
                    reasons.append("claude-workforce install record %s" % marker)
        if resolved_source:
            rel_res = self._rel(resolved_source)
            parts = rel_res.split("/")
            if (len(parts) >= 6 and parts[0] == ".claude" and parts[1] == "skills"
                    and parts[3] == "agents" and parts[5] == "AGENT.md"
                    and parts[2] in self._shipped_skills):
                reasons.append("path under shipped skill %s agents folder" % parts[2])
        if text:
            for rx in CLAUDE_WORKFORCE_MARKER_RXS:
                if rx.search(text):
                    reasons.append("claude-workforce marker")
                    break
        return reasons[0] if reasons else None

    def _choice_selected(self, kind, name, choices):
        return (name in choices or ("%s:%s" % (kind, name)) in choices
                or "all" in choices or "*" in choices)

    def _clash_options(self, kind, name):
        """Options for a project-origin clash with a Pi Workforce shipped name.

        Verified on Pi 1.12: a trusted project's .pi/agents and .pi/skills entries
        take precedence over user/installed copies of the same name.  Converting
        writes only project .pi files, never the user/shipped copies.
        """
        if kind == "agent":
            target = ".pi/agents/%s.md" % name
            what = "agent"
        else:
            target = ".pi/skills/%s/" % name
            what = "skill"
        return [
            {
                "choice": "project-wins",
                "recommended": True,
                "label": ("use the project's %s in this project (convert it to %s; it replaces "
                          "Pi's %s there because Pi gives project .pi resources precedence)" % (
                              what, target, what)),
                "flag": "--project-wins %s" % name,
            },
            {
                "choice": "rename",
                "recommended": False,
                "label": "convert it under a new name",
                "flag": "--rename-clash %s=NEW" % name,
            },
            {
                "choice": "keep-pi",
                "recommended": False,
                "label": "keep Pi's",
                "flag": "--keep-clash %s" % name,
            },
        ], target, what

    def _clash_decision_reason(self, kind, name, requested_rename=None):
        options, target, what = self._clash_options(kind, name)
        if requested_rename and requested_rename in (
                self._shipped_skills if kind == "skill" else self._shipped_agents):
            prefix = ("name clash with Pi Workforce shipped %s '%s': requested rename '%s' "
                      "is also shipped by Pi Workforce" % (kind, name, requested_rename))
        else:
            prefix = ("name clash with Pi Workforce shipped %s '%s'" % (kind, name))
        return ("%s: choose recommended --project-wins %s (use the project's copy in this "
                "project at %s; it replaces Pi's %s there), --rename-clash %s=NEW (convert "
                "under a new name), or --keep-clash %s (keep Pi's); not converted until you "
                "choose" % (prefix, name, target, what, name, name))

    def _skip_shipped_name_clash(self, kind, names, logical_source, resolved_source=None,
                                 text=None, folder=None):
        shipped = self._shipped_skills if kind == "skill" else self._shipped_agents
        clashes = sorted(set(name for name in names if name and name in shipped))
        if not clashes:
            return False, None
        name = clashes[0]
        origin = self._claude_workforce_origin(
            logical_source, resolved_source=resolved_source, text=text, folder=folder)
        if origin:
            reason = ("Pi Workforce has its own %s named '%s' (project copy comes from "
                      "claude-workforce via %s); not converted" % (kind, name, origin))
            targets = []
            if folder and os.path.isdir(folder):
                for walk_kind, path in walk_no_follow(folder):
                    if walk_kind in ("file", "symlink"):
                        targets.append((path, walk_kind))
            elif resolved_source or logical_source:
                targets.append((logical_source, "symlink" if os.path.islink(logical_source)
                                else "file"))
            for path, walk_kind in targets:
                item_kind = kind
                if kind == "skill":
                    rel_in = os.path.relpath(path, folder).replace(os.sep, "/") if folder else ""
                    if rel_in and rel_in != "SKILL.md":
                        item_kind = "skill-file"
                entry = {"kind": item_kind, "name": name, "shippedName": name,
                         "nameClash": True, "claudeWorkforceOrigin": origin,
                         "reason": reason}
                if walk_kind == "symlink":
                    try:
                        entry["linkTarget"] = os.readlink(path)
                    except OSError:
                        pass
                self.add_not_carried(entry, path)
            return True, None

        # Project's own copy clashing with a Pi Workforce shipped name.
        if self._choice_selected(kind, name, self.project_wins):
            return False, None
        rename_to = self.rename_clashes.get(name)
        if rename_to and rename_to not in shipped:
            return False, rename_to
        targets = []
        if folder and os.path.isdir(folder):
            for walk_kind, path in walk_no_follow(folder):
                if walk_kind in ("file", "symlink"):
                    targets.append((path, walk_kind))
        elif resolved_source or logical_source:
            targets.append((logical_source, "symlink" if os.path.islink(logical_source)
                            else "file"))
        if self._choice_selected(kind, name, self.keep_clashes):
            reason = ("kept Pi's copy of %s '%s' by explicit --keep-clash choice; project "
                      "copy not converted" % (kind, name))
            for path, walk_kind in targets:
                item_kind = kind
                if kind == "skill":
                    rel_in = os.path.relpath(path, folder).replace(os.sep, "/") if folder else ""
                    if rel_in and rel_in != "SKILL.md":
                        item_kind = "skill-file"
                entry = {"kind": item_kind, "name": name, "shippedName": name,
                         "nameClash": True, "choice": "keep-pi", "reason": reason}
                if walk_kind == "symlink":
                    try:
                        entry["linkTarget"] = os.readlink(path)
                    except OSError:
                        pass
                self.add_not_carried(entry, path)
            return True, None

        options, target_rel, what = self._clash_options(kind, name)
        entry = {
            "kind": kind,
            "name": name,
            "shippedName": name,
            "nameClash": True,
            "claudeWorkforceOrigin": None,
            "options": options,
            "recommendedChoice": "project-wins",
            "reason": self._clash_decision_reason(kind, name, requested_rename=rename_to),
        }
        if kind == "skill":
            # One decision for the whole skill folder, never one per file.
            if not self.add_needs(entry, logical_source):
                return True, None
            for path, walk_kind in targets:
                if os.path.abspath(path) == os.path.abspath(logical_source):
                    continue
                child = {
                    "kind": "skill-file",
                    "skill": name,
                    "skillNeedsDecision": True,
                    "reason": ("part of skill '%s' whose name clashes with Pi Workforce's copy; "
                               "not copied until the skill decision is made (see %s)" % (
                                   name, self._rel(logical_source))),
                }
                if walk_kind == "symlink":
                    try:
                        child["linkTarget"] = os.readlink(path)
                    except OSError:
                        pass
                self.add_not_carried(child, path)
            return True, None
        self.add_needs(entry, logical_source)
        return True, None

    def _stamp(self, entry, source):
        source = str(source)
        entry["source"] = source
        entry["sourceRelative"] = self._rel(source)
        return entry

    def _unique_classified(self, source):
        rel = self._rel(source)
        if rel in self.classified:
            return False
        self.classified[rel] = True
        return True

    def add_converted(self, entry, source):
        if not self._unique_classified(source):
            return False
        self._stamp(entry, source)
        self.report["converted"].append(entry)
        return True

    def add_needs(self, entry, source):
        return self.add_needs_entry(entry, source, classify=True)

    def add_needs_entry(self, entry, source, classify=True):
        if classify and not self._unique_classified(source):
            return False
        self._stamp(entry, source)
        self.report["needsDecision"].append(entry)
        return True

    def add_not_carried(self, entry, source):
        if not self._unique_classified(source):
            return False
        self._stamp(entry, source)
        self.report["notCarried"].append(entry)
        return True

    def note_global_drop(self, field, reason, source):
        if field not in self._global_drops:
            self._global_drops[field] = {"field": field, "reason": reason, "sources": []}
        rel = self._rel(source)
        if rel not in self._global_drops[field]["sources"]:
            self._global_drops[field]["sources"].append(rel)

    def add_warning(self, warning):
        key = (warning.get("kind"), warning.get("source"), warning.get("target"))
        if key in self._extra_warnings_seen:
            return
        self._extra_warnings_seen.add(key)
        self.report["warnings"].append(warning)

    # -- target planning ---------------------------------------------------
    def plan_write(self, kind, source, target, data, mode, entry):
        project = self.project
        target = os.path.abspath(target)
        source_rel = self._rel(source)
        target_rel = self._rel(target)
        if not safe_target(target, project):
            entry["reason"] = "unsafe target path (outside .pi or through a symlink)"
            self.add_needs(entry, source)
            return False
        if os.path.islink(target) or os.path.exists(target) or target in self._planned_targets:
            owned = self._prior_created.get(target_rel)
            if target not in self._planned_targets and owned:
                unchanged = False
                if not os.path.islink(target) and os.path.isfile(target):
                    try:
                        unchanged = sha_file(target) == owned.get("sha256")
                    except OSError:
                        unchanged = False
                    if unchanged and owned.get("mode"):
                        unchanged = ("%04o" % (mode_of(target) & 0o777)) == owned.get("mode")
                if unchanged:
                    reason = "already converted, unchanged"
                    status = "unchanged"
                    self.report["unchanged"].append({
                        "kind": kind, "source": str(source),
                        "sourceRelative": source_rel, "target": target,
                        "targetRelative": target_rel, "reason": reason})
                else:
                    reason = "changed since, left alone"
                    status = "changed-since"
                    self.report["changedSince"].append({
                        "kind": kind, "source": str(source),
                        "sourceRelative": source_rel, "target": target,
                        "targetRelative": target_rel, "reason": reason})
                entry["reason"] = reason
                entry["status"] = status
                entry["converterOwned"] = True
                entry["source"] = str(source)
                entry["sourceRelative"] = source_rel
                entry["target"] = target
                entry["targetRelative"] = target_rel
                entry["conflict"] = False
                self.add_needs(entry, source)
                return False
            reason = "conflict: target exists; not overwritten"
            conflict = {"kind": kind, "source": str(source), "sourceRelative": source_rel,
                        "target": target, "targetRelative": target_rel, "reason": reason,
                        "conflict": True}
            self.report["conflicts"].append(conflict)
            entry["reason"] = reason
            entry["target"] = target
            entry["targetRelative"] = target_rel
            entry["conflict"] = True
            self.add_needs(entry, source)
            return False
        entry["target"] = target
        entry["targetRelative"] = target_rel
        if isinstance(data, str):
            data = data.encode("utf-8")
        entry["sha256"] = sha_bytes(data)
        entry["mode"] = "%04o" % (mode & 0o777)
        warning = ignored_source_warning(project, source_rel, target_rel)
        if warning:
            entry.setdefault("warnings", []).append(warning)
            self.add_warning(warning)
        if not self.add_converted(entry, source):
            return False
        self._planned_targets.add(target)
        self._planned.append({"entry": entry, "target": target, "data": data,
                              "mode": mode & 0o777, "kind": kind})
        return True

    # -- phase: skills -----------------------------------------------------
    def process_skills(self):
        skills_root = os.path.join(self.project, ".claude", "skills")
        if not os.path.isdir(skills_root) or os.path.islink(skills_root):
            return
        for child_name in sorted(os.listdir(skills_root)):
            child = os.path.join(skills_root, child_name)
            if os.path.islink(child):
                raw_target = os.readlink(child)
                self.add_not_carried({
                    "kind": "skill", "reason": "symlink directory is not followed: %s" % raw_target,
                    "linkTarget": raw_target}, child)
                continue
            if not os.path.isdir(child):
                self.add_not_carried({
                    "kind": "skill",
                    "reason": "not a skill folder; only <name>/SKILL.md folders are converted"},
                    child)
                continue
            skill_file = os.path.join(child, "SKILL.md")
            if not os.path.lexists(skill_file):
                for kind, path in walk_no_follow(child):
                    if kind in ("file", "symlink"):
                        self.add_not_carried({
                            "kind": "skill",
                            "reason": "skill folder has no SKILL.md; not converted"}, path)
                continue
            resolved, link_info, error = resolve_claude_source(skill_file, self.project)
            if error:
                reason = "SKILL.md %s; folder not followed" % error
                for kind, path in walk_no_follow(child):
                    if kind in ("file", "symlink"):
                        entry = {"kind": "skill", "reason": reason}
                        entry.update(link_info)
                        self.add_not_carried(entry, path)
                continue
            if not resolved or not os.path.isfile(resolved):
                for kind, path in walk_no_follow(child):
                    if kind in ("file", "symlink"):
                        self.add_not_carried({
                            "kind": "skill",
                            "reason": "skill folder has no SKILL.md; not converted"}, path)
                continue
            try:
                text = safe_read_text(resolved)
            except Exception:
                text = ""
            fields = parse_frontmatter_meta(text)[0]
            names = [child_name]
            declared = str(fields.get("name", "") or "").strip()
            if declared:
                names.append(declared)
            skipped, rename_to = self._skip_shipped_name_clash(
                "skill", names, skill_file, resolved_source=resolved, text=text,
                folder=child)
            if skipped:
                continue
            self._process_skill_folder(child, child_name, rename_to=rename_to)

    def _process_skill_folder(self, folder, skill_name, rename_to=None):
        target_skill_name = rename_to or skill_name
        target_root = os.path.join(self.project, ".pi", "skills", target_skill_name)
        # Walk explicitly so excluded directories and symlinks are listed.
        entries = []
        stack = [folder]
        while stack:
            current = stack.pop()
            try:
                names = sorted(os.listdir(current))
            except OSError:
                continue
            dirs = []
            for name in names:
                path = os.path.join(current, name)
                rel_in_skill = os.path.relpath(path, folder).replace(os.sep, "/")
                if name in EXCLUDED_SKILL_DIRS:
                    if os.path.islink(path):
                        self.add_not_carried({
                            "kind": "skill-file",
                            "reason": "excluded path %s (symlink not followed): %s" % (
                                name, os.readlink(path))}, path)
                    elif os.path.isdir(path):
                        # List every file inside the excluded dir without reading it.
                        for kind, inner in walk_no_follow(path):
                            if kind == "symlink":
                                self.add_not_carried({
                                    "kind": "skill-file",
                                    "reason": "excluded directory %s (symlink not followed): %s" % (
                                        name, os.readlink(inner))}, inner)
                            elif kind == "file":
                                self.add_not_carried({
                                    "kind": "skill-file",
                                    "reason": "excluded directory %s; not copied" % name},
                                    inner)
                        entries.append(("excluded-dir", path, rel_in_skill, path, {}))
                    else:
                        self.add_not_carried({
                            "kind": "skill-file",
                            "reason": "excluded path %s; not copied" % name}, path)
                    continue
                if os.path.islink(path):
                    actual, link_info, error = resolve_claude_source(path, self.project)
                    if error:
                        entry = {"kind": "skill-file", "reason": error}
                        entry.update(link_info)
                        self.add_not_carried(entry, path)
                        continue
                    entries.append(("file", path, rel_in_skill, actual, link_info))
                    continue
                if os.path.isdir(path):
                    dirs.append(path)
                else:
                    entries.append(("file", path, rel_in_skill, path, {}))
            for directory in reversed(dirs):
                stack.append(directory)
        for kind, path, _rel, actual, link_info in entries:
            if kind == "excluded-dir":
                continue
            try:
                size = os.path.getsize(actual)
            except OSError:
                self.add_not_carried({
                    "kind": "skill-file",
                    "reason": "could not stat file; not copied"}, path)
                continue
            if size > MAX_SKILL_FILE:
                self.add_not_carried({
                    "kind": "skill-file",
                    "reason": "file over 5 MB (%d bytes); not copied" % size}, path)
                continue
            rel_in_skill = os.path.relpath(path, folder).replace(os.sep, "/")
            target = os.path.join(target_root, rel_in_skill)
            if rel_in_skill == "SKILL.md":
                self._convert_skill_md(path, target, actual_source=actual,
                                       link_info=link_info, rename_from=skill_name,
                                       rename_to=rename_to)
            else:
                try:
                    with open(actual, "rb") as handle:
                        data = handle.read()
                except IOError:
                    self.add_not_carried({
                        "kind": "skill-file",
                        "reason": "could not read file; not copied"}, path)
                    continue
                mode = mode_of(actual)
                entry = {"kind": "skill-file", "file": rel_in_skill}
                entry.update(link_info)
                # markdown files in skills can have bodies rewritten / tool names scanned
                if rel_in_skill.lower().endswith(".md"):
                    entry["notes"] = ["supporting markdown copied; body paths/tool names checked"]
                    try:
                        text_data = data.decode("utf-8")
                    except UnicodeDecodeError:
                        text_data = None
                    if text_data is not None and self.plan_write(
                            "skill-file", path, target, data, mode, entry):
                        self._pending_text.append({
                            "entry": entry, "source": path, "target": target,
                            "markdown": True, "mode": mode,
                            "text": text_data, "meta": None,
                            "sourceText": text_data,
                            "sourceMeta": parse_frontmatter_meta(text_data)[2],
                        })
                    continue
                self.plan_write("skill-file", path, target, data, mode, entry)

    def _convert_skill_md(self, source, target, actual_source=None, link_info=None,
                          rename_from=None, rename_to=None):
        actual_source = actual_source or source
        try:
            text = safe_read_text(actual_source)
        except Exception:
            self.add_not_carried({"kind": "skill", "reason": "could not read SKILL.md as UTF-8"}, source)
            return
        fields, body, meta = parse_frontmatter_meta(text)
        field_changes = []
        out_fields = OrderedDict()
        for key in fields:
            value = fields[key]
            if key in ALLOWED_SKILL_FIELDS:
                if key == "allowed-tools":
                    mapped, changes, dropped = map_claude_tool_names(value)
                    out_value = mapped if isinstance(value, list) else ", ".join(mapped)
                    if changes:
                        field_changes.append({
                            "field": "allowed-tools", "action": "changed",
                            "reason": "mapped Claude tool names to Pi tools: "
                                      + ", ".join(changes)})
                    if dropped:
                        field_changes.append({
                            "field": "allowed-tools", "action": "dropped-items",
                            "reason": "unknown tool names removed: " + ", ".join(dropped)})
                    out_fields[key] = out_value
                else:
                    out_fields[key] = value
            else:
                reason = "not a Pi skill frontmatter field"
                if key == "argument-hint":
                    reason = ("Pi skills do not use argument-hint; pass arguments in the "
                              "/skill:name request")
                elif key == "hooks":
                    reason = ("Pi skills have no hooks field; hooks are carried in "
                              ".pi/workforce/claude-hooks.json (or listed unavailable "
                              "if malformed)")
                field_changes.append({"field": key, "action": "dropped", "reason": reason})
        if "description" not in out_fields or not str(out_fields.get("description", "")).strip():
            field_changes.append({
                "field": "description", "action": "warning",
                "reason": "Pi does not load a skill without a description"})
        if rename_to and rename_to != rename_from:
            out_fields["name"] = rename_to
            field_changes.append({
                "field": "name", "action": "changed", "from": rename_from, "to": rename_to,
                "reason": "opted-in rename to avoid a Pi Workforce shipped skill name clash"})
        if "hooks" in fields:
            scope_name = str(out_fields.get("name") or rename_to or rename_from or "").strip()
            self._extract_frontmatter_hooks(
                fields.get("hooks"), self._rel(source), "skill-frontmatter", "skill",
                scope_name)
        front = dump_frontmatter(out_fields, flatten_keys=("description",))
        content = front + body
        entry = {"kind": "skill", "fieldChanges": field_changes,
                 "bodyText": body, "sourceText": text, "sourceMeta": meta}
        if rename_to and rename_to != rename_from:
            entry["renamedFrom"] = rename_from
            entry["renamedTo"] = rename_to
        if link_info:
            entry.update(link_info)
        if self.plan_write("skill", source, target, content, mode_of(actual_source), entry):
            self._pending_text.append({
                "entry": entry, "source": source, "target": target,
                "markdown": True, "mode": mode_of(actual_source),
                "text": body, "front": front, "meta": meta,
                "sourceText": text, "sourceMeta": meta, "is_skill": True,
            })

    # -- phase: agents -----------------------------------------------------
    def process_agents(self):
        agents_root = os.path.join(self.project, ".claude", "agents")
        if not os.path.isdir(agents_root) or os.path.islink(agents_root):
            return
        for name in sorted(os.listdir(agents_root)):
            source = os.path.join(agents_root, name)
            if os.path.islink(source):
                actual, link_info, error = resolve_claude_source(source, self.project)
                if error:
                    entry = {"kind": "agent", "reason": error}
                    entry.update(link_info)
                    self.add_not_carried(entry, source)
                    continue
                resolved, link_info = actual, link_info
            else:
                if os.path.isdir(source):
                    for kind, path in walk_no_follow(source):
                        if kind in ("file", "symlink"):
                            self.add_not_carried({
                                "kind": "agent",
                                "reason": "nested agent folder is not converted; only top-level .md files"},
                                path)
                    continue
                resolved, link_info, error = resolve_claude_source(source, self.project)
                if error:
                    self.add_not_carried({
                        "kind": "agent", "reason": error}, source)
                    continue
            if not name.endswith(".md"):
                self.add_not_carried({
                    "kind": "agent", "reason": "not an agent markdown handbook"}, source)
                continue
            try:
                text = safe_read_text(resolved)
            except Exception:
                text = ""
            fields = parse_frontmatter_meta(text)[0]
            names = [os.path.splitext(name)[0]]
            declared = str(fields.get("name", "") or "").strip()
            if declared:
                names.append(declared)
            skipped, rename_to = self._skip_shipped_name_clash(
                "agent", names, source, resolved_source=resolved, text=text)
            if skipped:
                continue
            target_name = (rename_to + ".md") if rename_to else name
            target = os.path.join(self.project, ".pi", "agents", target_name)
            if self._convert_agent(source, target, name, resolved=resolved,
                                   link_info=link_info, text=text,
                                   rename_to=rename_to):
                self._converted_agents.add(target_name)

    def _convert_agent(self, source, target, filename, resolved=None, link_info=None,
                       text=None, rename_to=None):
        actual_source = resolved or source
        if text is None:
            try:
                text = safe_read_text(actual_source)
            except Exception:
                self.add_not_carried({"kind": "agent", "reason": "could not read as UTF-8"}, source)
                return False
        fields, body, meta = parse_frontmatter_meta(text)
        field_changes = []
        out_fields = OrderedDict()
        mapped_tools = None
        source_tools_present = "tools" in fields
        disallowed_names = split_string_list(fields.get("disallowedTools", ""))
        mapped_disallowed, _dis_changes, dropped_disallowed = map_claude_tool_names(disallowed_names)
        if "tools" in fields:
            mapped_tools, changes, dropped_tools = map_claude_tool_names(fields["tools"])
            if changes:
                field_changes.append({
                    "field": "tools", "action": "changed",
                    "reason": "mapped Claude tool names to Pi tools: " + ", ".join(changes)})
            if dropped_tools:
                field_changes.append({
                    "field": "tools", "action": "dropped-items",
                    "reason": "no Pi equivalent, removed from tools: " + ", ".join(dropped_tools)})
        else:
            mapped_tools = ["read"]

        if "disallowedTools" in fields:
            before = list(mapped_tools)
            mapped_tools = [t for t in mapped_tools if t not in set(mapped_disallowed)]
            removed = [t for t in before if t not in mapped_tools]
            parts = []
            if removed:
                parts.append("removed from tools list: " + ", ".join(removed))
            else:
                parts.append("none of the disallowed tools were in the tools list")
            if dropped_disallowed:
                parts.append("unknown names ignored: " + ", ".join(dropped_disallowed))
            field_changes.append({
                "field": "disallowedTools", "action": "dropped",
                "reason": "Pi has no disallowedTools field; " + "; ".join(parts)})

        # readonly when only read-only tools remain
        readonly_value = None
        if "readonly" in fields:
            readonly_value = str(fields["readonly"]).strip().lower() == "true"
        if mapped_tools is not None:
            all_readonly = all(t in READONLY_TOOLS for t in mapped_tools)
            if all_readonly and readonly_value is not True:
                readonly_value = True
                field_changes.append({
                    "field": "readonly", "action": "added",
                    "reason": "only read-only Pi tools remain after conversion"})
            elif not all_readonly and readonly_value is None:
                readonly_value = False

        has_task = any(t == "subagent" for t in mapped_tools)
        spawn_value = fields.get("spawn")
        if spawn_value is None:
            spawn_value = "true" if has_task else "false"
            if has_task:
                field_changes.append({
                    "field": "spawn", "action": "added",
                    "reason": "Task mapped to subagent; spawn enabled so the role can delegate"})

        for key in fields:
            if key in MODEL_RULE_FIELDS:
                self.note_global_drop(
                    key, "one-model rule: Pi inherits the session provider/model and thinking level",
                    source)
                continue
            if key in ("model", "effort"):
                continue
            if key in ("tools", "disallowedTools", "maxTurns", "skills", "spawn", "steps",
                       "readonly"):
                continue
            if key in ("name", "description"):
                out_fields[key] = fields[key]
                continue
            if key == "hooks":
                field_changes.append({
                    "field": "hooks", "action": "dropped",
                    "reason": ("Pi agents have no hooks field; hooks are carried in "
                               ".pi/workforce/claude-hooks.json (or listed unavailable "
                               "if malformed)")})
                continue
            reason = "not a Pi agent frontmatter field"
            if key == "background":
                reason = ("Claude background agent setting is not a Pi agent handbook field; "
                          "child agents run in the background only when spawned with background")
            field_changes.append({"field": key, "action": "dropped", "reason": reason})

        # required fields first, stable order
        if "name" in fields and str(fields["name"]).strip():
            out_fields["name"] = fields["name"]
        else:
            out_fields["name"] = os.path.splitext(filename)[0]
            field_changes.append({"field": "name", "action": "added",
                                  "reason": "name missing; derived from filename"})
        if rename_to:
            original_name = str(out_fields["name"])
            out_fields["name"] = rename_to
            field_changes.append({
                "field": "name", "action": "changed", "from": original_name, "to": rename_to,
                "reason": "opted-in rename to avoid a Pi Workforce shipped agent name clash"})
        if "description" in fields:
            out_fields["description"] = flatten_whitespace(fields["description"])
            if "\n" in str(fields["description"]):
                field_changes.append({
                    "field": "description", "action": "changed",
                    "reason": "multi-line description folded to one line for Pi agent loader"})
        else:
            out_fields["description"] = ""
            field_changes.append({"field": "description", "action": "warning",
                                  "reason": "Pi agent loader requires a description"})

        if "hooks" in fields:
            scope_name = str(out_fields.get("name") or
                             os.path.splitext(filename)[0]).strip()
            self._extract_frontmatter_hooks(
                fields.get("hooks"), self._rel(source), "agent-frontmatter", "agent",
                scope_name)
        out_fields["tools"] = mapped_tools

        # maxTurns -> steps clamped 1..100
        if "maxTurns" in fields:
            raw_turns = str(fields["maxTurns"]).strip()
            try:
                turns = int(float(raw_turns))
            except ValueError:
                turns = None
            if turns is None:
                field_changes.append({
                    "field": "maxTurns", "action": "changed",
                    "reason": "maxTurns was not an integer; mapped to steps: 1"})
                turns = 1
            elif turns < 1:
                field_changes.append({
                    "field": "maxTurns", "action": "changed",
                    "reason": "maxTurns %d clamped to 1" % turns})
                turns = 1
            elif turns > 100:
                field_changes.append({
                    "field": "maxTurns", "action": "changed",
                    "reason": "maxTurns %d clamped to 100" % turns})
                turns = 100
            out_fields["steps"] = turns
            field_changes.append({
                "field": "maxTurns", "action": "changed", "to": "steps",
                "reason": "Claude maxTurns mapped to Pi steps %d" % turns})
        elif "steps" in fields:
            try:
                steps = int(float(str(fields["steps"]).strip()))
                steps = max(1, min(100, steps))
                out_fields["steps"] = steps
            except ValueError:
                field_changes.append({
                    "field": "steps", "action": "dropped",
                    "reason": "steps was not an integer"})
        if readonly_value is not None:
            out_fields["readonly"] = bool(readonly_value)
        spawn_bool = str(spawn_value).strip().lower() == "true"
        out_fields["spawn"] = spawn_bool

        # skills: -> one line in the body
        skills = split_string_list(fields.get("skills", ""))
        body_prefix = ""
        if skills:
            body_prefix = "Load these skills before acting: %s.\n\n" % ", ".join(skills)
            field_changes.append({
                "field": "skills", "action": "changed",
                "reason": "moved to one body line because Pi agent frontmatter has no skills field"})
        front = dump_frontmatter(out_fields, flatten_keys=("description",))
        full_body = body_prefix + body
        profile = {"name": str(out_fields["name"]),
                   "description": flatten_whitespace(out_fields.get("description", ""))}
        if not any(item.get("name") == profile["name"] for item in self._agent_profiles):
            self._agent_profiles.append(profile)
        entry = {"kind": "agent", "fieldChanges": field_changes,
                 "sourceText": text, "sourceMeta": meta, "bodyText": full_body,
                 "name": profile["name"], "description": profile["description"]}
        if rename_to:
            entry["renamedFrom"] = os.path.splitext(filename)[0]
            entry["renamedTo"] = rename_to
        if link_info:
            entry.update(link_info)
        planned = self.plan_write("agent", source, target, front + full_body,
                                  mode_of(actual_source), entry)
        if planned or (entry.get("converterOwned") and not entry.get("conflict")):
            model_row, model_skipped = self._agent_model_row_and_skip(
                fields, profile["name"], self._rel(source))
            if model_row:
                self._model_row_candidates.append(model_row)
                entry["proposedModelRow"] = {
                    "model": model_row["model"], "thinking": model_row["thinking"]}
            elif model_skipped:
                self._model_row_skipped.append(model_skipped)
        if planned:
            self._pending_text.append({
                "entry": entry, "source": source, "target": target,
                "markdown": True, "mode": mode_of(actual_source),
                "text": full_body, "front": front, "meta": meta,
                "sourceText": text, "sourceMeta": meta, "is_agent": True,
            })
            return True
        return False

    # -- phase: commands ---------------------------------------------------
    def process_commands(self):
        commands_root = os.path.join(self.project, ".claude", "commands")
        if not os.path.isdir(commands_root) or os.path.islink(commands_root):
            return
        for kind, path in walk_no_follow(commands_root):
            if kind == "dir":
                continue
            link_info = {}
            actual = path
            if kind == "symlink":
                actual, link_info, error = resolve_claude_source(path, self.project)
                if error:
                    entry = {"kind": "command", "reason": error}
                    entry.update(link_info)
                    self.add_not_carried(entry, path)
                    continue
            else:
                actual, link_info, error = resolve_claude_source(path, self.project)
                if error:
                    self.add_not_carried({
                        "kind": "command", "reason": error}, path)
                    continue
            rel = os.path.relpath(path, commands_root).replace(os.sep, "/")
            if not rel.endswith(".md"):
                self.add_not_carried({
                    "kind": "command", "reason": "not a markdown command file"}, path)
                continue
            parts = rel[:-3].split("/")
            flat = "-".join(re.sub(r"[^A-Za-z0-9_.-]+", "-", part).strip("-") or "command"
                            for part in parts) + ".md"
            target = os.path.join(self.project, ".pi", "prompts", flat)
            self._convert_command(path, target, rel, flat, actual_source=actual,
                                  link_info=link_info)

    def _convert_command(self, source, target, rel, flat, actual_source=None, link_info=None):
        actual_source = actual_source or source
        try:
            text = safe_read_text(actual_source)
        except Exception:
            self.add_not_carried({"kind": "command", "reason": "could not read as UTF-8"}, source)
            return
        fields, body, meta = parse_frontmatter_meta(text)
        field_changes = []
        out_fields = OrderedDict()
        for key in fields:
            if key in MODEL_RULE_FIELDS:
                self.note_global_drop(
                    key, "one-model rule: Pi inherits the session provider/model and thinking level",
                    source)
                continue
            if key in ALLOWED_COMMAND_FIELDS:
                out_fields[key] = fields[key]
            else:
                field_changes.append({
                    "field": key, "action": "dropped",
                    "reason": "not a Pi prompt template frontmatter field"})
        front = dump_frontmatter(out_fields, flatten_keys=("description", "argument-hint"))
        shell_lines, file_lines = scan_command_expansions(text, self._rel(source), source, meta)
        if shell_lines:
            self.report["commandShellLines"].extend(shell_lines)
        if file_lines:
            self.report["commandFileLines"].extend(file_lines)
        entry = {"kind": "prompt", "fieldChanges": field_changes,
                 "flattenedName": flat, "sourceName": rel,
                 "shellLines": shell_lines, "fileLines": file_lines,
                 "sourceText": text, "sourceMeta": meta}
        if link_info:
            entry.update(link_info)
        if self.plan_write("prompt", source, target, front + body,
                           mode_of(actual_source), entry):
            self._pending_text.append({
                "entry": entry, "source": source, "target": target,
                "markdown": True, "mode": mode_of(actual_source),
                "text": body, "front": front, "meta": meta,
                "sourceText": text, "sourceMeta": meta, "is_command": True,
            })

    # -- phase: rules ------------------------------------------------------
    def process_rules(self):
        rules_root = os.path.join(self.project, ".claude", "rules")
        if not os.path.isdir(rules_root) or os.path.islink(rules_root):
            return
        for kind, path in walk_no_follow(rules_root):
            if kind == "dir":
                continue
            if kind == "symlink":
                self.add_not_carried({
                    "kind": "rule", "reason": "symlink is not followed"}, path)
                continue
            rel = os.path.relpath(path, rules_root).replace(os.sep, "/")
            if not rel.endswith(".md"):
                self.add_not_carried({
                    "kind": "rule", "reason": "not a markdown rule file"}, path)
                continue
            try:
                text = safe_read_text(path)
            except Exception:
                self.add_needs({
                    "kind": "rule", "reason": "could not read rule as UTF-8; decide manually"},
                    path)
                continue
            entry = {
                "kind": "rule",
                "reason": ("Claude .claude/rules/*.md is not loaded by Pi; move the proposed "
                           "text into AGENTS.md or decide to drop it"),
                "ruleFile": rel,
                "proposedAddition": text.strip(),
                "proposedText": text.strip(),
            }
            unknown = scan_unknown_tools(text, parse_frontmatter_meta(text)[2],
                                         self._rel(path), path)
            if unknown:
                entry["unknownToolNames"] = unknown
                self.report["unknownToolNames"].extend(unknown)
            self.add_needs(entry, path)
            self._rule_entries.append((entry, text))

    # -- H1b: Claude hooks / deny manifest --------------------------------
    def _record_manifest_source(self, rel, kind):
        rel = str(rel).replace(os.sep, "/")
        if rel not in self._manifest_source_records:
            self._manifest_source_records[rel] = {
                "file": rel, "kind": kind}

    def _add_manifest_unavailable(self, entry):
        key = json.dumps(entry, sort_keys=True, separators=(",", ":"),
                         ensure_ascii=False)
        for existing in self._manifest_unavailable:
            if json.dumps(existing, sort_keys=True, separators=(",", ":"),
                          ensure_ascii=False) == key:
                return
        self._manifest_unavailable.append(entry)

    def _warn_secret_hook(self, source_rel, event=None, matcher="", script=None,
                          command=None):
        source_rel = str(source_rel).replace(os.sep, "/")
        script_label = script if script else "inline shell command"
        script_label = _display_path(str(script_label))
        event_text = "" if event is None else str(event)
        matcher_text = "" if matcher is None else str(matcher)
        key = (source_rel, event_text, matcher_text, str(script_label),
               sha_bytes(str(command or "")))
        if key in self._secret_warning_sources:
            return
        self._secret_warning_sources.add(key)
        message = (
            "warning: secret-looking hook command in %s "
            "(event=%s matcher=%r script=%s; kept verbatim for execution; "
            "redacted in reports)" % (
                source_rel, event_text, matcher_text, script_label))
        try:
            sys.stderr.write(message + "\n")
            sys.stderr.flush()
        except Exception:
            pass
        self.add_warning({
            "kind": "hook-secret", "source": source_rel,
            "sourceRelative": source_rel, "event": event_text,
            "matcher": matcher_text, "script": script_label,
            "message": message})

    def _own_workflow_hook_token(self, token):
        text = str(token or "").strip()
        if not text:
            return False
        expanded = text
        for prefix in ("${CLAUDE_PROJECT_DIR}/", "$CLAUDE_PROJECT_DIR/"):
            if expanded.startswith(prefix):
                expanded = expanded[len(prefix):]
                break
        if expanded.startswith("./"):
            expanded = expanded[2:]
        expanded = expanded.replace("\\", "/")
        if expanded.startswith(".claude/workforce/hooks/"):
            return True
        if os.path.isabs(text):
            norm = os.path.normpath(text)
            if inside(norm, self.project):
                rel = rel_to(norm, self.project)
                if rel.startswith(".claude/workforce/hooks/"):
                    return True
        return False

    def _hook_candidate_excluded_reason(self, token):
        text = str(token or "").strip()
        if not text:
            return None
        if self._own_workflow_hook_token(text):
            return None
        lower = text.lower()
        if lower.startswith(("~/", "$home/", "${home}/", "$claude_config_dir/",
                             "${claude_config_dir}/", "%userprofile%")):
            return "excluded user-wide hook (home/config path outside the project)"
        expanded = text
        for prefix in ("${CLAUDE_PROJECT_DIR}/", "$CLAUDE_PROJECT_DIR/"):
            if expanded.startswith(prefix):
                expanded = expanded[len(prefix):]
                break
        if expanded.startswith("./"):
            expanded = expanded[2:]
        rel_guess = expanded.replace("\\", "/")
        if "claude-workforce" in lower:
            return "excluded shipped claude-workforce hook"
        if rel_guess.startswith(".claude/skills/workforce/"):
            return "excluded shipped claude-workforce hook"
        if rel_guess in self._claude_workforce_recorded_paths_set():
            return "excluded shipped claude-workforce hook"
        if os.path.isabs(text):
            norm = os.path.normpath(text)
            if inside(norm, self.project):
                rel = rel_to(norm, self.project)
                if rel.startswith(".claude/skills/workforce/"):
                    return "excluded shipped claude-workforce hook"
                if rel in self._claude_workforce_recorded_paths_set():
                    return "excluded shipped claude-workforce hook"
            else:
                if re.search(r"(?:^|/)(?:\.claude|\.config/opencode)/", lower):
                    return "excluded user-wide hook (outside project)"
        return None

    def _hook_excluded_reason(self, command, args):
        candidates = []
        if isinstance(command, str):
            candidates.append(command.strip())
        for arg in args or []:
            if isinstance(arg, str):
                candidates.append(arg.strip())
        for token in extract_hook_scripts(command, args):
            candidates.append(token.strip())
        # First inspect only path-like or first command tokens to avoid
        # excluding ordinary inline commands that mention a path in a message.
        for token in candidates:
            if not token:
                continue
            if not (_hook_script_token(token) or
                    "claude-workforce" in token.lower() or
                    token.startswith(("~/", "$HOME", "${HOME}",
                                      "$CLAUDE_CONFIG_DIR", "${CLAUDE_CONFIG_DIR}"))):
                continue
            reason = self._hook_candidate_excluded_reason(token)
            if reason:
                return reason
        return None

    def _add_hook_script_validation(self, hook_id, event, matcher, source_rel,
                                    validation):
        entry = {
            "hookId": hook_id,
            "event": event,
            "matcher": matcher,
            "source": source_rel,
            "script": validation.get("path"),
            "path": validation.get("path"),
            "role": validation.get("role", "script"),
            "invocation": validation.get("invocation"),
            "status": validation.get("status"),
            "reason": validation.get("reason"),
        }
        key = json.dumps(entry, sort_keys=True, separators=(",", ":"),
                         ensure_ascii=False)
        for existing in self._manifest_script_validations:
            if json.dumps(existing, sort_keys=True, separators=(",", ":"),
                          ensure_ascii=False) == key:
                return
        self._manifest_script_validations.append(entry)

    def _carry_hook_item(self, hook, event, matcher, source_rel, source_abs,
                         origin, scope):
        source_rel = str(source_rel).replace(os.sep, "/")
        if not isinstance(hook, dict):
            self._add_manifest_unavailable({
                "kind": "hook", "event": str(event), "matcher": str(matcher),
                "source": source_rel,
                "reason": "Claude hook entry is not an object; not carried"})
            return None
        hook_type = hook.get("type", "command")
        if "prompt" in hook:
            self._add_manifest_unavailable({
                "kind": "hook", "event": str(event), "matcher": str(matcher),
                "source": source_rel,
                "reason": ("Claude prompt hook is unsupported in Pi; never fires")})
            if not isinstance(hook.get("command"), str):
                return None
        if hook_type != "command":
            self._add_manifest_unavailable({
                "kind": "hook", "event": str(event), "matcher": str(matcher),
                "source": source_rel,
                "reason": ("unsupported Claude hook type %r; not carried" % (
                    hook_type,))})
            return None
        command = hook.get("command")
        if not isinstance(command, str) or command == "":
            self._add_manifest_unavailable({
                "kind": "hook", "event": str(event), "matcher": str(matcher),
                "source": source_rel,
                "reason": "Claude hook has no command string; not carried"})
            return None
        not_protected = []
        unavailable_before = len(self._manifest_unavailable)
        if "prompt" in hook:
            not_protected.append("prompt field is not enforced in Pi")
        # unknown hook fields
        for key in sorted(k for k in hook if k not in HOOK_KNOWN_FIELDS):
            if key == "prompt":
                continue
            self._add_manifest_unavailable({
                "kind": "field", "event": str(event), "matcher": str(matcher),
                "source": source_rel, "field": key,
                "reason": ("unknown Claude hook field %r is not enforced in Pi" % key)})
            not_protected.append("unknown hook field %s" % key)
        args = []
        if "args" in hook:
            raw_args = hook.get("args")
            if isinstance(raw_args, list) and all(isinstance(x, str) for x in raw_args):
                args = list(raw_args)
            else:
                self._add_manifest_unavailable({
                    "kind": "field", "event": str(event), "matcher": str(matcher),
                    "source": source_rel, "field": "args",
                    "reason": "hook args is not a list of strings; not carried as executable args"})
                not_protected.append("malformed args field")
                if isinstance(raw_args, list):
                    args = [x for x in raw_args if isinstance(x, str)]
        env = {}
        if "env" in hook:
            raw_env = hook.get("env")
            if isinstance(raw_env, dict) and all(isinstance(v, str) for v in raw_env.values()):
                env = {str(k): v for k, v in raw_env.items()}
            else:
                self._add_manifest_unavailable({
                    "kind": "field", "event": str(event), "matcher": str(matcher),
                    "source": source_rel, "field": "env",
                    "reason": "hook env is not a mapping of strings; malformed entries ignored"})
                not_protected.append("malformed env field")
                if isinstance(raw_env, dict):
                    env = {str(k): str(v) for k, v in raw_env.items() if isinstance(v, str)}
        timeout_sec = None
        if "timeout" in hook:
            raw_timeout = hook.get("timeout")
            try:
                if isinstance(raw_timeout, bool):
                    raise ValueError("boolean")
                numeric = float(raw_timeout)
                if not 0 < numeric < float("inf"):
                    raise ValueError("not positive")
                timeout_sec = int(numeric) if numeric.is_integer() else numeric
            except (TypeError, ValueError):
                self._add_manifest_unavailable({
                    "kind": "field", "event": str(event), "matcher": str(matcher),
                    "source": source_rel, "field": "timeout",
                    "reason": "hook timeout is not a positive number; using the event default"})
                not_protected.append("malformed timeout field")
        status_message = ""
        if "statusMessage" in hook:
            raw_status = hook.get("statusMessage")
            if isinstance(raw_status, str):
                status_message = raw_status
            else:
                self._add_manifest_unavailable({
                    "kind": "field", "event": str(event), "matcher": str(matcher),
                    "source": source_rel, "field": "statusMessage",
                    "reason": "hook statusMessage is not a string; ignored"})
                not_protected.append("malformed statusMessage field")
                status_message = str(raw_status)
        async_flag = False
        if "async" in hook:
            if isinstance(hook.get("async"), bool):
                async_flag = hook.get("async")
            else:
                self._add_manifest_unavailable({
                    "kind": "field", "event": str(event), "matcher": str(matcher),
                    "source": source_rel, "field": "async",
                    "reason": "hook async is not a boolean; treated as false"})
                not_protected.append("malformed async field")
                async_flag = bool(hook.get("async"))
        async_approved = False
        if "asyncUserApproved" in hook:
            if isinstance(hook.get("asyncUserApproved"), bool):
                async_approved = hook.get("asyncUserApproved")
            else:
                self._add_manifest_unavailable({
                    "kind": "field", "event": str(event), "matcher": str(matcher),
                    "source": source_rel, "field": "asyncUserApproved",
                    "reason": "hook asyncUserApproved is not a boolean; treated as false"})
                not_protected.append("malformed asyncUserApproved field")
                async_approved = bool(hook.get("asyncUserApproved"))
        on_failure = "report"
        if "onFailure" in hook:
            raw_on_failure = hook.get("onFailure")
            if raw_on_failure in ("block", "report"):
                on_failure = raw_on_failure
            else:
                self._add_manifest_unavailable({
                    "kind": "field", "event": str(event), "matcher": str(matcher),
                    "source": source_rel, "field": "onFailure",
                    "reason": "hook onFailure is not block or report; using report"})
                not_protected.append("malformed onFailure field")

        excluded = self._hook_excluded_reason(command, args)
        if excluded:
            self._add_manifest_unavailable({
                "kind": "hook", "event": str(event), "matcher": str(matcher),
                "source": source_rel, "command": _display_command(command),
                "reason": excluded + "; not carried"})
            return None

        event_supported = bool(CLAUDE_HOOK_EVENT_MAP.get(event))
        matcher_info = analyze_hook_matcher(event, matcher)
        pi_events = list(matcher_info.get("piEvents") or [])
        pi_event = pi_events[0] if pi_events else None
        if not event_supported:
            self._add_manifest_unavailable({
                "kind": "event", "event": str(event), "matcher": str(matcher),
                "source": source_rel,
                "reason": ("Claude hook event %s has no Pi hook event; hook never fires" %
                           event)})
            not_protected.append("event %s has no Pi hook event; hook never fires" % event)
        matcher_error = matcher_info.get("invalid")
        if matcher_error:
            self._add_manifest_unavailable({
                "kind": "matcher", "event": str(event), "matcher": str(matcher),
                "source": source_rel, "reason": matcher_error})
            not_protected.append(matcher_error)
        matcher_kind = matcher_info.get("kind", "unknown")
        unsupported_values = list(matcher_info.get("unsupported") or [])
        for value in unsupported_values:
            if matcher_kind == "tool":
                self._add_manifest_unavailable({
                    "kind": "tool", "event": str(event), "matcher": str(matcher),
                    "tool": value, "source": source_rel,
                    "reason": ("Claude tool %s has no Pi equivalent; matcher token never fires in Pi" %
                               value)})
            else:
                self._add_manifest_unavailable({
                    "kind": "matcher", "event": str(event), "matcher": str(matcher),
                    "value": value, "matcherKind": matcher_kind,
                    "source": source_rel,
                    "reason": ("Claude %s matcher value %r is not valid for this event; "
                               "token never matches in Pi" % (event, value))})
        if unsupported_values:
            if matcher_kind == "tool":
                not_protected.append(
                    "matcher includes unsupported Claude tool(s): %s" %
                    ", ".join(unsupported_values))
            else:
                not_protected.append(
                    "matcher includes unsupported %s value(s): %s" %
                    (event, ", ".join(unsupported_values)))
        carried = True
        tokens = matcher_info.get("tokens")
        supported_tokens = list(matcher_info.get("supportedTokens") or [])
        wildcard_match = bool(matcher_info.get("wildcardMatch"))
        if matcher_error:
            carried = False
        limit_fault = None if matcher_error or not event_supported else hook_limits.hook_fault({
            "event": event, "matcher": matcher, "command": command, "args": args, "env": env,
            "timeoutSec": timeout_sec, "async": async_flag, "onFailure": on_failure, "scope": scope})
        if not limit_fault and len(self._manifest_hooks) >= hook_limits.MAX_HOOKS:
            limit_fault = "it is beyond the first %d hooks" % hook_limits.MAX_HOOKS
        if limit_fault:
            carried = False
            self._add_manifest_unavailable({
                "kind": "hook", "event": str(event), "matcher": str(matcher),
                "source": source_rel, "reason": "Pi cannot run this hook: %s" % limit_fault})
            not_protected.append("Pi cannot run this hook: %s" % limit_fault)
        if not event_supported:
            carried = False
        if matcher_kind in ("tool", "start-source", "compact-trigger",
                              "end-reason", "notification-type"):
            if tokens is not None and not wildcard_match and not supported_tokens:
                carried = False
        if async_flag and event == "PreToolUse":
            self._add_manifest_unavailable({
                "kind": "async", "event": str(event), "matcher": str(matcher),
                "source": source_rel,
                "reason": ("async PreToolUse hook runs beside the call and cannot block "
                           "the tool call in Pi")})
            not_protected.append(
                "async PreToolUse hook cannot block the tool call in Pi")

        script_validations = validate_hook_scripts(command, args, self.project)
        fault_statuses = ("missing", "notExecutable", "notReadable",
                          "notRegular", "symlink")
        for validation in script_validations:
            if validation.get("status") in fault_statuses:
                self._add_manifest_unavailable({
                    "kind": "script", "event": str(event), "matcher": str(matcher),
                    "source": source_rel, "script": validation.get("path"),
                    "role": validation.get("role", "script"),
                    "status": validation.get("status"),
                    "reason": validation.get("reason")})

        if hook_value_looks_secret(command, args, env):
            secret_script = None
            for validation in script_validations:
                if validation.get("path") and validation.get("role") == "script":
                    secret_script = validation.get("path")
                    break
            if secret_script is None:
                for validation in script_validations:
                    if validation.get("path"):
                        secret_script = validation.get("path")
                        break
            self._warn_secret_hook(source_rel, event, matcher,
                                   secret_script, command)

        dedupe = hook_dedupe_key(event, matcher, command, args, env)
        scope_key = (scope.get("kind"), scope.get("name"))
        group_key = (dedupe, scope_key)
        if group_key in self._manifest_hook_groups:
            existing = self._manifest_hook_groups[group_key]
            if source_rel not in existing["sources"]:
                existing["sources"].append(source_rel)
            return existing
        hook_id = "hook-" + dedupe[:8]
        if any(item.get("id") == hook_id for item in self._manifest_hooks.values()):
            alt_seed = "%s|%s|%s|%s" % (dedupe, scope.get("kind"),
                                        scope.get("name"), origin.get("file"))
            hook_id = "hook-" + sha_bytes(alt_seed)[:8]
        primary_validation = next(
            (v for v in script_validations if v.get("role") == "script"),
            script_validations[0])
        interpreter_validation = next(
            (v for v in script_validations if v.get("role") == "interpreter"),
            None)
        matcher_semantics = {
            "kind": matcher_kind,
            "matchOn": matcher_info.get("matchOn"),
            "piEvents": list(pi_events),
        }
        if matcher_info.get("allowedValues"):
            matcher_semantics["validValues"] = list(
                matcher_info.get("allowedValues"))
        if matcher_info.get("valueMap"):
            matcher_semantics["valueMap"] = copy.deepcopy(
                matcher_info.get("valueMap"))
        entry = {
            "id": hook_id,
            "dedupeKey": dedupe,
            "event": event,
            "matcher": matcher,
            "matcherKind": matcher_kind,
            "matcherField": matcher_info.get("matchOn"),
            "matcherValues": matcher_info.get("allowedValues"),
            "matcherSemantics": matcher_semantics,
            "piEvent": pi_event,
            "piEvents": list(pi_events),
            "command": command,
            "args": args,
            "env": env,
            "timeoutSec": timeout_sec,
            "statusMessage": status_message,
            "async": async_flag,
            "asyncUserApproved": async_approved,
            "onFailure": on_failure,
            "origin": dict(origin),
            "scope": dict(scope),
            "source": source_rel,
            "sources": [source_rel],
            "carried": carried,
            "script": primary_validation.get("path"),
            "scripts": script_validations,
            "scriptValidation": primary_validation,
        }
        if interpreter_validation is not None:
            entry["interpreterValidation"] = interpreter_validation
        if not_protected:
            entry["notProtectedInPi"] = "; ".join(not_protected)
        self._manifest_hooks[group_key] = entry
        self._manifest_hook_groups[group_key] = entry
        for validation in script_validations:
            self._add_hook_script_validation(hook_id, event, matcher, source_rel,
                                             validation)
        return entry

    def _add_deny_rule(self, raw, source_rel, source_abs=None):
        source_rel = str(source_rel).replace(os.sep, "/")
        parsed, supported, reason = parse_claude_deny_rule(raw)
        raw_text = raw if isinstance(raw, str) else json.dumps(
            raw, sort_keys=True, ensure_ascii=False)
        seed = json.dumps([source_rel, raw_text], ensure_ascii=False,
                          separators=(",", ":"))
        entry = {
            "id": "deny-" + sha_bytes(seed)[:8],
            "source": source_rel,
            "raw": raw_text,
            "parsed": parsed,
            "carried": bool(supported),
        }
        if reason:
            entry["notProtectedInPi"] = reason
            self._add_manifest_unavailable({
                "kind": "deny", "source": source_rel,
                "rule": _display_deny_rule(raw_text),
                "tool": parsed.get("tool"), "reason": reason})
        self._manifest_deny.append(entry)
        return entry

    # -- phase: settings / hooks ------------------------------------------
    def process_settings(self):
        for name in ("settings.json", "settings.local.json", "permissions.json"):
            source = os.path.join(self.project, ".claude", name)
            if os.path.islink(source):
                self.add_not_carried({
                    "kind": "settings", "reason": "symlink is not followed"}, source)
                continue
            if not os.path.isfile(source):
                continue
            self._convert_settings_file(source, name)

    def _convert_settings_file(self, source, name):
        rel = self._rel(source)
        try:
            data = json.loads(safe_read_text(source))
        except ValueError as error:
            line = getattr(error, "lineno", None)
            col = getattr(error, "colno", None)
            where = (" at line %s column %s" % (line, col)) if line else ""
            self.add_needs({
                "kind": "settings",
                "reason": "invalid JSON%s; settings are not run or converted" % where},
                source)
            return
        except Exception:
            self.add_needs({
                "kind": "settings",
                "reason": "could not read settings JSON; settings are not run or converted"},
                source)
            return
        hooks, deny_rules, dropped, parse_unavailable = self._parse_settings(data, rel)
        self._settings_hook_keys[rel] = sorted(set(
            settings_hook_key(item["event"], item["matcher"], item["hook"]) for item in hooks))
        self.report["droppedSettings"].extend(dropped)
        self._record_manifest_source(rel, "settings")
        if rel not in self._manifest_settings_files:
            self._manifest_settings_files.append(rel)
        for unavailable in parse_unavailable:
            self._add_manifest_unavailable(unavailable)
        for item in hooks:
            self._carry_hook_item(
                item.get("hook"), item.get("event"), item.get("matcher", ""),
                rel, source,
                {"kind": "settings", "file": rel, "name": None},
                {"kind": "project", "name": "project"})
        for raw in deny_rules:
            self._add_deny_rule(raw, rel, source)

    PI_EVENT_MAP = {
        "PreToolUse": ("tool_call", "Pi extension tool_call event (can block or mutate input)"),
        "PostToolUse": ("tool_result", "nearest Pi event is tool_result (or tool_execution_end)"),
        "UserPromptSubmit": ("input", "nearest Pi event is input (before_agent_start also runs)"),
        "Notification": (None, "no Pi hook event; hook never fires"),
        "Stop": ("turn_end", "nearest Pi continuation event"),
        "SubagentStop": ("turn_end", "Pi turn_end event of the agent's own process"),
        "PreCompact": ("session_before_compact", "Pi session_before_compact event"),
        "PostCompact": (None, "no Pi hook event; hook never fires"),
        "SessionStart": ("session_start", "Pi session_start event (compact matcher uses session_compact)"),
        "SubagentStart": (None, "no Pi hook event; hook never fires"),
        "SessionEnd": ("session_shutdown", "Pi session_shutdown event"),
    }

    def _parse_hooks_mapping(self, hooks_obj, rel):
        hooks_out = []
        unavailable = []
        if not isinstance(hooks_obj, dict):
            unavailable.append({
                "kind": "hook", "source": rel,
                "reason": ("hooks value is not an object mapping events to matcher "
                           "entries; not carried")})
            return hooks_out, unavailable
        for event_name in hooks_obj:
            event_value = hooks_obj[event_name]
            if isinstance(event_value, list):
                matchers = event_value
            elif isinstance(event_value, dict):
                matchers = [event_value]
            else:
                unavailable.append({
                    "kind": "hook", "event": str(event_name), "source": rel,
                    "reason": ("hook event entry is not an object or list; not carried")})
                continue
            for matcher_entry in matchers:
                if not isinstance(matcher_entry, dict):
                    unavailable.append({
                        "kind": "hook", "event": str(event_name), "source": rel,
                        "reason": "hook matcher entry is not an object; not carried"})
                    continue
                matcher = matcher_entry.get("matcher", "")
                if matcher is None:
                    matcher = ""
                if not isinstance(matcher, str):
                    unavailable.append({
                        "kind": "matcher", "event": str(event_name),
                        "matcher": str(matcher), "source": rel,
                        "reason": "hook matcher is not a string; listed as text"})
                    matcher = str(matcher)
                for key in sorted(matcher_entry):
                    if key not in ("matcher", "hooks"):
                        unavailable.append({
                            "kind": "field", "event": str(event_name),
                            "matcher": matcher, "source": rel, "field": key,
                            "reason": ("unknown Claude hook matcher field %r is not "
                                       "enforced in Pi" % key)})
                if "hooks" not in matcher_entry:
                    unavailable.append({
                        "kind": "hook", "event": str(event_name), "matcher": matcher,
                        "source": rel,
                        "reason": "hook matcher entry has no hooks list; not carried"})
                    continue
                hook_list = matcher_entry.get("hooks")
                if not isinstance(hook_list, list):
                    hook_list = [hook_list]
                for hook in hook_list:
                    if not isinstance(hook, dict):
                        unavailable.append({
                            "kind": "hook", "event": str(event_name),
                            "matcher": matcher, "source": rel,
                            "reason": "Claude hook entry is not an object; not carried"})
                        continue
                    hooks_out.append({
                        "event": event_name, "matcher": matcher, "hook": hook})
        return hooks_out, unavailable

    def _extract_frontmatter_hooks(self, hooks_value, source_rel, origin_kind,
                                   scope_kind, scope_name):
        source_rel = str(source_rel).replace(os.sep, "/")
        self._record_manifest_source(source_rel, origin_kind)
        hooks, unavailable = self._parse_hooks_mapping(hooks_value, source_rel)
        for item in unavailable:
            self._add_manifest_unavailable(item)
        origin = {"kind": origin_kind, "file": source_rel, "name": scope_name}
        scope = {"kind": scope_kind, "name": scope_name}
        source_abs = os.path.join(self.project, source_rel)
        for item in hooks:
            self._carry_hook_item(
                item.get("hook"), item.get("event"), item.get("matcher", ""),
                source_rel, source_abs, origin, scope)
        if not hooks and unavailable:
            return "malformed hooks frontmatter; listed in unavailable"
        return None

    def _parse_settings(self, data, rel):
        hooks_out, deny_out, dropped, unavailable = [], [], [], []
        if not isinstance(data, dict):
            dropped.append({"file": rel, "key": "(root)",
                            "reason": "settings JSON is not an object; not converted"})
            unavailable.append({
                "kind": "hook", "source": rel,
                "reason": "settings JSON is not an object; no hooks carried"})
            return hooks_out, deny_out, dropped, unavailable

        def handle_permissions(perms, prefix):
            if not isinstance(perms, dict):
                dropped.append({
                    "file": rel, "key": prefix or "permissions",
                    "reason": "not a recognized permissions object"})
                return
            for pkey in perms:
                pvalue = perms[pkey]
                key = (prefix + "." + pkey) if prefix else pkey
                if pkey == "deny":
                    if isinstance(pvalue, list):
                        for rule in pvalue:
                            deny_out.append(rule)
                    else:
                        dropped.append({
                            "file": rel, "key": key,
                            "reason": "permissions.deny is not a list; rules not carried"})
                        unavailable.append({
                            "kind": "deny", "source": rel,
                            "reason": "permissions.deny is not a list; unreadable"})
                else:
                    dropped.append({
                        "file": rel, "key": key,
                        "reason": "Pi permissions are not converted by pwf convert; "
                                  "decide whether to add an extension guard"})

        direct_permissions = (rel.endswith("permissions.json") and
                              "permissions" not in data and
                              any(k in data for k in ("deny", "allow", "ask")))
        if direct_permissions:
            handle_permissions(data, "")
        for key in data:
            if key == "hooks":
                continue
            if key == "permissions":
                handle_permissions(data[key], "permissions")
                continue
            if direct_permissions and key in ("deny", "allow", "ask"):
                continue
            dropped.append({
                "file": rel, "key": key,
                "reason": "not carried over by pwf convert; settings are not converted automatically"})

        if "hooks" in data:
            hooks_obj = data.get("hooks")
            parsed_hooks, hook_unavailable = self._parse_hooks_mapping(hooks_obj, rel)
            hooks_out.extend(parsed_hooks)
            unavailable.extend(hook_unavailable)
            if not isinstance(hooks_obj, dict):
                dropped.append({"file": rel, "key": "hooks",
                                "reason": "hooks value is not an object; not converted"})
        return hooks_out, deny_out, dropped, unavailable

    # -- phase: mcp --------------------------------------------------------
    def process_mcp(self):
        source = os.path.join(self.project, ".mcp.json")
        if os.path.islink(source):
            self.add_not_carried({
                "kind": "mcp", "reason": "symlink is not followed"}, source)
            return
        if not os.path.isfile(source):
            return
        try:
            data = json.loads(safe_read_text(source))
        except ValueError as error:
            line = getattr(error, "lineno", None)
            col = getattr(error, "colno", None)
            where = (" at line %s column %s" % (line, col)) if line else ""
            self.add_needs({
                "kind": "mcp",
                "reason": "invalid JSON%s; .mcp.json not converted and contents not printed" % where},
                source)
            return
        except Exception:
            self.add_needs({
                "kind": "mcp",
                "reason": "could not read .mcp.json; not converted and contents not printed"},
                source)
            return
        if not isinstance(data, dict):
            self.add_needs({
                "kind": "mcp", "reason": ".mcp.json is not a JSON object; not converted"},
                source)
            return
        secrets = []
        sanitized = sanitize_mcp_config(data, secrets)
        for item in secrets:
            if item not in self.report["variablesToSet"]:
                self.report["variablesToSet"].append(item)
        target = os.path.join(self.project, ".pi", "mcp.json")
        text = json.dumps(sanitized, indent=2, sort_keys=True) + "\n"
        entry = {
            "kind": "mcp",
            "redacted": bool(secrets),
            "variablesToSet": secrets,
            "fieldChanges": ([{
                "field": "secrets", "action": "changed",
                "reason": "literal secret values replaced with ${NAME} placeholders"}]
                if secrets else []),
        }
        self.plan_write("mcp", source, target, text, 0o644, entry)

    # -- phase: workforce --------------------------------------------------
    def process_workforce(self):
        wf_root = os.path.join(self.project, ".claude", "workforce")
        if not os.path.isdir(wf_root) or os.path.islink(wf_root):
            return
        org_chart = os.path.join(wf_root, "org-chart.md")
        for kind, path in walk_no_follow(wf_root):
            if kind == "dir":
                continue
            rel = os.path.relpath(path, wf_root).replace(os.sep, "/")
            if kind == "symlink":
                self.add_not_carried({
                    "kind": "workforce", "reason": "symlink is not followed"}, path)
                continue
            if rel == "org-chart.md":
                self._process_org_chart(path)
                continue
            parts = rel.split("/")
            if len(parts) >= 3 and parts[0] == "jobs" and parts[1].startswith("handoff-"):
                # handled folder-by-folder below; claim only files when copying/listing
                continue
            if rel.startswith("jobs/"):
                self.add_not_carried({
                    "kind": "workforce-job",
                    "reason": "not an open handoff-* folder; not carried"},
                    path)
                continue
            self.add_not_carried({
                "kind": "workforce",
                "reason": ".claude/workforce item is not converted (only open handoffs are considered)"},
                path)
        # handle handoff folders
        jobs_root = os.path.join(wf_root, "jobs")
        if os.path.isdir(jobs_root) and not os.path.islink(jobs_root):
            for name in sorted(os.listdir(jobs_root)):
                folder = os.path.join(jobs_root, name)
                if os.path.islink(folder):
                    self.add_not_carried({
                        "kind": "handoff", "reason": "symlink is not followed"}, folder)
                    continue
                if not os.path.isdir(folder):
                    self.add_not_carried({
                        "kind": "workforce-job",
                        "reason": "not a handoff folder; not carried"}, folder)
                    continue
                if not name.startswith("handoff-"):
                    for kind, path in walk_no_follow(folder):
                        if kind in ("file", "symlink"):
                            self.add_not_carried({
                                "kind": "workforce-job",
                                "reason": "not an open handoff-* folder; not carried"}, path)
                    continue
                self._process_handoff(folder, name)
        for requested in sorted(self.copy_handoffs - self._handoff_names_seen):
            self.add_warning({
                "kind": "handoff-not-found",
                "handoff": requested,
                "message": ("--copy-handoff %s named no handoff-* folder under "
                            ".claude/workforce/jobs; nothing copied" % requested)})

    def _process_org_chart(self, source):
        self._workforce_org_chart_seen = True
        try:
            text = safe_read_text(source)
        except Exception:
            text = ""
        has_roster = bool(re.search(r"(?m)^##\s+Roster\b", text))
        has_roles = bool(re.search(r"(?m)^##\s+Roles\b", text))
        entry = {
            "kind": "org-chart",
            "reason": ("Claude org chart uses a `## Roster` table while Pi expects a "
                       "`## Roles` table; the formats do not match (pwf roster reads 0 roles), "
                       "so it is not converted. A proposed Pi Roles table is shown below and is "
                       "written only if the user agrees."),
            "hasClaudeRoster": has_roster,
            "hasPiRoles": has_roles,
        }
        self._org_chart_entry = entry
        self.add_needs(entry, source)

    def _process_handoff(self, folder, name):
        self._handoff_names_seen.add(name)
        job_md = os.path.join(folder, "JOB.md")
        items_json = os.path.join(folder, "items.json")
        if os.path.islink(job_md) or os.path.islink(items_json):
            for kind, path in walk_no_follow(folder):
                if kind in ("file", "symlink"):
                    self.add_not_carried({
                        "kind": "handoff",
                        "reason": "handoff contains a symlink; folder not carried"}, path)
            return
        if not os.path.isfile(job_md) or not os.path.isfile(items_json):
            for kind, path in walk_no_follow(folder):
                if kind in ("file", "symlink"):
                    self.add_not_carried({
                        "kind": "handoff",
                        "reason": "handoff folder needs JOB.md and items.json; not carried"},
                        path)
            return
        try:
            job_text = safe_read_text(job_md)
        except Exception:
            job_text = ""
        is_open = bool(re.search(r"(?m)^handoff:\s*open\s*$", job_text))
        valid, why = self._handoff_valid(folder)
        if not is_open:
            if name in self.copy_handoffs:
                self.add_warning({
                    "kind": "handoff-not-open", "handoff": name,
                    "message": ("--copy-handoff %s named a handoff that is not open; "
                                "it was not copied" % name)})
            for kind, path in walk_no_follow(folder):
                if kind in ("file", "symlink"):
                    self.add_not_carried({
                        "kind": "handoff",
                        "reason": "handoff is not open (`handoff: open` not in JOB.md); not carried"},
                        path)
            return
        if not valid:
            if name in self.copy_handoffs:
                self.add_warning({
                    "kind": "handoff-invalid", "handoff": name,
                    "message": ("--copy-handoff %s named an open handoff that did not "
                                "validate: %s; it was not copied" % (name, why))})
            for kind, path in walk_no_follow(folder):
                if kind in ("file", "symlink"):
                    self.add_needs({
                        "kind": "handoff",
                        "reason": "open handoff did not validate: %s; not carried" % why},
                        path)
            return
        target_root = os.path.join(self.project, ".pi", "workforce", "jobs", name)
        if name not in self.copy_handoffs:
            reason = (
                "open handoff needs a decision and is not copied by default: copying it "
                "would create two copies of the same open handoff, and a Claude and a Pi "
                "session could both pick it up. Re-run with --copy-handoff %s to copy "
                "this handoff. The source folder stays untouched and still counts as open "
                "in Claude." % name)
            for kind, path in walk_no_follow(folder):
                if kind == "dir":
                    continue
                self.add_needs({
                    "kind": "handoff" if kind == "file" else "handoff-file",
                    "handoff": name,
                    "stillOpenInClaude": True,
                    "copyOption": "--copy-handoff %s" % name,
                    "reason": reason,
                }, path)
            self.report["handoffs"].append({
                "folder": name,
                "source": os.path.join(folder),
                "sourceRelative": self._rel(folder),
                "target": target_root,
                "targetRelative": self._rel(target_root),
                "files": 0,
                "copied": False,
                "needsDecision": True,
                "stillOpenInClaude": True,
                "copyOption": "--copy-handoff %s" % name,
                "note": ("needs a decision; not copied by default. Name it with "
                         "--copy-handoff %s to copy it. The source folder stays "
                         "unchanged and still counts as open in Claude." % name),
            })
            return
        # Named opt-in: copy every file, rewriting paths into the handoff folder.
        copied = 0
        for kind, path in walk_no_follow(folder):
            if kind == "dir":
                continue
            if kind == "symlink":
                self.add_not_carried({
                    "kind": "handoff-file", "reason": "symlink is not followed"}, path)
                continue
            rel_in = os.path.relpath(path, folder).replace(os.sep, "/")
            target = os.path.join(target_root, rel_in)
            try:
                with open(path, "rb") as handle:
                    data = handle.read()
            except IOError:
                self.add_not_carried({
                    "kind": "handoff-file", "reason": "could not read file"}, path)
                continue
            changed = False
            new_data = data
            try:
                text_data = data.decode("utf-8")
            except UnicodeDecodeError:
                text_data = None
            if text_data is not None:
                old_text = text_data
                new_text = old_text
                # fix .claude/workforce paths that point into this handoff folder
                escaped = re.escape(name)
                for var_prefix in (r"\$\{CLAUDE_PROJECT_DIR\}",
                                   r"\$CLAUDE_PROJECT_DIR"):
                    new_text = re.sub(
                        var_prefix + r"/\.claude/workforce/jobs/" + escaped
                        + r"(?![A-Za-z0-9_.-])",
                        "${PI_WORKFORCE_PROJECT_DIR:-$PWD}/.pi/workforce/jobs/" + name,
                        new_text)
                new_text = re.sub(
                    r"(?<![A-Za-z0-9_.-])\.claude/workforce/jobs/" + escaped
                    + r"(?![A-Za-z0-9_.-])",
                    ".pi/workforce/jobs/" + name,
                    new_text)
                if new_text != old_text:
                    changed = True
                    new_data = new_text.encode("utf-8")
            entry = {
                "kind": "handoff-file",
                "handoff": name,
                "sourceStillOpenInClaude": True,
                "note": ("copied from an open Claude handoff; the source folder stays as it "
                         "is and still counts as open in Claude"),
                "pathRewritten": changed,
            }
            if self.plan_write("handoff-file", path, target, new_data, mode_of(path), entry):
                copied += 1
        self.report["handoffs"].append({
            "folder": name,
            "source": os.path.join(folder),
            "sourceRelative": self._rel(folder),
            "target": target_root,
            "targetRelative": self._rel(target_root),
            "files": copied,
            "copied": True,
            "needsDecision": False,
            "stillOpenInClaude": True,
            "note": ("copied by explicit --copy-handoff request; source stays unchanged "
                     "and still counts as open in Claude; the copy has "
                     ".claude/workforce paths pointing into the handoff fixed to .pi"),
        })

    def _handoff_valid(self, folder):
        try:
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            import handoff_engine
            items, error = handoff_engine.read(folder)
            if error is not None:
                code, why = error
                return False, "pwf handoff check failed (exit %s): %s" % (code, why)
            return True, ""
        except Exception as exc:
            return False, "pwf handoff check could not run: %s" % exc

    # -- phase: root context files ----------------------------------------
    def process_context(self):
        self._claude_path = os.path.join(self.project, "CLAUDE.md")
        self._agents_path = os.path.join(self.project, "AGENTS.md")
        claude_present = os.path.islink(self._claude_path) or os.path.isfile(self._claude_path)
        agents_present = os.path.islink(self._agents_path) or os.path.isfile(self._agents_path)
        claude_text = ""
        claude_meta = None
        agents_text = ""
        agents_meta = None
        if claude_present and os.path.islink(self._claude_path):
            self.add_not_carried({
                "kind": "instructions", "reason": "symlink is not followed"}, self._claude_path)
            claude_present = False
        elif claude_present:
            try:
                claude_text = safe_read_text(self._claude_path)
                claude_meta = parse_frontmatter_meta(claude_text)[2]
            except Exception:
                self.add_not_carried({
                    "kind": "instructions",
                    "reason": "could not read CLAUDE.md as UTF-8; left untouched"},
                    self._claude_path)
                claude_present = False
        if agents_present and os.path.islink(self._agents_path):
            self.add_not_carried({
                "kind": "instructions", "reason": "symlink is not followed"}, self._agents_path)
            agents_present = False
        elif agents_present:
            try:
                agents_text = safe_read_text(self._agents_path)
                agents_meta = parse_frontmatter_meta(agents_text)[2]
            except Exception:
                self.add_not_carried({
                    "kind": "instructions",
                    "reason": "could not read AGENTS.md as UTF-8; left untouched"},
                    self._agents_path)
                agents_present = False
        self._claude_existing_text = claude_text
        self._agents_existing_text = agents_text

        imports = []
        unknown = []
        if claude_present:
            imports.extend(scan_imports(claude_text, "CLAUDE.md", self._claude_path, claude_meta))
            unknown.extend(scan_unknown_tools(claude_text, claude_meta, "CLAUDE.md",
                                              self._claude_path))
        if agents_present:
            imports.extend(scan_imports(agents_text, "AGENTS.md", self._agents_path, agents_meta))
            unknown.extend(scan_unknown_tools(agents_text, agents_meta, "AGENTS.md",
                                              self._agents_path))
        if imports:
            self.report["imports"].extend(imports)
        if unknown:
            self.report["unknownToolNames"].extend(unknown)
        # Classify existing @import targets too so no referenced source file is
        # silently absent from the report.
        for item in imports:
            import_path = str(item.get("path", ""))
            if not import_path or os.path.isabs(import_path):
                continue
            candidate = os.path.normpath(os.path.join(self.project, import_path))
            if not inside(candidate, self.project):
                continue
            if os.path.islink(candidate) or not os.path.isfile(candidate):
                continue
            rel_candidate = self._rel(candidate)
            if rel_candidate in self.classified:
                continue
            self.add_needs({
                "kind": "import",
                "importedBy": item.get("file"),
                "importLine": item.get("line"),
                "importedPath": import_path,
                "reason": ("referenced by a Claude @path import; Pi does not expand @path "
                           "imports, so decide whether to include its content or reference it "
                           "explicitly"),
            }, candidate)

        if agents_present:
            self.add_not_carried({
                "kind": "instructions",
                "reason": ("AGENTS.md is already a Pi context file; Pi reads it directly and it "
                           "is left unchanged%s" % (
                               "" if not claude_present else
                               " (when both exist Pi sees only AGENTS.md, never CLAUDE.md)"))},
                self._agents_path)
        if claude_present and not agents_present:
            entry = {
                "kind": "instructions",
                "kept": True,
                "reason": ("Pi reads CLAUDE.md as a context file when the same folder has no "
                           "AGENTS.md; left unchanged in place"),
                "imports": imports,
            }
            self.add_not_carried(entry, self._claude_path)
            self._context_claude_entry = entry
        elif claude_present and agents_present:
            entry = {
                "kind": "instructions",
                "reason": ("both CLAUDE.md and AGENTS.md exist in the same folder; Pi loads only "
                           "AGENTS.md and never sees CLAUDE.md. Decide whether to merge the "
                           "proposed addition into AGENTS.md or drop it."),
                "imports": imports,
            }
            self.add_needs(entry, self._claude_path)
            self._context_claude_entry = entry
        # compute proposals for CLAUDE.md (both case) and rules
        candidates = []
        if claude_present and agents_present:
            candidates.append(("CLAUDE.md", claude_text))
        for _entry, text in self._rule_entries:
            candidates.append(("rule", text))
        existing = agents_text if agents_present else ""
        if existing or candidates:
            proposed_add = self._dedupe_addition(existing, [text for _label, text in candidates])
            full = existing.rstrip("\n")
            if proposed_add:
                full = (full + "\n\n" if full else "") + proposed_add.rstrip("\n")
            full = full.rstrip("\n") + ("\n" if full else "")
            self._proposal_agents_text = full
            self._proposed_agents_addition = proposed_add
            if proposed_add:
                self.report["proposedAgentsMd"] = full
                self.report["proposedAgentsAddition"] = proposed_add
            if self._context_claude_entry is not None and claude_present and agents_present:
                self._context_claude_entry["proposedAddition"] = self._dedupe_addition(
                    existing, [claude_text])
                self._context_claude_entry["proposedText"] = self._dedupe_addition(
                    existing, [claude_text])
                self._context_claude_entry["proposedAgentsMd"] = full
            for entry, text in self._rule_entries:
                entry["proposedAddition"] = self._dedupe_addition(existing, [text])
                entry["proposedAgentsMd"] = full
                entry["proposedText"] = text.strip()

    def _dedupe_addition(self, existing, texts):
        existing_lines = set(line.strip() for line in existing.splitlines() if line.strip())
        out = []
        seen = set(existing_lines)
        for text in texts:
            for line in text.splitlines():
                stripped = line.strip()
                if not stripped:
                    if out and out[-1] != "":
                        out.append("")
                    continue
                if stripped in seen:
                    continue
                seen.add(stripped)
                out.append(line.rstrip())
        return ("\n".join(out).strip() + "\n") if any(out) else ""

    # -- H1b: manifest build / consent / report sync ----------------------
    def _display_validation(self, validation):
        out = dict(validation)
        path = out.get("path")
        if _script_path_looks_secret(path):
            out["path"] = _redacted_text(path)
            out["reason"] = _redacted_text(str(out.get("reason", "")))
        return out

    def _display_hook_entry(self, entry):
        out = copy.deepcopy(entry)
        out["command"] = _display_command(entry.get("command"))
        out["args"] = _display_args(entry.get("args"))
        out["env"] = _display_env(entry.get("env"))
        out["statusMessage"] = _display_text(entry.get("statusMessage", ""))
        out["script"] = _display_path(entry.get("script"))
        if isinstance(entry.get("scripts"), list):
            out["scripts"] = [self._display_validation(v)
                              for v in entry.get("scripts")]
        if isinstance(entry.get("scriptValidation"), dict):
            out["scriptValidation"] = self._display_validation(
                entry.get("scriptValidation"))
        sources = entry.get("sources", [])
        source = sources[0] if sources else entry.get("origin", {}).get("file")
        out["source"] = source
        out["file"] = source
        return out

    def _manifest_diff_summary(self, old_data, new_manifest):
        def index(items, key_field="id"):
            out = {}
            for item in items or []:
                if isinstance(item, dict):
                    out[str(item.get(key_field))] = item
            return out

        old_hooks = index(old_data.get("hooks", []) if isinstance(old_data, dict) else [])
        new_hooks = index(new_manifest.get("hooks", []))
        old_deny = index(old_data.get("denyRules", []) if isinstance(old_data, dict) else [])
        new_deny = index(new_manifest.get("denyRules", []))

        def diff_keys(old_map, new_map):
            old_keys, new_keys = set(old_map), set(new_map)
            changed = []
            for key in sorted(old_keys & new_keys):
                old_item = old_map[key]
                new_item = new_map[key]
                diff_fields = ("event", "matcher", "matcherKind", "matcherField",
                               "matcherSemantics", "piEvent", "piEvents", "sources",
                               "script", "carried", "status", "source", "parsed")
                old_safe = {k: old_item.get(k) for k in diff_fields}
                new_safe = {k: new_item.get(k) for k in diff_fields}
                if old_safe != new_safe:
                    changed.append(key)
            return sorted(old_keys - new_keys), sorted(new_keys - old_keys), changed

        h_added, h_removed, h_changed = diff_keys(old_hooks, new_hooks)
        d_added, d_removed, d_changed = diff_keys(old_deny, new_deny)
        return {
            "oldSha256": self._manifest_existing_sha,
            "newSha256": sha_bytes(self._manifest_bytes),
            "counts": {
                "oldHooks": len(old_hooks), "newHooks": len(new_hooks),
                "oldDenyRules": len(old_deny), "newDenyRules": len(new_deny),
            },
            "hooksAdded": h_added, "hooksRemoved": h_removed,
            "hooksChanged": h_changed,
            "denyRulesAdded": d_added, "denyRulesRemoved": d_removed,
            "denyRulesChanged": d_changed,
        }

    def _finalize_manifest_consent(self, hooks):
        display_by_id = {h.get("id"): self._display_hook_entry(h) for h in hooks}
        if not self.accept_hooks:
            for entry in hooks:
                if not entry.get("carried"):
                    continue
                display = display_by_id.get(entry.get("id"), entry)
                script_display = (display.get("script") or
                                  display.get("command") or
                                  "<inline shell command>")
                event = entry.get("event")
                matcher = entry.get("matcher", "")
                sources = list(entry.get("sources", []))
                origin = entry.get("origin", {})
                kind = ("settings-hook" if origin.get("kind") == "settings"
                        else "frontmatter-hook")
                summary_text = "%s: %s" % (
                    hook_display_context(event, matcher), script_display)
                reason = ("carry hook %s matcher=%r script=%s into "
                          ".pi/workforce/claude-hooks.json? run pwf convert --apply "
                          "--accept-hooks; without consent it is not carried" % (
                              event, matcher, script_display))
                decision = {
                    "kind": kind,
                    "event": event,
                    "matcher": matcher,
                    "summary": summary_text,
                    "command": display.get("command"),
                    "script": display.get("script"),
                    "piEvent": entry.get("piEvent"),
                    "origin": origin,
                    "scope": entry.get("scope"),
                    "sources": sources,
                    "denyRules": [],
                    "options": [
                        {"choice": "accept", "recommended": True,
                         "flag": "--accept-hooks",
                         "label": ("carry this hook into "
                                   ".pi/workforce/claude-hooks.json")},
                        {"choice": "drop", "recommended": False,
                         "label": "do not carry this hook"},
                    ],
                    "recommendedChoice": "accept",
                    "reason": reason,
                }
                source_rel = None
                for rel in sources:
                    if rel in self._manifest_settings_files and rel not in self.classified:
                        source_rel = rel
                        break
                if source_rel is None:
                    for rel in sources:
                        if rel not in self.classified:
                            source_rel = rel
                            break
                if source_rel is None:
                    source_rel = sources[0] if sources else origin.get("file")
                source_abs = os.path.join(self.project, source_rel) if source_rel else self.project
                if source_rel and source_rel not in self.classified:
                    self.add_needs(decision, source_abs)
                else:
                    self.add_needs_entry(decision, source_abs, classify=False)

        for rel in list(self._manifest_settings_files):
            if rel in self.classified:
                continue
            source_abs = os.path.join(self.project, rel)
            hooks_for = [h for h in hooks
                         if rel in h.get("sources", []) and h.get("carried")]
            deny_for = [d for d in self._manifest_deny if d.get("source") == rel]
            unavailable_for = [u for u in self._manifest_unavailable
                               if u.get("source") == rel]
            if self.accept_hooks:
                self.add_not_carried({
                    "kind": "settings",
                    "reason": ("settings hooks/deny rules are carried in "
                               ".pi/workforce/claude-hooks.json; other settings are "
                               "listed in droppedSettings (see JSON)"),
                    "manifestTarget": ".pi/workforce/claude-hooks.json",
                    "hookCount": len([h for h in hooks_for]),
                    "denyRuleCount": len(deny_for),
                }, source_abs)
                continue
            if deny_for:
                rules_display = [_display_deny_rule(d.get("raw")) for d in deny_for]
                reason = ("carry permission deny rule(s) into "
                          ".pi/workforce/claude-hooks.json: %s; run pwf convert "
                          "--apply --accept-hooks" % "; ".join(
                              str(r) for r in rules_display))
                self.add_needs({
                    "kind": "settings-deny",
                    "sourceRelative": rel,
                    "rules": rules_display,
                    "denyRuleIds": [d.get("id") for d in deny_for],
                    "options": [
                        {"choice": "accept", "recommended": True,
                         "flag": "--accept-hooks",
                         "label": "carry these deny rules into the manifest"},
                        {"choice": "drop", "recommended": False,
                         "label": "do not carry these deny rules"},
                    ],
                    "recommendedChoice": "accept",
                    "reason": reason,
                }, source_abs)
            elif hooks_for:
                self.add_not_carried({
                    "kind": "settings",
                    "reason": ("all hooks here duplicate hooks already listed/carried "
                               "from another settings file; the same hook decision "
                               "applies; other fields are in droppedSettings (see JSON)"),
                }, source_abs)
            elif unavailable_for:
                self.add_not_carried({
                    "kind": "settings",
                    "reason": ("no carryable hooks or deny rules; see unavailable "
                               "entries (details in JSON)"),
                }, source_abs)
            else:
                self.add_needs({
                    "kind": "settings",
                    "reason": ("settings, permissions and hooks are never run or "
                               "converted by pwf convert; review droppedSettings "
                               "in JSON"),
                }, source_abs)

    def _build_manifest(self):
        converted_at = None
        if isinstance(self._manifest_existing_data, dict):
            existing_at = self._manifest_existing_data.get("convertedAt")
            if isinstance(existing_at, str) and existing_at:
                converted_at = existing_at
        if not converted_at:
            converted_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        hooks = list(self._manifest_hooks.values())
        deny_rules = list(self._manifest_deny)
        unavailable = list(self._manifest_unavailable)
        hook_scripts = list(self._manifest_script_validations)
        sources = []
        source_files = []
        for rel, record in self._manifest_source_records.items():
            item = {
                "file": rel,
                "kind": record.get("kind"),
                "hooks": sum(1 for h in hooks if rel in h.get("sources", [])),
                "denyRules": sum(1 for d in deny_rules if d.get("source") == rel),
                "unavailable": sum(1 for u in unavailable if u.get("source") == rel),
            }
            sources.append(item)
            source_files.append(rel)
        manifest = {
            "version": 1,
            "project": ".",
            "convertedAt": converted_at,
            "sourceFiles": source_files,
            "sources": sources,
            # Pi compares these with the settings, to say when they changed after the conversion.
            "settingsHooks": self._settings_hook_keys,
            "hooks": hooks,
            "hookScripts": hook_scripts,
            "denyRules": deny_rules,
            "unavailable": unavailable,
        }
        self._manifest_data = manifest
        self._manifest_bytes = json.dumps(
            manifest, sort_keys=True, separators=(",", ":"),
            ensure_ascii=False).encode("utf-8")
        rel = CLAUDE_HOOKS_REL.replace(os.sep, "/")
        target_abs = os.path.join(self.project, CLAUDE_HOOKS_REL)
        conflict_reason = None
        if os.path.lexists(target_abs):
            prior = self._prior_created.get(rel)
            if self._manifest_existing_symlink:
                conflict_reason = "existing manifest is a symlink; left alone"
            elif not os.path.isfile(target_abs):
                conflict_reason = "existing manifest is not a regular file; left alone"
            elif not prior:
                conflict_reason = ("existing manifest was not created by pwf convert; "
                                   "left alone")
            elif self._manifest_existing_sha != prior.get("sha256"):
                conflict_reason = "manifest changed since conversion; left alone"
            elif (prior.get("mode") and self._manifest_existing_mode is not None and
                  self._manifest_existing_mode != prior.get("mode")):
                conflict_reason = "manifest mode changed since conversion; left alone"
        self._manifest_conflict = conflict_reason
        manifest_info = {
            "target": rel,
            "mode": "0600",
            "sha256": sha_bytes(self._manifest_bytes),
            "convertedAt": converted_at,
            "hookCount": len(hooks),
            "hookScriptCount": len(hook_scripts),
            "denyRuleCount": len(deny_rules),
            "unavailableCount": len(unavailable),
            "status": ("conflict" if conflict_reason else
                       ("pending-write" if (self.accept_hooks and self.apply) else
                        ("dry-run" if self.accept_hooks else "needs-consent"))),
        }
        if conflict_reason:
            diff = self._manifest_diff_summary(self._manifest_existing_data, manifest)
            manifest_info["reason"] = conflict_reason
            manifest_info["diff"] = diff
            self.report["conflicts"].append({
                "kind": "claude-hooks-manifest",
                "target": rel,
                "targetRelative": rel,
                "reason": conflict_reason,
                "conflict": True,
                "sha256": self._manifest_existing_sha,
                "expectedSha256": (self._prior_created.get(rel) or {}).get("sha256"),
                "diff": diff,
            })
            self.report["changedSince"].append({
                "kind": "claude-hooks-manifest",
                "target": target_abs,
                "targetRelative": rel,
                "reason": conflict_reason,
                "diff": diff,
            })
        if len(self._manifest_bytes) > hook_limits.MAX_LIST_BYTES:
            conflict_reason = "the list would be larger than 1 MiB, which Pi does not read; not written"
            self._manifest_conflict = conflict_reason
            manifest_info.update(status="conflict", reason=conflict_reason)
            self.report["conflicts"].append({
                "kind": "claude-hooks-manifest", "target": rel, "targetRelative": rel,
                "reason": conflict_reason, "conflict": True})
        self._manifest_planned = (self.accept_hooks and not conflict_reason)
        self.report["hooks"] = [self._display_hook_entry(h) for h in hooks]
        display_scripts = []
        for validation in hook_scripts:
            display = dict(validation)
            if _script_path_looks_secret(display.get("script")):
                display["script"] = _redacted_text(display.get("script"))
                display["path"] = _redacted_text(display.get("path"))
                display["reason"] = _redacted_text(str(display.get("reason", "")))
            display_scripts.append(display)
        self.report["hookScripts"] = display_scripts
        display_deny = []
        for entry in deny_rules:
            display = copy.deepcopy(entry)
            if _deny_rule_looks_secret(display.get("raw")):
                display["raw"] = _redacted_text(display["raw"])
            display["rule"] = display.get("raw")
            display["file"] = entry.get("source")
            display_deny.append(display)
        self.report["denyRules"] = display_deny
        self.report["unavailable"] = copy.deepcopy(unavailable)
        self.report["manifest"] = manifest_info
        self.report["hooksAccepted"] = bool(
            (self.accept_hooks and self.apply)
            or os.path.exists(os.path.join(self.project, ".pi", "workforce", "claude-hooks.json")))
        self._finalize_manifest_consent(hooks)

    # -- phase: hook scripts ----------------------------------------------
    def process_hooks(self):
        hooks_root = os.path.join(self.project, ".claude", "hooks")
        if not os.path.isdir(hooks_root) or os.path.islink(hooks_root):
            return
        referenced = set()
        for validation in self._manifest_script_validations:
            token = validation.get("path")
            if not token:
                continue
            candidate = _resolve_script_for_check(token, self.project)
            if candidate and inside(candidate, self.project):
                referenced.add(rel_to(candidate, self.project))
        for kind, path in walk_no_follow(hooks_root):
            if kind == "dir":
                continue
            if kind == "symlink":
                target = os.readlink(path)
                self.add_not_carried({
                    "kind": "hook-script",
                    "reason": "symlink is not followed: %s" % target,
                    "linkTarget": target}, path)
            else:
                rel = self._rel(path)
                if rel in referenced:
                    reason = ("Claude hook script stays in place and is referenced by "
                              "carried hooks in .pi/workforce/claude-hooks.json")
                else:
                    reason = ("Claude hook script is not referenced by project settings; "
                              "not converted or run by pwf convert")
                self.add_not_carried({
                    "kind": "hook-script", "reason": reason}, path)

    # -- catch-all for unrecognized .claude files -------------------------
    def sweep_unclassified(self):
        claude_root = os.path.join(self.project, ".claude")
        if not os.path.exists(claude_root) and not os.path.islink(claude_root):
            return
        if os.path.islink(claude_root):
            self.add_not_carried({
                "kind": "directory", "reason": "symlink is not followed"}, claude_root)
            return
        if not os.path.isdir(claude_root):
            return
        for kind, path in walk_no_follow(claude_root):
            if kind == "dir":
                continue
            rel = self._rel(path)
            if rel in self.classified:
                continue
            if kind == "symlink":
                target = os.readlink(path)
                self.add_not_carried({
                    "kind": "unrecognized",
                    "reason": "symlink is not followed: %s" % target,
                    "linkTarget": target}, path)
            else:
                self.add_not_carried({
                    "kind": "unrecognized",
                    "reason": "unrecognized Claude file; not carried over"}, path)

    # -- finalize body rewrites / tool scans / report ---------------------
    def _source_skill_dir_for(self, source):
        skill_root = os.path.join(self.project, ".claude", "skills")
        source_abs = os.path.abspath(str(source))
        if inside(source_abs, skill_root):
            rel = rel_to(source_abs, skill_root)
            parts = rel.split("/")
            if len(parts) >= 2:
                return os.path.join(skill_root, parts[0])
        return None

    def _pi_path_existed_in_source(self, token):
        candidates = []
        if token.startswith(".pi/skills/"):
            candidates.append(".claude/skills/" + token[len(".pi/skills/"):])
        elif token.startswith(".pi/agents/"):
            candidates.append(".claude/agents/" + token[len(".pi/agents/"):])
        elif token.startswith(".pi/prompts/"):
            rest = token[len(".pi/prompts/"):]
            candidates.append(".claude/commands/" + rest)
            commands_root = os.path.join(self.project, ".claude", "commands")
            if os.path.isdir(commands_root) and not os.path.islink(commands_root):
                for kind, path in walk_no_follow(commands_root):
                    if kind not in ("file", "symlink") or not path.endswith(".md"):
                        continue
                    rel = os.path.relpath(path, commands_root).replace(os.sep, "/")
                    parts = rel[:-3].split("/")
                    flat = "-".join(
                        re.sub(r"[^A-Za-z0-9_.-]+", "-", part).strip("-") or "command"
                        for part in parts) + ".md"
                    if flat == rest:
                        candidates.append(".claude/commands/" + rel)
        elif token.startswith(".pi/workforce/"):
            candidates.append(".claude/workforce/" + token[len(".pi/workforce/"):])
        elif token == ".pi/mcp.json":
            candidates.append(".mcp.json")
        candidates.append(token)
        for candidate in candidates:
            if os.path.exists(os.path.join(self.project, candidate)):
                return True
        return False

    def _record_body_path_source_checks(self, task, rewritten, target_rel, line_offset):
        entry = task["entry"]
        source_rel = self._rel(task["source"])
        skill_dir = None
        if task.get("is_skill") or target_rel.startswith(".pi/skills/"):
            skill_dir = self._source_skill_dir_for(task["source"])
        refs = []
        for index, line in enumerate(rewritten.splitlines(), 1):
            line_no = line_offset + index
            for match in PI_PATH_IN_BODY_RX.finditer(line):
                token = _clean_body_path_token(match.group(1))
                if token and token.startswith(".pi/"):
                    refs.append(("pi-path", token, line_no))
            if skill_dir:
                for match in SKILL_REL_PATH_RX.finditer(line):
                    token = _clean_body_path_token(match.group(1))
                    if token:
                        refs.append(("skill-relative-path", token, line_no))
        seen = set()
        for kind, token, line_no in refs:
            key = (kind, token, line_no)
            if key in seen:
                continue
            seen.add(key)
            if kind == "pi-path":
                existed = self._pi_path_existed_in_source(token)
            else:
                rel = token[2:] if token.startswith("./") else token
                candidate = os.path.normpath(os.path.join(skill_dir, rel))
                existed = inside(candidate, skill_dir) and os.path.exists(candidate)
            record = {
                "file": source_rel,
                "sourceRelative": source_rel,
                "targetRelative": target_rel,
                "line": line_no,
                "path": token,
                "kind": kind,
                "existedInSource": bool(existed),
            }
            self.report["bodyPathSourceChecks"].append(record)
            if not existed:
                self.report["sourceMissingPaths"].append(record)
                entry.setdefault("sourceMissingPaths", []).append(record)

    def finalize_pending_text(self):
        for task in self._pending_text:
            entry = task["entry"]
            source_rel = self._rel(task["source"])
            source_abs = task["source"]
            meta = task.get("meta") or {"bodyStart": 1}
            if task.get("is_skill") or task.get("is_command") or task.get("is_agent"):
                body = task["text"]
                rewrites = []
                rewritten, rewrites = rewrite_body_paths(
                    body, self._converted_skills, self._converted_agents)
                if rewrites:
                    for item in rewrites:
                        item["file"] = source_rel
                        item["source"] = str(source_abs)
                    entry["bodyRewrites"] = rewrites
                    self.report["bodyRewrites"].extend(rewrites)
                unknown = scan_unknown_tools(
                    task.get("sourceText", rewritten), task.get("sourceMeta") or meta,
                    source_rel, source_abs)
                if unknown:
                    for item in unknown:
                        item["target"] = self._rel(task["target"])
                    entry["unknownToolNames"] = unknown
                    self.report["unknownToolNames"].extend(unknown)
                source_meta = task.get("sourceMeta") or meta
                line_offset = max(0, int(source_meta.get("bodyStart", 1)) - 1)
                target_rel = self._rel(task["target"])
                leftovers = scan_leftover_claude_paths(
                    rewritten, source_rel, source_abs, self.project,
                    line_offset=line_offset,
                    target_rel=target_rel)
                if leftovers:
                    for item in leftovers:
                        item["target"] = task["target"]
                        item["information"] = True
                    entry["leftoverClaudePaths"] = leftovers
                    self.report["leftoverClaudePaths"].extend(leftovers)
                self._record_body_path_source_checks(
                    task, rewritten, target_rel, line_offset)
                # update planned bytes
                task["text"] = rewritten
                content = task.get("front", "") + rewritten
                new_bytes = content.encode("utf-8")
                entry["sha256"] = sha_bytes(new_bytes)
                for planned in self._planned:
                    if planned["entry"] is entry:
                        planned["data"] = new_bytes
                        break
            else:
                # supporting markdown inside a skill
                text = task["text"]
                rewritten, rewrites = rewrite_body_paths(
                    text, self._converted_skills, self._converted_agents)
                if rewrites:
                    for item in rewrites:
                        item["file"] = source_rel
                        item["source"] = str(source_abs)
                    entry["bodyRewrites"] = rewrites
                    self.report["bodyRewrites"].extend(rewrites)
                unknown = scan_unknown_tools(
                    text, task.get("sourceMeta"), source_rel, source_abs)
                if unknown:
                    for item in unknown:
                        item["target"] = self._rel(task["target"])
                    entry["unknownToolNames"] = unknown
                    self.report["unknownToolNames"].extend(unknown)
                source_meta = task.get("sourceMeta") or {}
                line_offset = max(0, int(source_meta.get("bodyStart", 1)) - 1)
                target_rel = self._rel(task["target"])
                leftovers = scan_leftover_claude_paths(
                    rewritten, source_rel, source_abs, self.project,
                    line_offset=line_offset,
                    target_rel=target_rel)
                if leftovers:
                    for item in leftovers:
                        item["target"] = task["target"]
                        item["information"] = True
                    entry["leftoverClaudePaths"] = leftovers
                    self.report["leftoverClaudePaths"].extend(leftovers)
                self._record_body_path_source_checks(
                    task, rewritten, target_rel, line_offset)
                new_bytes = rewritten.encode("utf-8")
                entry["sha256"] = sha_bytes(new_bytes)
                for planned in self._planned:
                    if planned["entry"] is entry:
                        planned["data"] = new_bytes
                        break

    def _model_modes_target(self):
        return os.path.join(self.project, ".pi", "workforce", "model-modes.json")

    def _read_model_modes_override(self, target):
        """Return (raw ordered dict, existing agents dict, error string)."""
        if not safe_target(target, self.project):
            return None, None, "target path is unsafe (symlink or outside .pi); not written"
        if not os.path.exists(target):
            return OrderedDict(), OrderedDict(), None
        if not os.path.isfile(target):
            return None, None, "existing %s is not a regular file; not written" % MODEL_MODES_REL
        try:
            with open(target, "r", encoding="utf-8") as handle:
                raw = json.load(handle, object_pairs_hook=json_object)
        except Exception as error:
            return None, None, "existing %s is not valid JSON (%s); not written" % (
                MODEL_MODES_REL, error)
        if not isinstance(raw, dict):
            return None, None, "existing %s is not a JSON object; not written" % MODEL_MODES_REL
        agents = raw.get("agents", OrderedDict())
        if agents is None:
            agents = OrderedDict()
        if not isinstance(agents, dict):
            return None, None, 'existing %s has a non-object "agents" field; not written' % (
                MODEL_MODES_REL)
        return raw, agents, None

    def build_model_rows_proposal(self):
        if not self._model_row_candidates and not self._model_row_skipped:
            return
        target_rel = MODEL_MODES_REL.replace(os.sep, "/")
        skipped = list(self._model_row_skipped)
        target = self._model_modes_target()
        raw, existing_agents, error = self._read_model_modes_override(target)
        rows = OrderedDict()
        sources = OrderedDict()
        new_rows = OrderedDict()
        existing_rows = OrderedDict()
        conflicts = []
        for candidate in self._model_row_candidates:
            name = candidate["agent"]
            row = OrderedDict([("model", candidate["model"]), ("thinking", candidate["thinking"])])
            if name in rows:
                if rows[name] != row:
                    conflicts.append({
                        "agent": name, "proposed": row, "existing": rows[name],
                        "reason": "two converted agents share this name with different rows; kept the first"})
                continue
            rows[name] = row
            sources[name] = candidate["sourceRelative"]
            if error:
                continue
            previous = existing_agents.get(name)
            if previous is None:
                new_rows[name] = row
            elif (isinstance(previous, dict)
                  and str(previous.get("model", "")).strip() == row["model"]
                  and str(previous.get("thinking", "")).strip() == row["thinking"]):
                existing_rows[name] = row
            else:
                conflicts.append({
                    "agent": name, "proposed": row, "existing": previous,
                    "reason": "existing project row differs; kept existing row and did not overwrite"})
        if error:
            decision = "not written: %s" % error
        elif self.apply and self.accept_model_rows and new_rows:
            decision = "writing %d new row(s) to %s (used only in anthropic mode; single mode unchanged)" % (
                len(new_rows), target_rel)
        elif new_rows:
            if self.apply:
                decision = ("not written; rerun with --apply --accept-model-rows to add %d row(s) "
                            "(used only in anthropic mode; single mode unchanged)" % len(new_rows))
            else:
                decision = ("dry run; nothing written; rerun with --apply --accept-model-rows to add "
                            "%d row(s) (used only in anthropic mode; single mode unchanged)" % len(new_rows))
        elif conflicts:
            decision = "existing rows conflict; kept existing rows unchanged; nothing new written"
        elif not rows and skipped:
            decision = "no model-mode rows proposed; %d agent model setting(s) skipped (see skipped reasons)" % len(skipped)
        else:
            decision = "all proposed rows already exist in %s; nothing to write" % target_rel
        if conflicts and new_rows and not error:
            decision += "; %d conflicting row(s) kept unchanged" % len(conflicts)
        proposal = OrderedDict([
            ("target", target_rel),
            ("note", "Project rows are used only in anthropic mode; single mode is unchanged."),
            ("rows", rows),
            ("sources", sources),
            ("new", new_rows),
            ("existing", existing_rows),
            ("conflicts", conflicts),
            ("skipped", skipped),
            ("blocked", error or ""),
            ("added", OrderedDict()),
            ("decision", decision),
        ])
        if error:
            self.add_warning({
                "kind": "model-rows-blocked", "target": target_rel,
                "message": "model-mode rows were not written: %s" % error})
        for conflict in conflicts:
            self.add_warning({
                "kind": "model-row-conflict", "source": str(conflict["agent"]),
                "target": target_rel,
                "message": "model-mode row for %s was not overwritten: %s" % (
                    conflict["agent"], conflict["reason"])})
        self.report["proposedModelRows"] = proposal

    def apply_model_rows(self):
        proposal = self.report.get("proposedModelRows")
        if not proposal or proposal.get("blocked"):
            return
        new_rows = OrderedDict()
        for name, row in proposal.get("new", {}).items():
            new_rows[name] = OrderedDict([("model", row["model"]), ("thinking", row["thinking"])])
        if not new_rows:
            return
        target_rel = proposal["target"]
        target = self._model_modes_target()
        raw, existing_agents, error = self._read_model_modes_override(target)
        if error:
            proposal["blocked"] = error
            proposal["decision"] = "not written: %s" % error
            return
        merged = OrderedDict(raw)
        merged["agents"] = OrderedDict(existing_agents)
        merged["agents"].update(new_rows)
        new_bytes = (json.dumps(merged, indent=2) + "\n").encode("utf-8")
        # The entry of an earlier apply gives way to the one made here.
        self.report["created"] = [
            item for item in self.report["created"] if item.get("target") != target_rel]
        if os.path.isfile(target) and not self._made_model_modes():
            with open(target, "rb") as handle:
                old_bytes = handle.read()
            self._change_file(target_rel, old_bytes, new_bytes)
        else:
            atomic_write_bytes(target, new_bytes, 0o644)
            self.report["created"].append({
                "kind": "model-modes", "target": target_rel,
                "sha256": sha_bytes(new_bytes), "mode": "0644"})
        proposal["added"] = new_rows
        decision = "added %d row(s) to %s (used only in anthropic mode; single mode unchanged)" % (
            len(new_rows), target_rel)
        if proposal.get("conflicts"):
            decision += "; %d conflicting existing row(s) kept unchanged" % len(
                proposal["conflicts"])
        proposal["decision"] = decision

    def build_org_chart_proposal(self):
        rows = []
        if self._agent_profiles:
            for profile in self._agent_profiles:
                rows.append((profile.get("name", ""), profile.get("description", "")))
        else:
            for converted in self.report["converted"]:
                if converted.get("kind") != "agent":
                    continue
                name = converted.get("name")
                desc = converted.get("description")
                if not name:
                    source_name = os.path.basename(converted.get("source", ""))
                    name = os.path.splitext(source_name)[0]
                if desc is None:
                    desc = ""
                rows.append((name, desc))
        if not rows and not self._workforce_org_chart_seen:
            return
        lines = ["# Org Chart", "", "## Roles", "",
                 "| Role | Department | Tier | Description | Verification |",
                 "|---|---|---|---|---|"]
        for name, desc in rows:
            cells = [str(name), "", "", flatten_whitespace(desc).replace("|", "\\|"),
                     "none found"]
            lines.append("| %s |" % " | ".join(cells))
        if not rows:
            lines.append("| none | | | | |")
        proposal = "\n".join(lines) + "\n"
        self.proposed_org_chart = proposal
        self.report["proposedOrgChart"] = proposal
        if self._org_chart_entry is not None:
            self._org_chart_entry["proposedRolesTable"] = proposal
            self._org_chart_entry["proposedText"] = proposal
            self._org_chart_entry["piFormat"] = (
                "Pi chart uses ## Roles (Claude uses ## Roster)")

    def finalize_agent_proposals(self):
        # add names/descriptions to converted agent entries for org chart proposal
        for entry in self.report["converted"]:
            if entry.get("kind") != "agent":
                continue
            source = entry.get("source")
            if not source or not os.path.isfile(source):
                continue
            try:
                fields, _body, _meta = parse_frontmatter_meta(safe_read_text(source))
            except Exception:
                continue
            entry["name"] = str(fields.get("name") or os.path.splitext(
                os.path.basename(source))[0])
            entry["description"] = flatten_whitespace(fields.get("description", ""))

    def finish_report(self):
        self.report["droppedByRule"] = list(self._global_drops.values())
        self.finalize_agent_proposals()
        self.build_org_chart_proposal()
        self.build_model_rows_proposal()
        self.report["summary"] = {
            "converted": len(self.report["converted"]),
            "needsDecision": len(self.report["needsDecision"]),
            "notCarried": len(self.report["notCarried"]),
            "conflicts": len(self.report["conflicts"]),
            "warnings": len(self.report["warnings"]),
            "unchanged": len(self.report.get("unchanged", [])),
            "changedSince": len(self.report.get("changedSince", [])),
            "unknownToolNames": len(self.report.get("unknownToolNames", [])),
            "leftoverClaudePaths": len(self.report.get("leftoverClaudePaths", [])),
            "sourceMissingPaths": len(self.report.get("sourceMissingPaths", [])),
            "workforceRecordsNotCarried": sum(
                1 for item in self.report["notCarried"]
                if str(item.get("sourceRelative", "")).startswith(".claude/workforce/")),
            "hooks": len(self.report.get("hooks", [])),
            "hooksCarried": sum(1 for item in self.report.get("hooks", [])
                                if item.get("carried")),
            "hooksNotProtected": sum(1 for item in self.report.get("hooks", [])
                                     if item.get("notProtectedInPi")),
            "denyRules": len(self.report.get("denyRules", [])),
            "denyRulesCarried": sum(1 for item in self.report.get("denyRules", [])
                                    if item.get("carried")),
            "denyRulesNotProtected": sum(1 for item in self.report.get("denyRules", [])
                                         if item.get("notProtectedInPi")),
            "unavailable": len(self.report.get("unavailable", [])),
        }
        return self.report

    def run(self):
        if self._earlier_left_out:
            self.add_warning({
                "kind": "earlier-report", "target": REPORT_JSON.replace(os.sep, "/"),
                "message": "%d entries of the earlier report are not as apply writes them, or "
                           "their backup is not; left out" % self._earlier_left_out})
        self.process_skills()
        self.process_agents()
        self.process_commands()
        self.process_rules()
        self.process_settings()
        self.process_hooks()
        self.process_mcp()
        self.process_workforce()
        self.process_context()
        self._build_manifest()
        self.sweep_unclassified()
        # First collect converted names for body rewriting (skills/agents entries exist now)
        for entry in self.report["converted"]:
            if entry.get("kind") == "skill":
                target_rel = entry.get("targetRelative", "")
                parts = target_rel.split("/")
                if len(parts) >= 3 and parts[0] == ".pi" and parts[1] == "skills":
                    self._converted_skills.add(parts[2])
            if entry.get("kind") == "agent":
                name = os.path.basename(entry.get("targetRelative", ""))
                if name.endswith(".md"):
                    self._converted_agents.add(name)
        self.finalize_pending_text()
        self.finish_report()
        if self.apply:
            blocked = self._blocked_write()
            if blocked:
                self.report["error"] = "Nothing was written: %s and run the command again." % blocked
                return self.report
            self.apply_writes()
            self.report["created"] = list(self.report["created"])
            self.write_reports()
        return self.report

    # -- apply / reports ---------------------------------------------------
    def _record_hook_approval(self, digest):
        """--accept-hooks brings the list; that these commands may run is asked on the terminal."""
        try:
            hook_approvals.remember_guards(self.project, self._manifest_data)
        except OSError:
            pass  # approve() below reports the same trouble
        refusal = hook_approvals.approve(self.project, digest, self._manifest_data)
        approval = "not approved yet: %s" % refusal if refusal else "approved"
        self.report["manifest"]["approval"] = approval
        if os.path.exists(os.path.join(self.project, ".git")):
            name = CLAUDE_HOOKS_REL.replace(os.sep, "/")
            self.report["manifest"]["commit"] = (
                "Commit %s: a clone or another git worktree has no hooks and deny rules without it." % name +
                (" Git ignores it now, so change .gitignore, or use git add -f."
                 if is_git_ignored(self.project, name) else ""))

    def _adds_to_agents(self):
        """Whether apply writes AGENTS.md: accepted, and still the text the proposal was made from."""
        if not (self.accept_instructions and self._proposed_agents_addition.strip()
                and os.path.isfile(self._agents_path) and not os.path.islink(self._agents_path)):
            return False
        try:
            return safe_read_text(self._agents_path) == self._agents_existing_text
        except (OSError, UnicodeError):
            return False

    def _made_model_modes(self):
        """Whether model-modes.json is a file that an earlier apply created, unchanged since."""
        made = self._prior_created.get(MODEL_MODES_REL.replace(os.sep, "/"))
        return made is not None and undo_step("created", made, self.project)[0] == "remove"

    def _blocked_write(self):
        """Why this apply cannot write a backup or the org chart, and what helps, or None."""
        chart = ".pi/workforce/org-chart.md"
        changed = []
        if self._adds_to_agents():
            changed.append("AGENTS.md")
        if (self.accept_model_rows and (self.report.get("proposedModelRows") or {}).get("new")
                and os.path.isfile(self._model_modes_target()) and not self._made_model_modes()):
            changed.append(MODEL_MODES_REL.replace(os.sep, "/"))
        writes = [CHANGED_FILES[rel] for rel in changed]
        if (self.accept_org_chart and getattr(self, "proposed_org_chart", None)
                and not os.path.lexists(os.path.join(self.project, chart))):
            writes.append(chart)
        for rel in writes:
            if not safe_target(os.path.join(self.project, rel), self.project):
                return ("%s, or a folder on the way to it, is a link. Replace the link with a real "
                        "folder" % rel)
        for rel in changed:
            backup = os.path.join(self.project, CHANGED_FILES[rel])
            folder = os.path.dirname(backup)
            taken = os.path.lexists(backup) or os.path.lexists(folder) and not os.path.isdir(folder)
            # Only a file that is still as the last apply left it keeps the backup from then. A
            # backup with the bytes of the file is as good as the one that apply would write.
            if (taken and not same_bytes(backup, os.path.join(self.project, rel))
                    and not any(undo_step("modifiedFiles", item, self.project)[0] == "restore"
                                for item in self._earlier["modifiedFiles"] if item["target"] == rel)):
                return ("%s, or its folder, is there already and is not the backup of %s as it is "
                        "now. Move it to another place" % (CHANGED_FILES[rel], rel))
        return None

    def _change_file(self, rel, old_bytes, new_bytes):
        """Write a file of CHANGED_FILES; its first original stays as the backup."""
        target = os.path.join(self.project, rel)
        backup = os.path.join(self.project, CHANGED_FILES[rel])
        if not os.path.lexists(backup):
            atomic_write_bytes(backup, old_bytes, 0o600)
        atomic_write_bytes(target, new_bytes, mode_of(target))
        self.report["modifiedFiles"].append({
            "target": rel,
            "sha256": sha_bytes(new_bytes),
            "originalSha256": sha_file(backup),
            "backup": CHANGED_FILES[rel],
        })

    def apply_writes(self):
        previous = self._previous
        # Keep earlier conversion-time body path checks so --check still knows
        # which paths were already missing in the Claude source after a repeat apply.
        if previous:
            seen_checks = set(
                (item.get("targetRelative"), item.get("kind"), item.get("path"),
                 item.get("line"))
                for item in self.report.get("bodyPathSourceChecks", [])
                if isinstance(item, dict))
            for item in report_entries(previous, "bodyPathSourceChecks"):
                key = (item.get("targetRelative"), item.get("kind"), item.get("path"),
                       item.get("line"))
                if key in seen_checks:
                    continue
                seen_checks.add(key)
                self.report.setdefault("bodyPathSourceChecks", []).append(item)
            seen_missing = set(
                (item.get("targetRelative"), item.get("path"))
                for item in self.report.get("sourceMissingPaths", [])
                if isinstance(item, dict))
            for item in report_entries(previous, "sourceMissingPaths"):
                key = (item.get("targetRelative"), item.get("path"))
                if key in seen_missing:
                    continue
                seen_missing.add(key)
                self.report.setdefault("sourceMissingPaths", []).append(item)
            if isinstance(self.report.get("summary"), dict):
                self.report["summary"]["sourceMissingPaths"] = len(
                    self.report.get("sourceMissingPaths", []))
        for plan in self._planned:
            target = plan["target"]
            entry = plan["entry"]
            if not safe_target(target, self.project):
                self.report["warnings"].append({
                    "kind": "unsafe-target", "target": target,
                    "message": "target path became unsafe; skipped"})
                continue
            if os.path.islink(target) or os.path.exists(target):
                self.report["warnings"].append({
                    "kind": "target-appeared", "target": target,
                    "message": "target appeared before write; not overwritten"})
                continue
            atomic_write_bytes(target, plan["data"], plan["mode"])
            digest = sha_bytes(plan["data"])
            entry["sha256"] = digest
            self.report["created"].append({
                "kind": plan["kind"],
                "target": rel_to(target, self.project),
                "sha256": digest,
                "mode": "%04o" % (plan["mode"] & 0o777),
            })
        # H1b: write the Claude hooks/deny manifest only with explicit consent.
        if self.accept_hooks and not self._manifest_conflict:
            target = os.path.join(self.project, CLAUDE_HOOKS_REL)
            rel = rel_to(target, self.project)
            if not safe_target(target, self.project):
                self.add_warning({
                    "kind": "unsafe-target", "target": rel,
                    "message": "claude-hooks manifest target became unsafe; skipped"})
                if isinstance(self.report.get("manifest"), dict):
                    self.report["manifest"]["status"] = "skipped-unsafe"
            else:
                status = "written"
                if os.path.lexists(target):
                    if os.path.islink(target) or not os.path.isfile(target):
                        self._manifest_conflict = "existing manifest is not a regular file"
                        if isinstance(self.report.get("manifest"), dict):
                            self.report["manifest"]["status"] = "conflict"
                            self.report["manifest"]["reason"] = self._manifest_conflict
                    else:
                        with open(target, "rb") as handle:
                            old_bytes = handle.read()
                        old_mode = "%04o" % (mode_of(target) & 0o777)
                        if old_bytes == self._manifest_bytes:
                            status = "unchanged"
                            if old_mode != "0600":
                                os.chmod(target, CLAUDE_HOOKS_MODE)
                        else:
                            atomic_write_bytes(target, self._manifest_bytes,
                                               CLAUDE_HOOKS_MODE)
                else:
                    atomic_write_bytes(target, self._manifest_bytes,
                                       CLAUDE_HOOKS_MODE)
                digest = sha_bytes(self._manifest_bytes)
                if self._manifest_conflict:
                    if isinstance(self.report.get("manifest"), dict):
                        self.report["manifest"]["status"] = "conflict"
                        self.report["manifest"]["reason"] = self._manifest_conflict
                    self.report["conflicts"].append({
                        "kind": "claude-hooks-manifest", "target": rel,
                        "targetRelative": rel, "reason": self._manifest_conflict,
                        "conflict": True})
                else:
                    if isinstance(self.report.get("manifest"), dict):
                        self.report["manifest"]["status"] = status
                    self.report["created"].append({
                        "kind": "claude-hooks-manifest",
                        "target": rel,
                        "sha256": digest,
                        "mode": "0600",
                    })
                    self._record_hook_approval(digest)
        # Keep previous converter-created files in the undo set so a second apply
        # does not orphan files the first apply created.
        current_targets = set(item.get("target") for item in self.report["created"])
        for old in self._earlier["created"]:
            rel = old["target"]
            if rel in current_targets:
                continue
            abs_target = os.path.join(self.project, rel)
            if os.path.exists(abs_target) and not os.path.islink(abs_target):
                self.report["created"].append(old)
                current_targets.add(rel)
        # Optional accepted instructions merge (only on explicit flag)
        if self._adds_to_agents():
            with open(self._agents_path, "rb") as handle:
                old_bytes = handle.read()
            self._change_file("AGENTS.md", old_bytes, self._proposal_agents_text.encode("utf-8"))
        elif (self.accept_instructions and self._proposed_agents_addition.strip()
              and os.path.lexists(self._agents_path)):
            self.add_warning({
                "kind": "agents-md-not-written", "target": "AGENTS.md",
                "message": "nothing was added to AGENTS.md: it is a link, cannot be read as UTF-8, "
                           "or changed while apply ran"})
        # Optional accepted model-mode project rows (only on explicit opt-in)
        if self.accept_model_rows:
            self.apply_model_rows()
        # Keep earlier modified-file backups in the undo set across repeat runs, but not of a file
        # that was deleted since and that apply created anew.
        for old in self._earlier["modifiedFiles"]:
            if not any(item["target"] == old["target"]
                       for item in self.report["modifiedFiles"] + self.report["created"]):
                self.report["modifiedFiles"].append(old)
        # Optional accepted org chart proposal (never overwrite existing)
        if self.accept_org_chart and getattr(self, "proposed_org_chart", None):
            target = os.path.join(self.project, ".pi", "workforce", "org-chart.md")
            if not os.path.islink(target) and not os.path.exists(target):
                data = self.proposed_org_chart.encode("utf-8")
                atomic_write_bytes(target, data, 0o644)
                self.report["created"].append({
                    "kind": "org-chart", "target": rel_to(target, self.project),
                    "sha256": sha_bytes(data), "mode": "0644"})
            else:
                self.add_warning({
                    "kind": "org-chart-exists",
                    "target": ".pi/workforce/org-chart.md",
                    "message": ("existing .pi/workforce/org-chart.md is never overwritten; "
                                "the proposed Roles table was not written")})

    def readable_report(self, report=None):
        report = report or self.report
        lines = [
            "# Claude to Pi conversion report",
            "",
            "Project: %s" % report.get("project", ""),
            "Mode: %s" % ("apply" if report.get("apply") else "dry run (nothing written)"),
            "",
            "## Summary",
            "",
        ]
        converted = report.get("converted", [])
        needs = report.get("needsDecision", [])
        not_carried = report.get("notCarried", [])
        unchanged = report.get("unchanged", [])
        changed_since = report.get("changedSince", [])
        workforce_lost = [item for item in not_carried
                          if str(item.get("sourceRelative", "")).startswith(
                              ".claude/workforce/")]
        other_lost = [item for item in not_carried if item not in workforce_lost]
        lines.append(
            "Counts: converted %d | already converted, unchanged %d | changed since, left alone %d | "
            "needs a decision %d | not carried over %d | conflicts %d | warnings %d" % (
                len(converted), len(unchanged), len(changed_since), len(needs),
                len(not_carried), len(report.get("conflicts", [])),
                len(report.get("warnings", []))))
        kind_counts = OrderedDict()
        for item in converted:
            kind = item.get("kind", "file")
            kind_counts[kind] = kind_counts.get(kind, 0) + 1
        if kind_counts:
            lines.append("Converted: " + ", ".join(
                "%s x %d" % (kind, count) for kind, count in kind_counts.items()))
        if needs:
            lines.append("Decisions:")
            decision_groups = OrderedDict()
            for item in needs:
                kind = item.get("kind", "file")
                reason = str(item.get("reason", ""))
                if item.get("status"):
                    short = reason
                elif kind == "handoff":
                    short = "open handoff needs a decision (not copied by default)"
                elif item.get("options") and item.get("nameClash"):
                    short = ("name clash with Pi Workforce's %s '%s'; recommended "
                             "--project-wins %s, or --rename-clash %s=NEW, or "
                             "--keep-clash %s" % (
                                 kind, item.get("name"), item.get("name"),
                                 item.get("name"), item.get("name")))
                elif kind in ("settings-hook", "frontmatter-hook"):
                    short = "accept with --accept-hooks (listed under Hooks carried into Pi)"
                elif kind == "settings-deny":
                    short = "accept with --accept-hooks (listed under Deny rules carried into Pi)"
                elif item.get("options"):
                    rec = next((opt for opt in item["options"]
                                if opt.get("recommended")), item["options"][0])
                    short = "recommended: %s" % rec.get("label")
                else:
                    short = reason.split(";")[0].split("\n")[0].strip()
                limit = 240 if item.get("options") else 92
                if len(short) > limit:
                    short = short[:limit - 3].rstrip() + "..."
                key = (kind, short)
                decision_groups[key] = decision_groups.get(key, 0) + 1
            for (kind, reason), count in list(decision_groups.items())[:8]:
                lines.append("- %s x %d: %s" % (kind, count, reason))
            if len(decision_groups) > 8:
                lines.append("- ... and %d more decision groups (full list in JSON)" % (
                    len(decision_groups) - 8))
        if not_carried:
            lines.append("Lost (not carried over):")
            lost_groups = OrderedDict()
            for item in other_lost:
                kind = item.get("kind", "file")
                reason = str(item.get("reason", ""))
                short = reason.split(";")[0].split("\n")[0].strip()
                if short.startswith("symlink"):
                    short = "symlink is not followed (target named in JSON)"
                if len(short) > 92:
                    short = short[:89].rstrip() + "..."
                key = (kind, short)
                lost_groups[key] = lost_groups.get(key, 0) + 1
            for (kind, reason), count in list(lost_groups.items())[:8]:
                lines.append("- %s x %d: %s" % (kind, count, reason))
            if len(lost_groups) > 8:
                lines.append("- ... and %d more loss groups (full list in JSON)" % (
                    len(lost_groups) - 8))
            if workforce_lost:
                lines.append("- .claude/workforce records x %d: not carried over "
                             "(details in convert-report.json)" % len(workforce_lost))
        dropped = report.get("droppedByRule", [])
        if dropped:
            lines.append("Lost by rule: " + ", ".join(
                "%s (%d)" % (item.get("field"), len(item.get("sources", [])))
                for item in dropped))
        model_rows = report.get("proposedModelRows")
        if model_rows:
            summary = (
                "Model-mode rows proposed: %d (new %d | existing %d | conflicts %d); "
                "used only in anthropic mode, single mode unchanged" % (
                    len(model_rows.get("rows", {})), len(model_rows.get("new", {})),
                    len(model_rows.get("existing", {})), len(model_rows.get("conflicts", []))))
            if model_rows.get("skipped"):
                summary += "; skipped %d" % len(model_rows["skipped"])
            lines.append(summary)
        hooks_waiting = ("NOT ACTIVE YET: nothing below runs or blocks in Pi until you say yes with "
                         "--apply --accept-hooks." if not report.get("hooksAccepted") else "")
        if report.get("hooks") or report.get("denyRules") or report.get("unavailable"):
            hooks_list = report.get("hooks", [])
            deny_list = report.get("denyRules", [])
            lines.append(
                "Hooks carried into Pi: %d (NOT PROTECTED %d) | Deny rules carried into Pi: %d "
                "(NOT PROTECTED %d) | unavailable %d" % (
                    sum(1 for h in hooks_list if h.get("carried")),
                    sum(1 for h in hooks_list if h.get("notProtectedInPi")),
                    sum(1 for d in deny_list if d.get("carried")),
                    sum(1 for d in deny_list if d.get("notProtectedInPi")),
                    len(report.get("unavailable", []))))
            if hooks_waiting and (hooks_list or deny_list):
                lines.append(hooks_waiting)
            if (report.get("manifest") or {}).get("commit"):
                lines.append(report["manifest"]["commit"])
        if report.get("unknownToolNames"):
            names = set(x.get("name") for x in report["unknownToolNames"])
            lines.append("Body tool names not in Pi: %d mentions across %d names "
                         "(grouped below; full list in JSON)" % (
                             len(report["unknownToolNames"]), len(names)))
        if report.get("variablesToSet"):
            lines.append("Secrets redacted to placeholders (set in environment): " + ", ".join(
                "${%s}" % x.get("variable") for x in report["variablesToSet"]))
        if report.get("imports"):
            lines.append("Claude @path imports not expanded by Pi: %d" % len(report["imports"]))
        if report.get("leftoverClaudePaths"):
            lines.append("Leftover .claude paths in converted bodies (information only; "
                         "details in convert-report.json): %d" % len(
                             report["leftoverClaudePaths"]))
        if report.get("sourceMissingPaths"):
            lines.append("Body paths already missing in the Claude project (information only; "
                         "details in convert-report.json): %d" % len(
                             report["sourceMissingPaths"]))
        lines.extend(["", "## Converted"])
        for item in converted:
            lines.append("- %s: %s -> %s" % (
                item.get("kind", "file"), item.get("sourceRelative", item.get("source")),
                item.get("targetRelative", item.get("target"))))
        lines.append("")
        lines.append("## Needs a decision")
        hook_decision_groups = OrderedDict()
        for item in needs:
            kind = item.get("kind")
            if kind not in ("settings-hook", "frontmatter-hook"):
                continue
            source = item.get("sourceRelative", item.get("source"))
            if item.get("script"):
                script_display = str(item.get("script"))
            else:
                script_display = "inline shell: %s" % (
                    item.get("command") or "<empty>")
            context = hook_display_context(item.get("event"), item.get("matcher", ""))
            group_key = (kind, str(source), script_display)
            contexts = hook_decision_groups.setdefault(group_key, [])
            if context not in contexts:
                contexts.append(context)
        emitted_hook_decisions = set()
        for item in needs:
            kind = item.get("kind", "file")
            source = item.get("sourceRelative", item.get("source"))
            if kind in ("settings-hook", "frontmatter-hook"):
                if item.get("script"):
                    script_display = str(item.get("script"))
                else:
                    script_display = "inline shell: %s" % (
                        item.get("command") or "<empty>")
                group_key = (kind, str(source), script_display)
                if group_key in emitted_hook_decisions:
                    continue
                emitted_hook_decisions.add(group_key)
                contexts = hook_decision_groups.get(group_key, [])
                lines.append("- %s: %s — %s: %s (accept with --accept-hooks)" % (
                    kind, source, ", ".join(contexts), script_display))
            elif kind == "settings-deny":
                rules = item.get("rules") or []
                detail = "; ".join(str(rule) for rule in rules) if rules else str(
                    item.get("reason", ""))
                lines.append("- %s: %s (%s; accept with --accept-hooks)" % (
                    kind, source, detail))
            else:
                lines.append("- %s: %s (%s)" % (
                    kind, source, item.get("reason", "")))
        if other_lost:
            lines.append("")
            lines.append("## Not carried over")
            for item in other_lost:
                lines.append("- %s: %s (%s)" % (
                    item.get("kind", "file"), item.get("sourceRelative", item.get("source")),
                    item.get("reason", "")))
        if report.get("imports"):
            lines.extend(["", "## @path imports (not expanded by Pi)"])
            for item in report["imports"]:
                lines.append("- %s:%s %s" % (item.get("file"), item.get("line"), item.get("text")))
        if report.get("hooks"):
            lines.extend(["", "## Hooks carried into Pi"])
            if hooks_waiting:
                lines.append(hooks_waiting)
            if (report.get("manifest") or {}).get("approval"):
                lines.append("Approval to run them: %s." % report["manifest"]["approval"])
            hook_groups = OrderedDict()
            for item in report["hooks"]:
                script_display = hook_display_script(item)
                validation = item.get("scriptValidation") or {}
                script_state = validation.get("status")
                details = []
                if not item.get("carried"):
                    details.append("not carried")
                elif script_state and script_state not in ("ok", "inline"):
                    details.append("script %s" % script_state)
                detail_text = (" (%s)" % "; ".join(details)) if details else ""
                suffix = ""
                if item.get("notProtectedInPi"):
                    suffix = " — NOT PROTECTED IN PI: %s" % item["notProtectedInPi"]
                group_key = (script_display, detail_text, suffix)
                context = hook_display_context(item.get("event"),
                                               item.get("matcher", ""))
                contexts = hook_groups.setdefault(group_key, [])
                if context not in contexts:
                    contexts.append(context)
            for (script_display, detail_text, suffix), contexts in hook_groups.items():
                lines.append("- %s: %s%s%s" % (
                    ", ".join(contexts), script_display, detail_text, suffix))
        if report.get("hookScripts"):
            lines.extend(["", "## Hook script validation"])
            script_groups = OrderedDict()
            for item in report["hookScripts"]:
                script_display = item.get("script") or item.get("path")
                if not script_display and item.get("status") == "inline":
                    continue
                if not script_display:
                    script_display = "<inline shell command>"
                status = item.get("status")
                reason = item.get("reason", "")
                group_key = (script_display, status, reason)
                script_groups[group_key] = script_groups.get(group_key, 0) + 1
            for (script_display, status, reason), _count in script_groups.items():
                if status == "ok":
                    lines.append("- %s: ok" % script_display)
                else:
                    lines.append("- %s: %s (%s)" % (
                        script_display, status, reason))
        if report.get("denyRules"):
            lines.extend(["", "## Deny rules carried into Pi"])
            if hooks_waiting:
                lines.append(hooks_waiting)
            for item in report["denyRules"]:
                parsed = item.get("parsed") or {}
                carried_state = "carried" if item.get("carried") else "not carried"
                parsed_text = "tool=%s kind=%s match=%s" % (
                    parsed.get("tool"), parsed.get("kind"), parsed.get("match"))
                suffix = ""
                if item.get("notProtectedInPi"):
                    suffix = " — NOT PROTECTED IN PI: %s" % item["notProtectedInPi"]
                lines.append("- %s (source %s; %s; %s)%s" % (
                    item.get("raw"), item.get("source", item.get("file")),
                    carried_state, parsed_text, suffix))
        if report.get("unavailable"):
            lines.extend(["", "## Unavailable / NOT PROTECTED in Pi"])
            for item in report["unavailable"]:
                labels = [str(item.get("kind", "unavailable"))]
                for key in ("event", "matcher", "tool", "value", "field", "script",
                            "role", "status", "source"):
                    if item.get(key) not in (None, ""):
                        labels.append("%s=%s" % (key, item.get(key)))
                lines.append("- %s — NOT PROTECTED IN PI: %s" % (
                    " ".join(labels), item.get("reason", "")))
        if report.get("generalNote"):
            lines.extend(["", report["generalNote"]])
        if report.get("unknownToolNames"):
            lines.extend(["", "## Tool names that do not exist in Pi "
                          "(grouped; full list in convert-report.json)"])
            grouped = OrderedDict()
            for item in report["unknownToolNames"]:
                name = item.get("name")
                group = grouped.setdefault(name, {"count": 0, "places": [], "seen": set()})
                group["count"] += 1
                place = "%s:%s" % (item.get("file"), item.get("line"))
                if place not in group["seen"] and len(group["places"]) < 3:
                    group["seen"].add(place)
                    group["places"].append(place)
            for name, group in grouped.items():
                extra = ""
                if group["count"] > len(group["places"]):
                    extra = " (+%d more; full list in JSON)" % (
                        group["count"] - len(group["places"]))
                lines.append("- %s x %d: %s%s" % (
                    name, group["count"], ", ".join(group["places"]), extra))
        if report.get("variablesToSet"):
            lines.extend(["", "## MCP environment variables to set"])
            for item in report["variablesToSet"]:
                lines.append("- ${%s} (%s %s)" % (
                    item.get("variable"), item.get("server"), item.get("path")))
        if report.get("warnings"):
            lines.extend(["", "## Warnings"])
            for item in report["warnings"]:
                lines.append("- %s" % item.get("message", item))
        if report.get("handoffs"):
            lines.extend(["", "## Handoffs"])
            for item in report["handoffs"]:
                lines.append("- %s: %s" % (item.get("folder"), item.get("note", "")))
        if report.get("proposedOrgChart"):
            lines.extend(["", "## Proposed org chart (Pi ## Roles; written with "
                          "--accept-org-chart only if no chart exists)",
                          "```markdown", report["proposedOrgChart"].rstrip("\n"), "```"])
        if report.get("proposedModelRows"):
            proposal = report["proposedModelRows"]
            lines.extend(["", "## Proposed model-mode rows (used only in anthropic mode; "
                          "single mode unchanged; written with --accept-model-rows only if you agree)"])
            lines.append("Target: %s" % proposal.get("target"))
            if proposal.get("blocked"):
                lines.append("- blocked: %s" % proposal["blocked"])
            conflict_names = set(c.get("agent") for c in proposal.get("conflicts", []))
            for agent, row in proposal.get("rows", {}).items():
                if agent in proposal.get("new", {}):
                    status = "new"
                elif agent in proposal.get("existing", {}):
                    status = "existing"
                elif agent in conflict_names:
                    status = "conflict"
                else:
                    status = "proposed"
                lines.append("- %s: %s, thinking %s (%s; from %s)" % (
                    agent, row.get("model"), row.get("thinking"), status,
                    proposal.get("sources", {}).get(agent, "")))
            for item in proposal.get("skipped", []):
                lines.append("- skipped %s: model %s; no row made (%s; from %s)" % (
                    item.get("agent"), item.get("model"), item.get("reason"),
                    item.get("sourceRelative", "")))
            for conflict in proposal.get("conflicts", []):
                lines.append("- conflict for %s: existing %s, proposed %s; %s" % (
                    conflict.get("agent"), json.dumps(conflict.get("existing")),
                    json.dumps(conflict.get("proposed")), conflict.get("reason")))
            if proposal.get("added"):
                lines.append("Added rows: " + ", ".join(sorted(proposal["added"].keys())))
            lines.append("Decision: %s" % proposal.get("decision", ""))
        if report.get("proposedAgentsMd"):
            addition = report.get("proposedAgentsAddition") or report["proposedAgentsMd"]
            lines.extend(["", "## Proposed AGENTS.md addition (only written if you agree "
                          "with --accept-agents-md)",
                          "```markdown", addition.rstrip("\n"), "```"])
        lines.append("")
        # The proposed files are shown as they would be written, line by line.
        lines = [hook_approvals.show_hidden(line) if before == "```markdown" else _report_line(line)
                 for before, line in zip([""] + lines, lines)]
        return "\n".join(lines) + "\n"

    def write_reports(self):
        project = self.project
        json_path = os.path.join(project, REPORT_JSON)
        md_path = os.path.join(project, REPORT_MD)
        if safe_target(json_path, project):
            atomic_write(json_path, json.dumps(self.report, indent=2, sort_keys=True) + "\n")
        if safe_target(md_path, project):
            atomic_write(md_path, self.readable_report())


# ---------------------------------------------------------------------------
# public API + undo + CLI

def convert_project(project, apply=False, accept_instructions=False,
                    accept_org_chart=False, accept_agents_md=False,
                    accept_model_rows=False, accept_hooks=False,
                    copy_handoffs=None, copy_handoff=None, rename_clashes=None,
                    project_wins=None, keep_clashes=None):
    names = []
    if copy_handoffs is not None:
        if isinstance(copy_handoffs, str):
            names.append(copy_handoffs)
        else:
            names.extend(copy_handoffs)
    if copy_handoff is not None:
        if isinstance(copy_handoff, str):
            names.append(copy_handoff)
        else:
            names.extend(copy_handoff)
    return Converter(project, apply=apply,
                     accept_instructions=accept_instructions,
                     accept_agents_md=accept_agents_md,
                     accept_org_chart=accept_org_chart,
                     accept_model_rows=accept_model_rows,
                     accept_hooks=accept_hooks,
                     copy_handoffs=names, rename_clashes=rename_clashes,
                     project_wins=project_wins, keep_clashes=keep_clashes).run()


def convert(project, apply=False, **kwargs):
    return convert_project(project, apply=apply, **kwargs)


def approve_hooks(project):
    """pwf convert --approve-hooks: show the project's hooks and ask for the user's yes."""
    if hook_approvals.inside_pi():
        print("Refused: this must be the user's own yes. Run it in a terminal outside Pi.")
        return 1
    path = os.path.join(os.path.abspath(str(project)), CLAUDE_HOOKS_REL)
    try:
        if os.path.islink(path):
            raise ValueError("it is a symlink")
        with open(path, "rb") as handle:
            data = handle.read()
        refusal = hook_approvals.approve(
            project, sha_bytes(data), json.loads(data.decode("utf-8")))
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        print("No usable %s in this project: %s" % (CLAUDE_HOOKS_REL, error))
        return 1
    if refusal:
        print("Not approved: %s." % refusal)
        return 1
    print("Approved: Pi works with this list of hooks and deny rules in %s. A change to the list "
          "asks again; --undo takes the approval back." % os.path.realpath(str(project)))
    return 0


def forget_hooks(project):
    """pwf convert --forget-hooks: on the user's typed yes, Pi no longer looks for the project's
    hooks and deny rules."""
    refusal = hook_approvals.keep_guards(project) if hook_approvals.on_terminal() else hook_approvals.ONLY_YOU
    if refusal:
        print(refusal)
        return 1
    name = os.path.realpath(str(project))
    try:
        known = hook_approvals.forget(project)
    except OSError as error:
        print("Nothing changed: %s." % (error.strerror or error))
        return 1
    print("Pi no longer looks for hooks and deny rules in %s. Every file stays as it is." % name
          if known else "Pi knows no hooks or deny rules of %s." % name)
    return 0


def plan_undo(project):
    """What undo would do with the project as it is now: (result, report, todo). Changes nothing.

    todo names each file to restore, with the bytes of its original, or to remove, with None. When
    the report holds anything that apply does not write, result has an "error" and todo is void."""
    report_path = os.path.join(project, REPORT_JSON)
    report_rel = REPORT_JSON.replace(os.sep, "/")
    result = {
        "version": 1,
        "tool": "pwf convert",
        "action": "undo",
        "project": project,
        "dryRun": False,
        "removed": [],
        "keptEdited": [],
        "kept": [],
        "missing": [],
        "restored": [],
        "unsafe": [],
        "conflicts": [],
        "reportRemoved": False,
    }
    todo = OrderedDict()
    report = read_report(project)
    lists = [(key, (report or {}).get(key, [])) for key in ("created", "modifiedFiles")]
    if os.path.lexists(report_path) and (
            report is None or not all(isinstance(items, list) for _key, items in lists)):
        result["error"] = ("Nothing was changed: %s could not be read as a report of apply, or a "
                           "folder on the way to it is a link. Put it back as apply wrote it, from "
                           "git for example, and run the command again." % report_rel)
        return result, report, todo
    made = set()
    for key, items in lists:
        for item in reversed(items):
            step, detail = undo_step(key, item, project)
            rel = item.get("target") if isinstance(item, dict) else item
            if step != "unsafe" and key == "created":
                made.add(rel)
            elif step != "unsafe" and rel in made:
                continue  # changed by one apply, deleted, and created by a later one
            if step in ("restore", "remove"):
                folders = [os.path.dirname(os.path.join(project, path))
                           for path in ((rel, CHANGED_FILES[rel]) if step == "restore" else (rel,))]
                if rel in todo or not all(os.access(folder, os.W_OK | os.X_OK) for folder in folders):
                    step = "unsafe"
                else:
                    todo[rel] = detail
            if step == "unsafe":
                result["unsafe"].append(str(rel))
            elif step == "missing":
                result["missing"].append(rel)
            elif step == "kept":
                result["keptEdited"].append(rel)
                result["conflicts"].append({"target": rel, "reason": detail})
    if result["unsafe"]:
        result["keptEdited"], result["missing"], result["conflicts"] = [], [], []
        result["error"] = (
            "Nothing was changed: these entries of %s are not as apply writes them, their backup is "
            "another one, or their folder cannot be written. Look at each path: make its folder "
            "writable, put a real folder in the place of a link, or put its backup back. An entry "
            "that is not from your own apply you can take out of the report; its file then stays as "
            "it is. Run the command again after that." % report_rel)
    return result, report, todo


def undo_project(project):
    """Take back what apply wrote. The whole report is checked first; nothing is changed, and no
    approval forgotten, when it holds anything that apply does not write."""
    project = os.path.abspath(str(project))
    report_path = os.path.join(project, REPORT_JSON)
    md_path = os.path.join(project, REPORT_MD)
    result, report, todo = plan_undo(project)
    if result.get("error"):
        return result
    refusal = hook_approvals.keep_guards(project)
    if refusal:
        result["error"] = refusal
        return result
    # The answer may have taken any time: only what holds now counts.
    result, report, todo = plan_undo(project)
    if result.get("error"):
        return result
    try:
        forgotten = hook_approvals.forget(project)
    except OSError as error:
        result["error"] = "nothing changed: %s" % (error.strerror or error)
        return result
    if not os.path.lexists(report_path):
        result["note"] = "no convert report found; nothing to undo"
        return result
    for rel, original in todo.items():
        path = rel
        try:
            if original is None:
                os.unlink(os.path.join(project, path))
                result["removed"].append(rel)
            else:
                target = os.path.join(project, path)
                atomic_write_bytes(target, original, mode_of(target))
                result["restored"].append(rel)
                path = CHANGED_FILES[rel]
                os.unlink(os.path.join(project, path))
        except OSError as error:
            done = result["restored"] + result["removed"]
            result["notUndone"] = [name for name in todo if name not in done]
            result["error"] = "Stopped at %s: %s. Only the files listed as restored or removed are " \
                "undone.%s Run the command again when the cause is gone." % (
                    path, error.strerror or error,
                    " Pi no longer looks for hooks and deny rules in this project." if forgotten else "")
            return result
        prune_empty(os.path.dirname(os.path.join(project, path)), project)
    # remove generated report files only when nothing was kept edited
    if not result["keptEdited"]:
        for path in (report_path, md_path):
            if os.path.isfile(path) and not os.path.islink(path):
                try:
                    os.unlink(path)
                    if path == report_path:
                        result["reportRemoved"] = True
                except OSError:
                    pass
        prune_empty(os.path.dirname(report_path), project)
    else:
        report["undo"] = result
        try:
            atomic_write(report_path, json.dumps(report, indent=2, sort_keys=True) + "\n")
            atomic_write(md_path, "# Claude to Pi conversion undo report\n\n"
                         + "Removed unchanged created files: %d\n" % len(result["removed"])
                         + "Kept edited files: %d\n" % len(result["keptEdited"])
                         + "".join("- kept edited: %s\n" % p for p in result["keptEdited"]))
        except Exception:
            pass
    result["kept"] = list(result.get("keptEdited", []))
    result["edited"] = list(result.get("keptEdited", []))
    return result


def _check_frontmatter(text):
    if text.startswith("\ufeff"):
        text = text[1:]
    raw_lines = text.splitlines(True)
    if not raw_lines or raw_lines[0].strip() != "---":
        return None, None, 1
    closing = None
    for idx in range(1, len(raw_lines)):
        if raw_lines[idx].strip() == "---":
            closing = idx
            break
    if closing is None:
        return None, None, 1
    fields, body, meta = parse_frontmatter_meta(text)
    return fields, body, meta.get("bodyStart", closing + 2)


def _check_body_paths_split(body, body_start, target_rel, project, skill_dir,
                             source_missing=None):
    faults = []
    already = []
    if not body:
        return faults, already
    seen = set()
    source_missing = source_missing or set()

    def add(token, line_no):
        key = (token, line_no)
        if key in seen:
            return
        seen.add(key)
        if (target_rel, token) in source_missing:
            already.append("%s: already missing in the Claude project: %s at line %d" % (
                target_rel, token, line_no))
        else:
            faults.append("%s: missing path %s at line %d" % (
                target_rel, token, line_no))

    for index, line in enumerate(body.splitlines(), 1):
        line_no = body_start + index - 1
        for match in PI_PATH_IN_BODY_RX.finditer(line):
            token = _clean_body_path_token(match.group(1))
            if not token or not token.startswith(".pi/"):
                continue
            candidate = os.path.join(os.path.abspath(str(project)), token)
            if os.path.normpath(token).startswith("..") or not os.path.exists(candidate):
                add(token, line_no)
        if skill_dir:
            for match in SKILL_REL_PATH_RX.finditer(line):
                token = _clean_body_path_token(match.group(1))
                if not token:
                    continue
                rel = token[2:] if token.startswith("./") else token
                candidate = os.path.normpath(os.path.join(skill_dir, rel))
                if not inside(candidate, skill_dir):
                    continue
                if not os.path.exists(candidate):
                    add(token, line_no)
    return faults, already


def _check_body_paths(body, body_start, target_rel, project, skill_dir):
    return _check_body_paths_split(
        body, body_start, target_rel, project, skill_dir, None)[0]


def _check_hook_manifest(project):
    """Return (manifest_or_None, schema_fault_lines) without following links."""
    manifest_path = os.path.join(project, CLAUDE_HOOKS_REL)
    manifest_rel = CLAUDE_HOOKS_REL.replace(os.sep, "/")
    faults = []
    manifest = None
    if not safe_target(manifest_path, project):
        faults.append("%s: manifest is a symlink or lies behind one, not a regular file" % manifest_rel)
    elif os.path.exists(manifest_path):
        if not os.path.isfile(manifest_path):
            faults.append("%s: manifest is not a regular file" % manifest_rel)
        else:
            try:
                with open(manifest_path, "r", encoding="utf-8") as handle:
                    manifest = json.load(handle)
            except Exception:
                faults.append("%s: manifest could not be read as JSON" % manifest_rel)
                manifest = None
            else:
                if not isinstance(manifest, dict) or manifest.get("version") != 1:
                    faults.append("%s: malformed manifest or unsupported version" % manifest_rel)
                    manifest = None
                elif not isinstance(manifest.get("hooks", []), list) or not isinstance(
                        manifest.get("denyRules", []), list) or not isinstance(
                        manifest.get("unavailable", []), list):
                    faults.append("%s: malformed manifest fields" % manifest_rel)
                    manifest = None
                elif any(not isinstance(item, dict)
                         for item in manifest.get("hooks", [])):
                    faults.append("%s: manifest has a malformed hook entry" % manifest_rel)
                    manifest = None
    return manifest, faults


def _hook_check_timeout_sec(entry):
    event = str(entry.get("event") or "")
    raw = entry.get("timeoutSec")
    timeout = None
    if (isinstance(raw, (int, float)) and not isinstance(raw, bool) and
            raw > 0):
        timeout = float(raw)
    if timeout is None:
        timeout = float(CLAUDE_HOOK_TIMEOUT_DEFAULTS.get(
            event, CLAUDE_HOOK_DEFAULT_TIMEOUT_SEC))
    return min(timeout, float(CLAUDE_HOOK_CHECK_TIMEOUT_CAP_SEC))


_HOOK_CHECK_SIMPLE_MATCHER_RX = re.compile(r"^[A-Za-z0-9_\-\s,|*]+$")


def _hook_check_matcher_tokens(matcher):
    text = "" if matcher is None else str(matcher)
    if text.strip() in ("", "*"):
        return []
    if _HOOK_CHECK_SIMPLE_MATCHER_RX.match(text):
        return [part.strip() for part in re.split(r"[|,]", text) if part.strip()]
    return []


def _hook_check_event_value(event, matcher, allowed, default):
    text = "" if matcher is None else str(matcher)
    for token in _hook_check_matcher_tokens(text):
        if token in allowed:
            return token
    if text.strip() and not _HOOK_CHECK_SIMPLE_MATCHER_RX.match(text):
        try:
            compiled = re.compile(text)
        except re.error:
            compiled = None
        if compiled is not None:
            for value in allowed:
                if compiled.search(value):
                    return value
    return default


def _hook_check_tool_name(event, matcher):
    if event not in ("PreToolUse", "PostToolUse"):
        return None
    text = "" if matcher is None else str(matcher)
    for token in _hook_check_matcher_tokens(text):
        if token in HOOK_TOOL_MAP:
            return token
        if re.match(r"^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$", token):
            return token
    if text.strip() and not _HOOK_CHECK_SIMPLE_MATCHER_RX.match(text):
        try:
            compiled = re.compile(text)
        except re.error:
            compiled = None
        if compiled is not None:
            for name in ("Bash", "Edit", "MultiEdit", "Write", "Read", "Task",
                         "Agent", "Grep", "Glob", "LS"):
                if compiled.search(name):
                    return name
    return "Bash"


def _hook_check_tool_input(tool_name):
    if tool_name == "Bash":
        return {"command": "echo pwf-convert-check",
                "description": "convert check synthetic call"}
    if tool_name == "Edit":
        return {"file_path": "convert-check.txt",
                "old_string": "synthetic-old",
                "new_string": "synthetic-new",
                "replace_all": False}
    if tool_name == "MultiEdit":
        return {"file_path": "convert-check.txt",
                "edits": [{"old_string": "synthetic-old",
                           "new_string": "synthetic-new"}]}
    if tool_name == "Write":
        return {"file_path": "convert-check.txt",
                "content": "convert check synthetic content\n"}
    if tool_name == "Read":
        return {"file_path": "convert-check.txt"}
    if tool_name in ("Task", "Agent"):
        return {"description": "convert check synthetic task",
                "prompt": "convert check synthetic prompt",
                "subagent_type": "convert-check"}
    if tool_name == "Grep":
        return {"pattern": "convert check synthetic", "path": "."}
    if tool_name == "Glob":
        return {"pattern": "convert-check*", "path": "."}
    if tool_name == "LS":
        return {"path": "."}
    if isinstance(tool_name, str) and tool_name.startswith("mcp__"):
        return {"query": "convert check synthetic"}
    return {"description": "convert check synthetic call"}


def _hook_check_tool_response(tool_name):
    if tool_name == "Bash":
        return {"stdout": "convert check synthetic output\n",
                "stderr": "", "interrupted": False, "isImage": False}
    if tool_name in ("Edit", "MultiEdit"):
        return {"filePath": "convert-check.txt",
                "oldString": "synthetic-old",
                "newString": "synthetic-new",
                "structuredPatch": []}
    if tool_name == "Write":
        return {"filePath": "convert-check.txt",
                "content": "convert check synthetic content\n"}
    if tool_name == "Read":
        return {"filePath": "convert-check.txt",
                "content": "convert check synthetic content\n"}
    if tool_name in ("Task", "Agent"):
        return {"status": "completed",
                "output": "convert check synthetic result"}
    return {"output": "convert check synthetic result"}


def _hook_check_payload(entry, project):
    """Build one harmless synthetic Claude-schema hook payload."""
    event = str(entry.get("event") or "")
    matcher = entry.get("matcher", "")
    cwd = os.path.abspath(str(project))
    payload = {
        "session_id": CLAUDE_HOOK_CHECK_SESSION_ID,
        "transcript_path": "",
        "cwd": cwd,
        "permission_mode": "default",
        "hook_event_name": event,
    }
    if event in ("PreToolUse", "PostToolUse"):
        tool_name = _hook_check_tool_name(event, matcher)
        payload["tool_name"] = tool_name
        payload["tool_input"] = _hook_check_tool_input(tool_name)
        payload["tool_use_id"] = "toolu_pwf_convert_check"
        if event == "PostToolUse":
            payload["tool_response"] = _hook_check_tool_response(tool_name)
    elif event == "UserPromptSubmit":
        payload["prompt"] = "convert check synthetic prompt"
    elif event == "SessionStart":
        payload["source"] = _hook_check_event_value(
            event, matcher, ["startup", "resume", "clear", "compact"],
            "startup")
    elif event == "Stop":
        payload["stop_hook_active"] = False
        payload["last_assistant_message"] = "convert check synthetic reply"
    elif event in ("SubagentStop", "SubagentStart"):
        agent_type = None
        for token in _hook_check_matcher_tokens(matcher):
            if token != "*":
                agent_type = token
                break
        payload["agent_type"] = agent_type or "convert-check-agent"
        payload["agent_id"] = "pwf-convert-check-agent"
        payload["stop_hook_active"] = False
        payload["agent_transcript_path"] = ""
        payload["last_assistant_message"] = "convert check synthetic reply"
    elif event == "SessionEnd":
        payload["reason"] = _hook_check_event_value(
            event, matcher,
            ["clear", "logout", "prompt_input_exit",
             "bypass_permissions_disabled", "other"], "other")
    elif event in ("PreCompact", "PostCompact"):
        trigger = _hook_check_event_value(
            event, matcher, ["manual", "auto"], "manual")
        payload["trigger"] = trigger
        payload["reason"] = trigger
        if event == "PreCompact":
            payload["custom_instructions"] = ""
    return payload


def _hook_check_environment(entry, project, payload):
    env = os.environ.copy()
    raw_env = entry.get("env")
    if isinstance(raw_env, dict):
        for key, value in raw_env.items():
            if isinstance(key, str) and isinstance(value, str):
                env[key] = value
    env["CLAUDE_PROJECT_DIR"] = os.path.abspath(str(project))
    env["CLAUDE_SESSION_ID"] = CLAUDE_HOOK_CHECK_SESSION_ID
    env["CLAUDE_TRANSCRIPT_PATH"] = ""
    env["CLAUDE_HOOK_EVENT"] = str(payload.get("hook_event_name") or "")
    if payload.get("tool_name") is not None:
        env["CLAUDE_TOOL_NAME"] = str(payload.get("tool_name"))
    else:
        env.pop("CLAUDE_TOOL_NAME", None)
    return env


def _display_hook_validation(validation):
    out = dict(validation)
    path = out.get("path")
    if _script_path_looks_secret(path):
        out["path"] = _redacted_text(path)
        out["reason"] = _redacted_text(str(out.get("reason", "")))
    return out


def _hook_check_entry_script(entry, validations):
    script = entry.get("script")
    if not script:
        for validation in validations or []:
            if validation.get("role") == "script" and validation.get("path"):
                script = validation.get("path")
                break
    return _display_path(script) if script else None


_HOOK_CHECK_FAULT_VALIDATION_STATUSES = (
    "missing", "notExecutable", "notReadable", "notRegular", "symlink")
_HOOK_CHECK_FAULT_STATUSES = frozenset(
    list(_HOOK_CHECK_FAULT_VALIDATION_STATUSES) +
    ["non-starting", "timed-out", "invalid"])


def _hook_check_exit_reason(returncode):
    if returncode == 0:
        return "exit 0"
    if returncode == 2:
        return "exit 2 (block)"
    return "exit %d (non-zero, not a start failure)" % returncode


def _run_hook_check_process(command, args, env, payload, project, timeout):
    if args:
        argv = [command] + [str(item) for item in args]
        shell_mode = "direct"
    else:
        argv = ["sh", "-c", command]
        shell_mode = "sh -c"
    try:
        proc = subprocess.Popen(
            argv, cwd=project, env=env, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            universal_newlines=False, start_new_session=True)
    except Exception as error:
        return {
            "status": "non-starting", "fault": True, "executed": False,
            "exitCode": None, "timedOut": False, "shell": shell_mode,
            "reason": "could not start hook command (%s)" % (
                error.__class__.__name__,),
        }
    payload_bytes = json.dumps(
        payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    try:
        proc.communicate(input=payload_bytes, timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            proc.communicate(timeout=1)
        except Exception:
            pass
        return {
            "status": "timed-out", "fault": True, "executed": True,
            "exitCode": None, "timedOut": True, "shell": shell_mode,
            "reason": "timed out after %gs" % timeout,
        }
    except Exception as error:
        try:
            proc.kill()
        except Exception:
            pass
        return {
            "status": "non-starting", "fault": True, "executed": False,
            "exitCode": None, "timedOut": False, "shell": shell_mode,
            "reason": "hook command I/O failed (%s)" % (
                error.__class__.__name__,),
        }
    returncode = proc.returncode
    if returncode in (126, 127):
        return {
            "status": "non-starting", "fault": True, "executed": True,
            "exitCode": returncode, "timedOut": False, "shell": shell_mode,
            "reason": "command did not start (exit %d)" % returncode,
        }
    return {
        "status": "exit", "fault": False, "executed": True,
        "exitCode": returncode, "timedOut": False, "shell": shell_mode,
        "reason": _hook_check_exit_reason(returncode),
    }


def _format_hook_check_row(row):
    outcome = row.get("reason") or row.get("status") or "unknown"
    if row.get("status") in ("missing", "notExecutable", "notReadable",
                             "notRegular", "symlink", "non-starting",
                             "timed-out", "invalid"):
        outcome = "%s (%s)" % (row.get("status"), outcome)
    elif row.get("exitCode") is not None:
        outcome = row.get("reason") or ("exit %d" % row.get("exitCode"))
    return "hook %s %s matcher=%r %s: %s" % (
        row.get("hookId") or "<unknown>",
        row.get("event") or "<unknown>",
        row.get("matcher", ""),
        _hook_check_target_prepared(row),
        outcome)


def _hook_check_target_prepared(row):
    if row.get("script"):
        return "script=%s" % row["script"]
    command = row.get("command") or ""
    args = row.get("args") or []
    if args:
        return "command=%s args=%s" % (
            command, json.dumps(args, ensure_ascii=False))
    return "inline shell: %s" % command


def check_carried_hooks(project):
    """Validate each carried hook once per dedupeKey, and run it when the user approved it.

    A check is never consent: only the hooks of a list the user approved on this computer, byte
    for byte, are run, with a harmless synthetic payload, and none from inside Pi, where a model
    can start the check.  This function writes no converter or project files.
    """
    project = os.path.abspath(str(project))
    manifest, manifest_faults = _check_hook_manifest(project)
    if hook_approvals.inside_pi():
        not_run = "not run: a check inside Pi runs no hooks; run it in a terminal"
    elif manifest is not None and hook_approvals.decision(
            project, sha_file(os.path.join(project, CLAUDE_HOOKS_REL))) == "yes":
        not_run = None
    else:
        not_run = "not run: you have not approved this list (pwf convert --approve-hooks)"
    result = {
        "consent": not_run or "the user approved exactly this list; each hook ran once (capped timeout)",
        "entryCount": 0,
        "uniqueCommandCount": 0,
        "uniqueDedupeKeyCount": 0,
        "runCount": 0,
        "faultCount": 0,
        "faultLines": [],
        "results": [],
        "runs": [],
    }
    if not isinstance(manifest, dict):
        return result
    carried = []
    for index, item in enumerate(manifest.get("hooks", []) or []):
        if not isinstance(item, dict):
            continue
        if item.get("carried") is True:
            carried.append(item)
    if not carried:
        return result
    groups = OrderedDict()
    unique_commands = set()
    all_keys = set()
    for entry in carried:
        command = entry.get("command")
        args = entry.get("args")
        if not isinstance(args, list):
            args = []
        args = [item if isinstance(item, str) else str(item) for item in args]
        env = entry.get("env")
        if not isinstance(env, dict):
            env = {}
        env = {str(key): value for key, value in env.items()
               if isinstance(value, str)}
        event = str(entry.get("event") or "")
        matcher = entry.get("matcher", "")
        key = entry.get("dedupeKey")
        if not isinstance(key, str) or not key:
            key = hook_dedupe_key(event, matcher, command, args, env)
        if isinstance(command, str):
            unique_commands.add(command)
        else:
            unique_commands.add(json.dumps(command, sort_keys=True,
                                           ensure_ascii=False))
        all_keys.add(key)
        groups.setdefault(key, []).append(entry)
    result["entryCount"] = len(carried)
    result["uniqueCommandCount"] = len(unique_commands)
    result["uniqueDedupeKeyCount"] = len(all_keys)
    result["runCount"] = 0 if not_run else len(groups)

    runs = []
    rows = []
    for key, entries in groups.items():
        representative = entries[0]
        event = str(representative.get("event") or "")
        matcher = representative.get("matcher", "")
        raw_command = representative.get("command")
        command_is_valid = isinstance(raw_command, str) and raw_command != ""
        command = raw_command if command_is_valid else ""
        args = representative.get("args")
        if not isinstance(args, list):
            args = []
        args = [item if isinstance(item, str) else str(item) for item in args]
        timeout = _hook_check_timeout_sec(representative)
        if command_is_valid:
            validations = validate_hook_scripts(command, args, project)
        else:
            validations = []
        display_validations = [_display_hook_validation(v)
                               for v in validations]
        validation_faults = [
            v for v in validations
            if v.get("status") in _HOOK_CHECK_FAULT_VALIDATION_STATUSES]
        payload = _hook_check_payload(representative, project)
        if not command_is_valid:
            outcome = {
                "status": "invalid", "fault": True, "executed": False,
                "exitCode": None, "timedOut": False, "shell": None,
                "reason": "hook command is missing or not a string",
            }
        elif validation_faults:
            first = validation_faults[0]
            reason = first.get("reason") or (
                "validation status %s" % first.get("status"))
            if _script_path_looks_secret(reason):
                reason = _redacted_text(reason)
            outcome = {
                "status": first.get("status"), "fault": True,
                "executed": False, "exitCode": None, "timedOut": False,
                "shell": ("direct" if args else "sh -c"),
                "reason": reason,
            }
        elif not_run:
            outcome = {
                "status": "not-run", "fault": False, "executed": False,
                "exitCode": None, "timedOut": False, "shell": None, "reason": not_run,
            }
        else:
            env = _hook_check_environment(representative, project, payload)
            outcome = _run_hook_check_process(
                command, args, env, payload, project, timeout)
        display_command = _display_command(command)
        display_args = _display_args(args)
        run = {
            "dedupeKey": key,
            "hookIds": [entry.get("id") for entry in entries],
            "event": event,
            "matcher": matcher,
            "script": _hook_check_entry_script(representative, validations),
            "command": display_command,
            "args": display_args,
            "mode": "argv" if args else "shell",
            "shell": outcome.get("shell"),
            "status": outcome["status"],
            "fault": bool(outcome["fault"]),
            "executed": bool(outcome["executed"]),
            "exitCode": outcome.get("exitCode"),
            "timedOut": bool(outcome.get("timedOut")),
            "timeoutSec": timeout,
            "reason": outcome.get("reason", ""),
            "validations": display_validations,
        }
        runs.append(run)
        for entry in entries:
            entry_event = str(entry.get("event") or "")
            entry_matcher = entry.get("matcher", "")
            entry_script = _hook_check_entry_script(entry, validations)
            row = dict(run)
            row.update({
                "hookId": entry.get("id"),
                "event": entry_event,
                "matcher": entry_matcher,
                "script": entry_script,
                "dedupeKey": key,
            })
            row["line"] = _format_hook_check_row(row)
            rows.append(row)
    result["runs"] = runs
    result["results"] = rows
    result["faultCount"] = len([row for row in rows if row.get("fault")])
    result["faultLines"] = [row["line"] for row in rows if row.get("fault")]
    return result


def check_project_full(project):
    """Run existing converted-file checks, then validate/run carried hooks."""
    faults, already_missing = check_project_detailed(project)
    hook_check = check_carried_hooks(project)
    ok = not faults and not hook_check.get("faultCount")
    return {
        "ok": ok,
        "faults": faults,
        "hookFaults": hook_check.get("faultLines", []),
        "alreadyMissing": already_missing,
        "hookCheck": hook_check,
    }


def check_project_detailed(project):
    """Validate converted skills/agents and paths named in their bodies.

    Returns (faults, already_missing).  Paths that were already absent from
    the Claude source when conversion ran are reported separately as
    "already missing in the Claude project" and do not count as faults.
    """
    project = os.path.abspath(str(project))
    targets = OrderedDict()
    source_missing = set()
    foreign = 0
    report = read_report(project)
    for item in report_entries(report, "sourceMissingPaths"):
        if item.get("targetRelative") and item.get("path"):
            source_missing.add((str(item["targetRelative"]).replace(os.sep, "/"), str(item["path"])))
    for group in ("created", "converted"):
        items = report.get(group) if report else None
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict) or item.get("kind") not in ("skill", "agent"):
                continue
            rel = item.get("targetRelative", item.get("target"))
            if created_by_apply(item["kind"], rel):
                targets.setdefault(rel, item["kind"])
            else:
                foreign += 1
    if not targets:
        skills_root = os.path.join(project, ".pi", "skills")
        if os.path.isdir(skills_root) and safe_target(skills_root, project):
            for name in sorted(os.listdir(skills_root)):
                path = os.path.join(skills_root, name, "SKILL.md")
                if os.path.isfile(path) or os.path.islink(path):
                    targets[rel_to(path, project)] = "skill"
        agents_root = os.path.join(project, ".pi", "agents")
        if os.path.isdir(agents_root) and safe_target(agents_root, project):
            for name in sorted(os.listdir(agents_root)):
                if name.endswith(".md"):
                    targets[rel_to(os.path.join(agents_root, name), project)] = "agent"

    faults = []
    already = []
    seen_faults = set()
    seen_already = set()

    def add_fault(line):
        if line not in seen_faults:
            seen_faults.add(line)
            faults.append(line)

    def add_already(line):
        if line not in seen_already:
            seen_already.add(line)
            already.append(line)

    # Guard carried hook manifest schema here; check_project_full runs the
    # carried hooks once after these converted-file checks pass/fail.
    _manifest, manifest_faults = _check_hook_manifest(project)
    for line in manifest_faults:
        add_fault(line)
    if foreign:
        add_fault("%s: %d entries name a file that apply does not write; not checked" % (
            REPORT_JSON.replace(os.sep, "/"), foreign))

    for rel, kind in targets.items():
        target = os.path.join(project, rel)
        if not no_link(target, project):
            add_fault("%s: target is a symlink or lies behind one, not a regular file" % rel)
            continue
        if not os.path.isfile(target):
            add_fault("%s: missing converted %s file" % (rel, kind))
            continue
        try:
            text = safe_read_text(target)
        except Exception:
            add_fault("%s: could not read as UTF-8" % rel)
            continue
        fields, body, body_start = _check_frontmatter(text)
        if fields is None:
            add_fault("%s: malformed or missing frontmatter" % rel)
            continue
        name = str(fields.get("name", "") or "").strip()
        description = str(fields.get("description", "") or "").strip()
        if kind == "skill":
            if not name:
                add_fault("%s: missing name" % rel)
            else:
                if not re.match(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", name):
                    add_fault("%s: invalid skill name %r (use lowercase letters, numbers, and single hyphens)" % (rel, name))
                elif len(name) > 64:
                    add_fault("%s: skill name is longer than 64 characters" % rel)
            if not description:
                add_fault("%s: missing description (Pi does not load a skill without one)" % rel)
            elif "\n" in description:
                add_fault("%s: description is not a single line" % rel)
            elif len(description) > 1024:
                add_fault("%s: description is longer than 1024 characters" % rel)
        else:
            if not name:
                add_fault("%s: missing name (Pi agent loader requires name and description)" % rel)
            if not description:
                add_fault("%s: missing description (Pi agent loader requires name and description)" % rel)
            elif "\n" in description:
                add_fault("%s: description is not a single line" % rel)
            for forbidden in ("model", "thinking", "effort"):
                if forbidden in fields:
                    add_fault("%s: %s field is forbidden (one-model rule)" % (rel, forbidden))
            if "steps" in fields:
                try:
                    steps = int(str(fields.get("steps")).strip())
                    if steps < 1 or steps > 100:
                        add_fault("%s: steps must be 1..100" % rel)
                except ValueError:
                    add_fault("%s: steps must be an integer 1..100" % rel)
        skill_dir = os.path.dirname(target) if kind == "skill" else None
        part_faults, part_already = _check_body_paths_split(
            body, body_start, rel, project, skill_dir, source_missing)
        for fault in part_faults:
            add_fault(fault)
        for line in part_already:
            add_already(line)
    return faults, already


def check_project(project):
    """Return one-line fault strings; an empty list means clean."""
    result = check_project_full(project)
    return list(result["faults"]) + list(result.get("hookFaults", []))


def convert_cli(argv=None):
    import argparse
    if argv is None:
        argv = sys.argv[1:]
    parser = argparse.ArgumentParser(prog="pwf convert")
    parser.add_argument("--project", default=".")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--undo", action="store_true",
                        help="take the conversion back, or change nothing when the report or a "
                             "backup is not as apply left it; for a project with hooks or deny rules it "
                             "says what stops being protected and waits for a typed yes, on a "
                             "terminal outside Pi")
    parser.add_argument("--accept-instructions", action="store_true",
                        help="alias for --accept-agents-md")
    parser.add_argument("--accept-agents-md", action="store_true",
                        help="on --apply, merge the proposed instructions into AGENTS.md "
                             "(never writes CLAUDE.md)")
    parser.add_argument("--accept-org-chart", action="store_true",
                        help="on --apply, write the proposed Roles table if no chart exists")
    parser.add_argument("--accept-model-rows", action="store_true",
                        help="on --apply, merge proposed Anthropic agent rows into "
                             ".pi/workforce/model-modes.json (used only in anthropic mode; "
                             "existing rows and provider/mode are preserved)")
    parser.add_argument("--accept-hooks", action="store_true",
                        help="on --apply, carry the project's Claude hooks and permission deny "
                             "rules into .pi/workforce/claude-hooks.json, then ask on the terminal "
                             "whether the hooks may run; without a terminal Pi asks")
    parser.add_argument("--approve-hooks", action="store_true",
                        help="show the hook commands of a project that is already converted and ask "
                             "on the terminal whether they may run on this computer; needs a "
                             "terminal outside Pi")
    parser.add_argument("--forget-hooks", action="store_true",
                        help="Pi forgets the hooks and deny rules it knows of the project, for a "
                             "project whose list is gone for good; says what stops being protected "
                             "and waits for a typed yes; changes no file of the project; "
                             "needs a terminal outside Pi")
    parser.add_argument("--copy-handoff", action="append", default=[], metavar="NAME",
                        help="on --apply, copy the named open Claude handoff (repeatable; "
                             "open handoffs are not copied by default)")
    parser.add_argument("--rename-clash", action="append", default=[], metavar="OLD=NEW",
                        help="project skill/agent clashing with a Pi Workforce shipped name: "
                             "opt in to convert it under NEW")
    parser.add_argument("--project-wins", action="append", default=[], metavar="NAME",
                        help="project skill/agent clashing with a Pi Workforce shipped name: "
                             "use the project's copy in this project (recommended; writes "
                             "project .pi only, never user/shipped copies; repeatable)")
    parser.add_argument("--keep-clash", action="append", default=[], metavar="NAME",
                        help="project skill/agent clashing with a Pi Workforce shipped name: "
                             "explicitly keep Pi's copy and do not convert the project copy "
                             "(repeatable; also the default when no choice is given)")
    parser.add_argument("--text", action="store_true", help="print the readable report")
    parser.add_argument("--check", action="store_true",
                        help="validate converted skills/agents, paths named in bodies, and "
                             "the hook manifest; then run each carried hook once with a "
                             "harmless synthetic payload, only when you approved exactly this "
                             "list and not inside Pi (converter writes nothing); prints faults "
                             "and source-already-missing paths separately; exits nonzero only "
                             "on faults")
    parser.add_argument("--json", action="store_true",
                        help="with --check, print the result as JSON (counts and per-hook rows)")
    args = parser.parse_args(argv)
    if args.approve_hooks:
        return approve_hooks(args.project)
    if args.forget_hooks:
        return forget_hooks(args.project)
    if args.check:
        result = check_project_full(args.project)
        if args.json:
            print(json.dumps(result, indent=2, sort_keys=True))
        else:
            for fault in result["faults"]:
                print(_report_line(fault))
            for line in result["alreadyMissing"]:
                print(_report_line(line))
            hook_check = result["hookCheck"]
            if hook_check.get("entryCount", 0) > 0:
                print("hooks: %d entries, %d unique commands, %d unique dedupe keys, %d runs" % (
                    hook_check["entryCount"], hook_check["uniqueCommandCount"],
                    hook_check["uniqueDedupeKeyCount"], hook_check["runCount"]))
                for row in hook_check.get("results", []):
                    print(_report_line(row.get("line") or _format_hook_check_row(row)))
        return 0 if result["ok"] else 1
    if args.undo:
        result = undo_project(args.project)
        if result.get("error"):
            print(_report_line(result["error"]))
            for name, paths in (("unsafe", result["unsafe"]), ("restored", result["restored"]),
                                ("removed", result["removed"]),
                                ("not undone", result.get("notUndone", []))):
                for path in paths:
                    print(_report_line("- %s: %s" % (name, path)))
            return 1
        if args.text:
            print("undo removed %d, restored %d, kept edited %d, missing %d" % (
                len(result["removed"]), len(result["restored"]),
                len(result["keptEdited"]), len(result["missing"])))
            for item in result["conflicts"]:
                print(_report_line("- kept edited (conflict): %s: %s" % (item["target"], item["reason"])))
        else:
            print(json.dumps(result, indent=2, sort_keys=True))
        return 0
    report = convert_project(args.project, apply=args.apply,
                             accept_instructions=args.accept_instructions,
                             accept_agents_md=args.accept_agents_md,
                             accept_org_chart=args.accept_org_chart,
                             accept_model_rows=args.accept_model_rows,
                             accept_hooks=args.accept_hooks,
                             copy_handoffs=args.copy_handoff,
                             rename_clashes=args.rename_clash,
                             project_wins=args.project_wins,
                             keep_clashes=args.keep_clash)
    if report.get("error"):
        print(report["error"])
        return 1
    if args.text:
        print(Converter(args.project, apply=args.apply).readable_report(report), end="")
    else:
        print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(convert_cli())
