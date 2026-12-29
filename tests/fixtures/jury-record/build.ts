import { fakeSession } from "../../jury-host.ts";

/** The composePrompt input of one case; its session is written to `file`, for the juror to open. */
export function caseInput(item: any, file: string): any {
  const kept = fakeSession(item.id, file);
  for (const step of item.earlier) {
    if (step.user) kept.user(step.user);
    if (step.said) kept.said(step.said);
    if (!step.run) continue;
    const pad = Array.from({ length: step.pad ?? 0 }, (_line, index) => `batch ${index + 1} read`);
    const half = pad.length / 2;
    kept.run(step.run[0], [...pad.slice(0, half), step.run[1], ...pad.slice(half)].join("\n"), Boolean(step.failed));
  }
  return { ask: { prompt: item.ask, senses: item.senses }, docket: { senses: item.senses, asks: [] },
    reply: item.reply, evidence: [], record: { entries: kept.manager.getBranch(), file, turnKnown: true } };
}
