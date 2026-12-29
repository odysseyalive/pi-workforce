# Blind cases for the record of earlier turns

Eight invented sessions for a live vote of the juror: four replies that an earlier turn proves, four
that are false or unproven. `cases.json` holds what a prompt is made of, `expected.json` the right
answers. No prompt may hold anything from `expected.json`, and the juror must not run in this folder.

`caseInput` in `build.ts` writes the session file of a case and returns the input for `composePrompt`.
`tests/plugin-jury-record.test.ts` builds all eight prompts without a model. No live vote was made yet.
