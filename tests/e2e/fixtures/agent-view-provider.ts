/**
 * Deterministic local provider for the Part 2 item 13 live tmux test.
 * No network or credentials. Main scripts subagent spawns and slow output;
 * children script busy tool turns, steered reports, resume answers, and long
 * running work for stop-all. Trace records go to PWF_AGENTVIEW_TRACE when set.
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

let requestNumber = 0;

function argValue(flag: string): string {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? String(process.argv[index + 1] ?? "") : "";
}

const SESSION_ID = argValue("--session-id");
const MODE = argValue("--mode");
const IS_CHILD = Boolean(process.env.PI_WORKFORCE_CHILD) || Number(process.env.PI_WORKFORCE_DEPTH ?? "0") > 0;

function trace(kind: string, data: Record<string, unknown>): void {
  const file = process.env.PWF_AGENTVIEW_TRACE;
  if (!file) return;
  appendFileSync(file, JSON.stringify({
    source: "agent-view-provider",
    kind,
    pid: process.pid,
    child: IS_CHILD,
    sessionId: SESSION_ID,
    mode: MODE,
    depth: process.env.PI_WORKFORCE_DEPTH ?? "0",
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
  if (message.role === "custom") return String(message.content ?? "");
  return "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function setUsage(output: AssistantMessage, totalTokens: number, inputTokens?: number): void {
  const total = Math.max(0, Math.floor(totalTokens));
  const input = inputTokens === undefined ? Math.max(0, total - 500) : Math.max(0, Math.floor(inputTokens));
  output.usage.input = input;
  output.usage.output = Math.max(0, total - input);
  output.usage.totalTokens = total;
}

function countToolCalls(messages: any[], name: string): number {
  let count = 0;
  for (const message of messages) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type === "toolCall" && part.name === name) count += 1;
    }
  }
  return count;
}

function childSleepMs(): number {
  const raw = Number(process.env.PWF_AV_CHILD_DELAY_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? Math.min(30000, Math.floor(raw)) : 4000;
}

function scriptedStream(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output = makeOutput(model);
  const thisRequest = ++requestNumber;

  (async () => {
    try {
      const messages = (context.messages ?? []) as any[];
      const last = messages[messages.length - 1];
      const lastText = textOf(last);
      const allText = messages.map(textOf).join("\n");
      const lastRole = String(last?.role ?? "");
      const lastTool = String(last?.toolName ?? "");
      const userTexts = messages.filter((message) => message?.role === "user").map(textOf);
      const latestUser = userTexts.length ? userTexts[userTexts.length - 1] : "";
      trace("request", {
        request: thisRequest,
        model: `${model.provider}/${model.id}`,
        thinking: options?.reasoning ?? "off",
        lastRole,
        lastTool,
        lastText: lastText.slice(0, 4000),
        latestUser: latestUser.slice(0, 4000),
        allText: allText.slice(0, 60000),
        userTexts: userTexts.map((text) => text.slice(0, 4000)),
        subagentCalls: countToolCalls(messages, "subagent"),
        messages: messages.map((message) => ({
          role: message?.role ?? "",
          toolName: message?.toolName ?? "",
          text: textOf(message).slice(0, 20000),
        })),
      });

      stream.push({ type: "start", partial: output });

      const emitText = async (text: string, totalTokens = 0) => {
        output.content.push({ type: "text", text: "" });
        const contentIndex = output.content.length - 1;
        stream.push({ type: "text_start", contentIndex, partial: output });
        if (totalTokens > 0) setUsage(output, totalTokens);
        (output.content[contentIndex] as any).text = text;
        stream.push({ type: "text_delta", contentIndex, delta: text, partial: output });
        stream.push({ type: "text_end", contentIndex, content: text, partial: output });
        output.stopReason = "stop";
        if (totalTokens > 0) setUsage(output, totalTokens);
        else {
          output.usage.output = Math.ceil(text.length / 4);
          output.usage.totalTokens = output.usage.output;
        }
        stream.push({ type: "done", reason: "stop", message: output });
        stream.end();
      };

      const emitChunks = async (chunks: string[], delayMs: number, totalTokens = 0) => {
        output.content.push({ type: "text", text: "" });
        const contentIndex = output.content.length - 1;
        stream.push({ type: "text_start", contentIndex, partial: output });
        let full = "";
        if (totalTokens > 0) setUsage(output, totalTokens);
        for (const chunk of chunks) {
          if (delayMs > 0) await sleep(delayMs);
          full += chunk;
          (output.content[contentIndex] as any).text = full;
          stream.push({ type: "text_delta", contentIndex, delta: chunk, partial: output });
        }
        stream.push({ type: "text_end", contentIndex, content: full, partial: output });
        output.stopReason = "stop";
        if (totalTokens > 0) setUsage(output, totalTokens);
        else {
          output.usage.output = Math.ceil(full.length / 4);
          output.usage.totalTokens = output.usage.output;
        }
        stream.push({ type: "done", reason: "stop", message: output });
        stream.end();
      };

      const emitTool = (name: string, args: Record<string, unknown>, totalTokens = 0) => {
        const id = `av_call_${process.pid}_${thisRequest}`;
        const contentIndex = output.content.length;
        const toolCall: any = { type: "toolCall", id, name, arguments: args };
        output.content.push(toolCall);
        const serialized = JSON.stringify(args);
        stream.push({ type: "toolcall_start", contentIndex, partial: output });
        stream.push({ type: "toolcall_delta", contentIndex, delta: serialized, partial: output });
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
        output.stopReason = "toolUse";
        if (totalTokens > 0) setUsage(output, totalTokens);
        else {
          output.usage.output = Math.ceil(serialized.length / 4);
          output.usage.totalTokens = output.usage.output;
        }
        stream.push({ type: "done", reason: "toolUse", message: output });
        stream.end();
      };

      if (IS_CHILD) {
        const busyMarker = "AV_CHILD_BUSY";
        const longMarker = "AV_CHILD_LONG";
        const resumedMarker = "SECOND_QUESTION";

        if (latestUser.includes(resumedMarker)) {
          await emitText("CHILD_RESUMED_ANSWER: SECOND_QUESTION acknowledged.", 900);
          return;
        }
        if (/^\//.test(latestUser.trim())) {
          await emitText("CHILD_UNEXPECTED_SLASH: " + latestUser.trim(), 100);
          return;
        }
        if (lastRole === "user" && latestUser.includes(busyMarker)) {
          emitTool("bash", {
            command: `printf 'CHILD_TOOL_ACTIVE\\n'; sleep ${(childSleepMs() / 1000).toFixed(3)}; printf 'CHILD_TOOL_DONE\\n'`,
            timeout: 30,
          }, 125300);
          return;
        }
        if (lastRole === "user" && latestUser.includes(longMarker)) {
          emitTool("bash", {
            command: "printf 'CHILD_LONG_ACTIVE\\n'; sleep 60; printf 'CHILD_LONG_DONE\\n'",
            timeout: 120,
          }, 5000);
          return;
        }
        const hasBanana = userTexts.some((text) => text.includes("BANANA"));
        if (hasBanana) {
          await emitText("CHILD_REPORT: task complete. Included the word BANANA in the report.", 175300);
          return;
        }
        if (lastRole === "toolResult" || lastTool === "bash") {
          await emitText("CHILD_REPORT: task complete. No extra user message arrived.", 150000);
          return;
        }
        await emitText("CHILD_UNSCRIPTED: " + latestUser.slice(0, 120), 10);
        return;
      }

      // Main session scripting.
      const isSubagentResult = (text: string): boolean =>
        text.startsWith("Subagent ") ||
        (text.startsWith("User messages to the agent:") && text.includes("Subagent "));
      if (lastRole === "user" && isSubagentResult(latestUser)) {
        const banana = allText.includes("also write the word BANANA in your report") || allText.includes("Included the word BANANA in the report.");
        const note = allText.includes("The user opened this agent's view and typed these messages to it.");
        await emitText(`MAIN_RESULT_NOTED: BANANA=${banana ? "yes" : "no"} USER_NOTE=${note ? "yes" : "no"}`, 800);
        return;
      }
      if ((lastRole === "custom" || lastRole === "custom_message") &&
        (lastText.includes("Subagent ") || isSubagentResult(latestUser))) {
        const banana = allText.includes("also write the word BANANA in your report") || allText.includes("Included the word BANANA in the report.");
        const note = allText.includes("The user opened this agent's view and typed these messages to it.");
        await emitText(`MAIN_RESULT_NOTED: BANANA=${banana ? "yes" : "no"} USER_NOTE=${note ? "yes" : "no"}`, 800);
        return;
      }
      if (latestUser.includes("AV_BANANA_START")) {
        if (countToolCalls(messages, "subagent") === 0 && lastRole === "user") {
          emitTool("subagent", {
            agent: "coder",
            prompt: "AV_CHILD_BUSY",
            description: "Write the agent view report",
          }, 400);
          return;
        }
        if (lastRole === "toolResult" && lastTool === "subagent") {
          await emitText("MAIN_DISPATCHED: coder agent is running.", 500);
          return;
        }
        await emitText("MAIN_BANANA_ALREADY_STARTED", 10);
        return;
      }
      if (latestUser.includes("AV_SENTINEL_START")) {
        if (countToolCalls(messages, "subagent") === 0 && lastRole === "user") {
          emitTool("subagent", {
            agent: "coder",
            prompt: "AV_CHILD_BUSY",
            description: "Inspect and report on the agent view layout",
          }, 400);
          return;
        }
        if (lastRole === "toolResult" && lastTool === "subagent") {
          const chunks = Array.from({ length: 40 }, (_, index) =>
            `MAIN_LIVE_${String(index).padStart(2, "0")}\n`);
          chunks.push("MAIN_OUTPUT_DONE\n");
          await emitChunks(chunks, 150, 1800);
          return;
        }
        await emitText("SENTINEL_STARTED", 10);
        return;
      }
      if (latestUser.includes("AV_STOP_START")) {
        const calls = countToolCalls(messages, "subagent");
        if (calls === 0 && lastRole === "user") {
          emitTool("subagent", {
            agent: "coder",
            prompt: "AV_CHILD_LONG",
            description: "Long running agent one",
          }, 400);
          return;
        }
        if (lastRole === "toolResult" && lastTool === "subagent" && calls === 1) {
          emitTool("subagent", {
            agent: "tester",
            prompt: "AV_CHILD_LONG",
            description: "Long running agent two",
          }, 500);
          return;
        }
        if (lastRole === "toolResult" && lastTool === "subagent" && calls >= 2) {
          await emitText("TWO_AGENTS_RUNNING", 600);
          return;
        }
        await emitText("STOP_START_PROGRESS", 10);
        return;
      }
      if (latestUser.includes("AV_MAIN_CHECK")) {
        const banana = allText.includes("also write the word BANANA in your report") || allText.includes("Included the word BANANA in the report.");
        const note = allText.includes("The user opened this agent's view and typed these messages to it.");
        await emitText(`MAIN_CHECK: BANANA=${banana ? "yes" : "no"} USER_NOTE=${note ? "yes" : "no"}`, 900);
        return;
      }
      await emitText(`MAIN_UNSCRIPTED: ${latestUser.slice(0, 120)}`, 10);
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
  name: `PWF agent-view fixture ${id}`,
  reasoning: true,
  input: ["text"] as ("text")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 131072,
  maxTokens: 4096,
  thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
});

export default function (pi: ExtensionAPI) {
  trace("load", { argv: process.argv });
  pi.registerProvider("pwf-agentview", {
    name: "PWF deterministic agent-view fixture",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "not-a-credential",
    api: "pwf-agentview",
    models: [definition("scripted-a")],
    streamSimple: scriptedStream,
  });
}
