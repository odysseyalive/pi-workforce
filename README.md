# Pi Workforce

*A skill tells an AI what to do. An employee knows what to do, refuses to do anything else, and can prove it did the job.*

You use one AI assistant for everything. It writes the copy, debugs the build, reviews the design. It does all of it, and none of it well enough. You've probably noticed already: you switch models in the middle of a session without thinking about it, because the coder can't write and the writer can't debug.

Pi Workforce turns that instinct into a company. One command installs a team, each with a handbook and a lane to stay in, and you hire the rest as your project needs them. By default every employee runs on the model you already picked in Pi; an opt-in Anthropic mode can give each default agent its own model from one shared map. Nothing closes on a claim alone: not "looks good," evidence has to show up.

> **PAIRS WELL WITH:** [e2e-proof-mcp](https://github.com/odysseyalive/e2e-proof-mcp) (formerly playwright-mcp). Web-facing employees are the hardest to hire, because clicking around a page rarely leaves behind a clean pass-or-fail signal the way finished code does. This tool records you logging into a site once, then turns that recording into a repeatable test the employee can run, so the proof is a test that passes, not a model's say-so. It also handles fetching web pages, which these employees otherwise can't do on their own.

> [!TIP]
> 😎 **If Pi Workforce is part of your workflow, [give it a star](https://github.com/odysseyalive/pi-workforce).** It helps other people find the project.
>
> [![GitHub stars](https://img.shields.io/github/stars/odysseyalive/pi-workforce?style=social)](https://github.com/odysseyalive/pi-workforce)

![A conductor standing before a diverse orchestra in a warm-lit hall, hands raised mid-gesture, directing many specialists](assets/images/conductor.png)

## Contents

- [Install](#install)
- [Uninstall](#uninstall)
- [Why This Exists](#why-this-exists)
- [Known limits](#known-limits)
- [The Full Theory](#the-full-theory)
- [Standing on Shoulders](#standing-on-shoulders)
- [License](#license)

## Install

One command, and the same one updates it later.

Current release: v1.2.0.

Linux / macOS:
```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)"
```

First install asks one question: personal (`~/.pi/agent/`) or project (`./.pi/`). Personal puts
one copy on this machine and serves every project; project puts the payload inside the repo so it
travels with a clone. Force a scope with `-- --user` or `-- --project DIR`. `--dry-run` prints
every write and touches nothing; `--quiet` suppresses normal output. A plain reinstall restores
missing shipped agent handbooks; `--restore-agents` is accepted for scripted installs. The
install never writes under `.claude/` or `.opencode/`, never edits `CLAUDE.md`, and keeps project
state under `.pi/workforce/`. If you already have an agent with one of the shipped names, or you
have edited one, it is kept and named while the rest of the install continues.

From a local checkout, the same installer is `bash pi-workforce/install --user` or
`bash pi-workforce/install --project /path/to/your/project`.

Update anytime with `/workforce update` (then reload Pi or restart it), or re-run the same one-line install command.

### Quick start

Open a trusted project in Pi; its `.pi/extensions/workforce/` payload is discovered
automatically. After an install the launcher is
`"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"` for a user install, or
`.pi/workforce/bin/pwf` for a project install:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" verify --project /path/to/your/project
"$PWF" companion --project /path/to/your/project
"$PWF" audit --project /path/to/your/project
```

After a `--user` install, verify with `"$PWF" verify --user`. From a checkout, `./bin/pwf`
is the same dispatcher; from inside the clone itself, `--project .` works too.

The install ships 30 skills: the 15 OpenCode Workforce work skills (app-demo, blueprint,
build-as-you-go, code-evaluator, decompile, handoff, notebooklm-prep, reconcile-memory,
records-code-map, security-evaluator, shared-artifact, text-eval, timezone, ui-design,
working-files) and the 15 Pi support skills (workforce, worktree, evidence, subagent, jury,
guards, heavy-queue, peer-message, memory, org, audit, verify, provenance, convert-claude,
model-mode). It also adds 13 general-purpose agents (lead, worker, juror, coder, designer, writer, advisor, researcher,
reviewer, tester, code-design-advisor, deadcode-gardener, and doctrine-auditor) for a project
that has not hired anyone yet. None of them names a model or thinking level; in the default
`single` mode all inherit the Pi session, and in opt-in `anthropic` mode they read one shared
map under `"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/data/agent-models.json"`. If you
already have an agent with one of those names, or you edit one of these, yours is kept and the
rest of the install continues. The org engine is in the same payload: `"$PWF" audit survey`
reports the project's inventory, `"$PWF" audit design` proposes role coverage, `"$PWF" hire` writes
one agent with its handbook and scope, and `"$PWF" roster` reconciles chart and files.

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" audit survey --project /path/to/your/project
"$PWF" audit design --project /path/to/your/project
"$PWF" roster --project /path/to/your/project
"$PWF" hire --name release-notes --description "Draft release notes" --tools read --project /path/to/your/project
```

Inside Pi, `/workforce` shows the current session's issue and open asks, `/workforce-handoff`
loads versioned handoff items, `/workforce-blueprint` loads pre-gate tracker rows, and `/org`
shows the discovered roles.

### Convert a Claude project

The installed converter (`"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf" convert`)
converts a Claude project's `.claude/` skills, agents, commands, and `.mcp.json`
into `.pi/` files while leaving the Claude source untouched. Dry run is the default and writes
nothing. Inside Pi, ask "convert this Claude project to Pi" or run `/skill:convert-claude`.

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" convert --project /path/to/claude-project
"$PWF" convert --project /path/to/claude-project --apply
"$PWF" convert --project /path/to/claude-project --apply --accept-agents-md --accept-org-chart --accept-model-rows --copy-handoff handoff-NAME
"$PWF" convert --project /path/to/claude-project --apply --project-wins NAME --rename-clash OLD=NEW --keep-clash NAME
"$PWF" convert --project /path/to/claude-project --undo
"$PWF" convert --project /path/to/claude-project --check
```

From a checkout, `./bin/pwf` is the same dispatcher; project installs use `.pi/workforce/bin/pwf`.
The dry run shows in plain words
what converts, what needs a decision, and what does not carry over. Secrets in `.mcp.json` are
redacted to `${NAME}` placeholders and never printed; set those variables in the environment.
Hooks and deny rules are listed and, with `--accept-hooks`, carried into
`.pi/workforce/claude-hooks.json`; unsupported events, tools, or async guards stay listed as
not enforced in Pi. Running `convert --check` validates converted files and runs each carried hook
once (deduplicated, with a harmless synthetic event payload, bounded timeout, and no converter
writes) — invoking `--check` is your consent to execute those project hook scripts once. Open
handoffs are decisions and are copied
only when named with `--copy-handoff`. When both `CLAUDE.md` and `AGENTS.md` exist the merge is a
decision: `--accept-agents-md` writes only the proposed new text into `AGENTS.md`, never
`CLAUDE.md`. The org chart `## Roles` table is proposed from the converted agents and
`--accept-org-chart` never overwrites an existing chart. Converted agents that name an Anthropic
model and effort/thinking also get a proposed project row for `.pi/workforce/model-modes.json`,
shown in the dry run and written only with `--apply --accept-model-rows`; rows are used only in
`anthropic` mode (`single` mode is unchanged), merge with unrelated rows/provider/mode, and
never overwrite a conflicting existing row. Apply writes
`.pi/workforce/convert-report.json` and `.md`; `--undo` restores an unchanged `AGENTS.md` or
`.pi/workforce/model-modes.json` and removes unchanged files created by the converter.
Project-origin skill/agent clashes with Pi Workforce shipped names are one decision: recommended
`--project-wins` (trusted project `.pi/` skills/agents win over user/installed copies in Pi 1.12;
conversion writes project `.pi/` only), `--rename-clash`, or `--keep-clash`. The Claude project
keeps working unchanged beside it.

## Uninstall

The install keeps a record of every file it wrote. These commands remove only unchanged
owned files and nothing else:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)" -- --user --uninstall
# or for a project:
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)" -- --project /path/to/your/project --uninstall
```

From a local checkout, use `bash pi-workforce/install --user --uninstall` or
`bash pi-workforce/install --project /path/to/your/project --uninstall`.

Modified or unsafe files are kept and reported rather than overwritten. `--dry-run` previews
the removals. A plain reinstall restores a deleted shipped agent handbook; `--restore-agents`
is accepted for scripted installs. Each project's records stay in its own `.pi/workforce/`
until you delete that folder.

## Why This Exists

### One brain can't do every job

![An overwhelmed craftsperson at a cluttered workbench trying to do too many trades at once, while through doorways behind them specialists each work calmly at their own station](assets/images/one-brain-every-job.png)
*The people who actually do those jobs are one room away. We keep handing everything to the one person we already have.*

You ask your AI assistant to write homepage copy, then debug the checkout flow, then review a design comp. It does all three. The copy reads like a machine wrote it because the model that was running is built to write code, not sentences. The design review says "looks good" when the hero image is missing because a code model doesn't know what to look for in a layout. And the debug takes three passes because it's running on a model optimized for prose.

That isn't a broken tool. That's one employee being asked to do marketing, engineering, and QA at the same time. Nobody is good at all three of those things.

### Different brains for different work

We spent two years asking which model was best. [The answer turned out to be a routing problem, not a ranking one.](https://odysseyalive.com/focus/two-brains) The model that writes the strongest prose can't debug a callback. The one that untangles code can't write a sentence a person would say out loud. They are specialties, the same way a surgeon and a plumber both do excellent work and neither can do the other's job.

You already knew this. You switch models by feel. That instinct is right. But managing it by hand means remembering which model is good at what, swapping at the right moment, and hoping you don't forget.

By default Pi Workforce keeps one model: every employee runs on the one your Pi session is using. It does not change the main session's `/model`. If you opt in with `/model-mode anthropic`, default agents use the shared Anthropic model map (for example coder on Claude Opus 5.6 high, worker on Sonnet 5.6 medium) through the chosen provider login — `/model-mode anthropic --provider radius` or `/model-mode provider radius` — resolving each provider's own model ids and falling back to the `anthropic` login for a model the chosen provider lacks. The switch and status start with `Agents use Anthropic models through your <provider> login`, name any fallback agent and model, and show per-provider billing lines. Switch back with `/model-mode single`. The main session's default is set in Pi with `/model`, choose the model, and `Ctrl+S`. What Workforce takes off your hands either way is who owns the job, where it stops, and what counts as finished.

### Instructions fade, structure doesn't

There is a second problem, and it compounds the first. Instructions you give at the start of a conversation lose their grip as the conversation grows. Nelson Liu and colleagues [measured this](https://aclanthology.org/2024.tacl-1.9/) (TACL, 2024) and named it "lost in the middle." A model retrieves worst from the middle of a long input and best from its edges. So the rules you wrote at the top are loudest before any work has happened, and faintest by the time the session is making the decisions that actually matter.

Managing by hand works until it doesn't, and the failure is invisible. The assistant stops following a rule it was given an hour ago, and you don't notice because it doesn't announce that it forgot.

![A forest path where breadcrumbs are being eaten by woodland creatures, but ahead the path leads to a warmly lit village of distinct workshops](assets/images/from-breadcrumbs-to-company.png)
*The crumbs get eaten along the way. The workshops don't go anywhere.*

### Name an owner, a scope, a check

The fix is structure, borrowed from how real companies already work.

**Name the owner.** Now someone is responsible. **Name the scope.** Now they won't wander into someone else's job. **Name the check.** Now they have to prove they did the work instead of just claiming it.

A set of instructions with those three things is an employee. A set of employees is a company you can talk to. Your session is the CEO. The install gives you a starting team, `audit design` tells you if one of them is missing, and `hire` adds your own. Each follows a handbook. Each stays inside a lane.

### Breaking out of the tunnel vision

![A craftsperson hunched over a workbench peering through a magnifying loupe at a tiny mechanism, completely absorbed, while the wall behind them has a large obvious crack. Through an open window, a second figure outside points directly at the crack the focused worker cannot see](assets/images/tunnel-and-outside-eye.png)
*You look through the loupe long enough, you stop seeing the crack in the wall. Someone who just walked up sees it right away.*

A model deep in a task locks onto its first reading and stops questioning it. Kumaran et al. [measured it](https://www.nature.com/articles/s42256-026-01217-9) in *Nature Machine Intelligence* (2026): when a model can see its own first answer, the odds that it changes its mind drop by 71%. Sharma et al. at Anthropic [documented sycophancy](https://arxiv.org/abs/2310.13548), models telling users what they want to hear, and Perez et al. [found it gets worse](https://arxiv.org/abs/2212.09251) as models get bigger. Jhaveri et al. [showed confirmation bias](https://arxiv.org/abs/2604.02485) in hypothesis exploration. Put those together and you get a model that walks confidently in the wrong direction.

We measured it on Claude Workforce, the project this one came from. Ten tunnels, ten wrong readings. Nine of the ten escapes came from outside the turn that formed the reading. Zero came from the model noticing on its own.

So the fix is never "look again." Pi Workforce works out what kind of evidence each request needs, then checks whether any was gathered before it accepts "done." If it wasn't, the work goes back once. If evidence shows up the second time, a juror who had no part in the work reads the request, the answer, and the tool record, and has to agree before anything closes. If it doesn't show up, the work stays open.

### "Done" means proven

![A craftsperson holding a finished piece up to a measuring gauge on the wall that reads PASSED, with completed items tagged green in a row on the bench and one rejected piece tagged red set apart](assets/images/done-means-proven.png)
*You can think it's ready all day. It still has to pass the gauge.*

This is the part that separates the system from a prompt template. Every employee should name something that proves the work is finished: a command that returns successful, a set of tests that pass, a file that has to exist. Work that can't be checked by a command can be checked against a written catalog, a list of specific tells a reviewer grades against. *"Does this read as machine-written?"* is a matter of opinion. *"Does this trip three of these twelve specific tells?"* is close to mechanical.

Nothing closes on a claim alone. The gate wants a successful tool call of the right kind first. That's a floor, not a guarantee, so name a real check in every handbook you write. An honest "not proven yet" beats a department that rubber-stamps itself.

## Known limits

This is a Pi-native port of Claude Workforce, and some checks are partial rather than hidden.

- Automatic backgrounding covers shell commands ending in `&`, script test commands
  (`pytest`, `python -m pytest`, `npm test`, `npm run test`, `node --test`, `cargo test`,
  `go test`, `jest`, `vitest`, `bun test`, `deno test`, `rspec`, `make test`, `ctest`, and
  package-manager test variants), heavy commands (detected from command positions, shell `-c`
  bodies, or shell script file bodies), and other non-light script commands. Test commands and
  other non-light script commands run for a grace window (`WORKFORCE_BG_GRACE_MS`, default
  5000 ms, about 5 s): quick ones return normal output and status inline, while long ones
  detach with a log path under `WORKFORCE_BG_DIR/logs` (or `$TMPDIR/workforce-bg/logs`) and
  report `PWF_BG_PID` / `PWF_BG_LOG`. Heavy test commands wrap `wf-heavy run` inside the same
  grace wrapper; heavy non-test commands and explicit `&` heavy commands auto-background
  immediately through `wf-heavy run` so a busy queue/GPU slot never blocks the parent turn.
  Auto-background jobs record their exit code in `<log>.status`, and `wf-bg-watch` reads that
  exit file plus the last bounded lines of the log for the completion notice. In UI sessions,
  tracked jobs are polled (`WORKFORCE_BG_NOTIFY_MS`, default 1000 ms) and completion wakes the
  session via `pi.sendMessage` (steer + triggerTurn) with the exit code and log tail;
  next-prompt sampling remains for no-UI and backwards use. Light commands are unchanged; set
  `PI_WORKFORCE_BG=off` to disable auto-backgrounding. Child agents
  (`PI_WORKFORCE_DEPTH > 0`), no-UI modes (JSON/print), and `PI_WORKFORCE_BG=off` never
  auto-background; their bash runs foreground, and a heavy command wraps `wf-heavy run` in
  the foreground shell so the command itself waits for its queue/GPU slot (never the
  `tool_call` preflight), captures output to a log, cats it, and exits with the command
  status (including `wf-heavy` exit 75 on optional timeout). Foreground wrappers print no
  `PWF_BG_PID` and register no background job. Other detached jobs use the explicit
  `wf-bg-watch add [--log PATH] [--exit-file PATH]|sample|status` sidecar API.
- Evaluator catalogs and helpers install with the skills; `pwf/plugin/evaluators.ts` remains a
  deterministic helper used by tests. The gate counts successful tool channels. Live browser
  execution uses the configured e2e-proof-mcp tools, and absent proof is reported as UNAVAILABLE.
- The gate checks channel evidence and the source docket rules; a channel count is a floor, and
  writing a real check in each handbook remains a discipline. The jury is on by default and
  seats from the docket, claim trips, and blind/audit samples; `PI_WORKFORCE_JURY=off` silences
  it.
- `/workforce` RPC completion is measured by its `notify` content; a command response was not
  observed in the compatibility run.
- Concurrent subagents are capped machine-wide across all Pi processes (default 4,
  `PI_WORKFORCE_SUBAGENTS` or `WORKFORCE_SUBAGENTS=1..64`) through the `wf-agents` sidecar;
  dead holders are recovered by pid and `/proc` start time, extra top-level spawns wait for a
  free slot and can be cancelled by the tool call signal, and an unavailable sidecar degrades
  loudly to the per-process fallback. Nested children use the per-process cap so they never
  wait on a machine slot held by their own ancestor.
- Shipped step caps are 80 for coder and designer, 40 for lead, worker, tester, and reviewer,
  and unchanged for the other agents; children warn at about 80% of the cap. Write/test agents
  (readonly false) load the project's `AGENTS.md`, while read-only agents keep
  `--no-context-files`.
- In UI sessions (TUI/RPC), top-level `subagent` calls run in the background and return at once
  with the spawn id, even while queued for a slot; when the child ends its result is delivered
  with `pi.sendMessage` (steer + triggerTurn), and turns end quietly while a child runs. Use
  `/subagent-stop [spawnId]` to list or stop one running agent. Each live or recently finished
  agent gets a list row below the editor with name, short plain description first, a state
  only when it is not simply running (queued, waiting for the heavy queue, finished, stopped),
  elapsed time, and right-aligned tokens; the raw latest tool call stays in the opened view,
  not the row; the task description is guarded to one line of about 50 columns without leading
  item codes, falling back to the held work-list row or the prompt's first sentence; the
  `subagent` tool renders its call and result.
- The main work-list panel's running line lists only non-zero activity in the list's words
  (`Running: 1 agent, 2 scripts`), omits zero counts and the whole line when nothing runs,
  and adds `(1 waiting for the heavy queue)` only when something waits. There is no
  separate bottom status line; the jury notice remains. The switcher is on
  by default in TUI sessions (regular and fullscreen): Down from the editor enters the list when
  the editor is on its last line with no newer history or autocomplete; Up/Down select, Enter
  opens/switches, x stops the selected agent, ctrl+x ctrl+k stops all agents while the list has
  focus, Escape returns to the editor, and typing a character from the list returns to the
  editor with the character kept. The focus hints are `↓ to select an agent` in the editor (or
  `↓ to see scripts` when only scripts are running) and
  `enter to view · x to stop · ctrl+x ctrl+k to stop all · esc to go back` in the list (shortened
  at narrow widths while keeping `esc back`). Enter on an agent opens its conversation in an
  overlay above the editor: title line (`Agent view · @name · task · state`), live transcript
  from the agent's first event with streaming partial tool output and assistant text (final long
  output folded), PgUp/PgDn scroll back to live tail, an editor whose border carries the task
  title and placeholder `Message @name…`, and the shared list plus its hint. Escape in the view
  goes back to the list and never stops an agent or aborts main; selecting main and Enter closes
  the overlay and leaves focus on main in the list, and Up from there returns to main's editor.
  Per-agent and main drafts survive switching and closing; main's editor and transcript are
  untouched and the list widget stays mounted under the overlay so regular-mode scrollback is
  not cleared. Text sent in an agent view goes to that agent: `steer` while it runs (extending
  its step cap), and a new prompt to a finished agent resumes the same session and takes a slot
  again. A finished agent stays in the list for five minutes (or while its view is open;
  `PI_WORKFORCE_FINISHED_TTL_MS` overrides) and an idle finished agent holds no slot. Slash
  commands (known Pi/Workforce commands such as `/help`, `/new`, `/workforce`) typed in an agent
  view are refused, kept in the editor, and show `Commands work in main only. esc, then main, to
  go back.`; paths such as `/home/...` are still sent. Messages typed by the user in an agent
  view are reported to main as the user's own instructions, separate from agent-authored output
  (only messages since the last result; a follow-up result adds context without a turn unless
  main has a row waiting on that agent). When main opens a question/select/confirm/input/editor
  dialog while an agent view is open, the overlay title line announces it (custom extension
  dialogs are not intercepted). No-UI (JSON/print) sessions and nested children keep blocking
  calls; `session_shutdown` stops background children.
- Heavy shell commands wait in a machine-wide queue (`wf-heavy`) until a slot is acquired, then
  run; by default they auto-background through `wf-heavy run` so waiting for a slot never blocks
  the session. On foreground paths (children, no-UI modes, `PI_WORKFORCE_BG=off`) the command
  itself runs through `wf-heavy run` inside a foreground shell wrapper that waits for its slot,
  captures output to a log, cats it, and exits with the command's status, so `tool_call` never
  waits for a slot and two heavy calls in one message cannot deadlock. Detection is shell-aware
  and matches heavy commands only at command positions
  (including shell `-c` bodies and shell script file contents, ignoring quoted arguments,
  comments, and heredoc bodies), so commands merely mentioning ffmpeg/blender stay light. The ticket follows the job's shell pid, or the tracked background/wrapper pid for
  background commands, and is reclaimed when the job ends (dead or recycled pids are pruned by
  pid and `/proc` start time). CPU jobs wait while load per thread is at or above
  `WORKFORCE_HEAVY_CPU_LOAD` (default 0.9); GPU jobs wait on DRM sysfs `gpu_busy_percent` at or
  above `WORKFORCE_HEAVY_GPU_PERCENT` (default 80) and the GPU lane cap; missing readings allow
  the job with a loud unknown note. Queued jobs never kill, pause, or throttle running jobs or
  agents, and there is no default timeout; set `WORKFORCE_HEAVY_WAIT_TIMEOUT_MS` for an optional
  bounded wait (foreground wrappers surface `wf-heavy run` exit 75) and Esc/abort terminates
  the process tree, with dead tickets pruned by pid and `/proc` start time. Waits poll with a
  1-2 s backoff and emit one sidecar notice per wait. Light commands never wait. GPU-lane
  commands (clear GPU-heavy commands such as blender, cuda/vulkan/rocm/nvcc,
  torchrun, nvidia-smi, GPU flags, or ffmpeg hwaccel/nvenc/vaapi) are additionally gated by the
  live `gpu_busy_percent` reading: a GPU-lane acquire waits while busy is at or above
  `WORKFORCE_HEAVY_GPU_PERCENT` (default 80) or active GPU-lane tickets reach
  `WORKFORCE_HEAVY_GPU_JOBS` (default 1, clamped 1..64), while the global
  `WORKFORCE_HEAVY_JOBS` limit still applies; CPU-lane jobs ignore GPU busy and the GPU-lane
  count. When no DRM busy reading exists, `gpuSource` is `unknown` with `gpuPercent` null and
  GPU-lane jobs proceed with a loud unknown-load notice rather than blocking.
- The optional legacy bridge reads only a project's `.claude/` in dry-run/apply mode; it never
  reads home Claude/OpenCode configuration and never creates `CLAUDE.md`.
- Model modes: `single` is the default and keeps the one-model rule structural — no agent,
  skill, command, or audit question names a model or thinking level, and children inherit the
  Pi session's selection. Opt-in `anthropic` mode uses one data table,
  `pwf/data/agent-models.json` (provider `anthropic`, overridable): coder/code-design-advisor/
  deadcode-gardener/tester on Claude Opus 5.6 high, designer on Opus 5.6 medium, lead on
  Sonnet 5.6 high, worker/writer/researcher/reviewer on Sonnet 5.6 medium, advisor on Claude
  Fable 5.2 high, juror/doctrine-auditor on the session model/thinking, and custom project
  agents on the session model unless they have a row. Override files are
  `<agent-dir>/workforce/model-modes.json` (all projects) and
  `.pi/workforce/model-modes.json` (this project, wins), with `mode`, `provider`, and per-agent
  `model`/`thinking`; installs and updates never overwrite them. Handbooks naming
  model/thinking remain refused. `/model-mode [single|anthropic [--provider <name>]|provider <name>|status] [--project|--all]`
  and the `model_mode` tool (`action`: `status`|`single`|`anthropic`|`provider`, optional
  `provider`, optional `scope`: `all`|`project`) default to all projects, run without a model
  turn, and call the same code; skill `model-mode` tells the model to call the tool and never
  edit `model-modes.json` by hand. Provider model rows resolve per provider from Pi's model
  registry list by model family/version (never `:batch` or `*-latest` aliases) and store the
  plain id; if the chosen provider lacks a model and the anthropic login is configured and has
  it, that agent falls back to the anthropic login, named in switch and status. If no provider
  has it or the chosen provider has no configured login, the switch is refused, nothing changes,
  and the error names the agent and model. Status and successful switches start with exactly
  `Agents use Anthropic models through your <provider> login`, list other logged-in providers
  and what each lacks (`offers all` or `lacks <model>`), and show per-provider billing lines:
  the exact Anthropic line for `anthropic` ("Billing: with a Claude subscription login, Pi's use
  is billed per token as extra usage, not from your plan limits
  (https://claude.ai/settings/usage). An API key is billed per token as well.") or
  `Billed by <provider>.` for any other provider in use, including an anthropic fallback.
  `status` in `single` mode also previews per agent what `anthropic` mode would use. Switching
  to `single` never validates and always succeeds. To set the main session's default provider
  and model, use `/model`, choose the model, and press `Ctrl+S`. Running and resumed agents
  keep the model/thinking they started with; if login is gone or a model is refused at agent
  start, the agent fails naming the model with two ways out (`/login <provider>` or
  `/model-mode single --project` when the project choice holds, otherwise `/model-mode single
  --all` or `/model-mode single`), never a silent runtime fallback. Direct edits or bash writes
  changing a `model-modes.json` `mode` field are refused with a pointer to the `model_mode`
  tool; provider/agent-row edits with no mode change remain allowed.
- When agents exist, the main session's first file change of each work-list item is blocked
  once if no subagent was dispatched for it (covering edit/write and bash file writes, with
  `.pi/workforce/`, scratch, and outside-project paths exempt); the exact retry and later
  changes pass. Without a dispatch, a delegation reminder repeats about every 15 bash/read/edit
  calls. Children are never blocked. Delegation guidance is prompt-independent and covers every
  kind of work: code to `coder`, tests to `tester`, prose to `writer`, visuals to `designer`,
  reading/research to `researcher`, and review to `reviewer`. Bash commands that start a child
  `pi` by hand with `PI_WORKFORCE_CHILD=` or `PI_WORKFORCE_JUROR=` are blocked and pointed to
  the `subagent` tool.

## The Full Theory

Everything behind these ideas is written out in the [Claude Workforce doctrine](https://github.com/odysseyalive/claude-workforce/blob/main/DOCTRINE.md), the project this one was ported from: the document hierarchy borrowed from Sam Carpenter's *Work the System*, the minimal instruction shape Boris Cherny argues modern models need, the measurement that set the three-tier ceiling before a line of code was written, the evaluators that grade against a written catalog instead of taste, and the honest parts stated without cushioning.

It is written for Claude Code, and things work differently here. By default every employee runs on the model your Pi session already uses; opt-in `/model-mode anthropic` can apply a per-agent Anthropic map without changing the main session's model. And your `CLAUDE.md` is never edited or deleted.

### Further Reading

- [Two Brains: Why Dynamic Model Routing Beats Picking One AI](https://odysseyalive.com/focus/two-brains). The routing insight underneath this project.
- [Context Is the Interface](https://odysseyalive.com/focus/context-is-the-interface). Why what you show a model before you speak matters more than what you say.
- [Your AI Has Amnesia](https://odysseyalive.com/focus/your-ai-has-amnesia). Why assistants forget instructions, and why a cold reader can test a handbook its author can't.

## Standing on Shoulders

This project has two intellectual parents, and they disagree on almost everything.

**Sam Carpenter** wrote [*Work the System*](https://www.workthesystem.com), and the document hierarchy holding this project together is his: Strategic Objective at the top, operating principles underneath, working procedures at the bottom. Every decision conforms to the layer above it. So is his conviction that a procedure must be written for someone who has never seen the job, and that when work goes wrong the document is at fault.

**Boris Cherny** built [Claude Code](https://docs.anthropic.com/en/docs/claude-code), and his argument runs the other direction: modern models need the task, the guardrails, and the exit criteria, nothing more. Over-specifying steps is how experienced engineers hobble models that are already smarter than the instructions they're being given.

Both are right, for different readers. Carpenter is right for workers executing cold, with no history and nobody to ask. Cherny is right for coordinators reasoning about how to get something done. That disagreement settled the shape of the handbooks: ICs get procedures, leads get charters, and neither side had to win.

### People

Special thanks to **Joe Loudermilk**, who helped me understand why giving an LLM a second opinion opens doors. That conversation started everything the agent system became. There is a direct line from that moment to the adversarial panels the audit runs today.

Special thanks to **Wouter Dieters**, who helped me connect organizational theory to agency. An agent behaves differently once it has a role, a scope it won't leave, a check to pass, and someone it answers to. That observation is the design.

Thanks to **Sjoerd Tiemensma**, who convinced me to toss CLAUDE.md in favor of more agency. Thanks to **Jeff Polack**, who pointed out that this should support a personal install. Thanks to **Goda Go**, who never stops saying *save everything*. Thanks also to [**Autonomee**](https://www.skool.com/autonomee/about?ref=ab20c334980842ac864a041f7c84f88c) for hooking together some of the sharpest minds in the business.

## License

MIT. See [LICENSE](LICENSE).
