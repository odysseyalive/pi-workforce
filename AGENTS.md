# Pi Workforce — session orientation

Read `plan/pi-workforce.md` in full before acting. It is the build plan, invariants, architecture, and milestone list. Also read `COMMANDS.md` and `README.md` once they exist.

## Where things stand

- **Source-of-truth correction (2026-12-27): this is a port of `~/lab/opencode-workforce` 0.6.0, and its mechanisms must not be redesigned.** The existing phases are Pi host implementation evidence, not semantic parity proof. Read `plan/opencode-parity.md`; its confirmed command, work-tree, handoff, blueprint, gate, and continuation deviations are open.
- **Phases 0–5 are implemented on Pi 1.10.0.** Source-parity reconciliation for the skill/command payload, senses/gate/seating/jury runtime, request decomposition, and agent/peer work-list rows is implemented on 2026-12-27; see `plan/opencode-parity.md` § Reconciliation closure. Phase 0 probes (P00–P10) remain green: 35 measured PASS facts, 0 FAIL, 2 explicit UNAVAILABLE limits. See `pwf/platform.md` and `tests/probes/evidence/`.
- **Phase 1:** project/user installer, ownership-checked atomic work tree, deterministic channels, one-correction gate, question UI, handoff/blueprint, 25-cap plan/work loop. Evidence: `tests/e2e/evidence/phase1a`, `phase1b`, `phase1c`.
- **Phase 2:** child spawner, handbook discovery, inherited model/thinking, depth/tool scoping, spawn rows, read-only juror/no cap, canary, step cap. Evidence: `tests/e2e/evidence/phase2/result.json`.
- **Phase 3:** queued `wf-heavy`/`wf-bg-watch` sidecars, protected-path/fetch/bash guards, dispatch guard for declared roles/depth, automatic `&` and long-script/heavy background wrapping/registration/sampling, memory notices, peer envelopes. Evidence: `tests/e2e/evidence/phase3/result.json` (19 checks).
- **Phase 4:** org/roster/chart, issues/ledger/checksums/audit survey/design/run, conform/companion/ratchet/stamp/hire CLI, 15 skills, 10 agents, payload data/references, `/org` routing lines. Tests: `tests/test_org.py`.
- **Phase 5:** optional read-only project `.claude/` legacy bridge with dry-run/apply, field stripping, conflict/symlink refusal. Tests: `tests/test_legacy.py`.
- **Model modes:** `single` remains the default (every agent inherits the session model/thinking); opt-in `anthropic` mode assigns default agents from one map in `pwf/data/agent-models.json` with provider override and user/project override files that updates never overwrite. Command `/model-mode [single|anthropic|status]` and skill `model-mode`; tests: `tests/plugin-model-modes.test.ts`, `tests/e2e/model_modes.py`, and installer/update override preservation checks.
- Release assets: `LICENSE`, `DOCTRINE.md`, `assets/images/`, `tools/audit_rules.py`; fresh user/project install acceptance in `tests/test_release.py`.
- Known limits: automatic backgrounding covers `&` commands, test commands, heavy commands (through `wf-heavy run`, including heavy shell script bodies), and other non-light script commands after a short grace window (`WORKFORCE_BG_GRACE_MS`, default 500 ms); quick light commands stay foreground; child agents and no-UI JSON/print modes never auto-background and heavy commands wait in the foreground queue; Phase 2 evaluator/browser proof helpers are deterministic, not live browser execution; `/workforce` RPC still relies on `notify` content as completion evidence, not an assumed response.
- Read `README.md`, `COMMANDS.md`, and `pwf/provenance.md` for commands and limits. Reproduce Phase 0 with `PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/run.py` then `report.py`.
- Reproduce Phase 0 with `PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/run.py` followed by `PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/report.py`. See `tests/probes/README.md`.
- The behavioral source of truth is `~/lab/opencode-workforce` (version pinned in the plan). `~/lab/claude-workforce` is upstream provenance carried by OpenCode Workforce, not a competing semantic source. Read them when a mechanism needs porting, but do not modify either and do not import their runtime code.

## Rules that must survive a lost context

- Never write under `.claude/` or `.opencode/`, here or in any project. Never read/write `~/.claude`, `~/.config/opencode`, or `~/.opencode` as part of a run. Optional legacy bridge later is read-only project `.claude/` only.
- Project state lives in `.pi/workforce/`; agent handbooks in `.pi/agents/`; project instructions in `AGENTS.md`; user install under `~/.pi/agent/`. Never create or edit `CLAUDE.md`.
- **Single model by default; opt-in Anthropic map.** `single` is the default mode: no agent, skill, command, or audit question names a model or thinking level, and child `pi` runs inherit the session's provider/model and thinking level. The opt-in `anthropic` mode uses the one table in `pwf/data/agent-models.json` (provider `anthropic`, overridable), not handbooks: a handbook with `model`, `thinking`, or `effort` stays refused. User overrides live at `<agent-dir>/workforce/model-modes.json`; project overrides at `.pi/workforce/model-modes.json` (project wins), and installs/updates/uninstalls never overwrite them. Switching to `anthropic` validates credential presence and the mapped model list through Pi's model registry only (no model call or token-spending network request), must quote Pi's current subscription billing warning (applies to a subscription login; an API key is billed per token anyway), and agent start failures name the model plus `/login <provider>` or `/model-mode single` (never silent fallback).
- **Evidence closes work.** Tickets/asks are not `done` on a reply's word; they need a ledger/gate/jury record or an explicit non-done status (`standing`, `blocked`, `dropped`).
- **No enforcement claim without a measured Pi fact.** Every gate names a `pwf/platform.md` fact produced by a probe in `tests/probes/`. DOCUMENTED facts may not gate. Record negatives and failed expectations too; a probe FAIL is not evidence of a host bug until the expectation is checked.
- **Never block on an absent signal; degrade loudly.** Never block callers on missing transcripts or optional fields; report the limit.
- **Heavy shell jobs wait in a machine-wide queue; queued jobs never kill, pause, or throttle running jobs or agents**, and there is no default timeout. Light commands never wait; a missing or failing sidecar degrades loudly to a notice and runs the command.
- Every test, probe, and demonstration runs with an isolated `PI_CODING_AGENT_DIR` and temporary `HOME` so the real `~/.pi/agent` and `~/.agents/skills` are untouched. Keep temporary artifacts inside the repo or a temp dir and clean them up.

## Working discipline

- Small vertical slices; prove each with a probe or fixture that fails when the mechanism breaks.
- Do not mass-rewrite ported code. Prefer Pi-native TypeScript extension runtime plus small Python sidecars; keep the Python 3.6 floor for shipped scripts.
- Update `AGENTS.md` and `plan/pi-workforce.md` status/evidence when a milestone closes; the files are the state record, chat history is not.
- Use `e2e-proof-mcp` browser tools for any browser-facing verification; clean up screenshots/temp files afterward.
