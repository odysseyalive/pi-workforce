#!/usr/bin/env python3
"""Convert OpenCode subagent handbooks into Pi agent handbooks."""
import os
import re

SRC = os.path.expanduser("~/lab/opencode-workforce/owf/agents")
DST = os.path.dirname(os.path.dirname(os.path.realpath(__file__))) + "/pwf/agents"

AGENTS = {
    "code-design-advisor": ("[read, bash]", 8, True),
    "deadcode-gardener": ("[read, bash, edit, write]", 8, False),
    "doctrine-auditor": ("[read, bash]", 8, True),
}


def body_of(text):
    if not text.startswith("---\n"):
        return text
    end = text.index("\n---\n", 4)
    return text[end + 5:].lstrip("\n")


def main():
    for name, (tools, steps, readonly) in AGENTS.items():
        with open(os.path.join(SRC, name + ".md"), "r", encoding="utf-8") as handle:
            text = handle.read()
        description = ""
        m = re.search(r"(?m)^description:\s*(.+)$", text)
        if m:
            description = m.group(1).strip().strip('"')
        body = body_of(text)
        # Host tool spellings in prose.
        body = body.replace("`shell`", "`bash`").replace("`question`", "`question`")
        out = [
            "---",
            "name: %s" % name,
            'description: "%s"' % description.replace('"', '\\"'),
            "tools: %s" % tools,
            "steps: %d" % steps,
            "spawn: false",
            "readonly: %s" % ("true" if readonly else "false"),
            "---",
            "",
            body.rstrip() + "\n",
        ]
        with open(os.path.join(DST, name + ".md"), "w", encoding="utf-8") as handle:
            handle.write("\n".join(out))
        print("wrote", name)

    # Juror: source handbook, Pi tools and frontmatter.
    with open(os.path.join(SRC, "owf-juror.md"), "r", encoding="utf-8") as handle:
        text = handle.read()
    body = body_of(text)
    body = body.replace("Read, Grep and Glob", "`read` and `bash`")
    body = body.replace("Use Read, Grep and Glob only; a\nshell is not available to you, so a claim that something was run is checked against the turn's\nrecorded evidence, not by running it again.",
                        "Use `read` and read-only `bash` searches only; never edit, create, delete, or spawn.\nA claim that something was run is checked against the turn's recorded evidence, not by\nrunning it again.")
    out = [
        "---",
        "name: juror",
        "description: Judge a claim against the evidence a turn actually produced. Read-only, no edits, no delegation. Seated by the jury, never by the user directly.",
        "tools: [read, bash]",
        "steps: 3",
        "spawn: false",
        "readonly: true",
        "---",
        "",
        body.rstrip() + "\n",
    ]
    with open(os.path.join(DST, "juror.md"), "w", encoding="utf-8") as handle:
        handle.write("\n".join(out))
    print("updated juror")


if __name__ == "__main__":
    main()
