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

## Source command templates (`/owf`, `/wrap`, `/handoff`, `/blueprint`, and the work skills)

The installer places all 18 OpenCode command markdown files under `.pi/prompts/` (project) or the agent dir's `prompts/` (user). They are Pi prompt templates: `/owf`, `/workforce`, `/wrap`, `/handoff`, `/blueprint`, `/code-eval`, `/text-eval`, `/security-evaluator`, `/ui-design`, `/app-demo`, `/build-as-you-go`, `/decompile`, `/notebooklm-prep`, `/reconcile-memory`, `/records-code-map`, `/shared-artifact`, `/timezone`, and `/working-files`. The extension also registers `/handoff`, `/blueprint`, `/workforce`, and `/org`; `/workforce` routes audit/org/hire/roster/checksums/conform/companion/ratchet/stamp/legacy/ledger/issues/release/handoff and named skills.

The 15 source work skills (with references, templates, scripts, and evaluator catalogs) are installed alongside the 13 Pi support skills (28 total). `/wrap` uses `pwf release`. Handoff has `pwf handoff check|render|load`.

## `/workforce-handoff PATH`

Load a versioned `.pi/workforce/jobs/**/items.json` into the current issue. Source rows are deduplicated.

## `/workforce-blueprint PATH`

Load the current section's open Markdown checklist rows from a project file, stopping before `HUMAN GATE`.

## `/subagent-stop [spawnId]` inside Pi

Lists running background subagents with no argument, or stops one background subagent by its spawn id (from the `subagent` tool result). Stops only that child; `session_shutdown` stops all background children.

## `/org`

Shows discovered project/user agent handbooks, tools, readonly, and spawn flags. Role routing lines are also included in the run system section.

## Gate, senses, and jury behavior

The classifier reads `pwf/data/task-kinds.json` (7 task kinds, 6 senses including `smell`/`intuition`, `work` jury-only). At a finished turn the gate compares the pre-answer docket and reply claim trips with the turn's channel counts, independently of closure keywords; a missing channel gets one `main` correction. The ASKS count checks multi-request prompts before the sense gate, plan turns are checked for naming the row and intended action, and promise-stop catches promised work that ended. The jury seats from the docket, claim trips, and blind/audit samples; a read-only `juror` receives the ask, reply, and tool evidence and a `no` drives at most three bounded continuation rounds. Thresholds live in `pwf/data/thresholds.json`.

Gate, ledger, and jury records live under `.pi/workforce/gate/`, `.pi/workforce/ledger/`, and `.pi/workforce/jury/`. Checklists start empty with a fallback pointer row; the session decomposes asks into rows, earlier open rows are carried into the next message's list, and `[agent-msg]` requests are cleaned, deduplicated, and carried on the same session work list. Plan/work continuation alternates plan and work messages, counts only finished replies (a response that ran tools does not count), offers one continue-or-stop choice at 25 by default and then stops, and stops immediately when the question tool is used.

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
./bin/pwf release --review --bump patch|minor|major
./bin/pwf handoff check|render <folder>
./bin/pwf handoff load <folder> --asks <file> [--tracked-ok]
```

`legacy` is dry-run by default and reads only project `.claude/`; `--apply` writes non-conflicting `.pi/` targets and a report. `stamp` refuses differing overwrite without `--force`. `ratchet` refuses recorded count regressions. `hire` never overwrites an existing handbook and rejects model/thinking fields. `release` cuts `VERSION` from commit subjects without rewriting an existing note; `handoff` validates/render/loads versioned `items.json`.

## Release/census tooling

```sh
PYTHONDONTWRITEBYTECODE=1 python3 tools/audit_rules.py [--project DIR]
```

Reports manifest file count, agent/skill validation, measured/documented platform counts, provenance counts, and forbidden layout paths.

## Heavy queue/background sidecars

The extension invokes installed `.pi/workforce/bin/wf-heavy` for heavy bash commands detected at shell command positions (including shell `-c` bodies and shell script file contents; quoted arguments, comments, and heredoc bodies are ignored). Heavy commands run through `wf-heavy run` inside the background wrapper so they wait for machine-wide queue/GPU slots without blocking the parent tool call. Heavy non-test commands and explicit `&` heavy commands auto-background immediately; heavy test commands wrap `wf-heavy run` inside the grace wrapper so quick tests return inline and long ones detach after the grace window. `tool_call` never waits for a heavy slot: on foreground paths (children, no-UI JSON/print, `PI_WORKFORCE_BG=off`) the exported command is a foreground shell wrapper that runs `wf-heavy run`, waits inside the command, captures output to a log, cats it, and exits with the command status (including exit 75 on optional timeout). That wrapper prints no `PWF_BG_PID` and registers no background job; the ticket follows the `wf-heavy run` process, releases when it ends, and dead tickets are pruned by pid/start time (Esc/abort terminates the process tree). Explicit `&` heavy commands on those foreground paths keep background semantics without waiting in `tool_call`. Script test commands (`pytest`, `python -m pytest`, `npm test`, `npm run test`, `pnpm/yarn test`, `node --test`, `cargo test`, `go test`, `jest`, `vitest`, `bun test`, `deno test`, `rspec`, `make test`, `ctest`) and other non-light script commands run for the grace window (`WORKFORCE_BG_GRACE_MS`, default 5000 ms, about 5 s) when `PI_WORKFORCE_BG` is not `off`; quick commands return inline output and status, while long ones detach with a log if still running. Light commands stay foreground. All auto-backgrounded jobs write output under `WORKFORCE_BG_DIR/logs` (default tempdir `workforce-bg/logs`), print `PWF_BG_PID`/`PWF_BG_LOG`, and write their exit code to `<log>.status`; commands ending in `&` are wrapped and registered with `wf-bg-watch`, which receives `--log` and `--exit-file` and includes the exit code plus the last bounded log lines in its notice. In UI sessions tracked background jobs are polled (`WORKFORCE_BG_NOTIFY_MS`, default 1000 ms) and completion wakes the session through `pi.sendMessage` (steer + triggerTurn); next-prompt sampling still reports notices for no-UI and backwards use. With `PI_WORKFORCE_BG=off`, in child agents (`PI_WORKFORCE_DEPTH > 0`), and in no-UI modes (JSON/print), nothing auto-backgrounds: bash runs foreground and heavy commands wait for their heavy slot inside the foreground `wf-heavy run` wrapper, never in `tool_call`. Tickets follow the job process (the wrapped `wf-heavy run` pid for foreground commands) or the tracked background/wrapper pid for background commands, and are reclaimed when the job ends (pid plus `/proc` start time pruning drops dead or recycled pids). `wf-heavy acquire|reown|release|status|sample` plus `wf-heavy run --session S --digest D --label L --lane cpu|gpu --log PATH --request-id R --command CMD` (waits for a slot, runs via `/bin/sh -c` with output to the log, releases the ticket, exits with command status) and `wf-bg-watch add [--log PATH] [--exit-file PATH]|sample|status` are also directly runnable. They never kill, pause, or throttle running jobs. The extension passes `--lane gpu` for clear GPU-heavy commands (blender, cuda/vulkan/rocm/nvcc, torchrun, nvidia-smi, GPU flags, ffmpeg hwaccel/nvenc/vaapi) and `cpu` otherwise. GPU-lane admission waits while the live DRM `gpu_busy_percent` reading is at or above `WORKFORCE_HEAVY_GPU_PERCENT` (default 80) or active GPU-lane tickets reach `WORKFORCE_HEAVY_GPU_JOBS` (default 1, clamped 1..64); `WORKFORCE_HEAVY_JOBS` still caps all active tickets, CPU-lane jobs ignore GPU busy and GPU-lane count, and `gpuSource` is `unknown` with `gpuPercent` null when no reading exists (GPU jobs proceed with a loud unknown-load notice). Acquire/status expose `gpuPercent`, `gpuSource`, `gpuActive`, `gpuLimit`, and `gpuThreshold`. CPU-lane jobs wait while load per thread is at or above `WORKFORCE_HEAVY_CPU_LOAD` (default 0.9) and allow with an unknown-load note when loadavg cannot be read. Optional `WORKFORCE_HEAVY_WAIT_TIMEOUT_MS`/`PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS` bounds a wait (`wf-heavy run` exits 75, which the foreground wrapper propagates to the command result); Esc/abort terminates the process tree and dead tickets are pruned. No heavy slot wait happens in `tool_call`. Evaluator helpers `wf-code-eval`, `wf-map`, skill-local `wf-text-scan`/`wf-decompile-id`, and the four evaluator catalogs are installed with the skills.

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
