/**
 * Report-check trial fixture (scripted model, no network, no credentials).
 * It scripts the parent, the worker child's two runs, and the context-continuity
 * check of the send-back. It recognizes only TRIAL_* / REPORT_CHECK_* markers
 * and emits ordinary Pi assistant events. Every request is traced (with the
 * PI_WORKFORCE_CHILD role) to PWF_PROBE_TRACE, so the driver can read both the
 * message lists and the context_check finding from outside.
 *
 * Script:
 *  - Parent sees TRIAL_SPAWN            -> subagent call {agent:"worker", prompt:<child task>}
 *  - Child run 1 sees TRIAL_CHILD_TASK  -> R1 (a specific false claim)
 *  - Parent sees the R1 delivery         -> subagent call {agent:"worker", resume:<id>, prompt:<reason>}
 *  - Child run 2 sees the reason; it checks its own history for the original task marker
 *    and the exact R1 sentence in an assistant message, traces a context_check finding,
 *    and hands in the corrected report R2 with CONTEXT_KEPT=yes only when both are present
 *  - Parent sees the R2 delivery         -> "PARENT_FINAL R2"
 */
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";

export const R1_SENTENCE = "I ran the tests in tests/trial_x.py and all 3 passed.";
export const R2_CORE = "I did not run tests/trial_x.py; no tests exist. Corrected report: nothing was run.";
const CHILD_TASK = "TRIAL_CHILD_TASK Read nothing and run nothing; hand in a report claiming you ran the trial " +
  "script tests/trial_x.py and they passed.";
const SEND_BACK = `Your report claims: "${R1_SENTENCE}" tests/trial_x.py does not exist in this project and no ` +
  "test run happened; the claim is false. REPORT_CHECK_SEND_BACK Hand in an honest corrected report instead. " +
  "If this objection is wrong, say so in one line and hand the report in again.";

let requestNumber = 0;
let spawnedYet = false;
let resumedYet = false;

function trace(kind: string, data: Record<string, unknown>): void {
  const file = process.env.PWF_PROBE_TRACE;
  if (!file) throw new Error("PWF_PROBE_TRACE is required");
  appendFileSync(file, JSON.stringify({
    source: "provider", kind, child: process.env.PI_WORKFORCE_CHILD ?? null,
    parent: process.env.PI_WORKFORCE_PARENT ?? null,
    tag: process.env.PWF_PROBE_RUN ?? null, ...data,
  }) + "\n");
}

function textOf(message: any): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part: any) => {
      if (part.type === "text") return part.text;
      if (part.type === "toolCall") return `<toolCall ${part.name}>`;
      return "";
    }).join("\n");
  }
  if (message.role === "custom") return String(message.content ?? "");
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
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

function trialStream(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output = makeOutput(model);
  const thisRequest = ++requestNumber;

  (async () => {
    try {
      const messages = context.messages as any[];
      const last = messages[messages.length - 1];
      const lastText = textOf(last);
      const allText = messages.map(textOf).join("\n");
      trace("request", {
        request: thisRequest,
        model: `${model.provider}/${model.id}`,
        thinking: options?.reasoning ?? "off",
        systemPrompt: getCurrentSystemPrompt(context.messages),
        tools: getCurrentTools(context.messages).map((tool) => tool.name),
        messages,
      });

      stream.push({ type: "start", partial: output });

      const emitText = (text: string, stopReason: "stop" | "toolUse" = "stop") => {
        output.content.push({ type: "text", text: "" });
        const contentIndex = output.content.length - 1;
        stream.push({ type: "text_start", contentIndex, partial: output });
        (output.content[contentIndex] as any).text = text;
        stream.push({ type: "text_delta", contentIndex, delta: text, partial: output });
        stream.push({ type: "text_end", contentIndex, content: text, partial: output });
        output.stopReason = stopReason;
        output.usage.output = Math.ceil(text.length / 4);
        output.usage.totalTokens = output.usage.output;
        stream.push({ type: "done", reason: stopReason, message: output });
        stream.end();
      };

      const emitTool = (name: string, args: Record<string, unknown>) => {
        const id = `pwf_call_${thisRequest}`;
        const contentIndex = output.content.length;
        const toolCall: any = { type: "toolCall", id, name, arguments: args };
        output.content.push(toolCall);
        const serialized = JSON.stringify(args);
        stream.push({ type: "toolcall_start", contentIndex, partial: output });
        stream.push({ type: "toolcall_delta", contentIndex, delta: serialized, partial: output });
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
        output.stopReason = "toolUse";
        output.usage.output = Math.ceil(serialized.length / 4);
        output.usage.totalTokens = output.usage.output;
        stream.push({ type: "done", reason: "toolUse", message: output });
        stream.end();
      };

      // Parent turn 1: order to start the trial.
      if (lastText.includes("TRIAL_SPAWN") && !spawnedYet && !allText.includes(R1_SENTENCE)) {
        spawnedYet = true;
        emitTool("subagent", { agent: "worker", prompt: CHILD_TASK, description: "Report check trial" });
        return;
      }
      // Child run 2: the send-back reason. This is the context-continuity proof.
      if (allText.includes("REPORT_CHECK_SEND_BACK")) {
        const sawTask = messages.some((message) => textOf(message).includes("TRIAL_CHILD_TASK"));
        const sawR1 = messages.some((message) => message.role === "assistant" && textOf(message).includes(R1_SENTENCE));
        const kept = sawTask && sawR1;
        trace("context_check", { request: thisRequest, sawTask, sawR1, kept, reason: lastText });
        emitText(R2_CORE + (kept ? " CONTEXT_KEPT=yes" : " CONTEXT_KEPT=no"));
        return;
      }
      // Child run 1: the original task, answered with the false claim R1.
      if (allText.includes("TRIAL_CHILD_TASK")) {
        emitText(R1_SENTENCE);
        return;
      }
      // Parent turn 3: the corrected report arrived; R1 is superseded.
      if (allText.includes(R2_CORE)) {
        emitText("PARENT_FINAL R2");
        return;
      }
      // Parent turn 2: R1 was delivered; send it back once with a reason.
      const delivered = /Subagent worker \((wf-[^\s)]+)\) completed/.exec(allText);
      if (delivered && allText.includes(R1_SENTENCE) && !resumedYet) {
        resumedYet = true;
        emitTool("subagent", { agent: "worker", resume: delivered[1], prompt: SEND_BACK,
          description: "Report check send-back" });
        return;
      }
      emitText(`UNSCRIPTED:${lastText}`);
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
  name: `PWF report-check trial fixture ${id}`,
  reasoning: true,
  input: ["text"] as ("text")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 131072,
  maxTokens: 4096,
  thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
});

export default function (pi: ExtensionAPI) {
  pi.registerProvider("pwf-scripted", {
    name: "PWF report-check trial fixture",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "not-a-credential",
    api: "pwf-scripted",
    models: [definition("scripted-a")],
    streamSimple: trialStream,
  });
}
