---
name: verify
description: Verify installed Workforce files and checksums. Use before trusting an installation or after editing project state.
---

# Verify

`pwf verify` checks ownership rows, SHA-256, and exact executable modes. `pwf checksums` prints manifest source hashes and installed verification status. Hand-edited owned files are reported, never silently overwritten.
