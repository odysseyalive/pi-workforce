/** The user's yes to other models for their agents, chosen by a project or asked for by the model:
 * the question, and the line that says that a project's choices are not used. What counts is
 * decided in model-modes.ts. */
import { acceptSettings, refuseSettings, settingsKey } from "./accepted-models.ts";
import { discoverAgents, type BrokenHandbook } from "./agents.ts";
import { agentDir } from "./config.ts";
import { askAboutList, listRows, MAX_LIST_ROWS, visible } from "./hooks.ts";
import {
  brokenHandbookLines, changeLines, describeProjectChoice, loadModelModes, modelMapBase, projectChoiceLine, renewProjectAnswer, settingsFromText, settingsQuestion, storeProjectAnswer, tooLongToAsk, waitingLine,
  type ModelConsentQuestion, type ModelModesOverride, type ModelModesResolution,
} from "./model-modes.ts";
import { reportDegrade, reportNotice } from "./report.ts";
import { screenText } from "./short-text.ts";

const NOT_NOW = "Not now";
const USE_MODELS = "Use these models";

/** Show the models that the agents would start on and ask. Undefined: no window, or no answer. `keep`
 * is the no to settings that wait, which does more than leave things as they are. */
async function answerFor(ctx: any, question: ModelConsentQuestion, intro: string, keep?: string): Promise<boolean | undefined> {
  const { scope, wanted, own, loginOnly, changes } = question;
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
    const parts = changeLines(question);
    const starts = keep && wanted.mode === "anthropic" && lines.length ? [wanted.modeSource === "project" ? "In this project your agents would start on:" : "Your agents would start on:", ...lines.map((line) => `  ${line}`)] : [];
    const fits = listRows([...parts, ...starts]) <= MAX_LIST_ROWS;
    lines.splice(0, lines.length, ...parts, ...(fits || !starts.length ? starts : [`Your agents would start on ${starts.length - 1} models by these settings, too many to list here.`]));
  }
  if (then.mode === "multi") lines.push(...brokenHandbookLines(ctx.cwd, broken));
  if (changes ? question.tooLong : listRows(lines) > MAX_LIST_ROWS) return undefined;
  const no = keep ?? NOT_NOW;
  const answer = await askAboutList(ctx, { intro, lines, noun: "line", answers: [no, USE_MODELS],
    question: [...billing, `Use ${loginOnly ? "this login" : "these models"} in ${scope === "all" ? "all projects" : "this project"}?`, ...(keep ? ["Esc: ask me again next time."] : [])].join("\n") });
  return answer === USE_MODELS ? true : answer === no ? false : undefined;
}

/** The same choices with other logins are another question. */
const questionId = ({ sha256, wanted }: NonNullable<ModelModesResolution["ignored"]>): string =>
  JSON.stringify([sha256, wanted.mode, wanted.provider, wanted.picks]);

/** Ask about choices nobody has answered for, once in a session; `asked` holds what was asked. */
export async function askModelChoice(ctx: any, asked: Set<string>): Promise<void> {
  const isOpen = ({ ignored }: ModelModesResolution): boolean =>
    Boolean(ignored && !ignored.refused && !ignored.unpicked && !asked.has(questionId(ignored)));
  let resolution = loadModelModes(ctx.cwd);
  // The user's own settings come first: what a project makes of the agents depends on them.
  if (resolution.waiting && isOpen(resolution)) {
    await askOwnSettings(ctx, "answer");
    resolution = loadModelModes(ctx.cwd);
  }
  const open = resolution.ignored;
  if (!open || !isOpen(resolution) || resolution.waiting) return;
  asked.add(questionId(open));
  const yes = await answerFor(ctx, { scope: "project", wanted: open.wanted, own: resolution }, open.earlier?.length
    ? `You agreed to this project's models with your ${open.earlier.map((login) => visible(login)).join(" and ")} login. By your settings now your agents would start on:`
    : open.earlier ? "You agreed to this project's models before, but Workforce did not keep for which login. Your agents would start on:"
    : open.wanted.mode === "multi"
    ? "This project uses multi mode: your agents would run on the models that you picked for it yourself:"
    : "This project chooses other models for your agents than your own settings do:");
  if (yes === undefined) return;
  try { storeProjectAnswer(ctx.cwd, agentDir(), open.wanted, yes); }
  catch (error) { reportNotice({ ctx, message: `Your answer about the models could not be stored: ${error instanceof Error ? error.message : error}`, kind: "warning" }); }
  if (!yes) reportIgnoredChoice({ ctx }, loadModelModes(ctx.cwd));
}

/** Whether the user agrees to a change of the models of their agents that they did not type themselves. */
export async function confirmModelChoice(ctx: any, question: ModelConsentQuestion, asker = "The model"): Promise<boolean> {
  const { scope, wanted, loginOnly, changes } = question;
  if (changes) return await answerFor(ctx, question, "The model asks to change your own settings for the agents of all projects.") === true;
  const asks = scope === "project" ? `${asker} asks to give the agents of this project` : `${asker} asks to switch your agents in all projects to`;
  const intro = scope === "all" && loginOnly
    ? `${asker} asks to use another login for anthropic mode in all projects. ` +
      (wanted.mode === "anthropic" ? "Your agents would start on:" : "The mode is off now; in it your agents would start on:")
    : `${asks} ${wanted.mode === "multi" ? "the models that you picked for multi mode" : "these models"}:`;
  return await answerFor(ctx, question, intro) === true;
}

/** What was asked in this session about the user's own settings; agents that start together share a question. */
const settled = new Map<string, Promise<void>>();
/** Edits of the settings file that the user agreed to and that are not written yet, by session. */
const agreedEdits = new Map<string, { call: string; next: ModelModesOverride; written: Promise<void>; done: () => void }>();
/** An edit that the user agreed to and that another guard refused, as the values before and after it:
 * when the model sends the same edit in its next message, that is no second question. */
const lastYes = new Map<string, string>();
const EDIT_WAIT_MS = 10_000;

const sessionOf = (ctx: any): string => String(ctx?.sessionManager?.getSessionId?.() ?? "");

/** The one question for a settings file that says something else than the user agreed to, once in a
 * session for the same settings. When something `needs` the answer it comes also while the change has
 * no effect, and for a command that the user typed again after an Esc. */
export async function askOwnSettings(ctx: any, needs?: "answer" | "typed"): Promise<void> {
  const edit = agreedEdits.get(sessionOf(ctx));
  // Between a yes to an edit and the written file there is nothing to ask.
  if (edit) await Promise.race([edit.written, new Promise((resolve) => setTimeout(resolve, EDIT_WAIT_MS).unref())]);
  if (ctx?.mode !== "tui" || !ctx.hasUI) return;
  const resolution = loadModelModes(ctx.cwd);
  const { waiting } = resolution;
  if (!waiting || !waiting.matters && !needs || tooLongToAsk(ctx.cwd, resolution)) return;
  const id = `${sessionOf(ctx)} ${waiting.key}`;
  const before = settled.get(id);
  await before;
  if (!before || needs === "typed" && settled.get(id) === before) settled.set(id, settleOwnSettings(ctx, waiting.key));
  await settled.get(id);
}

async function settleOwnSettings(ctx: any, key: string): Promise<void> {
  const resolution = loadModelModes(ctx.cwd);
  const { waiting, userOverride } = resolution;
  if (waiting?.key !== key) return;
  // What agents start on here can depend on this project's file as well.
  const question = { ...settingsQuestion(ctx.cwd, userOverride, waiting.asked, { agents: discoverAgents(ctx.cwd, []), mode: waiting.wanted.mode, first: waiting.first }), wanted: waiting.wanted };
  const yes = await answerFor(ctx, question, waiting.first
    ? "Workforce now keeps which models you agreed to for your agents, and has no such record yet. Until you answer, your agents run on your session's model. Your settings file says:"
    : "Your settings file for the agents' models says something else than you agreed to in Pi's window. Until you answer, your agents stay on what you agreed to.", waiting.first ? "No, use my session's model" : "Keep what I agreed to before");
  if (yes === undefined) return;
  const say = (message: string, kind: "info" | "warning" = "info"): void => reportNotice({ ctx, message, kind });
  try {
    const outcome = yes ? acceptSettings(agentDir(), modelMapBase(), waiting.asked) || "changed" : refuseSettings(agentDir(), modelMapBase(), key);
    if (outcome === true) return renewProjectAnswer(ctx.cwd, agentDir(), waiting.wanted);
    if (outcome === "agreed") say("In another window you agreed to these settings meanwhile, so they count: /model-mode status shows them.", "warning");
    else if (outcome !== "changed") {
      say(waiting.first ? `Your settings file names no models now, so your agents run on your session's model. What it said is kept as ${outcome.kept}.`
        : `Your settings file has back what you agreed to before. The other text is kept as ${outcome.kept}.`);
    }
    else if (!loadModelModes(ctx.cwd).waiting) say("Your settings were changed in another window meanwhile, and what you agreed to there counts: /model-mode status shows it.", "warning");
  } catch (error) {
    say(`Your answer about the models could not be stored: ${error instanceof Error ? error.message : error}`, "warning");
    return;
  }
  // The file changed while the question was open: what it says now is another question.
  const next = loadModelModes(ctx.cwd).waiting?.key;
  if (next && next !== key) await askOwnSettings(ctx, "answer");
}

/** Whether an edit that the user agreed to is still to be written. */
export function settingsEditOpen(ctx: any): boolean {
  return agreedEdits.has(sessionOf(ctx));
}

/** Why the model may not write this text into the user's own settings file; undefined when the user
 * agreed in the window, or when nothing changes. The yes is recorded when the file is written. */
export async function settingsEditReason(ctx: any, path: string, after: string, call: string): Promise<string | undefined> {
  if (settingsEditOpen(ctx)) return `another change of ${path} that the user agreed to is not written yet; send this one after it. Nothing changed`;
  let next: ModelModesOverride;
  let resolution: ModelModesResolution;
  try { [next, resolution] = [settingsFromText(path, after), loadModelModes(ctx.cwd)]; }
  catch (error) { return `${screenText(error instanceof Error ? error.message : error)}. Nothing changed.`; }
  if (resolution.waiting) return `${path} waits for the user's answer to an earlier change; Pi asks them in its window. Nothing changed.`;
  const question = settingsQuestion(ctx.cwd, resolution.userOverride, next);
  if (!question.changes!.length && !question.dormant!.length) return undefined;
  const base = modelMapBase();
  const edit = `${settingsKey(resolution.userOverride, base)} ${settingsKey(next, base)}`;
  if (lastYes.get(sessionOf(ctx)) === edit || await confirmModelChoice(ctx, question)) {
    lastYes.set(sessionOf(ctx), edit);
    let done = (): void => {};
    const written = new Promise<void>((resolve) => { done = resolve; });
    agreedEdits.set(sessionOf(ctx), { call, next, written, done });
    return undefined;
  }
  const { own, wanted } = question;
  const command = own.provider === wanted.provider ? "" : `type /model-mode provider ${wanted.provider} --all in Pi's window, or `;
  return "Only the user can change the login and the agents rows of their own settings, and has not: " +
    `they can ${command}change ${path} by hand. Nothing changed.`;
}

/** The edit that the user agreed to is over: what they agreed to counts when the file says it now.
 * Without `call` the turn is over, and with it every edit. A yes that was not used is good for one more
 * turn when the call was refused before it ran, and for none when it ran. */
export function settingsEditDone(ctx: any, call?: string): void {
  const edit = agreedEdits.get(sessionOf(ctx));
  if (call === undefined ? !edit : edit?.call === call) lastYes.delete(sessionOf(ctx));
  if (!edit || call !== undefined && edit.call !== call) return;
  agreedEdits.delete(sessionOf(ctx));
  try { acceptSettings(agentDir(), modelMapBase(), edit.next); }
  catch { /* it was not written: the file is as it was, or asks for an answer */ }
  finally { edit.done(); }
}

/** Say once in a session that the agents do not run on what the project or a changed file chooses. */
export function reportIgnoredChoice(target: { ctx: any } | { cwd: string }, resolution: ModelModesResolution): void {
  const cwd = "ctx" in target ? target.ctx.cwd : target.cwd;
  for (const message of [waitingLine(cwd, resolution), projectChoiceLine(resolution)]) {
    if (!message) continue;
    try { reportDegrade({ ...target, where: "project_models", message, short: message, stderrLine: message }); }
    catch { /* reporting must never stop an agent */ }
  }
}
