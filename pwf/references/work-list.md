# work-list — putting outside work on the checklist

A handoff, a plan, a tracker, a job folder and a user message all become rows on the same
list. This page is the procedure for the first four: how a skill that has just read a pile of
open work puts it where the user can see it and the session cannot forget it.

## Where the list is

The turn is given one checklist file, named in the context line that starts `Asks checklist
for this message:`. It lives at:

    <project>/.pi/workforce/asks/<session>.<issue>.json

`<issue>` is the id of the issue this message opened (`i12`), or `carry` for a message that
opened none. The plugin writes the file before the turn, with `items` empty and the carried
rows in place, and absorbs changes made with the `workforce_done` tool.

## The shape

```json
{
  "version": 1,
  "issue": "i12",
  "prompt": "the user's words",
  "title": "a few words",
  "items": [
    {"ask": "one separate ask", "status": "open"},
    {"ask": "one that is finished", "status": "done"},
    {"ask": "one loaded from a handoff", "status": "open", "from": "handoff-<stamp>#<id>"}
  ],
  "carried": [{"issue": "i9", "ask": "an earlier open row", "status": "open"}]
}
```

- `items` is the work: one row per separate ask, in the order it should be worked. A long
  or multi-part request is broken down into one row per separate thing to do; each row's
  `ask` is a short plain paraphrase for the list view, not the whole request copied verbatim.
- `carried` is earlier work the plugin put there, from this session's own issues only; do not
  copy it into `items`, and do not edit a row that belongs to another issue. Another session's
  work is never carried or shown: the user withdrew that in 2026-12-13, because a session
  working another session's list is how two writers end up on one tree.
- `title` is a few words, for the list header.
- `from` says where a loaded row came from. Leave it as it is: it is how a second load knows the row.
- Use the `workforce_done` tool to add or change rows; do not edit this JSON by hand.
- Statuses: `open`; a finished row is `done`, or `answered` when the work was answering a
  question; a withdrawn row is `dropped`; an open-ended instruction with no finish condition is
  `standing`; a row whose next step is a fact the project cannot measure is `blocked`, and it
  keeps its reason in the row so the list shows why it waits. Use `blocked` only when the user
  or the outside world must settle the row. A row waiting on one of our own subagents is not
  blocked: leave it `open` (the running agent holds it) or use status `waiting` with
  `waitingOn: "<agent spawn id>"`; it becomes workable when that agent's result arrives. That
  holds as well while the agent is continued (`resume`) for another issue: the row waits until that run ends.
  An agent that holds only some rows has a line `Issue: i1 items 2, 3` in its prompt. A row's number is its
  place among all rows of its issue, finished ones counted, so it stays when another row closes; the line
  "Row numbers" in the system prompt gives those of the shown rows, and the list the user reads has none.
  Only a line that says nothing else is an order. A `resume` whose order names a closed row or a row or an
  issue that does not exist is refused and changes nothing; a new agent starts all the same, and its start
  message says what is wrong and which rows it holds. A line that comes near, such as `Issue: i1 items 1-3`,
  stops nothing and is named in the answer. A line in a fenced block is text, unless the block is the whole
  prompt. A step loaded from a blueprint whose text is on the list already gets a number in front,
  `(2) Run the tests`: use that text to tick it.
- Two statuses wait for the user. `held`: he told you to wait with it. Its `quote` holds his words, and
  counts only when they stand in a message that he typed himself, so no agent and no guess can hold a row.
  `waiting: user`: you asked him something, and his next message, whatever it says, opens the row.

## A held row

Only the user's own word frees it:

- **`go`** and nothing else frees every held row: in any case, with ending punctuation, as `ok go`, in quotes or
  backticks, with a list dash or an emoji.
- **An order that is exactly the work of a row** ("go, delete the old branch") frees that row. Words that
  repeat the hold ("do not push") free nothing.
- **A longer go** ("go ahead", "yes, go ahead", "go on", "start") never frees a held row, because it is often the
  answer to a question.
- **Nothing that he types while a turn runs** frees one, because he can still take it back.

`go` can be meant for something else: a question of yours is open on the list, the turn before asked him something
or spoke of a go for other work, or it was cut off, by him or by an error. That go leaves the rows held. The next
`go` frees the rows that were named to him then, unless he typed anything else in between.
Right after a message that asked for nothing but the wait, `go` counts at once when your reply asks no question
and says nothing but that this work waits ("Held. Say go and I delete the old branch.").

When a go leaves rows held, you are told so with that message. Do what the go was for, and tell him in one line
that they are still held and that "go" frees them. In that turn the plugin refuses to open them, and it puts the
go on the list as a request only when other work is unfinished.

For any other words of assent ("the docs can go out now") set that row to `open` in the same turn; the plugin
refuses it in a turn that he did not start. A question, "thanks", "not yet", "continue", another agent's message,
a finished agent or a continuation leaves it held.

A held row that is done or that he withdrew is marked as such at any time. A reload keeps a hold, and so
does a handoff whose entry names the row in `replaces`.

## What closes a request

The session closes a request the user typed, with `workforce_done`; a question it answered gets the
status `answered`. The plugin never closes one because of the reply: words cannot tell a question
from a request. It closes only one kind itself: a request that a handoff or blueprint command opened,
when the command put no row on the list. That one stays open when the user asked for more in the same
command, and when the handoff folder has no `items.json`: it is split by hand then (see Handoffs).

A message the session never split into rows stays on the list, as `tracked` once other work is the
current one. Name that row in `workforce_done` with a finished word to close it; any other word
(`standing`, `blocked`) makes it a row of the session's own.

A request the user typed does not let its turn end with nothing written about it: the plugin says once
that it has no status and continues. You then do it, mark it held if he asked you to wait, or give it the
status it has. The same question comes with the first plan of a request that you have split. Until it was
asked, neither gate nor jury looks at the open part of the request. The plugin does not say it when:

- the message reads as a question. A request that is worded like one is not continued either, but it
  stays on the list;
- the message ends in a question mark, unless it asks to go on ("can you continue?");
- the reply asks the user something, no tool has run and the gate has nothing to ask for;
- the plugin has already offered the choice to stop or go on, at the continuation cap.

A message that still has no row is named once at the start of the next turn. It is named once more at
the end of a later turn, when the rows of that turn are finished or it only answered a question. This second time
costs an extra reply, a mark in time saves it. A message that another session sent is named only the second time.

## Adding a block of work

Add each open entry with the `workforce_done` tool, one call per entry, and do not edit the
asks file by hand:

1. For each open entry, call `workforce_done { "item": "<the entry, in one line>", "status": "open" }`.
   Adding a row leaves every existing row on the issue, so new work never replaces work that is
   still open (2026-12-13).
2. A missing row is added at once; an existing row with the same ask is updated in place.
3. Check the list after the calls; the plugin absorbs each mark and shows the updated list.

**One row per entry, never one row for the block — and for a long or multi-part request, one
row per separate thing to do, with each row paraphrased for the list view.** `continue the handoff`, `work the plan` and
`resume the job` are not asks: they name no entry, so the list cannot say what is next, nothing
can be ticked off, and a continuation message has no row to point at. The rows are the source
file's own entries, in its order. A handoff, a plan and a job folder state those entries as
bullets; an entry that cannot be worked as written is still a row, phrased as the question it
raises rather than folded into the block.

The tool call is the trigger: the plugin absorbs the rows onto the issue and shows the list on
the next request of the turn. Do not hand-edit the JSON to add or change rows.

### Handoffs

`handoff` § Pick up step 4: `"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf" handoff load` copies the handoff's `items.json` onto the list, one
row per entry, so nothing is left to split. A handoff without that file is split by hand: each
separate thing under `## Stopped at handoff`, `## Open items` and `## Waiting on the user` becomes
one row, and a bullet that bundles four things becomes four. An entry that starts with an issue
id (`i7 …`) is already on `carried` when this session wrote the handoff, and is not added again;
from another session's handoff it becomes a row like the others. A folder held by another session
stays with that session. The handoff's `next:` line is not a row of its own; it is what its first
entry turns into.

**Pickup and update are different acts.** Starting from a handoff (the session start names one,
or the user says to continue it) makes the work list the handoff's representative: its entries
become the rows, the handoff is marked consumed, and it is retired once those rows are done, by
folding it into the next handoff or deleting the folder. Updating a handoff the user names, or
one this session wrote and left open, rewrites that folder in place and keeps its `created:`
line; it does not seed a second list. In both cases the list is the live record, and a handoff
with no row left has nothing to carry.

### Plans and trackers

`blueprint` § Resume step 3 and its "How to run" line: the current section's open steps become
rows, in order, stopping at any human gate before it. A human gate is a row too; do not start
the step behind it until the row is answered.

### Job folders

`working-files`: when a job folder is resumed, its `JOB.md` `## Open items` become rows the
same way. When the work finishes, mark the rows done before the folder is deleted, so the list
never points at a deleted job.

## Working the list

- Work the rows in order. Update the status as each one finishes, so the list the user sees is
  true. Use only the `workforce_done` tool with `{item, status, proof}` (it updates the current
  issue or a carried row atomically and absorbs the mark at once); do not edit the asks
  checklist by hand.
- The visible list shows the first five open rows of this session, over all its issues, one line
  each (`status  shortened ask`), followed by `and N more items` when the queue is larger. The
  rows shown are the rows the session can mark; rows outside the head stay on the record and
  move up as rows close. Nothing is dropped for age or a count. A row of another session is
  never among them, however long that session has been quiet: its work comes here through a
  handoff only, and an entry's `replaces` closes the old row in the session where it lives.
- **A row being worked says `working` and stays on the list.** Only a closed row (done,
  answered, dropped) leaves it (user direction, 2026-12-13): a disappearing row reads as
  dropped work, and the list is the confirmation of what is in hand.
- **The row's `status` is the display.** The renderer prints every non-closed row, one per
  line, as its status followed by the shortened/paraphrased ask, with any running agent label;
  the reply relays that output as it stands. The behaviour lives in the data and the renderer, not in a paragraph a later
  session has to remember.
- A finished row is dropped from the list: once `workforce_done` records its status, the plugin
  absorbs it into the issue record and rewrites the file without it. The record keeps the finished row
  for the close-out; the list shows what is left. Do not print a finished row again.
- The plugin continues the turn while session-written rows are open. The only stop is a
  question that presents the user with a choice; a running child does not stop it (the next
  row is taken, and the dependency named). The continuation cap (25 per user turn) does not
  stop it either: it sends one message that presents the choice to continue or stop.
- A row that cannot close must be marked `standing`, `blocked` or `dropped` with `workforce_done`;
  leaving it `open` is what keeps the turn alive. When a session is about to end with a `blocked` row and no agent running,
  the loop hands it out once more; if it still cannot be done, main says so plainly to the user.
