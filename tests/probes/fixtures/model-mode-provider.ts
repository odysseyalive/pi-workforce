/**
 * Live model-mode test fixture: deterministic radius Opus/Sonnet and parent scripted models.
 * No network, no real credentials; isolated temp HOME/PI_CODING_AGENT_DIR only.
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

function trace(kind: string, data: Record<string, unknown>): void {
  const file = process.env.PWF_MODEL_MODE_TRACE;
  if (!file) return;
  appendFileSync(file, JSON.stringify({ kind, ...data }) + "\n");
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
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

function stream(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const output = makeOutput(model);
  const messages = context.messages as any[];
  const last = messages[messages.length - 1];
  const lastText = textOf(last);
  const allText = messages.map(textOf).join("\n");
  trace("request", {
    model: `${model.provider}/${model.id}`,
    thinking: options?.reasoning ?? "off",
    systemPrompt: getCurrentSystemPrompt(context.messages),
    tools: getCurrentTools(context.messages).map((tool) => tool.name),
  });
  (async () => {
    try {
      out.push({ type: "start", partial: output });
      const emitText = (text: string) => {
        output.content.push({ type: "text", text: "" });
        const contentIndex = output.content.length - 1;
        out.push({ type: "text_start", contentIndex, partial: output });
        (output.content[contentIndex] as any).text = text;
        out.push({ type: "text_delta", contentIndex, delta: text, partial: output });
        out.push({ type: "text_end", contentIndex, content: text, partial: output });
        output.stopReason = "stop";
        output.usage.output = Math.ceil(text.length / 4);
        output.usage.totalTokens = output.usage.output;
        out.push({ type: "done", reason: "stop", message: output });
        out.end();
      };
      const emitTool = (name: string, args: Record<string, unknown>) => {
        const id = `mm_call_${Date.now()}`;
        const toolCall: any = { type: "toolCall", id, name, arguments: args };
        const contentIndex = output.content.length;
        output.content.push(toolCall);
        const serialized = JSON.stringify(args);
        out.push({ type: "toolcall_start", contentIndex, partial: output });
        out.push({ type: "toolcall_delta", contentIndex, delta: serialized, partial: output });
        out.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
        output.stopReason = "toolUse";
        output.usage.output = Math.ceil(serialized.length / 4);
        output.usage.totalTokens = output.usage.output;
        out.push({ type: "done", reason: "toolUse", message: output });
        out.end();
      };
      const subagentCalls = messages.reduce((count: number, message: any) => {
        if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return count;
        return count + message.content.filter((part: any) => part?.type === "toolCall" && part?.name === "subagent").length;
      }, 0);
      if (last?.role === "user" && lastText.includes("MM_TOOL_STATUS")) {
        emitTool("model_mode", { action: "status" });
        return;
      }
      if (last?.role === "user" && lastText.includes("MM_TOOL_SINGLE")) {
        emitTool("model_mode", { action: "single", scope: "project" });
        return;
      }
      if (last?.role === "user" && lastText.includes("MM_JOB")) {
        emitTool("subagent", { agent: "worker", prompt: "MM_CHILD worker", description: "live worker child" });
        return;
      }
      if (allText.includes("MM_JOB") && last?.role !== "user") {
        if (subagentCalls === 1) {
          emitTool("subagent", { agent: "advisor", prompt: "MM_CHILD advisor", description: "live advisor child" });
          return;
        }
        if (subagentCalls >= 2) {
          emitText("ACK");
          return;
        }
      }
      if (last?.role === "user" && lastText.includes("MM_CHILD")) {
        emitText(`MM_CHILD_OK model=${model.provider}/${model.id} thinking=${options?.reasoning ?? "off"}`);
        return;
      }
      if (last?.role === "toolResult" || last?.role === "custom") {
        emitText("ACK");
        return;
      }
      if (allText.includes("MM_CHILD")) {
        emitText(`MM_CHILD_OK model=${model.provider}/${model.id} thinking=${options?.reasoning ?? "off"}`);
        return;
      }
      emitText(`UNSCRIPTED:${lastText}`);
    } catch (error) {
      output.stopReason = "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      out.push({ type: "error", reason: "error", error: output });
      out.end();
    }
  })();
  return out;
}

function definition(id: string) {
  return {
    id,
    name: `PWF model-mode fixture ${id}`,
    reasoning: true,
    input: ["text"] as ("text")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 4096,
    thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerProvider("anthropic", {
    name: "PWF model-mode anthropic fixture",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "not-a-credential",
    api: "pwf-model-mode",
    models: [definition("claude-opus-5-6"), definition("claude-sonnet-5-6"), definition("claude-fable-5-2")],
    streamSimple: stream,
  });
  pi.registerProvider("radius", {
    name: "PWF model-mode radius fixture",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "not-a-credential",
    api: "pwf-model-mode",
    models: [definition("claude-opus-5-6"), definition("claude-sonnet-5-6")],
    streamSimple: stream,
  });
  pi.registerProvider("pwf-scripted", {
    name: "PWF model-mode parent fixture",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "not-a-credential",
    api: "pwf-model-mode",
    models: [definition("scripted-a"), definition("scripted-b")],
    streamSimple: stream,
  });
}
