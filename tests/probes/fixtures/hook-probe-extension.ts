/** H1 probe-only extension. Measurement fixture only; not Workforce hook runtime code. */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function trace(kind: string, data: Record<string, unknown> = {}): void {
  const file = process.env.PWF_PROBE_TRACE;
  if (!file) throw new Error("PWF_PROBE_TRACE is required");
  appendFileSync(file, JSON.stringify({
    source: "hook-probe",
    kind,
    tag: process.env.PWF_PROBE_RUN ?? null,
    ...data,
  }) + "\n");
}

function keysOf(value: unknown): string[] {
  return value && typeof value === "object" ? Object.keys(value as object).sort() : [];
}

function assistantText(message: any): string {
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((part: any) => part.type === "text")
    .map((part: any) => part.text)
    .join("\n");
}

function uiMethods(ctx: any): Record<string, string> {
  return {
    confirm: typeof ctx?.ui?.confirm,
    select: typeof ctx?.ui?.select,
    input: typeof ctx?.ui?.input,
    editor: typeof ctx?.ui?.editor,
    notify: typeof ctx?.ui?.notify,
  };
}

export default function (pi: ExtensionAPI): void {
  let turnContinueCount = 0;
  let turnActive = 0;
  let turnMaxActive = 0;
  let settleContinueCount = 0;
  let settleActive = 0;
  let settleMaxActive = 0;

  for (const name of ["PostCompact", "post_compact", "session_after_compact", "compact_end"]) {
    try {
      (pi as any).on(name, async (event: any) => {
        trace("post_compact_candidate", { eventName: name, keys: keysOf(event) });
      });
      trace("unknown_event_registered", { eventName: name });
    } catch (error) {
      trace("unknown_event_registration_failed", {
        eventName: name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  pi.on("session_start", async (event, ctx) => {
    const allTools = typeof (pi as any).getAllTools === "function"
      ? ((pi as any).getAllTools() as any[]).map((tool) => tool.name)
      : [];
    trace("session_start", {
      eventKeys: keysOf(event),
      reason: (event as any).reason ?? null,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
      trusted: typeof (ctx as any).isProjectTrusted === "function"
        ? (ctx as any).isProjectTrusted()
        : null,
      isProjectTrustedType: typeof (ctx as any).isProjectTrusted,
      uiMethods: uiMethods(ctx),
      nested: Boolean(process.env.PI_WORKFORCE_CHILD),
      childMarker: process.env.PI_WORKFORCE_CHILD ?? null,
      providerExtensionEnvPresent: Boolean(process.env.PWF_PROVIDER_EXTENSION),
      workforceExtensionEnvPresent: Boolean(process.env.PWF_WORKFORCE_EXTENSION),
      toolNames: allTools,
    });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    trace("session_shutdown", {
      eventKeys: keysOf(event),
      reason: (event as any).reason ?? null,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
    });
  });

  pi.on("project_trust" as any, async (event: any, ctx: any) => {
    trace("project_trust", {
      eventKeys: keysOf(event),
      mode: ctx.mode,
      hasUI: ctx.hasUI,
      uiMethods: uiMethods(ctx),
      ctxKeys: keysOf(ctx),
    });
    const mode = process.env.PWF_PROBE_TRUST ?? "undecided";
    if (mode === "ask") {
      if (typeof ctx.ui?.confirm === "function") {
        try {
          const confirmed = await ctx.ui.confirm("P13 Trust?", "Probe project trust decision");
          trace("project_trust_confirm", { confirmed: Boolean(confirmed), hasUI: ctx.hasUI });
          return confirmed
            ? { trusted: "yes", remember: false }
            : { trusted: "no", remember: false };
        } catch (error) {
          trace("project_trust_confirm_failed", {
            error: error instanceof Error ? error.message : String(error),
            hasUI: ctx.hasUI,
          });
          return { trusted: "undecided" };
        }
      }
      trace("project_trust_no_ui", {});
      return { trusted: "undecided" };
    }
    if (mode === "yes") return { trusted: "yes", remember: false };
    if (mode === "no") return { trusted: "no", remember: false };
    return { trusted: "undecided" };
  });

  pi.on("input", async (event, ctx) => {
    trace("input", {
      eventKeys: keysOf(event),
      text: event.text,
      eventSource: event.source,
      streamingBehavior: event.streamingBehavior ?? null,
      imageCount: event.images?.length ?? 0,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
    });
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    trace("before_agent_start", {
      eventKeys: keysOf(event),
      messageType: event.messageType,
      prompt: event.messageType === "user" ? event.prompt : null,
      customContent: event.messageType === "custom" ? (event.message as any)?.content ?? null : null,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
    });
  });

  pi.on("tool_call", async (event, ctx) => {
    trace("tool_call", {
      eventKeys: keysOf(event),
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      parentToolCallId: (event as any).parentToolCallId ?? null,
      input: event.input,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
    });
  });

  pi.on("tool_result", async (event, ctx) => {
    trace("tool_result", {
      eventKeys: keysOf(event),
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      parentToolCallId: (event as any).parentToolCallId ?? null,
      input: event.input,
      contentText: Array.isArray(event.content)
        ? event.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n")
        : "",
      isError: event.isError,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
    });
  });

  pi.on("turn_end", async (event, ctx) => {
    turnActive += 1;
    turnMaxActive = Math.max(turnMaxActive, turnActive);
    try {
      const text = assistantText(event.message);
      trace("turn_end", {
        eventKeys: keysOf(event),
        turnIndex: (event as any).turnIndex ?? null,
        outcome: (event as any).outcome ?? null,
        text,
        toolResultCount: Array.isArray(event.toolResults) ? event.toolResults.length : null,
        proposedContinue: (event as any).continue ?? null,
        active: turnActive,
        maxActive: turnMaxActive,
        mode: ctx?.mode ?? null,
        hasStopHookActiveField: Object.prototype.hasOwnProperty.call(event as any, "stop_hook_active"),
      });
      const continueMode = process.env.PWF_PROBE_CONTINUE_MODE ?? "";
      const cap = Number(process.env.PWF_PROBE_CONTINUE_CAP || 0);
      if (continueMode === "turn" && cap > 0 && text.startsWith("P13_TURN_")) {
        turnContinueCount += 1;
        trace("continue_decision", {
          boundary: "turn_end",
          count: turnContinueCount,
          cap,
          active: turnActive,
          maxActive: turnMaxActive,
          willContinue: turnContinueCount <= cap,
          stopHookActive: turnContinueCount > 1,
        });
        if (process.env.PWF_PROBE_CONTINUE_DELAY === "1") {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        if (turnContinueCount <= cap) {
          return {
            entries: [
              ...(event as any).entries,
              {
                type: "custom_message",
                customType: "pwf-probe-continue",
                content: `P13_TURN_${turnContinueCount + 1}`,
                display: false,
              },
            ],
            continue: true,
          };
        }
      }
    } finally {
      turnActive -= 1;
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    settleActive += 1;
    settleMaxActive = Math.max(settleMaxActive, settleActive);
    try {
      trace("agent_before_settle", {
        eventKeys: keysOf(event),
        proposedContinue: (event as any).continue ?? null,
        entryCount: Array.isArray((event as any).entries) ? (event as any).entries.length : null,
        contextMentionsSettle: JSON.stringify((event as any).context ?? {}).includes("P13_SETTLE_"),
        active: settleActive,
        maxActive: settleMaxActive,
        mode: ctx?.mode ?? null,
        hasStopHookActiveField: Object.prototype.hasOwnProperty.call(event as any, "stop_hook_active"),
      });
      const continueMode = process.env.PWF_PROBE_CONTINUE_MODE ?? "";
      const cap = Number(process.env.PWF_PROBE_CONTINUE_CAP || 0);
      if (continueMode === "settle" && cap > 0) {
        settleContinueCount += 1;
        trace("continue_decision", {
          boundary: "agent_before_settle",
          count: settleContinueCount,
          cap,
          active: settleActive,
          maxActive: settleMaxActive,
          willContinue: settleContinueCount <= cap,
          stopHookActive: settleContinueCount > 1,
        });
        if (settleContinueCount <= cap) {
          return {
            entries: [
              ...(event as any).entries,
              {
                type: "custom_message",
                customType: "pwf-probe-settle",
                content: `P13_SETTLE_${settleContinueCount + 1}`,
                display: false,
              },
            ],
            continue: true,
          };
        }
      }
    } finally {
      settleActive -= 1;
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    trace("agent_settled", {
      eventKeys: keysOf(event),
      aborted: (event as any).aborted ?? null,
      mode: ctx?.mode ?? null,
    });
  });

  pi.on("session_before_compact", async (event: any, ctx: any) => {
    const preparation = event?.preparation ?? {};
    trace("session_before_compact", {
      eventKeys: keysOf(event),
      reason: event?.reason ?? null,
      willRetry: event?.willRetry ?? null,
      customInstructions: event?.customInstructions ?? null,
      hasSignal: Boolean(event?.signal),
      branchEntryCount: Array.isArray(event?.branchEntries) ? event.branchEntries.length : null,
      preparationKeys: keysOf(preparation),
      tokensBefore: preparation?.tokensBefore ?? null,
      hasFirstKeptEntryId: typeof preparation?.firstKeptEntryId === "string"
        && preparation.firstKeptEntryId.length > 0,
      messagesToSummarizeCount: Array.isArray(preparation?.messagesToSummarize)
        ? preparation.messagesToSummarize.length
        : null,
      mode: ctx?.mode ?? null,
    });
    const mode = process.env.PWF_PROBE_COMPACT ?? "";
    if (mode === "cancel") return { cancel: true };
    if (mode === "custom") {
      return {
        compaction: {
          summary: "P13_CUSTOM_COMPACT_SUMMARY",
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          details: { p13: true },
        },
      };
    }
    return undefined;
  });

  pi.on("session_compact", async (event: any, ctx: any) => {
    const entry = event?.compactionEntry ?? {};
    trace("session_compact", {
      eventKeys: keysOf(event),
      reason: event?.reason ?? null,
      willRetry: event?.willRetry ?? null,
      fromExtension: event?.fromExtension ?? null,
      hasCompactionEntry: Boolean(event?.compactionEntry),
      summary: entry?.summary ?? null,
      mode: ctx?.mode ?? null,
    });
    return { additionalContext: "P13_SESSION_COMPACT_RETURN_IGNORED" };
  });

  pi.on("session_compact_failed", async (event: any, ctx: any) => {
    trace("session_compact_failed", {
      eventKeys: keysOf(event),
      reason: event?.reason ?? null,
      aborted: event?.aborted ?? null,
      willRetry: event?.willRetry ?? null,
      hasErrorMessage: typeof event?.errorMessage === "string" && event.errorMessage.length > 0,
      fromExtension: event?.fromExtension ?? null,
      mode: ctx?.mode ?? null,
    });
  });
}
