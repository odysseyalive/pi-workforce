/** A bash command that must not run, answered with an ordinary result: a juror reports what it
 * finds, and a command it may not run is no error of the session. Pi itself knows only an error
 * for a blocked call, so our own bash tool (bash-tool.ts) gives the answer.
 */

/** The guideline of our bash tool, by which it is recognised here. */
export const BASH_DESCRIPTION_GUIDANCE =
  "Optional description for any bash command that may run in the background or wait for the heavy queue: " +
  "three to six plain words starting with a verb that say what the script does, not that it starts in the background, " +
  "with no codes, ids, hashes, paths or flags, such as \"Run the parser tests\".";

/** The input field in which a guard hands over the answer. */
export const NOT_RUN_FIELD = "workforceNotRun";
const REFUSED_STATUS = "refused";

/** Let our bash tool answer this call with `text` instead of running it. False when another tool
 * would get the call; the caller then has to block it. */
export function answerWithoutRunning(pi: any, event: any, text: string): boolean {
  let tool: any;
  try { tool = pi.getAllTools().find((candidate: any) => candidate?.name === event.toolName); }
  catch { return false; }
  if (event.toolName !== "bash" || !event.input || !tool?.promptGuidelines?.includes?.(BASH_DESCRIPTION_GUIDANCE)) return false;
  event.input[NOT_RUN_FIELD] = text;
  return true;
}

export function refusedResult(text: string): any {
  return { content: [{ type: "text", text }], details: { status: REFUSED_STATUS } };
}

/** Whether a result says that its command was not run: neither a success nor a failure. */
export function isRefusedResult(result: any): boolean {
  return result?.details?.status === REFUSED_STATUS;
}
