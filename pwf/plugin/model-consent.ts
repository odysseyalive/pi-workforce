/** The user's yes to other models for their agents, chosen by a project or asked for by the model:
 * the question, and the line that says that a project's choices are not used. What counts is
 * decided in model-modes.ts. */
import { discoverAgents, type BrokenHandbook } from "./agents.ts";
import { storeModelDecision } from "./hook-approval.ts";
import { askAboutList, listRows, MAX_LIST_ROWS } from "./hooks.ts";
import {
  brokenHandbookLines, describeProjectChoice, loadModelModes, projectChoiceLine, settingsEdit, type ModelConsentQuestion, type ModelModesResolution,
} from "./model-modes.ts";
import { reportDegrade, reportNotice } from "./report.ts";
import { screenText } from "./short-text.ts";

const NOT_NOW = "Not now";
const USE_MODELS = "Use these models";

/** Show the models that the agents would start on and ask. Undefined: no window, or no answer. */
async function answerFor(ctx: any, { scope, wanted, own, loginOnly, edit }: ModelConsentQuestion, intro: string): Promise<boolean | undefined> {
  if (wanted.mode === "multi" && !wanted.picks || ctx?.mode !== "tui" || !ctx.hasUI || typeof ctx.ui?.select !== "function") return undefined;
  const sessionModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
  // A login is for anthropic mode, also while that is off.
  const [then, now] = loginOnly || edit ? [wanted, own].map((resolution) => ({ ...resolution, mode: "anthropic" as const })) : [wanted, own];
  const broken: BrokenHandbook[] = [];
  const agents = discoverAgents(ctx.cwd, broken);
  const { lines: models, billing } = await describeProjectChoice(then, now, sessionModel, ctx.modelRegistry, agents);
  const lines = edit ?? models;
  if (then.mode === "multi") lines.push(...brokenHandbookLines(ctx.cwd, broken));
  if (listRows(lines) > MAX_LIST_ROWS) return undefined;
  const answer = await askAboutList(ctx, { intro, lines, noun: "line", answers: [NOT_NOW, USE_MODELS],
    question: [...billing, `Use ${loginOnly ? "this login" : "these models"} in ${scope === "all" ? "all projects" : "this project"}?`].join("\n") });
  return answer === USE_MODELS ? true : answer === NOT_NOW ? false : undefined;
}

/** Ask about choices nobody has answered for, once in a session; `asked` holds what was asked. */
export async function askModelChoice(ctx: any, asked: Set<string>): Promise<void> {
  const resolution = loadModelModes(ctx.cwd);
  const open = resolution.ignored;
  if (!open || open.refused || open.unpicked || asked.has(open.sha256)) return;
  asked.add(open.sha256);
  const yes = await answerFor(ctx, { scope: "project", wanted: open.wanted, own: resolution }, open.wanted.mode === "multi"
    ? "This project uses multi mode: your agents would run on the models that you picked for it yourself:"
    : "This project chooses other models for your agents than your own settings do:");
  if (yes === undefined) return;
  try { storeModelDecision(ctx.cwd, open.sha256, yes ? "yes" : "no"); }
  catch (error) { reportNotice({ ctx, message: `Your answer about the models could not be stored: ${error instanceof Error ? error.message : error}`, kind: "warning" }); }
  if (!yes) reportIgnoredChoice({ ctx }, loadModelModes(ctx.cwd));
}

/** Whether the user agrees to a change of the models of their agents that they did not type themselves. */
export async function confirmModelChoice(ctx: any, question: ModelConsentQuestion): Promise<boolean> {
  const { scope, wanted, loginOnly, edit } = question;
  if (edit) {
    return await answerFor(ctx, question, "The model asks to change your own settings for the agents of all projects. " +
      { anthropic: "This changes:", single: "Anthropic mode is off now; in it this changes:",
        multi: "Multi mode is on, in which only the thinking levels of these rows count. This changes:" }[wanted.mode]) === true;
  }
  const asks = scope === "project" ? "The model asks to give the agents of this project" : "The model asks to switch your agents in all projects to";
  const intro = scope === "all" && loginOnly
    ? "The model asks to use another login for anthropic mode in all projects. " +
      (wanted.mode === "anthropic" ? "Your agents would start on:" : "The mode is off now; in it your agents would start on:")
    : `${asks} ${wanted.mode === "multi" ? "the models that you picked for multi mode" : "these models"}:`;
  return await answerFor(ctx, question, intro) === true;
}

/** Why the model may not write this text into the user's own settings file; undefined when the user
 * agreed in the window, or when neither the login nor a row changes. */
export async function settingsEditReason(ctx: any, path: string, before: string | undefined, after: string): Promise<string | undefined> {
  let question: ModelConsentQuestion | undefined;
  try { question = settingsEdit(ctx.cwd, path, before, after); }
  catch (error) { return `${screenText(error instanceof Error ? error.message : error)}. Nothing changed.`; }
  if (!question || await confirmModelChoice(ctx, question)) return undefined;
  const { own, wanted } = question;
  const command = own.provider === wanted.provider ? "" : `type /model-mode provider ${wanted.provider} --all in Pi's window, or `;
  return "Only the user can change the login and the agents rows of their own settings, and has not: " +
    `they can ${command}change ${path} by hand. Nothing changed.`;
}

/** Say once in a session that the agents do not run on what the project chooses. */
export function reportIgnoredChoice(target: { ctx: any } | { cwd: string }, resolution: ModelModesResolution): void {
  const message = projectChoiceLine(resolution);
  if (!message) return;
  try { reportDegrade({ ...target, where: "project_models", message, short: message, stderrLine: message }); }
  catch { /* reporting must never stop an agent */ }
}
