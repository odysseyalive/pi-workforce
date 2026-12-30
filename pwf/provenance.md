# Mechanism provenance

No runtime code was imported from the semantic source or runtime donor. Phase 1a/1b mechanisms are Pi-native implementations guided by the approved blueprint.

| Mechanism | Origin | Defect it prevents | Proof |
|---|---|---|---|
| Manifest/ownership installation | Native Phase 1a | Unowned overwrites, unnoticed hand-edit loss, unsafe uninstall | `tests/test_install.py`; `tests/e2e/evidence/phase1a/result.json` |
| Exact SHA-256 and character count | Native Phase 1a | Closing or resuming the wrong user ask | `tests/plugin-state.test.ts`; E2E checksum check |
| Separate numbered/bulleted ask rows | Native Phase 1a | Hiding several requests in one generic checklist item | `tests/plugin-state.test.ts`; E2E two-ask check |
| Evidence-only `done`/`answered` transition | Native Phase 1a | A model marking work complete on its own prose | `tests/plugin-state.test.ts`; E2E prose-closure check |
| Atomic owned JSON and no-follow reads | Native Phase 1a | Half-written files, symlink substitution, silent hand-edit loss | `tests/plugin-state.test.ts` |
| Nonwaiting writer lock | Native Phase 1a | Concurrent index/state overwrite without making light commands wait | `tests/plugin-state.test.ts` |
| Digest-only JSONL ledger | Native Phase 1a | Full prompts, file contents, or replies leaking into telemetry | `tests/plugin-state.test.ts`; E2E ledger checks |
| Raw input → issue → widget/system section | Native use of Pi carriers | Invisible or session-mismatched work | `P01.RAW`, `P02.SECTION`, `P03.RPC_WIDGET`, `P03.WIDGET_LINES`; E2E RPC/restart checks |
| Child/juror early return | Native Phase 1a | Recursive parent bookkeeping in future nested sessions | Structural inspection in `pwf/plugin/index.ts`; nested runtime proof is deferred to Phase 2 |
| Deterministic task/sense classification | Native Phase 1b | Model-dependent or drifting evidence requirements | `tests/plugin-gate.test.ts` classifier cases |
| Tool attempts versus successful channels | Native Phase 1b | Counting blocked/failed tools as proof | `P04.BLOCK`; `tests/plugin-gate.test.ts`; Phase 1b E2E sight count |
| One-shot channel-debt gate | Native Phase 1b on measured P04/P05 carriers | Unbounded corrections and closure without required evidence | `tests/plugin-gate.test.ts`; `tests/e2e/evidence/phase1b/result.json` |
| Gate record before owned completion | Native Phase 1b | Reply prose or an absent record becoming `done` | `tests/plugin-gate.test.ts`; Phase 1b success/capped E2E branches |
| Child spawner with inherited model/thinking | Native Phase 2 | Drift when the session model changes; silent model selection | `tests/e2e/evidence/phase2/result.json`; `tests/plugin-subagent.test.ts` |
| Depth/tool/parent spawn guards | Native Phase 2 | Unbounded recursive agents; IC spawning beyond ceiling | `tests/plugin-subagent.test.ts`; Phase 2 lead/worker refusal checks |
| Read-only no-tools juror and three-round no cap | Native Phase 2 | Tool access during judgment; endless rejection loop | Phase 2 juror yes/no checks; `tests/plugin-guard` verdict checks |
| Advisory heavy queue and /proc sampler | Native Phase 3 | Uncoordinated heavy jobs without killing/throttling work | `tests/test_sidecars.py`; Phase 3 heavy busy-slot check |
| Background pid/start-time watcher | Native Phase 3 | Duplicate or missed completion notices; stale PID reuse | `tests/test_sidecars.py` |
| Protected-path, fetch, stdin, directive guards | Native Phase 3 | Writing forbidden compatibility paths; direct HTTP scraping; stdin hangs; directive edits | `tests/plugin-guards.test.ts`; Phase 3 E2E guards |
| Memory notices and peer envelope rows | Native Phase 3 | Lost carried context and peer requests | `tests/plugin-guards.test.ts`; Phase 3 E2E |
| Org roster/chart and audit/checksum CLI | Native Phase 4 | Invisible roles; unverifiable installation and evidence drift | `tests/test_org.py`; `/org` routing section |
| Read-only project legacy bridge | Native Phase 5 | One-way migration without Claude/OpenCode writes or home reads | `tests/test_legacy.py` |
| Dispatch role/depth guard | Native Phase 3 finish | Out-of-role or over-depth subagent dispatches | `tests/plugin-guards.test.ts`; `tests/e2e/evidence/phase2/result.json` |
| Automatic `&` background wrapping/submit/sample | Native Phase 3 finish | Detached jobs disappearing without completion notice | `tests/plugin-guards.test.ts`; `tests/e2e/evidence/phase3/result.json` |
| Deterministic evaluator/browser-proof helpers | Native Phase 2/4 finish | Unsupported browser-proof claims | `tests/plugin-guards.test.ts` |
| Release census and assets | Native Phase 4 finish | Missing license/docs/assets or forbidden model fields/paths | `tests/test_release.py`; `tools/audit_rules.py` |
| Model modes (`single` default, opt-in `anthropic` map) | claude-workforce per-agent model table carried in MODES.md (2026-12-28) | Model drift, silent fallback, handbooks hard-coding models, updates clobbering overrides | `tests/plugin-model-modes.test.ts`; `tests/e2e/model_modes.py`; override preservation in `tests/test_update.py` |
| Model mode `multi` (three models the user picks: coding, design and web UI, general work) | the user's request (2026-12-28) | Agents on models or logins the user did not pick: picks from a cloned project or from the model itself, another model started when a pick is gone | `tests/plugin-model-modes.test.ts` from "multi mode, the first time" on; `hire --work` in `tests/test_org.py`; the `work` check in `tests/test_host_commands.py` |
| Record of the models the user agreed to | the user's rule that nothing spends their money without their yes (2026-12-28) | Another login or model after a write to the settings file that no filter saw | `tests/plugin-accepted-models.test.ts`; `tests/e2e/accepted-models.test.ts` |
| Logins of the user's own extensions for agents | the user's request (2026-12-28): pick from all models they are logged in to | An agent on another login or without one, because its own Pi lacks the extension; a project's extension started for it | `tests/e2e/extension-login.test.ts`; "a login from the user's own extension" in `tests/plugin-model-modes.test.ts` |

The `/workforce` RPC command-response behavior remains an open observation recorded in `COMMANDS.md` and `tests/e2e/evidence/failures.jsonl`; it is not used as an enforcement assumption.

## OpenCode 0.6.0 parity rows (2026-12-27)

| Mechanism | Origin | Defect it prevents | Proof |
|---|---|---|---|
| Source skill and command payload | opencode-workforce 0.6.0 `owf/skills` and `owf/commands` | Work skills, catalogs, commands, and helper scripts missing from the port | `tests/test_payload_parity.py`; installed prompt/skill checks |
| Turn budget: last notice, continue a cut agent, one refusal of a new one | opencode-workforce `owf/plugin/turn-budget.js` | Agents cut before they wrote what was done; a second agent that starts the work of a cut one over | `tests/plugin-subagent-stepcap.test.ts`; `tests/plugin-agent-resume.test.ts` |
| Source references and evaluator catalogs | opencode-workforce 0.6.0 `owf/references` and skill references | Reduced 3-line references and no code/text/security/UI evaluation catalogs | `tests/test_payload_parity.py`; skill payload validation |
| List of a project's review gates (`wf-code-eval`) | opencode-workforce `bin/wf-code-eval`, without its mark: Pi Workforce writes none and starts neither git nor a gate | A program of the project's started, or a file written where the project points, by a review | `tests/test_installed_programs.py`; `tests/test_planted_repository.py` |
| `pwf release` and `/wrap` | `bin/owf cmd_release` and `owf/commands/wrap.md` | Releases had no version census or changelog cut from commits | `tests/test_release_cli.py`; `tests/e2e/wrap-prompt.test.ts` |
| Source task-kind classifier and gate | `owf/plugin/classify.js`, `gate.js` | Closure-word gate and 4-sense approximation instead of the 7-kind/6-sense docket | `tests/plugin-classify-source.test.ts`, `tests/plugin-classify-fixture.test.ts`, `tests/plugin-gate-source.test.ts`; Phase 1b E2E |
| Source seating and claim trips | `owf/plugin/seating.js` | Jury never seated from docket, blind/audit samples, or claims | `tests/plugin-seating.test.ts` |
| Source jury contract and read-only juror | `owf/plugin/jury.js`, `owf/agents/owf-juror.md` | No-tools after-gate-correction juror that could not inspect evidence | `tests/plugin-subagent.test.ts`, `tests/e2e/evidence/phase2/result.json` |
| Empty checklist, fallback pointer, and carry | `owf/plugin/asks.js`, `issues.js` | Verbatim ask row pre-seeded and never replaced; earlier agent work dropped | `tests/plugin-request-rows.test.ts`; Phase 1a/1c E2E |
| Peer cleaning, `re` metadata, and repeat folding | `owf/plugin/asks.js`, `issues.js` | Agent requests leaked transport text and opened duplicate issues | `tests/plugin-request-rows.test.ts`; `tests/plugin-guards.test.ts`; Phase 3 E2E |
| Handoff CLI (`check`/`render`/`load`) and session job discovery | `owf/audit/handoff.py`, `owf/plugin/heal.js` | Handoff rows not split or loaded, tracked handoffs not refused, jobs unseen | `tests/test_handoff_cli.py`; `tests/plugin-workflow.test.ts` |
| Blocks the user marked immutable | `owf/plugin/directives.js` (Pi gives no patch before a write, so the texts before and after are compared, markers included) | A write or edit that rewrites the user's own words | `tests/plugin-directives.test.ts` |
| Line on an open handoff behind HEAD | `owf/plugin/stale.js` (Pi adaptation: the line leaves out the current HEAD, so that a commit does not change the system prompt) | An open handoff named an old commit and was read as current | `tests/plugin-stale-handoff.test.ts` |
| Ledger of applied memory lines (`pwf memory`) | the ledger of `owf/plugin/memory.js`, for Pi's own memory file only (2026-12-29) | A rule that the project already holds went on being sent with every request | `tests/plugin-memory.test.ts`; `tests/test_memory_cli.py` |
| Project timezone file | `owf/plugin/tz.js` (Pi project-local adaptation) | Commands and turns ignored the project's time zone | `tests/plugin-timezone.test.ts` |
| Whose code is in a file (`code-origin.ts`, `git.ts`) | `owf/plugin/code-origin.js`, `git.js` at 73ec2fb; said in the result of the edit, shorter, and only for a file with both human and AI lines | New code written after an AI's lines instead of the human's; programs named in a project's own `.git` started by a report | `tests/plugin-code-origin.test.ts` |
| ASKS count and plan/promise continuation guards | `owf/plugin/asks.js`, `gate.js`, `stop.js` | Multi-request replies and promised work ended without one continuation | `tests/plugin-gate-source.test.ts`, `tests/plugin-request-rows.test.ts`; Phase 1c E2E |
