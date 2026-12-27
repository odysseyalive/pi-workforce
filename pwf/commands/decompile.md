---
description: Reverse engineer a program from its executable, in phases that each end on a check
---

Load the `decompile` skill and follow it exactly, phase by phase. A phase whose exit check fails
is not finished, and the next one does not start.

Target: `$ARGUMENTS` (an executable or a project folder). With no target, ask which executable.

Start with the identify step, from the skill's own directory. It writes nothing:

```bash
D="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills/decompile"; [ -d "$D" ] || D="${PI_WORKFORCE_PROJECT_DIR:-$PWD}/.pi/skills/decompile"
python3 -I "$D/bin/wf-decompile-id" <executable>
```

Quote its output rather than summarizing it. Exit 0 named something, 3 parsed and named nothing,
4 looks packed with no packer row, 2 is not a whole MZ executable. An empty result is not an
answer, and no plan names a packer, compiler or overlay manager this step did not report.
