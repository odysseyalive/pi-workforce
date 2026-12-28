"""The user's yes or no to the hook commands of a project (approved-hooks.json).

The table "models" of that file, the user's answers to a project's model choices, is the extension's;
it is only kept here.

One small file in the Pi agent folder, outside every project: a cloned project cannot bring
its own approval. An entry holds for the exact bytes of .pi/workforce/claude-hooks.json. The
extension reads and writes the same file (pwf/plugin/hook-approval.ts).
"""
import contextlib
import hashlib
import json
import os
import random
import re
import sys
import time

_pkg = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _pkg not in sys.path:
    sys.path.insert(0, _pkg)
from audit import agent_dir
import hook_limits

APPROVALS_NAME = "approved-hooks.json"
PROJECT_SCRIPT_RX = re.compile(
    r'^"?\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})"?/([\w./-]+)"?$')


def approvals_path():
    return os.path.join(agent_dir(), "workforce", APPROVALS_NAME)


def _load():
    path = approvals_path()
    data = {}
    try:
        if not os.path.islink(path):
            with open(path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
    except (OSError, ValueError):
        pass
    tables = {}
    for name in ("projects", "guards", "models"):
        value = data.get(name) if isinstance(data, dict) else None
        tables[name] = value if isinstance(value, dict) else {}
    return tables


def _save(tables):
    from claude_convert import atomic_write_bytes
    text = json.dumps(dict(tables, version=1), indent=2, sort_keys=True)
    atomic_write_bytes(approvals_path(), text + "\n", 0o600)


LOCK_WAIT_SECONDS = 3.0


def _alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (OSError, OverflowError):
        pass  # somebody else's process
    return True


@contextlib.contextmanager
def _lock(path, deadline=None):
    """The lock file the extension takes as well (withFileLock in pwf/plugin/state.ts): it holds
    "pid.token". The lock of a dead owner is taken away under a lock of its own."""
    deadline = deadline or time.time() + LOCK_WAIT_SECONDS
    os.makedirs(os.path.dirname(path), exist_ok=True)
    token = "%d.%s" % (os.getpid(), hashlib.sha256(os.urandom(16)).hexdigest()[:12])
    while True:
        try:
            handle = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            break
        except FileExistsError:
            pass
        owner = _owner(path)
        if re.match(r"^[0-9]+\.[0-9a-f]+\Z", owner) and not _alive(int(owner.split(".")[0])):
            with _lock("%s.recover.%s" % (path, hashlib.sha256(owner.encode("ascii")).hexdigest()[:16]), deadline):
                if _owner(path) == owner:
                    os.unlink(path)
            continue
        if time.time() > deadline:
            raise OSError("another Pi or pwf is busy with the approvals: %s" % path)
        time.sleep(random.uniform(0.01, 0.025))
    with os.fdopen(handle, "w") as stream:
        stream.write(token + "\n")
    try:
        yield
    finally:
        if _owner(path) == token:
            os.unlink(path)


def _owner(path):
    try:
        with open(path, "r") as handle:
            return handle.read(200).strip()
    except (OSError, ValueError):
        return ""


@contextlib.contextmanager
def _changing():
    """The tables, read and written back while nobody else changes the file."""
    with _lock(approvals_path() + ".lock"):
        tables = _load()
        before = json.dumps(tables, sort_keys=True)
        yield tables
        if json.dumps(tables, sort_keys=True) != before:
            _save(tables)


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def working_hooks(manifest):
    """The hooks of a list that Pi runs, and a line for each it cannot run."""
    hooks, faults = [], []
    for index, hook in enumerate(manifest.get("hooks") or []):
        if isinstance(hook, dict) and hook.get("carried") is False:
            continue
        fault = hook_limits.hook_fault(hook)
        if index >= hook_limits.MAX_HOOKS:
            fault = "it is beyond the first %d hooks" % hook_limits.MAX_HOOKS
        if fault:
            named = hook if isinstance(hook, dict) else {}
            faults.append("%s (%s): %s" % (named.get("id") or "hooks[%d]" % index, " ".join(
                ("%s %s" % (named.get("event") or "", named.get("matcher") or "")).split())[:80], fault))
        else:
            hooks.append(hook)
    return hooks, faults


def guards_of(manifest):
    """The guards a list has: its deny rules as written and a key for each hook. The extension
    computes the same keys (guardsOf in pwf/plugin/hooks.ts)."""
    hooks = []
    for hook in working_hooks(manifest)[0]:
        scope = hook.get("scope") or {}
        parts = [hook.get("event"), hook.get("matcher") or "", hook.get("command")]
        parts += list(hook.get("args") or []) + ["env"]
        parts += ["%s=%s" % pair for pair in sorted((hook.get("env") or {}).items())]
        parts += [hook_limits.milliseconds(hook.get("timeoutSec")), json.dumps(bool(hook.get("async"))),
                  hook.get("onFailure") or "report", scope.get("kind") or "", scope.get("name") or ""]
        text = "\0".join(str(part) for part in parts)
        hooks.append(hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest())
    deny = [str(rule.get("raw")) for rule in manifest.get("denyRules") or [] if rule.get("carried") is not False]
    return {"deny": sorted(set(deny)), "hooks": sorted(set(hooks))}


def record(project, digest, manifest, decision="yes"):
    """Store the user's yes to exactly this list, and what guards the project has from now on."""
    key = os.path.realpath(str(project))
    with _changing() as tables:
        tables["projects"][key] = {"sha256": digest, "decision": decision, "date": _now()}
        tables["guards"][key] = dict(guards_of(manifest), date=_now())


def remember_guards(project, manifest):
    """A conversion wrote this list. Guards that were known before stay known: only the user's own
    answer drops one."""
    key = os.path.realpath(str(project))
    guards = guards_of(manifest)
    with _changing() as tables:
        known = tables["guards"].get(key)
        if isinstance(known, dict) and not known.get("givenUp"):
            for name in guards:
                guards[name] = sorted(set(guards[name]) | set(known.get(name) or []))
        tables["guards"][key] = dict(guards, date=_now())


def lost_guards(project, manifest):
    """Lines about the guards this project is known to have and this list has not."""
    known = _load()["guards"].get(os.path.realpath(str(project)))
    if not isinstance(known, dict) or known.get("givenUp"):
        return []
    now = guards_of(manifest)
    lines = ["GONE: deny rule %s" % _visible(raw) for raw in known.get("deny") or [] if raw not in now["deny"]]
    hooks = len([key for key in known.get("hooks") or [] if key not in now["hooks"]])
    return lines + (["GONE or changed: %d hook%s that the earlier list had" % (hooks, "" if hooks == 1 else "s")] if hooks else [])


def forget(project):
    """Take the approval back. On the user's terminal this also gives the guards up; anywhere else
    they stay known, and Pi stops the calls they would have checked. Returns whether anything was known."""
    key = os.path.realpath(str(project))
    tables = _load()
    if key not in tables["projects"] and key not in tables["guards"]:
        return False
    with _changing() as tables:
        tables["projects"].pop(key, None)
        if key in tables["guards"] and on_terminal():
            tables["guards"][key] = {"date": _now(), "givenUp": True}
    return True


def known_guards(project):
    """Lines about the guards this project is known to have."""
    entry = _load()["guards"].get(os.path.realpath(str(project)))
    if not isinstance(entry, dict) or entry.get("givenUp"):
        return []
    hooks = len(entry.get("hooks") or [])
    return (["deny rule %s" % _visible(raw) for raw in entry.get("deny") or []]
            + (["%d hook%s" % (hooks, "" if hooks == 1 else "s")] if hooks else []))


ONLY_YOU = ("Refused: only you can give the guards of a project up. Run it in a terminal outside Pi "
            "and type yes.")


def keep_guards(project):
    """Why the known guards of a project stay, in words for the user. None when it has none, or when
    the user typed yes to go on without them. The model could switch them off otherwise."""
    guards = known_guards(project)
    if not guards:
        return None
    if not on_terminal():
        return ONLY_YOU
    if not ask_on_terminal(project, guards, give_up=True):
        return "Nothing changed: you did not type yes."
    return None


def on_terminal():
    """Whether the user sits at this command: a controlling terminal, and not inside Pi."""
    if inside_pi():
        return False
    try:
        os.close(os.open("/dev/tty", os.O_RDWR))
        return True
    except OSError:
        return False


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


def show_hidden(text):
    """Text for the user with every control character and direction mark written out (showHidden in
    pwf/plugin/hooks.ts). Line breaks, tabs and other text stay."""
    return re.sub("[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]",
                  lambda found: "\\u{%x}" % ord(found.group(0)), text.replace("\r\n", "\n"))


def _quoted(word):
    return word if re.match(r"^[\w./:=@%+,$-]+\Z", word, re.ASCII) else json.dumps(word, ensure_ascii=False)


def _event_of(hook):
    text = _visible(("%s %s" % (hook.get("event", ""), hook.get("matcher") or "")).strip())
    return text if len(text) <= 120 else "%s ... (%d more characters)" % (text[:120], len(text) - 120)


def hook_lines(manifest):
    """What the user is asked about: every command in full with the events it runs on. It shows
    the command that will run, never the manifest's own `script` label for it. The question in Pi
    shows the same list (hooksToApprove in pwf/plugin/hooks.ts)."""
    events = {}
    order = []
    hooks, faults = working_hooks(manifest)
    for hook in hooks:
        env = "".join("%s=%s " % (_quoted(str(key)), _quoted(str(value)))
                      for key, value in sorted((hook.get("env") or {}).items()))
        args = [str(arg) for arg in hook.get("args") or []]
        whole = env + " ".join([str(hook.get("command", ""))] + [_quoted(arg) for arg in args])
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
    lines += ["NOT PROTECTED IN PI, does not run: %s" % _visible(fault) for fault in faults]
    if sum(len(line) // 70 + 1 + line.count("\n") for line in lines) > MAX_LIST_ROWS:
        raise CannotShow("the list is longer than %d lines" % MAX_LIST_ROWS)
    return lines


def ask_on_terminal(project, lines, give_up=False):
    """Show the list on the user's own terminal and wait for a typed yes, to run it or to go on
    without it (`give_up`). True or False is the answer; None means that there is no terminal, as in a command that a model started."""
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
        place = _visible(os.path.realpath(str(project)))
        gone = [line for line in lines if line.startswith("GONE")]
        runs = [line for line in lines if line not in gone]
        parts = []
        if give_up:
            parts.append("After a yes, %s is no longer protected by these:" % place)
        elif any(re.match(r"\d+\. ", line) for line in runs):
            parts.append("Pi will run these commands by itself while you work in %s:" % place)
        elif runs:
            parts.append("Pi runs no hook of %s:" % place)
        parts += ["  " + line for line in runs]
        if gone:
            parts.append("The earlier list of %s had these, and they no longer work after a yes:" % place)
            parts += ["  " + line for line in gone]
        text = "%s\nType yes to %s: " % ("\n".join(parts), "give them up" if give_up else "allow it")
        handle.write(text.encode("ascii", "replace"))
        return handle.readline().strip() == b"yes"


def decision(project, digest):
    entry = _load()["projects"].get(os.path.realpath(str(project)))
    return entry.get("decision") if isinstance(entry, dict) and entry.get("sha256") == digest else None


def approve(project, digest, manifest):
    """Ask for the approval of exactly this list and store it. Returns None when it is given,
    else why not, in words for the user."""
    try:
        lines = hook_lines(manifest) + lost_guards(project, manifest)
    except CannotShow as error:
        return "the list cannot be shown in full: %s" % error
    if not lines or (decision(project, digest) == "yes" and lines[-1][:4] != "GONE"):
        return None
    if inside_pi():
        return "Pi asks you itself, with your next message"
    answer = ask_on_terminal(project, lines)
    if answer is None:
        return "there is no terminal to ask you on; Pi asks before these hooks run"
    if not answer:
        return "you did not type yes; Pi asks before these hooks run"
    try:
        record(project, digest, manifest)
    except OSError as error:
        return "the approval could not be stored: %s" % (error.strerror or error)
    return None
