---
name: workforce
description: Inspect and continue Pi Workforce tracked work. Use when the user asks about open asks, issue state, evidence, or the current work list.
---

# Workforce

Use `/workforce` to inspect the current session's persisted issue. Keep separate asks in separate rows. Prefer the workforce_done tool { item, status, proof } to tick or add a row; valid whole-file asks writes are still allowed. In the asks file, write status "done" and an optional one-line "proof"; the plugin attaches evidence itself; never edit owner or issue files. A reply's prose is not evidence.
