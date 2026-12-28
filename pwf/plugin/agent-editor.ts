/** Agent list editor key wiring: extends CustomEditor or wraps an earlier extension editor. */
import { reportDegrade } from "./report.ts";
import {
  MAIN_AGENT_ID,
  buildAgentListRows,
  handleAgentListKey,
  readEditorBottomSnapshot,
  type AgentListFocus,
  type AgentListKeyRow,
  type AgentListState,
} from "./agents-ui.ts";

let CustomEditorBase: any;
try {
  const pi: any = await import("@earendil-works/pi-coding-agent");
  if (typeof pi?.CustomEditor === "function") CustomEditorBase = pi.CustomEditor;
} catch {
  // Standalone host tests do not map Pi's package table; the fallback keeps key logic testable.
}

if (!CustomEditorBase) {
  CustomEditorBase = class FallbackCustomEditor {
    tui: any;
    theme: any;
    keybindings: any;
    text = "";
    historyIndex = -1;
    autocompleteState: any = null;
    onEscape?: () => void;
    focused = false;

    constructor(tui: any, theme: any, keybindings: any) {
      this.tui = tui;
      this.theme = theme;
      this.keybindings = keybindings;
    }

    getText(): string { return this.text; }
    getExpandedText(): string { return this.text; }
    setText(text: string): void { this.text = String(text ?? ""); }
    getLines(): string[] { return this.text.split("\n"); }
    getCursor(): { line: number; col: number } {
      const lines = this.getLines();
      return { line: lines.length - 1, col: (lines[lines.length - 1] ?? "").length };
    }
    isOnLastVisualLine(): boolean { return true; }
    isShowingAutocomplete(): boolean {
      return this.autocompleteState !== null && this.autocompleteState !== undefined;
    }
    handleInput(data: string): void {
      if (data === "\x1b") {
        this.onEscape?.();
        return;
      }
      if (data.length === 1 && data.charCodeAt(0) >= 32) this.text += data;
    }
    render(): string[] { return [this.text]; }
    invalidate(): void { /* fallback has no cached render */ }
  };
}

export interface AgentListEditorControl {
  readonly state: AgentListState;
  focus: AgentListFocus;
  pendingCtrlX: boolean;
  getRows: () => AgentListKeyRow[];
  getScripts?: () => Array<{ id: string }>;
  onOpen: (id: string) => void;
  onStopAgent: (id: string) => void;
  onStopAll: () => void;
  onChange: () => void;
  reportCtx?: any;
}

export interface InstallAgentListEditorOptions {
  state: AgentListState;
  getAgents: () => any[];
  getScripts?: () => any[];
  onOpen?: (id: string) => void;
  onStopAgent?: (id: string) => void;
  onStopAll?: () => void;
  onChange?: () => void;
}

export interface AgentListEditorBinding {
  readonly control: AgentListEditorControl;
  focus: AgentListFocus;
  pendingCtrlX: boolean;
  readonly installedFactory: any;
  readonly previousFactory: any;
  getEditor: () => any;
  setFocus: (focus: AgentListFocus) => void;
  dispose: (ctx?: any) => void;
}

function safeCall(callback: (() => void) | undefined, label: string, ctx?: any): void {
  if (!callback) return;
  try { callback(); } catch (error) {
    reportDegrade({ ctx, where: `agent_list_${label}`,
      message: `Workforce agent list ${label} degraded: ${error instanceof Error ? error.message : String(error)}` });
  }
}

/**
 * Route one key through the shared pure handler and apply its state/effects.
 * Passthrough keys and typed characters go to forward() exactly once.
 */
export function processAgentEditorInput(editor: any, data: string, control: AgentListEditorControl,
  forward: (data: string) => void): void {
  const previousFocus = control.focus;
  const decision = handleAgentListKey({
    data,
    focus: control.focus,
    pendingCtrlX: control.pendingCtrlX,
    selectedId: control.state.selectedId,
    rows: control.getRows(),
    scripts: control.getScripts?.() ?? [],
    selectedScriptId: control.state.selectedScriptId,
    tab: control.state.tab,
    editorBottom: readEditorBottomSnapshot(editor),
  });
  control.focus = decision.state.focus;
  control.pendingCtrlX = decision.state.pendingCtrlX;
  if (decision.selectedId !== undefined) control.state.selectedId = decision.selectedId;
  if (decision.selectedScriptId !== undefined) control.state.selectedScriptId = decision.selectedScriptId;
  if (decision.tab !== undefined) control.state.tab = decision.tab;
  switch (decision.action) {
    case "pass":
      forward(decision.passData ?? data);
      if (control.focus !== previousFocus) safeCall(control.onChange, "refresh", control.reportCtx);
      return;
    case "return-editor":
      if (decision.passData !== undefined) forward(decision.passData);
      safeCall(control.onChange, "refresh", control.reportCtx);
      return;
    case "enter-list":
    case "select":
    case "switch-tab":
      safeCall(control.onChange, "refresh", control.reportCtx);
      return;
    case "open": {
      const id = decision.targetId ?? decision.selectedId ?? MAIN_AGENT_ID;
      control.state.openId = id;
      if (id === MAIN_AGENT_ID) control.focus = "editor";
      safeCall(() => control.onOpen(id), "open", control.reportCtx);
      safeCall(control.onChange, "refresh", control.reportCtx);
      return;
    }
    case "stop-agent":
      if (decision.targetId && decision.targetId !== MAIN_AGENT_ID) {
        safeCall(() => control.onStopAgent(decision.targetId!), "stop", control.reportCtx);
      }
      safeCall(control.onChange, "refresh", control.reportCtx);
      return;
    case "stop-all":
      safeCall(control.onStopAll, "stop-all", control.reportCtx);
      safeCall(control.onChange, "refresh", control.reportCtx);
      return;
    case "consume":
    default:
      safeCall(control.onChange, "refresh", control.reportCtx);
      return;
  }
}

export function wrapAgentListEditor(editor: any, control: AgentListEditorControl): any {
  if (!editor || typeof editor.handleInput !== "function") return editor;
  const originalHandleInput = editor.handleInput.bind(editor);
  editor.handleInput = (data: string) => {
    processAgentEditorInput(editor, data, control, originalHandleInput);
  };
  return editor;
}

export class AgentListEditor extends CustomEditorBase {
  agentControl: AgentListEditorControl;

  constructor(tui: any, theme: any, keybindings: any, control: AgentListEditorControl) {
    super(tui, theme, keybindings);
    this.agentControl = control;
  }

  handleInput(data: string): void {
    processAgentEditorInput(this, data, this.agentControl, (value) => super.handleInput(value));
  }
}

/**
 * Install the wrapped editor for one TUI session. Captures the earlier editor
 * factory so composition and shutdown restoration never clobber another extension.
 */
export function installAgentListEditor(ctx: any, options: InstallAgentListEditorOptions): AgentListEditorBinding | undefined {
  const ui = ctx?.ui;
  if (!ui || typeof ui.setEditorComponent !== "function" || typeof ui.getEditorComponent !== "function") {
    return undefined;
  }
  let previousFactory: any;
  try { previousFactory = ui.getEditorComponent(); }
  catch { previousFactory = undefined; }

  let editorInstance: any;
  let disposed = false;
  const control: AgentListEditorControl = {
    state: options.state,
    focus: "editor",
    pendingCtrlX: false,
    reportCtx: ctx,
    getRows: () => buildAgentListRows(options.getAgents?.() ?? [], options.state).map((row) => ({
      id: row.id,
      kind: row.kind,
      spawnId: row.spawnId,
    })),
    getScripts: () => (options.getScripts?.() ?? [])
      .map((script) => ({ id: String(script?.id ?? "") })).filter((script) => script.id),
    onOpen: (id) => safeCall(() => options.onOpen?.(id), "open", ctx),
    onStopAgent: (id) => safeCall(() => options.onStopAgent?.(id), "stop", ctx),
    onStopAll: () => safeCall(() => options.onStopAll?.(), "stop-all", ctx),
    onChange: () => safeCall(() => options.onChange?.(), "refresh", ctx),
  };

  const installedFactory = (tui: any, theme: any, keybindings: any) => {
    if (previousFactory) {
      try {
        const previousEditor = previousFactory(tui, theme, keybindings);
        if (previousEditor && typeof previousEditor.handleInput === "function") {
          editorInstance = wrapAgentListEditor(previousEditor, control);
          return editorInstance;
        }
      } catch (error) {
        reportDegrade({ ctx, where: "agent_list_editor",
          message: `Workforce agent list editor composition degraded: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    editorInstance = new AgentListEditor(tui, theme, keybindings, control);
    return editorInstance;
  };

  ui.setEditorComponent(installedFactory);
  const binding: AgentListEditorBinding = {
    control,
    get focus() { return control.focus; },
    set focus(value: AgentListFocus) { control.focus = value === "list" ? "list" : "editor"; },
    get pendingCtrlX() { return control.pendingCtrlX; },
    set pendingCtrlX(value: boolean) { control.pendingCtrlX = Boolean(value); },
    installedFactory,
    previousFactory,
    getEditor: () => editorInstance,
    setFocus: (focus: AgentListFocus) => {
      const next: AgentListFocus = focus === "list" ? "list" : "editor";
      const changed = control.focus !== next;
      control.focus = next;
      control.pendingCtrlX = false;
      if (changed) safeCall(control.onChange, "refresh", control.reportCtx);
    },
    dispose: (disposeCtx?: any) => {
      if (disposed) return;
      disposed = true;
      const targetUi = disposeCtx?.ui && typeof disposeCtx.ui.setEditorComponent === "function"
        ? disposeCtx.ui : ui;
      try {
        if (typeof targetUi.getEditorComponent === "function"
          && targetUi.getEditorComponent() !== installedFactory) {
          return; // another extension replaced the editor after us; leave it alone
        }
        targetUi.setEditorComponent(previousFactory ?? undefined);
      } catch { /* cleanup must never throw */ }
    },
  };
  return binding;
}
