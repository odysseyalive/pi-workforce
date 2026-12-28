"""Pi Workforce audit mechanisms ported from OpenCode 0.6.0."""
import os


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
