# Pi Workforce — build blueprint

*Status: Phases 0–5 implemented; production runtime and test evidence are present.
Written 2026-12-26 after reviewing `~/lab/claude-workforce` (1.122.1) and
`~/lab/opencode-workforce` (0.6.0).*

**Parity status: the census of 2026-12-27 is closed, and one gap is open: a handoff that arrives with a project without git, or whose git has no index file, counts as written here, so nobody is asked.** The source's 0.8.x releases have not been compared. The skill/command payload, source classifier/gate/seating/jury runtime, request decomposition, agent/peer work-list rows, and the remaining audit mechanisms are ported and covered by Pi tests (`plan/opencode-parity.md`). The live e2e-proof-mcp browser proof is recorded as `P11.BROWSER`. Earlier 2026-12-27 rows were corrected by that work; this is a port of `opencode-workforce` 0.6.0,
including its mechanisms. The phases alone prove a Pi implementation and its own tests, not
semantic parity. `plan/opencode-parity.md` is the active tracker: its "Current state" says what is open,
closed and deliberately different.

**Host implementation status: Phases 0–5 exist on Pi 1.10.0 (v1.2.0).** All P00–P10 probes pass, with 36
measured PASS facts including `P11.BROWSER`, 0 FAIL, and 2 explicit UNAVAILABLE limits. Evidence includes TypeScript
unit tests, installer/sidecar/org/legacy/release Python tests, installed-extension E2E proofs
for Phases 1–3, release assets, payload data/references, and census tooling. See `pwf/platform.md`,
`tests/`, `tools/audit_rules.py`, and `changes/phase1a.md` through `phase5.md`.


## What this is

A Pi-native port of `opencode-workforce`. The OpenCode implementation, skills, and tests are
the behavioral source of truth. OpenCode is also the closest host shape (a single session model,
a plugin runtime with turn/tool/prompt events, no Claude Code agent directory). Claude Workforce
is upstream provenance carried by OpenCode Workforce, not an alternative semantic source. Host
API and native-path adaptations are permitted; mechanism redesigns are not. Nothing is run
through a compatibility layer: no file under `~/.claude/`, `.claude/`, `~/.config/opencode/`, or
`.opencode/` is written, and no Claude-shaped payload is synthesized at runtime.

The core is **the work tree**: the user's message is split into asks; asks live on a visible work
list and in a checksummed issue record; a turn does not close an ask on its own word; handoffs
serialize the open work and rebuild it on pickup; a blueprint is a growing task list that feeds
the work list when building starts; peer messages become asks on the same list; heavy CPU/GPU
shell jobs wait in a machine-wide queue.

One-model policy: **no agent, skill, command, or audit question names a model or thinking level.**
Everything inherits the model selected in the Pi session. This is what makes the system work with
a local model.

## Runtime note

Pi is not written in Rust. The `pi` executable is a Bun-compiled bundle of TypeScript/Node code;
extensions are TypeScript modules loaded in-process, and built-in tools/extension events run in
that same process. One image-resize helper is WASM (Rust), but the agent and extension runtime is
TS. The heavy-job guard is therefore an extension + Python sidecar (`wf-heavy`) design, not a
Rust kernel module. It can still hold calls before they run and monitor `/proc` directly.

## Invariants

1. **Never write under `.claude/` or `.opencode/`.** Read them only as explicit migration input
   (optional bridge, later).
2. **Native layout.** Project state in `.pi/workforce/`; agent handbooks in `.pi/agents/`;
   project instructions in `AGENTS.md`; user install under `~/.pi/agent/`. Pi loads `AGENTS.md`
   itself; the installer never creates or edits `CLAUDE.md`.
3. **One model, inherited.** Children spawn with the parent's provider/model and thinking level
   unless a test/probe explicitly overrides them.
4. **Evidence closes work.** A row is `done`/`answered` only with evidence in the turn ledger,
   gate, or an explicit `standing`/`blocked`/`dropped` status. The reply's prose is not evidence.
5. **No enforcement claim without a measured Pi fact.** Every gate names a fact in
   `pwf/platform.md`, produced by a probe under `tests/probes/`. A DOCUMENTED fact may not gate.
6. **Never block on an absent signal; degrade loudly.** A missing transcript/event/field drops
   the gate for that call and reports the limit.
7. **One writer per repo; no silent overwrites.** Generated files are owned by a record (source,
   hash); a re-run rewrites only while the bytes still match. Hand edits are reported, not lost.
8. **Nothing kills work.** Heavy-job notices advise and escalate; they never stop, pause, or
   throttle an agent, and there is no default timeout.

## Repository layout (`~/lab/pi-workforce`)

```
AGENTS.md                  orientation for a fresh session; points at this blueprint
README.md                  product README (reuses claude-workforce prose/images, adapted)
COMMANDS.md                command reference
DOCTRINE.md                theory (from claude-workforce)
LICENSE                    original license
VERSION                    release number
manifest.txt               every shipped payload file + flags
assets/images/             copied image assets
changes/                   change records
plan/pi-workforce.md       this blueprint + build status
pwf/                       the distribution payload
  plugin/                  TypeScript extension (the runtime)
    index.ts               entry; wires events/tools/commands; nested/juror inertness
    state.ts               .pi/workforce paths, atomic JSON, no-follow reads, locks
    asks.ts                checklist file, rows, statuses, carry, display
    issues.ts              issue record, checksum/digest, spawn rows, index
    ledger.ts              per-turn counts of what tools/channels ran
    classify.ts            task kinds -> senses needed
    gate.ts                channel-debt decision + continuation text
    jury.ts                read-only nested juror runner + verdict record + loop cap
    seating.ts             sample rate + thresholds
    worklist.ts            render list for user + system prompt entry
    worklist-continue.ts   two-turn (plan/work) loop, cap, question stop
    subagent.ts            subagent tool; child pi spawn; depth/allowlist; spawn rows
    dispatch.ts            role routing lines from org chart
    precall.ts             dispatch guard + heavy gate integration
    heavy.ts               slots, /proc sampler hooks, notices, background watcher
    guards.ts              fetch guard, tool guards, bash stdin warning
    directives.ts          immutable directive protection
    memory.ts              carried memory notices
    peer.ts                peer-message envelopes -> asks
    handoff.ts             handoff folder/items.json load/render
    blueprint.ts           tracker rows -> work list
    question.ts            question tool (choice/dialog)
    heal.ts                dir creation, retirement checks
  bin/                     Python helpers (stdlib, 3.6 floor)
    wf-heavy               CPU/GPU queue + /proc sampler + escalation (port of 1.122.1)
    wf-bg-watch            background job monitor / backstop
    wf-map                 code map (optional, later)
    wf-code-eval           code evaluator (optional, later)
    wf-memory              memory reader (optional, later)
    ...                    org engine scripts ported in wave 4
  skills/                  15 skills (Pi SKILL.md format; no Claude frontmatter hooks)
  agents/                  generic agent handbooks (coder, designer, writer, worker, lead,
                           advisor, juror, ...) in `.pi/agents` format
  commands/                prompt templates / command docs
  references/              work-list, handbook, evaluators, senses, verification, cost,
                           enforcement, juror-prompt; Pi-adapted
  data/                    task-kinds.json, thresholds.json, mechanisms.tsv
  platform.md              MEASURED Pi facts + DOCUMENTED table + staleness rules
  provenance.md            every carried mechanism -> rule + defect it prevents
bin/pwf                    CLI dispatcher (`pwf audit|hire|roster|verify|...`)
install                    installs to `~/.pi/agent` (--user) or `./.pi` (--project)
tests/                     node --test (TS rules) + pytest/unittest (Python) + probes + e2e
tools/                     provenance/audit generators
```

### Installed paths

| Scope | Writes |
|---|---|
| user (`install --user`) | `~/.pi/agent/extensions/workforce/` (extension), `~/.pi/agent/skills/*`, `~/.pi/agent/workforce/` (payload: references, bin, agents, data), `~/.pi/agent/settings.json` only if opted in |
| project (`install --project`) | `./.pi/extensions/workforce/`, `./.pi/skills/*`, `./.pi/workforce/`, `./.pi/agents/*`, optional `./AGENTS.md` block |

An ownership file (`~/.pi/agent/workforce/installed.tsv` or `.pi/workforce/installed.tsv`)
records every written row with its hash. `pwf verify` checks hashes and executable bits;
uninstall removes only recorded rows.

## The work tree

### Per-message checklist — `.pi/workforce/asks/<session>.<issue>.json`

```json
{
  "version": 1,
  "issue": "i12",
  "prompt": "the user's words",
  "title": "a few words",
  "items": [
    {"ask": "one separate ask", "status": "open"},
    {"ask": "one that is finished", "status": "done"},
    {"ask": "one loaded from a handoff", "status": "open", "from": "handoff-<stamp>#<id>"}
  ],
  "carried": [{"issue": "i9", "ask": "an earlier open row", "status": "open"}]
}
```

Statuses: `open`, `working`, `done`, `answered`, `dropped`, `standing`, `blocked` (with reason).
One row per separate thing to do, never one generic row for a block. A finished row leaves the
list after the plugin absorbs it into the issue record. Another session's work is never carried.

### Issue record — `.pi/workforce/issues/<session>.json` and `issues/index.json`

Each issue carries: id, `sha256` + `chars` of the exact user ask, `kinds` and `senses` from the
deterministic classifier, state, item rows with statuses, spawn rows (`running`/`returned`/
`handoff`, linked to the child session id), timestamps. The project index lists every session's
open issue summary for new-session visibility and `pwf issues`.

### Turn ledger — `.pi/workforce/ledger/<session>.jsonl`

Append-only, one record per event: turn start (source, prompt digest/tag), one entry per tool
call (name, input digest, truncated result status), turn end (final reply digest/length, counts).
Counts are by channel (senses): e.g. `sight` = read/grep/find/ls/page fetch; `touch` = edit/write/
bash edits; `hearing` = search/web fetch; `taste` = test/run/probe; plus semantic channels from
the classifier. Never copy full file contents or user prompt into the ledger.

### Gate and jury — the judgment layer

- **Gate**: at the turn boundary, if the classifier named a sense the ask needs and the ledger
  shows that channel was never used while the reply claims closure, the gate emits one correction
  and requests one continuation. Blocks at most once per turn and never on its own continuation.
- **Jury**: for seated turns (sample rate + high-stakes `judgment` asks + after gate corrections),
  spawn a read-only fresh child (`pi` with a juror handbook, restricted tools, inherited model,
  nested-inert environment). It reads the ask, the reply, and the tool record and returns
  `ok: yes|no|abstain`, `reason`, `notes`; the verdict is recorded under `.pi/workforce/jury/`,
  shown once, and a `no` may drive one bounded round (cap 3).
- **Continuation loop**: while session-written rows are open, continue the turn: plan turn then
  work turn per row; cap 25 per user message (at the cap, present the choice); a user question /
  choice is the one stop; a running child does not stop it but is named as a dependency.

### Handoff, blueprint, peer messages

- Handoff folder `.pi/workforce/jobs/handoff-<stamp>/` with `JOB.md` + `items.json` (versioned,
  one object per item; `kind` open/resume/decision; validated). Render writes JOB.md's three
  sections from `items.json`; load adds one work-list row per item; a handoff git tracks requires
  explicit user agreement. Fold-in of older handoff folders preserves the single open handoff.
- Blueprint plan/tracker files keep a living checklist. On resume, the current section's open
  steps become work-list rows in order, stopping at any human gate before it.
- Peer messages (`[agent-msg from=...]`, cross-session envelopes, other-system messages) arrive
  as user text; the classifier distinguishes them from harness-injected wrappers and from the
  user's own ask, and opens rows on the same work list. Integration with the separate agent-msg
  installer is reviewed later; the envelope parser is pluggable.

## Pi runtime mapping (extension event map)

| Need | Pi extension surface |
|---|---|
| raw user prompt / peer message | `input` event (before skill/template expansion) |
| per-run context, work list, directive reminder | `before_agent_start` (systemPromptOptions sections / message), `pi.appendEntry` for persistence |
| tool call gate / rewrite / heavy hold | `tool_call` (can mutate input, return `block: true`, or await) |
| tool result recording / notices | `tool_result` (can patch content) |
| turn end gate / jury / continuation | `turn_end` / `agent_before_settle` (`continue: true`, custom_message entries), `agent_settled` for deferred work |
| work list display | TUI widget via `ctx.ui.setWidget`/`setStatus` plus a custom message renderer, and next-turn system section; exact carrier is a probe topic |
| user question/choice | custom `question` tool using `ctx.ui` (select/input/custom), workflow instruction to use the tool |
| subagent spawn | custom `subagent` tool; child `pi --mode json -p` (inherit model/thinking, restrict tools, persona prompt, session id captured) |
| child transcript / verdict | read child session via JSON stream and/or session file; no shell/read tools for juror |
| skill loading | skills under `.pi/skills` / `~/.pi/agent/skills`; `/skill:name` plus `/workforce`, `/org` extension commands |
| shell environment | bash tool; no native `background: bool` in the docs, so background/queue behavior is our tool layer + `wf-heavy` sidecar |
| MCP | e2e-proof-mcp already configured at user level; fetch guard names its `web_fetch` tool |

Every row above is a probe target before it becomes a gate.

## Subagent runtime (replacing Claude Code's Agent tool)

- Register one tool, `subagent` (`{agent, prompt, description}`; optional model/thinking only for
  probes, never in shipped handbooks).
- **Inherit session model + thinking** from `ctx.model`/`ctx.getThinkingLevel()`; pass them
  explicitly to the child so `/model` changes are deterministic.
- **Agent definitions**: handbooks in `.pi/agents/*.md` (project) and `~/.pi/agent/workforce/agents`
  (shipped). Frontmatter: name, description, tools allowlist, optional `steps` cap, optional
  `spawn: true|false`, `readonly: true`; no model/effort.
- **Tier ceiling**: main session → Lead/IC (1 level). Lead may spawn ICs; ICs do not get the
  `subagent` tool (child launched without extension spawn capability / env marker). Enforce max
  depth 2 from main. State the honest limit: a shell command could still invoke `pi`; a guard can
  block obvious `pi` invocation in IC bash calls, detection remains the backstop.
- **Spawn rows**: the parent issue records the spawn before the call, links the child session ID,
  and closes it on hand-back. Each child carries env `PI_WORKFORCE_CHILD=<role>`,
  `PI_WORKFORCE_DEPTH=<n>`, `PI_WORKFORCE_PARENT=<session>`; the extension runs in child mode
  (no work-list loop, no jury seating, no recursive plugin bookkeeping) and juror mode is fully
  inert.
- **Cold-read probe / canary**: same spawner, one throwaway child per handbook, checks it can
  read/run its allowed scope and returns the fixture token; UNAVAILABLE is recorded distinctly
  from FAIL.
- **Steps cap**: if Pi lacks a native step cap, the child extension counts turns via `turn_end` and
  injects warnings at 80% / final-3, then stops the run (or the JSON consumer terminates it).
  Probe first; only promise what is measured.

## Heavy CPU/GPU guard (assimilated into the extension ecosystem)

- Port `wf-heavy` (Python, stdlib, `/proc`-based) as `pwf/bin/wf-heavy`; keep the lane/lock
  protocol, per-session browser place, process-group tracking, GPU load from `/proc/<pid>/fdinfo`
  DRM counters with whole-chip fallback, ESCALATE notices, and the background backstop. Thresholds
  and env overrides stay compatible (`WORKFORCE_HEAVY_JOBS`, GPU_PERCENT, GPU_SECONDS, ESCALATE...).
- Extension integration:
  - `tool_call` on `bash`: detector prefilter decides heavy; acquire ticket and hold the call
    (await, bounded by main vs child hold limits); if wait exceeds the hold, block with the
    queue explanation and preserve the retry place. Pi's bash has no structured background flag, so
    a held foreground call is bounded (main shorter than child), and long jobs are told to detach
    or run in a background subagent.
  - After the command runs, a detached holder (`--hold`) tracks the shell's session/tree by pid +
    start time; releases on end/idle/browser-left notices.
  - A background watcher samples detached jobs (for `&`, nohup, server watchers) and feeds
    notices into the session via `pi.sendMessage`/`before_agent_start` entries and desktop
    escalation exactly once per unbroken run.
  - Queue state / notices are also readable by `pwf ledger`/status commands and the work-list
    block (kind `hot`), so a notice reaches the main session even while a child runs.
- No default timeout; nothing is killed. Light commands never wait. This is the protection that
  matters most with one local model and many parallel sessions on one machine.

## Milestones

**Phase 0 — probes & harness (complete, 2026-12-26).** Built the isolated test harness (temp
HOME + `PI_CODING_AGENT_DIR` + isolated session storage, credential-free environment, fixtures,
retained evidence, and negative control) and measured: prompt/input interception; persistent
system prompt sections and RPC widget delivery; tool_call hold/block/mutate and tool_result
patching; turn_end/agent_before_settle continuation and what the model sees; custom message/entry
delivery; child `pi --mode json` spawn, changed model/thinking inheritance, tool restrictions,
session id/transcript access, nested inertness, and step-cap fallback; bash timeout/
process-tree/background behavior; RPC question UI and headless degradation. `pwf/platform.md` records
35 PASS and 2 UNAVAILABLE facts across 11 passing probes. Limits: no native step-cap CLI option;
RPC rather than pixel-level TUI rendering was measured. No gate was implemented.

**Phase 1 — install + work-tree core (vertical slices).** Repo skeleton, installer/verify,
extension entry, `/workforce` + `/org` commands, skills payload, state schema (`asks`, `issues`,
`ledger`, `index`), input classification, checksum/docket, work-list display, gate, continuation
loop, `question` tool, handoff items.json load/render, blueprint rows. Prove on a throwaway
project and a scripted stub model where possible.

- **Phase 1a complete (2026-12-26):** project installer/verify/uninstall, ownership/hashing,
  atomic no-follow state, issue/ask/index schemas, digest ledger, minimal extension, `/workforce`,
  widget/system-section delivery, nested early return, and restart/prose-closure proof. See
  `changes/phase1a.md` and `tests/e2e/evidence/phase1a/result.json`. No gate is present.
- **Phase 1b complete (2026-12-26):** deterministic classification, channel-aware ledger,
  one-correction gate, absent-signal degradation, and gate-evidenced owned completion. P04/P05
  were revalidated first. Twelve TypeScript tests and 14 installed-extension success/cap checks
  pass. See `changes/phase1b.md` and `tests/e2e/evidence/phase1b/result.json` (14 checks).
- **Phase 1c/packaging complete (2026-12-26):** question UI with headless degradation,
  handoff/blueprint ingestion, 25-cap plan/work loop with question stop, `/org` availability
  command, isolated user installation, and three initial skills. Eleven E2E checks pass; all
  earlier Phase 1 regressions remain green. See `changes/phase1c.md`.

**Phase 2 — subagent runtime + jury + proof loops (complete, 2026-12-26).** `subagent` tool,
agent handbook discovery, model inheritance, depth/tool scoping, spawn rows, read-only juror
child with three-round `no` cap, canary/cold-read spawn, nested step cap, and 16 installed
proof checks. Evaluators/browser proof are represented by scripted deterministic proofs in
this phase; additional evaluator payloads can be added in Phase 4 without changing the child
contract. See `changes/phase2.md`.

**Phase 3 — guards + heavy queue + peer/memory (complete, 2026-12-26).** Advisory
`wf-heavy` and `wf-bg-watch` sidecars, heavy ticket notices, protected-path/directive guards,
long-script/heavy auto-backgrounding (heavy commands wait in the queue inside `wf-heavy run`
without blocking the session; other non-light scripts detach after a grace window with a log),
fetch guard, bash stdin warning, dispatch guard for roles/depth, automatic `&` background
registration/sampling, memory notices, and peer-envelope rows. Three sidecar tests, seven guard
unit tests, and 19 installed E2E checks pass. Limit: light commands stay foreground; other
detached jobs use explicit sidecar APIs. See `changes/phase3.md`.

**Phase 4 — org engine and remaining skills (complete, 2026-12-26).** Roster/org chart,
issues, ledger, checksums, audit run/survey/design, conform, companion, ratchet, stamp, hire,
`/org` role routing, 15 skills, 10 generic agents, payload data/references, LICENSE, DOCTRINE,
assets/images, and `tools/audit_rules.py` census. Isolated CLI/release test groups pass;
evaluator/browser proof helpers are deterministic scripted helpers, not live browser execution.
See `changes/phase4.md`.

**Phase 5 — optional legacy bridge (implemented, 2026-12-26).** Dry-run/apply read-only
conversion from project `.claude/` into `.pi/` with field stripping, no symlink following,
conflict refusal, settings manual review, and no home Claude/OpenCode access or `CLAUDE.md`
writes. Four tests pass using an explicit non-`.claude` fixture tree. See `changes/phase5.md`.

## Test / isolation discipline

- All tests run with `PI_CODING_AGENT_DIR` and `HOME` pointed at a temp tree so the real
  `~/.pi/agent`, `~/.agents/skills`, `~/.claude`, and `~/.opencode` are never read or written.
- Python tests via unittest/pytest; TS via `node --test`; probes via `pi --mode json` with a
  stub/scripted model where Pi supports it; live tier is the proof, fast tier is smoke only.
- Every carried mechanism gets a provenance row naming the defect it prevents; `pwf checksums`
  and `tools/audit_rules.py` count carried/partial/open/not-applicable rows.

## Open items to settle during Phase 0/1

- Exact Pi event fields and carriers for: work-list display mid-turn vs next-turn, gate
  continuation text, question tool UI, child session transcript access, step cap.
- Whether Pi's bash tool ever supports a background mode; if not, document the detached-process
  path and make `wf-bg-watch` the reliable tracker.
- Peer message integration once the agent-msg installer agent reports.
- Whether an optional Pi package (`pi install`) should complement the installer; installer is
  primary.
- `/workforce` RPC response behavior: the Phase 1a client observed `notify`/widget delivery but
  no command response within 15 seconds. E2E uses `notify` content as proof; this remains an open
  compatibility observation and is not an enforcement assumption.
