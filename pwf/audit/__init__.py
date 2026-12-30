"""Pi Workforce audit mechanisms ported from OpenCode 0.6.0."""
import errno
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


class LinkedFolder(OSError):
    """A folder of the project is a link. The text says which one, for the user."""

    def __str__(self):
        return self.strerror


def refuse_linked_folders(project, *targets):
    """Raise LinkedFolder when a folder between `project` and a target is a link, also a link that
    stays in the project. The project folder itself and what is above it may be links, and a target
    that is one itself is the caller's to look at. A command asks for all that it is going to write
    or delete before the first of them. Not for the user's own agent folder: links are fine there."""
    tops = [os.path.abspath(str(project)), os.path.realpath(str(project))]
    for target in targets:
        path = os.path.abspath(str(target))
        top = next((top for top in tops if path.startswith(os.path.join(top, ""))), None)
        if top is None:
            raise OSError(errno.EPERM, "not in the project %s; nothing was changed" % project, path)
        for name in os.path.relpath(path, top).split(os.sep)[:-1]:
            top = os.path.join(top, name)
            if os.path.islink(top):
                raise LinkedFolder(errno.EPERM, "%s is a link, and Workforce does not write through a linked "
                                   "folder of a project. Nothing was changed." % top, path)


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


def project_folder():
    """The project of a command that got no --root: the one that the plugin names, else the nearest
    folder with a .pi from here up to the top of the repository, else this folder."""
    named = os.environ.get("PI_WORKFORCE_PROJECT_DIR")
    if named:
        return named
    here = at = os.path.realpath(os.getcwd())
    top = git_root(here) or here
    while not os.path.isdir(os.path.join(at, ".pi")):
        if at == top:
            return here
        at = os.path.dirname(at)
    return at


# Git with at most a gigabyte of memory: a setting or a file in .git can be a link to a device that never
# ends, and git reads it whole. The limit counts what a program writes to (`-d`), not what it reserves or
# maps: git-lfs and node reserve far more, and git maps a big pack. Where the system does not hold to it,
# as on macOS, git runs without a limit.
GIT = ["/bin/sh", "-c", 'ulimit -d 1048576 2>/dev/null; exec git "$@"', "git"] if os.name == "posix" else ["git"]


def git_at(root):
    """(start of a git command line, environment) to ask the repository at `root`, and no other.
    A .git that came with the project can name programs: a file monitor, hooks, a signature check, the
    fetch of a missing object. None of them starts, and git writes nothing on its own. No switch stops a
    content filter: a `status` or a `diff` of the working tree starts one that the .git names."""
    env = dict(os.environ, GIT_CEILING_DIRECTORIES=os.path.dirname(root), GIT_OPTIONAL_LOCKS="0",
               # A git too old for the first is allowed no protocol to fetch by.
               GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="")
    for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"):
        env.pop(name, None)
    return GIT + ["-C", root, "-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit",
            "-c", "core.hooksPath=" + os.devnull, "-c", "log.showSignature=false"], env
