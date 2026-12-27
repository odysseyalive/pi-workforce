---
name: handoff
description: Create, validate, and load versioned Workforce handoff items. Use when pausing or resuming work across sessions.
---

# Handoff

Handoff folders live under `.pi/workforce/jobs/handoff-*` with `items.json` and rendered `JOB.md`. Each item has a unique id, kind open/resume/decision, and ask text. `/workforce-handoff PATH` appends deduplicated rows to the current issue. Git tracking requires explicit user approval.
