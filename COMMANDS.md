# Current commands

The implemented commands are below. The launcher is installed at
`"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"` for a user install and
`.pi/workforce/bin/pwf` for a project install; from a checkout, `./bin/pwf` is the same
dispatcher. `pwf` dispatches installer commands and the org/audit CLI.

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

`--user` installs under `PI_CODING_AGENT_DIR` (or `~/.pi/agent` when unset; a `~` or `~/` at the start of the variable is the home folder, as in Pi). It is mutually exclusive with `--project`. The same scope flag works for `verify` and `uninstall`.

With both installs and a trusted project, the plugin of the user install is active and the project's plugin registers nothing. Pi's window says so when it starts, with both versions when they differ; print and JSON mode say nothing, and `/reload` does not show the line again. The project's plugin runs when Pi did not load the user's. Skills and prompt files are not the plugin's to choose: Pi takes the project's when both have one of the same name, and lists those names at startup.

## `./install --project DIR --uninstall`

Remove unchanged owned payload files. Modified or unsafe files remain and keep their ownership rows. Missing files are reported and forgotten. Your own settings and answers (`model-modes.json`, `accepted-models.json`, `approved-hooks.json`) stay, and one line names those that are there.

## `"$PWF" verify --project DIR`

Verify every ownership row's regular-file status, SHA-256, and exact mode. Prints `OK N owned files` and exits zero only when all rows pass. `--user` verifies the user install.

## `"$PWF" install --project DIR`

Equivalent to `./install --project DIR`. An installed copy installs from its own files. When one of them, such as an agent, is one that you edited, replaced or deleted, it writes nothing and names that file: install from a checkout or with the one-line installer then.

## `"$PWF" uninstall --project DIR`

Equivalent to `./install --project DIR --uninstall`.

## `/workforce update [--user|--project DIR|--all]` inside Pi

Re-run the published installer for the existing install (never creates an install that was not there). Without a scope it updates the copy that runs. When the other copy, personal or project, is installed too, a line after the update names it, its version and the command that updates it. `--check` and `--dry-run` choose the same copy. `"$PWF" update` in a terminal updates the copy that `pwf` belongs to. When it does not find that install, for example a personal one in another folder without `PI_CODING_AGENT_DIR`, it changes nothing and asks for `--user` or `--project`. From a checkout it updates the project's copy, or the personal one when the project has none. Uses `PI_WORKFORCE_REPO_DIR` when set for a local checkout, otherwise fetches the published archive.

## `/workforce [COMMAND|TEXT]` inside Pi

Without anything after it: show the current Pi session's latest Workforce issue and open asks through the available UI carrier. In JSON/print mode, where Pi has no UI, status goes to stderr rather than protocol stdout.

The command reads persisted state and never waits for a model, child, queue, or lock. It does not close or transition asks.

A known word as the first one runs that command: `update`, `audit`, `org`, `hire`, `roster`, `checksums`, `conform`, `companion`, `ratchet`, `stamp`, `lint`, `legacy`, `ledger`, `issues`, `release`, `handoff`, `wrap`, or the name of a skill such as `text-eval`. Any other text, for example `/workforce review the code`, becomes a request on the work list and goes to the model with the procedure in `prompts/workforce.md`, which names the skill for each kind of task.

## Source command templates (`/workforce`, `/wrap`, `/handoff`, `/blueprint`, and the work skills)

The installer places 17 command markdown files under `.pi/prompts/` (project) or the agent dir's `prompts/` (user). They are Pi prompt templates: `/workforce`, `/wrap`, `/handoff`, `/blueprint`, `/code-eval`, `/text-eval`, `/security-evaluator`, `/ui-design`, `/app-demo`, `/build-as-you-go`, `/decompile`, `/notebooklm-prep`, `/reconcile-memory`, `/records-code-map`, `/shared-artifact`, `/timezone`, and `/working-files`. The extension also registers `/handoff`, `/blueprint`, `/workforce`, and `/org`; `/workforce` routes audit/org/hire/roster/checksums/conform/companion/ratchet/stamp/lint/legacy/ledger/issues/release/handoff, named skills and free text.

The 15 source work skills (with references, templates, scripts, and evaluator catalogs) are installed alongside the 15 Pi support skills (30 total, including `convert-claude` and `model-mode`). `/wrap` first looks whether a release is possible: a `VERSION` file with N.N.N, a remote that has nothing you are missing and to which your pushes go, git 2.26 or newer, and `gh` with a login. If not, it says why before it commits anything. Then it commits the finished work, runs the suites, shows every commit that is not pushed yet with its files, the lines that state the version and the whole release note, and asks one question: patch, minor or major. Your answer also pushes to the branch that your branch follows and publishes the release on GitHub, named as your last release was. Any other answer ends it with no version written. The question warns when that branch is not the default one. Nothing goes online that you were not shown: a commit that comes in after the look stops it, and other tags and submodules are not pushed. When a commit hook puts something into the release commit, or the push would go to another branch or repository than the question named, nothing is published until the next `/wrap` has shown you that and asked again. So a project whose hook changes every commit takes two rounds for each release; your own `Signed-off-by` line and a `Change-Id` do not count as a change. Where a line of `/wrap` gives a command to take the release commit back or to get the commits of someone else, that command keeps your own changes or does nothing. If publishing fails halfway, the next `/wrap` asks whether to finish that release, and runs the suites first when other commits came in. `/wrap commit` only commits. `"$PWF" release` by itself writes `VERSION`, the note and, with `--draft DIR`, the version lines; `"$PWF" release --state` reports what `/wrap` looks at. Neither ever commits, tags or pushes. Handoff has `"$PWF" handoff check|render|load|origin`.

`/code-eval` ends with `wf-code-eval`, which lists the review gates that a project wires: hooks that block a commit until a review is marked as done. It reads files and prints, nothing else, and Pi Workforce sets no mark for such a gate. It is opened where it runs (Claude Code), or by the gate's own command. `--stamp`, `--active on|off` and `--json` give the same list; exit 1 means that a file with hooks could not be read, and names it.

## `/handoff [PATH]`

With the path of a handoff: load its rows onto the work list, switch to its model, and go on with the handoff skill. It also works as the first thing you type in a session. PATH is the handoff's folder in `.pi/workforce/jobs`, its `items.json` or its `JOB.md`; words round it that ask to go on, such as `continue from PATH`, are fine. Loading twice adds nothing. A path without a handoff gets one sentence and nothing else happens. A handoff that came with the repository is refused; after you have read it, `/handoff PATH --tracked-ok` loads it.

Without a path, or with another wish (`/handoff update PATH`), the text goes to the handoff skill: it writes a handoff, or picks up the newest one.

When an open handoff in the list of job folders names another commit than the project's current one in its `head:` line, the main session's prompt says so after that list: which commit it was written at, and that there are newer ones, or that the current commit's history does not hold it. Agents do not get that line. A handoff that came with the project is left out there: the list of job folders marks it as `came with the project or may have`, and it is never named as the newest one to pick up. Only a folder name of letters, digits, `.`, `_` and `-` is listed. `pwf handoff origin <folder>` says the same for one folder: exit 0 written here, 3 came with the project or git cannot rule it out, 2 not a job folder. The line on outdated handoffs is left out when git, a commit of the project or the `head:` line is missing, when the repository borrows objects from another one (`git clone --shared` or `--reference`), or when `.pi/workforce/jobs` or the handoff is reached through a symlink.

### The model of a handoff

At the end of each turn the extension writes two key lines into an open handoff that this session wrote or changed, after `account:`: `model: <provider>/<model id>` and `thinking: <level>`. Pi's session model at that moment is what they say.

Picking the handoff up yourself switches the main session to that model and thinking level, once per handoff and session. This happens before the first request when your message in Pi's window, or the text after `/handoff`, names the handoff's folder or `JOB.md` by path and asks to go on with it (continue, resume, pick up), and when `/handoff PATH` loads it. Asking to see a handoff does not switch. When the model loads the handoff, or the words come from the command line that started Pi, Pi asks you first: it names the model and login of the handoff, those of the session, and who bills. Without a window the session keeps its model and one line names `/model`. When it switches, one line says so: `Model from the handoff: anthropic/claude-opus-5-6, thinking high (was openrouter/some/model)`. Pi's default model for new sessions does not change.

The session keeps its model, and one line says why, when:

- the provider has no login, or Pi does not have that model. No similar model is picked instead
- you chose a model yourself in this session, with `/model`, `Ctrl+P` or `--model` on the command line. An extension or RPC client that sets the model counts as you, because Pi does not tell them apart
- git tracks a file in the handoff's folder, so it came with the repository. It counts as that too when git cannot tell, or when its folder is reached through a symlink or lies in a repository of its own
- the lines cannot be read
- you did not pick it up in Pi's window yourself, and did not say yes to the question

A handoff that came with the repository never switches the model. One copied in outside git, from a zip for example, can switch to any provider you are logged in to, at that provider's price.

A handoff without a `model:` line changes nothing. Agents never switch, and `/model-mode` is separate.

## `/blueprint load PATH`

Load the current section's open Markdown checklist rows from a project file, stopping before `HUMAN GATE`. Loading the file again adds only steps that are new. A step with the same text as another row becomes `(2) Run the tests`. Any other `/blueprint` text goes to the blueprint skill, which writes or revises a plan.

## `/subagent-stop [spawnId]` inside Pi

Lists running background subagents with no argument, or stops one background subagent by its spawn id (from the `subagent` tool result). Stops only that child; `session_shutdown` stops all background children.

## Agent list and agent view inside Pi (TUI, on by default)

When a session has live or recently finished agents or running scripts, a list widget sits below
the editor with two one-line tabs: `Agents N · Scripts M`, the open tab bracketed. The Agents tab has
main first, then each agent (short plain description first, state only when not simply running, elapsed
time, and right-aligned tokens). The Scripts tab lists only this session's running scripts (short
description, `waiting for the heavy queue` only when waiting, elapsed time; no command, log path or
pid), matching the `Running: ... scripts` line count; scripts are shown, never opened. Empty tabs say
`No agents` or `No scripts running`. With no agents and a running script, Down opens on Scripts; it is
hidden when nothing runs and no agent exists. It works in both regular and fullscreen

  The main work-list panel shows a running line only when something runs, in the list's
  words (`Running: 1 agent, 2 scripts`), omitting zero counts and adding
  `(1 waiting for the heavy queue)` only when something waits; no separate bottom status
  line is drawn (the jury notice remains).
TUI modes.

| Context | Key | Action |
| --- | --- | --- |
| Editor | `Down` | Move into the list (only on the last visual line, with no newer history and no autocomplete open); opens Scripts when no agents exist |
| Editor | `Left` / `Right` | Move the prompt cursor normally |
| List | `Left` / `Right` | Switch between Agents and Scripts tabs, wrapping around |
| List | `Up` / `Down` | Move selection; `Up` from the first row (main on Agents, first script on Scripts) returns to the editor |
| List | `Enter` | Open the selected agent view, or close to main when main is selected; does nothing to a script |
| List | `x` | Stop the selected agent (`x` on main or on a script is a no-op) |
| List | `ctrl+x` then `ctrl+k` | Stop all agents (only while the list has focus on Agents; no-op on Scripts; `ctrl+x` alone stays Pi's copy key elsewhere) |
| List | `Esc` | Return to the editor without stopping anything; a printable character also returns to the editor and is kept |
| Agent view | `Enter` | Send the editor text to that agent (running: `steer`, finished: resume same session) |
| Agent view | `Esc` | Back to the list (never stops the agent or aborts main) |
| Agent view | `PgUp` / `PgDn` | Scroll the conversation transcript; reaching the bottom resumes live tail |
| Agent view | `ctrl+u` | Clear the agent editor draft |

Focus hints: `↓ to select an agent` while the editor has focus (or `↓ to see scripts` when
only scripts are running);
`enter to view · x to stop · ctrl+x ctrl+k to stop all · ←/→ scripts · esc to go back` on the Agents
tab and `←/→ agents · esc to go back` on the Scripts tab (narrow widths shorten without cutting
`esc back`). The same tabs and hints appear in the list below an opened agent view. Stopping shows
`Stopped <name>: <task>` or `Stopped N agents: <task>, <task>`.

The overlay draws the conversation from the agent's first event and then live: tool calls and
results (last 10 streaming output lines while running; long finals folded), assistant partial
text, and title `Agent view · @name · task · state`. Its editor border carries the task title and
placeholder `Message @name…`. The shared list is drawn inside the overlay; selecting main and
pressing `Enter` closes the overlay and leaves focus on main in the list, and `Up` from there
returns to main's editor. Main's editor transcript and drafts, and each agent's draft, survive
switching and closing. The below-editor list stays mounted under the overlay so Pi regular mode
does not clear terminal scrollback.

Step caps: an agent whose handbook has `steps: N` is told once at 80% of N to wrap up, and once
three steps before the cap to return now with what it has. When both are due at the same step (a cap
of 4 to 19) only the last one is sent. A cap of 3 or less has the first notice only. A message that
extends the cap starts both again.

Talking to agents: a message to a running agent is steered (`steer`) and extends its step cap; a
message to a finished agent resumes the same session, taking a slot again. Finished agents stay
listed for five minutes by default (`PI_WORKFORCE_FINISHED_TTL_MS` overrides) and while their
view is open; idle finished agents hold no slot. Slash commands known to Pi or Workforce typed
in an agent view are refused and kept in the editor with `Commands work in main only. esc, then
main, to go back.`; ordinary text starting with a path such as `/home/...` is sent normally.
User messages typed in an agent view are labeled to main as the user's own words and instructions,
built only from messages recorded in the view and kept separate from agent output. A follow-up
result adds context to main without starting a turn unless main has a row waiting on that agent.

The main session can continue a finished agent too: the `subagent` tool takes `resume` with the id
of an agent that is still listed. It is the same resume as above (same session, model and login as
at its start) with one fresh allowance of steps each time, and the result starts a turn like that of
a new agent. Such a message is shown as `main>` in the agent's view and never counts as the user's words. The
call is refused, without an error, for an agent that is unknown or no longer kept, still running,
stopped by the user, of another session or of another role than `agent` names, and for a juror. An
`Issue:` line in the prompt gives the agent the rows it names in place of those it held; without one
it keeps its rows.

An agent that its step cap stopped is cut; one that gave its answer on its last step is not. The
result of a cut agent ends with a note that names the `resume` call, it stays listed for 30 minutes
(longer when `PI_WORKFORCE_FINISHED_TTL_MS` says so), and in that time a new agent of the same role
for the same issue is refused once per cut agent; the same call again passes. A cut agent stays cut
until a run of it, continued by the main session or by the user, ends with an answer: when that run
fails, the note comes again and the 30 minutes start again.

All of this (continuing by the main session, the note, the 30 minutes, the refusal) is only there for
background agents of a main session with a window. An agent that the caller waits for (in an agent, in
print or JSON mode) is gone when it has answered.

While an agent view is open, a main question/select/confirm/input/editor dialog is announced in
the overlay title line (custom extension dialogs are not intercepted).

## `/model-mode [single|anthropic [--provider <name>]|multi [choose]|provider <name>|status] [--project|--all]` and `model_mode` tool inside Pi

Switch all agents between the default `single` mode (every agent inherits the session model and
thinking level), the opt-in `anthropic` mode (default agents use the shared map in
`pwf/data/agent-models.json`), and the opt-in `multi` mode (you pick one model for coding, one for
design and web UI, and one for general work). The main session and `/model` never change. The command works
without a model turn, and the `model-mode` skill tells the model to call the `model_mode` tool
(`{ action: "status"|"single"|"anthropic"|"multi"|"provider", provider?: "<name>", scope?: "all"|"project" }`),
which works in UI, RPC, and print sessions and calls the same code for natural-language asks
("switch the agents to Anthropic models", "Use radius for the Anthropic models", "back to one
model", "use my three models", "which login do my agents use?", "which models do my agents use?").

- `/model-mode status` (also the no-argument form) starts with `Agents use Anthropic models
  through your <provider> login`, in `single` mode with `Agents use the session's model (<model>)`, and in
  `multi` mode with `Agents use the models you picked for their kind of work`, then shows each agent's
  model and thinking level, the provider, and whether the choice in effect is for this project or all projects. It lists
  other logged-in providers that offer the models and what each lacks (`offers all` or
  `lacks <model>`), names any fallback agent and model, and shows per-provider billing lines in
  `anthropic` mode. In `single` mode it also shows per agent what `anthropic` mode would use.
- `/model-mode anthropic [--provider <name>]` and `/model-mode single` write the all-projects
  choice by default. `/model-mode provider <name>` changes only the provider login and preserves
  the mode and agent rows; the `model_mode` tool uses `action: "provider"` with `provider`, or
  `action: "anthropic"` with optional `provider`. Add `--project` to store this project's
  choice, or `--all` to store all projects. The tool takes the same optional `scope` (`all`
  default, or `project`). A successful switch starts with the line that the status
  of the new mode starts with.
- `/model-mode multi` asks three questions the first time: Coding, Design and web UI, General work.
  Each lists the models of the logins you have in Pi, one row per model and login, with a search
  field; the session's model stands first. Esc on any question stops, and nothing changes. After that
  `/model-mode multi` switches at once with the saved picks and says which they are.
  `/model-mode multi choose` asks again with the saved pick preselected, so Enter keeps it; the
  result is the new default. The summary and `status` name the three picks, the agents on each and
  who bills them.
- The picks lie in your own `<agent-dir>/workforce/model-modes.json` (`picks`) and serve all projects.
  `/model-mode multi --project` switches only this project to the mode and uses the same picks. A
  project's file can say `"mode": "multi"`, which asks for your yes like its other choices; picks, a
  provider or agent rows in it count for nothing then, and one line says so. A project that says
  multi while you have no picks leaves your agents on your own settings.
- In multi mode coder, tester, code-design-advisor and deadcode-gardener use the coding pick,
  designer the design pick, and lead, worker, writer, researcher, reviewer and advisor the general
  pick (`work` in `pwf/data/agent-models.json`); the juror and the doctrine-auditor stay on the
  session's model. An agent you hired does general work unless its handbook says `work: coding`,
  `work: design` or `work: general` (`"$PWF" hire --work`). The thinking level is the agent's row, or the next
  lower one that the picked model has; of the rows in your own file only `thinking` counts.
- A picked model that is gone (logged out, or no longer offered) stops the switch and the start of
  the agent, never with another model instead: one line names the model, the login and
  `/model-mode multi choose`.
- A login that one of your own extensions brings works like any other, in every mode: an extension in
  your agent folder, or a package or path in your own `settings.json`, that is switched on. Agents start without
  the extensions of your session, and one on such a login gets exactly the extension that brings it.
  Pi does not say which one that is, so Workforce starts your extensions once more, each on its own
  and for at most 8 seconds, when the list opens, a pick is saved, or an agent is about to start on
  such a login, and remembers the answer. Such a look runs everything that the extension does at its
  start. Workforce looks again when the extension's entry file, its `package.json` or Pi's settings
  change; it does not notice a change in other files that the extension loads.
- A login that a project's extension brings does not work for agents, and its extension is never
  started for this. The list names it with the reason, as it does for a login that two of your
  extensions bring, one that is not the same in your session as in your extension, Pi's own
  llama.cpp, and a model that an extension passes on to others.
- Only you pick. When the model asks for the mode without saved picks, the tool opens the three
  questions for you and they say so; without a window it names the command to type.
- **Your agents use other models or another login only after you said yes in Pi's window.** If your
  settings file is changed any other way, Pi asks you about it first. The values you agreed to are kept
  in `<agent-dir>/workforce/accepted-models.json`. While `model-modes.json` says something else, agents
  and jurors run on what you agreed to, in every kind of session, and one line says so. The question
  shows each value that changes, before and after, what stays, and who bills. It comes once per session
  for the same change, at the start in a window or before an agent starts. `/model-mode anthropic`,
  `multi` and `provider` ask it again each time and change nothing until you answer; `single` works at
  once. `Use these models` counts from then on. `Keep what I agreed to before` puts that back and keeps the
  other text as `model-modes.json.not-used`, then `.not-used-2` and so on. The first question, while there
  is no record, says `No, use my session's model` there, and that is what your agents then run on. Esc is
  no answer: Pi asks again next time. A change that has no effect in the mode that is on stands in
  `/model-mode status`. When the changed `agents` rows take more than 300 lines on a screen 70 columns wide, Pi does not
  ask and does not use the change, and the line says so.
- Without a window nobody is asked, and the file stays as it is. Going to `single` needs no yes: a file
  that says `single`, or is gone, counts at once. When the record is missing or cannot be read, you have
  agreed to nothing yet: after an update from 1.3 with `anthropic` on, for all projects or for one that you
  agreed to, Pi asks you once in the first window, and until then your agents run on your session's model.
- Limits: Pi does not contain the shell. A program that rewrites Pi's own records or Workforce's own
  files, that operates a Pi window, or that calls a model itself, is outside this. So is a yes that such a
  program writes into `approved-hooks.json`. Two variables are for tests: `PWF_AGENT_MODELS_FILE`
  replaces the shipped map, and `PWF_PROVIDER_EXTENSION` gives every agent one more extension. Set
  neither in the environment that you start Pi from. As a hint, plain shell writes to your `model-modes.json` are refused, and so
  are changes of `mode` or `picks` by the model's edit and write tools. When those tools change `provider`
  or `agents` rows, Pi asks you in the window first.
  Such a yes counts when the file is written; until then a second change of it is refused with the reason.
- Provider model ids differ: anthropic and radius use `claude-opus-5-6`, openrouter uses
  `anthropic/claude-opus-5.6`. Each non-session map row resolves per provider from Pi's model
  registry list by model family and version (never `:batch` or `*-latest` aliases, preferring
  exact then family/version then the shortest deterministic id); the ids are looked up anew
  each time. A switch stores only `mode`, `provider` and your `picks`, and leaves the `agents`
  rows you wrote as they are. If the chosen provider lacks a model and the anthropic login is configured and has it, that agent uses the anthropic login for that model and both switch and status name the
  agent and model. If no provider has it, or the chosen provider itself has no configured
  login, the switch is refused, nothing changes, and the error names the agent and model.
- Override files are `<agent-dir>/workforce/model-modes.json` (all projects) and
  `.pi/workforce/model-modes.json` (this project, wins), each JSON with optional `mode`,
  `provider` (default `anthropic`), and `agents` rows (`{ "worker": { "model": "claude-sonnet-5-6", "thinking": "high" } }`).
  They are not manifest payload files, so install, update, and uninstall never overwrite them.
  The shipped map is the one data file under `pwf/data`; handbooks naming model/thinking stay
  refused. Custom project agents use the session model unless they have an override row.
  Change `mode` only with the tool or command: direct edits and bash writes to a
  `model-modes.json` `mode` field are refused with a pointer to `model_mode`, while provider
  and agent-row edits with no mode change remain allowed when the user asks: in your own file with the
  edit tool and your yes, in a project's file also from the shell, as its choices count only after
  your yes to them.
- When the model calls `model_mode` to turn on `anthropic` or `multi` or to change the provider for
  all projects, Pi asks you in the window first, with the models, the logins and the billing, as it
  does for scope `project`. Without a window the tool changes nothing and names the command to type.
  A command that you type in the window is your yes. One on the command line that starts Pi is not, so
  Pi asks as it does for the model. Outside a window, in print, JSON and RPC modes,
  `/model-mode` turns on neither `anthropic` nor `multi` and changes no provider, whoever types it;
  `single` and `status` work everywhere and ask nothing.
- An agent runs on exactly its login and model, in every mode, or it sends nothing and one line says
  why. Its own Pi compares what it found with what was chosen before the first request.
- The choices in a project's file (mode, provider, and each agent's model and thinking) are used
  only when you agreed to exactly these on this computer. Anything else, such as the text of a
  handbook, is not part of them, and choices that leave your agents as your own settings have them
  ask nothing. `/model-mode ... --project` typed in Pi's window is your yes, also to the rows the file
  already has; it names them, and a typed `anthropic --project` takes the login that the file names.
  Otherwise Pi asks before the first prompt: it lists each agent with
  its model, the login that pays and the billing line, and offers `Not now` and
  `Use these models`. Both answers are kept, by project path and a hash of the choices, in
  `<agent-dir>/workforce/approved-hooks.json`; changed choices ask again, and Esc is no answer.
  Your yes also holds only for the login that the question showed: when you or your settings now choose
  another one, when the record of your own settings was gone, or when the answer is from 1.3.1, which did not
  keep the login, Pi asks you once more. One exception: when the login no longer has an agent's model and
  your `anthropic` login has it, that agent uses the `anthropic` login without a question, as in every
  `anthropic` mode. `/model-mode status` names it.
  After a conversion with `--accept-model-rows`, or an edit of the file, one such question is normal.
- Without your yes the project's choices are ignored and the agents run as your own settings say.
  Print, JSON and RPC modes and agents cannot ask. One line in the session says so and names the
  command that agrees; `/model-mode status` also shows what the project would use.
- A yes comes only from a window you sit at. When the model calls `model_mode` with scope
  `project`, Pi asks you in the window. In print, JSON and RPC modes, which any shell command can
  start, `/model-mode ... --project` and the tool are refused when they would change what the agents
  of the project start on, and no answer is recorded. The model's writes to the file with the answers
  are refused as well. The limits are those of the Claude hooks below: a script of its own, or a
  terminal that it starts itself, such as `tmux`.
- Switching to `anthropic` or changing provider validates through Pi's model registry only that
  the chosen provider has a credential and every mapped model resolves (with the checked
  anthropic fallback above); it makes no model call or token-spending network request. If not,
  nothing changes and the message says to run `/login <provider>`, then the same scoped command
  again; no auth file is read or key requested in chat. Switching to `single` never validates a
  login or model list and always succeeds when you type it, even when the project choice was
  `anthropic` and the provider login is gone. A settings file that cannot be read is kept beside the
  new one as `model-modes.json.broken-<time>`, and the answer names it. Every other command says each
  time which file it cannot read, what is wrong with it, and to type `/model-mode single`, or
  `/model-mode single --project` for a project's file.
- Billing lines belong to each provider in use, including an anthropic fallback, and multiple
  lines are joined. For `anthropic` the line is exactly: "Billing: with a Claude subscription
  login, Pi's use is billed per token as extra usage, not from your plan limits
  (https://claude.ai/settings/usage). An API key is billed per token as well." Any other
  provider gets only `Billed by <provider>.`. Both appear in the switch message and in
  `anthropic`-mode status.
- To set the main session's default provider and model (not the agents' mode), use `/model`,
  choose the model, and press `Ctrl+S` to save it for new sessions; `model-mode` never changes
  the main session's selection.
- Running agents and resumed finished agents keep the model/thinking they started with. An agent that
  still waits for a slot starts on what is in force when it gets one. An agent that a running agent starts
  takes the model of that agent as its session's model, also after you typed `single`.
  Agent view titles name the model in `anthropic` and `multi` mode. If login is gone or a model is refused
  when an agent starts, that agent fails naming the model with two ways out: `/login <provider>`
  or `/model-mode single --project` when the project choice holds, otherwise
  `/model-mode single --all` or `/model-mode single` as appropriate; runtime never falls back
  silently.

## `/org`

Shows discovered project/user agent handbooks, tools, readonly, and spawn flags. Role routing lines are also included in the run system section.

## Gate, senses, and jury behavior

The classifier reads `pwf/data/task-kinds.json` (7 task kinds, 6 senses including `smell`/`intuition`, `work` jury-only). At a finished turn the gate compares the pre-answer docket and reply claim trips with the turn's channel counts, independently of closure keywords; a missing channel gets one `main` correction. The ASKS count checks multi-request prompts before the sense gate, plan turns are checked for naming the row and intended action, and promise-stop catches promised work that ended. The jury seats from the docket, claim trips, and blind/audit samples; a read-only `juror` receives the ask, reply, tool evidence and, when the session has earlier turns, a record of them of at most 12,000 characters, and a `no` drives at most three bounded continuation rounds. The record says whether it holds the whole session: not when something was left out, after `/tree` left turns behind, or in a session made from another one. That earlier text stands in the command line of the juror's process while it runs, and in the juror's own session file, also when you started Pi with `--no-session`. Thresholds live in `pwf/data/thresholds.json`.

Gate, ledger, and jury records live under `.pi/workforce/gate/`, `.pi/workforce/ledger/`, and `.pi/workforce/jury/`. Whenever a session writes a record and there is no `.pi/workforce/.gitignore`, it makes one, so that git leaves out the records and the handoffs in `jobs/`; your agents, skills, settings, and audit files stay visible to git, and files that git already tracks stay tracked. Edit or empty that file to change this; it is written only when it is missing. Git treats ignored records as disposable: `git worktree remove`, and a checkout of a branch that tracks them, delete or replace them without asking, and `git clean -fdx` deletes them, handoffs included. Checklists start empty with a fallback pointer row; the session decomposes asks into rows, earlier open rows are carried into the next message's list, and `[agent-msg]` requests are cleaned, deduplicated, and carried on the same session work list. Plan/work continuation alternates plan and work messages, counts only finished replies (a response that ran tools does not count), offers one continue-or-stop choice at 25 by default and then stops, and stops immediately when the question tool is used. Nothing is written through a linked `.pi`, `.pi/workforce`, or record folder, whether the link leads out of the project or stays in it: the session says so once and goes on without work list and gate. With a link at `.pi` or `.pi/workforce` it keeps no records at all; with one at a single record folder, agent transcripts and the project's settings are still written where their folders are real. The project folder itself may be a link.

To stop tracking records that are committed already, run this in the project folder and commit the result. Your files stay on disk; in another checkout, git deletes its copies when it takes that commit, and refuses the pull while one of them is changed there. The earlier commits still hold them. Leave out `jobs` to keep sharing the handoffs in it; new handoffs stay ignored until you remove `/jobs/` from `.pi/workforce/.gitignore`:

```bash
(cd .pi/workforce && git rm -r -q -f --cached --ignore-unmatch -- asks children gate issues jobs jury ledger owners widen last-good/asks last-good/row-states)
```

## Whose code is in a file

After the first successful `edit` or `write` of a file with both human and AI lines, its result says once per session which are which, by the marks in the commit messages, because human code decides how new code in a file is written:

```text
[workforce] By commit marks in git, this file as it is now: human lines 1-40, 52; AI lines 41-51; other lines are not committed or not marked. Write new code the way the human lines do.
```

At most five ranges are named for each kind. Agents hear it in their own sessions. A file with lines of one kind only gets no report; blank lines and lone brackets do not count as a kind. Nor does a file that is new, renamed since the last commit, binary, over 5 MiB or 10,000 lines, or outside the project.

An AI commit is one whose message has a line that starts with `Co-Authored-By: Claude` and goes on with a model name or `<noreply@anthropic.com>`, with `Claude-Session: https://claude.ai/`, or with `Generated with [Claude Code]`, or that is a subject alone in the form of Pi's auto-commit example: `[pi] ` and at most 50 characters, or 50 and `...`. A person's `[pi] Add GPIO support` without a text below it looks the same and counts as AI. Of a message over 20,000 characters only the end is looked at.

Unmarked commits before the first AI commit count as human. So AI code that was committed without a mark in that time can be named as the lines to follow. Later unmarked commits count as neither. A project settles those in `.pi/workforce/code-origin.json`:

```json
{"unmarked_after_ai": "human"}
```

The other value is `"ai"`. A file that says anything else is ignored, and you are told once. In a shallow clone, what came before the oldest commit is unknown.

Git runs with settings that keep programs named in the project's own `.git` from starting, and has 2 seconds in all. A file for which that is not enough gets no report until Pi starts again; when it is the history that takes too long, no file of that repository does. There is no report either in a repository that borrows objects from another one (`git clone --shared` or `--reference`), or whose `blame.ignoreRevsFile` names more than eight files or one that is missing or not a regular file, nor when the checks before git take over 0.3 seconds. The commits listed in that file are not passed over here. `PI_WORKFORCE_CODE_ORIGIN=off` turns the report off.

Every git that the plugin itself starts, for this report or another check, gets at most 1 GiB of memory; without `/bin/sh`, as on Windows, or where the system does not hold to such a limit, it runs without one.

## Org/audit commands

Set the installed launcher once (from a checkout use `PWF=./bin/pwf`):

```sh
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" roster [--json] --project DIR
"$PWF" org chart --project DIR
"$PWF" issues [--json] --project DIR
"$PWF" ledger --project DIR
"$PWF" checksums [--json] --project DIR
"$PWF" audit [run|survey|design] [--json] --project DIR
"$PWF" conform --project DIR
"$PWF" companion [--json] --project DIR
"$PWF" ratchet --project DIR
"$PWF" stamp [--force] --project DIR
"$PWF" hire --name NAME --description TEXT [--tools read,bash] [--steps 5] [--spawn] [--readonly] [--work coding|design|general] --project DIR
"$PWF" legacy [--apply] --project DIR
"$PWF" convert [--apply] [--accept-agents-md] [--accept-org-chart] [--accept-model-rows] [--copy-handoff NAME] [--project-wins NAME] [--rename-clash OLD=NEW] [--keep-clash NAME] [--text] --project DIR
"$PWF" convert --undo --project DIR
"$PWF" release --review --bump patch|minor|major
"$PWF" handoff check|render|origin <folder>
"$PWF" handoff load <folder> --asks <file> [--tracked-ok]
"$PWF" memory [--project DIR]
"$PWF" memory applied <hash> --file AGENTS.md --words "<quoted words>" [--project DIR]
"$PWF" memory again <hash>... [--project DIR]
```

`memory` lists each line of `.pi/workforce/memory.json` with a short hash and `applied` or `not applied`. `applied` records, for one line, the words in the project's rules file that hold the rule, so that it is no longer sent with every request; `again` takes that back. It refuses a hash that is unknown or fits two lines, words that the file does not hold or that are shorter than 10 characters, and every file but the one that Pi loads from the project's folder. That is the first of `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` and `CLAUDE.MD`; it is only read. A link counts when it leads to another of these files in the same folder (name the link, as Pi does), and is refused otherwise. Line breaks and repeated blanks do not matter when the words are compared.

At the start of each run the plugin looks for the words in the context files that Pi loaded and in the file as it is now, and sends the line when either does not hold them: after an edit, on another branch, or with `--no-context-files`. Pi loads context files when a session starts, so after a new rule in that file the line stops with `/reload` or the next session. The words are compared as text: a rule that was turned into its opposite around them still counts as held.

The record, `.pi/workforce/carried-memory/ledger.json`, holds the sha256 of the line, the date, the file and the words, and git ignores it. A changed line is sent again. A record that is damaged, larger than 1 MB or behind a link is reported, every line is sent, and the command does not write until you have moved it away. A `memory.json` that is damaged or larger than 1 MB is reported and nothing of it is sent.

Exit 1 (`memory.json` or the record is damaged, a link, too large or cannot be written) and exit 2 (wrong arguments, hash, file or words) change nothing. Exit 3 says that the record was written and only the output failed.

`legacy` is dry-run by default and reads only project `.claude/`; `--apply` writes non-conflicting `.pi/` targets and a report. `stamp` refuses differing overwrite without `--force`. `ratchet` refuses recorded count regressions. `hire` never overwrites an existing handbook and rejects model/thinking fields; `--work` says which of your picks the agent uses in multi mode. `release` cuts `VERSION` from commit subjects without rewriting an existing note; `handoff` validates/render/loads versioned `items.json`.

## Convert a Claude project (`pwf convert` / `/skill:convert-claude`)

From an install (or a checkout's `./bin/pwf`), preview without writing, apply only on the
user's yes, then undo if needed:

```sh
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" convert --project DIR
"$PWF" convert --project DIR --apply
"$PWF" convert --project DIR --apply --accept-agents-md --accept-org-chart --accept-model-rows --copy-handoff NAME
"$PWF" convert --project DIR --apply --project-wins NAME --rename-clash OLD=NEW --keep-clash NAME
"$PWF" convert --project DIR --apply --accept-hooks
"$PWF" convert --project DIR --approve-hooks
"$PWF" convert --project DIR --forget-hooks
"$PWF" convert --project DIR --undo
"$PWF" convert --project DIR --check
```

Inside Pi, ask "convert this Claude project to Pi" or invoke `/skill:convert-claude DIR`. The dry
run writes nothing and reports in plain words what converts, what needs a decision, and what does
not carry over.
Secrets in `.mcp.json` are redacted to `${NAME}` placeholders that must be set in the environment
and are never printed. With `--accept-hooks` the project's own
hook commands and `permissions.deny` rules work in Pi too (see below). Open handoffs are
decisions and are copied only when named with `--copy-handoff`; the Claude source stays unchanged
and keeps working beside the converted files. Both `CLAUDE.md` and `AGENTS.md` is a decision:
`--accept-agents-md` merges only the proposed new content into `AGENTS.md` and never writes
`CLAUDE.md`. The org chart `## Roles` table is proposed from converted agents and
`--accept-org-chart` never overwrites an existing chart. Converted agents that name an Anthropic
model and effort/thinking are offered as project rows in `.pi/workforce/model-modes.json` (shown
in the dry run; used only in `anthropic` mode, with `single` mode unchanged). Writing them needs
`--accept-model-rows` (Pi asks once before it uses them); `--accept-model-rows` merges with unrelated rows, provider, and mode,
preserves any existing row that conflicts, and reports it. A project's own skill or agent whose
name clashes with a Pi Workforce shipped name is one decision with three choices: recommended
`--project-wins NAME` (project `.pi/` wins over user/installed copies in Pi 1.12; conversion
writes project `.pi/` only and never the user/shipped copy), `--rename-clash NAME=NEW`, or
`--keep-clash NAME` (the safe default). `--project-wins all` selects every project-origin clash;
claude-workforce-origin clashes stay "Pi Workforce has its own". Leftover `.claude` body paths
and `.claude/workforce` records are one-line information/counts in the readable report with full
details in JSON; `--check` prints paths already missing in the Claude source separately as
"already missing in the Claude project" and only fails on real faults. `--check` also validates
each carried hook/guard, and when you approved exactly this list it runs each once per dedupe key in
the project directory (never a synthetic `/tmp` project) with `CLAUDE_PROJECT_DIR` set, the hook's unchanged shell/argv/env and a harmless
synthetic event payload on stdin, using its timeout or event default capped at 5 seconds.
A check is never an approval: hooks of a list you did not approve, such as in a downloaded project,
are not run, and none is run from inside Pi. The converter itself writes no files. Unsupported events, tools, or async guards stay listed as not enforced in
Pi. It reports missing/not-executable/not-regular/symlink/not-readable
scripts, non-starting (exit 126/127 or spawn error), timed-out hooks, and script exit codes (exit
2 = block), names each hook id and script/command, and exits nonzero on validation, non-start, or
timeout faults. `--check --json` prints the same result with entry/unique-command/dedupe counts.
Settings give one decision per hook that matters. Apply writes `.pi/workforce/convert-report.json` and `.md`; `--undo`
restores an unchanged `AGENTS.md` or `.pi/workforce/model-modes.json` and removes unchanged
created files, the hook list included, so that no carried hook or deny rule works any more. When the project
has hooks or deny rules, it first asks for a typed `yes`, as `--forget-hooks` does.
Undo restores these two files only, each from its own backup in `.pi/workforce/convert-backup/`, and
removes files only in places where apply creates them. It checks the whole report first: when the
report cannot be read, an entry is not as apply writes it, a backup that is still needed has changed or a
link is on the way, it changes nothing, keeps the approval of the hooks, says why and what you can do, and exits with 1.
After your `yes` it checks everything again, and does only what that second check allows. When a step then
fails, it lists what is undone and what is not. A file you edited since apply stays as it is, and the rest
is undone; `--text` says why it stays and where its backup is. A `model-modes.json` that apply
created is removed when you did not change it, also after a second `--apply`.
A second `--apply` keeps the first backup. When you edited the file in between, or something else is
in the backup's place, `--apply` writes nothing and names that backup: move it to another place and
run the command again. A backup that equals the file is fine. `--apply` also writes nothing when a backup
or the org chart would go through a link, and it adds nothing to an `AGENTS.md` that is not UTF-8, or to a
`model-modes.json` that names a key twice.

### Claude hooks and deny rules in Pi

`--apply --accept-hooks` writes `.pi/workforce/claude-hooks.json` (mode `0600`); the hook scripts
stay where they are. Without `--accept-hooks` nothing is carried. Commit the file: a clone or
another git worktree has no hooks and deny rules without it. When a project has Claude hooks or deny
rules and no list, or its `.claude/settings.json` changed after the conversion, one line at the start
of a session says so.

A session may not change that file: the write tools and the usual shell commands that would write,
move or delete it or its folder are refused. `git clean` and `find -delete` are refused only when they
reach it. In a partial clone, or where git's settings cannot be read, git cannot tell, so there every
forced `git clean` is refused. What gets past that is noticed: the agent folder keeps a record of the deny rules and hooks a
project has, and when the file is gone or has lost one of them, Pi stops every call that can change or
start something. Reading goes on, and so do the commands that bring the list back, as far as the known
deny rules allow. The ways out, in this order:

1. Bring it back: `git stash pop` (after `git stash -u`), `git switch` or `git checkout` to the branch
   that has it, or `git restore`. `git status`, `git log` and `git diff` work as well. The command may
   hold nothing else: no other program, no variable, no redirection.
2. Convert again: `pwf convert --apply --accept-hooks --project 'DIR'`.
3. Accept a shorter list: answer the question that Pi asks with your next message, or use `--approve-hooks`.
4. Give the guards up: `pwf convert --forget-hooks --project 'DIR'` in a terminal outside Pi. It lists
   the deny rules and the number of hooks that stop protecting the project and waits until you type `yes`.
   It only drops the record and changes no file of the project; `--undo` asks the same and also takes the
   converted agents and skills away.

A new project in the folder of an old one needs none of this: when nothing of the conversion and no
Claude hook is left, a new session in a window drops the record and says so in one line.

A hook that Pi cannot run does not run and stops nothing else: one with a matcher that is longer than
1000 characters or can take too long to try, a command of more than 2000 characters (put it into a
script), or a timeout that is no positive number. The conversion, the approval question and the start
of each session name it with `NOT PROTECTED`. A list has at most 1 MiB and 1000 hooks.

Hooks run only when you approved exactly this file. The approval is kept outside the project, in
`<agent-dir>/workforce/approved-hooks.json` (mode `0600`: project path, sha256 of the file, your
answer, date). In a terminal `--accept-hooks` and `--approve-hooks` show every command in full and
wait until you type `yes`; `--undo` takes it back. A list of more than 300 lines cannot be approved.
For a project that came with the file, such as a clone, or when the file changed, Pi lists the commands
before the first prompt and asks: `Run these hooks` or `Do not run them`. Both answers are kept until
the file changes; after a no, one line per session says that the hooks are off. As long as there is
no answer, none of the hooks runs and Pi stops the tool calls they check. Print, JSON and RPC modes
and agents cannot ask: approve with `pwf convert --approve-hooks --project DIR`. The model is kept
from approving for you: a shell command it starts has no terminal to type `yes` on, `--approve-hooks`,
`--forget-hooks` and `--undo` are refused inside Pi, and so are its writes to the approval file and
shell commands that change the folder it lies in. Reading there, and naming these options in a text, a
search or a commit message, is fine. This is no wall. A model that sets out to can still write the file with a
script of its own, or start a terminal program such as `tmux`. A script that the same command writes and
runs is looked at; one that is copied or renamed in between, or written by an earlier command, is not. A hook
script that changes later is not asked about again; only the list of commands is.

The hooks are code, not a rule for the model. When event and matcher match, Pi waits, runs all
matching commands at the same time (`sh -c`, project folder, `CLAUDE_PROJECT_DIR` set, the event as
JSON on stdin), and then goes on. A block wins over everything, an "allow" lifts nothing. A
`PreToolUse` command that is missing, not executable, too slow, killed, or answers with more than
1 MiB stops the call; exit 2 or a JSON block stops it; any other exit code lets it go on and shows one line. Every line names the script.
Timeouts when the hook sets none: 600 s, `UserPromptSubmit` 30 s, `SessionEnd` 1.5 s.

- Carried: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`, `Stop`,
  `SubagentStop`, `PreCompact`. Agents run the tool hooks, `SubagentStop` and `PreCompact`.
- A `Stop` hook runs when the work list, the gate and the jury let the turn end. After 8
  continuations in a row without a tool call the turn ends.
- A session in a subfolder uses the hooks and rules of the project above it, up to the git root or
  your home folder. File paths reach a hook as absolute paths, as in Claude Code.
- MCP names: Pi writes `mcp__my_server__x` for `mcp__my-server__x`; `-` and `_` count as equal in
  matchers and deny rules, and the script gets the spelling of the settings.
- A path rule blocks only the paths it names, also through `..` or a symbolic link: `Read(./.env)`
  says nothing about files outside the project, `Read(~/.ssh/**)` and `Read(//etc/**)` do. An `Edit`
  rule covers `write`, a `Read` rule `edit`, `write` and `grep`: a denied file is not searched, and
  its lines are taken out of the result for a folder. Names in `find` and `ls` stay visible, and shell
  commands such as `cat .env` are not checked against path rules.
- A shell rule such as `Bash(rm:*)` looks at every command the text shows: after `sudo`, `xargs`,
  `env`, `timeout` and the like, in `find -exec` and `find -delete`, `$( )`, backticks, `eval`,
  `sh -c`, here documents for a shell, functions, loops, simple variables, and behind options of `git`.
  It is a strong hint, not a sandbox. It does not see what the text does not show: a script file, code
  in Python or Perl, an encoded command, an alias, a name under a pattern (`/bin/r?`). For a hard
  limit run Pi in a container.
- Not protected in Pi: other events (`Notification`, `PostCompact`, `SubagentStart`, ...), tools Pi
  does not have (`NotebookEdit`, `WebFetch`, ...), hooks of type `prompt`, `agent`, `http` or
  `mcp_tool`, a background (`async`) guard, a deny rule for a whole MCP server, the `if` field,
  changed tool input or output, and `CLAUDE_ENV_FILE`. Commands typed with `!` and edits outside
  Pi are not checked, as in Claude Code. The report marks each such hook or rule of a project with
  `NOT PROTECTED IN PI`.
- A project the user did not trust in Pi runs no hook commands. Deny rules start nothing and always
  hold, without an approval too.
- An unusable file stops tool calls. To repair it, delete `.pi/workforce/claude-hooks.json` and
  run `pwf convert --apply --accept-hooks` again; the converter leaves a changed file alone.

## Release/census tooling

```sh
PYTHONDONTWRITEBYTECODE=1 python3 tools/audit_rules.py [--project DIR]
```

Reports manifest file count, agent/skill validation, measured/documented platform counts, provenance counts, and forbidden layout paths.

## Blocks you marked immutable

```markdown
  <!-- origin: user | immutable: true -->
  Your own words.
  <!-- /origin -->
```

In your file both markers start at the first column; an indented marker, as here, is an example and
protects nothing. Neither does a block without its end marker.

Pi's `write` and `edit` tools refuse to change the text of such a block, to delete it or its markers, and
to put two of them in another order; in the session, in its agents and from codemode. The refusal names
the block and its lines. The text around the block stays free. In a file with such a block, `edit` is
also refused when an old text is not there exactly once. To change the block, edit the file yourself.

Write the start marker as shown, `origin` before `immutable`. Blocks do not nest: the first end marker
ends the block. A block may be moved as a whole to another place in the file.

Known limit: shell commands (`sed -i`, `>`, a script) are not checked and can still change the block.

## Heavy queue/background sidecars

The extension overrides Pi's built-in bash tool with an optional `description` string parameter (three to six plain words starting with a verb; no codes, ids, hashes, paths or flags) and delegates execution to `createBashTool`; rendering is inherited from the built-in renderer. Script description precedence is explicit `event.input.description` (sanitized), then a first-line `# ...` comment, then a command fallback that names the script or program (never shell words, and wait-only sleep/kill/tail loops become `Wait for running scripts`). When one bash call tracks more than one script, each row is named from its own process command (for example `Run slow_report.py`, `Run build_index.py`) instead of reusing the command-level description; a description that only says something starts in the background gives way to the per-process fallback, and the guidance asks what the script does.

The extension takes its own programs and data files only from the install it was loaded from: the personal install, or the project's own when that is the one running, which Pi loads only for a project you trust. With a personal install, a `.pi/workforce/bin` or `.pi/workforce/data` that came with a project is never used.

The extension invokes its own `wf-heavy` for heavy bash commands detected at shell command positions (including shell `-c` bodies and shell script file contents; quoted arguments, comments, and heredoc bodies are ignored). Heavy commands run through `wf-heavy run` inside the background wrapper so they wait for machine-wide queue/GPU slots without blocking the parent tool call. Heavy non-test commands and explicit `&` heavy commands auto-background immediately; heavy test commands wrap `wf-heavy run` inside the grace wrapper so quick tests return inline and long ones detach after the grace window. `tool_call` never waits for a heavy slot: on foreground paths (children, no-UI JSON/print, `PI_WORKFORCE_BG=off`) the exported command is a foreground shell wrapper that runs `wf-heavy run`, waits inside the command, captures output to a log, cats it, and exits with the command status (including exit 75 on optional timeout). That wrapper prints no `PWF_BG_PID` and registers no background job; the ticket follows the `wf-heavy run` process, releases when it ends, and dead tickets are pruned by pid/start time (Esc/abort terminates the process tree). Explicit `&` heavy commands on those foreground paths keep background semantics without waiting in `tool_call`. Script test commands (`pytest`, `python -m pytest`, `npm test`, `npm run test`, `pnpm/yarn test`, `node --test`, `cargo test`, `go test`, `jest`, `vitest`, `bun test`, `deno test`, `rspec`, `make test`, `ctest`) and other non-light script commands run for the grace window (`WORKFORCE_BG_GRACE_MS`, default 5000 ms, about 5 s) when `PI_WORKFORCE_BG` is not `off`; quick commands return inline output and status, while long ones detach with a log if still running. Light commands stay foreground. All auto-backgrounded jobs write output under `WORKFORCE_BG_DIR/logs` (default tempdir `workforce-bg/logs`), print `PWF_BG_PID`/`PWF_BG_LOG`, and write their exit code to `<log>.status`; commands ending in `&` are wrapped and registered with `wf-bg-watch`, which receives `--log` and `--exit-file` and includes the exit code plus the last bounded log lines in its notice. In UI sessions tracked background jobs are polled (`WORKFORCE_BG_NOTIFY_MS`, default 1000 ms) and completion wakes the session through `pi.sendMessage` (steer + triggerTurn); next-prompt sampling still reports notices for no-UI and backwards use. With `PI_WORKFORCE_BG=off`, in child agents (`PI_WORKFORCE_DEPTH > 0`), and in no-UI modes (JSON/print), nothing auto-backgrounds: bash runs foreground and heavy commands wait for their heavy slot inside the foreground `wf-heavy run` wrapper, never in `tool_call`. Tickets follow the job process (the wrapped `wf-heavy run` pid for foreground commands) or the tracked background/wrapper pid for background commands, and are reclaimed when the job ends (pid plus `/proc` start time pruning drops dead or recycled pids). `wf-heavy acquire|reown|release|status|sample` plus `wf-heavy run --session S --digest D --label L --lane cpu|gpu --log PATH --request-id R --command CMD` (waits for a slot, runs via `/bin/sh -c` with output to the log, releases the ticket, exits with command status) and `wf-bg-watch add [--log PATH] [--exit-file PATH]|sample|status` are also directly runnable. They never kill, pause, or throttle running jobs. The extension passes `--lane gpu` for clear GPU-heavy commands (blender, cuda/vulkan/rocm/nvcc, torchrun, nvidia-smi, GPU flags, ffmpeg hwaccel/nvenc/vaapi) and `cpu` otherwise. GPU-lane admission waits while the live DRM `gpu_busy_percent` reading is at or above `WORKFORCE_HEAVY_GPU_PERCENT` (default 80) or active GPU-lane tickets reach `WORKFORCE_HEAVY_GPU_JOBS` (default 1, clamped 1..64); `WORKFORCE_HEAVY_JOBS` still caps all active tickets, CPU-lane jobs ignore GPU busy and GPU-lane count, and `gpuSource` is `unknown` with `gpuPercent` null when no reading exists (GPU jobs proceed with a loud unknown-load notice). Acquire/status expose `gpuPercent`, `gpuSource`, `gpuActive`, `gpuLimit`, and `gpuThreshold`. CPU-lane jobs wait while load per thread is at or above `WORKFORCE_HEAVY_CPU_LOAD` (default 0.9) and allow with an unknown-load note when loadavg cannot be read. Optional `WORKFORCE_HEAVY_WAIT_TIMEOUT_MS`/`PI_WORKFORCE_HEAVY_WAIT_TIMEOUT_MS` bounds a wait (`wf-heavy run` exits 75, which the foreground wrapper propagates to the command result); Esc/abort terminates the process tree and dead tickets are pruned. No heavy slot wait happens in `tool_call`. Evaluator helpers `wf-code-eval`, `wf-map`, skill-local `wf-text-scan`/`wf-decompile-id`, and the four evaluator catalogs are installed with the skills.

## Test and evidence commands

```sh
npm test
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -p 'test_*.py' -v
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase1a.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase1b.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase1c.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase2.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/phase3.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/e2e/model_modes.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/run.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/report.py
```

The E2E `/workforce` check uses its `notify` content as completion evidence. In the initial client expectation run, notification/widget delivery occurred but no RPC command response arrived within 15 seconds; this remains an open compatibility observation, not a classified Pi defect. A repeated widget after the notification is optional, not the command-completion contract.
