#!/usr/bin/env python3
"""Port OpenCode Workforce skills, references, commands, helpers, and data into Pi."""
import os
import re
import shutil

SRC = os.path.expanduser("~/lab/opencode-workforce/owf")
DST = os.path.dirname(os.path.dirname(os.path.realpath(__file__))) + "/pwf"

SKILLS = [
    "app-demo", "blueprint", "build-as-you-go", "code-evaluator", "decompile",
    "handoff", "notebooklm-prep", "reconcile-memory", "records-code-map",
    "security-evaluator", "shared-artifact", "text-eval", "timezone", "ui-design",
    "working-files",
]

# The list of review gates and the texts about it. The source writes the mark of a review there, Pi Workforce
# does not (AGENTS.md, "Review gates"), so a run leaves these three as they are here.
OURS = ["bin/wf-code-eval", "commands/code-eval.md", "skills/code-evaluator/SKILL.md"]

LITERAL = [
    (".opencode/workforce/", ".pi/workforce/"),
    (".opencode/skills/", ".pi/skills/"),
    (".opencode/design/", ".pi/workforce/design/"),
    ("${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills/",
     "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills/"),
    ("${XDG_CONFIG_HOME:-$HOME/.config}/opencode/bin",
     "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin"),
    ("${XDG_CONFIG_HOME:-$HOME/.config}/opencode",
     "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"),
    ("$HOME/.config/opencode", "$HOME/.pi/agent"),
    ("~/.config/opencode", "~/.pi/agent"),
    ("~/.opencode/workforce", "~/.pi/workforce"),
    ("$HOME/.opencode/workforce", "$HOME/.pi/workforce"),
    (".opencode/", ".pi/"),
    (".opencode", ".pi"),
    ("${OWF_PROJECT_DIR:-$PWD}", "${PI_WORKFORCE_PROJECT_DIR:-$PWD}"),
    ("${OWF_PROJECT_DIR}", "${PI_WORKFORCE_PROJECT_DIR:-$PWD}"),
    ("$OWF_PROJECT_DIR", "$PI_WORKFORCE_PROJECT_DIR"),
    ("OWF_PROJECT_DIR", "PI_WORKFORCE_PROJECT_DIR"),
    ("${OPENCODE_SESSION_ID}", "${PI_WORKFORCE_SESSION_ID}"),
    ("$OPENCODE_SESSION_ID", "$PI_WORKFORCE_SESSION_ID"),
    ("OPENCODE_SESSION_ID", "PI_WORKFORCE_SESSION_ID"),
    ("opencode-workforce/decompile/", "pi-workforce/decompile/"),
    ("bin/owf", "bin/pwf"),
    ("owf/", "pwf/"),
    ("`shell`", "`bash`"),
    ("`webfetch`", "`web_fetch`"),
    ("`websearch`", "`web_search`"),
    ("`Task`", "`subagent`"),
    ("`Agent`", "`subagent`"),
    ("`Bash`", "`bash`"),
    ("`Read`", "`read`"),
    ("`Write`", "`write`"),
    ("`Edit`", "`edit`"),
    ("`Grep`", "`grep`"),
    ("`Glob`", "`glob`"),
    ("`WebFetch`", "`web_fetch`"),
    ("`WebSearch`", "`web_search`"),
    ("`AskUserQuestion`", "`question`"),
]

PATTERNS = [
    (re.compile(r"(?<![\w./-])/owf\b"), "/workforce"),
    (re.compile(r"(?<![\w./-])owf "), "pwf "),
    (re.compile(r"(?<![\w./-])owf$"), "pwf"),
    (re.compile(r"\$OWF\b"), "$PWF"),
    (re.compile(r"\bOWF="), "PWF="),
]


def rewrite(text):
    for old, new in LITERAL:
        text = text.replace(old, new)
    for rx, new in PATTERNS:
        text = rx.sub(new, text)
    return text


def copy_tree(src, dst):
    if os.path.exists(dst):
        shutil.rmtree(dst)
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store"))
    for current, _, files in os.walk(dst):
        for name in files:
            path = os.path.join(current, name)
            if name.endswith((".md", ".py", ".sh", ".html")) or os.path.basename(current) == "bin":
                with open(path, "r", encoding="utf-8") as handle:
                    text = handle.read()
                changed = rewrite(text)
                if changed != text:
                    with open(path, "w", encoding="utf-8") as handle:
                        handle.write(changed)
            if os.path.basename(current) in ("bin", "scripts") and name != "__init__.py":
                os.chmod(path, 0o755)


def main():
    ours = {}
    for name in OURS:
        with open(os.path.join(DST, name), "rb") as handle:
            ours[name] = handle.read()
    for skill in SKILLS:
        src = os.path.join(SRC, "skills", skill)
        dst = os.path.join(DST, "skills", skill)
        if not os.path.isdir(src):
            raise SystemExit("missing source skill: " + src)
        copy_tree(src, dst)
    ref_dst = os.path.join(DST, "references")
    os.makedirs(ref_dst, exist_ok=True)
    for name in sorted(os.listdir(os.path.join(SRC, "references"))):
        if not name.endswith(".md"):
            continue
        with open(os.path.join(SRC, "references", name), "r", encoding="utf-8") as handle:
            text = rewrite(handle.read())
        with open(os.path.join(ref_dst, name), "w", encoding="utf-8") as handle:
            handle.write(text)
    cmd_dst = os.path.join(DST, "commands")
    if os.path.exists(cmd_dst):
        shutil.rmtree(cmd_dst)
    os.makedirs(cmd_dst)
    for name in sorted(os.listdir(os.path.join(SRC, "commands"))):
        # The source's workforce.md only points to owf.md; here owf.md is workforce.md.
        if not name.endswith(".md") or name == "workforce.md":
            continue
        with open(os.path.join(SRC, "commands", name), "r", encoding="utf-8") as handle:
            text = rewrite(handle.read())
        with open(os.path.join(cmd_dst, "workforce.md" if name == "owf.md" else name), "w", encoding="utf-8") as handle:
            handle.write(text)
    bin_dst = os.path.join(DST, "bin")
    os.makedirs(bin_dst, exist_ok=True)
    for name in ("wf-map", "wf-memory"):
        with open(os.path.join(SRC, "bin", name), "r", encoding="utf-8") as handle:
            text = rewrite(handle.read())
        dst = os.path.join(bin_dst, name)
        with open(dst, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.chmod(dst, 0o755)
    for name in ("task-kinds.json", "thresholds.json"):
        shutil.copyfile(os.path.join(SRC, "data", name), os.path.join(DST, "data", name))
    for name in OURS:
        with open(os.path.join(DST, name), "wb") as handle:
            handle.write(ours[name])
    print("kept ours: %s" % ", ".join(OURS))
    print("ported skills, references, commands, helpers, data")


if __name__ == "__main__":
    main()
