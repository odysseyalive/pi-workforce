/** The carried Claude hooks of a session: UserPromptSubmit, SessionStart, SessionEnd, PreCompact,
 * Stop and, in an agent, SubagentStop. Tool hooks and the runner are in hooks.ts.
 *
 * A juror is our own judge, not an agent of the project: no session hook runs in it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hooksToApprove, listRows, reportListState, runEventHooks, showHidden, type ClaudeHooksOptions, type InterpretedHookOutput } from "./hooks.ts";
import { storeHookDecision } from "./hook-approval.ts";
import { reportNotice } from "./report.ts";

/** Claude Code ends the turn when stop hooks have continued it this often without a tool call. */
const STOP_CONTINUATION_CAP = 8;
const CONTEXT_TYPE = "claude-hook-context";
const QUESTION_ROWS = 12;
const RUN_HOOKS = "Run these hooks";
const SKIP_HOOKS = "Do not run them";
const ACCEPT_LIST = "Go on with this shorter list";
const KEEP_STOP = "Not now";
const STOP_TYPE = "claude-hook-stop";
const SESSION_SOURCES: Record<string, string> = { new: "clear", resume: "resume", fork: "fork" };
const END_REASONS: Record<string, string> = { new: "clear", resume: "resume" };

export interface StopHooksOptions extends ClaudeHooksOptions {
  /** The step cap of an agent: a stop hook never buys steps beyond it. */
  stepCap?: { atCap: () => boolean };
}

function isJuror(): boolean {
  return Boolean(process.env.PI_WORKFORCE_JUROR) || process.env.PI_WORKFORCE_CHILD === "juror";
}

function warn(ctx: any, message: string): void {
  try { reportNotice({ ctx, message: showHidden(message), kind: "warning" }); }
  catch { /* reporting must never block the session */ }
}

function reasonsOf(outputs: InterpretedHookOutput[]): string[] {
  return outputs.filter((output) => output.decision === "deny").map((output) => output.reason ?? "blocked by a hook");
}

function contextOf(eventName: string, outputs: InterpretedHookOutput[]): string[] {
  return outputs.flatMap((output) => [output.plainToModel, ...output.additionalContext])
    .filter((text) => text.trim()).map((text) => `${eventName} hook says:\n${text}`);
}

function aborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((done) => {
    if (signal?.aborted) done();
    else signal?.addEventListener("abort", () => done(), { once: true });
  });
}

export function registerClaudeSessionHooks(pi: ExtensionAPI, options: ClaudeHooksOptions): void {
  if (isJuror()) return;
  const api: any = pi;

  api.on("session_before_compact", async (event: any, ctx: any) => {
    const trigger = event?.reason === "manual" ? "manual" : "auto";
    const outputs = await runEventHooks("PreCompact", ctx, {
      matchOn: trigger, options, signal: event?.signal,
      fields: { trigger, custom_instructions: (trigger === "manual" && event?.customInstructions) || null },
    });
    const reasons = reasonsOf(outputs);
    if (!reasons.length) return undefined;
    warn(ctx, `The conversation was not compacted. ${reasons.join("\n")}`);
    return { cancel: true };
  });
  if (process.env.PI_WORKFORCE_CHILD) return;

  // What hooks said and the model has not seen yet, and the start hooks that still run. A prompt
  // waits for them, the window does not.
  const asked = new Set<string>();
  /** Ask the user once in a session for a manifest nobody has answered for. */
  const askApproval = async (ctx: any): Promise<void> => {
    if (ctx?.mode !== "tui" || !ctx.hasUI || typeof ctx.ui?.select !== "function") return;
    const open = hooksToApprove(ctx);
    if (!open || asked.has(open.sha256)) return;
    asked.add(open.sha256);
    if (open.cannotShow) {
      warn(ctx, `The hooks of this project cannot be shown in full (${open.cannotShow}), so they cannot be approved: ` +
        "none of them runs, and the calls they check are stopped.");
      return;
    }
    const intro = open.runs ? "This project has hooks: commands that run on this computer by themselves while you work here."
      : "The hooks and deny rules of this project got fewer, and no hook is left to run. Until you answer, calls that change something are stopped.";
    let list = open.lines.map((line) => `  ${line}`).join("\n");
    if (listRows(open.lines) > QUESTION_ROWS) {
      // Pi cuts a question that is higher than the window: the list then goes above it.
      try { reportNotice({ ctx, message: `${intro}\n${list}`, kind: "info" }); }
      catch { return; }
      list = `  ${open.lines.length} ${open.runs ? "command" : "line"}${open.lines.length === 1 ? "" : "s"}, all listed above. Page Up shows them; read them before you answer.`;
    }
    const answer = await ctx.ui.select(`${intro}\n${list}\n${open.runs ? "Run them?" : "Go on without them?"}`,
      open.runs ? [RUN_HOOKS, SKIP_HOOKS] : [KEEP_STOP, ACCEPT_LIST]);
    if (![RUN_HOOKS, SKIP_HOOKS, ACCEPT_LIST].includes(answer)) return;
    try { storeHookDecision(open.project, open.sha256, answer === SKIP_HOOKS ? "no" : "yes", open.guards); }
    catch (error) { warn(ctx, `Your answer about the hooks could not be stored: ${error instanceof Error ? error.message : error}`); }
  };
  let unseen: string[] = [];
  let starting: Promise<void> | undefined;
  const ended = new AbortController();
  const startHooks = (source: string, ctx: any) => {
    const previous = starting;
    starting = askApproval(ctx).then(() => runEventHooks("SessionStart", ctx, {
      matchOn: source, options, signal: ended.signal, fields: { source, ...(ctx?.model?.id ? { model: ctx.model.id } : {}) },
    })).then(async (outputs) => {
      await previous;
      // A start cannot be stopped: the user sees what a hook has against it.
      for (const reason of reasonsOf(outputs)) warn(ctx, reason);
      unseen.push(...contextOf("SessionStart", outputs));
    }).catch(() => undefined);
  };
  const takeUnseen = async (ctx: any): Promise<string> => {
    if (starting) await Promise.race([starting, aborted(ctx?.signal)]);
    const text = unseen.join("\n\n");
    unseen = [];
    return text;
  };

  api.on("session_start", async (event: any, ctx: any) => {
    if (event?.reason === "reload") return;
    let continued = false;
    try { continued = ctx.sessionManager.getEntries().some((entry: any) => entry?.type === "message"); }
    catch { /* a session without entries is a new one */ }
    const source = SESSION_SOURCES[event?.reason] ?? (continued ? "resume" : "startup");
    try { reportListState(ctx, source === "startup" && ctx?.mode === "tui"); }
    catch { /* a line for the user must never stop a session */ }
    startHooks(source, ctx);
  });
  api.on("session_compact", async (_event: any, ctx: any) => { startHooks("compact", ctx); });

  api.on("input", async (event: any, ctx: any) => {
    if (event?.source === "extension") return undefined;
    if (starting) await starting;
    await askApproval(ctx).catch(() => undefined);
    const prompt = String(event?.text ?? "");
    const outputs = await runEventHooks("UserPromptSubmit", ctx, {
      // Claude Code starts a skill with /name, Pi with /skill:name; scripts look for the first.
      options, signal: ctx?.signal, fields: { prompt: prompt.replace(/^(\s*)\/skill:/, "$1/") },
    });
    const reasons = reasonsOf(outputs);
    if (!reasons.length) {
      unseen.push(...contextOf("UserPromptSubmit", outputs));
      return undefined;
    }
    warn(ctx, reasons.join("\n") +
      (outputs.some((output) => output.suppressOriginalPrompt) ? "" : `\nOriginal prompt: ${prompt}`));
    return { action: "handled" };
  });

  api.on("before_agent_start", async (_event: any, ctx: any) => {
    const content = await takeUnseen(ctx);
    return content ? { message: { customType: CONTEXT_TYPE, content, display: false } } : undefined;
  });
  // Within a run (after a compaction, or a prompt typed while the model works) the text goes into
  // the next request; the copy that stays in the session is stored when that turn ends.
  api.on("context", async (event: any, ctx: any) => {
    const content = await takeUnseen(ctx);
    if (!content) return undefined;
    const message = { customType: CONTEXT_TYPE, content, display: false };
    try { await api.sendMessage(message, { triggerTurn: false }); }
    catch { /* the request below has the text */ }
    return { messages: [...event.messages, { role: "custom", ...message, timestamp: Date.now() }] };
  });

  api.on("session_shutdown", async (event: any, ctx: any) => {
    if (event?.reason === "reload") return;
    ended.abort();
    const reason = END_REASONS[event?.reason] ??
      (event?.reason === "quit" && ctx?.mode === "tui" ? "prompt_input_exit" : "other");
    await runEventHooks("SessionEnd", ctx, { matchOn: reason, options, fields: { reason } });
  });
}

/** Stop and SubagentStop. Register this after every other turn_end handler: it only runs hooks for
 * a turn that nothing else (work list, gate, jury, a waiting message) continues. */
export function registerClaudeStopHooks(pi: ExtensionAPI, options: StopHooksOptions): void {
  if (isJuror()) return;
  const api: any = pi;
  const agent = process.env.PI_WORKFORCE_CHILD;
  const eventName = agent ? "SubagentStop" : "Stop";
  let active = false;
  let continued = 0;
  const reset = () => { active = false; continued = 0; };

  api.on("agent_settled", async () => { reset(); });
  api.on("turn_end", async (event: any, ctx: any) => {
    if (event?.toolResults?.length) {
      continued = 0;
      return undefined;
    }
    if (event?.outcome && event.outcome !== "completed") return undefined;
    if (event?.continue === true || ctx?.hasPendingMessages?.()) return undefined;
    const content = event?.message?.content;
    const reply = typeof content === "string" ? content : (Array.isArray(content) ? content : [])
      .filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n");
    let transcript = "";
    try { transcript = String(ctx.sessionManager.getSessionFile() ?? ""); }
    catch { /* a session without a file */ }
    const outputs = await runEventHooks(eventName, ctx, {
      matchOn: agent, options, signal: ctx?.signal,
      fields: {
        stop_hook_active: active, last_assistant_message: reply.trim(),
        ...(agent ? { agent_transcript_path: transcript } : {}),
      },
    });
    const reasons = reasonsOf(outputs);
    const feedback = [
      ...(reasons.length ? ["Stop hook reported a problem:\n" + reasons.join("\n")] : []),
      ...contextOf(eventName, outputs),
    ];
    if (!feedback.length || ctx?.signal?.aborted || outputs.some((output) => output.endTurn)) {
      reset();
      return undefined;
    }
    if (continued >= STOP_CONTINUATION_CAP || options.stepCap?.atCap()) {
      warn(ctx, `${continued >= STOP_CONTINUATION_CAP
        ? `Stop hooks continued this turn ${STOP_CONTINUATION_CAP} times in a row`
        : "The agent has used all its steps"}; it ends although a hook asks for more. ${feedback.join("\n")}`);
      reset();
      return undefined;
    }
    active = true;
    continued += 1;
    return {
      entries: [...(event?.entries ?? []), {
        type: "custom_message", customType: STOP_TYPE, content: feedback.join("\n\n"), display: false,
      }],
      continue: true,
    };
  });
}
