---
description: Roll the session's commits into one version, writing the update information from the commits themselves
---

Cut one release for the work this session did. The note is derived from the commit
subjects, so nothing is authored twice; the two prose sections are yours to fill from
what the session actually measured.

Do this in order, and stop at any step that reports a problem.

**Use the installed launcher from the repository you are releasing.** The census reads the
git history of the current directory, so run it in the checkout whose commits are being
released. Resolve the installed launcher once and use it throughout (project scope:
`.pi/workforce/bin/pwf`):

```bash
PWF="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf"
```

From a distribution checkout, `./bin/pwf` is the same dispatcher.

1. **Census, before proposing anything.** Run:

   ```bash
   "$PWF" release --review --bump patch
   ```

   Report the version it would produce, the commit count since the last `VERSION` change,
   the working-tree state, and the subjects it lists. `--review` writes nothing.

2. **Ask one question, with the recommendation first.** Which bump is this: `patch` (a
   fix, no new surface), `minor` (new behaviour, nothing removed), or `major` (something
   a reader of the old version would have to change)? Recommend one and say why in the
   same sentence. Do not decide it silently: a version number is a promise to the reader.

3. **Write the release** with the answer:

   ```bash
   "$PWF" release --bump <patch|minor|major>
   ```

   That writes `VERSION` and creates `changes/<version>.md` from the commit subjects. A note
   that already exists is kept, never rewritten.

4. **Fill the two sections that commits cannot supply.** Open `changes/<version>.md` and
   replace the italic placeholders under `## What it cost` and `## What was measured` with
   what this session actually saw: any added model call, wait or stored file, and the
   probe or test that proves the change. If a row has nothing to say, delete the
   placeholder line rather than leaving it.

5. **Run the suites and report each result, not a summary.** `npm test`,
   `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -p 'test_*.py'`, and
   `python3 tools/audit_rules.py` (the release-time census). A red suite or a census failure
   means the release is not cut: fix or revert before step 3, not after.

6. **Report what a reader gets:** the version, the note's first two bullets, the suite
   results, and anything the release deliberately does not include.

Never push, never tag, never edit a shell profile. Those are the user's gestures, and the
release command leaves them alone.
