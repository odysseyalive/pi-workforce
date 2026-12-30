import os as _os, sys as _sys
_pkg = _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__)))
if _pkg not in _sys.path:
    _sys.path.insert(0, _pkg)
from audit import git_at, git_root, pwf_command as pwf_cmd, refuse_linked_folders

"""handoff: a handoff's work as data, one entry per separate thing.

The defect it prevents, measured by claude-workforce on 2026-12-24 and reproduced here: a handoff
was picked up and the list showed one line for it. The model had done the splitting, so a bullet
that bundled four jobs became one row, and every job stopped at the handoff was left out, because
the step named only two of the three sections. Splitting is now done once, by the session that
knows the work, into `items.json` beside JOB.md; picking up copies it row for row.

  pwf handoff check <folder>                 is items.json complete and well formed
  pwf handoff render <folder>                write JOB.md's three work sections from it
  pwf handoff load <folder> --asks <file>    one row per entry onto this message's checklist
  pwf handoff origin <folder>                written here, or did it come with the project

THE SHAPE is version 1, agreed with claude-workforce so a handoff reads the same in both:
`{"version": 1, "items": [...]}`, unknown fields ignored. Every entry has `id`, `title` (one line,
60 characters), `ask` (one line), `kind` and `done_when`. Kind `resume` also has `resume`, kind
`decision` also has `options`. Optional: `after` (ids), `replaces` (`[{session, issue, ask}]`,
rows already on a list) and `held` (the words with which the user told the session to wait; `render`
copies them from a row that the entry replaces, and the row loads as held).

A DECISION LOADS AS `blocked`: an open row here makes the plugin continue the turn by itself, and
nothing can continue a choice only the user can make.

NOTHING IS LEFT BEHIND UNSAID. `render` lists every row still open on the writing session's list
that no entry `replaces`, so forgetting one takes ignoring a line that names it (claude-workforce
1.121.0, `wf-handoff-items`, as are the rules on titles, circles and resume lines).

LOADING TWICE ADDS NOTHING. A loaded row carries `from`, `<folder>#<id>`, and is looked for in the
checklist and in the session's issue record, which also keeps the rows already finished.

Exit 0 done, 1 the file is not valid, 2 usage or unreadable, 3 git tracks the handoff or cannot rule
it out, so maybe no session here wrote it and the user decides, 4 no items.json or a newer version: use the skill's prose step.
Python 3.6 floor (owf/platform.md): no f-strings, no capture_output=, no text=.
"""

import glob
import json
import os
import re
import subprocess
import sys

VERSION = 1
KINDS = ("open", "resume", "decision")
ID_RX = re.compile(r"[a-z0-9][a-z0-9-]{0,39}\Z")
TITLE_MAX = 60
# What only the old session, or its account, could use. The paths and ids of both hosts, since a
# handoff can be read by either.
RESUME_BANNED = re.compile(
    r"\b(?:TaskStop|SendMessage|resumeFromRunId|runResume)\b|\ba[0-9a-f]{16}\b|\bses_\w{8,}"
    r"|/tmp/(?:claude-|opencode\b)|(?:~|\$HOME|\$\{HOME\}|/home/[^/\s]+)/"
    r"(?:\.claude|\.config/opencode|\.local/share/opencode)(?:/|\b)")
# `CARRY_ASK` in owf/plugin/asks.js: a longer row is cut there, so it is never written longer.
ROW_MAX = 200
SECTIONS = (("## Stopped at handoff", "resume"), ("## Open items", "open"),
            ("## Waiting on the user", "decision"))
USAGE = "usage: %s check|render|origin <folder> | load <folder> --asks <file> [--tracked-ok]\n" % pwf_cmd("handoff")


ANSI_RX = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]")


def screen_text(value):
    """Text of a handoff as a row may hold it: without escape sequences and control characters. A
    line break or tab becomes a space, other text stays."""
    text = re.sub(r"\r\n|[\t\n\v\f\r]", " ", ANSI_RX.sub("", value))
    return re.sub(r"[\x00-\x1f\x7f-\x9f]", "", text)


def one_line(value):
    return isinstance(value, str) and bool(screen_text(value).strip()) and "\n" not in value


def read(folder):
    """(items, None), or (None, (exit code, why))."""
    path = os.path.join(folder, "items.json")
    if not os.path.isfile(path) or os.path.islink(path):
        return None, (4, "no items.json in %s" % folder)
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (IOError, ValueError) as exc:
        return None, (1, "items.json cannot be read: %s" % exc)
    version = data.get("version") if isinstance(data, dict) else None
    if isinstance(version, int) and version > VERSION:
        return None, (4, "items.json is version %d; this install reads %d" % (version, VERSION))
    if version != VERSION or not isinstance(data.get("items"), list):
        return None, (1, "items.json needs \"version\": 1 and a list of \"items\"")
    found = problems(data["items"])
    return (None, (1, "\n".join(found))) if found else (data["items"], None)


def problems(items):
    def lower(item):
        return " ".join(str(item.get("title")).split()).lower()
    out, ids = [], [item.get("id") for item in items if isinstance(item, dict)]
    titles = [lower(item) for item in items if isinstance(item, dict)]
    for number, item in enumerate(items, 1):
        if not isinstance(item, dict):
            out.append("item %d is not an object" % number)
            continue
        name = "item %d (%s)" % (number, item.get("id") or "no id")

        def need(ok, why):
            if not ok:
                out.append("%s: %s" % (name, why))
        need(isinstance(item.get("id"), str) and ID_RX.match(item["id"]),
             "id must match [a-z0-9][a-z0-9-]{0,39}")
        need(ids.count(item.get("id")) == 1, "id is used twice")
        need(titles.count(lower(item)) == 1, "title is used twice, and the title is what a row shows")
        need(one_line(item.get("title")) and len(item["title"]) <= TITLE_MAX,
             "title must be one line of at most %d characters" % TITLE_MAX)
        need(one_line(item.get("ask")), "ask must be one line")
        need(one_line(item.get("done_when")), "done_when must be one line")
        need(item.get("kind") in KINDS, "kind must be open, resume or decision")
        if item.get("kind") == "resume":
            need(one_line(item.get("resume")),
                 "a stopped job needs resume, one line: the order or command that continues it")
            need(not RESUME_BANNED.search(str(item.get("resume"))),
                 "resume must work without the old session: no agent, task or session id, and "
                 "no scratchpad or account path")
        if item.get("kind") == "decision":
            options = item.get("options")
            need(isinstance(options, list) and len(options) > 1
                 and all(one_line(o) for o in options), "a decision needs options, two or more")
        need("held" not in item or one_line(item["held"]), "held must be one line, the user's own words")
        after = item.get("after", [])
        need(isinstance(after, list) and all(a in ids and a != item.get("id") for a in after),
             "after must list ids of other items")
        replaces = item.get("replaces", [])
        need(isinstance(replaces, list) and all(isinstance(r, dict) for r in replaces),
             "replaces must be a list of {session, issue, ask}")
    if not out and in_order(items) is None:
        out.append("after goes round in a circle")
    return out


def bundled(items):
    """The entries whose `replaces` names rows with different words. Loading one closed every row
    it named, so a single entry could close hundreds of requests nobody had looked at."""
    def words(row):
        return " ".join(str(row.get("ask")).split()).lower().rstrip(".,;:!")
    return [i for i in items if len(set(words(r) for r in i.get("replaces", []))) > 1]


def in_order(items):
    """The entries in file order, except that none comes before one it waits on. None when the
    waits go round in a circle."""
    left, done, out = list(items), set(), []
    while left:
        ready = next((i for i in left if all(a in done for a in i.get("after", []))), None)
        if ready is None:
            return None
        left.remove(ready)
        done.add(ready["id"])
        out.append(ready)
    return out


def row_text(item):
    """The row the user reads: the title, and the rest while it fits the row."""
    text = {"resume": "Resume: ", "decision": "Decide: "}.get(item["kind"], "") + item["title"]
    ask = " ".join(item["ask"].split())
    more = [ask] if ask.lower() != item["title"].strip().lower() else []
    if item["kind"] == "decision":
        more.append("(" + " / ".join(item["options"]) + ")")
    full = text + (": " + " ".join(more) if more else "")
    return full if len(full) <= ROW_MAX else text


def bullet(item):
    parts = ["- %s: %s" % (item["title"], " ".join(item["ask"].split())),
             "Done when: %s" % item["done_when"]]
    if item["kind"] == "resume":
        parts.append("Resume: %s" % " ".join(item["resume"].split()))
    if item["kind"] == "decision":
        parts.append("Options: %s" % " / ".join(item["options"]))
    if item.get("held"):
        parts.append('Held by the user, only his go starts it: "%s"' % item["held"])
    if item.get("after"):
        parts.append("After: %s" % ", ".join(item["after"]))
    return " ".join(part if part.endswith((".", "?", "!")) else part + "." for part in parts)


def render(folder, items):
    """JOB.md with its three work sections written from the entries. The headings must be there:
    the skill says never to drop one, and guessing where one belongs could overwrite prose."""
    path = os.path.join(folder, "JOB.md")
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    for heading, kind in SECTIONS:
        body = "\n".join(bullet(i) for i in in_order(items) if i["kind"] == kind) or "- none"
        rx = re.compile(r"(?ms)^%s[ \t]*$.*?(?=^## |\Z)" % re.escape(heading))
        if len(rx.findall(text)) != 1:
            raise ValueError("JOB.md needs exactly one `%s` heading" % heading)
        text = rx.sub(lambda _m: "%s\n%s\n\n" % (heading, body), text)
    write(path, text.rstrip("\n") + "\n")


def session_issues(base, session):
    """Issues for one session from either the legacy single ledger or Pi's per-issue files."""
    if not session:
        return None
    directory = os.path.join(base, "issues")
    legacy = os.path.join(directory, session + ".json")
    try:
        if os.path.isfile(legacy):
            with open(legacy, encoding="utf-8") as handle:
                return json.load(handle)["issues"]
    except (IOError, ValueError, KeyError, TypeError):
        pass
    rows = []
    found = False
    for path in sorted(glob.glob(os.path.join(directory, session + ".i*.json"))):
        try:
            with open(path, encoding="utf-8") as handle:
                data = json.load(handle)
        except (IOError, ValueError):
            continue
        if isinstance(data, dict) and data.get("id"):
            rows.append(data)
            found = True
    return rows if found else None


def writer_issues(folder):
    """The issues of the session that JOB.md names, or None without a record in this project."""
    with open(os.path.join(folder, "JOB.md"), encoding="utf-8") as handle:
        found = re.search(r"(?m)^session:[ \t]*([A-Za-z0-9_-]+)[ \t]*$", handle.read())
    return session_issues(os.path.dirname(os.path.dirname(os.path.abspath(folder))),
                          found.group(1) if found else "")


def keep_holds(folder, items):
    """Copy the user's words from every held row onto the entry that replaces it."""
    words = dict(((issue.get("id"), str(row.get("ask"))[:ROW_MAX]), row["quote"])
                 for issue in writer_issues(folder) or [] for row in issue.get("items") or []
                 if row.get("status") == "held" and row.get("quote"))
    held = [(item, words[key]) for item in items for key in
            ((r.get("issue"), str(r.get("ask"))[:ROW_MAX]) for r in item.get("replaces", [])) if key in words]
    for item, quote in held:
        item["held"] = quote
    if held:
        write(os.path.join(folder, "items.json"),
              json.dumps({"version": VERSION, "items": items}, indent=2, ensure_ascii=False) + "\n")


def uncovered(folder, items):
    """The rows still open on the writing session's list that no entry replaces, as (issue, ask),
    or None when JOB.md names no session with a record in this project."""
    issues = writer_issues(folder)
    if issues is None:
        return None
    named = set((r.get("issue"), str(r.get("ask"))[:ROW_MAX]) for i in items
                for r in i.get("replaces", []))
    closed = ("done", "answered", "dropped", "superseded", "standing")

    def held(issue):
        """The session's rows; for a user's message it never split, the message itself."""
        rows = [r for r in issue.get("items") or [] if r.get("ask") and not r.get("channel")]
        own = [r for r in rows if not r.get("fallback")]
        return own if own or issue.get("peer") or issue.get("child") else rows

    return [(issue.get("id"), row["ask"]) for issue in issues if issue.get("state") == "open"
            for row in held(issue)
            if str(row.get("status")).strip(". ").lower() not in closed
            and (issue.get("id"), row["ask"][:ROW_MAX]) not in named]


def project_of(path):
    """The project that a path in its .pi/workforce belongs to, None for a path elsewhere."""
    inside = os.path.join(os.sep, ".pi", "workforce", "")
    return (path[:path.rindex(inside)] or os.sep) if inside in path else None


def write(path, text):
    """Replace `path`. In a project no folder on the way may be a link, also not one that the shell
    went through to get to this folder: only $PWD still names it."""
    names = [os.path.abspath(path)]
    here = os.path.abspath(os.environ.get("PWD") or ".")
    if not os.path.isabs(path) and os.path.realpath(here) == os.getcwd():
        # The second is this folder itself: a `..` in the path takes a link out of the first.
        names += [os.path.abspath(os.path.join(here, name)) for name in (path, os.path.basename(path))]
    for name in names:
        project = project_of(name)
        if project:
            refuse_linked_folders(project, name)
    path = names[0]
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "x", encoding="utf-8") as handle:
        handle.write(text)
    os.replace(tmp, path)


def tracked(folder):
    """True when the handoff came with the repository: git tracks it, or nobody can tell, as with a
    link below the project, which an archive without git can bring as well
    (`cameWithRepository` in handoff-model.ts). Git is asked at the root of the project's own
    repository, nowhere below it."""
    folder = os.path.abspath(folder)
    project = project_of(folder) or os.path.dirname(os.path.dirname(folder))
    real = os.path.realpath(folder)
    root = git_root(project)
    if git_root(real) != root:
        return True
    if real != os.path.join(os.path.realpath(project), os.path.relpath(folder, project)):
        return True  # a symlink on the way
    if not root:
        return False
    git, env = git_at(root)
    for name in [name for name in env if name.startswith("GIT_")]:
        if name not in ("GIT_CEILING_DIRECTORIES", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
                        "GIT_CONFIG_NOSYSTEM"):
            del env[name]
    # Git fetches an object that is missing, and the project's settings name the program for that.
    # GIT_ALLOW_PROTOCOL stops an older git, which knows only that one (`GIT_ASKS` in the plugin).
    env.update(LC_ALL="C", GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="")
    # A disk that ignores case also reads a job.md as JOB.md.
    name = ":(literal,icase)" + os.path.relpath(real, root)
    said = []
    for args in (["rev-parse", "--show-toplevel"], ["ls-files", "--", name]):
        try:
            done = subprocess.run(git + args, env=env, stdin=subprocess.DEVNULL, timeout=5,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except (OSError, subprocess.SubprocessError):
            return True
        # Git can print an error, list nothing and still exit 0.
        if done.returncode or re.search(br"(?m)^(?:error|fatal):", done.stderr):
            return True
        said.append(os.fsdecode(done.stdout))
    return said[0] != root + "\n" or bool(said[1])  # a name can end with a blank


def link_on_the_way(folder):
    """The first link from the project down to the handoff, named from there, or None."""
    path = os.path.abspath(folder)
    at = project = project_of(path) or os.path.dirname(os.path.dirname(path))
    for name in os.path.relpath(path, project).split(os.sep):
        at = os.path.join(at, name)
        if os.path.islink(at):
            return os.path.relpath(at, project)
    return None


def origin(folder):
    """Say where a job folder comes from. A path that is none gets no answer, but an error."""
    path = os.path.abspath(folder)
    jobs, name = os.path.split(path)
    if not folder or not re.match(r"[A-Za-z0-9._-]+\Z", name) or not os.path.isdir(path) \
            or not jobs.endswith(os.path.join(os.sep, ".pi", "workforce", "jobs")):
        sys.stderr.write("pwf handoff: this is no folder in .pi/workforce/jobs with a plain name "
                         "(letters, digits, . _ -)\n")
        return 2
    if tracked(path):
        print("%s came with the project, or git cannot rule that out" % name)
        return 3
    print("%s was written here" % name)
    return 0


def loaded(asks_path, data):
    """Every `from` this session already has, on this checklist or in its issue record."""
    rows = list(data.get("items") or [])
    session = re.sub(r"\.i[0-9]+\.json\Z", "", os.path.basename(asks_path))
    issues = session_issues(os.path.dirname(os.path.dirname(os.path.abspath(asks_path))), session)
    for issue in issues or []:
        rows += issue.get("items") or []
    return set(row.get("from") for row in rows if isinstance(row, dict)), session


def load(folder, items, asks_path):
    """Put one row per entry on the checklist. Returns (rows added, rows already there)."""
    with open(asks_path, encoding="utf-8") as handle:
        data = json.load(handle)
    have, session = loaded(asks_path, data)
    name, added, there = os.path.basename(os.path.abspath(folder)), [], 0
    many = bundled(items)
    for item in in_order(items):
        source = "%s#%s" % (name, item["id"])
        if source in have:
            there += 1
            continue
        added.append({"ask": screen_text(row_text(item)), "short": screen_text(item["title"]),
                      "from": source, "status": "decision" if item["kind"] == "decision" else "open"})
        if item.get("held"):
            added[-1].update(status="held", quote=screen_text(item["held"]))
        for old in [] if item in many else item.get("replaces", []):
            supersede(data, old, session)
    data["items"] = (data.get("items") or []) + added
    if added and not data.get("title"):
        data["title"] = "Pick up " + name
    write(asks_path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    return added, there


def supersede(data, old, session):
    """Close the row an entry replaces, where it lives. The plugin writes a carried row that names
    another session back into that session's own record."""
    ask = str(old.get("ask"))[:ROW_MAX]
    theirs = old.get("session") if old.get("session") != session else None
    carried = data.setdefault("carried", [])
    for row in carried:
        if (row.get("issue"), row.get("ask"), row.get("session") or None) == \
                (old.get("issue"), ask, theirs):
            row["status"] = "superseded"
            return
    row = {"issue": old.get("issue"), "ask": ask, "status": "superseded"}
    carried.append(dict(row, session=theirs) if theirs else row)


def run(argv):
    args = [a for a in argv if a != "--tracked-ok"]
    asks = None
    if "--asks" in args[:-1]:
        at = args.index("--asks")
        asks = args[at + 1]
        del args[at:at + 2]
    if len(args) != 2 or args[0] not in ("check", "render", "load", "origin") or \
            (args[0] == "load") != bool(asks):
        sys.stderr.write(USAGE)
        return 2
    command, folder = args
    if command == "origin":
        return origin(folder)
    # Before the file is read: what is wrong with it is said in its own words.
    if command == "load" and "--tracked-ok" not in argv and tracked(folder):
        link = link_on_the_way(folder)
        sys.stderr.write("pwf handoff: %s, so it may not be from a session here. Ask the user, "
                         "and load it with --tracked-ok on their yes\n" % (
                             "%s is a link" % link if link else
                             "git tracks this handoff, or cannot rule it out"))
        return 3
    items, wrong = read(folder)
    many = [] if wrong else bundled(items)
    if many and command != "load":
        wrong = (1, "\n".join("%s: replaces names rows with different words; write one entry per "
                              "row, or name several only when they say the same" % i["id"]
                              for i in many))
    if wrong:
        sys.stderr.write("pwf handoff: %s\n" % wrong[1])
        if wrong[0] == 4:
            sys.stderr.write("pwf handoff: nothing loaded; read JOB.md and add one row per thing\n")
        return wrong[0]
    try:
        if command == "check":
            print("handoff: %d item(s): %s" % (len(items), ", ".join(
                "%d %s" % (sum(i["kind"] == k for i in items), k) for k in KINDS)))
        elif command == "render":
            keep_holds(folder, items)
            render(folder, items)
            print("handoff: JOB.md written from %d item(s)" % len(items))
            left = uncovered(folder, items)
            if left is None:
                print("handoff: open rows not compared, JOB.md names no session recorded here")
            elif left:
                print("STILL OPEN on this session's list, and no entry replaces it (add an entry "
                      "for each, or tell the user it is left out on purpose):")
                for issue, ask in left:
                    print("  %s  %s" % (issue, ask))
            else:
                print("handoff: every open row on this session's list is covered")
        else:
            added, there = load(folder, items, asks)
            print("handoff: %d row(s) added, %d already there" % (len(added), there))
            print("handoff: loaded %s" % os.path.abspath(folder))
            for row in added:
                print("  %s  %s" % (row["status"], row["ask"]))
            if many:
                print("handoff: %s: replaces names rows with different words, so those rows were "
                      "left open; they stay with the session that wrote them"
                      % ", ".join(i["id"] for i in many))
    except (IOError, OSError, ValueError) as exc:
        sys.stderr.write("pwf handoff: %s\n" % exc)
        return 2
    return 0

if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
