---
name: verify
description: Verify installed Workforce files and checksums. Use before trusting an installation or after editing project state.
---

# Verify

Use the installed launcher:

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
"$PWF" verify
"$PWF" checksums
```

`"$PWF" verify` checks ownership rows, SHA-256, and exact executable modes. `"$PWF" checksums` prints manifest source hashes and installed verification status. Hand-edited owned files are reported, never silently overwritten.
