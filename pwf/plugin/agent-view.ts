/** Agent conversation overlay: shared list state, per-agent drafts, transcript viewport, title notes. */
import {
  MAIN_AGENT_ID,
  buildAgentListRows,
  handleAgentListKey,
  matchesAgentKey,
  readEditorBottomSnapshot,
  renderAgentListHintLine,
  renderAgentListLines,
  renderAgentListRow,
  type AgentListState,
  type AgentListKeyRow,
} from "./agents-ui.ts";
import type { AgentTranscript, LiveAgentSnapshot } from "./subagent.ts";
import { cutToWidth, normalizeAgentDescription, shortAgentDescription, visibleWidth } from "./worklist.ts";
import { screenText } from "./short-text.ts";

export interface MainPromptNotice {
  kind: string;
  title?: string;
  question?: string;
  sequence?: number;
}

export const AGENT_VIEW_COMMAND_HINT = "Commands work in main only. esc, then main, to go back.";

/** Pi core commands (docs/slash-commands.md) plus /help. */
const PI_CORE_COMMANDS = [
  "settings", "model", "thinking", "scoped-models", "login", "logout", "llama",
  "new", "resume", "name", "session", "tree", "fork", "clone", "compact", "import",
  "copy", "export", "share", "bug", "trust", "mcp", "reload", "hotkeys", "changelog",
  "quit", "help",
];
/** Workforce extension commands registered in plugin/index.ts and subagent.ts. */
const WORKFORCE_EXTENSION_COMMANDS = [
  "workforce", "handoff", "blueprint", "org", "model-mode", "subagent-stop",
];
/** Workforce prompt templates installed from pwf/commands/*.md. */
const WORKFORCE_PROMPT_COMMANDS = [
  "app-demo", "blueprint", "build-as-you-go", "code-eval", "decompile", "handoff",
  "notebooklm-prep", "reconcile-memory", "records-code-map", "security-evaluator",
  "shared-artifact", "text-eval", "timezone", "ui-design", "workforce", "working-files", "wrap",
];
/** Workforce skill commands installed under pwf/skills/ as /skill:<name>. */
export const AGENT_VIEW_KNOWN_SKILLS: ReadonlySet<string> = new Set([
  "app-demo", "audit", "blueprint", "build-as-you-go", "code-evaluator", "decompile",
  "evidence", "guards", "handoff", "heavy-queue", "jury", "memory", "notebooklm-prep",
  "model-mode", "org", "peer-message", "provenance", "reconcile-memory", "records-code-map",
  "security-evaluator", "shared-artifact", "subagent", "text-eval", "timezone",
  "ui-design", "verify", "workforce", "working-files", "worktree",
]);
export const AGENT_VIEW_KNOWN_COMMANDS: ReadonlySet<string> = new Set([
  ...PI_CORE_COMMANDS, ...WORKFORCE_EXTENSION_COMMANDS, ...WORKFORCE_PROMPT_COMMANDS,
]);

/** First-word slash command check: paths like /home/user/file are ordinary messages. */
export function agentViewSlashCommandName(text: string): string | undefined {
  const first = String(text ?? "").trim().split(/\s+/)[0] ?? "";
  if (!first.startsWith("/") || first === "/") return undefined;
  const name = first.slice(1).toLowerCase();
  if (name.startsWith("skill:")) {
    return AGENT_VIEW_KNOWN_SKILLS.has(name.slice("skill:".length)) ? name : undefined;
  }
  return AGENT_VIEW_KNOWN_COMMANDS.has(name) ? name : undefined;
}

export interface AgentDisplayInfo {
  name: string;
  task: string;
  state: string;
  model?: string;
}

function oneLine(value: unknown): string {
  return screenText(value).replace(/\s+/g, " ").trim();
}

function style(theme: any, color: string, text: string): string {
  try {
    if (typeof theme?.fg === "function") return theme.fg(color, text);
  } catch { /* theme styling is best effort */ }
  return text;
}

function bold(theme: any, text: string): string {
  try {
    if (typeof theme?.bold === "function") return theme.bold(text);
  } catch { /* theme styling is best effort */ }
  return text;
}

function fitLine(text: string, width: number): string {
  const max = Math.max(1, Math.floor(Number(width) || 1));
  const cut = cutToWidth(String(text ?? ""), max, "");
  const used = visibleWidth(cut);
  return used < max ? cut + " ".repeat(max - used) : cut;
}

function wrapPlain(text: string, width: number): string[] {
  const max = Math.max(1, Math.floor(Number(width) || 1));
  const source = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
  const out: string[] = [];
  for (const rawLine of source.split("\n").map(screenText)) {
    if (rawLine === "") {
      out.push("");
      continue;
    }
    let current = "";
    let used = 0;
    for (const char of Array.from(rawLine)) {
      const cell = Math.max(0, visibleWidth(char));
      if (cell > max) continue;
      if (used > 0 && used + cell > max) {
        out.push(current);
        current = "";
        used = 0;
      }
      current += char;
      used += cell;
    }
    out.push(current);
  }
  return out.length ? out : [""];
}

function wrapPrefixed(prefix: string, text: string, width: number): string[] {
  const max = Math.max(1, Math.floor(Number(width) || 1));
  const prefixWidth = visibleWidth(prefix);
  const contentWidth = Math.max(1, max - prefixWidth);
  const lines = wrapPlain(text, contentWidth);
  const indent = " ".repeat(prefixWidth);
  return lines.map((line, index) => index === 0 ? prefix + line : indent + line)
    .map((line) => cutToWidth(line, max, "..."));
}

export function mainPromptNote(notice?: MainPromptNotice | null): string {
  if (!notice) return "";
  const detail = oneLine(notice.question || notice.title || "");
  const kindRaw = oneLine(notice.kind) || "dialog";
  const kind = kindRaw === "question" ? "MAIN QUESTION" : `MAIN ${kindRaw.toUpperCase()}`;
  return detail ? `${kind}: ${detail}` : kind;
}

export function formatAgentViewTitle(input: {
  name: string;
  task?: string;
  state?: string;
  model?: string;
  pending?: MainPromptNotice | null;
}): string {
  const name = oneLine(input?.name) || "agent";
  const task = normalizeAgentDescription(input?.task) || "(no task)";
  const state = oneLine(input?.state) || "running";
  const model = oneLine(input?.model);
  const base = model
    ? `Agent view · @${name} · ${model} · ${task} · ${state}`
    : `Agent view · @${name} · ${task} · ${state}`;
  const note = mainPromptNote(input?.pending);
  return note ? `${base} · ${note}` : base;
}

export function renderAgentViewTitleLine(input: {
  name: string;
  task?: string;
  state?: string;
  model?: string;
  pending?: MainPromptNotice | null;
  width: number;
  theme?: any;
}): string {
  const width = Math.max(1, Math.floor(Number(input.width) || 1));
  const theme = input.theme;
  const name = oneLine(input.name) || "agent";
  const task = normalizeAgentDescription(input.task) || "(no task)";
  const state = oneLine(input.state) || "running";
  const model = oneLine(input.model);
  const base = model
    ? `Agent view · @${name} · ${model} · ${task} · ${state}`
    : `Agent view · @${name} · ${task} · ${state}`;
  const note = mainPromptNote(input.pending);
  if (!note) return fitLine(style(theme, "accent", base), width);
  const noteBudget = Math.max(8, Math.min(width - 12, Math.max(12, Math.floor(width * 0.55))));
  const noteText = cutToWidth(note, noteBudget, "...");
  const noteWidth = visibleWidth(noteText);
  const baseText = cutToWidth(base, Math.max(1, width - noteWidth - 2), "...");
  const line = `${style(theme, "warning", `[${noteText}]`)} ${style(theme, "accent", baseText)}`;
  return fitLine(line, width);
}

/** Overlay placement: never full height, no main transcript strip above the overlay. */
export function agentOverlayOptions(): { overlay: true; overlayOptions: Record<string, any> } {
  return {
    overlay: true,
    overlayOptions: {
      anchor: "top-left",
      width: "100%",
      maxHeight: "90%",
      margin: { top: 0, right: 0, bottom: 1, left: 0 },
    },
  };
}

/** Maximum content rows the overlay component renders. Leaves viewport margin rows. */
export function agentOverlayMaxRows(terminalRows: number): number {
  const rows = Number.isFinite(terminalRows) && terminalRows > 0 ? Math.floor(terminalRows) : 24;
  const ninety = Math.floor(rows * 0.9);
  const notFull = Math.max(1, rows - 1);
  return Math.max(1, Math.min(notFull, Math.max(5, ninety)));
}

function resolveTerminalRows(tui: any): number {
  const rows = Number(tui?.terminal?.rows ?? (process.stdout as any)?.rows);
  return Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 24;
}

function transcriptState(transcript: AgentTranscript | undefined): string {
  if (!transcript) return "unavailable";
  if (!transcript.complete) return "running";
  switch (transcript.status) {
    case "completed": return "finished";
    case "aborted": return "stopped";
    case "partial": return "finished (partial)";
    case "failed": return "failed";
    case "UNAVAILABLE": return "unavailable";
    default: return "finished";
  }
}

/** Modes in which an agent can run on another model than the session. */
const namesModel = (mode: unknown): boolean => mode === "anthropic" || mode === "multi";

export function agentDisplayInfo(id: string, agents: any[] | null | undefined,
  transcript: AgentTranscript | undefined): AgentDisplayInfo {
  const live = Array.isArray(agents)
    ? agents.find((agent: any) => oneLine(agent?.spawnId) === id) : undefined;
  const liveModel = live && namesModel(live.modelMode) ? oneLine(live.model) : "";
  if (live) {
    return {
      name: oneLine(live.agent) || oneLine(transcript?.agent) || "agent",
      task: shortAgentDescription(live.description, live.task)
        || normalizeAgentDescription(transcript?.task) || normalizeAgentDescription(transcript?.description),
      state: oneLine(live.state) || transcriptState(transcript),
      ...(liveModel ? { model: liveModel } : {}),
    };
  }
  if (transcript) {
    const name = oneLine(transcript.agent) || "agent";
    let state = transcriptState(transcript);
    if (transcript.complete && state === "finished" && transcript.error) state = "failed";
    const model = namesModel(transcript.modelMode) ? oneLine(transcript.model) : "";
    return {
      name,
      task: shortAgentDescription(transcript.description, transcript.task),
      state,
      ...(model ? { model } : {}),
    };
  }
  return { name: "agent", task: "", state: "unavailable" };
}

/** Add the open finished agent to list rows while its view remains open. */
export function withRetainedAgentSnapshots(
  agents: Array<LiveAgentSnapshot | any> | null | undefined,
  openId: string,
  getTranscript: (spawnId: string) => AgentTranscript | undefined,
  now = Date.now(),
): any[] {
  const live = Array.isArray(agents) ? [...agents] : [];
  const id = oneLine(openId);
  if (!id || id === MAIN_AGENT_ID) return live;
  if (live.some((agent) => oneLine(agent?.spawnId) === id)) return live;
  const transcript = getTranscript(id);
  if (!transcript) return live;
  const name = oneLine(transcript.agent) || "agent";
  const description = shortAgentDescription(transcript.description, transcript.task);
  const task = description;
  const startedAt = Number.isFinite(Number(transcript.startedAt)) ? Number(transcript.startedAt) : now;
  live.push({
    spawnId: id,
    agent: name,
    task,
    description,
    startedAt,
    state: transcript.complete ? "finished" : "running",
    tokens: transcript.tokens,
    ...(transcript.model ? { model: transcript.model } : {}),
    ...(transcript.modelMode ? { modelMode: transcript.modelMode } : {}),
    elapsedSeconds: Math.max(0, Math.floor((now - startedAt) / 1000)),
  });
  return live;
}

function entryPrefix(entry: any): string {
  if (entry.kind === "user") return entry.from === "main" ? "main> " : "user> ";
  if (entry.kind === "assistant") return "assistant> ";
  if (entry.kind === "tool-result") return "result> ";
  if (entry.kind === "status") return "· ";
  const icon = entry.status === "error" ? "✗" : entry.status === "refused" ? "–" : entry.status === "running" ? "…" : "✓";
  return `${icon} `;
}

function entryColor(entry: any): string {
  if (entry.kind === "user") return "accent";
  if (entry.kind === "assistant") return "text";
  if (entry.kind === "tool-result") return "dim";
  if (entry.kind === "status") return "dim";
  if (entry.status === "error") return "error";
  if (entry.status === "refused") return "dim";
  if (entry.status === "running") return "warning";
  return "toolTitle";
}

export const TRANSCRIPT_STREAM_TAIL_LINES = 10;
export const TRANSCRIPT_FINAL_HEAD_LINES = 4;
export const TRANSCRIPT_FINAL_TAIL_LINES = 6;
export const TRANSCRIPT_FINAL_FOLD_THRESHOLD = 12;

function splitTranscriptLines(text: string): string[] {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
  if (!normalized) return [];
  const lines = normalized.split("\n");
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function tailTranscriptLines(lines: string[], max = TRANSCRIPT_STREAM_TAIL_LINES): string[] {
  const limit = Math.max(1, Math.floor(max));
  return lines.length > limit ? lines.slice(-limit) : lines;
}

function foldTranscriptLines(lines: string[]): { lines: string[]; markerIndexes: Set<number> } {
  const markerIndexes = new Set<number>();
  if (lines.length <= TRANSCRIPT_FINAL_FOLD_THRESHOLD) return { lines, markerIndexes };
  const head = lines.slice(0, TRANSCRIPT_FINAL_HEAD_LINES);
  const tail = lines.slice(-TRANSCRIPT_FINAL_TAIL_LINES);
  const omitted = lines.length - head.length - tail.length;
  markerIndexes.add(head.length);
  return {
    lines: [...head, `… ${omitted} more lines omitted (folded) …`, ...tail],
    markerIndexes,
  };
}

/** Adaptive overlay hint line: keeps the way back ("esc back") visible at narrow widths. */
export function renderAgentViewHintLine(input: {
  width: number;
  start: number;
  end: number;
  total: number;
  sendError?: string;
}): string {
  const width = Math.max(1, Math.floor(Number(input?.width) || 1));
  const start = Math.max(0, Math.floor(Number(input?.start) || 0));
  const end = Math.max(start, Math.floor(Number(input?.end) || 0));
  const total = Math.max(0, Math.floor(Number(input?.total) || 0));
  const lead = input?.sendError ? `! ${oneLine(input.sendError)} · ` : "";
  const fullRange = `lines ${start}-${end}/${total}`;
  const compactRange = `L${start}-${end}/${total}`;
  const bodies = [
    `${fullRange} · PgUp/PgDn scroll · enter open/switch · x stop · ctrl+x ctrl+k stop all`,
    `${fullRange} · PgUp/PgDn · enter open · x stop · ctrl+x ctrl+k stop all`,
    `${compactRange} · PgUp/PgDn scroll · enter open · x stop · ^X^K stop all`,
    `${compactRange} · PgUp/PgDn scroll · enter · x stop · ^X^K stop all`,
    `${compactRange} · PgUp/Dn · enter open · x stop · ^X^K stop all`,
    `${compactRange} · PgUp/Dn · enter · x stop · ^X^K all`,
    `${compactRange} · PgUp/Dn · x · esc`,
    "",
  ];
  const suffix = "esc back";
  if (lead) {
    for (const body of bodies) {
      const core = body ? `${body} · ${suffix}` : suffix;
      if (visibleWidth(`${lead}${core}`) <= width) return `${lead}${core}`;
    }
  }
  for (const body of bodies) {
    const core = body ? `${body} · ${suffix}` : suffix;
    if (visibleWidth(core) <= width) return core;
  }
  return cutToWidth(`${lead}${suffix}`, width, "...");
}

/** Render a captured agent transcript as wrapped terminal lines. */
export function renderTranscriptLines(
  transcript: AgentTranscript | undefined,
  options: { width: number; theme?: any; name?: string; spawnId?: string },
): string[] {
  const width = Math.max(1, Math.floor(Number(options?.width) || 1));
  const theme = options?.theme;
  const name = oneLine(options?.name) || oneLine(transcript?.agent) || "agent";
  const spawnId = oneLine(options?.spawnId) || oneLine(transcript?.spawnId) || "unknown";
  if (!transcript) {
    return [fitLine(style(theme, "warning",
      `Transcript unavailable for @${name} (${spawnId}): runtime has no transcript.`), width)];
  }
  if (!transcript.entries.length) {
    const message = transcript.complete
      ? `Transcript empty for @${name} (${spawnId}): the agent produced no recorded events.`
      : `Transcript empty for @${name} (${spawnId}): waiting for the agent's first event.`;
    return [fitLine(style(theme, "warning", message), width)];
  }
  const lines: string[] = [];
  if (transcript.truncated || (transcript.droppedEntries ?? 0) > 0) {
    const note = `Earlier transcript dropped (${transcript.droppedEntries ?? 0} entries).`;
    lines.push(fitLine(style(theme, "dim", note), width));
  }
  for (const entry of transcript.entries) {
    const prefix = entryPrefix(entry);
    const color = entryColor(entry);
    const running = entry.status === "running";
    let text = entry.text || (entry.kind === "tool" ? (entry.toolName || "tool") : "");
    if (entry.kind === "assistant") {
      const logical = splitTranscriptLines(text);
      if (running) {
        text = tailTranscriptLines(logical).join("\n");
      } else {
        text = foldTranscriptLines(logical).lines.join("\n");
      }
    }
    const wrapped = wrapPrefixed(prefix, text, width);
    for (const line of wrapped) {
      lines.push(fitLine(style(theme, color, line), width));
    }
    if (entry.kind === "tool" && running) {
      const live = entry.partialResult ?? entry.result ?? "";
      if (live) {
        const tail = tailTranscriptLines(splitTranscriptLines(live));
        for (const logicalLine of tail) {
          for (const line of wrapPrefixed("  ", logicalLine, width)) {
            lines.push(fitLine(style(theme, "toolOutput", line), width));
          }
        }
      }
    } else if (entry.result) {
      const folded = foldTranscriptLines(splitTranscriptLines(entry.result));
      const resultColor = entry.status === "error" ? "error" : "toolOutput";
      for (let index = 0; index < folded.lines.length; index += 1) {
        const logicalLine = folded.lines[index];
        const tint = folded.markerIndexes.has(index) ? "dim" : resultColor;
        for (const line of wrapPrefixed("  ", logicalLine, width)) {
          lines.push(fitLine(style(theme, tint, line), width));
        }
      }
    }
  }
  if (transcript.complete && transcript.error) {
    const errorLines = wrapPrefixed("error> ", transcript.error, width);
    for (const line of errorLines) lines.push(fitLine(style(theme, "error", line), width));
  }
  return lines.length ? lines : [fitLine(style(theme, "warning",
    `Transcript empty for @${name} (${spawnId}).`), width)];
}

class FallbackMessageEditor {
  text = "";
  focused = false;
  historyIndex = -1;
  autocompleteState: any = null;
  disableSubmit = true;
  onChange?: (text: string) => void;

  getText(): string { return this.text; }
  getExpandedText(): string { return this.text; }
  setText(value: string): void {
    this.text = String(value ?? "");
    this.historyIndex = -1;
  }
  getLines(): string[] { return this.text.split("\n"); }
  getCursor(): { line: number; col: number } {
    const lines = this.getLines();
    return { line: lines.length - 1, col: (lines[lines.length - 1] ?? "").length };
  }
  isOnLastVisualLine(): boolean { return true; }
  isShowingAutocomplete(): boolean { return false; }
  handleInput(data: string): void {
    if (matchesAgentKey(data, "escape")) return;
    if (data === "\r" || data === "\n") return; // item 11 never sends
    if (matchesAgentKey(data, "backspace")) {
      this.text = this.text.slice(0, -1);
      this.onChange?.(this.text);
      return;
    }
    if (data === "\x15") { // ctrl+u
      this.text = "";
      this.onChange?.(this.text);
      return;
    }
    if (typeof data === "string" && data.length > 0) {
      const printable = Array.from(data).filter((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code >= 32 && code !== 127;
      }).join("");
      if (printable) {
        this.text += printable;
        this.onChange?.(this.text);
      }
    }
  }
  render(): string[] { return [this.text]; }
  invalidate(): void { /* no cache */ }
}

let PiEditorBase: any;
try {
  const piTui: any = await import("@earendil-works/pi-tui");
  if (typeof piTui?.Editor === "function") PiEditorBase = piTui.Editor;
} catch {
  // Standalone host tests do not map Pi's package table; use the local editor fallback.
}

export class AgentMessageEditor {
  private base: any;
  private suppressChange = false;
  focused = false;
  private tui: any;
  private theme: any;
  private onDraftChange?: (text: string) => void;
  private onSubmit?: (text: string) => Promise<{ ok: boolean; error?: string } | boolean> | { ok: boolean; error?: string } | boolean;
  private submitting = false;

  constructor(tui: any, theme: any, keybindings: any, options: {
    onDraftChange?: (text: string) => void;
    onSubmit?: (text: string) => Promise<{ ok: boolean; error?: string } | boolean> | { ok: boolean; error?: string } | boolean;
  } = {}) {
    this.tui = tui;
    this.theme = theme;
    this.onDraftChange = options.onDraftChange;
    this.onSubmit = options.onSubmit;
    if (PiEditorBase) {
      try {
        this.base = new PiEditorBase(tui, theme, { paddingX: 1 });
      } catch {
        this.base = new FallbackMessageEditor();
      }
    } else {
      this.base = new FallbackMessageEditor();
    }
    try { this.base.disableSubmit = true; } catch { /* readonly implementations */ }
    const previousOnChange = this.base.onChange;
    try {
      this.base.onChange = (text: string) => {
        if (!this.suppressChange) this.onDraftChange?.(String(text ?? ""));
        try { previousOnChange?.(text); } catch { /* advisory */ }
      };
    } catch { /* fallback still calls onChange directly */ }
  }

  get historyIndex(): number {
    const value = this.base?.historyIndex;
    return typeof value === "number" && Number.isFinite(value) ? value : -1;
  }

  getText(): string {
    try {
      if (typeof this.base?.getText === "function") return String(this.base.getText() ?? "");
      return String(this.base?.text ?? "");
    } catch { return ""; }
  }

  setText(text: string): void {
    const value = String(text ?? "");
    this.suppressChange = true;
    try {
      if (typeof this.base?.setText === "function") this.base.setText(value);
      else if (typeof this.base?.setValue === "function") this.base.setValue(value);
      else this.base.text = value;
    } finally {
      this.suppressChange = false;
    }
  }

  getLines(): string[] { return this.getText().split("\n"); }
  getCursor(): { line: number; col: number } {
    try {
      if (typeof this.base?.getCursor === "function") return this.base.getCursor();
    } catch { /* fall through */ }
    const lines = this.getLines();
    return { line: lines.length - 1, col: (lines[lines.length - 1] ?? "").length };
  }
  isOnLastVisualLine(): boolean {
    try {
      if (typeof this.base?.isOnLastVisualLine === "function") return Boolean(this.base.isOnLastVisualLine());
    } catch { /* fall through */ }
    return true;
  }
  isShowingAutocomplete(): boolean {
    try {
      if (typeof this.base?.isShowingAutocomplete === "function") return Boolean(this.base.isShowingAutocomplete());
      if (this.base && "autocompleteState" in this.base) return this.base.autocompleteState !== null;
    } catch { /* fall through */ }
    return false;
  }
  private submitCurrent(): void {
    if (this.submitting || !this.onSubmit) return;
    const raw = this.getText();
    const text = raw.trim();
    if (!text) return;
    this.submitting = true;
    const complete = (result: any) => {
      this.submitting = false;
      const ok = typeof result === "boolean"
        ? result
        : Boolean(result && typeof result === "object" && result.ok);
      if (ok) {
        if (this.getText() === raw) {
          this.setText("");
          this.onDraftChange?.("");
        }
      }
      try { this.tui?.requestRender?.(); } catch { /* render is best effort */ }
    };
    const fail = () => {
      this.submitting = false;
      try { this.tui?.requestRender?.(); } catch { /* render is best effort */ }
    };
    try {
      const result = this.onSubmit(text);
      if (result && typeof (result as any).then === "function") {
        (result as Promise<any>).then(complete, fail);
      } else {
        complete(result);
      }
    } catch {
      fail();
    }
  }

  handleInput(data: string): void {
    if (matchesAgentKey(data, "enter") || data === "\r" || data === "\n") {
      this.submitCurrent();
      return;
    }
    try {
      if (typeof this.base?.handleInput === "function") this.base.handleInput(data);
    } catch { /* editor input is fail-soft */ }
  }

  render(width: number, options: { title: string; placeholder: string }): string[] {
    const maxWidth = Math.max(1, Math.floor(Number(width) || 80));
    const theme = this.theme;
    const label = ` ${cutToWidth(options?.title || "", Math.max(1, maxWidth - 4), "...")} `;
    const labelWidth = visibleWidth(label);
    const topLine = "─".repeat(Math.max(0, maxWidth - 2 - labelWidth));
    const top = cutToWidth(
      style(theme, "border", "╭─") + style(theme, "accent", label) + style(theme, "border", topLine + "╮"),
      maxWidth, "");
    const bottom = cutToWidth(style(theme, "border", "╰" + "─".repeat(Math.max(0, maxWidth - 2)) + "╯"),
      maxWidth, "");
    const text = this.getText();
    const content: string[] = [];
    if (!text) {
      content.push(fitLine(" " + style(theme, "dim", options?.placeholder || ""), maxWidth));
    } else {
      const lines = text.split("\n").slice(0, 3);
      for (const line of lines) {
        content.push(fitLine(" " + cutToWidth(line, Math.max(1, maxWidth - 2), "...") + " ", maxWidth));
      }
      if (text.split("\n").length > lines.length) {
        content[content.length - 1] = fitLine(" " + cutToWidth(lines[lines.length - 1] ?? "", Math.max(1, maxWidth - 9), "...")
          + style(theme, "dim", " … "), maxWidth);
      }
    }
    return [top, ...content, bottom];
  }

  invalidate(): void {
    try { this.base?.invalidate?.(); } catch { /* no cache */ }
  }
}

export interface AgentViewOptions {
  tui: any;
  theme: any;
  keybindings: any;
  state: AgentListState;
  initialAgentId: string;
  getAgents: () => any[];
  getScripts?: () => any[];
  getTranscript: (spawnId: string) => AgentTranscript | undefined;
  getDraft: (spawnId: string) => string;
  setDraft: (spawnId: string, text: string) => void;
  onSendMessage?: (spawnId: string, text: string) =>
    Promise<{ ok: boolean; error?: string } | boolean> | { ok: boolean; error?: string } | boolean;
  getMainPrompt: () => MainPromptNotice | undefined;
  onStopAgent: (id: string) => void;
  onStopAll: () => void;
  onChange?: () => void;
  done: (result?: any) => void;
}

export class AgentViewComponent {
  private tui: any;
  private theme: any;
  private keybindings: any;
  private state: AgentListState;
  private options: AgentViewOptions;
  private focus: "editor" | "list" = "editor";
  private pendingCtrlX = false;
  private editor: AgentMessageEditor;
  private followEnd = true;
  private scrollOffset = 0;
  private lastTranscriptTotal = 0;
  private lastViewportHeight = 1;
  private sendError = "";
  focused = false;
  disposed = false;

  constructor(options: AgentViewOptions) {
    this.options = options;
    this.tui = options.tui;
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.state = options.state;
    const id = String(options.initialAgentId || this.state.openId || MAIN_AGENT_ID);
    if (id && id !== MAIN_AGENT_ID) {
      this.state.openId = id;
      this.state.selectedId = id;
    }
    this.editor = new AgentMessageEditor(this.tui, this.theme, this.keybindings, {
      onDraftChange: (text) => {
        const open = this.openId;
        if (open && open !== MAIN_AGENT_ID) this.options.setDraft?.(open, text);
        this.requestRender();
      },
      onSubmit: (text) => this.submitMessage(text),
    });
    this.editor.setText(this.options.getDraft?.(this.openId) ?? "");
  }

  private get openId(): string {
    const id = String(this.state.openId ?? "").trim();
    return id || MAIN_AGENT_ID;
  }

  private requestRender(): void {
    try { this.tui?.requestRender?.(); } catch { /* render is best effort */ }
  }

  private async submitMessage(text: string): Promise<{ ok: boolean; error?: string }> {
    const target = this.openId;
    if (!target || target === MAIN_AGENT_ID) {
      this.sendError = "no agent open";
      return { ok: false, error: this.sendError };
    }
    if (agentViewSlashCommandName(text)) {
      this.sendError = AGENT_VIEW_COMMAND_HINT;
      this.requestRender();
      return { ok: false, error: AGENT_VIEW_COMMAND_HINT };
    }
    const handler = this.options.onSendMessage;
    if (!handler) {
      this.sendError = "agent messaging unavailable";
      return { ok: false, error: this.sendError };
    }
    let result: any;
    try {
      result = await handler(target, text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.sendError = reason;
      this.requestRender();
      return { ok: false, error: reason };
    }
    const ok = typeof result === "boolean" ? result : Boolean(result && result.ok);
    if (!ok) {
      const reason = result && typeof result === "object" && result.error ? String(result.error) : "send failed";
      this.sendError = reason;
      this.requestRender();
      return { ok: false, error: reason };
    }
    this.sendError = "";
    if (this.openId === target) {
      this.options.setDraft?.(target, "");
      this.followEnd = true;
    }
    this.requestRender();
    return { ok: true };
  }

  private currentAgents(): any[] {
    const live = this.options.getAgents?.() ?? [];
    return withRetainedAgentSnapshots(live, this.openId, this.options.getTranscript);
  }

  private rows(): AgentListKeyRow[] {
    return buildAgentListRows(this.currentAgents(), this.state).map((row) => ({
      id: row.id, kind: row.kind, spawnId: row.spawnId,
    }));
  }

  private scripts(): any[] {
    try { return this.options.getScripts?.() ?? []; } catch { return []; }
  }

  private commitDraft(): void {
    const id = this.openId;
    if (id && id !== MAIN_AGENT_ID) this.options.setDraft?.(id, this.editor.getText());
  }

  private loadDraft(id: string): void {
    this.editor.setText(this.options.getDraft?.(id) ?? "");
  }

  private info(): AgentDisplayInfo {
    const agents = this.currentAgents();
    const transcript = this.options.getTranscript(this.openId);
    return agentDisplayInfo(this.openId, agents, transcript);
  }

  private switchAgent(targetId: string): void {
    const id = String(targetId ?? "").trim();
    if (!id || id === MAIN_AGENT_ID) {
      this.closeToMain();
      return;
    }
    this.commitDraft();
    const changed = id !== this.openId;
    this.state.selectedId = id;
    this.state.openId = id;
    if (changed) {
      this.loadDraft(id);
      this.followEnd = true;
      this.scrollOffset = 0;
      this.sendError = "";
    }
    this.focus = "editor";
    this.pendingCtrlX = false;
    try { this.options.onChange?.(); } catch { /* refresh advisory */ }
    this.requestRender();
  }

  private closeToMain(): void {
    this.commitDraft();
    this.state.selectedId = MAIN_AGENT_ID;
    this.state.openId = MAIN_AGENT_ID;
    this.focus = "list";
    this.pendingCtrlX = false;
    this.options.done({ action: "main" });
  }

  private scrollPage(direction: -1 | 1): void {
    const page = Math.max(1, this.lastViewportHeight - 1);
    const maxScroll = Math.max(0, this.lastTranscriptTotal - this.lastViewportHeight);
    if (direction < 0) {
      this.followEnd = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - page);
    } else {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + page);
      if (this.scrollOffset >= maxScroll) this.followEnd = true;
    }
    this.requestRender();
  }

  private isPageUp(data: string): boolean {
    return matchesAgentKey(data, "pageup") || matchesAgentKey(data, "pageUp");
  }

  private isPageDown(data: string): boolean {
    return matchesAgentKey(data, "pagedown") || matchesAgentKey(data, "pageDown");
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (this.isPageUp(data)) { this.scrollPage(-1); return; }
    if (this.isPageDown(data)) { this.scrollPage(1); return; }
    if (this.focus === "editor") {
      if (matchesAgentKey(data, "escape")) {
        this.commitDraft();
        this.focus = "list";
        this.pendingCtrlX = false;
        this.requestRender();
        return;
      }
      const decision = handleAgentListKey({
        data, focus: "editor", pendingCtrlX: this.pendingCtrlX,
        selectedId: this.state.selectedId, rows: this.rows(),
        scripts: this.scripts(), selectedScriptId: this.state.selectedScriptId, tab: this.state.tab,
        editorBottom: readEditorBottomSnapshot(this.editor),
      });
      this.pendingCtrlX = decision.state.pendingCtrlX;
      if (decision.selectedId !== undefined) this.state.selectedId = decision.selectedId;
      if (decision.selectedScriptId !== undefined) this.state.selectedScriptId = decision.selectedScriptId;
      if (decision.tab !== undefined) this.state.tab = decision.tab;
      if (decision.action === "enter-list") {
        this.focus = "list";
        this.pendingCtrlX = false;
        this.requestRender();
        return;
      }
      this.editor.handleInput(decision.passData ?? data);
      this.requestRender();
      return;
    }

    const decision = handleAgentListKey({
      data, focus: "list", pendingCtrlX: this.pendingCtrlX,
      selectedId: this.state.selectedId, rows: this.rows(),
      scripts: this.scripts(), selectedScriptId: this.state.selectedScriptId, tab: this.state.tab,
      editorBottom: readEditorBottomSnapshot(this.editor),
    });
    this.pendingCtrlX = decision.state.pendingCtrlX;
    if (decision.selectedId !== undefined) this.state.selectedId = decision.selectedId;
    if (decision.selectedScriptId !== undefined) this.state.selectedScriptId = decision.selectedScriptId;
    if (decision.tab !== undefined) this.state.tab = decision.tab;
    switch (decision.action) {
      case "return-editor":
        this.focus = "editor";
        this.pendingCtrlX = false;
        if (decision.passData !== undefined) {
          this.editor.handleInput(decision.passData);
        }
        this.requestRender();
        return;
      case "select":
      case "switch-tab":
        try { this.options.onChange?.(); } catch { /* refresh advisory */ }
        this.requestRender();
        return;
      case "open": {
        const target = decision.targetId ?? decision.selectedId ?? MAIN_AGENT_ID;
        if (target === MAIN_AGENT_ID) this.closeToMain();
        else this.switchAgent(target);
        return;
      }
      case "stop-agent":
        if (decision.targetId && decision.targetId !== MAIN_AGENT_ID) {
          try { this.options.onStopAgent?.(decision.targetId); } catch { /* stop failure is reported by host */ }
        }
        this.requestRender();
        return;
      case "stop-all":
        try { this.options.onStopAll?.(); } catch { /* stop failure is reported by host */ }
        this.requestRender();
        return;
      case "pass":
        if (decision.passData !== undefined) {
          this.focus = "editor";
          this.editor.handleInput(decision.passData);
        }
        this.requestRender();
        return;
      case "consume":
      default:
        this.requestRender();
        return;
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(Number(width) || 120));
    const terminalRows = resolveTerminalRows(this.tui);
    const maxRows = agentOverlayMaxRows(terminalRows);
    const now = Date.now();
    const agents = this.currentAgents();
    const scripts = this.scripts();
    const transcript = this.options.getTranscript(this.openId);
    const info = agentDisplayInfo(this.openId, agents, transcript);
    const transcriptLines = renderTranscriptLines(transcript, {
      width: safeWidth, theme: this.theme, name: info.name, spawnId: this.openId,
    });
    const editorTitle = `@${info.name} · ${oneLine(info.task) || "(no task)"}`;
    this.editor.focused = Boolean(this.focused) && this.focus === "editor";
    const editorLines = this.editor.render(safeWidth, {
      title: editorTitle, placeholder: `Message @${info.name}…`,
    }).slice(0, 5);
    const listFocused = this.focus === "list";
    const renderedList = renderAgentListLines(agents, this.state, safeWidth, now,
      { focused: listFocused, scripts });
    const listHeaders = renderedList.slice(0, Math.min(2, renderedList.length))
      .map((line) => fitLine(line, safeWidth));
    const allRowLines = renderedList.slice(Math.min(2, renderedList.length))
      .map((line) => fitLine(line, safeWidth));
    const listBudget = Math.max(2, maxRows - 1 - 1 - editorLines.length - 1);
    const rowBudget = Math.max(1, listBudget - listHeaders.length);
    let listRowLines = allRowLines;
    if (listRowLines.length > rowBudget) {
      const hidden = listRowLines.length - (rowBudget > 1 ? rowBudget - 1 : rowBudget);
      const keep = rowBudget > 1 ? rowBudget - 1 : rowBudget;
      listRowLines = listRowLines.slice(0, keep);
      if (rowBudget > 1) {
        const what = this.state.tab === "scripts" ? "script" : "agent";
        listRowLines.push(fitLine(style(this.theme, "dim", `… ${hidden} more ${what}${hidden === 1 ? "" : "s"}`), safeWidth));
      }
    }
    const listLines = [...listHeaders, ...listRowLines];
    const transcriptViewport = Math.max(1,
      maxRows - 1 - 1 - editorLines.length - listLines.length);
    const maxScroll = Math.max(0, transcriptLines.length - transcriptViewport);
    if (this.followEnd) this.scrollOffset = maxScroll;
    else this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
    this.lastTranscriptTotal = transcriptLines.length;
    this.lastViewportHeight = transcriptViewport;
    const visibleTranscript = transcriptLines.slice(this.scrollOffset, this.scrollOffset + transcriptViewport);
    while (visibleTranscript.length < transcriptViewport) visibleTranscript.push("");
    const start = transcriptLines.length ? this.scrollOffset + 1 : 0;
    const end = Math.min(transcriptLines.length, this.scrollOffset + transcriptViewport);
    const commandHint = this.sendError === AGENT_VIEW_COMMAND_HINT;
    const hintText = commandHint ? AGENT_VIEW_COMMAND_HINT
      : renderAgentViewHintLine({
        width: safeWidth, start, end, total: transcriptLines.length,
        ...(this.sendError ? { sendError: this.sendError } : {}),
      });
    const titleLine = renderAgentViewTitleLine({
      name: info.name, task: info.task, state: info.state,
      ...(info.model ? { model: info.model } : {}),
      pending: this.options.getMainPrompt?.(), width: safeWidth, theme: this.theme,
    });
    const lines = [
      titleLine,
      ...visibleTranscript.map((line) => fitLine(line, safeWidth)),
      ...editorLines.map((line) => fitLine(line, safeWidth)),
      ...listLines.map((line) => fitLine(line, safeWidth)),
      fitLine(style(this.theme, "dim", hintText), safeWidth),
    ];
    return lines.slice(0, maxRows);
  }

  invalidate(): void {
    this.editor.invalidate();
  }

  dispose(): void {
    this.disposed = true;
  }
}
