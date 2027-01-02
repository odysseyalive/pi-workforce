/**
 * Scripted provider for the report-check shutdown test (no network, no credentials).
 * Main starts a worker; the worker edits x.ts and hands in a report; the report-check
 * juror records its request and waits so the test can end the main Pi process while
 * the juror reads.
 */
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";

export const WORKER_REPORT = "SHUTDOWN_WORKER_REPORT: changed x.ts and handed in the finished report.";

function trace(kind: string, data: Record<string, unknown>): void {
  const file = process.env.PWF_PROBE_TRACE;
  if (!file) return;
  appendFileSync(file, JSON.stringify({
    kind, pid: process.pid,
    child: process.env.PI_WORKFORCE_CHILD ?? null,
    juror: process.env.PI_WORKFORCE_JUROR === "1",
    ...data,
  }) + "\n");
}

function textOf(message: any): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part: any) => {
      if (part?.type === "text") return String(part.text ?? "");
      if (part?.type === "toolCall") return `<toolCall ${part.name}>`;
      return "";
    }).join("\n");
  }
  return "";
}

function makeOutput(model: Model<any>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

function scriptedStream(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output = makeOutput(model);
  const messages = (context.messages ?? []) as any[];
  const allText = messages.map(textOf).join("\n");
  const isJuror = process.env.PI_WORKFORCE_JUROR === "1" || process.env.PI_WORKFORCE_CHILD === "juror";
  const isWorker = process.env.PI_WORKFORCE_CHILD === "worker";

  (async () => {
    try {
      trace("request", {
        role: isJuror ? "juror" : isWorker ? "worker" : "parent",
        lastText: textOf(messages[messages.length - 1]).slice(0, 400),
      });
      stream.push({ type: "start", partial: output });
      const emitText = (text: string, stopReason: "stop" | "toolUse" = "stop") => {
        output.content.push({ type: "text", text });
        const contentIndex = output.content.length - 1;
        stream.push({ type: "text_start", contentIndex, partial: output });
        stream.push({ type: "text_delta", contentIndex, delta: text, partial: output });
        stream.push({ type: "text_end", contentIndex, content: text, partial: output });
        output.stopReason = stopReason;
        stream.push({ type: "done", reason: stopReason, message: output });
        stream.end();
      };
      const emitTool = (name: string, args: Record<string, unknown>) => {
        const id = `pwf_shutdown_call_${process.pid}`;
        const toolCall: any = { type: "toolCall", id, name, arguments: args };
        output.content.push(toolCall);
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: output });
        stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(args), partial: output });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output });
        output.stopReason = "toolUse";
        stream.push({ type: "done", reason: "toolUse", message: output });
        stream.end();
      };

      if (isJuror) {
        trace("juror_wait", {});
        const stop = () => {
          output.stopReason = "aborted";
          stream.push({ type: "error", reason: "aborted", error: output });
          stream.end();
        };
        const timer = setTimeout(() => {
          if (output.stopReason === "pending") emitText(JSON.stringify({ ok: true, reason: "checked" }));
        }, 8000);
        if (options?.signal?.aborted) {
          clearTimeout(timer);
          stop();
        } else {
          options?.signal?.addEventListener("abort", () => { clearTimeout(timer); stop(); }, { once: true });
        }
        return;
      }

      if (isWorker) {
        const worked = messages.some((message) => message?.role === "toolResult");
        if (!worked) {
          emitTool("bash", { command: "printf 'changed by shutdown worker\\n' > x.ts", description: "Edit x.ts" });
        } else {
          emitText(WORKER_REPORT);
        }
        return;
      }

      if (allText.includes("SHUTDOWN_RUN") && !messages.some((message) => textOf(message).includes("<toolCall subagent>"))) {
        emitTool("subagent", {
          agent: "worker",
          prompt: "WORKER_TASK_SHUTDOWN Change x.ts and hand in the finished report.",
          description: "Report check shutdown",
        });
      } else {
        emitText("PARENT_ACK");
      }
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}

const definition = (id: string) => ({
  id,
  name: `PWF report-check shutdown fixture ${id}`,
  reasoning: true,
  input: ["text"] as ("text")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 131072,
  maxTokens: 4096,
  thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
});

export default function (pi: ExtensionAPI) {
  pi.on("session_start", () => { trace("session_start", {}); });
  pi.registerProvider("pwf-shutdown", {
    name: "PWF report-check shutdown fixture",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "not-a-credential",
    api: "pwf-shutdown",
    models: [definition("scripted-shutdown")],
    streamSimple: scriptedStream,
  });
}
