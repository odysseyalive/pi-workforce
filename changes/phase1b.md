# Phase 1b — deterministic channels and one-shot gate

- Revalidated `P04` and `P05` before implementing enforcement.
- Added deterministic prompt classification into inspection/modification/research/verification/conversation and sight/touch/hearing/taste requirements.
- Added tool-to-channel classification with separate attempts and successes. Failed/blocked tools do not count as evidence.
- Extended turn ledgers with per-channel counts while retaining digest-only prompt, argument, and reply metadata.
- Added the one-shot `turn_end` gate:
  - missing required channel + closure claim → one custom continuation;
  - missing channel after that correction → `incomplete`, no second continuation, asks remain open;
  - all required channels successful + closure claim → gate evidence, then owned done/issue/index transitions;
  - missing channel snapshot → `degraded`, no continuation.
- Every gate record names `P04.MUTATE`, `P04.BLOCK`, `P05.TURN_END`, and `P05.LOOP_GUARD`, and stores a reply digest rather than reply prose.
- Added 7 gate tests (12 TypeScript tests total), retained 6 installer tests, and added a 14-check installed-extension E2E proof covering successful and capped branches.
- Phase 1a's no-gate regression runs with `PI_WORKFORCE_GATE=off` to preserve its original isolated contract.

This is not the later plan/work continuation loop with a 25-row cap. Question UI, handoff/blueprint, that loop, `/org`, and skills packaging remain Phase 1 follow-up work.
