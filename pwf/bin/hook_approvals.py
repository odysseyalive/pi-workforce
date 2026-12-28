"""The user's yes or no to the hook commands of a project (approved-hooks.json).

One small file in the Pi agent folder, outside every project: a cloned project cannot bring
its own approval. An entry holds for the exact bytes of .pi/workforce/claude-hooks.json. The
extension reads and writes the same file (pwf/plugin/hook-approval.ts).
"""
import json
import os
import re
import time

APPROVALS_NAME = "approved-hooks.json"
PROJECT_SCRIPT_RX = re.compile(
    r'^"?\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})"?/([\w./-]+)"?$')


def approvals_path():
    agent = os.environ.get("PI_CODING_AGENT_DIR") or os.path.join(
        os.path.expanduser("~"), ".pi", "agent")
    return os.path.join(agent, "workforce", APPROVALS_NAME)


def _load():
    path = approvals_path()
    try:
        if os.path.islink(path):
            raise ValueError("symlink")
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        projects = data["projects"]
        if not isinstance(projects, dict):
            raise ValueError("projects")
        return dict(projects)
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def _save(projects):
    from claude_convert import atomic_write_bytes
    text = json.dumps({"version": 1, "projects": projects}, indent=2, sort_keys=True)
    atomic_write_bytes(approvals_path(), text + "\n", 0o600)


def record(project, digest, decision="yes"):
    projects = _load()
    projects[os.path.realpath(str(project))] = {
        "sha256": digest, "decision": decision,
        "date": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    _save(projects)


def forget(project):
    """Remove the project's entry; True when there was one."""
    projects = _load()
    if projects.pop(os.path.realpath(str(project)), None) is None:
        return False
    _save(projects)
    return True


def _process(pid):
    """(parent pid, program names) of a process, or None where /proc cannot tell."""
    try:
        with open("/proc/%d/stat" % pid, "r") as handle:
            stat = handle.read()
        with open("/proc/%d/cmdline" % pid, "rb") as handle:
            words = handle.read().split(b"\0")[:2]
    except (OSError, ValueError):
        return None
    name = stat[stat.index("(") + 1:stat.rindex(")")]
    names = [name] + [os.path.basename(word.decode("utf-8", "replace")) for word in words]
    return int(stat[stat.rindex(")") + 2:].split()[1]), names


def inside_pi():
    """Whether a Pi session started this command: then the model may have typed it."""
    if os.environ.get("PI_CODING_AGENT") or os.environ.get("PI_SESSION_ID"):
        return True
    pid = os.getppid()
    for _step in range(64):
        found = _process(pid) if pid > 1 else None
        if not found:
            return False
        pid, names = found
        if "pi" in names:
            return True
    return False


def hook_lines(hooks):
    """What the user is asked about: every command with the events it runs on. It shows the
    command that will run, never the manifest's own `script` label for it."""
    events = {}
    order = []
    for hook in hooks:
        if not isinstance(hook, dict) or hook.get("carried") is False:
            continue
        env = " ".join("%s=%s" % pair for pair in sorted((hook.get("env") or {}).items()))
        command = " ".join([str(hook.get("command", ""))] + [str(arg) for arg in hook.get("args") or []])
        script = None if env else PROJECT_SCRIPT_RX.match(command)
        text = script.group(1) if script else (env + " " + command).strip()
        text = "".join(ch if ch.isprintable() else "?" for ch in " ".join(text.split()))
        if len(text) > 400:
            text = "%s ... (%d more characters)" % (text[:400], len(text) - 400)
        event = " ".join(("%s %s" % (hook.get("event", ""), hook.get("matcher") or "")).split())
        if text not in events:
            events[text] = []
            order.append(text)
        if event not in events[text]:
            events[text].append(event)
    return ["%s (%s)" % (text, ", ".join(events[text])) for text in order]
