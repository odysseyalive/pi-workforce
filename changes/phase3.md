# Phase 3 — guards, advisory heavy queue, memory, peers

- Added `wf-heavy` (Python 3.6+ stdlib): advisory machine-wide ticket queue, /proc load/memory sampler, DRM fdinfo counter scan, escalation notices, dead-ticket pruning. It never blocks, pauses, kills, or signals a job.
- Added `wf-bg-watch`: pid + /proc start-time tracker with one-shot ended notices, no killing.
- Added extension guards:
  - blocks write/edit and bash writes to `.claude/`, `.opencode/`, `CLAUDE.md`, installed ownership and directives;
  - blocks `curl`/`wget` HTTP(S) fetches and names `e2e-proof-mcp web_fetch` (bypass env available);
  - adds bash stdin warnings when a command reads stdin;
  - heavy commands receive advisory acquire/queued notices; busy slots never delay execution; tickets are released after the tool call;
  - memory.json notices are added to the system prompt; malformed memory degrades loudly;
  - `[agent-msg from=...]` envelopes become peer rows while preserving exact issue prompt checksums.
- Added 5 guard/heavy/memory/peer unit tests, 3 sidecar tests, and 13 installed-extension E2E checks.

Limits recorded before Phase 4: dispatch/org-chart routing and automatic detached-job discovery/sampling remain to be integrated with the Phase 4 org engine; the sidecar and explicit queue/watch APIs are present.
