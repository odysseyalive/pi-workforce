---
name: memory
description: Read optional carried memory notices and report malformed memory. Use when operating with .pi/workforce/memory.json.
---

# Memory

An optional `.pi/workforce/memory.json` may contain a string array or `{lines: []}`. Valid lines appear in the run's system context. An absent file is silent; malformed data degrades loudly without blocking.
