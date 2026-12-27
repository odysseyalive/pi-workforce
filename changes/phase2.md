# Phase 2 — subagent runtime, jury, and proof loops

- Added one Pi-native child spawner shared by subagents and jurors.
- Added handbook discovery in project `.pi/agents/` and user `<agent-dir>/workforce/agents/`, with project precedence.
- Handbooks parse tools/steps/spawn/readonly and reject model, thinking, or effort fields.
- Children inherit the parent's provider/model and thinking explicitly; depth markers and parent links are passed via environment.
- Depth ceiling and parent `spawn` permission are enforced; worker handbooks cannot spawn; lead may spawn one level down.
- Spawn rows are written before launch, linked to child session IDs, and finalized as returned/handoff.
- Added read-only `juror` child with no tools, verdict parsing, gate-correction seating, `ok: yes|no|abstain`, and a three-round cap for `no`.
- Added nested turn counter/step cap using measured P08 abort fallback.
- Added canary spawn (`canary: true`) returning a fixture token.
- Added scripted provider Phase 2 branches and a 16-check installed-extension proof: inheritance, session/transcript capture, canary, depth 2, worker refusal, step cap, juror yes closure, and juror-no cap.

Test totals after Phase 2: 20 TypeScript tests, 7 installer tests, 53 E2E checks, and 11 Phase 0 probes.
