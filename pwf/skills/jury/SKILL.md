---
name: jury
description: Explain and inspect read-only juror verdicts. Use when closure evidence needs independent review or a verdict is no, yes, or abstain.
---

# Jury

Jurors are read-only children: they read files and run read-only shell commands, and change nothing. They receive the ask, the reply, the tool record of the turn, and a short record of the earlier turns of the session, and return `ok`, `reason`, and `notes`. Verdicts are recorded under `.pi/workforce/jury/`. A `no` is capped at three rounds and keeps asks open until evidence is accepted.
