"""Pi Workforce audit mechanisms ported from OpenCode 0.6.0."""
import os
import re
import sys
from urllib.parse import unquote


def installed_launcher():
    """The launcher path to name in user-facing command hints.

    An installed copy carries `bin/pwf` next to its `audit/` directory; return that
    resolved path. From a checkout, return the shell expression that finds the
    installed launcher (the checkout's own bin/pwf is not on the user's PATH).
    """
    package_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    candidate = os.path.join(package_root, "bin", "pwf")
    if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
        return candidate
    return "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"


def pwf_command(args):
    """`<installed launcher> <args>` as a printable command."""
    if isinstance(args, str):
        command = args.strip()
    else:
        command = " ".join(str(arg) for arg in args if str(arg) != "")
    return ("%s %s" % (installed_launcher(), command)).strip()


def agent_dir():
    """The Pi agent folder. PI_CODING_AGENT_DIR is read as Pi reads it, and as agentDir() in
    pwf/plugin/config.ts does: `~` and `~/...` are in the home folder, a file:// address is its path.
    Pi does not start with the address of another host or with a wrong % code; the command ends
    here then, before it takes another folder."""
    home = os.path.expanduser("~")
    configured = os.environ.get("PI_CODING_AGENT_DIR")
    if not configured:
        return os.path.join(home, ".pi", "agent")
    if configured == "~" or configured.startswith("~/"):
        return os.path.normpath(home + configured[1:])
    if configured.startswith("file://"):
        address = re.match(r"file://(?:localhost)?(/(?:[^%?#\\\x00-\x1f]|%(?!00|2f)[0-9a-f]{2})*)(?:[?#]|\Z)", configured, re.I)
        try:
            return os.path.normpath(unquote(address.group(1), errors="strict"))
        except (AttributeError, UnicodeDecodeError):
            sys.exit("PI_CODING_AGENT_DIR does not name a folder on this computer: %s" % configured)
    return configured


def git_root(folder):
    """The nearest folder at or above `folder` that holds a .git, or None. A clone cannot bring a
    .git, but it can bring a folder that git takes for a repository, with settings of its own that
    start programs."""
    at = os.path.realpath(folder)
    while not os.path.lexists(os.path.join(at, ".git")):
        if at == os.path.dirname(at):
            return None
        at = os.path.dirname(at)
    return at


def git_at(root):
    """(start of a git command line, environment) to ask the repository at `root`, and no other."""
    env = dict(os.environ, GIT_CEILING_DIRECTORIES=os.path.dirname(root))
    for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"):
        env.pop(name, None)
    return ["git", "-C", root, "-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit"], env
