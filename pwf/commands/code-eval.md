---
description: Review code for dead code, duplication, and complexity
---

Load the `code-evaluator` skill and follow it.

Mode: `$ARGUMENTS`. With no argument, review the diff this session produced. With `sweep`, report
over the whole tree and change nothing.

Before flagging anything as dead, read the skill's `references/guards.md`. Before applying any
fix, read `references/cross-file-detection.md`. Findings carry HIGH / MEDIUM / LOW, and only
HIGH-confidence guard-cleared dead code is eligible for an automatic fix.

When the review ends, list the review gates that the project wires:

```bash
WF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin"; [ -x "$WF/wf-code-eval" ] || WF="${PI_WORKFORCE_PROJECT_DIR:-$PWD}/.pi/workforce/bin"
"$WF/wf-code-eval"
```

Pi Workforce sets no mark for them. When there is one, tell the user that the review does not open it:
that happens where the gate runs (Claude Code), or by the gate's own command, which the user runs.
