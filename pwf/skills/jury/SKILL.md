---
name: jury
description: Explain and inspect read-only juror verdicts. Use when closure evidence needs independent review or a verdict is no, yes, or abstain.
---

# Jury

Jurors are read-only children without tools. They receive the ask, reply, and tool record and return `ok`, `reason`, and `notes`. Verdicts are recorded under `.pi/workforce/jury/`. A `no` is capped at three rounds and keeps asks open until evidence is accepted.
