# Phase 5 — optional legacy bridge

- Added `pwf legacy --project DIR [--apply]` (dry-run by default).
- Reads only an explicit project `.claude/` through `convert_tree`; never reads home Claude/OpenCode paths and never follows symlinks.
- Converts project agents, skills, commands/prompt templates, instructions, and reports settings/permissions for manual review.
- Strips model/thinking/effort/hooks from converted frontmatter; never creates `CLAUDE.md`; never modifies source `.claude/`.
- Refuses to overwrite existing `.pi` targets and reports conflicts.
- Tests use a non-`.claude` fixture tree (`legacy-input`) to obey the repository invariant that tests never write under `.claude/`; the real CLI remains `.claude`-only.
- Added 4 legacy bridge tests: missing directory no-op, field stripping/conflicts, symlink refusal, dry-run no writes.
