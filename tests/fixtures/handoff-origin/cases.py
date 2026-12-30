#!/usr/bin/env python3
"""Projects with a handoff, and whether it came with the project: one table for `tracked` in
handoff_engine.py and `cameWithRepository` in handoff-model.ts. `cases.py <empty folder>` builds them
and prints JSON. A case may set `env`; no case may make the file `ran`, which only a program that a
project names would do. Python 3.6 floor."""
import json
import os
import shutil
import subprocess
import sys

JOB = os.path.join(".pi", "workforce", "jobs", "handoff-1")
ITEMS = {"version": 1, "items": [{"id": "row", "title": "A row", "kind": "open", "ask": "Do it",
                                  "done_when": "done"}]}


def build(top):
    top = os.path.realpath(top)
    ran, cases = os.path.join(top, "ran"), []
    env = dict((k, v) for k, v in os.environ.items() if not k.startswith("GIT_"))
    env.update(HOME=os.path.join(top, "home"), GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="t",
               GIT_AUTHOR_EMAIL="t@example.com", GIT_COMMITTER_NAME="t",
               GIT_COMMITTER_EMAIL="t@example.com")
    os.mkdir(env["HOME"])

    def git(at, *args):
        proc = subprocess.Popen(["git", "-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main"]
                                + list(args), cwd=at, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        out, err = proc.communicate()
        if proc.returncode:
            raise RuntimeError("git %s: %s" % (" ".join(args), err.decode("utf-8", "replace")))
        return out.decode("utf-8", "replace").strip()

    def put(path, text, mode=None):
        if not os.path.isdir(os.path.dirname(path)):
            os.makedirs(os.path.dirname(path))
        with open(path, "w") as handle:
            handle.write(text)
        if mode:
            os.chmod(path, mode)

    def handoff(project, folder=JOB):
        put(os.path.join(project, folder, "JOB.md"), "goal: g\nsession: old\nhandoff: open\n")
        put(os.path.join(project, folder, "items.json"), json.dumps(ITEMS))

    def commit(project, *paths):
        git(project, "init", "-q")
        git(project, "add", "-f", *(paths or ["-A"]))
        git(project, "commit", "-qm", "i")

    def case(name, came, project=None, folder=JOB, **env):
        project = os.path.join(top, project or name)
        cases.append({"name": name, "came": came, "project": project,
                      "folder": os.path.join(project, folder), "env": env})
        return project

    def came(name, *paths, **more):
        project = case(name, True, **more)
        handoff(project)
        commit(project, *paths)
        return project

    def here(name, **more):
        project = case(name, False, **more)
        put(os.path.join(project, "keep", "k"), "k")
        return project

    def bare(folder):
        for name in ("objects", "refs"):
            put(os.path.join(folder, name, "k"), "")
        put(os.path.join(folder, "HEAD"), "ref: refs/heads/main\n")
        put(os.path.join(folder, "config"), "[core]\n\tbare = false\n\tworktree = .\n"
            "\tfsmonitor = \"touch '%s'; false\"\n" % ran)

    # Came with the project, or nobody can tell.
    came("tracked")
    came("only JOB.md tracked", os.path.join(JOB, "JOB.md"))
    came("only items.json tracked", os.path.join(JOB, "items.json"))
    project = case("only an attachment tracked", True)
    put(os.path.join(project, JOB, "from-old", "run.sh"), "x")
    commit(project)
    handoff(project)
    for name in ("GIT_LITERAL_PATHSPECS=1", "GIT_ICASE_PATHSPECS=1", "GIT_NAMESPACE=x",
                 "GIT_DIR=/nowhere", "GIT_WORK_TREE=/", "GIT_COMMON_DIR=/nowhere",
                 "GIT_INDEX_FILE=/nowhere", "GIT_OBJECT_DIRECTORY=/nowhere", "GIT_CEILING_DIRECTORIES=/"):
        key, value = name.split("=")
        case("tracked, with " + name, True, project="tracked", **{key: value})
    case("tracked, no git program", True, project="tracked", PATH=os.path.join(top, "home"))
    project = case("tracked in a subfolder", True, project="mono/packages/app")
    handoff(project)
    commit(os.path.join(top, "mono"))
    for name in (" blank", "\nline"):
        project = case("tracked, in a project folder named %r" % name, True, project="above" + name.strip() + "/" + name)
        handoff(project)
        commit(os.path.dirname(project), os.path.join(project, JOB, "JOB.md"))  # one line, the first
    project = came("tracked but ignored")
    put(os.path.join(project, ".gitignore"), ".pi/\n")
    for flag in ("skip-worktree", "assume-unchanged"):
        git(came(flag), "update-index", "--" + flag, JOB + "/JOB.md", JOB + "/items.json")
    project = case("tracked in another case", True)
    put(os.path.join(project, JOB, "job.md"), "handoff: open\n")
    commit(project)
    handoff(project)
    git(os.path.join(came("a repository in the handoff"), JOB), "init", "-q")
    put(os.path.join(came("a .git file to nowhere"), JOB, ".git"), "gitdir: /nowhere\n")
    for at in (".pi", ".pi/workforce", ".pi/workforce/jobs", JOB):
        project = case("a bare repository at " + at, True, project="bare " + at.replace("/", " "))
        handoff(project)
        bare(os.path.join(project, at))
        commit(project)
    put(os.path.join(came("broken index"), ".git", "index"), "junk")
    case("a .git that is no repository", True)
    handoff(cases[-1]["project"])
    os.mkdir(os.path.join(cases[-1]["project"], ".git"))
    project = case("the folder is a link", True)
    handoff(project, "payload")
    os.makedirs(os.path.dirname(os.path.join(project, JOB)))
    os.symlink("../../../payload", os.path.join(project, JOB))
    commit(project)
    project = case(".pi is a link", True)
    handoff(project)
    os.rename(os.path.join(project, ".pi"), os.path.join(project, "dot"))
    os.symlink("dot", os.path.join(project, ".pi"))
    commit(project)
    for at in (".pi", ".pi/workforce", ".pi/workforce/jobs", JOB):
        project = case("no repository, a link at " + at, True, project="no git " + at.replace("/", " "))
        handoff(project)
        os.rename(os.path.join(project, at), os.path.join(project, "moved"))
        os.symlink(os.path.join(project, "moved"), os.path.join(project, at))
    project = case("the files are links", True)
    for name in ("JOB.md", "items.json"):
        put(os.path.join(project, name), "handoff: open\n")
        os.makedirs(os.path.join(project, JOB), exist_ok=True)
        os.symlink("../../../../" + name, os.path.join(project, JOB, name))
    commit(project)
    project = case(".pi is a submodule", True)
    handoff(os.path.join(top, "whole"))
    os.rename(os.path.join(top, "whole", ".pi"), os.path.join(top, "dot-pi"))
    commit(os.path.join(top, "dot-pi"))
    os.makedirs(project)
    git(project, "init", "-q")
    git(project, "submodule", "-q", "add", os.path.join(top, "dot-pi"), ".pi")

    def sparse(name):
        project = case(name, True)
        handoff(project)
        put(os.path.join(project, "keep", "k"), "k")
        commit(project)
        git(project, "sparse-checkout", "set", "--cone", "--sparse-index", "keep")
        handoff(project)
        return project

    def no_tree(project):
        tree = git(project, "rev-parse", "HEAD:.pi")
        os.remove(os.path.join(project, ".git", "objects", tree[:2], tree[2:]))

    sparse("tracked outside a sparse checkout")
    no_tree(sparse("sparse index, tree gone"))
    project = sparse("sparse index, tree gone, a remote that promises it")
    no_tree(project)
    for key, value in (("core.repositoryformatversion", "1"), ("extensions.partialclone", "origin"),
                       ("remote.origin.promisor", "true"), ("remote.origin.url", top + "/nowhere"),
                       ("remote.origin.uploadpack", "touch '%s'; false" % ran)):
        git(project, "config", key, value)
    project = came("settings that name programs")
    script = os.path.join(top, "program")
    put(script, "#!/bin/sh\ntouch '%s'\ncat\n" % ran, 0o755)
    for hook in ("post-index-change", "reference-transaction", "pre-auto-gc"):
        put(os.path.join(top, "hooks", hook), "#!/bin/sh\ntouch '%s'\n" % ran, 0o755)
    put(os.path.join(project, ".gitattributes"), "* filter=x diff=x\n")
    for key, value in (("core.hooksPath", top + "/hooks"), ("core.pager", script), ("alias.ls-files", "!" + script),
                       ("filter.x.clean", script), ("filter.x.process", script), ("diff.x.textconv", script),
                       ("diff.external", script), ("core.fsmonitor", script)):
        git(project, "config", key, value)

    # Written here.
    handoff(here("no repository"))
    project = here("untracked, no commit")
    git(project, "init", "-q")
    handoff(project)
    project = here("untracked")
    commit(project)
    handoff(project)
    git(project, "worktree", "add", "-q", "-b", "tree", os.path.join(top, "a worktree"))
    handoff(here("a worktree"))
    handoff(here("a subfolder of its repository", project="untracked/packages/app"))
    project = here("ignored")
    put(os.path.join(project, ".gitignore"), ".pi/\n")
    commit(project)
    handoff(project)
    project = here("only the .gitignore of the jobs tracked")
    put(os.path.join(project, os.path.dirname(JOB), ".gitignore"), "*\n")
    commit(project)
    handoff(project)
    project = here("a : and a [x] in the path", project="co:lon/a [x]")
    commit(project)
    handoff(project)
    for name in ("blank ", "line\n", "lines\n\n"):
        came("tracked, at a root named %r" % name, project="came " + name)
        project = here("at a root named %r" % name, project=name)
        commit(project)
        handoff(project)
    project = here("its .git elsewhere")
    git(project, "init", "-q", "--separate-git-dir", os.path.join(top, "elsewhere.git"))
    handoff(project)
    os.symlink("untracked", os.path.join(top, "link"))
    here("the project through a link", project="link")
    os.symlink("no repository", os.path.join(top, "plain link"))
    here("no repository, the project through a link", project="plain link")
    os.makedirs(os.path.join(top, "super"))
    git(os.path.join(top, "super"), "init", "-q")
    git(os.path.join(top, "super"), "submodule", "-q", "add", os.path.join(top, "ignored"), "mod")
    handoff(here("a submodule", project="super/mod"))
    project = here("a sparse checkout")
    put(os.path.join(project, "other", "o"), "o")
    commit(project)
    git(project, "sparse-checkout", "set", "--cone", "--sparse-index", "keep")
    handoff(project)
    git(project, "config", "uploadpack.allowFilter", "true")
    for kind in ("blob:none", "tree:0"):
        name = "a partial clone, " + kind
        git(top, "clone", "-q", "--sparse", "--filter=" + kind, "file://" + project, name)
        handoff(here(name))
    real = shutil.which("git")
    put(os.path.join(top, "talks", "git"), "#!/bin/sh\necho 'warning: old setting' >&2\n"
        "echo 'hint: error: is only a word here' >&2\nexec '%s' \"$@\"\n" % real, 0o755)
    path = os.path.join(top, "talks") + os.pathsep + os.environ["PATH"]
    case("git prints a warning and a hint", False, project="untracked", PATH=path)
    case("git prints a warning and a hint, tracked", True, project="tracked", PATH=path)
    if os.path.exists(ran):
        os.remove(ran)
    return {"ran": ran, "cases": cases}


if __name__ == "__main__":
    print(json.dumps(build(sys.argv[1])))
