---
name: helper
description: Helper agent with frontmatter hooks.
hooks:
  SessionEnd:
    - matcher: ""
      hooks:
        - type: command
          command: echo agent done
---
Help with fixture work.
