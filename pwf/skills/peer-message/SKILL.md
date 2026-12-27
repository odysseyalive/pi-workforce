---
name: peer-message
description: Handle cross-agent peer envelopes as tracked work. Use when a prompt starts with an agent-msg envelope.
---

# Peer messages

An `[agent-msg from=... depth=...]` envelope arrives as ordinary user text. Its exact text is checksummed in the issue while the payload becomes a peer row on the same work list, marked `peer:<from>`.
