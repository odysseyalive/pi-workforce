---
name: guards
description: Explain Workforce protected-path, fetch, and shell warning guards. Use when a tool call is blocked or warned.
---

# Guards

Protected writes include `.claude/`, `.opencode/`, `CLAUDE.md`, `.pi/workforce/installed.tsv`, and directives. HTTP fetches through curl/wget are blocked in favor of e2e-proof-mcp web_fetch unless an explicit bypass is set. Bash stdin reads receive a warning.
