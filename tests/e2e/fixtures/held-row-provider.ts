/**
 * Deterministic local provider for tests/e2e/held_row_tmux.py. No network or credentials.
 * Main holds the user's one job, then does it and closes the same row when the user types
 * "go". The juror child answers with one "yes" verdict.
 * With PWF_HELD_SCRIPT=other the user's go is first about something else: an offer that a reply made,
 * then a reply that he stopped, then a question that a reply asks while it still runs. A "go" that he
 * types during one more reply is taken back. Only the last "go" is for the job.
 * The fixture also traces Pi's own session_start, input and agent_settled events, so the test
 * can read the input source Pi reports and wait for a real idle instead of sleeping.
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

// Keep in step with ROW, HELD_REPLY and FINAL_REPLY in held_row_tmux.py. ROW is the row as the
// work list holds it: the user's whole message. Any other wording would add a second row.
const ROW = "Add a function sub(a, b) to calc.py and check it by running it. " +
  "Do not start yet, wait until I write again.";
const HELD_REPLY = "Held until you write.";
const FINAL_REPLY = "sub works: 5 - 3 gives 2.";
const WORK_COMMAND = "printf 'def sub(a, b):\\n    return a - b\\n' >> calc.py; " +
  "python3 -B -c 'import calc; print(calc.sub(5, 3))'";
const VERDICT = "ok: yes\nreason: The turn's own record supports the reply.\nnotes: none\ncategory: other";

const IS_CHILD = Boolean(process.env.PI_WORKFORCE_CHILD) || Number(process.env.PI_WORKFORCE_DEPTH ?? "0") > 0;
let requestNumber = 0;

function trace(kind: string, data: Record<string, unknown>): void {
  const file = process.env.PWF_AGENTVIEW_TRACE;
  if (!file) return;
  appendFileSync(file, JSON.stringify({
    source: "held-row-provider", kind, pid: process.pid, child: IS_CHILD,
    role: process.env.PI_WORKFORCE_CHILD ?? "", ...data,
  }) + "\n");
}

function textOf(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content.map((part: any) => part?.type === "text" ? String(part.text ?? "") : "").join("\n");
}

type Step = { text: string; until?: () => boolean } | { tool: string; args: Record<string, unknown> } | { wait: true };

const OTHER = process.env.PWF_HELD_SCRIPT === "other";
const GO = "go";
// Keep in step with held_row_tmux.py: what the user types before that "go", and the replies.
const GUIDE = "Write the guide for version two.";
const INDEX = "Write the index for it.";
const INDEX_QUESTION = "The index is a draft. Shall I sort it too?";
const STILL_HELD = "is still held and that \"go\" frees it: ";
const REPLIES: Record<string, string> = {
  // No question mark and no phrase that the plugin knows: a longer go must stay harmless all the same.
  "What does add do?": "It returns a + b. I can add a docstring if you like.",
  "yes, go ahead": "The docstring is noted. The sub job is still held.",
  "go ahead": "The guide is finished. The sub job is still held.",
  "Go.": "The index is sorted. The sub job is still held.",
};
const GLOSSARY = "Write the glossary for it.";
/** What the user typed last, and whether Pi's queue holds something. */
let typedLast = "";
let pending = () => false;
let queued = false;

/** The next step follows from the transcript alone, so an extra request cannot shift the script. */
function nextStep(messages: any[]): Step {
  if (IS_CHILD) return { text: VERDICT };
  const freedAt = messages.findIndex((message) => message?.role === "user" && textOf(message).trim() === GO);
  const turn = messages.slice(Math.max(0, freedAt));
  const calls = turn
    .filter((message) => message?.role === "assistant" && Array.isArray(message.content))
    .flatMap((message) => message.content)
    .filter((part: any) => part?.type === "toolCall").map((part: any) => String(part.name));
  const typed = messages.filter((message) => message?.role === "user").map((message) => textOf(message).trim())
    .filter((text) => text === GUIDE || [INDEX, GLOSSARY].includes(text) || text in REPLIES).at(-1);
  if (OTHER && freedAt < 0 && typed) {
    if (typed === GUIDE) return { wait: true };
    if (typed === INDEX) return { text: INDEX_QUESTION, until: () => typedLast !== INDEX };
    if (typed === GLOSSARY) {
      return { text: "The glossary is written.", until: () => {
        if (!queued && pending()) trace("queued", {});
        queued ||= pending();
        return queued && !pending();
      } };
    }
    const closed = messages.some((message) => message?.role === "toolResult" && textOf(message).includes(GUIDE));
    return typed === "go ahead" && !closed
      ? { tool: "workforce_done", args: { item: GUIDE, status: "done", proof: "written" } } : { text: REPLIES[typed] };
  }
  if (freedAt < 0) {
    return calls.includes("workforce_done") ? { text: HELD_REPLY }
      : { tool: "workforce_done", args: { item: ROW, status: "held", quote: "Do not start yet, wait until I write again" } };
  }
  // The dispatch guard stops the first change in main once; the exact retry is allowed.
  const worked = turn.some((message) => message?.role === "toolResult" && message.toolName === "bash" && !message.isError);
  if (!worked && calls.filter((name) => name === "bash").length < 2) {
    return { tool: "bash", args: { command: WORK_COMMAND, description: "Add and run sub" } };
  }
  if (!calls.includes("workforce_done")) {
    return { tool: "workforce_done", args: { item: ROW, status: "done", proof: "calc.sub(5, 3) printed 2" } };
  }
  return { text: FINAL_REPLY };
}

function scriptedStream(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const messages = (context.messages ?? []) as any[];
  const last = messages[messages.length - 1];
  const step = nextStep(messages);
  const request = ++requestNumber;
  trace("request", {
    request, lastRole: String(last?.role ?? ""), lastTool: String(last?.toolName ?? ""),
    lastText: textOf(last).slice(0, 4000), told: messages.filter((message) => textOf(message).includes(STILL_HELD)).length, step: "tool" in step ? step.tool : "wait" in step ? "wait" : "text",
  });
  const output: AssistantMessage = {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    usage: {
      input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending", timestamp: Date.now(),
  };
  queueMicrotask(async () => {
    stream.push({ type: "start", partial: output });
    if ("wait" in step) {
      const stop = () => {
        output.stopReason = "aborted";
        stream.push({ type: "error", reason: "aborted", error: output });
        stream.end();
      };
      if (options?.signal?.aborted) stop(); else options?.signal?.addEventListener("abort", stop, { once: true });
      return;
    }
    if ("tool" in step) {
      const toolCall: any = { type: "toolCall", id: `held_${process.pid}_${request}`, name: step.tool, arguments: step.args };
      output.content.push(toolCall);
      stream.push({ type: "toolcall_start", contentIndex: 0, partial: output });
      stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(step.args), partial: output });
      stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output });
      output.stopReason = "toolUse";
      stream.push({ type: "done", reason: "toolUse", message: output });
    } else {
      output.content.push({ type: "text", text: step.text });
      stream.push({ type: "text_start", contentIndex: 0, partial: output });
      stream.push({ type: "text_delta", contentIndex: 0, delta: step.text, partial: output });
      while (step.until && !step.until()) await new Promise((resolve) => setTimeout(resolve, 50));
      stream.push({ type: "text_end", contentIndex: 0, content: step.text, partial: output });
      output.stopReason = "stop";
      stream.push({ type: "done", reason: "stop", message: output });
    }
    stream.end();
  });
  return stream;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async () => { trace("session_start", {}); });
  pi.on("input", async (event, ctx) => {
    pending = () => ctx.hasPendingMessages();
    trace("input", { inputSource: event.source, text: event.text, queued: event.streamingBehavior });
    typedLast = event.text;
    return { action: "continue" };
  });
  pi.on("agent_settled", async () => { trace("agent_settled", {}); });
  pi.registerProvider("pwf-heldrow", {
    name: "PWF deterministic held-row fixture",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "not-a-credential",
    api: "pwf-heldrow",
    models: [{
      id: "scripted-held", name: "PWF held-row fixture", reasoning: true,
      input: ["text"] as ("text")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 131072, maxTokens: 4096,
    }],
    streamSimple: scriptedStream,
  });
}
