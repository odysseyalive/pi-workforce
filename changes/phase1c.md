# Phase 1c and packaging — Phase 1 complete

- Added the Pi-native `question` tool with RPC select/input answers, question-stop behavior, and explicit JSON/headless `QUESTION_UNAVAILABLE`.
- Added bounded plan/work continuation (default cap 25), with gate precedence and a hard question stop. Tests use a cap of two to prove termination.
- Added versioned handoff `items.json` validation, three-section `JOB.md` rendering, no-follow loading, stable source rows, and deduplicated ingestion.
- Added current-section blueprint parsing that stops before `HUMAN GATE`.
- Added `/workforce-handoff`, `/workforce-blueprint`, and `/org` (explicit Phase 4 availability response).
- Added isolated user-scope install/verify/uninstall under `PI_CODING_AGENT_DIR` and three initial skills: workforce, worktree, evidence.
- Phase 1c has 12 installed-extension checks including `/workforce update`. The complete regression set after the completion pass is 27 TypeScript tests, 26 Python tests, 69 E2E checks across Phases 1–3, and all Phase 0 probes.

Phase 2 is next: subagent runtime, jury, and proof loops.
