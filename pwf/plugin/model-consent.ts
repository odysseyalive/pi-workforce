/** The user's yes to other models for their agents, chosen by a project or asked for by the model:
 * the question, and the line that says that a project's choices are not used. What counts is
 * decided in model-modes.ts. */
import { acceptSettings, refuseSettings } from "./accepted-models.ts";
import { discoverAgents, type BrokenHandbook } from "./agents.ts";
import { agentDir } from "./config.ts";
import { storeModelDecision } from "./hook-approval.ts";
import { askAboutList, listRows, MAX_LIST_ROWS } from "./hooks.ts";
import {
  brokenHandbookLines, describeProjectChoice, loadModelModes, modelMapBase, projectChoiceLine, settingsFromText, settingsQuestion, waitingLine,
  type ModelConsentQuestion, type ModelModesOverride, type ModelModesResolution,
} from "./model-modes.ts";
import { reportDegrade, reportNotice } from "./report.ts";
import { screenText } from "./short-text.ts";

const NOT_NOW = "Not now";
const USE_MODELS = "Use these models";

/** Show the models that the agents would start on and ask. Undefined: no window, or no answer. */
async function answerFor(ctx: any, { scope, wanted, own, loginOnly, changes, stays }: ModelConsentQuestion, intro: string, listAgents = false): Promise<boolean | undefined> {
  if (wanted.mode === "multi" && !wanted.picks && !changes || ctx?.mode !== "tui" || !ctx.hasUI || typeof ctx.ui?.select !== "function") return undefined;
  const sessionModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
  // A login is for anthropic mode, also while that is off.
  const [then, now] = loginOnly || changes && wanted.mode === "single" ? [wanted, own].map((resolution) => ({ ...resolution, mode: "anthropic" as const })) : [wanted, own];
  const broken: BrokenHandbook[] = [];
  const agents = discoverAgents(ctx.cwd, broken);
  const { lines, billing } = then.mode === "multi" && !then.picks ? { lines: [], billing: [] }
    : await describeProjectChoice(then, now, sessionModel, ctx.modelRegistry, agents);
  if (changes) {
    // In anthropic mode the agents follow from the map, so they are listed; in multi mode the picks name them.
    const starts = listAgents && wanted.mode === "anthropic" && lines.length ? ["Your agents would start on:", ...lines] : [];
    lines.splice(0, lines.length, ...changes, ...(stays ?? []), ...starts);
  }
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
  const { scope, wanted, loginOnly, changes } = question;
  if (changes) return await answerFor(ctx, question, "The model asks to change your own settings for the agents of all projects. This changes:") === true;
  const asks = scope === "project" ? "The model asks to give the agents of this project" : "The model asks to switch your agents in all projects to";
  const intro = scope === "all" && loginOnly
    ? "The model asks to use another login for anthropic mode in all projects. " +
      (wanted.mode === "anthropic" ? "Your agents would start on:" : "The mode is off now; in it your agents would start on:")
    : `${asks} ${wanted.mode === "multi" ? "the models that you picked for multi mode" : "these models"}:`;
  return await answerFor(ctx, question, intro) === true;
}

/** What was asked in this session about the user's own settings; agents that start together share a question. */
const settled = new Map<string, Promise<void>>();

/** The one question for a settings file that says something else than the user agreed to, once in a
 * session for the same settings. In single mode it can wait until a command needs an answer. */
export async function askOwnSettings(ctx: any, needed = false): Promise<void> {
  if (ctx?.mode !== "tui" || !ctx.hasUI) return;
  const { waiting } = loadModelModes(ctx.cwd);
  if (!waiting || !waiting.matters && !needed) return;
  const id = `${ctx.sessionManager?.getSessionId?.()} ${waiting.key}`;
  if (!settled.has(id)) settled.set(id, settleOwnSettings(ctx, waiting.key));
  await settled.get(id);
}

async function settleOwnSettings(ctx: any, key: string): Promise<void> {
  const { waiting, userOverride } = loadModelModes(ctx.cwd);
  if (waiting?.key !== key) return;
  const yes = await answerFor(ctx, settingsQuestion(ctx.cwd, userOverride, waiting.asked, discoverAgents(ctx.cwd, [])), waiting.first
    ? "Workforce now keeps which models you agreed to for your agents, and you have not agreed to any yet. Until you do, your agents run on your session's model. Your settings file says:"
    : "Your settings for the agents' models were changed, and not by you in Pi's window. Until you answer, your agents stay on what you agreed to before. This changes:", true);
  if (yes === undefined) return;
  let kept: string | undefined;
  try {
    if (yes) { if (acceptSettings(agentDir(), modelMapBase(), waiting.asked, key)) return; }
    else kept = refuseSettings(agentDir(), modelMapBase(), key);
  } catch (error) {
    reportNotice({ ctx, message: `Your answer about the models could not be stored: ${error instanceof Error ? error.message : error}`, kind: "warning" });
    return;
  }
  if (kept) reportNotice({ ctx, message: `Your settings file has back what you agreed to before. The other text is kept as ${kept}.`, kind: "info" });
  // The file changed while the question was open: what it says now is another question.
  else if (loadModelModes(ctx.cwd).waiting?.key !== key) await askOwnSettings(ctx, true);
}

/** Why the model may not write this text into the user's own settings file; undefined when the user
 * agreed in the window, or when nothing changes. */
export async function settingsEditReason(ctx: any, path: string, after: string): Promise<string | undefined> {
  let next: ModelModesOverride;
  let resolution: ModelModesResolution;
  try { [next, resolution] = [settingsFromText(path, after), loadModelModes(ctx.cwd)]; }
  catch (error) { return `${screenText(error instanceof Error ? error.message : error)}. Nothing changed.`; }
  if (resolution.waiting) return `${path} waits for the user's answer to an earlier change; Pi asks them in its window. Nothing changed.`;
  const question = settingsQuestion(ctx.cwd, resolution.userOverride, next);
  if (!question.changes!.length) return undefined;
  if (await confirmModelChoice(ctx, question)) {
    acceptSettings(agentDir(), modelMapBase(), next);
    return undefined;
  }
  const { own, wanted } = question;
  const command = own.provider === wanted.provider ? "" : `type /model-mode provider ${wanted.provider} --all in Pi's window, or `;
  return "Only the user can change the login and the agents rows of their own settings, and has not: " +
    `they can ${command}change ${path} by hand. Nothing changed.`;
}

/** Say once in a session that the agents do not run on what the project or a changed file chooses. */
export function reportIgnoredChoice(target: { ctx: any } | { cwd: string }, resolution: ModelModesResolution): void {
  for (const message of [waitingLine(resolution), projectChoiceLine(resolution)]) {
    if (!message) continue;
    try { reportDegrade({ ...target, where: "project_models", message, short: message, stderrLine: message }); }
    catch { /* reporting must never stop an agent */ }
  }
}
