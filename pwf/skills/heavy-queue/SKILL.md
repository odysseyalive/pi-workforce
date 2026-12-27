---
name: heavy-queue
description: Understand advisory CPU/GPU heavy-job tickets and notices. Use when a heavy command is acquired or queued.
---

# Heavy queue

`wf-heavy` holds heavy commands in a machine-wide queue until a slot is acquired. A ticket follows the job's shell pid, or the background job pid when a background command is wrapped and tracked, and is reclaimed when that job ends; dead or recycled pids are pruned by pid and `/proc` start time. It never kills, pauses, or throttles running jobs, and there is no default timeout. Heavy queue notices reach the tool result; light commands do not wait.
