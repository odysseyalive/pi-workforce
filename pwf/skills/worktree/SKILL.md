---
name: worktree
description: Work with Pi Workforce issue, ask, ledger, handoff, and blueprint files. Use when inspecting or repairing .pi/workforce project state.
---

# Work tree

Project state lives under `.pi/workforce/`. Preserve ownership hashes and use atomic writes. Never carry another session's open work into a new session. Handoff rows come from versioned `items.json`; blueprint rows stop before a human gate.
