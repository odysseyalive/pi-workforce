/** Probe-only extension. Hooks are fixtures, not Workforce gates or runtime code. */
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

function trace(kind: string, data: Record<string, unknown> = {}): void {
  const file = process.env.PWF_PROBE_TRACE;
  if (!file) throw new Error("PWF_PROBE_TRACE is required");
  appendFileSync(file, JSON.stringify({ source: "extension", kind, ...data }) + "\n");
}

function assistantText(message: any): string {
  if (!Array.isArray(message?.content)) return "";
  return message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
}

function isFinalAssistantAnswer(message: any): boolean {
  if (!message || message.role !== "assistant") return false;
  const content = Array.isArray(message.content) ? message.content : [];
  if (content.some((part: any) => part && (part.type === "toolCall" || part.type === "tool_use"))) return false;
  if (["toolUse", "aborted", "error"].includes(message.stopReason)) return false;
  return assistantText(message).trim().length > 0;
}

function resultText(content: any): string {
  if (!Array.isArray(content)) return "";
  return content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
}

async function spawnChild(): Promise<Record<string, unknown>> {
  const kind = process.env.PWF_SPAWN_KIND ?? "P06";
  const artifacts = process.env.PWF_PROBE_ARTIFACTS!;
  const stdoutPath = join(artifacts, `child-${kind}.jsonl`);
  const stderrPath = join(artifacts, `child-${kind}.stderr`);
  const stdoutFd = openSync(stdoutPath, "w");
  const stderrFd = openSync(stderrPath, "w");
  const prompt = kind === "P07" ? "P07_CHILD"
    : kind === "P12CAP1" ? "P12_CAP_ONE_CHILD"
    : kind === "P12CAP2" ? "P12_CAP_TWO_CHILD"
    : kind.startsWith("P12") ? "P12_CHILD" : "P06_CHILD";
  const args = [
    "--mode", "json",
    "--agent-dir", process.env.PI_CODING_AGENT_DIR!,
    "--session-dir", process.env.PI_CODING_AGENT_SESSION_DIR!,
    "--session-id", `pwf-child-${kind.toLowerCase()}`,
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-mcp",
    "--offline", "--model", process.env.PWF_EXPECT_CHILD_MODEL!, "--thinking", process.env.PWF_EXPECT_CHILD_THINKING!,
    "--tools", "read",
    "-e", process.env.PWF_PROVIDER_EXTENSION!, "-e", process.env.PWF_CAPABILITY_EXTENSION!,
    prompt,
  ];
  trace("child_spawn", { childProbe: kind, args, cwd: process.env.PWF_CHILD_CWD });
  const env = {
    ...process.env,
    PI_WORKFORCE_CHILD: "probe",
    PI_WORKFORCE_DEPTH: "1",
    PI_WORKFORCE_PARENT: process.env.PWF_PARENT_SESSION_ID ?? "unknown",
  };
  const outcome = await new Promise<{ code: number | null; signal: string | null; error?: string }>((resolve) => {
    const child = spawn("pi", args, {
      cwd: process.env.PWF_CHILD_CWD,
      env,
      shell: false,
      stdio: ["ignore", stdoutFd, stderrFd],
    });
    child.on("error", (error) => resolve({ code: null, signal: null, error: error.message }));
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  closeSync(stdoutFd);
  closeSync(stderrFd);

  const events = readFileSync(stdoutPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const header = events.find((event) => event.type === "session");
  const assistants = events.filter((event) => event.type === "message_end" && event.message?.role === "assistant");
  const finalText = assistants.length ? assistantText(assistants[assistants.length - 1].message) : "";
  const summary = { childProbe: kind, ...outcome, childSessionId: header?.id, finalText, eventCount: events.length };
  trace("child_complete", summary);
  return summary;
}

export default function (pi: ExtensionAPI) {
  const nested = Boolean(process.env.PI_WORKFORCE_CHILD);
  let p02Count = 0;
  let turnContinued = false;
  let settleContinued = false;
  let stepMode = false;
  let stepCount = 0;
  let childContinued = false;
  const probeCap = Number(process.env.PWF_PROBE_STEP_CAP || 0);
  let capTurns = 0;
  let capHit = false;

  if (probeCap > 0 && nested) {
    pi.on("turn_end", async (event, ctx) => {
      capTurns += 1;
      trace("step_count", { count: capTurns, cap: probeCap });
      if (capTurns >= probeCap) {
        capHit = true;
        const final = isFinalAssistantAnswer(event.message);
        trace("step_cap", { count: capTurns, cap: probeCap, final });
        if (!final) {
          trace("step_abort", { count: capTurns });
          await ctx.abort();
        }
      }
    });
  }

  pi.registerMessageRenderer("pwf-probe-message", (message) => new Text(`PWF RENDERER: ${message.content}`, 0, 0));
  pi.registerEntryRenderer("pwf-probe-entry", (entry) => new Text(`PWF ENTRY: ${JSON.stringify(entry.data)}`, 0, 0));

  pi.on("session_start", async (_event, ctx) => {
    trace("session_start", {
      nested,
      depth: process.env.PI_WORKFORCE_DEPTH ?? null,
      role: process.env.PI_WORKFORCE_CHILD ?? null,
      parent: process.env.PI_WORKFORCE_PARENT ?? null,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      thinking: ctx.thinkingLevel,
      home: process.env.HOME,
      agentDir: process.env.PI_CODING_AGENT_DIR,
      sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR,
    });
  });

  pi.on("input", async (event) => {
    trace("input", {
      text: event.text,
      eventSource: event.source,
      streamingBehavior: event.streamingBehavior ?? null,
      imageCount: event.images?.length ?? 0,
    });
    if (!nested && event.text.includes("P01_RAW_PEER")) {
      return { action: "transform", text: `P01_TRANSFORMED ${event.text}` };
    }
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (nested) {
      trace("nested_before_agent_start_skipped", { messageType: event.messageType });
      return;
    }
    trace("before_agent_start", {
      messageType: event.messageType,
      prompt: event.messageType === "user" ? event.prompt : null,
      customMessage: event.messageType === "custom" ? event.message : null,
      sectionKeys: Object.keys(event.systemPromptOptions.sections ?? {}),
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      thinking: ctx.thinkingLevel,
    });
    if (event.messageType === "user" && event.prompt.includes("P02_")) {
      p02Count += 1;
      event.systemPromptOptions.sections["pwf-probe"] = `P02_SECTION_${p02Count}`;
      pi.appendEntry("pwf-probe-entry", { token: "P02_STATE_ONLY", count: p02Count });
      return {
        message: {
          customType: "pwf-probe-message",
          content: `P02_CONTEXT_MESSAGE_${p02Count}`,
          display: true,
        },
      };
    }
    if (event.messageType === "user" && event.prompt.includes("P08_STEPS")) stepMode = true;
  });

  pi.on("tool_call", async (event) => {
    trace("tool_call", { toolName: event.toolName, toolCallId: event.toolCallId, input: event.input });
    if (nested || event.toolName !== "bash") return;
    const input = event.input as { command?: string; timeout?: number };
    if (input.command === "printf ORIGINAL") {
      input.command = "printf MUTATED";
      trace("tool_mutated", { input: event.input });
    }
    if (input.command?.includes("BLOCKED_SHOULD_NOT_RUN")) {
      trace("tool_blocked", { reason: "P04_PROBE_BLOCK" });
      return { block: true, reason: "P04_PROBE_BLOCK" };
    }
    if (input.command === "printf HOLD_OK") {
      const started = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 150));
      trace("tool_held", { elapsedMs: Date.now() - started });
    }
  });

  pi.on("tool_result", async (event) => {
    trace("tool_result", {
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      input: event.input,
      content: event.content,
      isError: event.isError,
    });
    if (nested || event.toolName !== "bash") return;
    const input = event.input as { command?: string };
    if (input.command === "printf MUTATED" || input.command === "printf HOLD_OK") {
      const original = resultText(event.content);
      return { content: [{ type: "text", text: `${original}\nRESULT_PATCH` }] };
    }
  });

  pi.on("turn_end", async (event, ctx) => {
    const text = assistantText(event.message);
    trace("turn_end", {
      turnIndex: event.turnIndex,
      outcome: event.outcome,
      text,
      toolResultCount: event.toolResults.length,
      entryCount: event.entries.length,
      proposedContinue: event.continue,
    });
    if (nested) {
      if (process.env.PWF_PROBE_CHILD_CONTINUE === "1" && !childContinued && text === "P12_CHILD_FIRST") {
        if (capHit) {
          trace("continuation_suppressed_cap", { count: capTurns });
          return;
        }
        childContinued = true;
        return {
          entries: [...event.entries, {
            type: "custom_message",
            customType: "pwf-child-continuation",
            content: "P12_CHILD_CONTINUATION",
            display: false,
          }],
          continue: true,
        };
      }
      return;
    }
    if (stepMode) {
      stepCount += 1;
      trace("step_count", { count: stepCount });
      if (stepCount >= 3) {
        stepMode = false;
        trace("step_abort", { count: stepCount });
        await ctx.abort();
      }
      return;
    }
    if (!turnContinued && text === "P05_TURN_FIRST") {
      turnContinued = true;
      return {
        entries: [...event.entries, {
          type: "custom_message",
          customType: "pwf-turn-continuation",
          content: "P05_TURN_CONTINUATION",
          display: false,
        }],
        continue: true,
      };
    }
  });

  pi.on("agent_before_settle", async (event) => {
    trace("agent_before_settle", { entryCount: event.entries.length, proposedContinue: event.continue, context: event.context });
    if (nested || settleContinued) return;
    if (!JSON.stringify(event.context ?? {}).includes("P05_SETTLE_FIRST")) return;
    settleContinued = true;
    return {
      entries: [...event.entries, {
        type: "custom_message",
        customType: "pwf-settle-continuation",
        content: "P05_SETTLE_CONTINUATION",
        display: false,
      }],
      continue: true,
    };
  });

  pi.on("agent_settled", async (event) => {
    trace("agent_settled", { aborted: event.aborted });
  });

  if (!nested) {
    pi.registerTool({
      name: "probe_spawn",
      label: "Phase 0 child probe",
      description: "Spawn one deterministic Pi child for Phase 0 measurement",
      parameters: Type.Object({}),
      async execute(_id, _params, _signal, _onUpdate, ctx) {
        process.env.PWF_EXPECT_CHILD_MODEL = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
        process.env.PWF_EXPECT_CHILD_THINKING = ctx.thinkingLevel;
        process.env.PWF_PARENT_SESSION_ID = ctx.sessionManager.getSessionId();
        const summary = await spawnChild();
        return { content: [{ type: "text", text: JSON.stringify(summary) }], details: summary };
      },
    });
  }

  pi.registerTool({
    name: "probe_ui",
    label: "Phase 0 UI probe",
    description: "Exercise extension display delivery for Phase 0 measurement",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      trace("ui_probe", { mode: ctx.mode, hasUI: ctx.hasUI });
      ctx.ui.setStatus("pwf-probe", "P03_STATUS");
      ctx.ui.setWidget("pwf-probe", ["P03_WIDGET_ONE", "P03_WIDGET_TWO"]);
      ctx.ui.notify("P03_NOTIFY", "info");
      pi.appendEntry("pwf-probe-entry", { token: "P03_ENTRY_ONLY" });
      pi.sendMessage({ customType: "pwf-probe-message", content: "P03_MODEL_MESSAGE", display: true }, { triggerTurn: false });
      return {
        content: [{ type: "text", text: `UI_PROBE mode=${ctx.mode} hasUI=${ctx.hasUI}` }],
        details: { mode: ctx.mode, hasUI: ctx.hasUI },
      };
    },
  });

  pi.registerTool({
    name: "probe_question",
    label: "Phase 0 question probe",
    description: "Exercise select, input, and custom UI for Phase 0 measurement",
    parameters: Type.Object({}),
    executionMode: "sequential",
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      if (!ctx.hasUI) {
        trace("question_unavailable", { mode: ctx.mode, hasUI: ctx.hasUI });
        return {
          content: [{ type: "text", text: `QUESTION_UNAVAILABLE mode=${ctx.mode}` }],
          details: { status: "UNAVAILABLE", mode: ctx.mode },
          isError: true,
        };
      }
      const selected = await ctx.ui.select("P10_SELECT", ["Alpha", "Beta"]);
      const input = await ctx.ui.input("P10_INPUT", "fixture");
      const custom = await ctx.ui.custom((_tui, _theme, _keys, done) => ({
        render: () => ["P10_CUSTOM"],
        handleInput: () => done("custom"),
        invalidate: () => undefined,
      }));
      const details = { status: "OK", mode: ctx.mode, selected, input, custom: custom ?? null };
      trace("question_result", details);
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });
}
