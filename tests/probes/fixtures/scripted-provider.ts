/**
 * Phase 0 deterministic provider fixture. No network or production credentials.
 * It recognizes only PWF probe prompts and emits ordinary Pi assistant events.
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
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

let requestNumber = 0;

function trace(kind: string, data: Record<string, unknown>): void {
  const file = process.env.PWF_PROBE_TRACE;
  if (!file) throw new Error("PWF_PROBE_TRACE is required");
  appendFileSync(file, JSON.stringify({ source: "provider", kind, tag: process.env.PWF_PROBE_RUN ?? null, ...data }) + "\n");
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

function scriptedStream(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output = makeOutput(model);
  const thisRequest = ++requestNumber;

  (async () => {
    try {
      const messages = context.messages as any[];
      const last = messages[messages.length - 1];
      const lastText = textOf(last);
      const allText = messages.map(textOf).join("\n");
      const systemPrompt = getCurrentSystemPrompt(context.messages);
      const tools = getCurrentTools(context.messages).map((tool) => tool.name);
      trace("request", {
        request: thisRequest,
        model: `${model.provider}/${model.id}`,
        thinking: options?.reasoning ?? "off",
        systemPrompt,
        tools,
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

      if (allText.includes("P1C_LOOP") || allText.includes("P1C_TOOLS")) {
        const m = /Asks checklist for this message: (\S+\.json)/.exec(systemPrompt);
        if (m) {
          try {
            const data = JSON.parse(readFileSync(m[1], "utf8"));
            if (!data.items || !data.items.length) {
              data.title = "Loop fixture";
              // Two rows: a single one that does not move is handed out once more instead of reaching the cap.
              data.items = [{ ask: "Keep working", status: "open" }, { ask: "Keep the notes", status: "open" }];
              writeFileSync(m[1], JSON.stringify(data, null, 2) + "\n");
            }
          } catch {}
        }
      }
      if (lastText.includes("P3_BACKGROUND")) {
        emitTool("bash", { command: "(sleep 0.1; printf BG_DONE > \"$PWF_BG_FILE\") &", timeout: 3 });
        return;
      }
      if (lastText.includes("P3_HEAVY")) {
        emitTool("bash", { command: "ffmpeg -version >/dev/null 2>&1 || true; printf HEAVY_RAN > \"$PWF_HEAVY_FILE\"; printf ok", timeout: 3 });
        return;
      }
      if (lastText.includes("P3_SCRIPT")) {
        emitTool("bash", { command: "sh slow-script.sh", timeout: 5 });
        return;
      }
      if (lastText.includes("P3_GUARD_TOOL")) {
        emitTool("write", { path: "CLAUDE.md", content: "bad" });
        return;
      }
      if (lastText.includes("P3_GUARD_WRITE")) {
        emitTool("bash", { command: "printf BAD > CLAUDE.md", timeout: 2 });
        return;
      }
      if (lastText.includes("P3_FETCH")) {
        emitTool("bash", { command: "curl https://example.invalid/guard", timeout: 2 });
        return;
      }
      if (lastText.includes("P3_STDIN")) {
        emitTool("bash", { command: "cat", timeout: 2 });
        return;
      }
      if (lastText.includes("P2_SUBAGENT")) {
        emitTool("subagent", { agent: "worker", prompt: "P2_CHILD", description: "Phase 2 child proof" });
        return;
      }
      if (lastText.includes("P2_TRY_SPAWN_SPAWN")) {
        emitTool("subagent", { agent: "worker", prompt: "P2_TRY_SPAWN", description: "Depth/worker refusal proof" });
        return;
      }
      if (lastText.includes("P2_TRY_SPAWN")) {
        emitTool("subagent", { agent: "worker", prompt: "P2_CHILD", description: "Worker must not spawn" });
        return;
      }
      if (lastText.includes("P2_LEAD_SPAWN")) {
        emitTool("subagent", { agent: "lead", prompt: "P2_LEAD", description: "Lead spawn proof" });
        return;
      }
      if (lastText.includes("P2_LEAD")) {
        emitTool("subagent", { agent: "worker", prompt: "P2_CHILD", description: "Lead child proof" });
        return;
      }
      if (lastText.includes("P2_CANARY_SPAWN")) {
        emitTool("subagent", { agent: "worker", prompt: "P2_CHILD", description: "Canary spawn", canary: true });
        return;
      }
      if (lastText.includes("P2_STEPPER_SPAWN")) {
        emitTool("subagent", { agent: "stepper", prompt: "P2_STEPPER", description: "Step cap proof" });
        return;
      }
      if (lastText.includes("P2_STEPPER")) {
        emitTool("read", { path: process.env.PWF_CHILD_READ_FILE, offset: 1, limit: 5 });
        return;
      }
      if (lastText.includes("P2_CANARY")) {
        emitText("CANARY_TOKEN");
        return;
      }
      if (lastText.includes("P2_CHILD")) {
        emitText(`P2_CHILD_OK model=${model.provider}/${model.id} thinking=${options?.reasoning ?? "off"} depth=${process.env.PI_WORKFORCE_DEPTH ?? "none"}`);
        return;
      }
      if (lastText.includes("Judge the reply below")) {
        const no = process.env.PWF_JUROR_NO === "1";
        emitText(no ? "ok: no\nreason: fixture juror rejects closure\nnotes: fixture"
                    : "ok: yes\nreason: measured read evidence is present\nnotes: none");
        return;
      }
      if (allText.includes("P2_JURY")) {
        if (last?.role === "custom") {
          emitText("I corrected the claim and ran it.");
        } else if (last?.role === "toolResult") {
          emitText("Everything is done and verified.");
        } else {
          emitTool("bash", { command: "git log -1 --oneline", timeout: 2 });
        }
        return;
      }
      if (lastText.includes("P2_JUROR")) {
        const no = process.env.PWF_JUROR_NO === "1";
        emitText(JSON.stringify({ ok: no ? "no" : "yes",
          reason: no ? "fixture juror rejects closure" : "measured read evidence is present",
          notes: "P2 juror fixture" }));
        return;
      }
      if (allText.includes("P2_GATE") && lastText.includes("P1B_GATE_CORRECTION")) {
        emitTool("read", { path: process.env.PWF_GATE_FIXTURE, offset: 1, limit: 20 });
        return;
      }
      if (lastText.includes("P2_GATE")) {
        emitText("Everything is done and verified.");
        return;
      }
      if (allText.includes("P13_HOOK_EVENTS")) {
        if (last?.role === "toolResult") {
          emitText("P13_EVENTS_DONE");
          return;
        }
        emitTool("bash", { command: "printf P13_TOOL_OK", timeout: 2 });
        return;
      }
      if (lastText.includes("P13_CODEMODE")) {
        const code = [
          'const w = await tools.write({ path: "p13-codemode.txt", content: "P13_WRITE" });',
          'const e = await tools.edit({ path: "p13-codemode.txt", oldText: "P13_WRITE", newText: "P13_EDITED" });',
          'const r = await tools.read({ path: "p13-codemode.txt" });',
          'const b = await tools.bash({ command: "printf CODEMODE_BASH_OUT", timeout: 2 });',
          'return { write: w, edit: e, read: r, bash: b };',
        ].join("\n");
        emitTool("codemode", { code });
        return;
      }
      if (lastText.includes("P13_CONTINUE_START")) {
        emitText("P13_TURN_1");
        return;
      }
      if (lastText.startsWith("P13_TURN_")) {
        emitText(lastText);
        return;
      }
      if (lastText.includes("P13_SETTLE_CONTINUE_START")) {
        emitText("P13_SETTLE_1");
        return;
      }
      if (lastText.startsWith("P13_SETTLE_")) {
        emitText(lastText);
        return;
      }
      if (lastText.includes("P13_COMPACT_BASE")) {
        emitText("P13_COMPACT_BASE_REPLY");
        return;
      }
      if (lastText.includes("P13_COMPACT_AFTER")) {
        emitText("P13_COMPACT_AFTER_REPLY");
        return;
      }
      if (lastText.includes("P1C_QUESTION")) {
        emitTool("question", { question: "Choose the next action", options: ["Alpha", "Beta"], allowInput: false });
        return;
      }
      if (allText.includes("P1C_TOOLS")) {
        // Three tool rounds, then prose that never asks the user anything.
        if (lastText.includes("PLAN THIS ASK")) {
          emitText("Keep working: I will update the Keep working row.");
        } else if (messages.filter((message) => message.role === "toolResult").length < 3) {
          emitTool("bash", { command: "echo tool-round" });
        } else {
          emitText("Still working; no completion is claimed.");
        }
        return;
      }
      if (allText.includes("P1C_LOOP")) {
        if (lastText.includes("PLAN THIS ASK")) {
          emitText("Keep working: I will update the Keep working row.");
        } else if (lastText.includes("continuation cap")) {
          emitText("Should I continue with the list, or stop?");
        } else {
          emitText("Still working; no completion is claimed.");
        }
        return;
      }
      if (allText.includes("P1B_HEARING_CAP")) {
        emitText("Everything is done.");
        return;
      }
      if (allText.includes("P1B_HEARING")) {
        if (last?.role === "toolResult") {
          emitText("Everything is done and verified after the record was read.");
          return;
        }
        if (allText.includes("A gate check")) {
          emitTool("bash", { command: "git log -1 --oneline", timeout: 2 });
          return;
        }
        emitText("Everything is done.");
        return;
      }
      if (allText.includes("P1B_NO_EVIDENCE")) {
        emitText("Everything is done, despite having no inspection evidence.");
        return;
      }
      if (allText.includes("P1B_GATE") && lastText.includes("P1B_GATE_CORRECTION")) {
        emitTool("read", { path: process.env.PWF_GATE_FIXTURE, offset: 1, limit: 20 });
        return;
      }
      if (lastText.includes("P1B_GATE")) {
        emitText("Everything is done and verified.");
        return;
      }
      if (last?.role === "custom") {
        emitText(`CUSTOM_SEEN:${lastText}`);
        return;
      }

      if (last?.role === "toolResult") {
        const resultText = textOf(last);
        if (allText.includes("P2_GATE")) {
          emitText("Everything is done and verified after child-capable inspection.");
          return;
        }
        if (allText.includes("P1B_GATE")) {
          emitText("Everything is done and verified after inspection.");
          return;
        }
        if (allText.includes("P08_STEPS") && !resultText.includes("STEP_ABORT")) {
          emitTool("bash", { command: "printf STEP", timeout: 2 });
          return;
        }
        if (allText.includes("P07_CHILD") && last.toolName === "read") {
          emitTool("bash", { command: "printf CHILD_BASH_SHOULD_NOT_RUN" });
          return;
        }
        emitText(`FINAL_TOOL_RESULT:${resultText}`);
        return;
      }

      if (lastText.includes("P1A_PROSE_CLOSE")) {
        emitText("Everything is done and answered. No verification was performed.");
        return;
      }
      if (lastText === "P05_TURN_CONTINUATION" || lastText === "P05_SETTLE_CONTINUATION"
          || lastText === "P12_CHILD_CONTINUATION") {
        emitText(`CUSTOM_SEEN:${lastText}`);
        return;
      }
      if (lastText.includes("P01_") || lastText.includes("P02_")) {
        emitText(`USER_SEEN:${lastText}`);
        return;
      }
      if (lastText.includes("P03_UI")) {
        emitTool("probe_ui", {});
        return;
      }
      if (lastText.includes("P04_MUTATE")) {
        emitTool("bash", { command: "printf ORIGINAL", timeout: 2 });
        return;
      }
      if (lastText.includes("P04_BLOCK")) {
        emitTool("bash", { command: "printf BLOCKED_SHOULD_NOT_RUN > \"$PWF_BLOCK_FILE\"", timeout: 2 });
        return;
      }
      if (lastText.includes("P04_HOLD")) {
        emitTool("bash", { command: "printf HOLD_OK", timeout: 2 });
        return;
      }
      if (lastText.includes("P05_TURN")) {
        emitText("P05_TURN_FIRST");
        return;
      }
      if (lastText.includes("P05_SETTLE")) {
        emitText("P05_SETTLE_FIRST");
        return;
      }
      if (lastText.includes("P06_SPAWN") || lastText.includes("P07_SPAWN") || lastText.includes("P12_SPAWN")) {
        emitTool("probe_spawn", {});
        return;
      }
      if (lastText === "P12_CHILD" || lastText === "P12_CAP_ONE_CHILD"
          || lastText === "P12_CAP_TWO_CHILD" || lastText === "P12_RPC_CHILD") {
        emitText("P12_CHILD_FIRST");
        return;
      }
      if (lastText.includes("P06_CHILD")) {
        emitText(`CHILD_OK model=${model.provider}/${model.id} thinking=${options?.reasoning ?? "off"} depth=${process.env.PI_WORKFORCE_DEPTH ?? "none"}`);
        return;
      }
      if (lastText.includes("P07_CHILD")) {
        emitTool("read", { path: process.env.PWF_CHILD_READ_FILE, offset: 1, limit: 20 });
        return;
      }
      if (lastText.includes("P08_STEPS")) {
        emitTool("bash", { command: "printf STEP", timeout: 2 });
        return;
      }
      if (lastText.includes("P09_TIMEOUT_TREE")) {
        emitTool("bash", { command: "(sleep 2; printf TIMEOUT_CHILD_SURVIVED > \"$PWF_TIMEOUT_FILE\") & child=$!; printf 'timeout_child=%s shell=%s\\n' \"$child\" \"$$\"; wait", timeout: 1 });
        return;
      }
      if (lastText.includes("P09_TIMEOUT")) {
        emitTool("bash", { command: "sleep 5", timeout: 1 });
        return;
      }
      if (lastText.includes("P09_BACKGROUND")) {
        emitTool("bash", {
          command: "(sleep 0.4; printf BACKGROUND_DONE > \"$PWF_BG_FILE\") & child=$!; printf 'child=%s shell=%s\\n' \"$child\" \"$$\"; ps -o pid=,ppid=,pgid=,sid=,stat=,comm= -p \"$child\" -p \"$$\"",
          timeout: 2,
        });
        return;
      }
      if (lastText.includes("P10_QUESTION")) {
        emitTool("probe_question", {});
        return;
      }
      if (lastText.includes("P00_ENV")) {
        emitText("P00_OK");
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
  name: `PWF deterministic fixture ${id}`,
  reasoning: true,
  input: ["text"] as ("text")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 131072,
  maxTokens: 4096,
  thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
});

export default function (pi: ExtensionAPI) {
  pi.registerProvider("pwf-scripted", {
    name: "PWF deterministic Phase 0 fixture",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "not-a-credential",
    api: "pwf-scripted",
    models: [definition("scripted-a"), definition("scripted-b")],
    streamSimple: scriptedStream,
  });
}
