---
name: model-mode
description: Switch the agents to Anthropic models, back to one model, or show which models my agents use.
---

# Model mode

Pi Workforce has two modes for the models its agents run on:

- `single` (default): every agent uses the session's model and thinking level.
- `anthropic`: each default agent uses its row in the shared model map. The main session keeps the model selected with `/model`; the mode never changes it.

Use the command directly; it does not start a model turn:

```text
/model-mode status
/model-mode anthropic
/model-mode single
/model-mode anthropic --project
/model-mode single --all
```

`/model-mode anthropic` and `/model-mode single` write the all-projects choice by default.
A project choice wins over the all-projects choice. `--project` writes this project's choice;
`--all` writes the all-projects choice. `status` shows each agent's model and thinking level
and says whether the choice in effect is for this project or for all projects.

The shared Anthropic map is `pwf/data/agent-models.json` (installed under
`workforce/data/agent-models.json`). Do not put model or thinking fields in agent handbooks;
those remain refused.

Overrides live outside the installed payload and updates never overwrite them:

- all projects: `<agent-dir>/workforce/model-modes.json`
- this project: `.pi/workforce/model-modes.json` (wins over the user file)

Each file is JSON with optional `mode`, `provider` (default `anthropic`), and `agents` rows:

```json
{
  "mode": "anthropic",
  "provider": "anthropic",
  "agents": {
    "worker": { "model": "claude-sonnet-5-6", "thinking": "high" }
  }
}
```

Custom project agents run on the session model unless they have a row in `agents`.

Switching to `anthropic` checks only that Pi has a credential for the provider and that every
mapped model is in Pi's model list, through Pi's model registry (no model call). If not, nothing
changes: run `/login anthropic`, then `/model-mode anthropic` again. Never paste an API key into
chat. On switching, quote Pi's current warning exactly: "Anthropic subscription auth is active.
Third-party harness usage draws from extra usage and is billed per token, not your Claude plan
limits. Manage extra usage at https://claude.ai/settings/usage. Disable this warning in
/settings." That warning applies to a subscription login; an API key is billed per token anyway.

Agents started after the switch use the new mode. Running agents and resumed finished
agents keep the model and thinking level they started with. If a login is gone or a model
is refused when an agent starts, that agent fails naming the model; the two ways out are
`/login <provider>` or `/model-mode single`. Nothing falls back silently.
