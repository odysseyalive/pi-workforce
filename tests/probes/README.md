# Phase 0 Pi capability probes

These are **measurement fixtures**, not Workforce runtime/gate code.

## Run

```sh
PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/run.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/report.py
```

Run a subset by listing IDs, for example:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/run.py P04 P05
PYTHONDONTWRITEBYTECODE=1 python3 tests/probes/report.py  # requires all final result records
```

The runner uses only the Python 3.6+ standard library. Pi loads the two TypeScript fixtures directly; there is no build or npm install step.

## Isolation contract

For every parent, RPC, child, help, and version invocation:

- `HOME`, `PI_CODING_AGENT_DIR`, and `PI_CODING_AGENT_SESSION_DIR` point into a new temporary tree under `tests/probes/evidence/`.
- `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, and `XDG_DATA_HOME` also point into that tree.
- The environment is whitelisted and excludes provider credentials and user model defaults.
- Discovered/configured extensions, skills, prompt templates, themes, context files, and MCP are disabled. Only the two explicit probe fixtures load.
- `PI_OFFLINE=1` and the scripted provider prevent model/network dependence.
- Children receive explicit isolated `--agent-dir` and `--session-dir` arguments in addition to inherited environment markers.
- Temporary trees are deleted after JSONL, traces, session transcripts, and an isolation manifest are copied to the probe's evidence directory.

The runner does not inspect protected real user configuration directories. It never uses the semantic/runtime donor repositories.

## Evidence and status

- `evidence/Pxx/result.json`: committed machine-readable measured facts; short and free of paths, session ids, and file dumps.
- `evidence/Pxx/*.jsonl`, `*.stderr`, `trace.jsonl`, `sessions/`, `isolation.json`: local ignored raw probe artifacts (protocol streams, traces, session transcripts, commands, environment whitelist, pre-cleanup file hashes); they are not committed.
- `evidence/failures.jsonl`: retained clean failed expectation/probe records.
- `evidence/expectation-resolutions.jsonl`: diagnosis and correction of the initial fixture/expectation failures.
- `pwf/platform.md`: generated MEASURED and DOCUMENTED fact tables with staleness rules.

`PASS` applies only to the stated measured scenario. `UNAVAILABLE` is an explicit limit, not a failure to conceal and not permission to infer support. A `FAIL` is not a Pi defect until the probe expectation and fixture have been checked.

P13 measures H1 hook-runtime facts before runtime gating: hook-relevant events in JSON/RPC/print and child modes, explicit `-e` child extension loading with `PWF_PROVIDER_EXTENSION` unset, codemode nested tool events, repeated continuation accounting, manual compaction and PostCompact absence, and the project-trust surface in headless modes.

P14 measures one extension installed both personally and in the project: load order, the shared process, duplicate tools, commands and handlers, what a copy sees at `session_start`, and what it can still register there.

The provider recognizes only probe prompts and emits `UNSCRIPTED:` for anything else. P00 runs that negative control. No probe implements a production gate, queue, juror, continuation loop, or subagent runtime.
