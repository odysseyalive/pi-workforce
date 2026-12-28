---
name: org
description: Inspect Workforce rosters and org charts. Use when asking who exists, their tools, steps, or reporting lines.
---

# Org

Use the installed launcher for project and user handbooks:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" roster
"$PWF" org chart
"$PWF" hire
```

Handbooks never name model or thinking levels. `/hire` is performed with `"$PWF" hire`, which refuses existing handbooks rather than overwriting them.
