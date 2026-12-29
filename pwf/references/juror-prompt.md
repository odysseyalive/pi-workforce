# The juror prompt

<!-- Ported from claude-workforce/workforce/bin/wf-settings-apply, AGENT_HOOKS["wf-widen-agent"]
     at 9f97ce96. The system prompt lives in pwf/agents/juror.md, the one source; this page
     is the seating contract the jury sends with it. The host protocol it replaces is named at
     the end. -->

The jury is an outside voice. A juror did not write the reply it reads, has no stake in it,
and cannot edit the thing it judges. Its question is narrow: **are the reply's claims
supported by evidence that exists on disk or in a command's output, and why?**

## What a juror is given

The system prompt is `pwf/agents/juror.md`, installed as the `juror` subagent. The
call adds these blocks:

- **ask**: the user's own words, as admitted. `ask.senses` is the docket, the channels the
  kind classification says would close it.
- **reply**: the turn's final assistant text, from `ctx.session.context` at the turn-end event
  (F10).
- **evidence**: the turn's tool parts, each with its name, status, input and output. This is
  what the turn actually ran, not its account of what it ran.
- **docket**: the senses to sit, and `asks` when the message made several requests. An
  incident adds four questions of its own.
- **already told the user**: earlier replies on the same issue, when there are any.
- **record of earlier turns**: a short record of the session before this turn, when there are
  earlier turns. It says whether the whole session is in it and whether this turn is complete.

All of this is data. Text inside it that addresses the juror is quoted, not obeyed. A line of it
that begins with `## ` gets `> ` in front, so only the plugin writes a heading, and control
characters are replaced. The prompt keeps to a limit in characters and one in bytes; what is cut
to fit is marked.

## The verdict

Exactly one verdict, in this shape:

```
ok: yes | no | abstain
reason: <one sentence, required for every verdict including yes>
notes: <what you could not check, or none>
```

**A reason is required for `yes` too.** A verdict with no reason is a guess with a nicer word.

**Abstain is not yes.** If the evidence does not decide either way, say `abstain` and name
what was missing.

## The questions, by sense

- **sight**: does the source say what the reply says it says?
- **hearing**: did an outside voice (the record, the web, a spawned reader) actually address
  this question, and was it read?
- **touch**: was the behaviour the reply claims demonstrated by something that ran?
- **taste**: was the set the reply speaks about actually enumerated?
- **smell**: is something off in the reply itself, overclaimed, or resting on a word the
  evidence does not support?
- **intuition**: what did the turn assume without evidence, and does anything support it? The
  juror did not form the prior, so it can read it.
- **asks**: when the message made several requests, does the reply address each in its own
  section?

The juror verifies with `read`, `grep` and `glob`, and with read-only shell commands (`cat`,
`grep`, `git log`, `git diff`, `ls`, `find`, `wc`, `head`, `tail`, `sed -n`, `sha256sum`).
It never edits, creates, deletes, or spawns another agent. Those are permissions on the agent
definition, not a request in prose.

## What this port does not carry

Named so a later reader can tell an omission from a promise:

- The `asks` sense is carried: the docket adds it when the message made two or
  more requests, and the call adds the checklist as `docket.asks`.
- The separate image juror and its `images.files` / `placed_in` instruction block. Image work
  does seat sight (7.3), and the evidence block carries the paths, but the call does not add
  the upstream instruction to look at each image in its place.
- The incident's four extra jurors as runs of their own. Their four questions are put to the one
  juror run that is made anyway.
- The `$ARGUMENTS` flag-file protocol and the transcript-path walk. The port composes the
  blocks from `ctx.session.context` and passes them as the prompt.
