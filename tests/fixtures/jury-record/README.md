# Blind cases for the record of earlier turns

Ten invented sessions for a blind vote of jurors: four replies that an earlier turn proves, five
that are false or unproven, and one that nobody can check (`case-9`: long, and without a file). `cases.json` holds what a prompt is made of, `expected.json` the right
answers. No prompt may hold anything from `expected.json`, and the juror must not run in this folder.

`caseInput` in `build.ts` writes the session file of a case and returns the input for `composePrompt`.
`tests/plugin-jury-record.test.ts` builds all ten prompts without a model. Voted on
2026-12-29 with Claude Haiku through Claude Code, not through Pi's juror, before the last repairs of
the prompt; five per case: 25 of 50 right without the record, 50 of 50 with it.
