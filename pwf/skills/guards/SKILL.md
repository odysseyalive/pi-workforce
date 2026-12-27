---
name: guards
description: Explain Workforce protected-path, fetch, and shell warning guards. Use when a tool call is blocked or warned.
---

# Guards

Protected writes include `.claude/`, `.opencode/`, `CLAUDE.md`, `.pi/workforce/installed.tsv`, and directives. HTTP fetches through curl/wget are blocked in favor of e2e-proof-mcp web_fetch unless an explicit bypass is set. Bash stdin reads receive a warning. Heavy detection is shell-aware and only matches commands at command positions, so mentioning ffmpeg/blender in arguments, quoted text, or comments does not trigger the heavy queue. Script test commands auto-background with a log path unless `PI_WORKFORCE_BG=off`; explicit commands ending in `&` are wrapped and tracked as before.
