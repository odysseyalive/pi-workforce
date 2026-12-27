#!/usr/bin/env python3
"""Update an existing Pi Workforce install by re-running the published installer."""
from __future__ import print_function

import argparse
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ARCHIVE = "https://codeload.github.com/odysseyalive/pi-workforce/tar.gz/refs/heads/main"


def agent_root():
    return Path(os.environ.get("PI_CODING_AGENT_DIR", str(Path.home() / ".pi" / "agent")))


def has_install(project, user=False):
    if user:
        return (agent_root() / "workforce" / "installed.tsv").exists()
    return (project / ".pi" / "workforce" / "installed.tsv").exists()


def fetch_checkout():
    directory = Path(tempfile.mkdtemp(prefix="pwf-update-"))
    url = os.environ.get("PI_WORKFORCE_ARCHIVE_URL", DEFAULT_ARCHIVE)
    try:
        data = urllib.request.urlopen(url, timeout=60).read()
        archive = tarfile.open(fileobj=io.BytesIO(data), mode="r:gz")
        for member in archive.getmembers():
            target = Path(member.name)
            if target.is_absolute() or ".." in target.parts:
                raise RuntimeError("unsafe path in archive: %s" % member.name)
        archive.extractall(str(directory))
        entries = [path for path in directory.iterdir() if path.is_dir()]
        if len(entries) != 1 or not (entries[0] / "manifest.txt").exists():
            raise RuntimeError("downloaded archive is not a Pi Workforce checkout")
        return entries[0], directory
    except Exception:
        shutil.rmtree(str(directory), ignore_errors=True)
        raise


def update_one(source, project, user=False):
    if user:
        print("Updating Pi Workforce (user scope)")
        args = [sys.executable, str(source / "pwf" / "bin" / "workforce_install.py"), "--user"]
    else:
        print("Updating Pi Workforce (project: %s)" % project)
        args = [sys.executable, str(source / "pwf" / "bin" / "workforce_install.py"),
                "--project", str(project)]
    return subprocess.run(args, env=os.environ.copy(), check=False).returncode


def main(argv=None):
    parser = argparse.ArgumentParser(prog="pwf update", description="Update an existing Pi Workforce install")
    parser.add_argument("--project", nargs="?", const=".", default=None, metavar="DIR")
    parser.add_argument("--user", action="store_true")
    parser.add_argument("--all", action="store_true")
    args = parser.parse_args(argv)
    project = Path(args.project or ".").resolve()
    targets = []
    if args.all:
        if has_install(project, False):
            targets.append(("project", project))
        if has_install(None, True):
            targets.append(("user", None))
        if not targets:
            print("Workforce update: no existing install found.", file=sys.stderr)
            return 1
    elif args.user:
        if not has_install(None, True):
            print("Workforce update: no personal install found. Install first.", file=sys.stderr)
            return 1
        targets = [("user", None)]
    elif args.project is not None:
        if not has_install(project, False):
            print("Workforce update: no project install found at %s. Install first." % project, file=sys.stderr)
            return 1
        targets = [("project", project)]
    else:
        if has_install(project, False):
            targets = [("project", project)]
        elif has_install(None, True):
            targets = [("user", None)]
        else:
            print("Workforce update: no existing install found. Install with the one-line installer first.", file=sys.stderr)
            return 1

    source = None
    temporary = None
    override = os.environ.get("PI_WORKFORCE_REPO_DIR")
    try:
        if override:
            source = Path(override).resolve()
            if not (source / "pwf" / "bin" / "workforce_install.py").exists():
                print("Workforce update: PI_WORKFORCE_REPO_DIR is not a checkout: %s" % source, file=sys.stderr)
                return 1
        else:
            source, temporary = fetch_checkout()
        status = 0
        for scope, target in targets:
            code = update_one(source, target, user=(scope == "user"))
            if code != 0:
                status = code
        return status
    except Exception as error:
        print("Workforce update failed: %s" % error, file=sys.stderr)
        return 1
    finally:
        if temporary:
            shutil.rmtree(str(temporary), ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
