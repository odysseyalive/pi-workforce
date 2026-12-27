---
name: heavy-queue
description: Understand advisory CPU/GPU heavy-job tickets and notices. Use when a heavy command is acquired or queued.
---

# Heavy queue

`wf-heavy` records advisory tickets and escalates busy slots. It never blocks, pauses, kills, or throttles work, and there is no default timeout. Heavy advice reaches the tool result; light commands do not invoke the queue.
