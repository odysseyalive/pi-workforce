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
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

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

EXCLUDED_SKILL_DIRS = frozenset([".git", "node_modules", "__pycache__"])
MAX_SKILL_FILE = 5 * 1024 * 1024

REPORT_JSON = os.path.join(".pi", "workforce", "convert-report.json")
REPORT_MD = os.path.join(".pi", "workforce", "convert-report.md")
BACKUP_DIR = os.path.join(".pi", "workforce", "convert-backup")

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


def safe_target(path, project):
    norm = os.path.normpath(os.path.abspath(str(path)))
    project_abs = os.path.abspath(str(project))
    pi_root = os.path.join(project_abs, ".pi")
    if norm != pi_root and not norm.startswith(pi_root + os.sep):
        return False
    cur = norm
    while cur != project_abs and cur != os.path.dirname(cur):
        if os.path.islink(cur):
            return False
        cur = os.path.dirname(cur)
    return True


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


def _parse_block_list(lines, index, key_indent):
    items = []
    n = len(lines)
    while index < n:
        text, _ = lines[index]
        if text.strip() == "" or text.lstrip().startswith("#"):
            index += 1
            continue
        ind = _indent_of(text)
        if ind <= key_indent:
            break
        match = re.match(r"^\s*-\s*(.*)$", text)
        if not match:
            break
        raw = match.group(1).strip()
        if raw.startswith("[") and raw.endswith("]"):
            items.append(parse_flow_list(raw))
        elif raw.startswith("{") and raw.endswith("}"):
            items.append(parse_flow_map(raw))
        else:
            items.append(parse_scalar(raw))
        index += 1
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
        key, value = match.group(1), match.group(2).strip()
        index += 1
        if value == "":
            # look ahead for nested value/list
            next_text = None
            probe = index
            while probe < n and (lines[probe][0].strip() == "" or lines[probe][0].lstrip().startswith("#")):
                probe += 1
            if probe < n and _indent_of(lines[probe][0]) > ind:
                next_text = lines[probe][0]
            if next_text is not None and next_text.lstrip().startswith("-"):
                value, index = _parse_block_list(lines, probe, ind)
            elif next_text is not None:
                value, index = _parse_nested_map(lines, probe, ind)
            else:
                value = ""
        elif re.match(r"^[>|][+-]?[0-9]*$", value):
            value, index = _parse_block_scalar(lines, index, ind, value)
        elif value.startswith("[") and not value.rstrip().endswith("]"):
            joined = value
            while index < n and not joined.rstrip().endswith("]"):
                joined += " " + lines[index][0].strip()
                index += 1
            value = parse_flow_list(joined)
        elif value.startswith("[") and value.rstrip().endswith("]"):
            value = parse_flow_list(value)
        elif value.startswith("{"):
            value = parse_flow_map(value)
        else:
            value = parse_scalar(value)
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
            if name not in STRONG_UNKNOWN_TOOLS:
                # Simple names only count in tool context or backticks.
                if not (("`%s`" % name) in line or
                        re.search(r"(?i)\b(?:the|use|using|with|via|call|calling)\s+%s\b"
                                  % re.escape(name), line) or
                        re.search(r"\b%s\s+tool\b" % re.escape(name), line)):
                    continue
            if re.search(r"(?<![A-Za-z0-9_])%s(?![A-Za-z0-9_])" % re.escape(name), line):
                entry = {"file": file_rel, "source": str(source_abs), "line": number,
                         "name": name,
                         "reason": "name does not exist as a Pi tool; inspect and rewrite this line",
                         "piEquivalent": CLAUDE_TOOL_PI_EQUIVALENT.get(name)}
                found.append(entry)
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
        with open(os.devnull, "r+") as null:
            proc = subprocess.Popen(
                ["git", "-C", project, "check-ignore", "-q", "--", rel],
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

class Converter(object):
    def __init__(self, project, apply=False, accept_instructions=False,
                 accept_org_chart=False, accept_agents_md=False,
                 copy_handoffs=None):
        self.project = os.path.abspath(str(project))
        self.apply = bool(apply)
        self.accept_agents_md = bool(accept_instructions or accept_agents_md)
        self.accept_instructions = self.accept_agents_md
        self.accept_org_chart = bool(accept_org_chart)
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
            "droppedSettings": [],
            "commandShellLines": [],
            "commandFileLines": [],
            "variablesToSet": [],
            "droppedByRule": [],
            "handoffs": [],
            "modifiedFiles": [],
            "created": [],
            "generated": [],
        }
        self._global_drops = OrderedDict()
        self._planned = []           # dicts: entry, target, data, mode, kind
        self._planned_targets = set()
        self._pending_text = []      # body rewrite / tool scan tasks
        self._context_files = {}     # rel -> {text, meta, entry}
        self._rule_entries = []      # entries + text for proposal
        self._proposal_agents_text = ""
        self._proposed_agents_addition = ""
        self._agent_profiles = []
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

    # -- classification helpers -------------------------------------------
    def _rel(self, path):
        return rel_to(path, self.project)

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
        if not self._unique_classified(source):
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
            reason = "target exists; not overwritten"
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
                self.add_not_carried({
                    "kind": "skill", "reason": "symlink is not followed"}, child)
                continue
            if not os.path.isdir(child):
                self.add_not_carried({
                    "kind": "skill",
                    "reason": "not a skill folder; only <name>/SKILL.md folders are converted"},
                    child)
                continue
            skill_file = os.path.join(child, "SKILL.md")
            if os.path.islink(skill_file):
                for kind, path in walk_no_follow(child):
                    if kind in ("file", "symlink"):
                        self.add_not_carried({
                            "kind": "skill", "reason": "SKILL.md is a symlink; folder not followed"},
                            path)
                continue
            if not os.path.isfile(skill_file):
                for kind, path in walk_no_follow(child):
                    if kind in ("file", "symlink"):
                        self.add_not_carried({
                            "kind": "skill",
                            "reason": "skill folder has no SKILL.md; not converted"}, path)
                continue
            self._process_skill_folder(child, child_name)

    def _process_skill_folder(self, folder, skill_name):
        target_root = os.path.join(self.project, ".pi", "skills", skill_name)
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
                if os.path.islink(path):
                    self.add_not_carried({
                        "kind": "skill-file",
                        "reason": "symlink is not followed"}, path)
                    continue
                if name in EXCLUDED_SKILL_DIRS:
                    if os.path.isdir(path):
                        # List every file inside the excluded dir without reading it.
                        for kind, inner in walk_no_follow(path):
                            if kind == "symlink":
                                self.add_not_carried({
                                    "kind": "skill-file",
                                    "reason": "excluded directory %s (symlink not followed)" % name},
                                    inner)
                            elif kind == "file":
                                self.add_not_carried({
                                    "kind": "skill-file",
                                    "reason": "excluded directory %s; not copied" % name},
                                    inner)
                        entries.append(("excluded-dir", path, rel_in_skill))
                    else:
                        self.add_not_carried({
                            "kind": "skill-file",
                            "reason": "excluded path %s; not copied" % name}, path)
                    continue
                if os.path.isdir(path):
                    dirs.append(path)
                else:
                    entries.append(("file", path, rel_in_skill))
            for directory in reversed(dirs):
                stack.append(directory)
        for kind, path, _rel in entries:
            if kind == "excluded-dir":
                continue
            try:
                size = os.path.getsize(path)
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
                self._convert_skill_md(path, target)
            else:
                try:
                    with open(path, "rb") as handle:
                        data = handle.read()
                except IOError:
                    self.add_not_carried({
                        "kind": "skill-file",
                        "reason": "could not read file; not copied"}, path)
                    continue
                mode = mode_of(path)
                entry = {"kind": "skill-file", "file": rel_in_skill}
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

    def _convert_skill_md(self, source, target):
        try:
            text = safe_read_text(source)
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
                field_changes.append({"field": key, "action": "dropped", "reason": reason})
        if "description" not in out_fields or not str(out_fields.get("description", "")).strip():
            field_changes.append({
                "field": "description", "action": "warning",
                "reason": "Pi does not load a skill without a description"})
        front = dump_frontmatter(out_fields, flatten_keys=("description",))
        content = front + body
        entry = {"kind": "skill", "fieldChanges": field_changes,
                 "bodyText": body, "sourceText": text, "sourceMeta": meta}
        if self.plan_write("skill", source, target, content, mode_of(source), entry):
            self._pending_text.append({
                "entry": entry, "source": source, "target": target,
                "markdown": True, "mode": mode_of(source),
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
                self.add_not_carried({
                    "kind": "agent", "reason": "symlink is not followed"}, source)
                continue
            if os.path.isdir(source):
                for kind, path in walk_no_follow(source):
                    if kind in ("file", "symlink"):
                        self.add_not_carried({
                            "kind": "agent",
                            "reason": "nested agent folder is not converted; only top-level .md files"},
                            path)
                continue
            if not name.endswith(".md"):
                self.add_not_carried({
                    "kind": "agent", "reason": "not an agent markdown handbook"}, source)
                continue
            target = os.path.join(self.project, ".pi", "agents", name)
            if self._convert_agent(source, target, name):
                self._converted_agents.add(name)

    def _convert_agent(self, source, target, filename):
        try:
            text = safe_read_text(source)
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
        if self.plan_write("agent", source, target, front + full_body, mode_of(source), entry):
            self._pending_text.append({
                "entry": entry, "source": source, "target": target,
                "markdown": True, "mode": mode_of(source),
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
            if kind == "symlink":
                self.add_not_carried({
                    "kind": "command", "reason": "symlink is not followed"}, path)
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
            self._convert_command(path, target, rel, flat)

    def _convert_command(self, source, target, rel, flat):
        try:
            text = safe_read_text(source)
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
        if self.plan_write("prompt", source, target, front + body, mode_of(source), entry):
            self._pending_text.append({
                "entry": entry, "source": source, "target": target,
                "markdown": True, "mode": mode_of(source),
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
        hooks, deny_rules, dropped = self._parse_settings(data, rel)
        entry = {
            "kind": "settings",
            "reason": ("settings, permissions and hooks are never run or converted by "
                       "pwf convert; review each hook and deny rule below"),
            "hooks": hooks,
            "denyRules": deny_rules,
            "droppedSettings": dropped,
        }
        self.report["hooks"].extend(hooks)
        self.report["denyRules"].extend(deny_rules)
        self.report["droppedSettings"].extend(dropped)
        self.add_needs(entry, source)

    PI_EVENT_MAP = {
        "PreToolUse": ("tool_call", "Pi extension tool_call event (can block or mutate input)"),
        "PostToolUse": ("tool_result", "nearest Pi event is tool_result (or tool_execution_end)"),
        "UserPromptSubmit": ("input", "nearest Pi event is input (before_agent_start also runs)"),
        "Notification": ("agent_settled / ui_prompt_start",
                         "no exact equivalent; nearest idle or prompt events"),
        "Stop": ("agent_settled", "nearest final-idle Pi event"),
        "SubagentStop": ("tool_result / agent_settled",
                         "no exact equivalent; nearest subagent tool_result or settled event"),
        "PreCompact": ("session_before_compact", "Pi session_before_compact event"),
        "SessionStart": ("session_start", "Pi session_start event"),
        "SessionEnd": ("session_shutdown", "Pi session_shutdown event"),
        "PermissionRequest": ("tool_call / ui_prompt_start",
                              "nearest Pi tool_call gate or prompt UI events"),
    }

    def _parse_settings(self, data, rel):
        hooks_out, deny_out, dropped = [], [], []
        if not isinstance(data, dict):
            dropped.append({"file": rel, "key": "(root)",
                            "reason": "settings JSON is not an object; not converted"})
            return hooks_out, deny_out, dropped
        for key in data:
            if key == "hooks":
                continue
            if key == "permissions":
                perms = data[key]
                if isinstance(perms, dict):
                    for pkey in perms:
                        pvalue = perms[pkey]
                        if pkey == "deny" and isinstance(pvalue, list):
                            for rule in pvalue:
                                rule_text = str(rule)
                                entry = {
                                    "file": rel,
                                    "source": os.path.join(self.project, rel),
                                    "rule": rule_text,
                                    "message": ("Nothing enforces it in Pi until someone does. "
                                                "Add a Pi extension guard such as a tool_call "
                                                "handler if this rule matters."),
                                }
                                deny_out.append(entry)
                        else:
                            dropped.append({
                                "file": rel, "key": "permissions." + pkey,
                                "reason": "Pi permissions are not converted by pwf convert; "
                                          "decide whether to add an extension guard"})
                else:
                    dropped.append({"file": rel, "key": "permissions",
                                    "reason": "not a recognized permissions object"})
                continue
            dropped.append({
                "file": rel, "key": key,
                "reason": "not carried over by pwf convert; settings are not converted automatically"})

        hooks = data.get("hooks")
        if isinstance(hooks, dict):
            for event_name in hooks:
                event_value = hooks[event_name]
                matchers = event_value if isinstance(event_value, list) else [event_value]
                for matcher_entry in matchers:
                    if not isinstance(matcher_entry, dict):
                        dropped.append({
                            "file": rel, "key": "hooks." + event_name,
                            "reason": "hook entry is not an object; listed for review"})
                        continue
                    matcher = matcher_entry.get("matcher", "")
                    hook_list = matcher_entry.get("hooks", [])
                    if not isinstance(hook_list, list):
                        hook_list = [hook_list]
                    nearest, note = self.PI_EVENT_MAP.get(
                        event_name, (None, "no known Pi extension event mapping"))
                    for hook in hook_list:
                        if not isinstance(hook, dict):
                            continue
                        command = hook.get("command")
                        if command is None:
                            command = hook.get("prompt", "")
                        command_text = str(command)
                        if _text_looks_secret(command_text):
                            command_text = "<redacted: command contains a secret-like value>"
                        entry = {
                            "file": rel,
                            "source": os.path.join(self.project, rel),
                            "event": event_name,
                            "matcher": matcher,
                            "command": command_text,
                            "type": hook.get("type", "command"),
                            "piEvent": nearest,
                            "piNote": note,
                            "reason": ("hooks are not run or converted; recreate as a Pi "
                                       "extension handler if needed"),
                        }
                        hooks_out.append(entry)
                        for hkey in hook:
                            if hkey not in ("type", "command", "prompt"):
                                dropped.append({
                                    "file": rel,
                                    "key": "hooks.%s.%s" % (event_name, hkey),
                                    "reason": "hook field not carried over"})
        elif "hooks" in data:
            dropped.append({"file": rel, "key": "hooks",
                            "reason": "hooks value is not an object; not converted"})
        return hooks_out, deny_out, dropped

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

    # -- phase: hook scripts ----------------------------------------------
    def process_hooks(self):
        hooks_root = os.path.join(self.project, ".claude", "hooks")
        if not os.path.isdir(hooks_root) or os.path.islink(hooks_root):
            return
        for kind, path in walk_no_follow(hooks_root):
            if kind == "dir":
                continue
            if kind == "symlink":
                self.add_not_carried({
                    "kind": "hook-script", "reason": "symlink is not followed"}, path)
            else:
                self.add_not_carried({
                    "kind": "hook-script",
                    "reason": ("Claude hook script is not converted or run; hooks are never "
                               "run or imported automatically by pwf convert")}, path)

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
                self.add_not_carried({
                    "kind": "unrecognized", "reason": "symlink is not followed"}, path)
            else:
                self.add_not_carried({
                    "kind": "unrecognized",
                    "reason": "unrecognized Claude file; not carried over"}, path)

    # -- finalize body rewrites / tool scans / report ---------------------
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
                new_bytes = rewritten.encode("utf-8")
                entry["sha256"] = sha_bytes(new_bytes)
                for planned in self._planned:
                    if planned["entry"] is entry:
                        planned["data"] = new_bytes
                        break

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
        self.report["summary"] = {
            "converted": len(self.report["converted"]),
            "needsDecision": len(self.report["needsDecision"]),
            "notCarried": len(self.report["notCarried"]),
            "conflicts": len(self.report["conflicts"]),
            "warnings": len(self.report["warnings"]),
        }
        return self.report

    def run(self):
        self.process_skills()
        self.process_agents()
        self.process_commands()
        self.process_rules()
        self.process_settings()
        self.process_hooks()
        self.process_mcp()
        self.process_workforce()
        self.process_context()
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
            self.apply_writes()
            self.report["created"] = list(self.report["created"])
            self.write_reports()
        return self.report

    # -- apply / reports ---------------------------------------------------
    def apply_writes(self):
        json_path = os.path.join(self.project, REPORT_JSON)
        previous_created = []
        previous_modified = []
        if os.path.isfile(json_path) and not os.path.islink(json_path):
            try:
                with open(json_path, "r", encoding="utf-8") as handle:
                    previous = json.load(handle)
                if isinstance(previous.get("created"), list):
                    previous_created = previous["created"]
                if isinstance(previous.get("modifiedFiles"), list):
                    previous_modified = previous["modifiedFiles"]
            except Exception:
                previous_created = []
                previous_modified = []
        prior_modified_by_target = {}
        for item in previous_modified:
            if isinstance(item, dict) and item.get("target"):
                prior_modified_by_target[item["target"]] = item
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
        # Keep previous converter-created files in the undo set so a second apply
        # does not orphan files the first apply created.
        current_targets = set(item.get("target") for item in self.report["created"])
        for old in previous_created:
            rel = old.get("target")
            if not rel or rel in current_targets:
                continue
            abs_target = os.path.join(self.project, rel)
            if os.path.exists(abs_target) and not os.path.islink(abs_target):
                self.report["created"].append(old)
                current_targets.add(rel)
        # Optional accepted instructions merge (only on explicit flag)
        current_modified_targets = set()
        if (self.accept_instructions and self._proposal_agents_text
                and self._proposed_agents_addition.strip()):
            existing_path = self._agents_path
            if existing_path and os.path.isfile(existing_path) and not os.path.islink(existing_path):
                with open(existing_path, "rb") as handle:
                    old_bytes = handle.read()
                old_sha = sha_bytes(old_bytes)
                new_text = self._proposal_agents_text
                new_bytes = new_text.encode("utf-8")
                if new_bytes != old_bytes:
                    backup_rel = os.path.join(BACKUP_DIR, "AGENTS.md")
                    backup_abs = os.path.join(self.project, backup_rel)
                    if not os.path.exists(backup_abs):
                        atomic_write_bytes(backup_abs, old_bytes, 0o600)
                    atomic_write_bytes(existing_path, new_bytes, mode_of(existing_path))
                    prior = prior_modified_by_target.get("AGENTS.md")
                    original_sha = old_sha
                    if prior and prior.get("backup") == backup_rel.replace(os.sep, "/"):
                        original_sha = prior.get("originalSha256", old_sha)
                    self.report["modifiedFiles"].append({
                        "target": "AGENTS.md",
                        "sha256": sha_bytes(new_bytes),
                        "originalSha256": original_sha,
                        "backup": backup_rel.replace(os.sep, "/"),
                    })
                    current_modified_targets.add("AGENTS.md")
        # Keep earlier modified-file backups in the undo set across repeat runs.
        for old in previous_modified:
            if not isinstance(old, dict):
                continue
            rel = old.get("target")
            if not rel or rel in current_modified_targets:
                continue
            if not any(item.get("target") == rel
                       for item in self.report["modifiedFiles"]):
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
            "Converted: %d | Needs a decision: %d | Not carried over: %d" % (
                len(report.get("converted", [])), len(report.get("needsDecision", [])),
                len(report.get("notCarried", []))),
            "",
            "## Converted",
        ]
        for item in report.get("converted", []):
            lines.append("- %s: %s -> %s" % (
                item.get("kind", "file"), item.get("sourceRelative", item.get("source")),
                item.get("targetRelative", item.get("target"))))
        lines.append("")
        lines.append("## Needs a decision")
        for item in report.get("needsDecision", []):
            lines.append("- %s: %s (%s)" % (
                item.get("kind", "file"), item.get("sourceRelative", item.get("source")),
                item.get("reason", "")))
        lines.append("")
        lines.append("## Not carried over")
        for item in report.get("notCarried", []):
            lines.append("- %s: %s (%s)" % (
                item.get("kind", "file"), item.get("sourceRelative", item.get("source")),
                item.get("reason", "")))
        if report.get("imports"):
            lines.extend(["", "## @path imports (not expanded by Pi)"])
            for item in report["imports"]:
                lines.append("- %s:%s %s" % (item.get("file"), item.get("line"), item.get("text")))
        if report.get("hooks"):
            lines.extend(["", "## Hooks (not run or converted)"])
            for item in report["hooks"]:
                lines.append("- %s %s matcher=%r command=%r -> nearest Pi event %s" % (
                    item.get("event"), item.get("file"), item.get("matcher"),
                    item.get("command"), item.get("piEvent")))
        if report.get("denyRules"):
            lines.extend(["", "## Deny rules (not enforced until someone adds a guard)"])
            for item in report["denyRules"]:
                lines.append("- %s: %s" % (item.get("file"), item.get("rule")))
        if report.get("unknownToolNames"):
            lines.extend(["", "## Tool names that do not exist in Pi"])
            for item in report["unknownToolNames"]:
                lines.append("- %s:%s %s" % (item.get("file"), item.get("line"),
                                             item.get("name")))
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
        if report.get("proposedAgentsMd"):
            addition = report.get("proposedAgentsAddition") or report["proposedAgentsMd"]
            lines.extend(["", "## Proposed AGENTS.md addition (only written if you agree "
                          "with --accept-agents-md)",
                          "```markdown", addition.rstrip("\n"), "```"])
        lines.append("")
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
                    copy_handoffs=None, copy_handoff=None):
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
                     copy_handoffs=names).run()


def convert(project, apply=False, **kwargs):
    return convert_project(project, apply=apply, **kwargs)


def undo_project(project):
    project = os.path.abspath(str(project))
    report_path = os.path.join(project, REPORT_JSON)
    md_path = os.path.join(project, REPORT_MD)
    result = {
        "version": 1,
        "tool": "pwf convert",
        "action": "undo",
        "project": project,
        "dryRun": False,
        "removed": [],
        "keptEdited": [],
        "missing": [],
        "restored": [],
        "unsafe": [],
        "conflicts": [],
        "reportRemoved": False,
    }
    if os.path.islink(report_path) or not os.path.isfile(report_path):
        result["note"] = "no convert report found; nothing to undo"
        return result
    try:
        with open(report_path, "r", encoding="utf-8") as handle:
            report = json.load(handle)
    except Exception:
        result["error"] = "convert report could not be read; nothing removed"
        return result
    for item in reversed(report.get("modifiedFiles", [])):
        rel = str(item.get("target", ""))
        target = os.path.join(project, rel) if rel else ""
        if (not rel or os.path.isabs(rel) or ".." in rel.replace("\\", "/").split("/")
                or not inside(target, project) or rel.startswith(".claude/")
                or os.path.islink(target)):
            result["unsafe"].append(rel)
            continue
        backup_rel = str(item.get("backup", ""))
        backup = os.path.join(project, backup_rel) if backup_rel else ""
        if os.path.islink(target) or not os.path.isfile(target):
            result["missing"].append(rel)
            continue
        if sha_file(target) != item.get("sha256"):
            result["keptEdited"].append(rel)
            result["conflicts"].append({
                "target": rel,
                "reason": ("edited since apply; kept as-is (not restored from backup)")})
            continue
        if not backup or os.path.islink(backup) or not os.path.isfile(backup):
            result["missing"].append(rel)
            continue
        with open(backup, "rb") as handle:
            old_bytes = handle.read()
        atomic_write_bytes(target, old_bytes, mode_of(target))
        try:
            os.unlink(backup)
        except OSError:
            pass
        # prune empty backup directories under .pi
        directory = os.path.dirname(backup)
        pi_root = os.path.join(project, ".pi")
        while directory == pi_root or directory.startswith(pi_root + os.sep):
            if os.path.islink(directory) or not os.path.isdir(directory):
                break
            try:
                if os.listdir(directory):
                    break
                os.rmdir(directory)
            except OSError:
                break
            if directory == pi_root:
                break
            directory = os.path.dirname(directory)
        result["restored"].append(rel)
    for item in reversed(report.get("created", [])):
        rel = str(item.get("target", ""))
        if (not rel or os.path.isabs(rel) or ".." in rel.replace("\\", "/").split("/")
                or not safe_target(os.path.join(project, rel), project)):
            result["unsafe"].append(rel)
            continue
        target = os.path.join(project, rel)
        if os.path.islink(target):
            result["unsafe"].append(rel)
            continue
        if not os.path.exists(target):
            result["missing"].append(rel)
            continue
        if not os.path.isfile(target):
            result["keptEdited"].append(rel)
            continue
        if sha_file(target) != item.get("sha256"):
            result["keptEdited"].append(rel)
            continue
        if item.get("mode") and ("%04o" % (mode_of(target) & 0o777)) != item.get("mode"):
            result["keptEdited"].append(rel)
            continue
        try:
            os.unlink(target)
        except OSError:
            result["unsafe"].append(rel)
            continue
        result["removed"].append(rel)
    # clean empty directories under .pi from removed files (never follow symlinks)
    for rel in result["removed"]:
        directory = os.path.dirname(os.path.join(project, rel))
        pi_root = os.path.join(project, ".pi")
        while directory == pi_root or directory.startswith(pi_root + os.sep):
            if os.path.islink(directory) or not os.path.isdir(directory):
                break
            try:
                if os.listdir(directory):
                    break
                os.rmdir(directory)
            except OSError:
                break
            if directory == pi_root:
                break
            directory = os.path.dirname(directory)
    # remove generated report files only when nothing was kept edited/unsafe
    keep_report = bool(result["keptEdited"] or result["unsafe"])
    if not keep_report:
        for path in (report_path, md_path):
            if os.path.isfile(path) and not os.path.islink(path):
                try:
                    os.unlink(path)
                    if path == report_path:
                        result["reportRemoved"] = True
                except OSError:
                    pass
        # clean empty dirs left after removing generated reports too
        for base in (os.path.dirname(report_path), os.path.dirname(os.path.dirname(report_path))):
            directory = base
            pi_root = os.path.join(project, ".pi")
            while directory == pi_root or directory.startswith(pi_root + os.sep):
                if os.path.islink(directory) or not os.path.isdir(directory):
                    break
                try:
                    if os.listdir(directory):
                        break
                    os.rmdir(directory)
                except OSError:
                    break
                if directory == pi_root:
                    break
                directory = os.path.dirname(directory)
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
    return result


def convert_cli(argv=None):
    import argparse
    if argv is None:
        argv = sys.argv[1:]
    parser = argparse.ArgumentParser(prog="pwf convert")
    parser.add_argument("--project", default=".")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--undo", action="store_true")
    parser.add_argument("--accept-instructions", action="store_true",
                        help="alias for --accept-agents-md")
    parser.add_argument("--accept-agents-md", action="store_true",
                        help="on --apply, merge the proposed instructions into AGENTS.md "
                             "(never writes CLAUDE.md)")
    parser.add_argument("--accept-org-chart", action="store_true",
                        help="on --apply, write the proposed Roles table if no chart exists")
    parser.add_argument("--copy-handoff", action="append", default=[], metavar="NAME",
                        help="on --apply, copy the named open Claude handoff (repeatable; "
                             "open handoffs are not copied by default)")
    parser.add_argument("--text", action="store_true", help="print the readable report")
    args = parser.parse_args(argv)
    if args.undo:
        result = undo_project(args.project)
        if args.text:
            print("undo removed %d, restored %d, kept edited %d, missing %d" % (
                len(result["removed"]), len(result["restored"]),
                len(result["keptEdited"]), len(result["missing"])))
            for path in result.get("keptEdited", []):
                print("- kept edited (conflict): %s" % path)
        else:
            print(json.dumps(result, indent=2, sort_keys=True))
        return 0
    report = convert_project(args.project, apply=args.apply,
                             accept_instructions=args.accept_instructions,
                             accept_agents_md=args.accept_agents_md,
                             accept_org_chart=args.accept_org_chart,
                             copy_handoffs=args.copy_handoff)
    if args.text:
        print(Converter(args.project, apply=args.apply).readable_report(report), end="")
    else:
        print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(convert_cli())
