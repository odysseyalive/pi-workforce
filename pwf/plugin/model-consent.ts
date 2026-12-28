/** The user's yes to the models a project chooses for its agents: the question, and the line that
 * says that a project's choices are not used. What counts is decided in model-modes.ts. */
import { storeModelDecision } from "./hook-approval.ts";
import { askAboutList, listRows, MAX_LIST_ROWS } from "./hooks.ts";
import { describeProjectChoice, ignoredChoiceLine, loadModelModes, type ModelModesResolution } from "./model-modes.ts";
import { reportDegrade, reportNotice } from "./report.ts";

const NOT_NOW = "Not now";
const USE_MODELS = "Use these models";
const FIRST_PI = "PI_WORKFORCE_FIRST_PI";

/** Whether another Pi started this one: then the model may have typed its commands. Also marks this
 * process for whatever it starts. Pi's own markers are set in every Pi, so they do not tell. */
export function startedInsidePi(): boolean {
  process.env[FIRST_PI] ??= String(process.pid);
  return process.env[FIRST_PI] !== String(process.pid);
}

/** Show the choices that are not in effect and ask. Undefined: no window, or no answer. */
async function answerFor(ctx: any, resolution: ModelModesResolution, intro: string): Promise<boolean | undefined> {
  if (!resolution.ignored || ctx?.mode !== "tui" || !ctx.hasUI || typeof ctx.ui?.select !== "function") return undefined;
  const sessionModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
  const { lines, billing } = await describeProjectChoice(resolution.ignored.wanted, resolution, sessionModel, ctx.modelRegistry);
  if (listRows(lines) > MAX_LIST_ROWS) return undefined;
  const answer = await askAboutList(ctx, { intro, lines, noun: "line",
    question: [...billing, "Use these models in this project?"].join("\n"), answers: [NOT_NOW, USE_MODELS] });
  return answer === USE_MODELS ? true : answer === NOT_NOW ? false : undefined;
}

/** Ask about choices nobody has answered for, once in a session; `asked` holds what was asked. */
export async function askModelChoice(ctx: any, asked: Set<string>): Promise<void> {
  const resolution = loadModelModes(ctx.cwd);
  const open = resolution.ignored;
  if (!open || open.refused || asked.has(open.sha256)) return;
  asked.add(open.sha256);
  const yes = await answerFor(ctx, resolution, "This project chooses other models for your agents than your own settings do:");
  if (yes === undefined) return;
  try { storeModelDecision(ctx.cwd, open.sha256, yes ? "yes" : "no"); }
  catch (error) { reportNotice({ ctx, message: `Your answer about the models could not be stored: ${error instanceof Error ? error.message : error}`, kind: "warning" }); }
  if (!yes) reportIgnoredChoice({ ctx }, loadModelModes(ctx.cwd));
}

/** Whether the user agrees to a change of the project's choices that the model asked for. */
export async function confirmModelChoice(ctx: any, resolution: ModelModesResolution): Promise<boolean> {
  return await answerFor(ctx, resolution, "The model asks to give the agents of this project these models:") === true;
}

/** Say once in a session that the agents do not run on what the project chooses. */
export function reportIgnoredChoice(target: { ctx: any } | { cwd: string }, resolution: ModelModesResolution): void {
  if (!resolution.ignored) return;
  const message = ignoredChoiceLine(resolution.ignored);
  try { reportDegrade({ ...target, where: "project_models", message, short: message, stderrLine: message }); }
  catch { /* reporting must never stop an agent */ }
}
