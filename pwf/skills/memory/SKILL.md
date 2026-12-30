---
name: memory
description: Read optional carried memory notices and report malformed memory. Use when operating with .pi/workforce/memory.json.
---

# Memory

An optional `.pi/workforce/memory.json` may contain a string array or `{lines: []}`. Valid lines appear in the run's system context. An absent file is silent; malformed data and a file over 1 MB degrade loudly without blocking. A line that `pwf memory applied` has recorded is not sent while the project's rules file (such as `AGENTS.md`) holds the words of that record; when they are gone it is sent again (skill `reconcile-memory`).
