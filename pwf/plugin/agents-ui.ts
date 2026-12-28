/** Shared agent list state, model, below-editor rendering, and key handling for live agents. */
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
  state?: "queued" | "waiting-heavy" | "running" | "finished";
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

function normalizedState(value: unknown): "queued" | "waiting-heavy" | "running" | "finished" | undefined {
  const raw = String(value ?? "");
  if (raw === "queued") return "queued";
  if (raw === "waiting-heavy" || raw === "waiting for the heavy queue") return "waiting-heavy";
  if (raw === "running") return "running";
  if (raw === "finished") return "finished";
  return undefined;
}

export function agentActivityText(agent: any): string {
  const state = normalizedState(agent?.state);
  const task = oneLine(agent?.description) || oneLine(agent?.task);
  if (state === "queued") return task ? `queued · ${task}` : "queued";
  if (state === "waiting-heavy") return "waiting for the heavy queue";
  if (state === "finished") return task ? `finished · ${task}` : "finished";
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
  | "stop-all";

export interface AgentListKeyDecision {
  action: AgentListKeyAction;
  state: AgentListKeyState;
  selectedId?: string;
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
  const pending = Boolean(input?.pendingCtrlX);

  if (focus === "editor") {
    if (matchesAgentKey(data, "down") && rows.length > 0 && editorCanEnterList(input?.editorBottom)) {
      return keyDecision("enter-list", "list", false, { selectedId });
    }
    return keyDecision("pass", "editor", false, { selectedId, passData: data });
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
