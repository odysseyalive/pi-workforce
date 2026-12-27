---
name: reconcile-memory
description: Find rules kept in the project's carried memory file, in the session's own recalled context, and apply each one in the project's own files so every session follows it. Use when the session start carries MEMORY lines, when a handoff is picked up, when `/workforce audit` reaches its memory step, and when the user asks to reconcile, carry or move memory into the project. Display first, writes on the user's yes, with a backup. Memory entries are left as they are.
---

# Reconcile memory

A rule the user sets belongs in the project, because the project's files reach every session and
every account. The Workforce memory file is only a carry-over notice:

- `.pi/workforce/memory.json` may hold a JSON string array or `{"lines": [...]}`. The extension
  puts valid lines into the run's system context as memory notices.
- This port never reads or writes `~/.claude`, `~/.config/opencode`, `~/.opencode`, or a home
  memory store. Only `.pi/workforce/memory.json` and this project's own files are in scope.

## Steps

1. **Show first.** Read the carried notices and the project files that currently state rules:

   ```bash
   cd "${PI_WORKFORCE_PROJECT_DIR:-$PWD}"
   cat .pi/workforce/memory.json 2>/dev/null || echo "no carried memory"
   ls AGENTS.md .pi/agents .pi/skills .pi/workforce 2>/dev/null
   ```

   List each rule and where in the project it is already enforced or stated. Do not edit yet.

2. **Find the home.** For each rule that is not in the project, name the file that should own
   it: `AGENTS.md` for project instructions, an agent handbook under `.pi/agents/` for a role
   rule, a skill under `.pi/skills/` for a procedure, or a script/test when the rule needs
   enforcement. A rule already stated in a project file needs no second copy; leave the carried
   memory entry as it stands.

3. **Ask once.** Show the mapping and ask for the user's yes before writing. If the user declines
   or there is no project file to own a rule, leave it in memory and say why.

4. **Back up and write on the yes.** Back up every project file you will touch to
   `.pi/workforce/backups/` first, then apply the changes at the owning file. Never rewrite a
   whole file from an old copy; read immediately before editing. Keep the carried memory file
   unchanged.

5. **Report.** Name every project file changed, each rule's new home, and any rule left in
   memory with its reason.
