# OpenCode Workforce parity tracker

*Status after 1.5.1: the 2026-12-27 census is closed; the gap under "Open" below remains. The sections after "Current state" are a dated record.*

## Current state

Compared with OpenCode Workforce 0.7.0 on 2026-12-28. Its 0.8.x releases have not been compared.

### Open

| Gap | State |
|---|---|
| Handoff origin without git | A handoff that arrives with a project without git, or whose git has no index file, counts as written here, so nobody is asked (`tracked` in `pwf/bin/handoff_engine.py`). One that is reached through a link does not: it loads only with the user's yes. |

### Closed since the comparison, or missing from it

| Area | Where and test |
|---|---|
| Incident judges | `incidentJurors`, called in `pwf/plugin/index.ts`; `tests/plugin-jury-incident.test.ts`. |
| Blocks marked immutable | `pwf/plugin/directives.ts`; `tests/plugin-directives.test.ts`. Stricter than the source: the markers are protected too. Shell commands are not covered, as in the source. |
| Turn budget and resume | `pwf/plugin/subagent.ts`; `tests/plugin-subagent-stepcap.test.ts`, `tests/plugin-agent-resume.test.ts`. |
| Where a handoff came from | `pwf handoff origin` (`pwf/bin/handoff_engine.py`); `tests/test_handoff_cli.py`. The case without git is open above. |
| `/wrap` publishes | `pwf/commands/wrap.md`, `pwf release --state` and `--ready`; `tests/test_release_cli.py`, `tests/e2e/wrap-prompt.test.ts`. What Pi adds is in the "Release/wrap" row under "Reconciliation closure". |
| Memory ledger | `pwf memory`, `pwf/plugin/memory.ts`; `tests/plugin-memory.test.ts`, `tests/test_memory_cli.py`. Only for Pi's own `.pi/workforce/memory.json`; see "Memory ledger" below. |
| Whose code is in a file | `pwf/plugin/code-origin.ts`; `tests/plugin-code-origin.test.ts`. |
| Only the user or the session closes a typed request | `tests/plugin-side-question.test.ts`, `tests/plugin-final-close.test.ts`; text in `pwf/references/work-list.md`, "What closes a request". |
| Gate on tool rounds; `planned` kept after a work step | `pwf/plugin/index.ts` returns before the gate when the response ran tools, and clears `loop.planned` on a work step. `tests/plugin-worklist-live.test.ts` ("the gate waits for the finished reply and does not judge a tool round", "a row that stays open after its work step is planned again"). |

### Deliberately different

| Difference | Reason and test |
|---|---|
| A session shows and works only its own rows. The queue first came from the unreleased OpenCode branch `worklist-queue`, not from 0.7.0, and also showed quiet sessions' rows. | User decision: other work moves by handoff. `tests/plugin-own-rows.test.ts`. |
| The line on a stale handoff (`pwf/plugin/stale.ts`) gives facts, not an order to update; it omits the current HEAD and handoffs that came with the project. | A prompt that changes with every commit is paid for anew; a project's handoff is not ours to update. `tests/plugin-stale-handoff.test.ts`. |
| The plugin also closes a request that a handoff or blueprint command opened and that got no row. | The command opened it, not the user's words. `tests/plugin-handoff-command.test.ts`. |
| The continuation cap choice is sent once; the source repeats it. | A reply that ignores it must not keep the session running. `tests/plugin-workflow.test.ts`. |
| An earlier message of another session that never got rows stays open, and the loop asks the session about it; the source (`track_message` in `issues.js`) closes it when a later message arrives. | A line too many costs a glance; a request closed too early is lost work, and an error, an aborted turn or a side question can leave one unfinished. No test of its own. |
| A row in an "Issue:" line is numbered by its place in its issue, closed rows counted; the source counts the open ones. | A number that was given out must not come to mean another row. `tests/plugin-row-numbers.test.ts`. |
| A row can be `held`: the user told the session to wait, and only his own go frees it. The source has no hold. | No text pattern told a hold from ordinary words, so the model marks it, with the user's words as proof. `tests/plugin-worklist-hold.test.ts`. |
| Only a file with both human and AI lines gets a report on whose lines they are; the source reports every file. | See "Whose code is in a file" below. `tests/plugin-code-origin.test.ts`. |
| Records are kept out of git by a `.pi/workforce/.gitignore` of their own, and nothing is written through a linked folder of a project; with a link on the way to them there is no work list, gate or jury. | A clone can bring a link that leads out of the project, and records hold the user's words. `tests/plugin-ignore-records.test.ts`, `tests/plugin-linked-folders.test.ts`, `tests/test_linked_folders.py`. |
| `wf-code-eval` only lists the review gates that a project wires; the source also stamps them and sets their guard. It starts neither git nor a gate and writes no mark. | The project decides what a gate runs and where its mark lies, so a stamp ran and wrote by the project's word. `tests/test_installed_programs.py`, `tests/test_planted_repository.py`. |
| No `/owf`; `/handoff PATH` and `/blueprint load PATH` replace `/workforce-handoff` and `/workforce-blueprint`. | `/owf` was the OpenCode name; the others predate the short names. `tests/plugin-handoff-command.test.ts` ("the old names of the two commands are gone"). |

## Source of truth

Pi Workforce is a port of `/home/user/lab/opencode-workforce` at version `0.6.0` (later comparison: see "Current state").
The OpenCode implementation, its skills, and its tests are the behavioral oracle. Claude
Workforce is upstream provenance already carried by that project; it is not a competing
semantic source for this port.

Host API and native-path adaptations are necessary. Mechanism redesigns are not. Pi probes in
`pwf/platform.md` establish what the host can enforce; they do not authorize different
work-list, gate, handoff, blueprint, or closure semantics. Do not modify the OpenCode source
tree.

The existing Phase 0-5 records prove that a Pi implementation exists and that its own tests
pass. They do not prove a true OpenCode Workforce port. Completion claims remain suspended
for the areas below until source-compatible behavior has a Pi test that fails when parity
breaks.

This is an initial confirmed-deviation inventory, not a full mechanism census. Before calling
the port complete, reconcile every applicable row in the OpenCode `plan/conversion-inventory.md`,
`plan/mechanism-manifest.md`, and `owf/provenance.md`.

## Confirmed deviations

*Initial inventory of 2026-12-27; closed by "Reconciliation closure" below.*

| Area | OpenCode Workforce mechanism | Current Pi deviation | Required parity evidence |
|---|---|---|---|
| Command surface | `/handoff` writes or picks up a handoff; `/blueprint` authors, tracks, or revises a plan (`opencode-workforce/COMMANDS.md`, Commands). | Pi registers `/workforce-handoff PATH` and `/workforce-blueprint PATH` as row loaders only (`pwf/plugin/index.ts`; `COMMANDS.md`). | Installed-Pi command tests for the source command names and modes. |
| Handoff skill | Full write/update/fold/stop/record/pickup workflow in `owf/skills/handoff/SKILL.md`. | `pwf/skills/handoff/SKILL.md` is a short format description, not the source procedure. | Source procedure ported to Pi paths/tools without dropping steps; skill parity checks. |
| Handoff item schema | Entries require `id`, `title`, `ask`, `kind`, and `done_when`; resume entries require `resume`; decisions require at least two options; dependencies and replacements are supported. | `HandoffItem` requires only `id`, `kind`, and `ask`, with a non-source `note` field (`pwf/plugin/handoff.ts`). | Schema fixtures copied from OpenCode `tests/test_handoff.py`, plus invalid-input rejection tests. |
| Handoff JOB rendering | Fixed sections include `## Stopped at handoff`, `## Open items`, and `## Waiting on the user`, plus the job metadata and record sections. | Pi renders `Open`, `Resume`, and `Decisions` only. | Golden JOB.md rendering comparisons. |
| Handoff pickup | Load puts decisions on the list as blocked, refuses a git-tracked handoff without approval, supports the older prose fallback, then marks the handoff consumed and transfers its session/account ownership. | The Pi slash command only appends open rows and deduplicates them. It does not perform the pickup lifecycle. | End-to-end pickup state test covering load failure, duplicate load, decisions, tracked refusal, consumption, and retirement. |
| Blueprint skill | `/blueprint`, `/blueprint track`, and `/blueprint revise` write checked plan files only, with sourcing, independent review, state-record, resume, and no-implementation rules. | Pi has only a checklist parser and a short loading skill. | Full Pi skill plus plan/tracker/revise fixtures; verify that authoring does not implement the plan. |
| Checklist authority | The session writes and updates the checklist; `asks.js` absorbs forward marks, including late marks, without stale files reopening finished work. | Pi creates rows automatically and `closeWithGate` closes every open/working row at once. The continuation prompt does not implement the source checklist update/absorb protocol. | Multi-row tests proving independent `done`, `answered`, `dropped`, and `standing` transitions and late-mark absorption. |
| Finished and open statuses | `worklist-continue.js` accepts the source finished vocabulary and excludes `standing` and `blocked` rows from continuation. | Pi has a smaller status vocabulary; `openCount` counts `blocked`, while `nextLoopStep` selects only open/working rows. | OpenCode `worklist-continue.test.mjs` cases adapted to the Pi module. |
| Stale checklist reconciliation | `liveItems` lets a finished ledger row close a stale file row, never the reverse. | Pi has no `liveItems` equivalent. | Regression where an older checklist says open after a later issue record says finished. |
| Reply handoff | A question or offer in the reply tail is the user's turn and stops continuation (`HANDOFF` in `worklist-continue.js`). | Pi stops only when the custom question tool sets `questionStop`. | Tests for questions, offers, and ordinary non-handoff replies. |
| Continuation cap | At 25, OpenCode sends a continuation instructing the session to present continue/stop choices; it does not silently stop. | Pi emits a notification and returns, ending the loop. | Installed-Pi cap test proving the user receives the choice contract. |
| Promise-stop trigger | `stop.js` detects a reply that promises work and then ends, with conditional, handoff, and real-running-child holds. | No equivalent `unfinished`/`declaredHold` trigger exists in `pwf/plugin`. | OpenCode stop tests adapted to Pi, including false-positive controls. |
| Plan-turn check | `gate.js planCheck` checks that a readable plan names its row and intended action; an absent reply degrades rather than blocking. | Pi's plan/work loop has no plan check. | Plan fixtures for valid, unrelated, actionless, and absent replies. |
| Gate semantics | OpenCode gates the docket, not closure keywords; jury-only work is excluded; its channel meanings and reasons come from `gate.js`. | Pi's `claimsClosure` controls the gate, and its classifier maps touch/taste differently (`pwf/plugin/classify.ts`, `gate.ts`). | Source gate fixtures plus Pi host-channel measurements; no closure based only on a reply keyword. |
| Work-list visibility | OpenCode requires the rendered work list in the reply, including status changes, verdict, and next action. | Pi primarily uses a widget/status/system section; source-equivalent reply rendering has not been demonstrated. | Installed-Pi transcript test showing the required visible block. |

## Port order

1. **Work-tree parity first.** Port checklist statuses, absorption, live-row reconciliation,
   continuation guards, plan checks, and promise-stop behavior with source-derived unit tests.
2. **Command and skill contracts.** Add `/handoff` and `/blueprint` with the source modes;
   retain prefixed loader commands only as explicit Pi additions, never as replacements.
3. **Handoff lifecycle.** Port the full schema, renderer, CLI/skill workflow, pickup,
   consumption, fold-in, and retirement behavior. Pi path and tool substitutions must be named.
4. **Gate and jury integration.** Reproduce source trigger order and semantics using measured
   Pi events. Do not invent a conversation-auto-close shortcut.
5. **Full census.** Reconcile all remaining OpenCode mechanisms and record host-blocked or
   not-applicable rows explicitly, with evidence.

## Current implementation evidence

- The OpenCode source files were read directly on 2026-12-27; no source files were modified.
- The temporary Pi conversation-auto-close patch and its tests were reverted.
- Phase 1c evidence deleted by the aborted temporary test was restored from `HEAD`.
- No parity item in this tracker was closed by the documentation change alone.

## First implementation slice — 2026-12-27

- Ported the pure OpenCode `shouldContinue`, status, effective-issue, and live-item functions
  into `pwf/plugin/worklist-continue.ts`, and `unfinished`/`declaredHold` into
  `pwf/plugin/stop.ts`.
- Adapted all 15 OpenCode worklist-continuation tests and all five stop tests; the full Pi
  unit suite passes 48/48.
- Wired source plan/work text, planned-row tracking, reply-tail handoffs, running-child counts,
  stale-row reconciliation, and cap-choice continuations into `pwf/plugin/index.ts`.
- `tests/e2e/phase1c.py` passes against the installed Pi extension, including the cap-choice
  reply handoff. The old Pi-specific `P1C_*` continuation protocol is no longer the contract.
- This is partial parity only. Promise-stop event wiring, command surfaces, full
  handoff/blueprint workflows, and gate/jury integration remain open.

## Second implementation slice — 2026-12-27

- Added `pwf/plugin/checklist.ts`, porting source `statusWord`/`itemDone`/`stampItem`,
  `openFile`/`readFile`, `absorbFile`/`absorbCarried`/`absorbTitles`, `carry`, `headLine`,
  `ASKS_RULES`, `restoreCarried`, `pruneFile`, `untitledIssues`, pointer close, `opensIssue`,
  and late-mark handling.
- Added 12 adapted checklist tests (`tests/plugin-checklist.test.ts`) and a Pi state-level
  session-write absorption regression: session marks reach the issue record, the file title is
  absorbed, and finished rows are pruned.
- Pi now injects the source checklist rules and file line each turn, absorbs session-written
  checklist marks at turn end, and adopts ownership only for the authorized checklist path.
- Added the new `checklist.ts` and `stop.ts` modules to `manifest.txt`.
- Verification: unit suite 61/61, Phase 1c installed-extension E2E PASS, release/audit checks
  PASS with 61 manifest files.
- Remaining deviation: the Pi issue record is still seeded with split rows instead of the
  source fallback-row plus empty checklist-file lifecycle; event wiring and the full
  handoff/blueprint/gate/jury mechanisms remain open.

## Third implementation slice — 2026-12-27

- Registered `/handoff` and `/blueprint` Pi command aliases that expand the corresponding
  skill blocks through `pi.sendUserMessage(..., { expandPromptTemplates: true })`.
- Retained `/workforce-handoff` and `/workforce-blueprint` as explicit Pi path-loading additions;
  they are not replacements for the source command names.
- Updated `COMMANDS.md`. Verification: unit suite 61/61 and Phase 1c installed-extension E2E PASS.
- The full handoff/blueprint skill procedures, handoff schema/renderer/pickup lifecycle, and
  source-compatible command behavior remain open.

## Fourth implementation slice — 2026-12-27

- Replaced the reduced Pi handoff contract with the source schema: `title`, `done_when`, resume
  and decision validation, banned resume references, dependencies, cycle detection, row-text
  clipping, topological ordering, and fixed JOB.md headings.
- Decision rows now load as `blocked`; resume/open rows load as ordered rows with source text.
- Adapted the Pi workflow and Phase 1c handoff fixture to the source schema. Workflow tests and
  installed Phase 1c E2E PASS.
- Still open: git-tracked refusal, pickup consumption/ownership transfer, fold-in and retirement,
  replaces handling, full source skill procedures, and source-compatible blueprint workflows.

## Continuation loop fix — 2026-12-26

- Pi fires `turn_end` after every model response, tool rounds included, so the loop spent its cap
  mid-work (22 of 25 steps in the reported session). `pwf/plugin/index.ts` now takes a work-list
  step only when the response ran no tools.
- The cap choice is sent once; if the reply does not hand off, the loop stops with the cap notice.
  This deliberately differs from OpenCode, which repeats the choice at each later turn end.
- Evidence: `tests/plugin-workflow.test.ts` and two `phase1c-tools` checks in `tests/e2e/phase1c.py`.
- Still open: the gate in the same handler also runs on tool rounds, and Pi keeps `planned` after a
  work step where OpenCode clears it.

## Skill, senses, and jury reconciliation — 2026-12-27

*Superseded: these findings, `/wrap` and the release command included, describe Pi before "Reconciliation closure".*

Read-only reconciliation of `owf/skills`, `owf/commands`, `owf/references`, `owf/bin`, and the
senses/jury runtime against `pwf/`. No source file was modified. This is the skill/review portion of
the full census named in Port order item 5; it does not close any parity row.

### Skills and commands

The source ships 15 skills and 18 commands. Pi ships 15 skills, but only `blueprint` and `handoff`
share a name with the source, and both Pi files are 8-line stubs (350–447 bytes) against 211- and
305-line source procedures. The other 13 source work skills are absent entirely:

| Missing source skill | Missing payload beyond `SKILL.md` | Missing command / helper |
|---|---|---|
| `text-eval` | 4 references (`text-tells`, `human-markers`, `additions`, `version`) | `/text-eval`, `bin/wf-text-scan` |
| `code-evaluator` | 7 references, 2 bundled agents (`code-design-advisor`, `deadcode-gardener`) | `/code-eval`, `bin/wf-code-eval` |
| `security-evaluator` | 5 references | `/security-evaluator` |
| `ui-design` | 5 references | `/ui-design` |
| `app-demo` | style reference + HTML starter template | `/app-demo` |
| `build-as-you-go` | `scripts/check.py` | `/build-as-you-go` |
| `shared-artifact` | house-style reference + HTML template | `/shared-artifact` |
| `notebooklm-prep` | `copy-boxes.html` | `/notebooklm-prep` |
| `records-code-map` | fronts `bin/wf-map` | `/records-code-map` |
| `working-files` | none | `/working-files` |
| `reconcile-memory` | none | `/reconcile-memory` |
| `decompile` | 4 references, 2 scripts, `bin/wf-decompile-id` | `/decompile` |
| `timezone` | none | `/timezone` |

Pi's 13 other skills (`audit`, `evidence`, `guards`, `heavy-queue`, `jury`, `memory`, `org`,
`peer-message`, `provenance`, `subagent`, `verify`, `workforce`, `worktree`) are Pi-specific support
docs, not substitutes for the source work skills. The source skill payload is 4–160 KB per skill
including its references and helpers; Pi's entire 15-skill payload is about 7 KB of short prose and
ships no skill references or helpers.

Commands: the source ships `/owf`, `/workforce` (full dispatcher/routing), `/wrap`, `/handoff`,
`/blueprint`, plus the 13 work commands above. Pi registers `/workforce` (status and update only),
`/handoff`, `/blueprint`, `/workforce-handoff`, `/workforce-blueprint`, and `/org`. There is no `/owf`,
no `/wrap`, no routing from `/workforce` to audit/org/hire/roster/lint/checksums/etc., and the two
source-named skill commands expand the stubs. The manifest has no `pwf/commands` payload; the installer
would place arbitrary non-plugin/skill/agent `pwf/*` files under `.pi/workforce/`, not a Pi command
discovery path, so command registration needs an installed-Pi carrier proof.

Release/wrap: the source has both `owf/commands/wrap.md` (the interactive census → bump question →
fill cost/measured sections → run suites procedure) and `bin/owf cmd_release` (`release --review`,
`--bump patch|minor|major`, writes `VERSION` and `changes/<version>.md` from commit subjects, never
rewrites an existing note). Pi has neither a `/wrap` command nor a release implementation; `bin/pwf`
and `org_engine.py` have no `release` subcommand. `tests/test_release.py` only checks install/release
assets, not cutting a release.

References: the source ships 8 references (`cost`, `enforcement`, `evaluators`, `handbook`,
`juror-prompt`, `senses`, `verification`, `work-list`). Pi ships 3 references of 321–349 bytes each;
`senses.md`, `evaluators.md`, `juror-prompt.md`, `handbook.md`, and `cost.md` are missing.

Evaluator runtime: Pi's `pwf/plugin/evaluators.ts` is a 27-line deterministic helper tested only by
unit tests and never called by the extension. There are no evaluator catalogs, no `/code-eval`,
`/text-eval`, `/security-evaluator`, or `/ui-design` commands, and no claim in the README/COMMANDS that
they exist. Browser proof is a helper check, not part of the gate.

### Request decomposition and work-list rows

| Surface | OpenCode Workforce | Pi Workforce |
|---|---|---|
| Per-message file | `asks.js openFile` writes `items: []`, `title: ""`, `carried` rows; the session writes each separate ask into `items` before working. The source's `work-list.md` says one row per separate ask, in working order, and the session splits bundled work (a handoff bullet with four things becomes four rows; blueprint one row per open step; job folder one row per open item). | `issues.ts createIssue` calls `asks.ts createAskFile`, which runs deterministic `splitAsks` over line/bullet structure and seeds the checklist and issue with those rows. `checklist.ts openFile` exists with the source empty-file shape but `issues.ts` never calls it. A one-line request becomes one verbatim row, and the injected `ASKS_RULES` says items start empty while the file is already populated. |
| Issue fallback | Source `track_message`/`judge_ledger` records the message as a fallback pointer row (`fallback: true`); it is display-only, never owes a continuation, and `absorbFile` removes it once the session writes real rows. Player-visible rows are the session-written ones; the fallback is shown only when the session wrote nothing. | No `fallback: true` pointer row is created. The auto-split verbatim row is an ordinary row, so `absorbFile`'s fallback cleanup cannot remove it. In this session's `i1` issue the verbatim prompt row remains beside the two decomposed rows; a rewritten checklist appends rather than replacing that seeded row. |
| Decomposition helpers | Handoff writes pre-split `items.json` entries (a bundled bullet is split in the skill); `owf handoff load` loads one row per entry; blueprint and working-files skills specify their own row splitting; the `asks` juror and ASKS line check a multi-request message against its checklist. | Only deterministic line/bullet splitting exists. Handoff and blueprint skills are stubs, there is no working-files job-folder skill, and no `asks` juror/ASKS check. Compound prose requests, bundled bullets, and semantic parts are not broken down unless the session manually rewrites the file. |

Source tests cover the empty-file/fallback lifecycle wholesale (`asks.test.mjs` openFile items empty, `plugin-asks.test.mjs` fallback removed after two rows land). Pi only tests the standalone `openFile` helper and explicitly tests `splitAsks` auto-splitting (`plugin-state.test.ts`); no installed-E2E test proves empty-file → session decomposition → fallback removal. Required parity evidence: adapt the source checklist lifecycle tests, stop seeding rows in `createIssue`, create the fallback pointer row, and make the turn show the work list from session-written rows.

### Agent and peer requests

| Surface | OpenCode Workforce | Pi Workforce |
|---|---|---|
| Envelope and words | `peerFrom` reads sender plus the `re=<session8>/iN` reply pointer; `peerWords` strips the transport header and reply instruction (`agent-say ... "<your reply>"`), and renders a long pointer message as `Message from <name>, not read yet (...)`; `opensIssue` treats any peer message as an ask regardless of length or injected-looking header. | `peer.ts` reads only `from`, `depth`, and `body`; it drops the `re` pointer, leaves the reply command and long-pointer text in the row, and has no `peerWords` equivalent. `asks.ts` strips the header via `parsePeerEnvelope` but leaves the rest verbatim. |
| Issue identity/dedupe | `openIssue` stores `peer: { from, re }`; a repeated delivery from the same sender with the same sha (and same `re` when present) updates the existing open issue and increments `repeats` instead of opening a twin (`tests/issues.test.mjs`). | `issues.ts createIssue` always appends a new issue for every `input` event; no peer metadata, no `re` pointer, no duplicate-delivery fold/repeats. The peer-message skill's claim that the payload becomes a row `on the same work list` is not what the input path does. |
| Current work list aggregation | Every turn's checklist carries still-open rows from this session's earlier issues (`carry` into `openFile`/`carryFile`), and the visible work list shows the current issue plus `STILL OPEN FROM EARLIER MESSAGES`. So an agent's incoming request becomes its own issue, is decomposed into rows by the session, and stays aggregated with the active work list; `orderRows` also binds a subagent spawn/order to `Issue: iN items a, b`. | `checklist.ts` has `carry`, `openFile`, `carryFile`, and `headLine` carried handling, but `index.ts`/`issues.ts` never wire them into input/before-agent-start: `createIssue` pre-seeds rows, `checklistPrompt` names only the latest issue, `loadLatestWork` shows only the latest issue, and the widget/system section has no carried earlier work. A peer request therefore opens a new latest issue with one verbatim row and pushes the prior work out of view rather than adding it to the current list. |
| Subagent linkage | `recordSpawn` stores the item keys named by an order; display labels only those rows `working (agent)`; spawn rows live on the issue that asked (not as asks). | Spawn rows live on the current issue, but there is no `orderRows` parsing or per-row `items` linkage; a child's final text is returned to the parent and is not decomposed into work-list rows; the child's request/handback is not folded onto the active checklist. |

Source tests: `peer-rows.test.mjs` (header/reply stripping, pointer text, order rows), `issues.test.mjs` (peer dedupe and `re` pointer), `asks.test.mjs` (carried rows and empty checklist); Pi's only peer test checks `parsePeerEnvelope`, `createAskFile` verbatim row with `from: peer:...`, and a Phase 3 single-message fixture. Required parity evidence: port peer metadata/`re` dedupe and word cleaning, remove pre-seeded split rows, wire carried rows into every turn's checklist and visible work list, and add tests proving a peer/agent request lands as decomposed rows on the current work list without dropping existing work.

### Senses

| Surface | OpenCode Workforce | Pi Workforce |
|---|---|---|
| Classifier | Reads `task-kinds.json`: 7 kinds (`history`, `world`, `behaviour`, `judgment`, `existence`, `incident`, `work`), multi-kind, injected/asking filters, head cap, `work` jury-only | Hardcoded `classify.ts`: 6 unrelated kinds (`inspection`, `modification`, `research`, `verification`, `judgment`, `conversation`) and 4 regex senses. `pwf/data/task-kinds.json` and `thresholds.json` are shipped but never read by runtime or tests. |
| Sense set | Four evidence senses (`sight`, `hearing`, `touch`, `taste`) plus warning senses `smell`, `intuition`; `asks` is a jury question | Only `sight`, `touch`, `hearing`, `taste`; no `smell`, `intuition`, or `asks`. `judgment` adds no sense. |
| Ledger | Records turn tag, four channel counts, calls, and flags; `owf ledger` and `owf flags` expose them | Records digests, attempts/successes for 4 channels, and a turn-end summary; `pwf ledger` exists in docs, but no `flags` surface or per-turn diagnostics command is present in the Pi CLI. |
| Gate | At turn end compares the pre-answer docket with counts, regardless of closure keywords; names kind/channel and offers the honest exit; skips waiting turns; has `planCheck`, promise-stop, and claim trips (`absence`, `universal`) | `claimsClosure` keyword scan plus `openCount`; only gates closure-word replies with an open ask; no plan check, promise-stop, waiting skip, or claim trips. A work request with no closure word never reaches the sense gate. |
| Visibility | Senses are in the prompt/ledger/gate/jury path and named in continuation text | Senses are internal fields in the issue/ledger; no senses reference or skill explains them to the session, and the only normal way to see one is a closure-gate correction. In this repository's current session ledger there are no gate or jury records. |

### Jury and judge review

| Surface | OpenCode Workforce | Pi Workforce |
|---|---|---|
| Seating | `seating.js`: docket from the user's words seats every time; claim trips (`absence`, `universal`, `quantified`, `relayed`, `handback`, `image`); blind 1-in-20 (1-in-5 after write) with `smell`+`intuition`; 1-in-5 audit; thresholds consumed | `verdict.ts shouldSeat` returns `afterGate || issue.kinds.includes("judgment")`; `index.ts` calls `runJury` only after a gate correction (`corrected && …`). No seating module, no sampling, no trips, no thresholds use. |
| Juror definition | `owf-juror` is 98 lines with read/grep/glob permissions, the seven sense questions, four incident questions, and a required reason even for `yes`; abstain is not yes | Pi `juror.md` is 10 lines, `tools: []`, asks only for JSON `ok`/`reason`/`notes`; parser does not require a non-empty reason. |
| What the juror sees | Ask, full reply, full tool evidence with inputs/outputs, docket with per-sense questions and multi-ask checklist | Prompt wrapper with ask, reply, and only `JSON.stringify({counts, tools})` — not tool inputs, outputs, or the tree; the juror has no tools to inspect files. |
| Verdict handling | One `no` sends one continuation naming the reason/notes, shared once-per-turn guard with the gate, re-seats up to the 3-round cap; verdict is recorded, shown once on the next turn, and inspectable with `owf jury --last` | A `no` records three identical juror rounds, leaves asks open, and returns without a corrective continuation. There is no verdict line, no `jury --last` command, no `asks`/`smell`/`intuition`/incident jurors, and no shared continuation guard. |
| Claim trips / multi-ask | Reply claims and multi-request checklists seat the jury; `asks` is checked as its own question | No reply-claim detection and no `asks` docket; the current `asks` checklist is not passed to the juror. |

Net effect: the Pi implementation has a small closure-word gate and a no-tools, after-gate-correction JSON juror. It does not implement the source sense docket, gate semantics, seating rules, or judge review loop. A judge review is effectively unseen because it only runs after a gate correction; an ordinary ask never seats it.

### Test and parity gaps

The source has dedicated tests for `classify`, task-kind parity, `gate`, `jury`, `seating`, `ledger`,
`asks`, and `worklist-continue`. Pi has `plugin-gate.test.ts` for the 6-kind/4-sense rules,
`plugin-subagent.test.ts` for `parseVerdict`/`shouldSeat`, and `plugin-worklist-parity.test.ts`; it has
no source-fixture parity tests for task kinds/senses/seating/jury, no skill/reference/command payload
parity test, and no release-cutting test. The existing Pi tests prove the Pi-specific implementation,
not source parity.

Parity work required before this area can close: (1) port the 15 source skill payloads, 18 commands,
references, and helper scripts/assets with Pi path substitutions named; (2) port `/wrap` and the
`release` CLI behavior; (3) port `task-kinds.json` classification and the 7-kind/6-sense docket;
(4) port source gate semantics, claim trips, promise-stop/plan check, and the seating/jury loop;
(5) adapt the source classifier/gate/jury/seating/worklist fixtures as Pi tests.

## Reconciliation closure — 2026-12-27

All confirmed deviations, the skill/evaluator payload gap, the senses/jury gap, request decomposition,
and agent/peer work-list rows are now implemented in Pi and covered by source-derived tests. No
OpenCode source file was modified.

| Area | Resolution | Evidence |
|---|---|---|
| Command surface | 18 source command markdown files install as `.pi/prompts/*.md` / `<agent>/prompts/*.md`; `/wrap`, `/code-eval`, `/text-eval`, `/security-evaluator`, `/ui-design`, and the rest are available as commands or skills; `/workforce` routes org/skill/release/handoff actions. | `tests/test_payload_parity.py`; Phase 1c E2E |
| Handoff skill, schema, rendering, pickup | Full 305-line handoff skill and 211-line blueprint skill ported; source schema/renderer in `handoff.ts`; `pwf handoff check|render|load` covers validation, ordered rows, decisions blocked, duplicate load, tracked refusal, replacements, and legacy fallback; session-start job/handoff discovery in `heal.ts`. | `tests/test_handoff_cli.py`; `tests/plugin-workflow.test.ts` |
| Blueprint workflow | Source blueprint authoring/tracking/revising skill plus loader; plan-only contract and one-row-per-step rules copied. | `tests/test_payload_parity.py`; `tests/plugin-workflow.test.ts` |
| Checklist authority and statuses | Empty checklist file + fallback pointer row; session-written decomposition; forward/late mark absorption on input and turn end; independent statuses; stale row reconciliation via `liveItems`; no blanket gate closure. | `tests/plugin-request-rows.test.ts`; `tests/plugin-worklist-parity.test.ts`; `tests/plugin-checklist.test.ts` |
| Continuation, plan check, promise-stop, cap | Source `shouldContinue`, reply-tail handoff, plan check, promise-stop (`stop.ts` wired), and cap-choice continuation ported. | `tests/plugin-worklist-parity.test.ts`, `tests/plugin-stop.test.ts`, `tests/plugin-gate-source.test.ts`; Phase 1c E2E |
| Gate semantics | Table-driven 7-kind classifier and source `decide`/`blockingSenses`/`reasonFor` ported; `work` is jury-only; claims and docket are counted from the turn ledger; ASKS line runs before the sense gate. | `tests/plugin-classify-source.test.ts`, `tests/plugin-classify-fixture.test.ts`, `tests/plugin-gate-source.test.ts`; Phase 1b E2E |
| Senses and jury | Source `seating.ts` (docket, claim trips, blind/audit sampling, images, thresholds), `jury.ts` questions/composition/verdict record/continuation, read-only juror handbook with evidence, 3-round no cap, and inherited model/thinking. | `tests/plugin-seating.test.ts`, `tests/plugin-subagent.test.ts`; Phase 2 E2E |
| Request decomposition and work-list visibility | Session starts from empty items and splits bundled asks into rows; fallback pointer replaced by real rows; carried earlier rows aggregate into each turn; visible work-list block added to the system prompt; reply rendering instruction is in the prompt. | `tests/plugin-request-rows.test.ts`; Phase 1a E2E |
| Agent/peer requests | `[agent-msg]` words cleaned, `re` pointer retained, repeated delivery folded, peer metadata stored, cleaned peer request becomes an issue whose rows/carried work stay on the active list; `orderRows` binds subagent orders to named rows. Pi differs from the source here: a row is numbered by its place in its issue, closed rows counted, not among the open ones. | `tests/plugin-request-rows.test.ts`, `tests/plugin-row-numbers.test.ts`, `tests/plugin-guards.test.ts`; Phase 3 E2E |
| Release/wrap | `pwf release --review|--bump|VERSION` implements the source commit-subject census and never rewrites an existing note; `/wrap` prompt template carries the Pi suite commands. Since 2026-12-29 it commits, asks once, then pushes and publishes, as the source does now; `/wrap commit`, which only commits, is an addition of Pi, and "commit only" in the question writes no version. Also additions of Pi: `pwf release --state` and `--ready` (read only: what is in the way, an unfinished release, all unpushed commits, the names of the last release), the note drafted in git's own folder and shown before the question, the draft's file `head` with the commit that was shown and tested and where its push goes (anything else stops, or goes through the suites again), the comparison of the release commit with what `pwf release` wrote, a second run that finishes a release, and a refused push that takes its tag back. | `tests/plugin-guards.test.ts`; `tests/e2e/wrap-prompt.test.ts`; `tests/test_release_cli.py` |
| Evaluator catalogs | `text-eval`, `code-evaluator`, `security-evaluator`, `ui-design` with all references, bundled agents, helpers (`wf-text-scan`, `wf-code-eval`, `wf-map`), and commands installed. | `tests/test_payload_parity.py` |
| Timezone | Pi-native project `.pi/workforce/timezone` file validated and injected into shell calls by the extension. | `tests/plugin-timezone.test.ts` |

## Host command and audit port — 2026-12-27 (continuation)

*Its list of parts still to port was closed by "Audit census and browser proof closure".*

Continued the remaining mechanism census with the host commands named in the handoff. The
following source-derived modules now live under `pwf/audit/` and are exercised by adapted
OpenCode tests: `chart`, `checkrun`, `census`, `cli`, `dead_scripts`, `design`, `hire`,
`ledger`, `lint`, `org`, `org_chart`, `passages`, `preflight`, `probe`, `ratchet`, `release`,
`roster`, `skill_match`, `stamp`, `survey`, and `verdicts`. The Pi command surface now also
exposes `doctor`, `flags`, `jury --last`, `hooks`, `lint`, `preflight`, `map`, `personnel`,
`checkrun`, `skill-match`, `passages`, `census`, `retire`, and `update --check`; `retire` uses
the project ownership record and refuses hand-edited or unowned files. `pwf/data/org-config.md`
is copied with the native path substitutions.

Verification: all 134 TypeScript tests pass, all 328 Python tests pass (including 16 adapted
`tests/test_source_*.py` modules), and `tools/audit_rules.py` reports 171 manifest files with no
forbidden layout paths. `tests/test_host_commands.py` and the additions to
`tests/test_update.py` cover the new Pi CLI behavior.

This closes the named host-command slice but does not declare the whole OpenCode census
complete: `apply`, `canary`, `companion`, `conform`, `org_sync`, bridge/map parity, the live
probe/browser path, and the release cut still require their own port and evidence; no release
was pushed or cut in this continuation.

## Work-list request-loss fixes — 2026-12-27

Ported the 2026-12-27 OpenCode request-loss changes into the Pi runtime:

- `opensIssue` now admits every typed message (including messages under twelve words), excludes
  injected preambles and `(no reply)` notices, and admits peer envelopes.
- Short messages receive `briefLine` instead of the full `ASKS_RULES` text; a fallback-only
  user message is counted in the project index, while peer/child messages are not.
- `absorbCarried` accepts marks on fallback-held rows (`done` closes them; an unfinished mark
  takes the row over and clears `fallback`); carried fallback rows are listed after real work.
- An unmarked message gets one `reminderLine` reminder, persisted as `due`/`told` on the issue.
- `pwf handoff` now rejects a `replaces` list whose rows say different words on `check`/`render`,
  leaves those rows open on `load` with a warning, allows several only for the same words, and
  reports fallback-held user rows in `render` while excluding peer/child rows.
- Pi has no session issue cap, so the OpenCode 40-issue trim defect does not apply; the regression
  test keeps forty-five open issues. The `items.json` shape and row text limit stay unchanged.

Evidence: `tests/plugin-request-loss.test.ts`, `tests/plugin-checklist.test.ts`,
`tests/test_handoff_cli.py`; all 143 TypeScript tests and 330 Python tests pass, and the
installed Phase 1a–1c E2E checks pass after local-checkout update handling was restored.

## Audit census and browser proof closure — 2026-12-27

The remaining OpenCode `owf/audit` mechanisms are ported under `pwf/audit/`:
`apply`, `canary`, `checksums`, `companion`, `conform`, `hooks`, `org_sync`, and `retire`
joined the modules listed above; 21 adapted source test modules now cover the audit
surface (source `test_apply`, `test_canary`, `test_companion`, `test_conform`,
`test_org_sync` added to the 16 already present). All pass.

The bridge/map mechanisms are dispositioned as native adaptations already present:
`pwf/bin/legacy_bridge.py` is the read-only Pi bridge and `pwf/bin/wf-map` is the ported
map helper; the source bridge's `.opencode/` writes are forbidden in Pi (native layout is
`.pi/`), so its host-writing half is not applicable. The live browser proof exercised
`mcp__e2e_proof_mcp__browser_navigate`, `browser_snapshot`, `browser_click`,
`browser_evaluate`, and `web_fetch` against the local fixture, observing the click result
`E2E_PROOF_MCP_BROWSER_OK`; evidence is `tests/e2e/evidence/browser-proof/result.json`,
the fact is recorded in `pwf/platform.md` as `P11.BROWSER`, and `tests/test_browser_proof.py`
guards the record.

Remaining handoff work at that date (releases have been cut since): fill the release note's cost/measured sections, verify the full
suite on the release commit, and cut the release (no push until explicitly authorized).

## Work-list duplicate/continuation and visible senses/jury — 2026-12-27

- Carried rows and absorb matching now normalize whitespace, so the same ask with double/single
  spaces is deduped and a carried mark closes every matching record. Work-list rendering filters
  standing/finished carried rows and dedupes by issue + normalized ask.
- The turn-end work-list loop now includes open carried rows from the current checklist when
  their home issue is still open and not finished/standing; `tracked` fallback rows do not owe a
  continuation.
- Visible transcript lines are emitted for each finished turn: `Stop says: GROUNDING ...` and
  `Stop says: WIDEN ...` (`widenline.ts`, `stoplines.ts`), and juror verdicts render with
  verdict, reason, seats and trips (`juryline.ts`). Gate, plan, asks, promise and jury
  continuations now display as `Stop hook reported a problem` entries instead of being hidden.

Evidence: `tests/plugin-visibility.test.ts`, `tests/plugin-request-loss.test.ts`, Phase 1b/1c/2
installed E2E, and 152 Node tests passing.

## Work-list five-row queue — 2026-12-27

**Changed 2026-12-29, decision of the user:** the port also showed the rows of quiet sessions. A
session now shows and works only its own rows; other sessions' work moves here through a handoff.

Ported the queue behaviour from the agreed spec on the `opencode-workforce` branch `worklist-queue`
(`9112f34`, not part of 0.7.0):

- `pwf/plugin/queue.ts` builds one queue over the current session and quiet ended sessions
  (24h), orders working/current/user/handoff/peer/earlier/waiting rows, shows the first five
  rows plus `and N more items`, and never drops rows by age or count. Decision rows keep
  status `decision`.
- The current asks file receives only the head rows (own as `items`, other sessions as
  `carried` with their session); the continuation loop draws from the whole queue via
  `workable`, keeps plan/work turns and the 25 cap, and records proof on finished rows.
- Closed issues with an unfinished user row reopen on load; index summaries are not trusted
  over the files; foreign carried marks land in the owning session file without making a quiet
  session busy.
- `tests/queue-run.test.ts` drives a scripted session that only marks shown rows and compares
  every row before and after, at default scale and `PWF_QUEUE_SCALE=1` (1722 rows, 60
  sessions, 1000 handoff rows: 0 lost, all workable rows closed).

Verification: 155 Node tests pass (including default queue run), 421 Python tests pass,
Phase 1a–3 E2E pass, `tools/audit_rules.py` reports 183 manifest files.

## Memory ledger — 2026-12-29

Ported from `owf/plugin/memory.js`: only the ledger, for Pi's own `.pi/workforce/memory.json`. A line
that the project holds already is not sent any more (`pwf memory`).

Pi differs from the source in what a record is: not the hash alone, but also the file and the words that
hold the rule there. Only the file that Pi loads from the project's folder counts: the first of
`AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` and `CLAUDE.MD`. Measured with Pi
1.12.0 in RPC mode: `systemPromptOptions.contextFiles` is `[{path, content}]`, empty with
`--no-context-files`, and stays as it was at the start of the session after an edit, a `git checkout`
and a new override file. So the plugin looks into the loaded text and into the file, and sends the line
when either lacks the words.

Left out: the search of the home memory stores and the notice after a memory write. The user chose
that Pi stays out of those stores and that only the small part for Pi's own memory file is built. That
the notice is left out follows from this choice. Claude Workforce itself reminds the user to carry such
rules into the project.

## Whose code is in a file: one difference to the source — 2026-12-30

Pi reports only a file with both human and AI lines, the source every file. The two development sessions agreed on this, not the user: it avoids notes that say little, and does not hold up unmarked AI code as the example to follow.
