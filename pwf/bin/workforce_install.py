#!/usr/bin/env python3
"""Ownership-checked Pi Workforce project installer (Python 3.6+ stdlib)."""
from __future__ import print_function

import argparse
import hashlib
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

PAYLOAD = Path(__file__).resolve().parents[1]
CHECKOUT_ROOT = (PAYLOAD.parent
                 if PAYLOAD.name == "pwf" and (PAYLOAD.parent / "manifest.txt").is_file()
                 and (PAYLOAD.parent / "pwf" / "bin").is_dir()
                 else None)
# In a checkout ROOT is the repository root (`VERSION`, `manifest.txt`, `pwf/`).
# Installed, the package root itself carries `VERSION`, `manifest.txt`, `platform.md`,
# `provenance.md`, `data/`, `references/`, `audit/`, and `bin/`.
ROOT = CHECKOUT_ROOT if CHECKOUT_ROOT is not None else PAYLOAD
if str(PAYLOAD) not in sys.path:
    sys.path.insert(0, str(PAYLOAD))
from audit import agent_dir, LinkedFolder, refuse_linked_folders
MANIFEST = ROOT / "manifest.txt"
OWNERSHIP = Path(".pi") / "workforce" / "installed.tsv"
USER_OWNERSHIP = Path("workforce") / "installed.tsv"


def ownership_relative(user=False):
    return USER_OWNERSHIP if user else OWNERSHIP


def user_agent_root():
    return Path(agent_dir())


class InstallError(RuntimeError):
    pass


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(65536), b""):
            value.update(block)
    return value.hexdigest()


def _manifest_rows(text):
    rows = []
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        fields = line.split("\t")
        if len(fields) != 2:
            raise InstallError("manifest.txt:%d: expected source<TAB>mode" % number)
        source, mode = fields
        path = Path(source)
        if path.is_absolute() or ".." in path.parts:
            raise InstallError("manifest.txt:%d: unsafe source path" % number)
        try:
            parsed_mode = int(mode, 8)
        except ValueError:
            raise InstallError("manifest.txt:%d: invalid mode" % number)
        if parsed_mode & ~0o777:
            raise InstallError("manifest.txt:%d: special mode bits are forbidden" % number)
        rows.append((source, parsed_mode))
    return rows


def read_manifest():
    if MANIFEST.is_file():
        return _manifest_rows(MANIFEST.read_text(encoding="utf-8"))
    # Installed copies carry installed.tsv; use it when an older install has no manifest.
    ownership = PAYLOAD / "installed.tsv"
    if ownership.is_file():
        rows = parse_ownership_file(ownership)
        return sorted(((row["source"], row["mode"]) for row in rows.values()),
                      key=lambda item: item[0])
    raise InstallError("manifest.txt is missing: %s" % MANIFEST)


def target_for(project, source, user=False):
    path = Path(source)
    prefix = Path() if user else Path(".pi")
    if path == Path("bin/pwf"):
        target = prefix / "workforce" / "bin" / "pwf"
    elif path == Path("VERSION"):
        target = prefix / "workforce" / "VERSION"
    elif path == Path("manifest.txt"):
        target = prefix / "workforce" / "manifest.txt"
    elif path.parts[:2] == ("pwf", "plugin"):
        relative = Path(*path.parts[2:])
        target = prefix / "extensions" / "workforce" / relative
    elif path.parts[:2] == ("pwf", "skills"):
        target = prefix / "skills" / Path(*path.parts[2:])
    elif path.parts[:2] == ("pwf", "commands"):
        target = (Path("prompts") if user else prefix / "prompts") / Path(*path.parts[2:])
    elif path.parts[:2] == ("pwf", "agents"):
        if user:
            target = Path("workforce") / "agents" / Path(*path.parts[2:])
        else:
            target = prefix / "agents" / Path(*path.parts[2:])
    elif path.parts and path.parts[0] == "pwf":
        target = prefix / "workforce" / Path(*path.parts[1:])
    else:
        raise InstallError("unsupported payload source: %s" % source)
    absolute = project / target
    if project not in absolute.parents:
        raise InstallError("target escapes project: %s" % source)
    return target


def parse_ownership_file(path):
    path = Path(path)
    if path.is_symlink() or not path.is_file():
        raise InstallError("ownership file is not a regular file: %s" % path)
    rows = {}
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, ValueError) as error:
        raise InstallError("ownership file cannot be read: %s (%s)" % (path, error))
    for number, raw in enumerate(text.splitlines(), 1):
        if not raw or raw.startswith("#"):
            continue
        fields = raw.split("\t")
        if len(fields) != 4 or not re.match(r"[0-7]{1,4}\Z", fields[3]):
            raise InstallError("%s:%d: malformed ownership row" % (path, number))
        target, source, expected, mode = fields
        target_path = Path(target)
        if target_path.is_absolute() or ".." in target_path.parts:
            raise InstallError("%s:%d: unsafe target" % (path, number))
        rows[target] = {"source": source, "sha256": expected, "mode": int(mode, 8)}
    return rows


def parse_ownership(project, user=False):
    path = project / ownership_relative(user)
    if not path.exists():
        return {}
    return parse_ownership_file(path)


def installed_install_root():
    """The directory installed ownership targets are relative to."""
    ownership = PAYLOAD / "installed.tsv"
    if ownership.is_file():
        rows = parse_ownership_file(ownership)
        for target in rows:
            if target.startswith(".pi/"):
                return PAYLOAD.parent.parent
        return PAYLOAD.parent
    return PAYLOAD.parent.parent if PAYLOAD.parent.name == ".pi" else PAYLOAD.parent


def payload_file(source):
    """Path of one manifest source file in this checkout or this installed copy."""
    if CHECKOUT_ROOT is not None:
        return CHECKOUT_ROOT / source
    ownership = PAYLOAD / "installed.tsv"
    if ownership.is_file():
        rows = parse_ownership_file(ownership)
        for target, row in rows.items():
            if row["source"] == source:
                return installed_install_root() / target
    path = Path(source)
    if path.parts and path.parts[0] == "pwf":
        return PAYLOAD / Path(*path.parts[1:])
    return PAYLOAD / path


def payload_user_install_root():
    """Agent root when the running payload is a user install, else None.

    A project install carries the same `installed.tsv` beside the payload, but its
    targets start with `.pi/`; user-install targets are relative to the agent root.
    """
    ownership = PAYLOAD / "installed.tsv"
    if not ownership.is_file():
        return None
    try:
        rows = parse_ownership_file(ownership)
    except InstallError:
        return None
    for target in rows:
        if target == ".pi" or target.startswith(".pi/"):
            return None
    return installed_install_root()


def user_install_root():
    """Existing user install this running pwf belongs to, else None."""
    payload_root = payload_user_install_root()
    if payload_root is not None and (payload_root / USER_OWNERSHIP).exists():
        return payload_root
    agent_root = user_agent_root()
    if (agent_root / USER_OWNERSHIP).exists():
        return agent_root
    return None


def active_install(project):
    """(root, user, kind) for the install in use: project, user, or checkout."""
    project = Path(project)
    if (project / ownership_relative(False)).exists():
        return project, False, "project"
    agent_root = user_install_root()
    if agent_root is not None:
        return agent_root, True, "user"
    return None, False, "checkout"


def verify_failures(project, user=False):
    """Problems for one install without printing; empty when it verifies."""
    project = Path(project).resolve()
    rows = parse_ownership(project, user)
    if not rows:
        return ["no installed payload: %s" % (project / ownership_relative(user))]
    failures = []
    for target, row in sorted(rows.items()):
        path = project / target
        if path.is_symlink() or not path.is_file():
            failures.append("%s: missing or not regular" % target)
            continue
        actual = digest(path)
        if actual != row["sha256"]:
            failures.append("%s: sha256 differs" % target)
        actual_mode = stat.S_IMODE(path.stat().st_mode)
        if actual_mode != row["mode"]:
            failures.append("%s: mode %04o expected %04o" % (target, actual_mode, row["mode"]))
    failures.extend(verify_ts_imports(project, rows))
    return failures


def atomic_write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".%s." % path.name, dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, str(path))
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def write_ownership(project, rows, user=False):
    lines = ["# version=1; target<TAB>source<TAB>sha256<TAB>mode"]
    for target in sorted(rows):
        row = rows[target]
        lines.append("%s\t%s\t%s\t%04o" % (target, row["source"], row["sha256"], row["mode"]))
    atomic_write(project / ownership_relative(user), "\n".join(lines) + "\n")


def refuse_links(project, targets, user):
    """No folder of a project may be a link on the way to a target. A personal install may have them."""
    if user:
        return
    try:
        refuse_linked_folders(project, *[project / target for target in targets])
    except LinkedFolder as error:
        raise InstallError(str(error))


def guarded_target(project, target, owned):
    absolute = project / target
    if absolute.is_symlink():
        raise InstallError("refusing symlink target: %s" % absolute)
    if not absolute.exists():
        return
    if not absolute.is_file():
        raise InstallError("target is not a regular file: %s" % absolute)
    previous = owned.get(target)
    if previous is None:
        raise InstallError("unowned file would be overwritten: %s" % absolute)
    actual = digest(absolute)
    if actual != previous["sha256"]:
        raise InstallError("hand-edited file would be overwritten: %s" % absolute)


# Up to 1.2 /workforce read its procedure from the prompt owf.md; now workforce.md holds it.
WORKFORCE_PROMPT = "pwf/commands/workforce.md"
OLD_PROMPT = "pwf/commands/owf.md"


def user_may_edit(source):
    """An edited copy of this file is kept by an install, not refused."""
    return source.startswith("pwf/agents/") or source == WORKFORCE_PROMPT


def old_prompt_kept(project, owned, user=False):
    """(target, why, still ours) of an owf.md that must stay after an upgrade, or None."""
    target = str(target_for(project, OLD_PROMPT, user))
    path, previous = project / target, owned.get(target)
    if previous is None or path.is_symlink() or not path.is_file():
        return None
    if digest(path) != previous["sha256"]:
        return target, "your edited copy; /workforce no longer reads it", False
    reader = target_for(project, WORKFORCE_PROMPT, user)
    row = owned.get(str(reader))
    if (project / reader).is_file() and (row is None or digest(project / reader) != row["sha256"]) \
            and b"owf.md" in (project / reader).read_bytes():
        return target, "your own %s reads it" % reader, True
    return None


def install(project, user=False, dry_run=False):
    project = project.resolve()
    project.mkdir(parents=True, exist_ok=True)
    owned = parse_ownership(project, user)
    desired = {}
    kept = set()
    sources = {}
    # An installed copy hands on only what it was given: an edited file would count as ours over there.
    given = {} if CHECKOUT_ROOT is not None else {
        row["source"]: row["sha256"] for row in parse_ownership_file(PAYLOAD / "installed.tsv").values()}
    # Check the whole set before writing any payload file.
    refuse_links(project, [ownership_relative(user)] + [target_for(project, source, user) for source, _mode in read_manifest()]
                 + [target for target in owned if (project / target).exists()], user)
    for source, mode in read_manifest():
        source_path = sources[source] = payload_file(source)
        there = source_path.is_file() and not source_path.is_symlink()
        if CHECKOUT_ROOT is None and (not there or digest(source_path) != given.get(source)):
            # An agent that this project has of its own was never installed here: only its name is known.
            raise InstallError("this installed copy %s %s, and an install hands on only the original. "
                               "Install from a checkout or with the one-line installer" % (
                                   "does not have" if source in given and not os.path.lexists(str(source_path)) else "has its own",
                                   source_path if source in given else source.replace("pwf/", "", 1)))
        if not there:
            raise InstallError("payload is missing or not a regular file: %s" % source_path)
        target = str(target_for(project, source, user))
        if user_may_edit(source):
            absolute = project / target
            if absolute.is_symlink() or (absolute.exists() and not absolute.is_file()):
                print("kept %s (symlink or non-regular target)" % target)
                kept.add(target)
                continue
            previous = owned.get(target)
            if absolute.exists() and (previous is None or digest(absolute) != previous["sha256"]):
                print("kept %s (your own %s or edited copy; delete it and install again for ours)" % (
                    target, "agent" if source.startswith("pwf/agents/") else "file"))
                kept.add(target)
                continue
        guarded_target(project, target, owned)
        desired[target] = {"source": source, "sha256": digest(source_path), "mode": mode}
    old_prompt = old_prompt_kept(project, owned, user)
    if old_prompt is not None:
        print("kept %s (%s)" % old_prompt[:2])
        kept.add(old_prompt[0])
    # Retirement is preflighted too: a late hand-edit error must not leave a
    # partially installed new payload before the command reports failure.
    for target, previous in owned.items():
        if target in desired or target in kept:
            continue
        absolute = project / target
        if absolute.is_symlink():
            raise InstallError("refusing symlink during retirement: %s" % absolute)
        if absolute.exists() and (not absolute.is_file() or digest(absolute) != previous["sha256"]):
            raise InstallError("removed payload has hand edits; refusing retirement: %s" % absolute)

    if dry_run:
        for target in sorted(desired):
            print("would install %s" % target)
        for target in sorted(owned):
            if target not in desired and target not in kept:
                print("would retire %s" % target)
        print("dry-run: no files written")
        return 0
    for target in sorted(desired):
        row = desired[target]
        source_path = sources[row["source"]]
        destination = project / target
        destination.parent.mkdir(parents=True, exist_ok=True)
        # Payload is copied through a same-directory temporary file and rename.
        fd, temporary = tempfile.mkstemp(prefix=".%s." % destination.name, dir=str(destination.parent))
        try:
            with os.fdopen(fd, "wb") as output, source_path.open("rb") as source:
                for block in iter(lambda: source.read(65536), b""):
                    output.write(block)
                output.flush()
                os.fsync(output.fileno())
            os.chmod(temporary, row["mode"])
            os.replace(temporary, str(destination))
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        if digest(destination) != row["sha256"]:
            raise InstallError("hash mismatch after install: %s" % destination)
        print("installed %s" % target)
    # Retire only rows that are still byte-identical to their old record.
    for target, previous in list(owned.items()):
        if target in desired or target in kept:
            continue
        absolute = project / target
        if absolute.exists() and not absolute.is_symlink() and absolute.is_file():
            if digest(absolute) != previous["sha256"]:
                raise InstallError("removed payload has hand edits; refusing retirement: %s" % absolute)
            absolute.unlink()
            print("retired %s" % target)
        elif absolute.is_symlink():
            raise InstallError("refusing symlink during retirement: %s" % absolute)
    if old_prompt is not None and old_prompt[2]:
        desired[old_prompt[0]] = owned[old_prompt[0]]
    write_ownership(project, desired, user)
    print("ownership %s (%d files)" % (ownership_relative(user), len(desired)))
    return 0


def _ts_tokens(text):
    """Tokenize enough TS/JS to find module specifiers while skipping comments."""
    tokens = []
    index = 0
    length = len(text)
    while index < length:
        char = text[index]
        nxt = text[index + 1] if index + 1 < length else ""
        if char.isspace():
            index += 1
            continue
        if char == "/" and nxt == "/":
            while index < length and text[index] != "\n":
                index += 1
            continue
        if char == "/" and nxt == "*":
            index += 2
            while index < length and not (text[index] == "*" and index + 1 < length and text[index + 1] == "/"):
                index += 1
            index += 2
            continue
        if char in ("'", '"', "`"):
            quote = char
            index += 1
            value = []
            while index < length:
                current = text[index]
                if current == "\\" and index + 1 < length:
                    value.append(text[index + 1])
                    index += 2
                    continue
                if current == quote:
                    index += 1
                    break
                value.append(current)
                index += 1
            kind = "template" if quote == "`" else "string"
            tokens.append((kind, "".join(value)))
            continue
        if char.isalnum() or char in "_$":
            start = index
            index += 1
            while index < length and (text[index].isalnum() or text[index] in "_$"):
                index += 1
            tokens.append(("ident", text[start:index]))
            continue
        tokens.append(("punct", char))
        index += 1
    return tokens


def relative_import_specifiers(text):
    """Return relative module specifiers used by a TS/JS source file."""
    tokens = _ts_tokens(text)
    found = []

    def add(specifier):
        if specifier.startswith("./") or specifier.startswith("../"):
            if specifier not in found:
                found.append(specifier)

    for index, token in enumerate(tokens):
        kind, value = token
        if kind != "ident":
            continue
        if value == "from":
            if index + 1 < len(tokens) and tokens[index + 1][0] == "string":
                add(tokens[index + 1][1])
        elif value in ("import", "require"):
            if index > 0 and tokens[index - 1] == ("punct", "."):
                continue
            if value == "import" and index + 1 < len(tokens) and tokens[index + 1][0] == "string":
                add(tokens[index + 1][1])
            elif (index + 2 < len(tokens) and tokens[index + 1] == ("punct", "(")
                  and tokens[index + 2][0] == "string"):
                add(tokens[index + 2][1])
    return found


def resolve_relative_import(base_dir, specifier):
    """Resolve a relative TS/JS import to an existing installed file, or None."""
    target = Path(os.path.normpath(str(base_dir / specifier)))
    candidates = [target]
    suffix = target.suffix.lower()
    if suffix in (".js", ".mjs", ".cjs", ".jsx"):
        for replacement in (".ts", ".tsx"):
            candidates.append(Path(str(target)[:-len(target.suffix)] + replacement))
    elif not suffix:
        for extension in (".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".json"):
            candidates.append(Path(str(target) + extension))
        for index_name in ("index.ts", "index.tsx", "index.js", "index.mjs", "index.cjs", "index.jsx"):
            candidates.append(target / index_name)
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def verify_ts_imports(project, rows):
    """Return failures for relative imports in installed .ts files whose target is absent."""
    root = project.resolve()
    failures = []
    for target, row in sorted(rows.items()):
        if not target.endswith(".ts"):
            continue
        path = project / target
        if path.is_symlink() or not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            failures.append("%s: unreadable TypeScript source" % target)
            continue
        for specifier in relative_import_specifiers(text):
            resolved = resolve_relative_import(path.parent, specifier)
            inside = False
            if resolved is not None:
                try:
                    resolved_path = resolved.resolve()
                    inside = root == resolved_path or root in resolved_path.parents
                except OSError:
                    inside = False
            if resolved is None or not inside:
                expected = os.path.normpath(os.path.join(str(Path(target).parent), specifier))
                failures.append("%s: missing relative import %s (expected %s)" % (
                    target, specifier, expected))
    return failures


def verify(project, quiet=False, user=False):
    project = project.resolve()
    rows = parse_ownership(project, user)
    if not rows:
        if not quiet:
            print("no installed payload: %s" % (project / ownership_relative(user)))
        return 1
    failures = verify_failures(project, user)
    if failures:
        for failure in failures:
            print("FAIL %s" % failure)
        return 1
    if not quiet:
        print("OK %d owned files" % len(rows))
    return 0


def remove_bytecode(path):
    """Python writes these beside a script of ours when it runs; they go with the script."""
    if path.suffix != ".py":
        return
    cache = path.parent / "__pycache__"
    if cache.is_symlink() or not cache.is_dir():
        return
    for item in cache.glob(path.stem + ".*.pyc"):
        item.unlink()
    if not any(cache.iterdir()):
        cache.rmdir()


def uninstall(project, user=False, dry_run=False):
    project = project.resolve()
    rows = parse_ownership(project, user)
    refuse_links(project, [target for target in list(rows) + [ownership_relative(user)] if (project / target).exists()], user)
    remaining = {}
    failures = 0
    for target, row in sorted(rows.items()):
        path = project / target
        if not path.exists() and not path.is_symlink():
            print("missing %s" % target)
            continue
        if path.is_symlink() or not path.is_file() or digest(path) != row["sha256"]:
            print("KEEP modified or unsafe %s" % target)
            remaining[target] = row
            failures += 1
            continue
        if dry_run:
            print("would remove %s" % target)
        else:
            path.unlink()
            remove_bytecode(path)
            print("removed %s" % target)
    # The user's own answers and settings are no payload: they stay for a later install.
    folder = Path("workforce" if user else ".pi/workforce")
    yours = [str(folder / name) for name in ("model-modes.json", "accepted-models.json", "approved-hooks.json")
             if (project / folder / name).is_file()]
    if yours:
        print("KEEP your own %s" % ", ".join(yours))
    if dry_run:
        print("dry-run: no files removed")
        return 0
    if remaining:
        write_ownership(project, remaining, user)
    else:
        ownership = project / ownership_relative(user)
        if ownership.exists():
            ownership.unlink()
    return 1 if failures else 0


def project_argument(parser):
    parser.add_argument("--project", nargs="?", const=".", default=".", metavar="DIR",
                        help="Project root (default: current directory)")
    parser.add_argument("--user", action="store_true", help="Install under the isolated/current PI_CODING_AGENT_DIR")


def selected_scope(args, parser):
    if args.user:
        if args.project != ".":
            parser.error("--user and --project are mutually exclusive")
        return user_agent_root(), True
    return Path(args.project), False


def install_cli(argv=None):
    parser = argparse.ArgumentParser(description="Install Pi Workforce without touching user configuration")
    project_argument(parser)
    parser.add_argument("--uninstall", action="store_true", help="Remove only unchanged owned files")
    parser.add_argument("--dry-run", action="store_true", help="Print writes and touch nothing")
    parser.add_argument("--quiet", action="store_true", help="Suppress normal success output")
    parser.add_argument("--restore-agents", action="store_true", help="Restore missing shipped agent handbooks on install")
    args = parser.parse_args(argv)
    root, user = selected_scope(args, parser)
    try:
        if args.quiet:
            import contextlib
            import io
            sink = io.StringIO()
            with contextlib.redirect_stdout(sink):
                return uninstall(root, user, args.dry_run) if args.uninstall else install(root, user, args.dry_run)
        return uninstall(root, user, args.dry_run) if args.uninstall else install(root, user, args.dry_run)
    except InstallError as error:
        print("install: %s" % error, file=sys.stderr)
        return 1


def run_audit_module(command, argv):
    translated = ["--root" if value == "--project" else value for value in argv]
    if command == "personnel":
        from audit import ledger
        return ledger.main(translated)
    if command == "checkrun":
        from audit import checkrun
        return checkrun.run(translated)
    if command == "skill-match":
        from audit import skill_match
        return skill_match.run(translated)
    if command == "passages":
        from audit import passages
        return passages.run(translated)
    if command == "ratchet":
        from audit import ratchet
        return ratchet.run(translated)
    if command == "census":
        from audit import census
        return census.main(translated)
    raise ValueError("unknown audit module: %s" % command)


def command_cli(argv=None):
    if argv is None:
        argv = sys.argv[1:]
    if argv and argv[0] == "release":
        import release_engine
        return release_engine.run(argv[1:])
    if argv and argv[0] == "handoff":
        import handoff_engine
        return handoff_engine.run(argv[1:])
    if argv and argv[0] == "memory":
        import memory_engine
        return memory_engine.run(argv[1:])
    if argv and argv[0] in {"version", "--version", "-v"}:
        print("pwf %s" % ((ROOT / "VERSION").read_text(encoding="utf-8").strip()
                          if (ROOT / "VERSION").exists() else "unknown"))
        return 0
    if argv and argv[0] == "update":
        import workforce_update
        return workforce_update.main(argv[1:])
    if argv and argv[0] in {"doctor", "flags", "jury", "hooks", "lint", "preflight", "map"}:
        import host_engine
        return host_engine.run(argv[0], argv[1:])
    if argv and argv[0] in {"personnel", "checkrun", "skill-match", "passages", "ratchet", "census"}:
        return run_audit_module(argv[0], argv[1:])
    if argv and argv[0] == "hire":
        if "--name" in argv[1:] or not any(value in argv[1:] for value in ("--root", "--project")):
            import org_engine
            return org_engine.org_cli(argv)
        translated = ["--root" if value == "--project" else value for value in argv[1:]]
        from audit import hire
        return hire.run(translated)
    if argv and argv[0] == "org":
        if any(value in ("chart", "roster") for value in argv[1:]):
            import org_engine
            return org_engine.org_cli(argv)
        translated = ["--root" if value == "--project" else value for value in argv[1:]]
        from audit import org
        return org.run(translated)
    if argv and argv[0] == "roster" and "--json" not in argv[1:]:
        translated = ["--root" if value == "--project" else value for value in argv[1:]]
        from audit import roster
        return roster.run(translated)
    if argv and argv[0] in {"roster", "org", "issues", "ledger", "checksums", "audit",
                             "conform", "companion", "stamp", "hire", "legacy", "retire"}:
        import org_engine
        return org_engine.org_cli(argv)
    if argv and argv[0] == "convert":
        import legacy_bridge
        return legacy_bridge.convert_cli(argv[1:])
    if argv and argv[0] == "bridge":
        import org_engine
        return org_engine.org_cli(["legacy"] + argv[1:])
    parser = argparse.ArgumentParser(prog="pwf", description="Pi Workforce project utility",
                                             epilog="commands: version verify install uninstall update doctor release handoff memory roster org issues ledger flags jury checksums audit conform companion ratchet stamp hire retire lint preflight hooks map personnel checkrun skill-match passages census legacy convert")
    subparsers = parser.add_subparsers(dest="command")
    for name in ["verify", "install", "uninstall"]:
        sub = subparsers.add_parser(name)
        project_argument(sub)
    args = parser.parse_args(argv)
    if not args.command:
        parser.print_help()
        return 2
    root, user = selected_scope(args, parser)
    try:
        if args.command == "verify":
            return verify(root, user=user)
        if args.command == "install":
            return install(root, user)
        return uninstall(root, user)
    except InstallError as error:
        print("pwf %s: %s" % (args.command, error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(install_cli())
