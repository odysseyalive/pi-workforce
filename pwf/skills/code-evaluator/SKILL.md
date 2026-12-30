---
name: code-evaluator
description: 'Evaluate code to prevent common AI coding mistakes — dead code, duplication, complexity hotspots, reinvented helpers, leftover scaffolding. Two functions plus a pre-write advisor. Use after writing or editing code, when asked to review code quality, clean up the codebase, find unused code, find duplicates, check complexity, or evaluate what an AI just wrote. Commands: review (post-write), sweep (full codebase).'
code_eval_ref_version: 5
---

# Code Evaluator

Prevents and removes the mistakes an AI coder commonly makes. Language-agnostic:
uses ripgrep + native tools, no compiled analyzer required. Grounded in a strict
safety model — grep proposes candidates, the compiler and the test suite decide.

## Interface

| Row | Contract |
|---|---|
| `Invoke` | /code-eval [review\|sweep] |
| `Returns` | Findings on dead code, duplication, complexity hotspots, reinvented helpers, and leftover scaffolding, each with a confidence tier. Only HIGH-confidence guard-cleared dead code is auto-fix eligible. |
| `Fails` | `wf-code-eval` exits 1 when a file with hooks could not be read, and names it; 2 on a wrong argument. Neither says anything about the review. |

## Commands

| Command | Layer | Action |
|---------|-------|--------|
| `/code-eval review [path]` | L2 (post-write) | Evaluate a diff or path just written; tier findings; apply only HIGH-confidence, guard-cleared fixes |
| `/code-eval sweep` | L3 (full codebase) | Whole-tree dead-code / duplication / complexity / over-engineering report (report-only at scale) |

A third layer (**L1, pre-write**) is the `code-design-advisor` agent, spawned by
*other* skills at non-obvious code decisions.
It is not a user command — it advises before code is written.

## Workflow

### Steps

1. **Candidate set follows the mode.** `review` → the diff. `sweep` → the whole
   tree, report-only.
2. **Read the grounding files below before detecting anything.**
3. **Run the native-tool gate first**, then the ripgrep pipeline; reconcile every
   finding against `references/guards.md`.
4. **Tier every finding** HIGH / MEDIUM / LOW and display the plan before any
   change.
5. **Apply fixes one atomic change at a time through the safety cycle:** baseline
   → remove → build → full tests → revert on any failure. Report mode is the
   default; deletion requires an explicit `--execute`.
6. **Review gates** are listed at the end of every `review`, as the section below states.
7. **Agent fan-out.** The `deadcode-gardener` agent (L2) evaluates in a clean
   context; a full `sweep` fans out one agent per top-level directory and
   aggregates.

## Review gates

A project may wire a **review gate**: a hook that blocks `git commit` and `git push` until a mark
says that the present state was reviewed. The gate belongs to the project. Pi Workforce ships none
and sets no mark for one, so a review here does not open it. List the gates when the review ends:

```bash
WF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin"; [ -x "$WF/wf-code-eval" ] || WF="${PI_WORKFORCE_PROJECT_DIR:-$PWD}/.pi/workforce/bin"
"$WF/wf-code-eval"
```

It reads the hooks in Pi's settings files and those that `pwf convert` carried from Claude. It
starts nothing and writes nothing. When it lists a gate, tell the user that the review is done and
that the gate stays closed: it is opened where it runs (Claude Code), or by the gate's own command,
which the user runs. Do not run that command and do not write the mark or its flags yourself.

## Grounding

- [references/cross-file-detection.md](references/cross-file-detection.md) — detection procedure (read first)
- [references/guards.md](references/guards.md) — the 20 false-positive guards (read before flagging anything dead)
- [references/mistake-taxonomy.md](references/mistake-taxonomy.md) — what to look for
- [references/native-tool-map.md](references/native-tool-map.md) — per-language tool preference
- [references/gotchas.md](references/gotchas.md) — quick WRONG/CORRECT reminders
