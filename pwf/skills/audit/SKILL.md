---
name: audit
description: Run the Workforce audit and conformance checks. Use when checking installed payload, issues, provenance, or layout invariants.
---

# Audit

Use the installed launcher:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
```

`"$PWF" audit` summarizes platform facts, provenance rows, issues, payload count, and conformance failures. `"$PWF" conform` checks native layout and forbids `.claude`, `.opencode`, and `CLAUDE.md` in the project. `"$PWF" ratchet` refuses regressions in recorded counts.
