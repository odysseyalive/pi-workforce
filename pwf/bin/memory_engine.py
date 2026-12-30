"""pwf memory: which lines of .pi/workforce/memory.json the project already holds.

  pwf memory                        every line with its hash, "applied" or "not applied"
  pwf memory applied <hash> --file AGENTS.md --words "<quoted words>"
                                    these words of the file hold the rule: it is not sent any more
  pwf memory again <hash>...        take that back: the lines are sent again

The defect it prevents: a rule that was carried into the project went on being sent with every
request. The idea is the ledger of opencode-workforce (`owf/plugin/memory.js`), here for Pi's own
file. `.pi/workforce/carried-memory/ledger.json` holds for the sha256 of each applied line the date,
the file and the words. A line counts as applied only while the file holds the words. `memory.ts`
checks that for every request, and makes a line, its hash and the words the same way as `sent_line`;
`tests/fixtures/memory-lines.json` holds the cases for both.

Exit 0 done, 1 memory.json or the ledger is damaged, too large or cannot be written, 2 wrong
arguments, hash, file or words, 3 the record was written but could not be shown. After 1 and 2 of
`applied` and `again` nothing has changed.
Python 3.6 floor: no f-strings, no capture_output=, no text=.
"""

import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import tempfile
import time

WORKFORCE = os.path.join(".pi", "workforce")
MEMORY = os.path.join(WORKFORCE, "memory.json")
CARRIED = os.path.join(WORKFORCE, "carried-memory")
LEDGER = os.path.join(CARRIED, "ledger.json")
# Pi loads the first of these from a folder. The same list is in memory.ts. They are only ever read.
FILES = ("AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD")
LIMIT = 1024 * 1024  # bytes of every file that is read here
MIN_WORDS = 10  # characters; fewer say too little to tell one rule from another
USAGE = ("usage: pwf memory [--project DIR]\n"
         "       pwf memory applied <hash> --file AGENTS.md|<other rules file that Pi loads> --words \"<quoted words>\" [--project DIR]\n"
         "       pwf memory again <hash>... [--project DIR]\n")
UNPRINTABLE = re.compile("[ \x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+")


def sent_line(text):
    """The text as it goes into the prompt: one line without control characters."""
    return re.sub("[\ud800-\udfff]", "\ufffd", UNPRINTABLE.sub(" ", text)).strip(" ")


def digest(line):
    return hashlib.sha256(line.encode("utf-8")).hexdigest()


def read_text(root, name):
    """The text of a regular file of at most 1 MB, never through a link. A missing file is FileNotFoundError."""
    path = os.path.join(root, name)
    found = os.lstat(path)
    if not stat.S_ISREG(found.st_mode):
        raise ValueError("%s is not a regular file" % name)
    if found.st_size > LIMIT:
        raise ValueError("%s is larger than %d bytes" % (name, LIMIT))
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
        return handle.read().decode("utf-8", "replace")


def read_json(root, name):
    text = read_text(root, name)

    def refuse(word):
        raise ValueError("%s is not JSON" % word)
    try:
        return json.loads(text, parse_constant=refuse)
    except (ValueError, RecursionError) as exc:
        raise ValueError("%s: %s" % (name, exc))


def read_lines(root):
    """One entry per line of the file: the text as it is sent, or None when it is no text."""
    try:
        value = read_json(root, MEMORY)
    except FileNotFoundError:
        return []
    if isinstance(value, dict):
        value = value.get("lines")
    if not isinstance(value, list):
        raise ValueError("memory.json must be an array or {lines:[]}")
    return [sent_line(entry) if isinstance(entry, str) else None for entry in value]


def no_links(root):
    for name in (".pi", WORKFORCE, CARRIED):
        if os.path.islink(os.path.join(root, name)):
            raise ValueError("%s is a link" % name)


def rules_file(root):
    """The name of the file that Pi loads from the project's folder now, or None: a folder, a link to
    nothing and a file that cannot be read are passed over. The same as `rulesFile` in memory.ts."""
    for name in FILES:
        path = os.path.join(root, name)
        if os.path.isfile(path) and os.access(path, os.R_OK):
            return name
    return None


def read_rules(root, name):
    """Its text. It may be a link to another of these files beside it, and to nothing else."""
    folder, target = os.path.split(os.path.realpath(os.path.join(root, name)))
    if folder != os.path.realpath(root) or target not in FILES:
        raise ValueError("%s is a link to something else than a rules file beside it" % name)
    return read_text(root, target)


def check_words(root, name, words):
    """A ValueError or OSError unless Pi loads this file of the project and it holds the words."""
    loaded = rules_file(root)
    if name != loaded:
        raise ValueError("Pi loads %s from the project's folder, not %s" % (loaded or "no rules file", ascii(name)))
    if len(sent_line(words)) < MIN_WORDS:
        raise ValueError("the words are shorter than %d characters" % MIN_WORDS)
    if sent_line(words) not in sent_line(read_rules(root, name)):
        raise ValueError("%s does not hold these words" % name)


def sound(key, entry):
    return bool(re.match(r"[0-9a-f]{64}\Z", key) and isinstance(entry, dict) and
                isinstance(entry.get("date"), str) and re.match(r"[0-9]{4}-[0-9]{2}-[0-9]{2}\Z", entry["date"]) and
                isinstance(entry.get("file"), str) and entry["file"] in FILES and
                isinstance(entry.get("words"), str) and len(sent_line(entry["words"])) >= MIN_WORDS)


def read_ledger(root):
    """{sha256: {date, file, words}}. A damaged one is a ValueError, never an empty ledger."""
    try:
        os.lstat(os.path.join(root, LEDGER))
    except FileNotFoundError:
        return {}
    no_links(root)
    value = read_json(root, LEDGER)
    applied = value.get("applied") if isinstance(value, dict) else None
    if not isinstance(applied, dict) or value.get("version") is True or value.get("version") != 1 or \
            not all(sound(key, entry) for key, entry in applied.items()):
        raise ValueError("%s is damaged or from a newer version" % LEDGER)
    return applied


def change_ledger(root, hashes, entry):
    """Record the entry for each hash; None takes the hashes out."""
    no_links(root)
    folder = os.path.join(root, CARRIED)
    os.makedirs(folder, exist_ok=True)
    lock = os.open(folder, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        known = read_ledger(root)
        for key in hashes:
            if entry:
                known[key] = entry
            else:
                known.pop(key, None)
        ignore = os.path.join(folder, ".gitignore")
        if not os.path.lexists(ignore):
            with open(ignore, "x") as handle:
                handle.write("*\n")
        text = json.dumps({"version": 1, "applied": known}, indent=2, sort_keys=True) + "\n"
        if len(text) > LIMIT:
            raise ValueError("%s would be larger than %d bytes" % (LEDGER, LIMIT))
        fd, temporary = tempfile.mkstemp(prefix=".ledger.", dir=folder)
        try:
            with os.fdopen(fd, "w") as handle:
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, os.path.join(root, LEDGER))
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    finally:
        os.close(lock)
    return known


def state(root, entry):
    if not entry:
        return "not applied"
    try:
        check_words(root, entry["file"], entry["words"])
    except (OSError, ValueError):
        return "not applied (%s does not hold its words now)" % entry["file"]
    return "applied"


def show(root, lines, known, only=None):
    hashes = {digest(line) for line in lines if line}
    size = 8
    while len({key[:size] for key in hashes}) < len(hashes):
        size += 1
    for line in lines:
        if only is not None and (not line or digest(line) not in only):
            continue
        if not line:
            row = "-  %s, never sent" % ("not text" if line is None else "empty")
        else:
            row = "%s  %s  %s" % (digest(line)[:size], state(root, known.get(digest(line))), line)
        try:
            print(row)
        except UnicodeEncodeError:
            print(row.encode("ascii", "backslashreplace").decode("ascii"))


def show_written(root, lines, known, hashes):
    """The rows of a record that is written by now, so a failing output must not say otherwise."""
    try:
        show(root, lines, known, hashes)
        print(end="", flush=True)
        return 0
    except OSError as exc:
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())  # else the flush at the exit fails too
        try:
            print("pwf memory: the record was written, only the output failed: %s" % exc, file=sys.stderr)
        except OSError:
            pass
        return 3


def parse(argv):
    """(positional arguments, options), or None when they make no command."""
    args, options, rest = [], {}, list(argv)
    while rest:
        word = rest.pop(0)
        if word not in ("--project", "--file", "--words"):
            args.append(word)
        elif not rest or word in options:
            return None
        else:
            options[word] = rest.pop(0)
    where = {"--file", "--words"} & set(options)
    if args[:1] == ["applied"]:
        complete = len(args) == 2 and len(where) == 2
    else:
        complete = not where and (not args or (args[0] == "again" and len(args) > 1))
    return (args, options) if complete else None


def run(argv):
    parsed = parse(argv)
    if parsed is None:
        sys.stderr.write(USAGE)
        return 2
    args, options = parsed
    root = options.get("--project", ".")
    try:
        lines = read_lines(root)
        if args:
            known = {digest(line) for line in lines if line}
            hashes = []
            for word in args[1:]:
                found = [key for key in known if re.match(r"[0-9a-f]{8,}\Z", word) and key.startswith(word)]
                if len(found) != 1:
                    sys.stderr.write("pwf memory: %s is no hash of one rule in %s; nothing changed\n"
                                     % (ascii(word), MEMORY))
                    return 2
                hashes += found
            entry = None
            if args[0] == "applied":
                name, words = options["--file"], options["--words"]
                try:
                    check_words(root, name, words)
                except (OSError, ValueError) as exc:
                    sys.stderr.write("pwf memory: %s; nothing changed\n" % exc)
                    return 2
                entry = {"date": time.strftime("%Y-%m-%d"), "file": name, "words": sent_line(words)}
            return show_written(root, lines, change_ledger(root, hashes, entry), hashes)
        if not lines:
            print("memory: no lines in %s" % MEMORY)
        try:
            known = read_ledger(root)
        except (OSError, ValueError) as exc:
            show(root, lines, {})
            sys.stderr.write("pwf memory: %s; nothing counts as applied\n" % exc)
            return 1
        show(root, lines, known)
        return 0
    except (OSError, ValueError) as exc:
        sys.stderr.write("pwf memory: %s; nothing changed\n" % exc)
        return 1


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
