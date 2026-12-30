#!/usr/bin/env python3
import os as _os, sys as _sys
_pkg = _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__)))
if _pkg not in _sys.path:
    _sys.path.insert(0, _pkg)
from audit import git_at, git_root, ledger, pwf_command as pwf_cmd

"""pwf release - cut a version and write the note from git subjects.

Ported from opencode-workforce bin/owf cmd_release. `--review` prints the census and
writes nothing; `--bump patch|minor|major` or an explicit version writes `VERSION`
and creates `changes/<version>.md` without rewriting an existing note.
"""
import datetime
import os
import re
import subprocess
import sys


def git(root, *args):
    own = git_root(root)
    if own is None:
        return None
    command, env = git_at(own)
    try:
        proc = subprocess.Popen(command + list(args), env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, universal_newlines=True)
        out, _ = proc.communicate()
        return out if proc.returncode == 0 else None
    except OSError:
        return None


def run(argv, root=None):
    root = root or os.getcwd()
    version = None
    bump = None
    dry = False
    args = list(argv)
    while args:
        arg = args.pop(0)
        if arg in ("--dry-run", "--review"):
            dry = True
        elif arg == "--root":
            if not args:
                sys.stderr.write("pwf release: --root needs a directory\n")
                return 2
            root = args.pop(0)
        elif arg == "--bump":
            if not args:
                sys.stderr.write("pwf release: --bump needs patch, minor or major\n")
                return 2
            bump = args.pop(0)
            if bump not in ("patch", "minor", "major"):
                sys.stderr.write("pwf release: --bump must be patch, minor or major\n")
                return 2
        elif arg in ("-h", "--help"):
            print("usage: pwf release [<version> | --bump patch|minor|major] "
                  "[--root DIR] [--review]\n\n"
                  "Writes VERSION and a note built from the commit subjects since the last\n"
                  "VERSION change. An existing note is not rewritten. --review prints the\n"
                  "census and writes nothing.")
            return 0
        elif arg.startswith("-"):
            sys.stderr.write("pwf release: unknown argument %r\n" % arg)
            return 2
        elif version is None:
            version = arg
        else:
            sys.stderr.write("pwf release: one version at a time; got %r and %r\n" % (version, arg))
            return 2
    if not version and not bump:
        sys.stderr.write("usage: pwf release [<version> | --bump patch|minor|major] "
                         "[--root DIR] [--review]\n")
        return 2
    if version and bump:
        sys.stderr.write("pwf release: give a version or --bump, not both\n")
        return 2
    version_path = os.path.join(root, "VERSION")
    if not os.path.isfile(version_path):
        sys.stderr.write("pwf release: no VERSION under %s\n" % root)
        return 2
    with open(version_path, "r") as handle:
        current = handle.read().strip()
    if not re.match(r"^\d+\.\d+\.\d+$", current):
        sys.stderr.write("pwf release: VERSION is not N.N.N: %r\n" % current)
        return 2
    if bump:
        major, minor, patch = [int(part) for part in current.split(".")]
        if bump == "major":
            version = "%d.0.0" % (major + 1)
        elif bump == "minor":
            version = "%d.%d.0" % (major, minor + 1)
        else:
            version = "%d.%d.%d" % (major, minor, patch + 1)
    elif not re.match(r"^\d+\.\d+\.\d+$", version):
        sys.stderr.write("pwf release: %r is not a version (want N.N.N)\n" % version)
        return 2
    base = (git(root, "log", "-1", "--format=%H", "--",
                os.path.join(os.path.realpath(root), "VERSION")) or "").strip()
    subjects = git(root, "log", "--format=%s", base + "..HEAD") if base else git(root, "log", "--format=%s")
    commits = [line.strip() for line in (subjects or "").splitlines() if line.strip()]
    commits = [line for line in commits if not line.startswith("release ")]
    status = git(root, "status", "--porcelain")
    dirty = len([line for line in (status or "").splitlines() if line.strip()])
    note_path = os.path.join(root, "changes", version + ".md")
    note = None
    if not os.path.exists(note_path):
        lines = ["# " + version, "", "## What changed", ""]
        if commits:
            for subject in commits:
                lines.append("- " + subject.replace("\u2014", "-").replace("\u2013", "-"))
        else:
            lines.append("- _No commit subjects between the last version and this one; "
                         "write the change list by hand._")
        lines += ["", "## What it cost", "",
                  "_State any added model call, wait, or stored file. Not derivable from "
                  "commit subjects._", "", "## What was measured", "",
                  "_Name the probe or test that proves it. Not derivable from commit "
                  "subjects._", ""]
        note = "\n".join(lines)
    if not dry:
        try:
            ledger.refuse_write(root, version_path, *([note_path] if note is not None else []))
        except OSError as exc:
            sys.stderr.write("pwf release: %s\n" % exc)
            return 2
    print("release  %s -> %s%s" % (current, version,
                                   " (review, nothing written)" if dry else ""))
    print("commits  %d since the last VERSION change" % len(commits))
    print("tree     %s" % ("clean" if not dirty else "%d uncommitted" % dirty))
    for subject in commits[:12]:
        print("  - %s" % subject[:100])
    if dry:
        if note is not None:
            print("")
            print(note)
        return 0
    ledger.atomic_write(root, version_path, (version + "\n").encode("utf-8"))
    print("wrote   VERSION")
    if note is not None:
        ledger.atomic_write(root, note_path, note.encode("utf-8"), makedirs=True)
        print("wrote   changes/%s.md" % version)
    else:
        print("keep    changes/%s.md (already written)" % version)
    return 0

if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
