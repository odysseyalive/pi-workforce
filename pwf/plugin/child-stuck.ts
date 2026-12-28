/**
 * W6: check the child agents' own end for a stuck claim.
 *
 * Continuation and step counting facts measured in real Pi child processes:
 * - P12.CHILD_JSON_CONTINUATION: a JSON-mode child turn_end continuation reaches the next
 *   model request and final result.
 * - P12.CHILD_RPC_CONTINUATION: an RPC-mode child turn_end continuation reaches the model
 *   and settles on the final result.
 * - P12.STEP_ACCOUNTING: a continued child counts the continuation turn in turn_end/step
 *   accounting; the cap sees step 2.
 * - P12.CAP_NO_BYPASS: when the step-cap handler runs first and reaches the cap, a child
 *   continuation check suppresses the extra turn.
 *
 * The child check registers after registerNestedStepCap so it can read the cap state and
 * preserve any warning entries already proposed on this boundary.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "./agents.ts";
import { toolSources } from "./classify.ts";
import { blockerScope, reasonFor } from "./gate.ts";
import { listInstruments, unusedInstruments, usedSources } from "./instruments.ts";
import {
  causeAskBlocker,
  claimTrips,
  failedWebSearch,
  hasLimitText,
  hasOwnRefusal,
  hasStuckRefusal,
  hasWebSearchTool,
  holdOnly,
  questionOnly,
  webSearchFailureOfRow,
} from "./seating.ts";
import { declaredHold } from "./stop.ts";

export const CHILD_STUCK_ROLES = ["coder", "tester", "researcher", "reviewer"] as const;
export const CHILD_STUCK_CORRECTION_TYPE = "workforce-stuck-correction";

export interface ChildStuckStepCap {
  atCap: () => boolean;
  turns?: () => number;
  cap?: () => number;
}

export interface ChildStuckOptions {
  stepCap?: ChildStuckStepCap;
  activeTools?: () => string[];
}

export interface ChildStuckResult {
  blocker: string;
  trigger: "ask" | "stuck";
  instruction: string;
}

export function childStuckRole(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const juror = String(env.PI_WORKFORCE_JUROR ?? "").trim().toLowerCase();
  if (juror && juror !== "0" && juror !== "false") return undefined;
  const role = String(env.PI_WORKFORCE_CHILD ?? "").trim();
  if (!role || role === "juror") return undefined;
  return (CHILD_STUCK_ROLES as readonly string[]).includes(role) ? role : undefined;
}

function assistantText(message: any): string {
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

function contextAssistantText(context: any): string {
  const messages = Array.isArray(context?.contextMessages)
    ? context.contextMessages
    : (Array.isArray(context?.messages) ? context.messages : []);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const text = assistantText(message);
    if (text.trim()) return text;
  }
  return "";
}

function resultTextOf(result: any): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return result == null ? "" : String(result);
  if (Array.isArray(result.content)) {
    const text = result.content
      .filter((part: any) => part?.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("\n");
    if (text) return text;
  }
  if (typeof result.text === "string") return result.text;
  if (typeof result.output === "string") return result.output;
  if (typeof result.details?.text === "string") return result.details.text;
  if (typeof result.details?.output === "string") return result.details.output;
  return "";
}

function activeHasWebTool(activeTools: string[]): boolean {
  return activeTools.some((name) =>
    toolSources(String(name), {}).some((source) =>
      source.source === "web_search" || source.source === "web_fetch"));
}

/**
 * Build a child-scoped widening instruction with the same W4/W5e/W5f blocker wording.
 * The available sources come from this child's real active tools and discovered agents;
 * an unavailable tool is never named, and an empty source list uses generic order wording.
 * A child without a web tool is told to report the open outside question instead of
 * being told to open a source it cannot use.
 */
export function buildChildStuckInstruction(input: {
  cwd: string;
  activeTools: string[];
  incoming: string;
  evidence: any[];
  blocker: string;
  trigger: "ask" | "stuck";
}): string {
  const cwd = String(input.cwd || process.cwd());
  const activeTools = Array.isArray(input.activeTools) ? input.activeTools.map(String) : [];
  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  const incoming = String(input.incoming || "");
  let found: any;
  try {
    found = listInstruments({ cwd, loadedSkills: [] });
  } catch {
    found = { agents: [], skills: [], skillEntries: [], webAgents: [] };
  }
  const used = usedSources(evidence, []);
  const failedSearchError = hasWebSearchTool(activeTools) ? failedWebSearch(evidence) : null;
  const unused = unusedInstruments(found, used, {
    ask: incoming || input.blocker || "row cause ask",
    cwd,
    activeTools,
    ...(failedSearchError ? { failedSearchError } : {}),
  });
  const askTriggered = input.trigger === "ask";
  const scope = askTriggered ? "outside" : blockerScope(input.blocker, incoming);
  const noWebTool = !activeHasWebTool(activeTools);
  return reasonFor(["hearing"], {
    injected: false,
    senses: [],
    kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
    blocker: input.blocker,
    blockerScope: scope,
    ...(askTriggered ? { trigger: "ask" } : {}),
    ...(noWebTool ? { noWebTool: true } : {}),
  }, unused, { hearing: 0 });
}

export function evaluateChildStuck(input: {
  cwd: string;
  activeTools: string[];
  incoming: string;
  evidence: any[];
  reply: string;
  stepCapAtCap?: boolean;
}): ChildStuckResult | null {
  if (input.stepCapAtCap) return null;
  const reply = String(input.reply || "");
  if (!reply.trim()) return null;
  const incoming = String(input.incoming || "");
  if (hasLimitText(incoming)) return null;
  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  if (questionOnly(reply) || holdOnly(reply) || declaredHold(reply, { running: 0 })) return null;
  if (hasStuckRefusal(reply)) return null;
  const nonSearchFailures = evidence.filter((row) => !webSearchFailureOfRow(row));
  if (hasOwnRefusal(nonSearchFailures)) return null;
  const activeTools = Array.isArray(input.activeTools) ? input.activeTools : [];
  const causeBlocker = causeAskBlocker({
    rowAsk: incoming,
    incoming,
    scopeEvidence: evidence,
    activeTools,
  });
  if (causeBlocker) {
    return {
      blocker: causeBlocker,
      trigger: "ask",
      instruction: buildChildStuckInstruction({
        cwd: input.cwd,
        activeTools,
        incoming,
        evidence,
        blocker: causeBlocker,
        trigger: "ask",
      }),
    };
  }
  const claim = claimTrips({
    reply,
    evidence,
    scopeEvidence: evidence,
    incoming,
    running: 0,
  });
  if (!claim.stuck || !claim.trips.includes("stuck")) return null;
  return {
    blocker: claim.stuck,
    trigger: "stuck",
    instruction: buildChildStuckInstruction({
      cwd: input.cwd,
      activeTools,
      incoming,
      evidence,
      blocker: claim.stuck,
      trigger: "stuck",
    }),
  };
}

export function registerChildStuckCheck(pi: ExtensionAPI, options: ChildStuckOptions = {}): void {
  const role = childStuckRole();
  if (!role) return;
  const evidence: any[] = [];
  const rowsByCall = new Map<string, any>();
  const argsByCall = new Map<string, any>();
  const incomingParts: string[] = [];
  const fired = new Set<string>();
  let lastReply = "";

  const addIncoming = (text: unknown): void => {
    const clean = String(text ?? "").trim();
    if (clean && !incomingParts.includes(clean)) incomingParts.push(clean);
  };
  const activeToolNames = (cwd?: string): string[] => {
    try {
      if (options.activeTools) {
        const names = options.activeTools();
        if (Array.isArray(names)) return names.map(String);
      }
      const api: any = pi as any;
      if (typeof api.getActiveTools === "function") {
        const names = api.getActiveTools();
        if (Array.isArray(names)) return names.map(String);
      }
    } catch { /* degrade to the agent handbook below */ }
    try {
      const agent = discoverAgents(cwd || process.cwd()).find((candidate) => candidate.name === role);
      if (agent) return agent.tools.slice();
    } catch { /* no handbook fallback */ }
    return [];
  };
  const sessionOf = (ctx: any): string => {
    try { return String(ctx?.sessionManager?.getSessionId?.() ?? ""); }
    catch { return ""; }
  };
  const recordTool = (callId: string, patch: any): void => {
    if (callId && rowsByCall.has(callId)) {
      Object.assign(rowsByCall.get(callId), patch);
      return;
    }
    const row = { ...patch };
    evidence.push(row);
    if (callId) rowsByCall.set(callId, row);
  };
  const stepCapAtCap = (): boolean => {
    try { return Boolean(options.stepCap?.atCap?.()); }
    catch { return false; }
  };
  const evaluateBoundary = (event: any, ctx: any, reply: string): any => {
    if (!reply.trim()) return undefined;
    if (stepCapAtCap()) return undefined;
    const key = [role, String(process.pid), sessionOf(ctx)].join("\n");
    if (fired.has(key)) return undefined;
    try {
      const cwd = String(ctx?.cwd ?? process.cwd());
      const result = evaluateChildStuck({
        cwd,
        activeTools: activeToolNames(cwd),
        incoming: incomingParts.join("\n"),
        evidence: evidence.slice(),
        reply,
        stepCapAtCap: stepCapAtCap(),
      });
      if (!result) return undefined;
      if (stepCapAtCap()) return undefined;
      fired.add(key);
      const prior = Array.isArray(event?.entries) ? event.entries : [];
      return {
        entries: [...prior, {
          type: "custom_message",
          customType: CHILD_STUCK_CORRECTION_TYPE,
          content: "Stop hook reported a problem:\n" + result.instruction,
          display: false,
        }],
        continue: true,
      };
    } catch {
      return undefined;
    }
  };

  pi.on("input", async (event: any) => {
    if (event?.source !== "extension") addIncoming(event?.text);
    return { action: "continue" };
  });
  pi.on("before_agent_start", async (event: any) => {
    if (event?.messageType === "user" && event?.prompt) addIncoming(event.prompt);
  });
  pi.on("tool_call", async (event: any) => {
    if (event?.toolCallId) argsByCall.set(String(event.toolCallId), event.input ?? {});
  });
  pi.on("tool_result", async (event: any) => {
    const callId = String(event?.toolCallId ?? "");
    const input = event?.input ?? event?.args ?? (callId ? argsByCall.get(callId) : undefined) ?? {};
    const output = event?.result ?? {
      content: event?.content ?? [],
      isError: event?.isError === true,
      details: event?.details,
    };
    recordTool(callId, {
      name: event?.toolName ?? event?.name ?? "",
      status: event?.isError ? "error" : "completed",
      input,
      output,
    });
  });
  pi.on("tool_execution_end", async (event: any) => {
    const callId = String(event?.toolCallId ?? "");
    const input = event?.args ?? event?.input ?? (callId ? argsByCall.get(callId) : undefined) ?? {};
    if (callId) argsByCall.delete(callId);
    const output = event?.result ?? event?.output ?? "";
    recordTool(callId, {
      name: event?.toolName ?? event?.name ?? "",
      status: event?.isError ? "error" : "completed",
      input,
      output,
    });
  });
  pi.on("message_end", async (event: any) => {
    if (event?.message?.role === "assistant") {
      const text = assistantText(event.message);
      if (text.trim()) lastReply = text;
    }
  });
  pi.on("turn_end", async (event: any, ctx: any) => {
    const reply = assistantText(event?.message);
    if (reply.trim()) lastReply = reply;
    return evaluateBoundary(event, ctx, reply);
  });
  pi.on("agent_before_settle", async (event: any, ctx: any) => {
    const reply = lastReply || assistantText(event?.message) || contextAssistantText(event?.context);
    return evaluateBoundary(event, ctx, reply);
  });
}
