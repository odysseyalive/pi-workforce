---
name: guards
description: Explain Workforce protected-path, fetch, and shell warning guards. Use when a tool call is blocked or warned.
---

# Guards

Protected writes include `.claude/`, `.opencode/`, `CLAUDE.md`, `.pi/workforce/installed.tsv`, and directives. HTTP fetches through curl/wget are blocked in favor of e2e-proof-mcp web_fetch unless an explicit bypass is set. Bash stdin reads receive a warning. Heavy detection is shell-aware and only matches commands at command positions, so mentioning ffmpeg/blender in arguments, quoted text, or comments does not trigger the heavy queue. Test and heavy commands auto-background immediately with a log path unless `PI_WORKFORCE_BG=off`; heavy ones wait for queue/GPU slots in the background via `wf-heavy run`, and heavy shell script bodies are detected by reading the script. Other non-light script commands run briefly in the foreground (default 500 ms, `WORKFORCE_BG_GRACE_MS`) and detach with a log if still running; light commands stay unchanged. Child agents (`PI_WORKFORCE_DEPTH > 0`) and no-UI modes (JSON/print) never auto-background; their bash runs foreground and heavy commands wait in the heavy queue. Explicit commands ending in `&` are wrapped and tracked as before.
