# Completion pass — v1.0.0

- Added dispatch guard enforcing known roles, depth ceiling, and parent spawn permission in `tool_call`.
- Added automatic background command wrapping for shell commands ending in `&`, watcher registration, and completion notice sampling into the next run.
- Added deterministic evaluator and e2e-proof-mcp browser-proof helpers.
- Added `audit survey` and `audit design`, payload data/references, LICENSE, DOCTRINE, assets/images, and `tools/audit_rules.py`.
- Added `tests/test_release.py` covering release assets/census plus fresh isolated user-scope and project-scope install/verify acceptance.
- Updated Phase 3 E2E to 15 checks (auto background registration and completion notice).
- Added single-line `curl | bash` installer and `/workforce update` (project/user/all) with no-create guard and local-checkout override.
- Final regression: 27 TypeScript tests, 26 Python tests (installer, update, sidecars, org, legacy, release), 69 E2E checks across Phases 1–3, 11 Phase 0 probes, 59 payload files, 35 measured platform PASS facts + 2 UNAVAILABLE limits.
