---
name: reconcile-memory
description: Find rules kept in the project's carried memory file, in the session's own recalled context, and apply each one in the project's own files so every session follows it. Use when the session start carries MEMORY lines, when a handoff is picked up, when `/workforce audit` reaches its memory step, and when the user asks to reconcile, carry or move memory into the project. Display first, writes on the user's yes, with a backup. Memory entries are left as they are.
---

# Reconcile memory

A rule the user sets belongs in the project, because the project's files reach every session and
every account. The Workforce memory file is only a carry-over notice:

- `.pi/workforce/memory.json` may hold a JSON string array or `{"lines": [...]}`. The extension
  puts each line into the run's system context until it is recorded as applied (step 4), and again
  as soon as the project's rules file no longer holds the words of that record. A changed line
  counts as new.
- This port never reads or writes `~/.claude`, `~/.config/opencode`, `~/.opencode`, or a home
  memory store. Only `.pi/workforce/memory.json` and this project's own files are in scope.

## Steps

1. **Show first.** Read the carried notices and the project files that currently state rules:

   ```bash
   cd "${PI_WORKFORCE_PROJECT_DIR:-$PWD}"
   PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"; [ -x "$PWF" ] || PWF=.pi/workforce/bin/pwf
   "$PWF" memory
   ls AGENTS.override.md AGENTS.md AGENTS.MD CLAUDE.md CLAUDE.MD .pi/agents .pi/skills .pi/workforce 2>/dev/null
   ```

   List each rule and where in the project it is already enforced or stated. Do not edit yet.

2. **Find the home.** For each rule that is not in the project, name the file that should own
   it: `AGENTS.md` for project instructions, an agent handbook under `.pi/agents/` for a role
   rule, a skill under `.pi/skills/` for a procedure, or a script/test when the rule needs
   enforcement. A rule already stated in a project file needs no second copy; leave the carried
   memory entry as it stands. Only a rule in the project's rules file can be recorded as applied,
   because every session loads that file: the first of `AGENTS.override.md`, `AGENTS.md`,
   `AGENTS.MD`, `CLAUDE.md` and `CLAUDE.MD` in the project's folder. A rule with another home goes on
   being sent.

   Only read a `CLAUDE.md` or `CLAUDE.MD`: never create or change one, also not through an
   `AGENTS.override.md`, `AGENTS.md` or `AGENTS.MD` that is a link to it. A rule that it holds already
   can be recorded with `--file CLAUDE.md`. A new `AGENTS.md` beside it would make Pi stop loading it,
   so tell the user that before you propose one.

3. **Ask once.** Show the mapping and ask for the user's yes before writing. Name each line that you
   want to record as applied, also one that the project holds already, with the file and the exact
   words there that hold the whole rule, and say that it will not be sent any more. If the user
   declines or there is no project file to own a rule, leave it in memory and say why.

4. **Back up and write on the yes.** Back up every project file you will touch to
   `.pi/workforce/backups/` first, then apply the changes at the owning file. Never rewrite a
   whole file from an old copy; read immediately before editing. Keep the carried memory file
   unchanged. Then record the lines that the user said yes to, and no others, one call for each. Take
   the hash from the list of step 1 and quote the words from the file as it is now, not from memory:

   ```bash
   cd "${PI_WORKFORCE_PROJECT_DIR:-$PWD}"
   PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"; [ -x "$PWF" ] || PWF=.pi/workforce/bin/pwf
   "$PWF" memory applied <hash> --file AGENTS.md --words "<quoted words>"
   ```

   After `--file` goes the name of the rules file that Pi loads here. Quote the words for the shell
   when they hold `"`, `$` or a backtick. `"$PWF" memory again <hash>` takes a record back. After
   exit 1 and 2 nothing was recorded or taken back:

   - Exit 1: `memory.json` or the record is damaged, a link, too large or cannot be written. Do not
     repair, move or delete it on your own. Show the user the message and ask.
   - Exit 2: the hash, the file or the words are wrong. List again and quote again from the file. Do
     not shorten the words to something that says less than the rule.
   - Exit 3: the record was written and only the output failed. After this and any other exit, look
     at the list of step 1 for what holds now.

5. **Report.** Name every project file changed, each rule's new home, and any rule left in
   memory with its reason. End with the lines that are no longer sent, each in full with its file.
   When the rules file changed in this session, say that they stop after `/reload` or in the next
   session: Pi has not loaded the new text yet.
