---
name: model-mode
description: Switch the agents to Anthropic models, back to one model, or show which models my agents use.
---

# Model mode

Pi Workforce has two modes for the models its agents run on:

- `single` (default): every agent uses the session's model and thinking level.
- `anthropic`: each default agent uses its row in the shared model map. The main session keeps the model selected with `/model`; the mode never changes it.

Use the `model_mode` tool for every status or switch request. It works in UI, RPC, and print
sessions, runs the same code as `/model-mode`, and does not start a model turn. One call is enough.

```text
model_mode { "action": "status" }
model_mode { "action": "anthropic" }
model_mode { "action": "single" }
model_mode { "action": "anthropic", "scope": "project" }
model_mode { "action": "single", "scope": "all" }
```

`scope` is optional and defaults to `all` for a switch. A project choice wins over the
all-projects choice. `status` shows each agent's model and thinking level, says whether the
choice in effect is for this project or for all projects, and in `single` mode also shows per
agent what `anthropic` mode would use.

Never edit `model-modes.json` by hand to change its `mode` field, and do not tell the model to do
so: direct `mode` edits are refused and pointed back to the `model_mode` tool, which runs the
required login and model checks. When the user explicitly asks to change an override provider
or agent row, edit only `provider` or `agents` and leave `mode` unchanged.

The shared Anthropic map is `pwf/data/agent-models.json` (installed under
`workforce/data/agent-models.json`). Do not put model or thinking fields in agent handbooks;
those remain refused.

Overrides live outside the installed payload and updates never overwrite them:

- all projects: `<agent-dir>/workforce/model-modes.json`
- this project: `.pi/workforce/model-modes.json` (wins over the user file)

Each file is JSON with optional `mode`, `provider` (default `anthropic`), and `agents` rows.
Custom project agents run on the session model unless they have a row in `agents`.

Switching to `anthropic` checks only that Pi has a credential for the provider and that every
mapped model is in Pi's model list, through Pi's model registry (no model call). Switching to
`single` never validates a login or model list and always succeeds. If the `anthropic` check
fails, nothing changes: run `/login anthropic`, then call the tool again. Never paste an API key
into chat.

When the switch message includes the billing line (only when the provider is `anthropic`, not
for radius or other providers), show it as exactly one line:

Billing: with a Claude subscription login, Pi's use is billed per token as extra usage, not from your plan limits (https://claude.ai/settings/usage). An API key is billed per token as well.

Agents started after the switch use the new mode. Running agents and resumed finished
agents keep the model and thinking level they started with. If a login is gone or a model
is refused when an agent starts, that agent fails naming the model; the two ways out are
`/login <provider>` or the command that changes the choice in effect: `/model-mode single
--project` when the project choice holds, otherwise `/model-mode single --all` (or
`/model-mode single` when no override holds). Nothing falls back silently.
