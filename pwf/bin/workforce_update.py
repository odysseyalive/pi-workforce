#!/usr/bin/env python3
"""Update an existing Pi Workforce install by re-running the published installer."""
from __future__ import print_function

import argparse
import io
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

PACKAGE_ROOT = str(Path(__file__).resolve().parents[1])
if PACKAGE_ROOT not in sys.path:
    sys.path.insert(0, PACKAGE_ROOT)
from audit import pwf_command as pwf_cmd
import workforce_install

ROOT = Path(__file__).resolve().parents[2]
VERSION_RX = re.compile(r"[0-9][0-9A-Za-z_.+-]{0,30}\Z")
DEFAULT_ARCHIVE = "https://codeload.github.com/odysseyalive/pi-workforce/tar.gz/refs/heads/main"


def has_install(project, user=False):
    root = workforce_install.user_agent_root() if user else project
    return os.path.exists(str(root / workforce_install.ownership_relative(user)))


def installed_file(scope, project, source):
    """Where an install keeps a file of the payload."""
    root = workforce_install.user_agent_root() if scope == "user" else project
    return root / workforce_install.target_for(root, source, scope == "user")


def installed_version(scope, project):
    """The version of an install, None when there is none. The file of a project can say anything,
    and be a link to a device that never ends."""
    path = installed_file(scope, project, "VERSION")
    try:
        if not path.is_file():
            return None
        with path.open("rb") as handle:
            text = handle.read(64).decode("utf-8").strip()
    except (OSError, ValueError):
        return None
    return text if VERSION_RX.match(text) else None


def is_own(scope, project):
    """Whether this updater is part of that install, also through a linked folder."""
    updater = installed_file(scope, project, "pwf/bin/workforce_update.py")
    return has_install(project, scope == "user") and os.path.realpath(str(updater)) == os.path.realpath(__file__)


def own_install(project):
    """(scope, project) of the install this updater is part of, None in a checkout. It is the copy
    that runs in Pi. The agent folder can be a project's .pi; the ownership list says which it is.
    Another copy is never taken in its place."""
    if workforce_install.CHECKOUT_ROOT is not None:
        return None
    personal = workforce_install.user_agent_root()  # A wrong folder ends the update before it starts.
    places = [("user", None)]
    if workforce_install.payload_user_install_root() is None:
        places = [("project", project), ("project", ROOT.parent)] + places
    for place in places:
        if is_own(*place):
            return place
    raise workforce_install.InstallError(
        "the copy in %s is neither the personal install in %s nor the install of the project %s. "
        "Nothing was changed. Say which copy to update: --user or --project DIR." % (
            workforce_install.PAYLOAD, personal, project))


def name_other_install(own, project):
    """One line about the copy that stays as it was: an old one of a project can stop Pi."""
    other = ("project", project) if own[0] == "user" else ("user", None)
    if not has_install(project, other[0] == "user") or is_own(*other):
        return
    command = "update --%s" % other[0]
    print("%s (version %s) was not updated. To update it: %s" % (
        "Your personal copy" if other[0] == "user" else "This project's own copy", installed_version(*other) or "unknown",
        "/workforce " + command if os.environ.get("PI_CODING_AGENT") else pwf_cmd(command)))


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


def update_one(source, project, user=False, dry_run=False):
    if user:
        print("Updating Pi Workforce (user scope)")
        args = [sys.executable, str(source / "pwf" / "bin" / "workforce_install.py"), "--user"]
    else:
        print("Updating Pi Workforce (project: %s)" % project)
        args = [sys.executable, str(source / "pwf" / "bin" / "workforce_install.py"),
                "--project", str(project)]
    if dry_run:
        args.append("--dry-run")
    return subprocess.run(args, env=os.environ.copy(), check=False).returncode


def source_manifest(source):
    rows = []
    for raw in (source / "manifest.txt").read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        name, mode = line.split("\t")
        rows.append((name, int(mode, 8)))
    return rows


def check_one(source, project, user=False):
    """Compare source bytes and modes with one existing install, writing nothing."""
    import stat
    install_root = workforce_install.user_agent_root() if user else Path(project).resolve()
    ownership = install_root / workforce_install.ownership_relative(user)
    if not ownership.exists():
        print("update: not installed at %s" % install_root)
        return 1
    fresh = (source / "VERSION").read_text(encoding="utf-8").strip()
    have = installed_version("user" if user else "project", install_root)
    print("source      %s (%s)" % (source, fresh))
    print("installed   %s (%s)" % (install_root, have or "unknown"))
    if have is not None and fresh != have:
        print("update: %s -> %s available" % (have, fresh))
        return 1
    owned = workforce_install.parse_ownership(install_root, user)
    desired = set()
    changes = []
    for name, mode in source_manifest(source):
        source_path = source / name
        if not source_path.is_file():
            print("update: source payload is missing: %s" % name, file=sys.stderr)
            return 2
        target = str(workforce_install.target_for(install_root, name, user))
        desired.add(target)
        destination = install_root / target
        previous = owned.get(target)
        if workforce_install.user_may_edit(name) and destination.exists() and (
                previous is None or workforce_install.digest(destination) != previous["sha256"]):
            continue  # The installer deliberately keeps these when they are personal or edited.
        if not destination.is_file() or destination.is_symlink():
            changes.append(target)
            continue
        if previous is None or previous["sha256"] != workforce_install.digest(source_path):
            changes.append(target)
            continue
        if workforce_install.digest(destination) != previous["sha256"]:
            changes.append(target)
            continue
        if stat.S_IMODE(destination.stat().st_mode) != mode:
            changes.append(target)
    old_prompt = workforce_install.old_prompt_kept(install_root, owned, user)
    for target in sorted(set(owned) - desired - {old_prompt and old_prompt[0]}):
        changes.append(target + " (retire)")
    if changes:
        print("update: %d file(s) would change; run `%s`"
              % (len(changes), pwf_cmd("update")))
        for target in changes[:12]:
            print("  %s" % target)
        return 1
    print("update: up to date")
    return 0


def git(source, *args):
    try:
        proc = subprocess.Popen(["git", "-C", str(source)] + list(args),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                universal_newlines=True)
        out, _ = proc.communicate(timeout=60)
    except Exception:
        return None, ""
    return proc.returncode, out or ""


def prepare_source(source, dry_run=False, local_checkout=False):
    if local_checkout:
        print("using local checkout %s (no pull)" % source)
        return 0
    code, inside = git(source, "rev-parse", "--is-inside-work-tree")
    if code != 0 or inside.strip() != "true":
        if dry_run:
            print("would skip  not a git checkout")
        return 0
    code, remotes = git(source, "remote")
    remote = (remotes or "").splitlines()[0] if (remotes or "").splitlines() else ""
    if not remote:
        print("%s   no git remote; the local tree is the source" % ("would skip" if dry_run else "skipping"))
        return 0
    if dry_run:
        print("would pull  %s (git pull --ff-only)" % remote)
        return 0
    code, status = git(source, "status", "--porcelain")
    dirty = [line for line in (status or "").splitlines() if line.strip()]
    if dirty:
        print("Workforce update: %s has %d uncommitted change(s); commit or stash them first.\n"
              "                the install was not touched." % (source, len(dirty)), file=sys.stderr)
        return 1
    print("pulling     %s" % remote)
    code, out = git(source, "pull", "--ff-only")
    for line in (out or "").splitlines():
        print("  " + line)
    if code != 0:
        print("Workforce update: git pull failed; the install was not touched", file=sys.stderr)
        return 1
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog=pwf_cmd("update"), description="Update an existing Pi Workforce install")
    parser.add_argument("--project", nargs="?", const=".", default=None, metavar="DIR")
    parser.add_argument("--user", action="store_true")
    parser.add_argument("--all", action="store_true")
    parser.add_argument("--source", metavar="DIR", help="Local checkout instead of the published archive")
    parser.add_argument("--check", action="store_true", help="Compare only; 0 current, 1 differs, 2 cannot check")
    parser.add_argument("--dry-run", action="store_true", help="Do not pull or install")
    args = parser.parse_args(argv)
    project = Path(args.project or ".").resolve()
    targets = []
    own = None
    source = None
    temporary = None
    override = args.source or os.environ.get("PI_WORKFORCE_REPO_DIR")
    try:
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
            own = own_install(project)
            if own:
                targets = [own]
            elif has_install(project, False):
                targets = [("project", project)]
            elif has_install(None, True):
                targets = [("user", None)]
            else:
                print("Workforce update: no existing install found. Install with the one-line installer first.", file=sys.stderr)
                return 1
        if override:
            source = Path(override).resolve()
            if not (source / "pwf" / "bin" / "workforce_install.py").exists() or not (source / "VERSION").exists():
                print("Workforce update: source is not a checkout: %s" % source, file=sys.stderr)
                return 2 if args.check else 1
        else:
            source, temporary = fetch_checkout()
        if args.check:
            status = 0
            for scope, target in targets:
                code = check_one(source, target, user=(scope == "user"))
                if code != 0:
                    status = code if status == 0 else max(status, code)
            return status
        code = prepare_source(source, args.dry_run,
                              local_checkout=bool(os.environ.get("PI_WORKFORCE_REPO_DIR") and not args.source))
        if code != 0:
            return code
        status = 0
        for scope, target in targets:
            code = update_one(source, target, user=(scope == "user"), dry_run=args.dry_run)
            if code != 0:
                status = code
        if own and status == 0 and not args.dry_run:
            name_other_install(own, project)
        return status
    except (Exception, SystemExit) as error:
        print("Workforce update failed: %s" % error, file=sys.stderr)
        return 2 if args.check else 1
    finally:
        if temporary:
            shutil.rmtree(str(temporary), ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
