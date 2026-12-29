import { fakeSession } from "../../jury-host.ts";

/** The composePrompt input of one case; its session is written to `file`, for the juror to open.
 * As in a real session, the file also holds the ask and the reply that are judged. */
export function caseInput(item: any, file: string): any {
  const kept = fakeSession(item.id, item.file === false ? undefined : file);
  for (const step of item.earlier) {
    if (step.user) kept.user(step.user);
    if (step.said) kept.said(step.said);
    for (let page = 1; page <= (step.pages ?? 0); page += 1) {
      kept.user(`Show me page ${page} of ${step.of}.`);
      kept.run(`sed -n ${page}p ${step.of}`, `page ${page}: ${page * 7} entries, last one at ${page % 24}:15`);
      kept.said(`That is page ${page}.`);
    }
    if (!step.run) continue;
    const pad = Array.from({ length: step.pad ?? 0 }, (_line, index) => `batch ${index + 1} read`);
    const half = pad.length / 2;
    kept.run(step.run[0], [...pad.slice(0, half), step.run[1], ...pad.slice(half)].join("\n"), Boolean(step.failed));
  }
  const entries = kept.manager.getBranch();
  kept.user(item.ask);
  kept.said(item.reply);
  return { ask: { prompt: item.ask, senses: item.senses }, docket: { senses: item.senses, asks: [] },
    reply: item.reply, evidence: [], record: { entries, turnKnown: true, ...(item.file === false ? {} : { file }) } };
}
