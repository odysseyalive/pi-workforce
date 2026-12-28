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
- **What does not carry over**: hooks and deny rules are listed but nothing enforces them in Pi; secrets in `.mcp.json` are redacted to `${NAME}` placeholders and are never printed, and the user must set those variables in the environment; open handoffs are not copied by default; model and effort fields are dropped from handbooks by the one-model rule (the proposed model-mode rows are the opt-in alternative); `@path` imports, Claude shell-expansion `!` lines, and tool names Pi does not have are listed by file and line.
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
5. **Hooks and tool names**: walk through each hook decision, the deny rules, and the tool names in bodies that do not exist in Pi; rewrite or add a Pi extension guard only where the user chooses.
6. **Name clashes**: for each project-origin skill/agent clash, choose with the user. Recommended: `--apply --project-wins NAME` (repeatable; `--project-wins all` chooses every project-origin clash; it writes project `.pi/` files only and never overwrites Pi's shipped/user copies). Or `--apply --rename-clash NAME=NEW` to convert under a new name, or `--apply --keep-clash NAME` to keep Pi's.

## Verify

Run only the converter's check step, which checks that every converted skill and agent loads in Pi with its description and that every path named in a body exists:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" convert --project /path/to/claude-project --check
```

It prints one line per fault and nothing when clean; nonzero exit means faults to fix. Paths that were already missing in the Claude source are printed separately as "already missing in the Claude project" and do not fail the check. The check also validates and runs each carried hook/guard once per dedupe key in the project directory with `CLAUDE_PROJECT_DIR` set and a harmless synthetic event payload on stdin; running `--check` is your explicit consent to execute those project hook scripts once, and the converter writes nothing. It reports hook id, event/matcher, script or inline command, validation faults (missing, not executable, not regular, symlink, not readable), non-starting (exit 126/127 or spawn error), timed-out hooks, and script exit codes, and exits nonzero on any such fault.

## Finish

Give a short summary of what was converted, what was left as a decision or not carried over, and how to undo:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" convert --project /path/to/claude-project --undo
```

`--undo` restores an unchanged `AGENTS.md` or `.pi/workforce/model-modes.json`, and removes unchanged files created by the converter (including an accepted model-modes file). End by saying the Claude project keeps working unchanged beside the converted Pi project.
