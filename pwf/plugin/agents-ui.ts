/** Shared agent list state, model, below-editor rendering, and key handling for live agents. */
import type { LiveAgentSnapshot } from "./subagent.ts";
import { cutToWidth, normalizeAgentDescription, resolveTerminalWidth, visibleWidth } from "./worklist.ts";
import { screenText } from "./short-text.ts";

export const AGENT_LIST_WIDGET = "workforce-agents";
export const MAIN_AGENT_ID = "main";

export type AgentListTab = "agents" | "scripts";

export interface AgentListState {
  selectedId: string;
  openId: string;
  tab: AgentListTab;
  selectedScriptId?: string;
}

export interface AgentListScript {
  id: string;
  description: string;
  state?: "running" | "waiting-heavy";
  elapsedSeconds?: number;
  live?: boolean;
}

export interface ScriptListRow {
  id: string;
  description: string;
  state: "running" | "waiting-heavy";
  elapsedSeconds: number;
  selected: boolean;
}

export interface AgentListRow {
  id: string;
  kind: "main" | "agent";
  name: string;
  activity: string;
  elapsedSeconds?: number;
  tokens?: number;
  state?: "queued" | "waiting-heavy" | "running" | "finished" | "stopped";
  task?: string;
  selected: boolean;
  open: boolean;
  spawnId?: string;
}

export function createAgentListState(initial: Partial<AgentListState> = {}): AgentListState {
  const selectedId = String(initial.selectedId ?? "").trim() || MAIN_AGENT_ID;
  const openId = String(initial.openId ?? "").trim() || MAIN_AGENT_ID;
  const tab: AgentListTab = initial.tab === "scripts" ? "scripts" : "agents";
  const selectedScriptId = String(initial.selectedScriptId ?? "").trim() || undefined;
  return { selectedId, openId, tab, ...(selectedScriptId ? { selectedScriptId } : {}) };
}

function oneLine(value: unknown): string {
  return screenText(value).replace(/\s+/g, " ").trim();
}

function normalizedState(value: unknown): "queued" | "waiting-heavy" | "running" | "finished" | "stopped" | undefined {
  const raw = String(value ?? "");
  if (raw === "queued" || raw === "waiting for a slot") return "queued";
  if (raw === "waiting-heavy" || raw === "waiting for the heavy queue") return "waiting-heavy";
  if (raw === "running") return "running";
  if (raw === "finished") return "finished";
  if (raw === "stopped" || raw === "aborted") return "stopped";
  return undefined;
}

export function agentTaskText(agent: any): string {
  return normalizeAgentDescription(agent?.description) || normalizeAgentDescription(agent?.task);
}

export function agentStateLabel(state: unknown): string {
  const normalized = normalizedState(state);
  if (normalized === "queued") return "queued";
  if (normalized === "waiting-heavy") return "waiting for the heavy queue";
  if (normalized === "finished") return "finished";
  if (normalized === "stopped") return "stopped";
  return "running";
}

export function agentActivityText(agent: any): string {
  const state = normalizedState(agent?.state);
  if (state === "queued") return "queued";
  if (state === "waiting-heavy") return "waiting for the heavy queue";
  if (state === "finished") return "finished";
  if (state === "stopped") return "stopped";
  return "running";
}

export function agentElapsedSeconds(agent: any, now = Date.now()): number {
  const startedAt = Number(agent?.startedAt);
  if (Number.isFinite(startedAt) && startedAt > 0) {
    return Math.max(0, Math.floor((now - startedAt) / 1000));
  }
  const elapsed = Number(agent?.elapsedSeconds);
  return Number.isFinite(elapsed) && elapsed > 0 ? Math.floor(elapsed) : 0;
}

export function formatAgentElapsed(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  if (minutes < 60) return secs ? `${minutes}m ${secs}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function formatTokenCount(count: number): string {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const value = (n / 1000).toFixed(1);
    return `${value.endsWith(".0") ? value.slice(0, -2) : value}k`;
  }
  const value = (n / 1_000_000).toFixed(1);
  return `${value.endsWith(".0") ? value.slice(0, -2) : value}M`;
}

export function formatAgentTokens(tokens: number | undefined | null): string {
  if (tokens === undefined || tokens === null || !Number.isFinite(Number(tokens))) {
    return "↓ — tokens";
  }
  return `↓ ${formatTokenCount(Math.max(0, Number(tokens)))} tokens`;
}

function normalizedTokens(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const tokens = Number(value);
  return Number.isFinite(tokens) ? Math.max(0, Math.floor(tokens)) : undefined;
}

export function buildAgentListRows(agents?: Array<LiveAgentSnapshot | any> | null,
  state?: Partial<AgentListState>, now = Date.now()): AgentListRow[] {
  if (!Array.isArray(agents) || !agents.length) return [];
  const requestedSelected = String(state?.selectedId ?? "").trim() || MAIN_AGENT_ID;
  const requestedOpen = String(state?.openId ?? "").trim() || MAIN_AGENT_ID;
  const spawnIds = new Set<string>();
  for (const agent of agents) {
    const id = oneLine(agent?.spawnId);
    if (id) spawnIds.add(id);
  }
  const selectedId = requestedSelected === MAIN_AGENT_ID || spawnIds.has(requestedSelected)
    ? requestedSelected : MAIN_AGENT_ID;
  const openId = requestedOpen === MAIN_AGENT_ID || spawnIds.has(requestedOpen)
    ? requestedOpen : MAIN_AGENT_ID;
  const rows: AgentListRow[] = [{
    id: MAIN_AGENT_ID,
    kind: "main",
    name: "main",
    activity: "",
    selected: selectedId === MAIN_AGENT_ID,
    open: openId === MAIN_AGENT_ID,
  }];
  agents.forEach((agent, index) => {
    const rawSpawnId = oneLine(agent?.spawnId);
    const rowId = rawSpawnId || `agent-${index + 1}`;
    rows.push({
      id: rowId,
      kind: "agent",
      name: oneLine(agent?.agent) || "agent",
      activity: agentActivityText(agent),
      elapsedSeconds: agentElapsedSeconds(agent, now),
      tokens: normalizedTokens(agent?.tokens),
      state: normalizedState(agent?.state),
      task: agentTaskText(agent) || undefined,
      selected: selectedId === rowId,
      open: openId === rowId,
      spawnId: rawSpawnId || undefined,
    });
  });
  return rows;
}

export function syncAgentListState(state: AgentListState, agents?: Array<LiveAgentSnapshot | any> | null,
  scripts?: AgentListScript[] | null): void {
  const rows = buildAgentListRows(agents, state);
  const ids = new Set(rows.map((row) => row.id));
  if (!ids.has(state.selectedId)) state.selectedId = MAIN_AGENT_ID;
  if (!ids.has(state.openId)) state.openId = MAIN_AGENT_ID;
  if (state.tab !== "scripts") state.tab = "agents";
  const scriptIds = (Array.isArray(scripts) ? scripts : []).map((script) => oneLine(script?.id)).filter(Boolean);
  if (state.selectedScriptId && !scriptIds.includes(state.selectedScriptId)) state.selectedScriptId = undefined;
  if (!state.selectedScriptId && scriptIds.length) state.selectedScriptId = scriptIds[0];
  if (!scriptIds.length) state.selectedScriptId = undefined;
}

export function buildScriptListRows(scripts?: AgentListScript[] | null,
  state?: Partial<AgentListState>, now = Date.now()): ScriptListRow[] {
  const list = Array.isArray(scripts) ? scripts.filter((script) => script && typeof script === "object") : [];
  if (!list.length) return [];
  const requested = String(state?.selectedScriptId ?? "").trim();
  const ids = list.map((script) => oneLine(script.id));
  const selectedId = requested && ids.includes(requested) ? requested : ids[0];
  return list.map((script, index) => {
    const rawState = String(script.state ?? "running");
    const stateValue: "running" | "waiting-heavy" = rawState === "waiting-heavy"
      || rawState === "waiting for the heavy queue" ? "waiting-heavy" : "running";
    const elapsed = Number.isFinite(Number(script.elapsedSeconds))
      ? Math.max(0, Math.floor(Number(script.elapsedSeconds))) : 0;
    return {
      id: ids[index],
      description: normalizeAgentDescription(script.description) || "Run a command",
      state: stateValue,
      elapsedSeconds: elapsed,
      selected: ids[index] === selectedId,
    };
  });
}

export function resolveAgentListTab(state: Partial<AgentListState> | undefined,
  agentCount: number, scriptCount: number, focused = false): AgentListTab {
  const raw: AgentListTab = state?.tab === "scripts" ? "scripts" : "agents";
  if (!focused && agentCount === 0 && scriptCount > 0) return "scripts";
  return raw;
}

export interface AgentListRenderOptions {
  focused?: boolean;
  focus?: "editor" | "list";
  /** The agent view overlay is open: keep the widget mounted but render blank lines for height only. */
  hidden?: boolean;
  overlayOpen?: boolean;
  scripts?: AgentListScript[];
  tab?: AgentListTab;
  theme?: any;
}

export type AgentListRenderOptionInput = boolean | "editor" | "list" | AgentListRenderOptions | null | undefined;

export const AGENT_LIST_HINT_EDITOR = "↓ to select an agent";
export const AGENT_LIST_HINT_EDITOR_SCRIPTS = "↓ to see scripts";
export const AGENT_LIST_HINT_LIST =
  "enter to view · x to stop · ctrl+x ctrl+k to stop all · ←/→ scripts · esc to go back";
export const AGENT_LIST_HINT_SCRIPTS = "←/→ agents · esc to go back";

function resolveRenderFocused(options?: AgentListRenderOptionInput): boolean {
  if (typeof options === "boolean") return options;
  if (typeof options === "string") return options === "list";
  if (options && typeof options === "object") {
    if (typeof options.focused === "boolean") return options.focused;
    if (options.focus === "list") return true;
    if (options.focus === "editor") return false;
  }
  return false;
}

function resolveRenderHidden(options?: AgentListRenderOptionInput): boolean {
  if (!options || typeof options !== "object") return false;
  return options.hidden === true || options.overlayOpen === true;
}

function resolveRenderScripts(options?: AgentListRenderOptionInput): AgentListScript[] {
  if (!options || typeof options !== "object") return [];
  return Array.isArray(options.scripts) ? options.scripts : [];
}

function resolveRenderTab(options?: AgentListRenderOptionInput, agentCount = 0,
  scriptCount = 0): AgentListTab {
  if (options && typeof options === "object" && options.tab === "scripts") return "scripts";
  if (!resolveRenderFocused(options) && agentCount === 0 && scriptCount > 0) return "scripts";
  return "agents";
}

export function agentListHintText(focused?: AgentListRenderOptionInput, tab: AgentListTab = "agents"): string {
  if (!resolveRenderFocused(focused)) {
    return tab === "scripts" ? AGENT_LIST_HINT_EDITOR_SCRIPTS : AGENT_LIST_HINT_EDITOR;
  }
  return tab === "scripts" ? AGENT_LIST_HINT_SCRIPTS : AGENT_LIST_HINT_LIST;
}

export function renderAgentListHintLine(width?: number, options?: AgentListRenderOptionInput,
  tab: AgentListTab = "agents"): string {
  const maxWidth = resolveTerminalWidth(width);
  const focused = resolveRenderFocused(options);
  if (!focused) {
    const text = tab === "scripts" ? AGENT_LIST_HINT_EDITOR_SCRIPTS : AGENT_LIST_HINT_EDITOR;
    return visibleWidth(text) <= maxWidth ? text : cutToWidth(text, maxWidth, "...");
  }
  const candidates = tab === "scripts"
    ? [AGENT_LIST_HINT_SCRIPTS, "←/→ agents · esc back", "esc back"]
    : [
      AGENT_LIST_HINT_LIST,
      "enter to view · x stop · ctrl+x ctrl+k stop all · ←/→ scripts · esc back",
      "enter to view · x stop · ←/→ scripts · esc back",
      "enter to view · ←/→ scripts · esc back",
      "esc back",
    ];
  for (const candidate of candidates) {
    if (visibleWidth(candidate) <= maxWidth) return candidate;
  }
  return cutToWidth(tab === "scripts" ? "←/→ agents · esc back" : "esc back", maxWidth, "...");
}

export function renderAgentListTabLine(width: number, agentCount: number, scriptCount: number,
  tab: AgentListTab, theme?: any): string {
  const maxWidth = Math.max(1, Math.floor(Number(width) || 1));
  const agentLabel = `Agents ${Math.max(0, Math.floor(Number(agentCount) || 0))}`;
  const scriptLabel = `Scripts ${Math.max(0, Math.floor(Number(scriptCount) || 0))}`;
  const mark = (label: string, active: boolean) => {
    const text = active ? `[${label}]` : label;
    if (!active || !theme) return text;
    try {
      if (typeof theme.fg === "function") return theme.fg("accent", text);
      if (typeof theme.bold === "function") return theme.bold(text);
    } catch { /* styling is best effort */ }
    return text;
  };
  const text = `${mark(agentLabel, tab === "agents")} · ${mark(scriptLabel, tab === "scripts")}`;
  return visibleWidth(text) <= maxWidth ? text : cutToWidth(text, maxWidth, "...");
}

export function renderScriptListRow(row: ScriptListRow, widthOrOptions?: number | AgentListRenderOptionInput,
  maybeOptions?: AgentListRenderOptionInput): string {
  const width = typeof widthOrOptions === "number" ? widthOrOptions : undefined;
  const options = typeof widthOrOptions === "number" ? maybeOptions : (widthOrOptions ?? maybeOptions);
  const maxWidth = resolveTerminalWidth(width);
  const focused = resolveRenderFocused(options);
  const marker = `${focused && row.selected ? ">" : " "} `;
  const stateLabel = row.state === "waiting-heavy" ? "waiting for the heavy queue" : "";
  const elapsed = formatAgentElapsed(row.elapsedSeconds ?? 0);
  const elapsedWidth = visibleWidth(elapsed);
  const markerWidth = visibleWidth(marker);
  const minGap = 2;
  const contentBudget = Math.max(1, maxWidth - markerWidth - minGap - elapsedWidth);
  const desc = normalizeAgentDescription(row.description) || "Run a command";
  let body: string;
  if (stateLabel) {
    const stateWidth = visibleWidth(stateLabel);
    const descBudget = Math.max(1, contentBudget - stateWidth - 2);
    const shownDesc = visibleWidth(desc) <= descBudget ? desc : cutToWidth(desc, descBudget, "...");
    const room = contentBudget - visibleWidth(shownDesc) - 2;
    const shownState = room >= 1
      ? (visibleWidth(stateLabel) <= room ? stateLabel : cutToWidth(stateLabel, room, "...")) : "";
    body = shownState ? `${shownDesc}  ${shownState}` : shownDesc;
  } else {
    body = visibleWidth(desc) <= contentBudget ? desc : cutToWidth(desc, contentBudget, "...");
  }
  const left = `${marker}${body}`;
  const gap = Math.max(minGap, maxWidth - visibleWidth(left) - elapsedWidth);
  const line = `${left}${" ".repeat(gap)}${elapsed}`;
  return visibleWidth(line) <= maxWidth ? line : cutToWidth(line, maxWidth, "...");
}

export function renderAgentListRow(row: AgentListRow, widthOrOptions?: number | AgentListRenderOptionInput,
  maybeOptions?: AgentListRenderOptionInput): string {
  const width = typeof widthOrOptions === "number" ? widthOrOptions : undefined;
  const options = typeof widthOrOptions === "number" ? maybeOptions : (widthOrOptions ?? maybeOptions);
  const maxWidth = resolveTerminalWidth(width);
  const focused = resolveRenderFocused(options);
  const markers = `${focused && row.selected ? ">" : " "} ${row.open ? "●" : "○"} `;
  const markerWidth = visibleWidth(markers);
  if (row.kind === "main") {
    const text = `${markers}${oneLine(row.name) || "main"}`;
    return visibleWidth(text) <= maxWidth ? text : cutToWidth(text, maxWidth, "...");
  }

  const rawName = oneLine(row.name) || "agent";
  const task = normalizeAgentDescription(row.task) || oneLine(row.task);
  const metrics = `${formatAgentElapsed(row.elapsedSeconds ?? 0)} · ${formatAgentTokens(row.tokens)}`;
  const metricsWidth = visibleWidth(metrics);
  const sep = "  ";
  const sepWidth = visibleWidth(sep);
  const minGap = 2;
  const contentBudget = maxWidth - markerWidth - minGap - metricsWidth;
  if (contentBudget < 4) {
    const fallback = `${markers}${cutToWidth(rawName, Math.max(1, maxWidth - markerWidth - metricsWidth - 1), "...")} ${metrics}`;
    return cutToWidth(fallback, maxWidth, "...");
  }

  const normalized = normalizedState(row.state);
  const stateLabel = normalized && normalized !== "running" ? agentStateLabel(normalized) : "";
  const stateReserve = normalized === "waiting-heavy" ? "waiting-heavy" : stateLabel;
  let nameCap = Math.max(4, Math.min(24, contentBudget - (task ? 8 : 0)));
  if (stateReserve) {
    const reserveWidth = Math.min(visibleWidth(stateReserve), 13);
    const capForStatus = contentBudget - reserveWidth - (task ? 8 : 2);
    if (capForStatus >= 4) nameCap = Math.min(nameCap, capForStatus);
  }
  let name = visibleWidth(rawName) <= nameCap ? rawName : cutToWidth(rawName, nameCap, "...");
  if (visibleWidth(name) > contentBudget) name = cutToWidth(name, contentBudget, "...");
  const nameWidth = visibleWidth(name);
  let body = name;

  const statusCandidates = normalized === "waiting-heavy"
    ? [stateLabel, "waiting-heavy"] : stateLabel ? [stateLabel] : [];
  const status = statusCandidates.find((candidate) => candidate
    && visibleWidth(candidate) <= contentBudget - nameWidth - sepWidth * 2 - 4) ?? "";

  if (task) {
    const baseUsed = nameWidth + sepWidth;
    if (contentBudget - baseUsed >= 1) {
      const afterName = contentBudget - baseUsed;
      if (status) {
        const statusWidth = visibleWidth(status);
        const taskBudget = Math.max(1, afterName - sepWidth - statusWidth);
        const shownTask = visibleWidth(task) <= taskBudget ? task : cutToWidth(task, taskBudget, "...");
        body += sep + shownTask + sep + status;
      } else {
        const shownTask = visibleWidth(task) <= afterName ? task : cutToWidth(task, afterName, "...");
        body += sep + shownTask;
      }
    }
  } else if (status) {
    const room = contentBudget - nameWidth - sepWidth;
    if (room >= 1) {
      const shownStatus = visibleWidth(status) <= room ? status : cutToWidth(status, room, "...");
      if (shownStatus) body += sep + shownStatus;
    }
  }

  let left = `${markers}${body}`;
  const leftBudget = Math.max(1, maxWidth - minGap - metricsWidth);
  if (visibleWidth(left) > leftBudget) left = cutToWidth(left, leftBudget, "...");
  const gap = Math.max(minGap, maxWidth - visibleWidth(left) - metricsWidth);
  const line = `${left}${" ".repeat(gap)}${metrics}`;
  return visibleWidth(line) <= maxWidth ? line : cutToWidth(line, maxWidth, "...");
}

export function renderAgentListLines(agents?: Array<LiveAgentSnapshot | any> | null,
  state?: Partial<AgentListState>, widthOrOptions?: number | AgentListRenderOptionInput,
  nowOrOptions?: number | AgentListRenderOptionInput, maybeOptions?: AgentListRenderOptionInput): string[] {
  let width: number | undefined;
  let now = Date.now();
  let options: AgentListRenderOptionInput;
  if (typeof widthOrOptions === "number") {
    width = widthOrOptions;
    if (typeof nowOrOptions === "number") {
      now = nowOrOptions;
      options = maybeOptions;
    } else {
      if (nowOrOptions !== undefined) options = nowOrOptions;
      if (maybeOptions !== undefined) options = maybeOptions;
    }
  } else {
    if (widthOrOptions !== undefined) options = widthOrOptions;
    if (typeof nowOrOptions === "number") now = nowOrOptions;
    else if (nowOrOptions !== undefined) options = nowOrOptions;
    if (maybeOptions !== undefined) options = maybeOptions;
  }
  const rows = buildAgentListRows(agents, state, now);
  const scripts = resolveRenderScripts(options);
  if (!rows.length && !scripts.length) return [];
  const resolvedWidth = resolveTerminalWidth(width);
  const focused = resolveRenderFocused(options);
  const agentCount = Array.isArray(agents) ? agents.length : 0;
  const resolvedTab: AgentListTab = state?.tab === "scripts" ? "scripts" : "agents";
  const activeTab: AgentListTab = !focused && agentCount === 0 && scripts.length > 0
    ? "scripts" : resolvedTab;
  const hintTab: AgentListTab = !focused
    ? (agentCount === 0 && scripts.length > 0 ? "scripts" : "agents") : activeTab;
  const tabLine = renderAgentListTabLine(resolvedWidth, agentCount, scripts.length, activeTab);
  const hintLine = renderAgentListHintLine(resolvedWidth, focused, hintTab);
  const content: string[] = [];
  if (activeTab === "scripts") {
    const scriptRows = buildScriptListRows(scripts, state, now);
    if (!scriptRows.length) content.push(cutToWidth("No scripts running", resolvedWidth, "..."));
    else content.push(...scriptRows.map((row) => renderScriptListRow(row, resolvedWidth, focused)));
  } else if (!rows.length) {
    content.push(cutToWidth("No agents", resolvedWidth, "..."));
  } else {
    content.push(...rows.map((row) => renderAgentListRow(row, resolvedWidth, focused)));
  }
  return [tabLine, hintLine, ...content];
}

export interface AgentListWidgetComponent {
  render(width: number): string[];
  invalidate(): void;
  dispose(): void;
}

export interface AgentListWidgetSource {
  getAgents: () => Array<LiveAgentSnapshot | any> | null | undefined;
  getScripts?: () => AgentListScript[] | null | undefined;
  state?: Partial<AgentListState>;
  getOptions?: () => AgentListRenderOptionInput;
  now?: () => number;
}

/**
 * Widget component for Pi's setWidget. Unlike a string-array widget, this gets the
 * real available width in render(width), so rows right-align at every size and resize.
 */
export function createAgentListWidgetComponent(source: AgentListWidgetSource): AgentListWidgetComponent {
  return {
    render(width: number): string[] {
      const maxWidth = Math.max(1, Math.floor(Number(width) || 1));
      const agents = source.getAgents?.();
      const state = source.state ?? undefined;
      const baseOptions = source.getOptions?.();
      const scripts = source.getScripts?.() ?? resolveRenderScripts(baseOptions);
      const mergedOptions = { ...(baseOptions && typeof baseOptions === "object" ? baseOptions : {}),
        ...(scripts.length ? { scripts } : {}) };
      const now = source.now?.() ?? Date.now();
      const lines = renderAgentListLines(agents, state, maxWidth, now, mergedOptions);
      if (resolveRenderHidden(mergedOptions)) return lines.map(() => " ".repeat(maxWidth));
      return lines.map((line) => visibleWidth(line) <= maxWidth ? line : cutToWidth(line, maxWidth, "..."));
    },
    invalidate() { /* derived from live source on each render */ },
    dispose() { /* no resources */ },
  };
}

/** One short, single-line user notice after stopping an agent. */
export function formatStoppedAgentLine(input: { name?: unknown; task?: unknown }, maxWidth = 100): string {
  const name = oneLine(input?.name) || "agent";
  const task = normalizeAgentDescription(input?.task);
  const line = task ? `Stopped ${name}: ${task}` : `Stopped ${name}`;
  const max = Math.max(10, Math.floor(Number(maxWidth) || 100));
  return visibleWidth(line) <= max ? line : cutToWidth(line, max, "...");
}

/** One short, single-line user notice for stop-all: names the count and clips each task. */
export function formatStoppedAgentsLine(inputs: Array<{ name?: unknown; task?: unknown }>, maxWidth = 100): string {
  const agents = (Array.isArray(inputs) ? inputs : []).map((input) => ({
    name: oneLine(input?.name) || "agent",
    task: normalizeAgentDescription(input?.task),
  }));
  if (!agents.length) return "";
  if (agents.length === 1) return formatStoppedAgentLine(agents[0], maxWidth);
  const max = Math.max(10, Math.floor(Number(maxWidth) || 100));
  const prefix = `Stopped ${agents.length} agents: `;
  const tasks = agents.map((agent) => agent.task || agent.name);
  const full = prefix + tasks.join(", ");
  if (visibleWidth(full) <= max) return full;
  const available = Math.max(1, max - visibleWidth(prefix) - 2 * (tasks.length - 1));
  const perTask = Math.max(4, Math.floor(available / tasks.length));
  const clipped = tasks.map((task) =>
    visibleWidth(task) <= perTask ? task : cutToWidth(task, perTask, "..."));
  const line = prefix + clipped.join(", ");
  return visibleWidth(line) <= max ? line : cutToWidth(line, max, "...");
}

let piMatchesKey: ((data: string, key: string) => boolean) | undefined;
try {
  const tui: any = await import("@earendil-works/pi-tui");
  if (typeof tui?.matchesKey === "function") piMatchesKey = tui.matchesKey;
} catch {
  // Standalone host tests do not map Pi's package table; use the legacy key fallback below.
}

const FALLBACK_KEYS: Record<string, string[]> = {
  up: ["\x1b[A", "\x1bOA"],
  down: ["\x1b[B", "\x1bOB"],
  left: ["\x1b[D", "\x1bOD"],
  right: ["\x1b[C", "\x1bOC"],
  enter: ["\r", "\n"],
  escape: ["\x1b"],
  x: ["x"],
  "ctrl+x": ["\x18"],
  "ctrl+k": ["\x0b"],
  pageup: ["\x1b[5~", "\x1b[5;2~"],
  pagedown: ["\x1b[6~", "\x1b[6;2~"],
  backspace: ["\x7f", "\b"],
  delete: ["\x1b[3~"],
  home: ["\x1b[H", "\x1bOH", "\x01"],
  end: ["\x1b[F", "\x1bOF", "\x05"],
  tab: ["\t"],
};

export function matchesAgentKey(data: string, key: string): boolean {
  if (piMatchesKey) {
    try {
      if (piMatchesKey(data, key)) return true;
    } catch { /* fall through to the legacy key table */ }
  }
  const fallback = FALLBACK_KEYS[key] ?? FALLBACK_KEYS[key.toLowerCase()];
  return fallback ? fallback.includes(data) : false;
}

export function isPrintableInput(data: string): boolean {
  if (typeof data !== "string" || data.length === 0) return false;
  for (const char of data) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export interface EditorBottomSnapshot {
  atLastLine: boolean;
  hasNewerHistory: boolean;
  autocompleteOpen: boolean;
  degraded?: string[];
}

export function editorCanEnterList(snapshot?: Partial<EditorBottomSnapshot> | null): boolean {
  if (!snapshot) return false;
  return Boolean(snapshot.atLastLine) && !snapshot.hasNewerHistory && !snapshot.autocompleteOpen;
}

/**
 * Read the editor state needed before Down may move into the agent list.
 * Pi's Editor exposes isOnLastVisualLine(), getCursor(), getLines(), historyIndex
 * and isShowingAutocomplete(). Missing history introspection degrades to keeping
 * Down in the editor (never steal a key we cannot prove is spare).
 */
export function readEditorBottomSnapshot(editor: any): EditorBottomSnapshot {
  const degraded: string[] = [];
  let visualLast: boolean | undefined;
  if (typeof editor?.isOnLastVisualLine === "function") {
    try { visualLast = Boolean(editor.isOnLastVisualLine()); }
    catch { degraded.push("isOnLastVisualLine"); }
  }
  let logicalLast: boolean | undefined;
  if (typeof editor?.getCursor === "function" && typeof editor?.getLines === "function") {
    try {
      const cursor = editor.getCursor();
      const lines = editor.getLines();
      if (cursor && Number.isFinite(Number(cursor.line)) && Array.isArray(lines) && lines.length > 0) {
        logicalLast = Number(cursor.line) === lines.length - 1;
      } else {
        degraded.push("cursor");
      }
    } catch {
      degraded.push("cursor");
    }
  }
  let atLastLine = false;
  if (visualLast !== undefined && logicalLast !== undefined) atLastLine = visualLast && logicalLast;
  else if (logicalLast !== undefined) atLastLine = logicalLast;
  else if (visualLast !== undefined) atLastLine = visualLast;
  else degraded.push("lastLine");

  let hasNewerHistory = true;
  const historyIndex = editor?.historyIndex;
  if (typeof historyIndex === "number" && Number.isFinite(historyIndex)) {
    hasNewerHistory = historyIndex > -1;
  } else if (typeof editor?.historyManager?.index === "number" && Number.isFinite(editor.historyManager.index)) {
    hasNewerHistory = editor.historyManager.index > -1;
  } else {
    degraded.push("historyIndex");
  }

  let autocompleteOpen = false;
  if (typeof editor?.isShowingAutocomplete === "function") {
    try { autocompleteOpen = Boolean(editor.isShowingAutocomplete()); }
    catch { degraded.push("autocomplete"); autocompleteOpen = true; }
  } else if (editor && typeof editor === "object" && "autocompleteState" in editor) {
    autocompleteOpen = editor.autocompleteState !== null && editor.autocompleteState !== undefined;
  } else {
    degraded.push("autocomplete");
  }

  return { atLastLine, hasNewerHistory, autocompleteOpen, degraded };
}

export type AgentListFocus = "editor" | "list";

export interface AgentListKeyState {
  focus: AgentListFocus;
  pendingCtrlX: boolean;
}

export interface AgentListKeyRow {
  id: string;
  kind?: "main" | "agent";
  spawnId?: string;
}

export interface AgentListKeyInput {
  data: string;
  focus: AgentListFocus;
  pendingCtrlX?: boolean;
  selectedId: string;
  rows?: AgentListKeyRow[] | null;
  scripts?: Array<{ id?: string }> | null;
  selectedScriptId?: string;
  tab?: AgentListTab;
  editorBottom?: Partial<EditorBottomSnapshot> | null;
}

export type AgentListKeyAction =
  | "pass"
  | "consume"
  | "enter-list"
  | "return-editor"
  | "select"
  | "open"
  | "stop-agent"
  | "stop-all"
  | "switch-tab";

export interface AgentListKeyDecision {
  action: AgentListKeyAction;
  state: AgentListKeyState;
  selectedId?: string;
  selectedScriptId?: string;
  tab?: AgentListTab;
  targetId?: string;
  passData?: string;
}

function keyDecision(action: AgentListKeyAction, focus: AgentListFocus, pendingCtrlX: boolean,
  extra: Partial<AgentListKeyDecision> = {}): AgentListKeyDecision {
  return { action, state: { focus, pendingCtrlX }, ...extra };
}

/**
 * Pure key/state transition for the editor/list focus model. It never mutates its
 * input; callers apply decision.state and decision.selectedId to shared state.
 */
export function handleAgentListKey(input: AgentListKeyInput): AgentListKeyDecision {
  const data = String(input?.data ?? "");
  const focus: AgentListFocus = input?.focus === "list" ? "list" : "editor";
  const rows = Array.isArray(input?.rows) ? input!.rows! : [];
  const ids = rows.map((row) => String(row?.id ?? "")).filter(Boolean);
  const rowById = new Map(rows.map((row) => [String(row?.id ?? ""), row]));
  const requested = String(input?.selectedId ?? "").trim();
  const selectedId = ids.includes(requested) ? requested : MAIN_AGENT_ID;
  const scripts = Array.isArray(input?.scripts) ? input!.scripts! : [];
  const scriptIds = scripts.map((script) => String(script?.id ?? "")).filter(Boolean);
  const requestedScript = String(input?.selectedScriptId ?? "").trim();
  const selectedScriptId = scriptIds.includes(requestedScript) ? requestedScript : (scriptIds[0] ?? "");
  const tab: AgentListTab = input?.tab === "scripts" ? "scripts" : "agents";
  const pending = Boolean(input?.pendingCtrlX);
  const hasList = rows.length > 0 || scriptIds.length > 0;

  if (focus === "editor") {
    if (matchesAgentKey(data, "down") && hasList && editorCanEnterList(input?.editorBottom)) {
      return keyDecision("enter-list", "list", false, { selectedId, selectedScriptId,
        tab: rows.length > 0 ? "agents" : "scripts" });
    }
    return keyDecision("pass", "editor", false, { selectedId, passData: data });
  }

  if (matchesAgentKey(data, "left") || matchesAgentKey(data, "right")) {
    return keyDecision("switch-tab", "list", false, { selectedId, selectedScriptId,
      tab: tab === "agents" ? "scripts" : "agents" });
  }
  if (tab === "scripts") {
    if (matchesAgentKey(data, "escape")) {
      return keyDecision("return-editor", "editor", false, { selectedId, selectedScriptId, tab });
    }
    if (matchesAgentKey(data, "up")) {
      const index = scriptIds.indexOf(selectedScriptId);
      if (index <= 0) return keyDecision("return-editor", "editor", false, { selectedId, selectedScriptId, tab });
      return keyDecision("select", "list", false, { selectedId, tab,
        selectedScriptId: scriptIds[index - 1] });
    }
    if (matchesAgentKey(data, "down")) {
      const index = scriptIds.indexOf(selectedScriptId);
      if (index >= 0 && index < scriptIds.length - 1) {
        return keyDecision("select", "list", false, { selectedId, tab,
          selectedScriptId: scriptIds[index + 1] });
      }
      return keyDecision("consume", "list", false, { selectedId, selectedScriptId, tab });
    }
    if (matchesAgentKey(data, "enter") || matchesAgentKey(data, "x")
      || matchesAgentKey(data, "ctrl+x") || matchesAgentKey(data, "ctrl+k")) {
      return keyDecision("consume", "list", false, { selectedId, selectedScriptId, tab });
    }
    if (isPrintableInput(data)) {
      return keyDecision("return-editor", "editor", false, { selectedId, selectedScriptId, tab, passData: data });
    }
    return keyDecision("consume", "list", false, { selectedId, selectedScriptId, tab });
  }

  if (data === "\x18\x0b") {
    return keyDecision("stop-all", "list", false, { selectedId });
  }
  if (pending && matchesAgentKey(data, "ctrl+x")) {
    return keyDecision("consume", "list", true, { selectedId });
  }
  if (pending && matchesAgentKey(data, "ctrl+k")) {
    return keyDecision("stop-all", "list", false, { selectedId });
  }
  if (matchesAgentKey(data, "ctrl+x")) {
    return keyDecision("consume", "list", true, { selectedId });
  }
  if (matchesAgentKey(data, "ctrl+k")) {
    return keyDecision("consume", "list", false, { selectedId });
  }
  if (matchesAgentKey(data, "escape")) {
    return keyDecision("return-editor", "editor", false, { selectedId });
  }
  if (matchesAgentKey(data, "up")) {
    const index = ids.indexOf(selectedId);
    if (index <= 0) return keyDecision("return-editor", "editor", false, { selectedId });
    return keyDecision("select", "list", false, { selectedId: ids[index - 1] });
  }
  if (matchesAgentKey(data, "down")) {
    const index = ids.indexOf(selectedId);
    if (index >= 0 && index < ids.length - 1) {
      return keyDecision("select", "list", false, { selectedId: ids[index + 1] });
    }
    return keyDecision("consume", "list", false, { selectedId });
  }
  if (matchesAgentKey(data, "enter")) {
    const row = rowById.get(selectedId);
    const isMain = selectedId === MAIN_AGENT_ID || row?.kind === "main";
    return keyDecision("open", isMain ? "editor" : "list", false, {
      selectedId,
      targetId: isMain ? MAIN_AGENT_ID : selectedId,
    });
  }
  if (matchesAgentKey(data, "x")) {
    const row = rowById.get(selectedId);
    const isMain = selectedId === MAIN_AGENT_ID || row?.kind === "main";
    if (isMain) return keyDecision("consume", "list", false, { selectedId });
    return keyDecision("stop-agent", "list", false, { selectedId, targetId: selectedId });
  }
  if (isPrintableInput(data)) {
    return keyDecision("return-editor", "editor", false, { selectedId, passData: data });
  }
  return keyDecision("consume", "list", false, { selectedId });
}
