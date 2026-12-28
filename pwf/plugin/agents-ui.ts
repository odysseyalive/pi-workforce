/** Shared agent list state, model, and below-editor rendering for live agents. */
import type { LiveAgentSnapshot } from "./subagent.ts";
import { cutToWidth, resolveTerminalWidth, visibleWidth } from "./worklist.ts";

export const AGENT_LIST_WIDGET = "workforce-agents";
export const MAIN_AGENT_ID = "main";

export interface AgentListState {
  selectedId: string;
  openId: string;
}

export interface AgentListRow {
  id: string;
  kind: "main" | "agent";
  name: string;
  activity: string;
  elapsedSeconds?: number;
  tokens?: number;
  state?: "queued" | "waiting-heavy" | "running";
  task?: string;
  latestTool?: string;
  selected: boolean;
  open: boolean;
  spawnId?: string;
}

export function createAgentListState(initial: Partial<AgentListState> = {}): AgentListState {
  const selectedId = String(initial.selectedId ?? "").trim() || MAIN_AGENT_ID;
  const openId = String(initial.openId ?? "").trim() || MAIN_AGENT_ID;
  return { selectedId, openId };
}

function oneLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function normalizedState(value: unknown): "queued" | "waiting-heavy" | "running" | undefined {
  const raw = String(value ?? "");
  if (raw === "queued") return "queued";
  if (raw === "waiting-heavy" || raw === "waiting for the heavy queue") return "waiting-heavy";
  if (raw === "running") return "running";
  return undefined;
}

export function agentActivityText(agent: any): string {
  const state = normalizedState(agent?.state);
  const task = oneLine(agent?.description) || oneLine(agent?.task);
  if (state === "queued") return task ? `queued · ${task}` : "queued";
  if (state === "waiting-heavy") return "waiting for the heavy queue";
  const latest = oneLine(agent?.latestTool);
  if (latest) return latest;
  if (task) return task;
  if (state) return state;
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
      task: oneLine(agent?.task) || undefined,
      latestTool: oneLine(agent?.latestTool) || undefined,
      selected: selectedId === rowId,
      open: openId === rowId,
      spawnId: rawSpawnId || undefined,
    });
  });
  return rows;
}

export function syncAgentListState(state: AgentListState, agents?: Array<LiveAgentSnapshot | any> | null): void {
  const rows = buildAgentListRows(agents, state);
  const ids = new Set(rows.map((row) => row.id));
  if (!ids.has(state.selectedId)) state.selectedId = MAIN_AGENT_ID;
  if (!ids.has(state.openId)) state.openId = MAIN_AGENT_ID;
}

export function renderAgentListRow(row: AgentListRow, width?: number): string {
  const maxWidth = resolveTerminalWidth(width);
  const markers = `${row.selected ? ">" : " "} ${row.open ? "●" : "○"} `;
  if (row.kind === "main") {
    const text = `${markers}${row.name}`;
    return visibleWidth(text) <= maxWidth ? text : cutToWidth(text, maxWidth, "...");
  }
  const metrics = `${formatAgentElapsed(row.elapsedSeconds ?? 0)} · ${formatAgentTokens(row.tokens)}`;
  const sep = "  ";
  const sepWidth = visibleWidth(sep);
  const fullActivity = row.activity || "running";
  const full = `${markers}${row.name}${sep}${fullActivity}${sep}${metrics}`;
  if (visibleWidth(full) <= maxWidth) return full;

  // Keep marker/name/metrics visible and shorten the activity first, then the name.
  const fixedOutsideActivity = visibleWidth(markers) + sepWidth * 2 + visibleWidth(metrics);
  const nameBudget = Math.max(4, Math.min(32, maxWidth - fixedOutsideActivity - 4));
  const name = visibleWidth(row.name) <= nameBudget
    ? row.name : cutToWidth(row.name, nameBudget, "...");
  const prefix = `${markers}${name}`;
  const activityBudget = maxWidth - visibleWidth(prefix) - sepWidth * 2 - visibleWidth(metrics);
  if (activityBudget >= 1) {
    const activity = cutToWidth(fullActivity, activityBudget, "...");
    const line = `${prefix}${sep}${activity}${sep}${metrics}`;
    if (visibleWidth(line) <= maxWidth) return line;
  }
  const withoutActivity = `${prefix}${sep}${metrics}`;
  if (visibleWidth(withoutActivity) <= maxWidth) return withoutActivity;
  return cutToWidth(full, maxWidth, "...");
}

export function renderAgentListLines(agents?: Array<LiveAgentSnapshot | any> | null,
  state?: Partial<AgentListState>, width?: number, now = Date.now()): string[] {
  return buildAgentListRows(agents, state, now).map((row) => renderAgentListRow(row, width));
}
