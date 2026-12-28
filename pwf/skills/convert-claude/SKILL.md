---
name: convert-claude
description: Convert a Claude project to a Pi project, including its skills, agents, commands, rules, hooks, settings, and MCP servers. Use when asked "convert this Claude project to Pi", or to migrate or carry over a Claude project into .pi files. Dry run first, ask before writing, then check that the converted skills and agents load.
---

# Convert a Claude project to Pi

**Never open `.mcp.json`, `settings*.json` or `.env` files yourself.** The converter reports them without values. Reading them directly can put plain secret values into the conversation and send them to the model provider; let `"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf" convert` inspect them and show only its redacted report.

Use this skill when the user asks to convert a Claude project to Pi, or uses plain words such as "convert this Claude project to Pi". Dry run first and never write anything until the user says yes.

## Dry run

Run the converter without writing anything. After an install the launcher is at
`"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"` (project scope:
`.pi/workforce/bin/pwf`):

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" convert --project /path/to/claude-project
```

The dry run writes nothing. `--text` prints the readable report. Show the user in plain words:

- **What converts**: skills and their folders, agents, commands, and `.mcp.json` to `.pi/` targets, with path rewrites listed.
- **What needs a decision**: when both `CLAUDE.md` and `AGENTS.md` exist, whether to merge the proposed new text into `AGENTS.md`; `.claude/rules/*.md` text for `AGENTS.md`; the proposed Pi org chart `## Roles` table built from the converted agents; proposed project model-mode rows from converted agents that name an Anthropic model and effort/thinking (written only to `.pi/workforce/model-modes.json` and used only in `anthropic` mode; `single` mode is unchanged); open handoffs; any target conflicts; one decision per settings hook that matters; and one decision per project skill/agent whose name clashes with a Pi Workforce shipped name. Leftover `.claude/...` paths in converted bodies and `.claude/workforce` records are information with a count (details in `convert-report.json`), not decisions.
- **Hooks and deny rules**: with the user's yes (`--accept-hooks`) the project's own hook commands and its `permissions.deny` rules work in Pi as well, for the main session and for its agents. They are plain code, not advice to the model: when the event and the matcher match, Pi waits, runs the hook, and then goes on. A block or a deny rule wins over everything else, and a hook that says "allow" lifts nothing. A guard before a tool call that cannot start or takes too long stops the call. The report names every hook with its event and script and every deny rule. Read out each line with `NOT PROTECTED IN PI`: that hook or rule does nothing in Pi, or less than in Claude Code. See "What hooks do in Pi" below.
- **What does not carry over**: secrets in `.mcp.json` are redacted to `${NAME}` placeholders and are never printed, and the user must set those variables in the environment; open handoffs are not copied by default; model and effort fields are dropped from handbooks by the one-model rule (the proposed model-mode rows are the opt-in alternative); `@path` imports, Claude shell-expansion `!` lines, and tool names Pi does not have are listed by file and line.
- **Name clashes**: for a project's own skill or agent clashing with a Pi Workforce shipped name, the dry run recommends `--project-wins NAME`: Pi gives trusted project `.pi/skills` and `.pi/agents` precedence over user/installed copies (verified on Pi 1.12), so converting to project `.pi/` replaces Pi's copy in this project only. The other choices are `--rename-clash NAME=NEW` and `--keep-clash NAME` (also the safe default with no flag). Clashes from claude-workforce itself stay "Pi Workforce has its own" and are not converted.
- **Safety**: the Claude source tree is never changed, and the Claude project keeps working unchanged beside the Pi files.

## Wait for yes

Answer questions and wait for the user's explicit yes before applying anything.

## Apply

Only after the user says yes, run:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" convert --project /path/to/claude-project --apply
```

Then handle the parts that need judgement one by one with the user:

1. **`AGENTS.md` / `CLAUDE.md` proposal**: show only the new content `AGENTS.md` would gain, then run `--apply --accept-agents-md` only on yes. The converter never writes or edits `CLAUDE.md`.
2. **Org chart proposal**: show the proposed `## Roles` table built from the converted agents, then run `--apply --accept-org-chart` only on yes. It never overwrites an existing `.pi/workforce/org-chart.md`.
3. **Model-mode row proposal**: show the proposed per-agent rows for `.pi/workforce/model-modes.json` (used only in `anthropic` mode; `single` mode is unchanged), then run `--apply --accept-model-rows` only on yes. It merges with an existing file, preserving unrelated rows, provider, and mode; a conflicting existing row is reported and never silently overwritten.
4. **Handoffs**: explain that open handoffs are decisions, not copied by default. Copy only handoffs the user names with `--apply --copy-handoff NAME`. Tell the user the Claude source handoff stays untouched and still counts as open in Claude.
5. **Hooks and deny rules**: show the hooks and deny rules with their script or text, say that these commands will run on this computer by themselves, then run `--apply --accept-hooks` only on yes. Run from inside Pi this writes the list but does not approve it: with the next prompt Pi itself shows the commands and asks the user "Run these hooks" or "Do not run them". Tell the user that this question comes. Never try to approve for the user, and never move, delete or change `.pi/workforce/claude-hooks.json`: Pi then stops all calls that change something until the user answers in a terminal. The scripts stay where they are; only the list `.pi/workforce/claude-hooks.json` is written. Tool names in bodies that do not exist in Pi: go through them, and rewrite only where the user chooses.
6. **Name clashes**: for each project-origin skill/agent clash, choose with the user. Recommended: `--apply --project-wins NAME` (repeatable; `--project-wins all` chooses every project-origin clash; it writes project `.pi/` files only and never overwrites Pi's shipped/user copies). Or `--apply --rename-clash NAME=NEW` to convert under a new name, or `--apply --keep-clash NAME` to keep Pi's.

## Verify

Run only the converter's check step, which checks that every converted skill and agent loads in Pi with its description and that every path named in a body exists:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" convert --project /path/to/claude-project --check
```

From inside Pi the check looks at the hook scripts but runs none of them. To see each one run once with a made-up event, the user starts the same command in a terminal, after approving the list. It prints one line per fault and nothing when clean; nonzero exit means faults to fix. Paths that were already missing in the Claude source are printed separately as "already missing in the Claude project" and do not fail the check. The check validates each carried hook/guard. In a terminal, and only when the user approved exactly this list, it also runs each once per dedupe key in the project directory with `CLAUDE_PROJECT_DIR` set and a harmless synthetic event payload on stdin; a check is never an approval, and the converter writes nothing. It reports hook id, event/matcher, script or inline command, validation faults (missing, not executable, not regular, symlink, not readable), non-starting (exit 126/127 or spawn error), timed-out hooks, and script exit codes, and exits nonzero on any such fault.

## What hooks do in Pi

| Claude Code event | In Pi |
|---|---|
| `PreToolUse` | before a tool call; can stop it, or ask the user (without a window to ask in, it stops the call) |
| `PostToolUse` | after a tool call; its text goes to the model with the result |
| `UserPromptSubmit` | for a prompt that the user or another agent typed; can stop it, the user sees why; its text goes to the model |
| `SessionStart` | `startup`, `resume`, `clear`, `fork`, and `compact` after a compaction; its text goes to the model with the next request |
| `Stop` | when the main session would end its turn and the work list does not continue it; can make it go on, at most 8 times in a row |
| `SubagentStop` | the same, inside an agent |
| `PreCompact` | before a compaction, `manual` or `auto`; can cancel it |
| `SessionEnd` | when the session ends; 1.5 seconds unless the hook sets a `timeout` |

In an agent the tool hooks run as well; `UserPromptSubmit`, `SessionStart`, `SessionEnd` and `Stop` are for the main session only. A hook in a skill's own file is active from the moment the skill is started or its `SKILL.md` is read; one in an agent's own file, while that agent runs.

Not protected in Pi. Tell the user when the report shows one of these:

- events Pi does not have, such as `Notification`, `PostCompact`, `SubagentStart` and `PostToolUseFailure`
- tools Pi does not have, such as `NotebookEdit`, and deny rules for them, such as `WebFetch`; a deny rule for a whole MCP server
- hooks that are not a command: `prompt`, `agent`, `http` and `mcp_tool`
- a background hook (`async`) before a tool call: it runs beside the call and cannot stop it, and what it prints is not passed on
- a path deny rule such as `Read(./.env)` against a shell command (`cat .env`)
- a shell deny rule such as `Bash(rm:*)` against a script or a program that does the same under another name: the rule is a strong hint, not a sandbox
- the `if` field: the hook runs for every call its matcher fits
- what a hook asks for beyond a block, a question or text: changed tool input or output, a session title, `CLAUDE_ENV_FILE`, instructions for a compaction summary
- commands the user types with `!` and edits made outside Pi, as in Claude Code

When a message says that `claude-hooks.json` is unusable, is gone or has lost entries, Pi stops every call that can change or start something. You may still bring it back yourself, with a command that holds nothing else: `git stash pop` after a stash, `git switch` or `git checkout` to the branch that has it, `git restore`, or `convert --apply --accept-hooks --project '<path>'`. A shorter list the user accepts in the question Pi asks with the next message, or with `convert --approve-hooks` in a terminal. To go on without the guards the user runs `convert --forget-hooks` in a terminal; `convert --undo` would also remove the converted agents. For an unusable file: the user deletes it and runs `convert --apply --accept-hooks` again; the converter leaves a changed file alone. A project that came with a `claude-hooks.json`, such as a clone, or whose list changed, runs no hook until the user approved that exact list: Pi asks before the first prompt. Until there is an answer, and in modes and agents that cannot ask, the calls its hooks check are stopped; the user approves in a terminal outside Pi with `convert --approve-hooks --project .`. Deny rules hold without an approval.

When the user looked at the project in Pi and did not trust it, its hooks do not run; its deny rules do.

## Finish

Say that `.pi/workforce/claude-hooks.json` should be committed when hooks or deny rules were carried: a clone or another worktree has none without it. When the settings in `.claude` change later, Pi says so at the start of a session, and the conversion is run again.

Give a short summary of what was converted, what was left as a decision or not carried over, and how to undo:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" convert --project /path/to/claude-project --undo
```

`--undo` restores an unchanged `AGENTS.md` or `.pi/workforce/model-modes.json`, and removes unchanged files created by the converter (including an accepted model-modes file and the list of hooks: after that no hook and no deny rule works in Pi; the scripts and the Claude settings stay). When the project has hooks or deny rules, Pi refuses `--undo` from inside a session: the user runs it in a terminal. End by saying the Claude project keeps working unchanged beside the converted Pi project.
