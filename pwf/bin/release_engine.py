#!/usr/bin/env python3
import os as _os, sys as _sys
_pkg = _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__)))
if _pkg not in _sys.path:
    _sys.path.insert(0, _pkg)
from audit import LIMITED, ROOMY, git_at, git_root, ledger, pwf_command as pwf_cmd

"""pwf release - cut a version and write the note from git subjects.

Ported from opencode-workforce bin/owf cmd_release. `--review` prints the census and
writes nothing; `--bump patch|minor|major` or an explicit version writes `VERSION`
and creates `changes/<version>.md` without rewriting an existing note.

For /wrap, and only read: `--state` says where the project stands with its last release,
what a push would publish and what is in the way; `--ready` prints what the publishing
commands of wrap.md need, or why nothing may be published. `--draft DIR` takes the note,
the summary and the version lines from files. Nothing here commits, tags or pushes.
"""
import hashlib
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import tempfile

NUMBER = r"\d+\.\d+\.\d+"
BUMPS = ("patch", "minor", "major")
LIMIT = 90  # seconds for one question to git or gh


def ask(command, root, env=None):
    """(exit code, output, first line of the error). 127: no such program, 124: no answer."""
    env = dict(env or os.environ, GIT_TERMINAL_PROMPT="0", GIT_LITERAL_PATHSPECS="1",
               GH_PROMPT_DISABLED="1")
    # Files, not pipes: a helper that stays behind and holds a pipe would be waited for.
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        try:
            proc = subprocess.Popen(command, cwd=root, env=env, stdin=subprocess.DEVNULL,
                                    stdout=out, stderr=err, start_new_session=True)
        except OSError as error:
            return 127, "", str(error)
        try:
            proc.wait(timeout=LIMIT)
        except BaseException as stop:
            # Its helpers too. After a good end they stay: git keeps a login in one.
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            if not isinstance(stop, subprocess.TimeoutExpired):
                raise
            return 124, "", "no answer in %d seconds" % LIMIT
        out.seek(0)
        err.seek(0)
        lines = err.read().decode("utf-8", "replace").strip().splitlines()
        return proc.returncode, out.read().decode("utf-8", "replace"), lines[0] if lines else ""


def plain(text):
    return re.sub(r"[\x00-\x1f\x7f-\x9f]+", " ", text).strip()


def token(version):
    """The version as a word of its own: 1.2.3 is not in 11.2.3 and not in 1.2.3.4."""
    return re.compile(r"(?<![\d.])" + re.escape(version) + r"(?!\d|\.\d)")


def shape(text, version):
    """(words before the version, what stands between it and a summary) of a release's name,
    or None when the text is no name but a sentence."""
    found = re.match(r"((?:[^\s\d,:]+:? ){0,5}[^\s\d,:]*)" + re.escape(version) +
                     "(?:(:? ?[-\u2013\u2014]? )\\S.*)?$", text)
    return (found.group(1), found.group(2) or "") if found else None


def place(address):
    """Host and path of a repository's address, without a login: the same for https and for ssh."""
    scheme, _, rest = address.strip().rpartition("://")
    # A password can hold an @, and a token can stand in a query.
    rest = re.sub(r"\A[^/]*@|\?.*", "", rest) if scheme else re.sub(r"\A[^/@]*@", "", rest)
    if not scheme:
        rest = rest.replace(":", "/", 1)
    return re.sub(r"(\.git)?/*\Z", "", re.sub("//+", "/", rest)).lower()


def without_login(text):
    """An address, or a message of git that names one: git leaves a part of a password that holds an @."""
    return re.sub(r"(?<=://)[^/\s]*@|\?\S*", "", text)


def named(form, version, summary):
    before, between = form
    return before + version + (between + summary if between and summary else "")


def last_set(git, path):
    """The commit since which work counts for the next release, "" when there is none, None when git fails: the
    oldest one that gave VERSION what it holds now. A release that was taken back later, by a revert or by
    hand, does not hide the work below it."""
    found = git("log", "--format=%x00%H", "--raw", "--no-abbrev", "--no-renames", "--", path)
    if found is None:
        return None
    rows = [re.match(r"([0-9a-f]+)\s+:\S+ \S+ \S+ ([0-9a-f]+) ", entry) for entry in found.split("\0")[1:]]
    rows = [row.groups() for row in rows if row]
    return next((commit for commit, blob in reversed(rows) if blob == rows[0][1]), "")


class Project(object):
    """What git, the remote and gh say about the project at `root`. Reads only."""

    def __init__(self, root):
        self.root = os.path.realpath(root)
        self.own = git_root(self.root)
        self.stops, self.warnings = [], []
        self.index, self.silent = None, False

    def git(self, *args):
        """Output, or None when git fails."""
        if self.own is None:
            return None
        # These two start the user's own content filters, and they need room.
        command, env = git_at(self.own, ROOMY if args[0] in ("status", "update-index") else LIMITED)
        if self.index:
            env["GIT_INDEX_FILE"] = self.index
        if args[0] == "ls-remote":
            # The one question for the remote. All others go without a way to it, as `git_at` has it.
            env.pop("GIT_ALLOW_PROTOCOL")
            if "GIT_ALLOW_PROTOCOL" in os.environ:
                env["GIT_ALLOW_PROTOCOL"] = os.environ["GIT_ALLOW_PROTOCOL"]
            # An address can be a command, and the project's settings can allow that.
            command = command + ["-c", "protocol.ext.allow=never"]
        inside = ["-C", os.path.relpath(self.root, self.own)]
        code, out, self.error = ask(command + inside + list(args), self.root, env)
        return out if code == 0 else None

    def path(self, name):
        return os.path.relpath(os.path.join(self.root, name), self.own).replace(os.sep, "/")

    def before(self, older, newer):
        return self.git("merge-base", "--is-ancestor", older, newer) is not None

    def tree(self, names):
        """The tree of HEAD with these files as they are now, or None. Git adds them, so that line endings and
        filters count as in the commit that follows."""
        return self.tree_from("HEAD", [["update-index", "--add", "--"] + names])

    def tree_from(self, start, calls):
        """The tree that these calls make of the tree `start`, in an index of its own, or None."""
        with tempfile.TemporaryDirectory(prefix="pwf-index-") as folder:
            self.index = os.path.join(folder, "index")
            try:
                for args in [["read-tree", start]] + calls + [["write-tree", "--missing-ok"]]:
                    out = self.git(*args)
                    if out is None:
                        return None
            finally:
                self.index = None
        return out

    def version(self):
        """The committed version, or None with the reason in `stops`."""
        path = os.path.join(self.root, "VERSION")
        if self.own is None:
            self.stops.append("this folder is in no git repository.")
        elif self.git("rev-parse", "--git-dir") is None:
            self.silent = True
            self.stops.append("git cannot read this repository: %s" % plain(self.error))
        elif self.old_git():
            self.silent = True
            self.stops.append("git %s is too old: a release needs git 2.26 or newer." % self.old_git())
        elif os.path.islink(path):
            self.stops.append("VERSION is a link. A release writes and commits a plain file: put one with the "
                              "version in its place and commit it.")
        elif not os.path.isfile(path):
            self.stops.append("there is no VERSION file in this folder. A release keeps the version there, "
                              "N.N.N alone on a line. Create it with the version that is out now and commit "
                              "it, or publish this project in its own way.")
        else:
            with open(path, "rb") as handle:
                now = plain(handle.read().decode("utf-8", "replace"))
            head = self.git("show", "HEAD:" + self.path("VERSION"))
            why = plain(self.error)
            unread = head is None and self.git("rev-parse", "-q", "--verify", "HEAD") and \
                self.git("ls-tree", "--full-tree", "HEAD", "--", self.path("VERSION")) != ""
            other = self.other_version(head)
            if unread:
                self.stops.append("git cannot read VERSION in the last commit: %s" % why)
            elif other:
                self.stops.append(other)
            elif not re.match(NUMBER + r"\Z", now):
                self.stops.append("VERSION says %r, and a release needs N.N.N, such as 1.4.0." % now[:40])
            elif head is None:
                self.stops.append("VERSION is not committed yet. Commit it first.")
            elif head.strip() != now:
                self.stops.append(
                    "VERSION says %s and the last commit says %s: an earlier release was written and not "
                    "committed. Take that number back with: (cd %s && git restore --staged --worktree VERSION && "
                    "if git diff --quiet -- changes/%s.md; then git reset -q -- changes/%s.md; fi) "
                    "(remove that note when the release made it; git status shows other lines it changed)."
                    % (now, plain(head)[:40], shlex.quote(self.root), now, now))
            else:
                return now
        return None

    def drafts(self):
        """The folder of the draft, as git names it from here."""
        return (self.git("rev-parse", "--git-path", "pwf-wrap") or "").strip()

    def old_git(self):
        """The version of a git that lacks what step 5 of /wrap uses, else ""."""
        found = re.search(r"(\d+)\.(\d+)\S*", self.git("version") or "")
        return found.group(0) if found and (int(found.group(1)), int(found.group(2))) < (2, 26) else ""

    def other_version(self, now):
        """What to say when a hook or an amend made of the last release commit one that /wrap does not know as
        one, or "": it holds another version than `pwf release` wrote, or its name lacks the version. The
        next release would be such a commit again."""
        folder = os.path.join(self.root, self.drafts())
        tree = noted(folder, "tree")
        wrote = self.git("show", "%s:%s" % (tree, self.path("VERSION"))) if re.match(r"[0-9a-f]{40,64}\Z", tree) else None
        found = self.git("log", "-1", "--format=%H%x00%s", "--", "VERSION")
        if now is None or not wrote or not found:
            return ""
        now, wrote = plain(now), wrote.strip()
        commit, _, subject = found.strip().partition("\0")
        subject = plain(subject)
        ours = subject == noted(folder, "message") or (
            self.git("rev-parse", commit + "^") == noted(folder, "onto") + "\n"
            and self.git("diff-tree", "-r", "--name-only", commit + "^", commit, "--", "changes/%s.md" % wrote))
        if not ours or (now == wrote and token(wrote).search(subject)):
            return ""
        what = "the commit %s is called %r and holds %s in VERSION" % (commit[:7], subject[:80], now[:40])
        way = self.back(commit)
        if now != wrote:
            return ("%s, not %s: a commit hook or an amend changed it. No release can be made while a hook changes "
                    "VERSION. %s" % (what, wrote, way or self.set_back(commit)))
        if way and self.git("rev-parse", "HEAD") == commit + "\n":
            return ("%s, and `pwf release` called it %r: a commit hook or an amend changed the name, and without the "
                    "version in it /wrap does not know it as a release. %s" % (what, noted(folder, "message")[:80], way))
        if not self.elsewhere(commit):
            self.warnings.append("%s, but its name does not say so. It counts as a version set by hand: %s is never "
                                 "published. %s" % (what, now, way or self.set_back(commit)))
        return ""

    def set_back(self, commit):
        return "Set VERSION back to %s, as it was before, and commit it." % (
            plain(self.git("show", "%s^:%s" % (commit, self.path("VERSION"))) or "the version that is out now"))

    def elsewhere(self, commit):
        """True when a remote has the commit, as far as is known here, or git does not say."""
        return self.git("for-each-ref", "--contains", commit, "refs/remotes") != ""

    def at(self, *args):
        """A git command for the user to type, which means this folder wherever it is typed."""
        return " ".join(shlex.quote(word) for word in ("git", "-C", self.root) + args)

    def back(self, commit):
        """How to take the release commit back, in a sentence, or "" when it is online. A command is given only
        when it loses nothing now, and only one that git refuses as a whole when it would lose something by the
        time it is typed, which can be days later."""
        parents = (self.git("rev-list", "--parents", "-n", "1", commit) or "").split()[1:]
        if self.elsewhere(commit) or len(parents) != 1:
            return ""
        unsaved = []
        if self.git("rev-parse", "HEAD") == commit + "\n":
            names = self.written(commit)
            tree = self.tree_without(commit, names, parents[0])
            if tree is None:
                return "Git cannot say how to take the commit back: %s." % plain(self.error)
            # The third part holds only while this is the last commit. The fourth changes the files that the
            # release wrote, and stops before the first of them when one was changed since.
            command = "%s; %s" % (self.at("update-index", "-q", "--refresh"), " && ".join([
                self.at("merge-base", "--is-ancestor", "HEAD", commit),
                self.at("read-tree", "-m", "-u", commit, tree.strip()), self.at("update-ref", "HEAD", parents[0], commit)]))
            rest = "what else was in it stays, staged; when the command stops, it changed nothing: run /wrap again"
        else:
            # git revert wants nothing staged at all, and none of its own files changed.
            found = self.git("diff-tree", "-r", "-z", "--name-only", parents[0], commit) or ""
            names = [os.path.relpath(os.path.join(self.own, name), self.root) for name in found.split("\0") if name]
            if self.git("diff-index", "--cached", "--name-only", "HEAD") != "":
                unsaved = ["what is staged"]
            # It writes back what the commit took out, also over a file that is ignored by now. A name that is
            # no UTF-8 cannot be looked up here.
            gone = self.git("diff-tree", "-r", "-z", "--name-only", "--diff-filter=D", parents[0], commit) or ""
            there = [name for name in gone.split("\0") if name and ("\ufffd" in name or os.path.lexists(
                os.path.join(self.own, name))) and not self.git("ls-files", "--", os.path.relpath(
                    os.path.join(self.own, name), self.root))]
            if there:
                return ("To take the commit back, first move %s away: the commit took it out of git, and the way back "
                        "would write over it. Then run /wrap again: it gives the command."
                        % ", ".join(plain(os.path.join(self.own, name)) for name in there))
            command = self.at("revert", "--no-edit", commit)
            rest = "what else was in it goes too, and git keeps it in %s; at a conflict, git revert --abort goes back" \
                % commit[:7]
        unsaved += [plain(name) for name in names
                    if self.git("status", "--porcelain", "--untracked-files=no", "--", name) != ""]
        if unsaved:
            return ("To take the commit back, first commit or stash %s. Then run /wrap again: it gives the command."
                    % ", ".join(unsaved))
        return "To take the commit back: %s (%s)." % (command, rest)

    def written(self, commit):
        """VERSION, and the files of the release commit that are still as `pwf release` wrote them. A hook or
        an amend can have put work of the user into the others."""
        folder = os.path.join(self.root, self.drafts())
        names = [line.replace(":(literal)", "", 1) for line in noted(folder, "made").splitlines()]
        blobs = [[self.git("rev-parse", "-q", "--verify", "%s:%s" % (tree, self.path(name)))
                  for tree in (noted(folder, "tree"), commit)] for name in names]
        return ["VERSION"] + [name for name, (wrote, holds) in zip(names, blobs)
                              if name != "VERSION" and wrote and wrote == holds]

    def tree_without(self, commit, names, older):
        """The tree of the commit with these files as in the commit `older`, or None."""
        calls = []
        for name in names:
            found = self.git("ls-tree", "-z", older, "--", name)
            if found is None:
                return None
            entry = found.partition("\t")[0].split()
            calls.append(["update-index", "--add", "--cacheinfo", "%s,%s,%s" % (entry[0], entry[2], self.path(name))]
                         if entry else ["update-index", "--force-remove", "--", name])
        return self.tree_from(commit, calls)

    def tag_away(self):
        """How to make room for the tag, and lose none that the user made."""
        old = self.tag + "-old"
        while self.git("rev-parse", "-q", "--verify", "refs/tags/" + old) is not None:
            old += "-old"
        # Not git tag: with tag.gpgSign it wants a message. The empty word: only when there is no such tag yet.
        return "Give it another name with: %s && %s" % (
            self.at("update-ref", "refs/tags/" + old, "refs/tags/" + self.tag, ""), self.at("tag", "-d", self.tag))

    def follows(self):
        """Where a push goes, without asking there: self.branch, self.target, self.remote, self.address, and
        all of it as words in self.goes. False with the reason in `stops`."""
        self.branch = (self.git("symbolic-ref", "--short", "HEAD") or "").strip()
        if not self.branch:
            self.stops.append("no branch is checked out here. Switch to the branch of the release.")
            return False
        told = self.git("for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)%00"
                        "%(push:remotename)", "refs/heads/" + self.branch) or "\0\0"
        self.remote, self.target, other = told.rstrip("\n").split("\0")
        self.target = self.target.replace("refs/heads/", "", 1)
        if self.remote in ("", ".") or not self.target:
            self.remote, self.target = "origin", self.branch
        if other not in ("", ".", self.remote):
            self.stops.append("a push from %s is set to go to %s (branch.%s.pushRemote or remote.pushDefault), and "
                              "the release would go to %s. Let the branch follow the one that is meant with git "
                              "branch --set-upstream-to, or take that setting out."
                              % (self.branch, without_login(other), self.branch, without_login(self.remote)))
            return False
        address = self.git("remote", "get-url", "--push", "--all", self.remote)
        if address is None:
            self.stops.append("there is no remote `%s` to push to. Add it with git remote add, or let the "
                              "branch follow one with git branch --set-upstream-to." % without_login(self.remote))
            return False
        self.address = address.splitlines()[0]
        if {place(line) for line in address.splitlines()} != {place(self.git("remote", "get-url", self.remote) or "")}:
            self.stops.append("%s is read from one repository and pushed to another (git remote -v), so what is "
                              "online cannot be checked. Give it one address, or let the branch follow another "
                              "remote." % self.remote)
            return False
        self.goes = plain(" ".join([self.branch, self.target, self.remote, place(self.address)]))
        return True

    def where(self):
        """`follows`, and then the remote is asked: self.online holds the refs there."""
        if not self.follows():
            return False
        self.online, self.default = {}, None
        refs = self.git("ls-remote", "--symref", self.remote, "HEAD", "refs/heads/*", "refs/tags/*")
        if refs is None:
            self.stops.append("%s does not answer: %s" % (without_login(self.remote), without_login(plain(self.error))))
            return False
        for line in refs.splitlines():
            value, _, name = line.partition("\t")
            if value.startswith("ref: "):
                self.default = value[5:].replace("refs/heads/", "", 1)
            elif name.endswith("^{}"):
                self.online[name[:-3]] = value
            else:
                self.online[name] = value
        self.head = (self.git("rev-parse", "HEAD") or "").strip()
        there = self.online.get("refs/heads/" + self.target)
        if there and not self.before(there, "HEAD"):
            # A rebase leaves out what was changed in a merge commit itself. No --autostash: it forgets what was
            # staged. No stash and pop: with nothing to stash, the pop would take an older one of the user.
            merged = self.git("rev-list", "-n", "1", "--merges", "HEAD", "--not", "--remotes") != ""
            how = ["--no-rebase", "--no-edit"] if merged else ["--rebase"]
            self.stops.append("%s on %s has commits that are missing here: someone else pushed. First commit or stash "
                              "your changes, if there are any, then get them with: %s, look at them, then run /wrap "
                              "again." % (self.target, self.remote, self.at("pull", *(how + [self.remote, self.target]))))
        if self.default and self.target != self.default:
            self.warnings.append("this publishes from the branch %s. The default branch on %s is %s, and it "
                                 "will not have this release." % (self.target, self.remote, self.default))
        elif not self.default and there is None and self.online:
            self.warnings.append("%s does not say which branch is its default one." % self.remote)
        if self.target != self.branch:
            self.warnings.append("the local branch %s is pushed to %s on %s." % (self.branch, self.target, self.remote))
        if there is None and self.online:
            self.warnings.append("the branch %s is new on %s." % (self.target, self.remote))
        self.base = next((ref for ref in (there, self.online.get("refs/heads/%s" % self.default),
                                          "refs/remotes/%s/%s" % (self.remote, self.default))
                          if ref and self.git("rev-parse", "-q", "--verify", ref + "^{commit}")), None)
        return True

    def github(self):
        code, out, error = ask(["gh", "repo", "view", "--json", "nameWithOwner"], self.root)
        if code == 127:
            self.stops.append("the program gh is missing, and it creates the release: https://cli.github.com")
        elif code:
            self.stops.append("gh cannot work with this repository: %s. A missing login: gh auth login"
                              % plain(error).rstrip("."))
        else:
            name = str(self.json(out).get("nameWithOwner"))
            if not re.search("[/:]" + re.escape(name) + r"(\.git)?/?\Z", self.address, re.I):
                self.stops.append("gh would create the release in %s, and that is not where %s goes. Choose "
                                  "with: gh repo set-default" % (name, self.remote))
            else:
                return True
        return False

    @staticmethod
    def json(text):
        try:
            value = json.loads(text)
        except ValueError:
            value = None
        return value if isinstance(value, dict) else {}

    def published(self, tag=None):
        """The GitHub release of the tag, or the latest one; {} when there is none."""
        code, out, error = ask(["gh", "release", "view"] + ([tag] if tag else []) +
                               ["--json", "name,tagName,url,isDraft"], self.root)
        if code == 0:
            return self.json(out)
        if "not found" not in error:
            self.stops.append("gh cannot say whether a release is online: %s" % plain(error))
        return {}

    def forms(self, version):
        """How the last release named its commit, tag and tag message."""
        self.form = ("release ", "")
        for line in (self.git("log", "-20", "--format=%H%x00%s", "--", "VERSION") or "").splitlines():
            commit, _, subject = line.partition("\0")
            of = (self.git("show", commit + ":" + self.path("VERSION")) or "").strip()
            found = shape(subject, of) if re.match(NUMBER + r"\Z", of) else None
            if found:
                self.form = found
                break
        self.tags = [line.partition("\0")[::2] for line in (self.git(
            "for-each-ref", "--sort=-creatordate", "--format=%(refname)%00%(contents:subject)", "refs/tags") or "").splitlines()]
        self.tags = [(name[10:], said) for name, said in self.tags]
        # A tag of the version itself that is not online may be left over from a try.
        last = [(name, said) for name, said in self.tags
                if re.match("v?" + NUMBER + r"\Z", name)
                and (name.lstrip("v") != version or "refs/tags/" + name in self.online)]
        self.v = "v" if not last or last[0][0].startswith("v") else ""
        self.message = (shape(last[0][1], last[0][0].lstrip("v")) if last else None) or ("release ", "")

    def title(self, release):
        """How the GitHub release `release` is called, as a form."""
        return shape(plain(release.get("name") or ""), str(release.get("tagName")).lstrip("v")) or (self.v, "")

    def last(self, version):
        """The release commit of the version, and what is missing of it online."""
        self.unfinished, self.release, self.untested = None, {}, ""
        found = self.git("log", "-1", "--format=%H%x00%s", "--", "VERSION")
        if found is None:
            self.stops.append("git cannot say which commit set the version: %s" % plain(self.error))
        self.commit, _, subject = (found or "").strip().partition("\0")
        self.subject = plain(subject)
        self.tag = next((v + version for v in ("v", "") if "refs/tags/" + v + version in self.online), self.v + version)
        there = self.online.get("refs/tags/" + self.tag)
        ours = bool(there) and self.before(self.commit, there) and self.before(there, "HEAD")
        if ours:
            self.commit = there
            self.release = self.published(self.tag)
        if not token(version).search(subject) or \
                self.git("cat-file", "-e", "%s:%s" % (self.commit, self.path("changes/%s.md" % version))) is None:
            return  # a version that this command did not release
        if there and not ours:
            text = "the tag %s is online on another commit, so the version %s is taken." % (self.tag, version)
            pushed = self.base and self.before(self.commit, self.base)
            if self.head == self.commit and not pushed:
                way = self.back(self.commit)
                self.stops.append("%s %s" % (text, way + " Then run /wrap again and choose another version." if way else
                                             self.set_back(self.commit)))
            else:
                self.warnings.append(text if pushed else ("%s %s" % (text, self.back(self.commit))).strip())
        elif ours and self.release.get("isDraft"):
            self.stops.append("the release %s is a draft on GitHub. Publish it with: gh release edit %s --draft=false"
                              % (self.tag, self.tag))
        elif not self.release:
            self.unfinished = "the GitHub release" if ours else "the tag and the GitHub release"
            if not ours and self.published(self.tag):
                self.stops.append("GitHub has a release %s already, a draft or one whose tag is gone. Look at it with: "
                                  "gh release view %s. When nobody needs it: gh release delete %s"
                                  % (self.tag, self.tag, self.tag))
            # The object, not the name: what is looked at here is what is pushed.
            tagged = (self.git("rev-parse", "-q", "--verify", "refs/tags/" + self.tag) or "").strip()
            local = tagged and self.git("rev-parse", "-q", "--verify", tagged + "^{commit}")
            if local and not ours and local.strip() != self.commit:
                self.stops.append("the local tag %s is not on the release commit %s. %s"
                                  % (self.tag, self.commit[:7], self.tag_away()))
            elif tagged and not ours and not self.plain_tag(tagged, named(self.message, version, self.summary(version))):
                self.stops.append("the local tag %s holds words that nobody was shown. %s"
                                  % (self.tag, self.tag_away()))
            self.push = [] if ours else [(tagged and tagged + ":") + "refs/tags/" + self.tag]
            branch, tip = self.online.get("refs/heads/" + self.target), self.commit
            if not (branch and self.before(self.commit, branch)):
                # Only what the release holds, unless commits of others were merged on top of it.
                tip = self.commit if not branch or self.before(branch, self.commit) else self.head
                self.push.insert(0, "%s:refs/heads/%s" % (tip, self.target))
            self.tip = tip
            # The user saw everything up to `seen`, and the suites ran on it: more than the release commit
            # on top of it is news.
            folder = os.path.join(self.root, self.drafts())
            self.seen, goes = self.shown(folder)
            news = self.git("rev-list", self.seen + ".." + tip) if self.seen else None
            alone = news == self.commit + "\n" and self.git("rev-parse", self.commit + "^") == self.seen + "\n"
            more = self.unknown(folder) if alone else ""
            if news != "" and not alone:
                self.untested = "the suites did not run on what would go online."
            elif more:
                self.untested = ("the release commit %s holds what the release did not write: %s. %s"
                                 % (self.commit[:7], more, self.back(self.commit))).strip()
            elif goes != self.goes:
                self.untested = "the last question did not name where this goes (branch, target, remote, " \
                                "repository): %s." % self.goes

    def summary(self, version):
        """The words after the version in the name of the release commit."""
        return self.subject.partition(version + self.form[1])[2] if self.form[1] else ""

    def plain_tag(self, tagged, message):
        """True when this object of a local tag brings nothing but the commit and this message."""
        if self.git("cat-file", "-t", tagged) == "commit\n":
            return True
        head, _, words = (self.git("cat-file", "tag", tagged) or "").partition("\n\n")
        # A signature at the end, and nothing in or behind it that can be read.
        words = re.sub(r"(?m)^-----BEGIN ((?:PGP |SSH )?(?:SIGNATURE|MESSAGE|SIGNED MESSAGE))-----\n(?:Version: GnuPG.*\n)?"
                       r"(?:[A-Za-z0-9+/=]*\n)*-----END \1-----\n?\Z", "", words)
        return "\ntype commit\n" in head and words.strip() == message

    def shown(self, folder):
        """(the commit, where the push goes) that the file `head` of a draft names, or (None, "")."""
        name, _, goes = noted(folder, "head").partition(" ")
        known = re.match(r"[0-9a-f]{7,64}\Z", name) and self.git("rev-parse", "-q", "--verify", name + "^{commit}")
        return (known.strip(), goes.strip()) if known else (None, "")

    def said(self):
        """The whole message of the release commit."""
        return (self.git("cat-file", "commit", self.commit) or "").partition("\n\n")[2].strip()

    def same_words(self, said, message):
        """True for the message, also with the two kinds of lines that hooks add to every commit and that say
        nothing new: the user's own sign-off and a Change-Id."""
        user = re.match(r"(.*<.*>) \d+ \S+\n\Z", self.git("var", "GIT_COMMITTER_IDENT") or "")
        words, _, trailers = said.partition("\n\n")
        return bool(said) and words == message and all(
            re.match(r"Change-Id: I[0-9a-f]{40}\Z", line) or user and line == "Signed-off-by: " + user.group(1)
            for line in trailers.split("\n") if trailers)

    def unknown(self, folder):
        """What the release commit holds that `pwf release` did not write, or "". A hook or an amend can
        put more into it."""
        more = [] if self.same_words(self.said(), noted(folder, "message")) else ["its message"]
        wrote, have = noted(folder, "tree"), self.commit + "^{tree}"
        if not wrote or wrote + "\n" != self.git("rev-parse", have):
            for older in ([wrote] if re.match(r"[0-9a-f]{40,64}\Z", wrote) else []) + [self.commit + "^"]:
                names = self.git("diff-tree", "-r", "-z", "--name-only", "--ignore-submodules=none", older, have)
                if names:
                    more += [plain(name) for name in names.split("\0") if name]
                    break
            else:
                more.append("git does not say what")
        return ", ".join(more)

    def commits(self, span):
        """The commits of the span, each with its files, or None with the reason in `stops`."""
        found = self.git("log", "-c", "--name-only", "--ignore-submodules=none", "--format=%x00%h %s", span)
        if found is None:
            self.stops.append("git cannot list the commits %s: %s" % (span, plain(self.error)))
            return None
        return [[plain(line) for line in entry.splitlines() if line.strip()] for entry in found.split("\0")[1:]]


def noted(folder, name):
    """The text of a file of the draft, or "" when there is none."""
    try:
        with open(os.path.join(folder, name), "rb") as handle:
            return handle.read().decode("utf-8", "replace").strip()
    except OSError:
        return ""


def bumped(version, bump):
    major, minor, patch = [int(part) for part in version.split(".")]
    return {"major": "%d.0.0" % (major + 1), "minor": "%d.%d.0" % (major, minor + 1),
            "patch": "%d.%d.%d" % (major, minor, patch + 1)}[bump]


def look(root):
    # Ended from outside, it ends what it started as well.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    project = Project(root)
    version = project.version()
    if project.own is not None and not project.silent and project.where() and project.github() and version:
        project.forms(version)
        project.last(version)
    else:
        project.unfinished, project.untested = None, ""
        version = None
    return project, version


def state(root):
    """The report of --state. Exit 1 when a release cannot go on."""
    project, version = look(root)
    if version:
        report(project, version)
    for line in project.warnings:
        print("WARN     " + line)
    if project.unfinished:
        rest = int((project.git("rev-list", "--count", project.tip + ".." + project.head) or "0"))
        print("UNFINISHED  %s is committed (%s), and %s %s missing online.%s" % (
            version, project.commit[:7], project.unfinished, "is" if "tag" not in project.unfinished else "are",
            " %d later commit%s here." % (rest, " stays" if rest == 1 else "s stay") if rest else ""))
    if project.untested:
        there = project.online.get("refs/heads/" + project.target)
        # What someone else pushed and is not here yet has its STOP already.
        there = there and project.git("rev-parse", "-q", "--verify", there + "^{commit}") and there
        others = (project.commits(project.seen + ".." + there) if project.seen and there else None) or []
        print("UNTESTED    %s%s" % (project.untested, " Commits of others in it:" if others else ""))
        listed(others)
        # The user is asked about this commit, so its message stands here as it would go online.
        listed([["message of %s:" % project.commit[:7]] + [plain(line) for line in project.said().splitlines()]])
    for line in project.stops:
        print("STOP     " + line)
    return 1 if project.stops else 0


def listed(commits):
    for lines in commits:
        print("  " + "\n      ".join(lines))


def report(project, version):
    print("version  %s, commit %s %s" % (version, project.commit[:7], project.subject))
    print("push     branch %s to %s on %s" % (project.branch, project.target, project.remote))
    if project.release:
        print("online   the tag %s and the release %s" % (project.tag, project.release.get("url")))
    for bump in BUMPS:
        new = bumped(version, bump)
        tag = project.v + new
        taken = "refs/tags/" + tag in project.online or tag in [name for name, _ in project.tags]
        written = os.path.exists(os.path.join(project.root, "changes", new + ".md"))
        print("%-8s %s%s%s" % (bump, new, " is taken: there is a tag %s" % tag if taken else "",
                               ", changes/%s.md is written already" % new if written else ""))
    rows = says(project, version)
    for path, number, text in rows[:40]:
        print("says %s  %s:%s: %s" % (version, path, number, plain(text)[:160]))
    if len(rows) > 40:
        print("says %s  in %d more lines: git grep -nF %s" % (version, len(rows) - 40, version))
    base, head = project.base, project.head[:12]
    span = "%s..%s" % (base[:12] if re.match("[0-9a-f]{40}", base) else base, head) if base else head
    commits = project.commits(span)
    print("head     %s %s" % (head, project.goes))
    # The settings that leave files out of such a list are outranked here, as they are in `commits`.
    print("unpushed %s, in full: git --no-replace-objects -c log.showRoot=true -c diff.relative=false log -p -c "
          "--pretty=fuller --no-ext-diff --no-textconv --ignore-submodules=none %s"
          % ("not known" if commits is None else len(commits), span))
    listed(commits or [])


def says(project, version):
    """(file, line number, text) of the tracked lines that hold the version, without VERSION and changes/."""
    found = project.git("grep", "-n", "-z", "-I", "-F", "--no-color", "--no-column", "--no-full-name",
                        "--no-recurse-submodules", "-e", version) or ""
    rows = [line.split("\0", 2) for line in found.split("\n") if line.count("\0") >= 2]
    return [row for row in rows if token(version).search(row[2]) and
            row[0] != "VERSION" and not row[0].startswith("changes/")]


def ready(root):
    """What the publishing block of wrap.md reads, one value on a line. Exit 1: publish nothing."""
    project, version = look(root)
    if project.untested and not project.stops:
        project.stops.append(project.untested + " Nobody was shown that. Run /wrap again: it shows it and asks.")
    if not project.stops and project.unfinished:
        latest = project.published()
        summary = project.summary(version)
        values = [project.tag, project.commit, project.remote, " ".join(project.push),
                  named(project.message, version, summary), named(project.title(latest), version, summary),
                  "%s:%s" % (project.commit, project.path("changes/%s.md" % version))]
    if project.stops or not project.unfinished:
        sys.stderr.write("Nothing was tagged or pushed.\n" + "".join(
            "STOP     %s\n" % line for line in project.stops or ["no release waits to be published."]))
        return 1
    print("\n".join(values))
    return 0


def draft(root, folder, version, told=None):
    """(note, commit message, {file: new content}) from the draft, or a text that says what is wrong. Its
    files give the word on the `draft` line; `told` is the one that the user was shown."""
    project = Project(root)
    current = project.version()
    if current is None:
        return project.stops[0].rstrip(".")
    head = project.git("rev-parse", "HEAD")
    seen, goes = project.shown(folder)
    if head is None or seen != head.strip():
        return "the file head does not name the last commit here: one came in after the look. Run /wrap again"
    if not project.follows():
        return project.stops[0].rstrip(".")
    if goes != project.goes:
        return ("a push would go from here to: %s (branch, target, remote, repository). The file head must hold all of "
                "the `head` line that was shown, and it says: %s. Run /wrap again" % (project.goes, plain(goes) or "nothing"))
    project.online = {}
    project.forms(current)
    texts, word = {}, hashlib.sha256(noted(folder, "head").encode("utf-8"))
    for name in ("note.md", "summary", "lines"):
        try:
            with open(os.path.join(folder, name), "rb") as handle:
                data = handle.read()
            word.update(b"\0%d\0" % len(data) + data)
            texts[name] = data.decode("utf-8")
        except (OSError, UnicodeDecodeError) as error:
            if name == "note.md":
                return "the draft cannot be read: %s" % error
            texts[name] = ""
    word = word.hexdigest()[:12]
    if told not in (None, word):
        return ("the draft is not the one that was shown: its word is %s and not %s. Another /wrap may be at work in "
                "this folder. Run /wrap again" % (word, plain(told)))
    print("draft    " + word)
    # One line break at the end, as the hooks that tidy files want it.
    note = texts["note.md"].replace("\r\n", "\n").rstrip("\n") + "\n"
    note = re.sub(r"\A(# v?)" + NUMBER, lambda found: found.group(1) + version, note)
    if not note.strip() or "Not derivable from commit" in note:
        return "note.md is empty or still holds a placeholder"
    kept = os.path.join(project.root, "changes", version + ".md")
    if os.path.exists(kept):
        with open(kept, "rb") as handle:
            if handle.read().decode("utf-8", "replace").replace("\r\n", "\n").strip() != note.strip():
                return "changes/%s.md is written already and says something else than the draft" % version
    summary = texts["summary"].strip()
    if summary != plain(summary) or (project.form[1] and not summary):
        return "the file summary must hold one line: %s" % named(project.form, version, "<summary>")
    files = {}
    for row in texts["lines"].split("\n"):
        row = row.strip()
        if not row:
            continue
        name, _, number = row.rpartition(":")
        path = os.path.join(project.root, name)
        if [name, number] not in [found[:2] for found in says(project, current)]:
            return "%s is no tracked line that says %s" % (row, current)
        if os.path.realpath(path) != path or project.git("status", "--porcelain", "--", name) != "":
            return "%s is a link or has changes that are not committed" % name
        if name not in files:
            with open(path, "rb") as handle:
                files[name] = handle.read().split(b"\n")
        at = int(number) - 1
        files[name][at] = re.sub(token(current).pattern.encode(), version.encode(), files[name][at])
        print("line     %s: %s" % (row, plain(files[name][at].decode("utf-8", "replace"))))
    marks = project.git("ls-files", "-v", "-z", "--", "VERSION", "changes/%s.md" % version, *sorted(files))
    if marks is None:
        return "git cannot list the files of the release: %s" % plain(project.error)
    for mark, name in [(entry[0], entry[2:]) for entry in marks.split("\0") if entry]:
        if mark.islower() or mark == "S":
            return ("%s is marked so that git status hides its changes, and they would be published. Look at them "
                    "after git update-index --no-%s -- %s"
                    % (name, "skip-worktree" if mark in "sS" else "assume-unchanged", shlex.quote(name)))
    # Git status goes by size and time, and settings make it look at less than that. This reads the files.
    for name in ["VERSION"] + sorted(files):
        if project.tree([name]) != project.git("rev-parse", "HEAD^{tree}"):
            return ("%s is not as in the last commit, and git status does not say so. Look at git diff after touch %s"
                    % (name, shlex.quote(name)))
    return note, named(project.form, version, summary), files


def content(path):
    """The bytes of a file, or None when there is none."""
    if not os.path.exists(path):
        return None
    with open(path, "rb") as handle:
        return handle.read()


def put_back(root, before):
    """Give each (path, bytes or None) its old content, and say in a sentence whether that worked."""
    left = []
    for path, data in before:
        try:
            if content(path) == data:
                continue
            if data is None:
                os.unlink(path)
            else:
                ledger.atomic_write(root, path, data)
        except OSError:
            left.append(os.path.relpath(path, root))
    return "These files could not be put back: %s" % ", ".join(left) if left else "All files are as before"


def run(argv, root=None):
    root = root or os.getcwd()
    version = None
    bump = None
    dry = False
    folder = None
    report_only = None
    told = None
    args = list(argv)
    while args:
        arg = args.pop(0)
        if arg in ("--dry-run", "--review"):
            dry = True
        elif arg in ("--state", "--ready"):
            report_only = state if arg == "--state" else ready
        elif arg == "--draft":
            if not args:
                sys.stderr.write("pwf release: --draft needs a directory\n")
                return 2
            folder = args.pop(0)
        elif arg == "--shown":
            if not args:
                sys.stderr.write("pwf release: --shown needs the word on the draft line\n")
                return 2
            told = args.pop(0)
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
            if bump not in BUMPS:
                sys.stderr.write("pwf release: --bump must be patch, minor or major\n")
                return 2
        elif arg in ("-h", "--help"):
            print("usage: pwf release [<version> | --bump patch|minor|major] "
                  "[--root DIR] [--review] [--draft DIR [--shown WORD]]\n"
                  "       pwf release --state | --ready [--root DIR]\n\n"
                  "Writes VERSION and a note built from the commit subjects since the last\n"
                  "VERSION change. An existing note is not rewritten. --review prints the\n"
                  "census and the note and writes nothing. --draft takes the note (note.md), the\n"
                  "summary for the commit (summary) and the lines that state the version (lines,\n"
                  "path:number each) from DIR, stops when HEAD is not the commit in the file head\n"
                  "there, and leaves the commit message and the lists of files there. With\n"
                  "--review it prints a word for the draft; writing needs that word (--shown)\n"
                  "and stops when the draft is another one by now. --state\n"
                  "reports the last release, what is not pushed yet and what is in the way;\n"
                  "--ready prints what /wrap needs to publish. Both only read, and ask the remote\n"
                  "and gh. Nothing here commits, tags or pushes.")
            return 0
        elif arg.startswith("-"):
            sys.stderr.write("pwf release: unknown argument %r\n" % arg)
            return 2
        elif version is None:
            version = arg
        else:
            sys.stderr.write("pwf release: one version at a time; got %r and %r\n" % (version, arg))
            return 2
    if report_only:
        if version or bump or dry or folder:
            sys.stderr.write("pwf release: --state and --ready stand alone\n")
            return 2
        return report_only(root)
    if folder and not dry and told is None:
        sys.stderr.write("pwf release: --draft writes only with --shown and the word that --review printed\n")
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
    old = content(version_path).decode("utf-8", "replace")
    current = old.strip()
    # Git can refuse a file with other line ends than the checkout has.
    ends = "\r\n" if old.endswith("\r\n") else "\n"
    if not re.match(r"^\d+\.\d+\.\d+$", current):
        sys.stderr.write("pwf release: VERSION is not N.N.N: %r\n" % current)
        return 2
    if bump:
        version = bumped(current, bump)
    elif not re.match(r"^\d+\.\d+\.\d+$", version):
        sys.stderr.write("pwf release: %r is not a version (want N.N.N)\n" % version)
        return 2
    project = Project(root)
    # From the top of the repository: the folder itself can hold files that make it look like one.
    git = Project(project.own or root).git
    base = last_set(git, project.path("VERSION"))
    since = [base + "..HEAD"] if base else []
    subjects = None if base is None else git("log", "--format=%s", *since)
    commits = [line.strip() for line in (subjects or "").splitlines() if line.strip()]
    commits = [line for line in commits if not re.match("release v?" + NUMBER + "(\\Z|:| [-\u2013\u2014] )", line)]
    status = git("status", "--porcelain", "--untracked-files=normal")
    dirty = len([line for line in (status or "").splitlines() if line.strip()])
    note_path = os.path.join(root, "changes", version + ".md")
    note = None
    if not os.path.exists(note_path):
        lines = ["# " + version, "", "## What changed", ""]
        if commits:
            for subject in commits:
                lines.append("- " + subject.replace("\u2014", "-").replace("\u2013", "-"))
        else:
            lines.append("- _%s; write the change list by hand._" % (
                "Git gave no answer" if subjects is None else
                "No commit subjects between the last version and this one"))
        lines += ["", "## What it cost", "",
                  "_State any added model call, wait, or stored file. Not derivable from "
                  "commit subjects._", "", "## What was measured", "",
                  "_Name the probe or test that proves it. Not derivable from commit "
                  "subjects._", ""]
        note = "\n".join(lines)
    drafted = draft(root, folder, version, told) if folder else None
    if isinstance(drafted, str):
        sys.stderr.write("pwf release: %s. Nothing was written.\n" % drafted)
        return 2
    if drafted:
        print("commit   %s" % drafted[1])
        if note is not None:
            note = drafted[0]
    if not dry:
        targets = [os.path.join(root, name) for name in drafted[2]] if drafted else []
        targets += [version_path] + ([note_path] if note is not None else [])
        try:
            ledger.refuse_write(root, *targets)
        except OSError as exc:
            sys.stderr.write("pwf release: %s\n" % exc)
            return 2
    print("release  %s -> %s%s" % (current, version,
                                   " (review, nothing written)" if dry else ""))
    silent = "not known: git gave no answer"
    print("commits  %s" % (silent if subjects is None else "%d since the last VERSION change" % len(commits)))
    print("tree     %s" % (silent if status is None else "%d uncommitted" % dirty if dirty else "clean"))
    for subject in commits[:12]:
        print("  - %s" % subject[:100])
    if dry:
        if note is None:
            print("note     changes/%s.md is written already and is kept:" % version)
            with open(note_path, "rb") as handle:
                note = handle.read().decode("utf-8", "replace")
        print("")
        print(note)
        return 0
    written = "changes/%s.md" % version
    files = [(os.path.join(root, name), b"\n".join(drafted[2][name])) for name in sorted(drafted[2])] if drafted else []
    files.append((version_path, (version + ends).encode("utf-8")))
    if note is not None:
        files.append((note_path, note.replace("\n", ends).encode("utf-8")))
    before, notes = [], os.path.dirname(note_path)
    fresh = not os.path.isdir(notes)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))  # puts the files back too
    try:
        if drafted:
            # First the lists, so that a stop after any later write can be taken back.
            # A note that was there before is committed and never taken back.
            names = ["VERSION", written] + sorted(drafted[2])
            made = [name for name in names if name != written or note is not None]
            for name, lines in (("files", names), ("made", made)):
                with open(os.path.join(folder, name), "wb") as handle:
                    handle.write("".join(":(literal)%s\n" % line for line in lines).encode("utf-8"))
            with open(os.path.join(folder, "message"), "wb") as handle:
                handle.write((drafted[1] + "\n").encode("utf-8"))
        for path, data in files:
            before.append((path, content(path)))
            try:
                ledger.atomic_write(root, path, data, makedirs=True)
            except OSError as error:
                raise OSError("%s cannot be written: %s" % (os.path.relpath(path, root), error.strerror or error))
        if drafted:
            tree = project.tree(names)
            # A sparse checkout can leave one of them out, and then the commit that follows fails.
            if tree is None or project.git("add", "--dry-run", "-f", "--", *names) is None:
                raise OSError("git cannot add the files of the release: %s%s" % (plain(project.error), "" if tree is None else
                              " - in a sparse checkout, add their folders first with git sparse-checkout add"))
            # What --ready compares the release commit with, and the commit that it is made on.
            for name, text in (("tree", tree), ("onto", project.git("rev-parse", "HEAD") or "")):
                with open(os.path.join(folder, name), "wb") as handle:
                    handle.write(text.encode("utf-8"))
    except BaseException as error:
        said = put_back(root, before)
        if fresh and os.path.isdir(notes) and not os.listdir(notes):
            os.rmdir(notes)
        if not isinstance(error, OSError):
            raise
        sys.stderr.write("pwf release: %s. %s.\n" % (error, said))
        return 2
    print("wrote   VERSION")
    if note is not None:
        print("wrote   changes/%s.md" % version)
    else:
        print("keep    changes/%s.md (already written)" % version)
    return 0

if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
