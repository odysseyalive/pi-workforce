---
name: model-mode
description: Switch the agents to Anthropic models, back to one model, or show which models my agents use. Also switch them to the three models I picked for coding, design and general work (multi mode), or choose the provider login they use.
---

# Model mode

Pi Workforce has three modes for the models its agents run on:

- `single` (default): every agent uses the session's model and thinking level.
- `anthropic`: each default agent uses its row in the shared model map through the chosen provider login. The main session keeps the model selected with `/model`; the mode never changes it.
- `multi`: each agent uses one of three models that the user picked, for coding, for design and web UI, or for general work. The main session keeps its model here too.

Use the `model_mode` tool for every status, switch, or provider request. It works in UI, RPC,
and print sessions, runs the same code as `/model-mode`, and does not start a model turn. One call
is enough. In words, "Use radius for the Anthropic models" means choose provider `radius`
(`"action": "provider"` with `"provider": "radius"`, or `"action": "anthropic"` with
`"provider": "radius"`), and "which login do my agents use?" means `"action": "status"`.

```text
model_mode { "action": "status" }
model_mode { "action": "anthropic" }
model_mode { "action": "anthropic", "provider": "radius" }
model_mode { "action": "anthropic", "provider": "radius", "scope": "project" }
model_mode { "action": "provider", "provider": "radius" }
model_mode { "action": "provider", "provider": "radius", "scope": "all" }
model_mode { "action": "multi" }
model_mode { "action": "multi", "scope": "project" }
model_mode { "action": "single" }
model_mode { "action": "single", "scope": "all" }
```

The same commands work from the prompt: `/model-mode status`,
`/model-mode anthropic --provider radius --project`, `/model-mode provider radius --all`, and
`/model-mode single --project`.

## Multi mode

Only the user picks the three models. `"action": "multi"` uses the picks they saved before, after the
user agreed in the window; when there are none, it opens three questions for them in Pi's window. It takes no model from you: do not
suggest one in the call, and do not write `picks` into a file, which is refused. Without a window and
without picks, tell the user to type `/model-mode multi` in Pi's window. To pick other models they
type `/model-mode multi choose`: Enter keeps a pick, Esc stops and changes nothing. The picks serve
all projects; `"scope": "project"` switches only this project to the mode.

A login that one of the user's own extensions brings works too; one that a project's extension brings
does not, and the refusal names the reason. Pass it on, and do not move extensions around for it.

The answer and `status` name each pick with its agents and who bills it. A hired agent does general
work unless its handbook has the line `work: coding`, `work: design` or `work: general`; add it when
the user asks (`"$PWF" hire --work design` writes it for a new one). When a picked model is gone, the agent
does not start: pass on the line that names the model, the login and the command.

## Scope, providers and files

A switch to `anthropic` or `multi` and another provider need the user's yes: the tool asks them in
Pi's window. After a no or without a window nothing changes; then tell the user the command from
the answer, and do not ask again or type it for them. `single` and `status` ask nothing.
A change of the all-projects file that the user has not agreed to is not used: agents stay on what they
agreed to before, one line says so, and Pi asks the user in its window. Until they answer, only
`single` changes anything. Pass that on; do not write the file another way, and leave
`accepted-models.json` beside it alone.

`scope` is optional and defaults to `all` for a switch. A project choice wins over the
all-projects choice, once the user agreed to it: with scope `project` the tool asks them in the
window. Without a window, or after a no, nothing changes; then tell the user to type the
`/model-mode ... --project` command from the message themselves. Never type it for them. Provider-only (`provider`) changes only the provider login and preserves the
mode and agent rows; switching `anthropic` may also choose a provider. Status and every successful
switch start with one line for the mode, in `anthropic` mode with the exact line
`Agents use Anthropic models through your <provider> login`, then show the mode, choice, provider detail, and per-agent models and thinking. `status` in `single`
mode also shows per agent what `anthropic` mode would use. Status also lists the other logged-in
providers that offer the models and what each lacks (`offers all` or `lacks <model>`).

Provider model ids differ: anthropic and radius use `claude-opus-5-6`, while openrouter uses
`anthropic/claude-opus-5.6`. Rows are resolved per provider from Pi's own model list by model
family and version, never choosing `:batch` or a `*-latest` alias, and looked up
anew each time: a switch writes no model id. Switching provider or `anthropic` checks the chosen provider's login
and every mapped model, and writes nothing if any check fails. If the chosen provider lacks a
model and the `anthropic` login is configured and has it, that agent uses the `anthropic` login
for that model; both the switch message and status name the agent and the model as a fallback
(`Fallback: <agent> uses the anthropic login for <model>`).
If no provider has it, the switch is refused, nothing changes, and the error names the agent and
the model. The chosen provider must itself have a configured login.

Never edit `model-modes.json` by hand to change its `mode` field or its `picks`, and do not tell the model to do
so: direct `mode` edits are refused and pointed back to the `model_mode` tool, which runs the
required login and model checks. When the user explicitly asks to change an override provider
or agent row, use the provider request above or edit only `provider` or `agents` with the edit tool and
leave `mode` unchanged. In the all-projects file Pi then asks the user in the window; after a no the
file stays as it is, so do not try another way. Send one such edit at a time.

The shared Anthropic map is `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/data/agent-models.json`. Do not put model or thinking fields in agent handbooks;
those remain refused.

Overrides live outside the installed payload and updates never overwrite them:

- all projects: `<agent-dir>/workforce/model-modes.json`
- this project: `.pi/workforce/model-modes.json` (wins over the user file)

Each file is JSON with optional `mode`, `provider` (default `anthropic`), and `agents` rows; the
all-projects file also holds the `picks` of multi mode, which count nowhere else.
Custom project agents run on the session model unless they have a row in `agents`.
Switching to `single` never validates a login or model list and always succeeds. If an `anthropic`
or provider check fails, nothing changes: run `/login <provider>`, then call the tool again.
Never paste an API key into chat.

Billing lines belong to each provider in use, including an `anthropic` fallback, and multiple
lines are joined. For `anthropic`, show its billing line as exactly one line:

Billing: with a Claude subscription login, Pi's use is billed per token as extra usage, not from your plan limits (https://claude.ai/settings/usage). An API key is billed per token as well.

For any other provider, show only:

Billed by <provider>.

Both lines appear in the switch message and in the status of `anthropic` and `multi` mode.

To set the main session's default provider and model (not the agents' mode), tell the user to run
`/model`, choose the model, and press `Ctrl+S` to save it for new sessions. `model-mode` never
changes the main session's `/model` selection.

Agents started after the switch use the new mode. Running agents and resumed finished
agents keep the model and thinking level they started with. If a login is gone or a model
is refused when an agent starts, that agent fails naming the model; the two ways out are
`/login <provider>` or the command that changes the choice in effect: `/model-mode single
--project` when the project choice holds, otherwise `/model-mode single --all` (or
`/model-mode single` when no override holds). In `multi` mode the second way out is
`/model-mode multi choose`. Nothing falls back silently at runtime; the only
fallback is the checked `anthropic` login fallback above, reported in switch and status.
