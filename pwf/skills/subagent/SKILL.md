---
name: subagent
description: Delegate scoped work to a Pi child agent using a handbook. Use when a task benefits from a fresh isolated context or a specialized role.
---

# Subagents

Use the `subagent` tool with a handbook name, task prompt, and description. Handbooks live in `.pi/agents` or the user workforce agents directory. Inherit the session model and thinking; never name a model or effort in a handbook. Respect the depth ceiling and readonly/tool limits.

Delegate broad reading, research, test runs, and reviews to `researcher`, `tester`, `reviewer`, or another appropriate handbook; keep only conclusions in the main session. Tasks for one role in one part of the project (a feature, a subsystem) go to one subagent in one call, also across files; a later one goes to the agent that knows the part (`resume`). Send calls for different parts in one message, so they run in parallel.

Nested children use the per-process slot cap so they do not deadlock waiting on a machine-wide slot held by their ancestor.
