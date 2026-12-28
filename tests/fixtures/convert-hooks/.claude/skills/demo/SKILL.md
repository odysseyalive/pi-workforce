---
name: demo
description: Demo skill with frontmatter hooks.
hooks:
  PostToolUse:
    - matcher: Write
      hooks:
        - type: command
          command: .claude/hooks/frontmatter-hook.sh
          timeout: 4
---
Read references/guide.md.
