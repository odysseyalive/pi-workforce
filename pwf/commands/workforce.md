---
description: Report the install, route a request to its skill, or run audit, hire, roster, update and the rest
---

Report the state of the Pi Workforce install, route the request, or run an org subcommand.

Run the installed launcher for every command below:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
```

The request is at the end of this text. If it starts with `audit`, `org`, `hire`, `roster`,
`checksums`, `conform`, `companion`, `ratchet`, `stamp`, `lint`, `legacy`, `ledger`, `issues`,
`release`, or `handoff`, run that subcommand and report its output. Review is the default for audit
and writes nothing; add `--execute` only when the user asked to write. Do not run status first and
do not load a skill:

- `audit` -> `"$PWF" audit`. Review is the default and writes nothing; add `--execute` only when
  the user asked to write. A bare project gets the charter-first note, not an invented org.
- `org` -> `"$PWF" org`. Report every drift line. Exit 1 means the chart and the agent files
  disagree, not that the command crashed.
- `hire <role>` -> `"$PWF" hire <role>`. Report the file, its check and whether it may spawn. A
  role the chart does not list is refused; re-run `"$PWF" audit --execute` first if the chart is
  stale.
- `roster` -> `"$PWF" roster`. One line per chart role with its check, spawn bit and last release
  state, then every finding. Exit 1 means a ghost, an orphan, or a check that disagrees with the
  chart.
- `checksums` -> `"$PWF" checksums`. Report stale and missing rows and any manifest drift.
- `conform` -> `"$PWF" conform`. Report every native-layout finding.
- `stamp` -> `"$PWF" stamp`. Refuses a differing overwrite without `--force`.
- `lint` -> `"$PWF" lint`. Exit 1 means a generated Verification cannot run.
- `ratchet` -> `"$PWF" ratchet`. Refuses recorded count regressions.
- `release` -> `"$PWF" release` (`--review`, `--bump patch|minor|major`, or an explicit version).
- `handoff` -> `"$PWF" handoff check|render|load`.
- `update` -> `/workforce update` (the extension runs the published installer). `--check`
  writes nothing and compares the install with the tree.

When the request asks about the install, or is empty, inspect the current status with
`"$PWF" doctor` and report the installed skills/agents count, any install warning and the
subcommands above.

If the request names a task rather than asking for status, do not summarize further. Load the
skill that owns it and follow that skill:

- prose, copy, docs, AI-tells review -> `text-eval`
- code review, dead code, duplication, complexity -> `code-evaluator`
- security review of a change -> `security-evaluator`
- a page's look and accessibility -> `ui-design`
- an implementation plan as a file -> `blueprint`
- where a scratch file goes, or a job folder -> `working-files`
- handing work to a later session -> `handoff`
- a page built with the user, piece by piece -> `build-as-you-go`
- a shareable artifact's house style -> `shared-artifact`
- a clickable demo or prototype of an app -> `app-demo`
- material for NotebookLM -> `notebooklm-prep`
- a code map before searching -> `records-code-map`
- rules kept in the project memory file -> `reconcile-memory`
- the time zone commands are shown in -> `timezone`
- commit the session's work, or publish it as a release -> `wrap`

If nothing matches, say what the install can do and stop. Do not invent a capability the manifest
does not list.

The request:

$ARGUMENTS
