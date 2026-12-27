---
description: The Workforce dispatcher for audit, hire, roster, update and the rest
---

`/workforce` is the dispatcher. The procedure lives in one place only, so it is not copied here and
cannot drift: the installed `owf.md` prompt template beside this file.

Read that file and follow it exactly as written, with these same `$ARGUMENTS`:

```bash
cat "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/prompts/owf.md"
```

With no arguments, report the installed Workforce status and the subcommand list, and say that
`/workforce` and `/owf` route the same entry.
