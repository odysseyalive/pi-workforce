# Phase 4 — org engine, skills, agents, audit/checksum CLI

- Added `pwf roster`, `pwf org chart|roster`, `pwf issues`, `pwf ledger`, `pwf checksums`, `pwf audit`, `pwf conform`, `pwf companion`, `pwf ratchet`, `pwf stamp`, and `pwf hire`.
- Handbooks are validated to reject model/thinking/effort fields; `hire` refuses overwrite and invalid names/steps.
- Added 12 more Pi-native skills (15 total) and 7 more generic agents (10 total), all without model/thinking fields.
- `/org` now lists actual discovered handbooks; role routing lines appear in the run system section.
- Added 4 isolated CLI test groups covering roster/chart/hire, issues/ledger/checksums/audit/companion/conform, stamp/ratchet, and tamper failure.

Completion pass adds `audit survey` and `audit design`, payload `data/` and `references/`, `LICENSE`, `DOCTRINE.md`, `assets/images/`, and `tools/audit_rules.py`. Dispatch role/depth enforcement and automatic `&` background tracking landed with the Phase 3 finish. Deterministic evaluator/browser-proof helpers are in `pwf/plugin/evaluators.ts`.
