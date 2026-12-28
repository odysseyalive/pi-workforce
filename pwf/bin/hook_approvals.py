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


class CannotShow(ValueError):
    """The list cannot be shown in full, so nobody can approve it."""


MAX_COMMAND_CHARS = 2000
MAX_LIST_ROWS = 300


def _visible(text):
    """Text as it is: line breaks, long gaps and every character that is not plain ASCII show."""
    out = []
    for ch in re.sub(r"(?m) {5,}", lambda gap: " [%d spaces] " % len(gap.group(0)), text):
        if ch == "\n":
            out.append("\n      \\n ")
        elif " " <= ch <= "~":
            out.append(ch)
        else:
            out.append("\\u{%x}" % ord(ch))
    return "".join(out)


def _quoted(word):
    return word if re.match(r"^[\w./:=@%+,$-]+\Z", word, re.ASCII) else json.dumps(word, ensure_ascii=False)


def _event_of(hook):
    text = _visible(("%s %s" % (hook.get("event", ""), hook.get("matcher") or "")).strip())
    return text if len(text) <= 120 else "%s ... (%d more characters)" % (text[:120], len(text) - 120)


def hook_lines(hooks):
    """What the user is asked about: every command in full with the events it runs on. It shows
    the command that will run, never the manifest's own `script` label for it. The question in Pi
    shows the same list (hooksToApprove in pwf/plugin/hooks.ts)."""
    events = {}
    order = []
    for hook in hooks:
        if not isinstance(hook, dict) or hook.get("carried") is False:
            continue
        env = "".join("%s=%s " % (_quoted(str(key)), _quoted(str(value)))
                      for key, value in sorted((hook.get("env") or {}).items()))
        args = [str(arg) for arg in hook.get("args") or []]
        whole = env + " ".join([str(hook.get("command", ""))] + [_quoted(arg) for arg in args])
        if len(whole) > MAX_COMMAND_CHARS:
            raise CannotShow("a command is longer than %d characters; put it into a script" % MAX_COMMAND_CHARS)
        script = PROJECT_SCRIPT_RX.match(whole)
        text = script.group(1) if script else _visible(whole)
        event = _event_of(hook)
        # Two commands that differ anywhere are two entries, also when they look alike.
        if whole not in events:
            events[whole] = (text, [])
            order.append(whole)
        if event not in events[whole][1]:
            events[whole][1].append(event)
    lines = ["%d. %s (%s)" % (index + 1, events[whole][0], ", ".join(events[whole][1]))
             for index, whole in enumerate(order)]
    if sum(len(line) // 70 + 1 + line.count("\n") for line in lines) > MAX_LIST_ROWS:
        raise CannotShow("the list is longer than %d lines" % MAX_LIST_ROWS)
    return lines


def ask_on_terminal(project, lines):
    """Show the list on the user's own terminal and wait for a typed yes. True or False is the
    answer; None means that there is no terminal, as in a command that a model started."""
    try:
        handle = open("/dev/tty", "r+b", buffering=0)
    except OSError:
        return None
    with handle:
        try:
            import termios
            termios.tcflush(handle.fileno(), termios.TCIFLUSH)
        except Exception:
            pass
        text = "Pi will run these commands by itself while you work in %s:\n%s\nType yes to allow it: " % (
            _visible(os.path.realpath(str(project))), "\n".join("  " + line for line in lines))
        handle.write(text.encode("ascii", "replace"))
        return handle.readline().strip() == b"yes"


def decision(project, digest):
    entry = _load().get(os.path.realpath(str(project)))
    return entry.get("decision") if isinstance(entry, dict) and entry.get("sha256") == digest else None


def approve(project, digest, hooks):
    """Ask for the approval of exactly this list and store it. Returns None when it is given,
    else why not, in words for the user."""
    if decision(project, digest) == "yes":
        return None
    if inside_pi():
        return "Pi asks you itself, before these hooks run"
    try:
        lines = hook_lines(hooks)
    except CannotShow as error:
        return "the list cannot be shown in full: %s" % error
    answer = ask_on_terminal(project, lines) if lines else True
    if answer is None:
        return "there is no terminal to ask you on; Pi asks before these hooks run"
    if not answer:
        return "you did not type yes; Pi asks before these hooks run"
    try:
        record(project, digest)
    except OSError as error:
        return "the approval could not be stored: %s" % (error.strerror or error)
    return None
