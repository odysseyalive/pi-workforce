# Current commands

The implemented commands are below. `pwf` dispatches installer commands and the org/audit CLI.

## One-line install / update

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)"
```

The first install asks personal or project scope; non-interactive runs default to `--user`. Force a scope with `-- --user` or `-- --project DIR`.

## `./install --project DIR`

Install the manifest payload into `DIR` (default: current directory):

- plugin files → `.pi/extensions/workforce/`
- ownership record → `.pi/workforce/installed.tsv`

The installer preflights all targets and removed rows before writing. Existing unowned files, symlinks, and hand-edited owned files are errors. Reinstalling unchanged files is supported. `--dry-run` prints planned writes/removals and touches nothing; `--quiet` suppresses normal output; `--restore-agents` restores missing shipped agent handbooks.

```sh
./install --project /tmp/pwf-demo
```

`--user` installs under `PI_CODING_AGENT_DIR` (or `~/.pi/agent` when unset). It is mutually exclusive with `--project`. The same scope flag works for `verify` and `uninstall`.

## `./install --project DIR --uninstall`

Remove unchanged owned payload files. Modified or unsafe files remain and keep their ownership rows. Missing files are reported and forgotten.

## `./bin/pwf verify --project DIR`

Verify every ownership row's regular-file status, SHA-256, and exact mode. Prints `OK N owned files` and exits zero only when all rows pass.

## `./bin/pwf install --project DIR`

Equivalent to `./install --project DIR`.

## `./bin/pwf uninstall --project DIR`

Equivalent to `./install --project DIR --uninstall`.

## `/workforce update [--user|--project DIR|--all]` inside Pi

Re-run the published installer for the existing install (never creates an install that was not there). Uses `PI_WORKFORCE_REPO_DIR` when set for a local checkout, otherwise fetches the published archive.

## `/workforce` inside Pi

Show the current Pi session's latest Workforce issue and open asks through the available UI carrier. In JSON/print mode, where Pi has no UI, status goes to stderr rather than protocol stdout.

The command reads persisted state and never waits for a model, child, queue, or lock. It does not close or transition asks.

## `/workforce-handoff PATH`

Load a versioned `.pi/workforce/jobs/**/items.json` into the current issue. Source rows are deduplicated.

## `/workforce-blueprint PATH`

Load the current section's open Markdown checklist rows from a project file, stopping before `HUMAN GATE`.

## `/org`

Shows discovered project/user agent handbooks, tools, readonly, and spawn flags. Role routing lines are also included in the run system section.

## Gate behavior during ordinary prompts

The Phase 1b runtime classifies required `sight`, `touch`, `hearing`, and `taste` channels deterministically. A closure claim with a missing required channel gets one `turn_end` correction. Repeated unsupported closure produces an `incomplete` gate record and no further continuation. Successful evidence plus closure produces a gate record before asks become `done`. Failed tools count as attempts, not successful evidence.

Gate and ledger records live under `.pi/workforce/gate/` and `.pi/workforce/ledger/`. Plan/work continuation alternates plan and work messages, stops at 25 by default, and stops immediately when the question tool is used.

## `bin/pwf` org/audit commands

```sh
./bin/pwf roster [--json] --project DIR
./bin/pwf org chart --project DIR
./bin/pwf issues [--json] --project DIR
./bin/pwf ledger --project DIR
./bin/pwf checksums [--json] --project DIR
./bin/pwf audit [run|survey|design] [--json] --project DIR
./bin/pwf conform --project DIR
./bin/pwf companion [--json] --project DIR
./bin/pwf ratchet --project DIR
./bin/pwf stamp [--force] --project DIR
./bin/pwf hire --name NAME --description TEXT [--tools read,bash] [--steps 5] [--spawn] [--readonly] --project DIR
./bin/pwf legacy [--apply] --project DIR
```

`legacy` is dry-run by default and reads only project `.claude/`; `--apply` writes non-conflicting `.pi/` targets and a report. `stamp` refuses differing overwrite without `--force`. `ratchet` refuses recorded count regressions. `hire` never overwrites an existing handbook and rejects model/thinking fields.

## Release/census tooling

```sh
PYTHONDONTWRITEBYTECODE=1 python3 tools/audit_rules.py [--project DIR]
```

Reports manifest file count, agent/skill validation, measured/documented platform counts, provenance counts, and forbidden layout paths.

## Advisory heavy/background sidecars

The extension invokes installed `.pi/workforce/bin/wf-heavy` for candidate heavy bash commands and wraps commands ending in `&` to register with `wf-bg-watch`, sampling notices on the next run. `wf-heavy acquire|release|status|sample` and `wf-bg-watch add|sample|status` are also directly runnable. They never kill, pause, or throttle jobs.

## Test and evidence commands

```sh
npm test
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -p 'test_*.py' -v
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase1a.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase1b.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase1c.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase2.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase3.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/run.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/report.py
```

The E2E `/workforce` check uses its `notify` content as completion evidence. In the initial client expectation run, notification/widget delivery occurred but no RPC command response arrived within 15 seconds; this remains an open compatibility observation, not a classified Pi defect. A repeated widget after the notification is optional, not the command-completion contract.
