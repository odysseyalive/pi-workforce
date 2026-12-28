---
name: tester
description: >-
  Runs the tests of the shop.
  Use after every change.
tools: Read, Bash, Grep, mcp__shop__query
disallowedTools: Edit
model: opus
effort: high
maxTurns: 40
skills:
  - report
background: true
---
Load the report skill. Run ${CLAUDE_PROJECT_DIR}/.claude/skills/report/scripts/run.sh with the Bash tool.
