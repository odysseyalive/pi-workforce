#!/usr/bin/env python3
"""Read-only Pi Workforce host, evidence, lint, preflight, and plugin commands."""
from __future__ import print_function

import glob
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys

PACKAGE = Path(__file__).resolve().parents[1]
ROOT = (PACKAGE.parent
        if PACKAGE.name == "pwf" and (PACKAGE.parent / "manifest.txt").is_file()
        and (PACKAGE.parent / "pwf" / "bin").is_dir()
        else PACKAGE)
if str(PACKAGE) not in sys.path:
    sys.path.insert(0, str(PACKAGE))
from audit import agent_dir

SENSES = ("sight", "hearing", "taste", "touch")


def read_text(path):
    return Path(path).read_text(encoding="utf-8")


def version():
    path = ROOT / "VERSION"
    return read_text(path).strip() if path.exists() else "unknown"


def host_version():
    exe = shutil.which("pi")
    if not exe:
        return None
    try:
        proc = subprocess.Popen([exe, "--version"], stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, universal_newlines=True)
        out, _ = proc.communicate(timeout=20)
    except Exception:
        return None
    lines = (out or "").strip().splitlines()
    return lines[0].strip() if lines else None


def agent_root():
    return Path(agent_dir())


def skill_dirs(root, max_depth=6):
    root = Path(root)
    if not root.is_dir():
        return
    for current, dirs, files in os.walk(str(root)):
        depth = len(Path(current).relative_to(root).parts)
        if depth >= max_depth:
            dirs[:] = []
        dirs[:] = [name for name in dirs if name not in ("node_modules", ".git")
                   and not name.startswith(".")]
        if "SKILL.md" in files:
            yield Path(current).name, Path(current)
            dirs[:] = []


def cmd_doctor(args):
    project = Path(args.project).resolve()
    host = host_version()
    print("pwf        %s" % version())
    print("host       %s" % (host or "pi not on PATH"))
    print("python     %s" % sys.version.split()[0])
    print("model      %s" % (os.environ.get("PI_WORKFORCE_MODEL") or
                             os.environ.get("PI_MODEL") or "session default (inherited)"))
    print("root       %s" % ROOT)
    try:
        rows = len(list(ROOT.joinpath("manifest.txt").read_text(encoding="utf-8").splitlines()))
        print("manifest   %d line(s)" % rows)
    except IOError:
        print("manifest   unavailable")
    platform = PACKAGE / "platform.md"
    if platform.exists():
        text = read_text(platform)
        measured = len(re.findall(r"^\| `(?:P[^`]+)` \| \*\*PASS\*\*", text, re.M))
        print("facts      %d measured PASS facts" % measured)
    else:
        print("facts      not shipped with this checkout")

    owners = {}
    print("\nskill discovery roots")
    roots = [("project", project / ".pi" / "skills"),
             ("user", agent_root() / "skills"),
             ("shared (.agents)", project / ".agents" / "skills")]
    for label, path in roots:
        found = list(skill_dirs(path))
        print("  %-20s %s  (%s)" % (label, path, len(found) if path.is_dir() else "absent"))
        for skill_id, found_path in found:
            owners.setdefault(skill_id, []).append(str(found_path))
    duplicates = sorted(name for name, paths in owners.items() if len(set(paths)) > 1)
    print("\nduplicate skill IDs%s" % (":" if duplicates else ": none"))
    for name in duplicates:
        print("  %s" % name)
        for path in owners[name]:
            print("    %s" % path)

    print("\nagent roots")
    for label, path in (("project", project / ".pi" / "agents"),
                        ("user", agent_root() / "workforce" / "agents")):
        count = len(list(path.glob("*.md"))) if path.is_dir() else 0
        print("  %-20s %s  (%d)" % (label, path, count))
    print("\ncommand roots")
    for label, path in (("project", project / ".pi" / "prompts"),
                        ("user", agent_root() / "prompts")):
        count = len(list(path.glob("*.md"))) if path.is_dir() else 0
        print("  %-20s %s  (%d)" % (label, path, count))
    print("\nnote: discovery roots are reported from the native Pi layout; no files are written.")
    return 0


def load_jsonl(path):
    records = []
    try:
        lines = read_text(path).splitlines()
    except IOError:
        return records
    for line in lines:
        if not line.strip():
            continue
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            records.append(value)
    return records


def safe_session(value):
    return re.sub(r"[^A-Za-z0-9._-]", "_", str(value)) or "unknown"


def cmd_flags(args):
    project = Path(args.project).resolve()
    records = []
    legacy = project / ".pi" / "workforce" / "flags.jsonl"
    if legacy.exists():
        records.extend(load_jsonl(legacy))
    gate = project / ".pi" / "workforce" / "gate"
    for path in sorted(gate.glob("*.jsonl")) if gate.is_dir() else []:
        for record in load_jsonl(path):
            merged = dict(record)
            merged["sessionID"] = record.get("sessionID") or path.name.rsplit(".i", 1)[0]
            merged["at"] = record.get("at") or record.get("timestamp")
            records.append(merged)
    if args.json:
        print(json.dumps(records, indent=2, sort_keys=True))
        return 0
    if not records:
        print("flags: none under %s" % (project / ".pi" / "workforce"))
        return 0
    print("gate flags (%d)" % len(records))
    for record in records:
        counts = record.get("counts") or {}
        print("  %s  %s  issue %s  missing %s  kinds %s" % (
            record.get("at") or record.get("timestamp") or "-",
            record.get("sessionID") or "-", record.get("issue") or record.get("turn") or "-",
            ",".join(record.get("missing") or record.get("required") or []),
            ",".join(record.get("kinds") or [])))
        values = []
        for sense in SENSES:
            value = counts.get(sense, 0)
            if isinstance(value, dict):
                value = value.get("successes", value.get("attempts", 0))
            values.append("%s %s" % (sense, value))
        print("    counts %s" % "  ".join(values))
        reason = record.get("reason") or record.get("action") or "gate record"
        print("    %s" % str(reason).splitlines()[0][:160])
    return 0


def cmd_jury(args):
    project = Path(args.project).resolve()
    directory = project / ".pi" / "workforce" / "jury"
    if args.session:
        path = directory / (safe_session(args.session) + ".jsonl")
        paths = [path] if path.exists() else []
    else:
        paths = sorted(directory.glob("*.jsonl"), key=lambda p: p.stat().st_mtime) if directory.is_dir() else []
    if not paths:
        sys.stderr.write("pwf jury: no verdicts under %s\n" % directory)
        return 1
    path = paths[-1]
    records = load_jsonl(path)
    if not records:
        sys.stderr.write("pwf jury: no verdicts in %s\n" % path)
        return 1
    numbered = [record.get("turn") for record in records if isinstance(record.get("turn"), int)]
    if numbered:
        last_turn = numbered[-1]
        last = [record for record in records if record.get("turn") == last_turn]
    else:
        last = records[-1:]
    if args.json:
        print(json.dumps(last, indent=2, sort_keys=True))
        return 0
    print("jury verdicts (%d)  %s" % (len(last), path))
    for record in last:
        verdict = record.get("verdict") or {}
        print("  %s  turn %s  %s  seats %s  trips %s  sampled %s  %sms" % (
            record.get("at") or record.get("timestamp") or "-", record.get("turn", "-"),
            record.get("agent", "-"), ",".join(record.get("seats") or []) or "-",
            ",".join(record.get("trips") or []) or "-",
            "yes" if record.get("sampled") else "no", record.get("ms", "-")))
        print("  ok: %s" % verdict.get("ok", "-"))
        print("  reason: %s" % " ".join(str(verdict.get("reason", "-")).split()))
        print("  notes: %s" % " ".join(str(verdict.get("notes", "none")).split()))
        if record.get("diagnostic"):
            print("  diagnostic: %s" % " ".join(str(record["diagnostic"]).split()))
    return 0


# Plugin import/hook census. TypeScript and JavaScript use the same relative-import syntax.
COMMENT = re.compile(r'''("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|//[^\n]*|/\*.*?\*/''', re.S)
IMPORT = re.compile(r"\b(?:from|import)\s*\(?\s*[\"'](\.{1,2}/[^\"'\n]+)[\"']")
HOOK = re.compile(r"\.(?:hook|on)\(\s*[\"']([A-Za-z0-9_.-]+)[\"']")
AREA = re.compile(r"ctx\.([A-Za-z0-9_]+)\.hook\(")


def plugin_dirs(project):
    candidates = [Path(project) / "pwf" / "plugin",
                  Path(project) / ".pi" / "extensions" / "workforce",
                  agent_root() / "extensions" / "workforce"]
    found = []
    for path in candidates:
        if path.is_dir() and path not in found:
            found.append(path)
    return found


def reachable(entry):
    seen = set()
    queue = [entry.resolve()]
    while queue:
        path = queue.pop()
        if path in seen or not path.is_file():
            continue
        seen.add(path)
        code = COMMENT.sub(lambda match: match.group(1) or " ", read_text(path))
        for target in IMPORT.findall(code):
            candidate = (path.parent / target).resolve()
            if candidate.suffix:
                queue.append(candidate)
            else:
                for suffix in (".ts", ".js", ".mts", ".mjs"):
                    queue.append(Path(str(candidate) + suffix))
    return seen


def scan_plugin(path):
    text = read_text(path)
    return {"file": str(path), "events": sorted(set(HOOK.findall(text))),
            "areas": sorted(set(AREA.findall(text)))}


def cmd_hooks(args):
    project = Path(args.project).resolve()
    report = []
    for directory in plugin_dirs(project):
        names = sorted(path.name for path in directory.iterdir()
                       if path.is_file() and path.suffix in (".ts", ".js", ".mts", ".mjs"))
        entry = "index.ts" if "index.ts" in names else ("index.js" if "index.js" in names else None)
        remaining = list(names)
        if entry:
            item = scan_plugin(directory / entry)
            item["role"] = "plugin"
            graph = reachable(directory / entry)
            others = [name for name in names if name != entry]
            item["modules"] = [name for name in others if (directory / name).resolve() in graph]
            item["orphans"] = [name for name in others if name not in item["modules"]]
            item["directory"] = str(directory)
            report.append(item)
            remaining = []
        for name in remaining:
            item = scan_plugin(directory / name)
            item.update({"role": "plugin", "modules": [], "orphans": [],
                         "directory": str(directory)})
            report.append(item)
    if not report:
        sys.stderr.write("pwf hooks: no plugin files under %s\n" % project)
        return 2
    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
        return 0
    events = {}
    modules = 0
    for item in report:
        modules += len(item["modules"])
        for event in item["events"]:
            events.setdefault(event, []).append(Path(item["file"]).name)
    print("hooks: %d plugin file(s), %d module(s), %d hook point(s)" % (
        len(report), modules, len(events)))
    for event in sorted(events):
        print("  %-24s %s" % (event, ", ".join(sorted(set(events[event])))))
    for item in report:
        if item["modules"]:
            print("  modules                  %s (imported by %s)" % (
                ", ".join(item["modules"]), Path(item["file"]).name))
        for name in item["orphans"]:
            print("  ORPHAN                   %s (nothing %s imports reaches it; it never runs)" % (
                os.path.join(item["directory"], name), Path(item["file"]).name))
        if not item["events"] and not item["modules"]:
            print("  no hook registered       %s" % item["file"])
    return 0


CHECK_RE = re.compile(r"^(?:[-*+]|\d+[.)])\s+Check:\s*`([^`]+)`", re.M)
REGRESSION_RE = re.compile(r"^(?:[-*+]|\d+[.)])\s+Regression:\s*`([^`]+)`", re.M)
NONE_RE = re.compile(r"^Verification:\s*none found\s*-\s*(\S.*)$", re.M)
SECTION_RE = re.compile(r"(?ms)^## Verification\s*$(.*?)(?=^## |\Z)")
ENV_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
INTERPRETERS = frozenset(("bash", "sh", "dash", "zsh"))
CODE_FLAGS = frozenset(("-m", "-c", "--eval", "--command"))


def validate_command(root, command):
    text = " ".join(command.split())
    if not text:
        return "the command is empty"
    if "<" in text or ">" in text:
        return "the command is a placeholder"
    pieces = [part.strip() for part in text.split("&&") if part.strip()]
    cwd = ""
    while pieces and pieces[0].startswith("cd "):
        target = pieces.pop(0)[3:].strip().strip("'\"")
        cwd = os.path.join(cwd, target) if cwd else target
        if not os.path.isdir(os.path.join(root, cwd)):
            return "cd target does not exist: %s" % cwd
    if not pieces:
        return "the command is only a cd"
    try:
        words = shlex.split(pieces[0])
    except ValueError:
        return "the command does not parse as a shell word list"
    while words and ENV_RE.match(words[0]):
        words.pop(0)
    if not words:
        return "the command has no executable"
    exe = words[0]
    base = os.path.normpath(os.path.join(root))
    if "/" in exe or exe.startswith("."):
        full = os.path.normpath(os.path.join(root, cwd, exe))
        if full != base and not full.startswith(base + os.sep):
            return "path escapes the project: %s" % exe
        if not os.path.isfile(full):
            return "does not exist: %s" % exe
    elif shutil.which(exe) is None:
        return "not on PATH: %s" % exe
    script_like = os.path.basename(exe) in INTERPRETERS
    flag = ""
    for word in words[1:]:
        if word.startswith("-"):
            flag = word
            continue
        skip_operand = flag in CODE_FLAGS
        flag = ""
        if "*" in word or "$" in word:
            return "not a literal path: %s" % word
        if "/" not in word:
            if script_like and not skip_operand and not os.path.isfile(os.path.join(root, cwd, word)):
                return "does not exist: %s" % word
            continue
        full = os.path.normpath(os.path.join(root, cwd, word))
        if full != base and not full.startswith(base + os.sep):
            return "path escapes the project: %s" % word
        if not os.path.exists(full):
            return "does not exist: %s" % word
    return None


def shipped_agent_paths(project):
    path = Path(project) / ".pi" / "workforce" / "installed.tsv"
    shipped = set()
    for line in read_text(path).splitlines() if path.exists() else []:
        if not line or line.startswith("#"):
            continue
        target = line.split("\t")[0]
        if target.startswith(".pi/agents/"):
            shipped.add(target)
    return shipped


def lint_agent(root, rel):
    try:
        text = read_text(os.path.join(root, rel))
    except IOError as exc:
        return {"file": rel, "ok": False, "detail": "cannot read: %s" % exc}
    match = SECTION_RE.search(text)
    if not match:
        return {"file": rel, "ok": False, "detail": "no ## Verification section"}
    section = match.group(1)
    found = NONE_RE.search(section)
    if found:
        return {"file": rel, "ok": True, "detail": "none found - " + found.group(1).strip()}
    if re.search(r"(?m)^Verification:\s*none found\b", section):
        return {"file": rel, "ok": False,
                "detail": "`none found` without the reason that justifies it"}
    check = CHECK_RE.search(section)
    if not check:
        return {"file": rel, "ok": False,
                "detail": "no literal Check command and no `none found`"}
    command = check.group(1).strip()
    problem = validate_command(root, command)
    if problem:
        return {"file": rel, "ok": False, "detail": "Check `%s`: %s" % (command, problem)}
    regression = REGRESSION_RE.search(section)
    if regression:
        problem = validate_command(root, regression.group(1).strip())
        if problem:
            return {"file": rel, "ok": False,
                    "detail": "Regression `%s`: %s" % (regression.group(1).strip(), problem)}
    return {"file": rel, "ok": True, "detail": "Check `%s`" % command}


def cmd_lint(args):
    project = Path(args.project).resolve()
    if not project.is_dir():
        sys.stderr.write("pwf lint: no such directory: %s\n" % project)
        return 2
    base = project / ".pi" / "agents"
    shipped = shipped_agent_paths(project)
    files = sorted(path for path in base.glob("*.md")
                   if not path.name.startswith(".") and ".pi/agents/" + path.name not in shipped)
    results = [lint_agent(str(project), ".pi/agents/" + path.name) for path in files]
    print("lint    %s" % project)
    print("agents  %d checked" % len(results))
    for item in results:
        print("%-8s %-40s %s" % ("ok" if item["ok"] else "finding", item["file"], item["detail"]))
    failures = [item for item in results if not item["ok"]]
    if failures:
        print("lint: FAILED (%d finding(s))" % len(failures))
        return 1
    print("lint: OK")
    return 0


def frontmatter(text):
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    end = next((index for index in range(1, len(lines)) if lines[index].strip() == "---"), None)
    if end is None:
        return {}
    data = {}
    for line in lines[1:end]:
        match = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", line)
        if match:
            data[match.group(1)] = match.group(2).strip()
    return data


def check_config(root):
    findings = []
    config = Path(root) / ".pi" / "settings.json"
    if config.exists():
        try:
            value = json.loads(read_text(config))
            if not isinstance(value, dict):
                findings.append(".pi/settings.json: top level is not an object")
        except (IOError, ValueError) as exc:
            findings.append(".pi/settings.json: not valid JSON (%s)" % exc)
    return findings


def check_agents(root):
    findings = []
    agents = Path(root) / ".pi" / "agents"
    for path in sorted(agents.glob("*.md")) if agents.is_dir() else []:
        try:
            data = frontmatter(read_text(path))
        except IOError as exc:
            findings.append("%s: unreadable (%s)" % (path.name, exc))
            continue
        if not data:
            findings.append("%s: no frontmatter block" % path.name)
            continue
        for key in ("name", "description", "tools"):
            if key not in data:
                findings.append("%s: no %s" % (path.name, key))
        tools = data.get("tools", "")
        if tools and not (tools.startswith("[") and tools.endswith("]")):
            findings.append("%s: tools must be an inline list; the Pi handbook parser drops this shape" % path.name)
        if "steps" in data:
            try:
                steps = int(data["steps"])
                if steps < 1 or steps > 100:
                    raise ValueError
            except ValueError:
                findings.append("%s: steps must be an integer from 1 to 100" % path.name)
        for key in ("spawn", "readonly"):
            if key in data and data[key] not in ("true", "false"):
                findings.append("%s: %s must be true or false" % (path.name, key))
        if data.get("work", "general") not in ("coding", "design", "general"):
            findings.append("%s: work must be coding, design or general" % path.name)
        for key in ("model", "thinking", "effort"):
            if key in data:
                findings.append("%s: forbidden inherited-model field %s" % (path.name, key))
    return findings


def check_skills(root):
    findings = []
    skills = Path(root) / ".pi" / "skills"
    for path in sorted(skills.iterdir()) if skills.is_dir() else []:
        if path.is_dir() and not path.name.startswith(".") and not (path / "SKILL.md").is_file():
            findings.append("%s: skill directory has no SKILL.md" % path.name)
    return findings


def check_chart(root):
    chart = Path(root) / ".pi" / "workforce" / "org-chart.md"
    if chart.exists() and "<!-- AUTO-GENERATED by pwf audit." not in read_text(chart)[:1024]:
        return ["org-chart.md: no audit marker; no command will find it as the org"]
    return []


def cmd_preflight(args):
    project = Path(args.project).resolve()
    if not project.is_dir():
        sys.stderr.write("pwf preflight: no such directory %s\n" % project)
        return 2
    findings = []
    for check in (check_config, check_agents, check_skills, check_chart):
        findings.extend(check(project))
    print("preflight: %s" % project)
    for finding in findings:
        print("  FINDING  %s" % finding)
    if findings:
        print("preflight: FAILED (%d finding(s))" % len(findings))
        return 1
    print("preflight: OK")
    return 0


def cmd_map(args, argv):
    project = Path(args.project).resolve()
    helper = PACKAGE / "bin" / "wf-map"  # never the project's own copy: a clone can bring one
    if not helper.exists():
        sys.stderr.write("pwf map: wf-map is not installed\n")
        return 2
    try:
        return subprocess.call([sys.executable, str(helper), "--root", str(project)] + list(argv))
    except OSError as exc:
        sys.stderr.write("pwf map: cannot run %s (%s)\n" % (helper, exc))
        return 127


def add_common(parser):
    parser.add_argument("--project", "--root", dest="project", default=".")
    parser.add_argument("--json", action="store_true")


def run(command, argv):
    import argparse
    parser = argparse.ArgumentParser(prog="pwf " + command)
    add_common(parser)
    if command == "jury":
        parser.add_argument("--last", action="store_true")
        parser.add_argument("--session")
    args, extra = parser.parse_known_args(argv)
    if command == "doctor":
        return cmd_doctor(args)
    if command == "flags":
        return cmd_flags(args)
    if command == "jury":
        return cmd_jury(args)
    if command == "hooks":
        return cmd_hooks(args)
    if command == "lint":
        return cmd_lint(args)
    if command == "preflight":
        return cmd_preflight(args)
    if command == "map":
        return cmd_map(args, extra)
    parser.error("unsupported host command")
    return 2


if __name__ == "__main__":
    sys.exit(run(sys.argv[1], sys.argv[2:]))
