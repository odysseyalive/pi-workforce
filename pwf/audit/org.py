#!/usr/bin/env python3
"""org - read the chart back and report drift against the agent files on disk.

The chart is a derived cache, and `.pi/agents/` is the set of roles that
actually exist. Either direction of disagreement is a finding:

- the chart lists a role with no agent file, so dispatch would route to a seat
  nobody hired;
- an agent file is not in the chart, so a role exists that the org does not know
  about and no reader can see it in the tree.

A missing edge is the dangerous direction, so both are named rather than counted.
This command writes nothing.

Python 3.6 floor (pwf/platform.md): no f-strings, no capture_output=, no text=.
"""

import os
import sys

from audit import chart as chart_module
from audit import pwf_command as pwf_cmd
from audit import survey as survey_module

AGENTS = ".pi/agents"


def agent_slugs(root):
    base = os.path.join(root, AGENTS)
    if not os.path.isdir(base):
        return []
    shipped = survey_module.shipped_files(root)
    return sorted(name[:-3] for name in os.listdir(base)
                  if name.endswith(".md") and name != ".md"
                  and not name.startswith(".")
                  and AGENTS + "/" + name not in shipped
                  and os.path.isfile(os.path.join(base, name)))


def read(root):
    """The chart roles, the agent files, and every disagreement between them."""
    roles = chart_module.read_chart_roles(root)
    if roles is None:
        return None
    agents = agent_slugs(root)
    drift = []
    for slug in roles:
        if slug not in agents:
            drift.append({"kind": "missing", "role": slug})
    for slug in agents:
        if slug not in roles:
            drift.append({"kind": "orphan", "role": slug})
    return {
        "root": os.path.abspath(root),
        "chart": chart_module.CHART,
        "agents": AGENTS,
        "roles": roles,
        "files": agents,
        "drift": drift,
    }


def print_usage(stream):
    stream.write(
        "usage: %s [--root DIR] [--sync [--execute]]\n\n" % pwf_cmd("org") +
        "Reads .pi/workforce/org-chart.md and .pi/agents/. Reports a\n"
        "chart role with no agent file, and an agent file with no chart role.\n"
        "Writes nothing unless --sync --execute is given. Exit 1 means drift,\n"
        "not a crash.\n")
    stream.flush()


def run(argv):
    root = os.getcwd()
    do_sync = False
    execute = False
    args = list(argv)
    while args:
        arg = args.pop(0)
        if arg == "--root":
            if not args:
                sys.stderr.write("pwf org: --root needs a directory\n")
                return 2
            root = args.pop(0)
        elif arg == "--sync":
            do_sync = True
        elif arg == "--execute":
            execute = True
        elif arg in ("-h", "--help"):
            print_usage(sys.stdout)
            return 0
        else:
            sys.stderr.write("pwf org: unknown argument %r\n" % arg)
            return 2

    if not os.path.isdir(root):
        sys.stderr.write("pwf org: no such directory: %s\n" % root)
        return 2

    if do_sync:
        from audit import org_sync
        try:
            outcome, notes = org_sync.sync(root, execute=execute)
        except OSError as exc:
            sys.stderr.write("pwf org: %s\n" % exc)
            return 2
        for line in notes:
            print("sync    " + line)
        if outcome == "display":
            print("sync    %d change(s); --execute writes them" % len(notes))
            return 1
        print("sync    " + ("written" if outcome == "written" else "nothing to do"))
        return 0

    data = read(root)
    if data is None:
        sys.stderr.write("pwf org: no %s; run `%s` first\n"
                         % (chart_module.CHART, pwf_cmd("audit --execute")))
        return 2

    print("org     %s" % data["root"])
    print("chart   %s (%d role(s))" % (data["chart"], len(data["roles"])))
    print("agents  %s (%d file(s))" % (data["agents"], len(data["files"])))
    if not data["drift"]:
        print("drift   none")
        return 0
    for item in data["drift"]:
        if item["kind"] == "missing":
            print("drift   chart lists %s, no agent file" % item["role"])
        else:
            print("drift   agent %s has no chart role" % item["role"])
    return 1
