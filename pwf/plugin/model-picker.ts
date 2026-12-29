/** The three questions of multi mode: a list of the models of the user's logins, with a search field.
 * Only the user answers them, in Pi's window; what they pick is stored by setModelMode. */
import { WORK_KINDS } from "./agents.ts";
import {
  agentsByWork, choosePicksCommand, extensionProblem, loadModelModes, offeredModels, pickText, WORK_LABELS,
  type AgentRef, type ModelModeScope, type ModelPicks,
} from "./model-modes.ts";
import { cutToWidth, screenText, visibleWidth } from "./short-text.ts";

const MAX_VISIBLE = 10; // as in Pi's own /model
const MIN_VISIBLE = 3;
/** Two borders, title, input, count and keys, and ten lines that Pi shows around the question. What is
 * too much for the window, Pi cuts off below. */
const OTHER_LINES = 6 + 10;

interface ModelRow {
  provider: string;
  id: string;
  name?: string;
  /** Why the row stands first: the session's model, the saved pick. */
  notes: string[];
}

interface ModelQuestion {
  title: string;
  detail: string;
  /** The agents that follow the detail, as many as there is room for. */
  names?: string[];
  /** Who asks, and what is not in the list. */
  notes?: string[];
  warning?: string;
  rows: ModelRow[];
  /** The row the cursor is on while nothing is typed. */
  selected: number;
}

/** As many names as fit into about `room` columns, and how many more there are. */
function fitNames(names: string[], room: number): string {
  let count = 0;
  for (let used = " and 000 more".length; count < names.length && used + names[count].length <= room; count++) used += names[count].length + 2;
  const shown = names.slice(0, Math.max(1, count)).join(", ");
  return count && count < names.length ? `${shown} and ${names.length - count} more` : shown;
}

/** One question. `done` gets the row, or undefined after Esc. `lib` is Pi's package pi-tui. */
export function modelPicker(lib: any, tui: any, theme: any, keybindings: any, done: (row?: ModelRow) => void, question: ModelQuestion): any {
  const input = new lib.Input();
  let rows = question.rows;
  let at = question.selected;

  const line = (row: ModelRow, selected: boolean, width: number): string => {
    const tail = cutToWidth([` [${screenText(row.provider)}]`, ...row.notes].join(" · "), Math.floor(width * 0.7), "…");
    const room = Math.max(0, width - 2 - visibleWidth(tail));
    const id = cutToWidth(screenText(row.id), room, "…");
    const name = screenText(row.name);
    const more = name && name !== screenText(row.id) ? cutToWidth(` (${name})`, room - visibleWidth(id), "…") : "";
    return `${selected ? theme.fg("accent", "→ ") : "  "}${selected ? theme.fg("accent", id) : id}${theme.fg("muted", more + tail)}`;
  };

  return {
    get focused() { return input.focused; },
    set focused(value: boolean) { input.focused = value; },
    invalidate() { input.invalidate?.(); },
    render(width: number): string[] {
      const wrapped = (color: string, text: string): string[] =>
        lib.wrapTextWithAnsi(text, width).map((part: string) => theme.fg(color, part));
      const border = theme.fg("border", "─".repeat(width));
      const about = [
        ...(question.notes ?? []).flatMap((note) => wrapped("muted", note)),
        ...wrapped("muted", question.detail + fitNames(question.names ?? [], width * 2 - question.detail.length)).slice(0, 3),
        ...(question.warning ? wrapped("warning", question.warning) : []),
      ];
      // The models matter most: in a low window there are fewer of them, then less text above them.
      const free = (tui.terminal?.rows ?? 40) - OTHER_LINES;
      const visible = Math.max(MIN_VISIBLE, Math.min(MAX_VISIBLE, free - about.length));
      const first = Math.max(0, Math.min(at - Math.floor(visible / 2), rows.length - visible));
      return [
        border,
        theme.fg("accent", theme.bold(question.title)),
        ...about.slice(0, Math.max(0, free - visible)),
        ...input.render(width),
        ...rows.slice(first, first + visible).map((row, index) => line(row, first + index === at, width)),
        theme.fg("muted", rows.length ? `  (${at + 1}/${rows.length})` : "  No matching models"),
        theme.fg("dim", "Type to search · Enter picks · Esc stops, nothing changes"),
        border,
      ].map((text) => cutToWidth(text, width, "…"));
    },
    handleInput(data: string): void {
      const page = lib.getSelectPageIndex(keybindings, data, at, rows.length, MAX_VISIBLE);
      if (keybindings.matches(data, "tui.select.cancel")) return done(undefined);
      if (keybindings.matches(data, "tui.select.confirm")) {
        if (rows[at]) done(rows[at]);
        return;
      }
      if (page !== undefined) at = Math.max(0, page);
      else if (keybindings.matches(data, "tui.select.up")) at = at > 0 ? at - 1 : Math.max(0, rows.length - 1);
      else if (keybindings.matches(data, "tui.select.down")) at = at < rows.length - 1 ? at + 1 : 0;
      else {
        const before = input.getValue();
        input.handleInput(data);
        const query = input.getValue();
        if (query !== before) {
          rows = lib.fuzzyFilter(question.rows, query, (row: ModelRow) => `${row.provider}/${row.id} ${row.name ?? ""}`);
          at = query.trim() ? 0 : question.selected;
        }
      }
      tui.requestRender();
    },
  };
}

/** Ask the user for the three models. A text is the reason why there are none. */
export async function askModelPicks(ctx: any, agents: AgentRef[], scope: ModelModeScope, byModel: boolean): Promise<ModelPicks | string> {
  if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui?.custom !== "function") {
    return `Only you can pick the models: type ${choosePicksCommand(scope)} in Pi's window.\n`;
  }
  const offered: Awaited<ReturnType<typeof offeredModels>> = [];
  const problems = new Map<string, string | undefined>(); // one look for all models of a login
  for (const entry of await offeredModels(ctx.modelRegistry)) {
    const name = entry.raw?.api === "pi-virtual" ? `${entry.provider}/${entry.id}` : entry.provider;
    if (!problems.has(name)) problems.set(name, await extensionProblem(ctx.modelRegistry, entry));
    if (!problems.get(name)) offered.push(entry);
  }
  const notes = [...(byModel ? ["The model asks for multi mode. Only you pick the models."] : []),
    ...[...problems].flatMap(([name, problem]) => problem ? [`Not listed: ${cutToWidth(screenText(name), 60, "…")}, because ${problem}.`] : [])];
  if (!offered.length) return ["Pi has no model to pick from. Log in with /login first.", ...notes.slice(byModel ? 1 : 0), ""].join("\n");
  const resolution = loadModelModes(ctx.cwd);
  const names = agentsByWork(resolution, agents);
  const lib = await import("@earendil-works/pi-tui");
  const picks: Partial<ModelPicks> = {};
  for (const kind of WORK_KINDS) {
    const saved = resolution.picks?.[kind];
    const isSession = (row: ModelRow): boolean => row.provider === ctx.model?.provider && row.id === ctx.model?.id;
    const isSaved = (row: ModelRow): boolean => row.provider === saved?.provider && row.id === saved?.model;
    const place = (row: ModelRow): number => isSession(row) ? 0 : isSaved(row) ? 1 : 2;
    const rows = offered.map(({ provider, id, raw }): ModelRow => ({ provider, id, name: raw.name, notes: [] }))
      .sort((a, b) => place(a) - place(b) || a.provider.localeCompare(b.provider));
    for (const row of rows) row.notes = [...(isSession(row) ? ["session's model"] : []), ...(isSaved(row) ? ["your saved pick"] : [])];
    const at = rows.findIndex(isSaved);
    const title = `${WORK_LABELS[kind]}: which model? (${WORK_KINDS.indexOf(kind) + 1} of ${WORK_KINDS.length})`;
    const row = await ctx.ui.custom((tui: any, theme: any, keybindings: any, done: any) =>
      modelPicker(lib, tui, theme, keybindings, done, {
        title, detail: "For ", names: names[kind], notes, rows, selected: Math.max(0, at),
        warning: saved && at < 0 ? `Your saved pick is not available now: ${pickText(saved)}` : undefined,
      }), { blocked: { kind: "question", message: title } }) as ModelRow | undefined;
    if (!row) return "No models picked. ";
    picks[kind] = { provider: row.provider, model: row.id };
  }
  return picks as ModelPicks;
}
