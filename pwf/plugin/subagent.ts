/** Depth-scoped Pi child runtime shared by subagents and jurors. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { agentSlotsSidecar, waitForAgentSlot } from "./agent-slots.ts";
import { canSpawn, discoverAgents, stepCapReached, type AgentDefinition } from "./agents.ts";
import { agentDir } from "./config.ts";
import { finishSpawn, loadLatestWork, startSpawn } from "./issues.ts";
import { SlotPool, nestedSubagentLimit, subagentLimit } from "./limits.ts";
import { paths, writeOwnedFile, writeOwnedText, withStateLock } from "./state.ts";

export interface ChildRequest {
  cwd: string;
  agentDir: string;
  sessionDir?: string;
  model: string;
  thinking: string;
  agent: AgentDefinition;
  prompt: string;
  spawnId?: string;
  parentSession?: string;
  signal?: AbortSignal;
}

export interface ChildResult {
  status: "completed" | "partial" | "failed" | "aborted" | "UNAVAILABLE";
  spawnId: string;
  childSessionId?: string;
  finalText: string;
  partialText?: string;
  partialNote?: string;
  exitCode: number | null;
  error?: string;
  transcriptPath?: string;
}

export const STEP_CAP_MARKER = "PWF_STEP_CAP_REACHED";
export const STEP_CAP_COMPLETED_MARKER = "PWF_STEP_CAP_COMPLETED";
export const STEP_CAP_WARNING_MARKER = "PWF_STEP_CAP_WARNING";
export const STEP_CAP_WARNING_TYPE = "workforce-step-cap-warning";
export const STEP_CAP_REASON = "step cap reached";

export interface ChildOutcome {
  code: number | null;
  signal: string | null;
  error?: string;
}

export function assistantMessageText(message: any): string {
  if (!Array.isArray(message?.content)) return "";
  return message.content.filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text).join("\n");
}

export function stepCapWarning(used: number, cap: number): string {
  return `STEP BUDGET: you have used ${used} of ${cap} steps. Wrap up now and answer with what is done, ` +
    `what is left, and what must not be redone before the step cap (${cap}) is reached.`;
}

export function stepCapWarningTurn(cap: number): number {
  if (cap < 2) return 0;
  return Math.min(cap - 1, Math.max(1, Math.ceil(cap * 0.8)));
}

export function stepCapReason(_cap?: number): string {
  return STEP_CAP_REASON;
}

function markerDetail(stderr: string, marker: string): string | undefined {
  const line = stderr.split(/\r?\n/).find((row) => row.includes(marker));
  if (!line) return undefined;
  return line.slice(line.indexOf(marker) + marker.length).replace(/^[:\s]+/, "").trim() || undefined;
}

export function parseStepCapReason(stderr: string): string | undefined {
  const detail = markerDetail(stderr, STEP_CAP_MARKER);
  if (detail) return detail;
  return stderr.split(/\r?\n/).some((row) => row.includes(STEP_CAP_MARKER)) ? STEP_CAP_REASON : undefined;
}

export function parseStepCapCompleted(stderr: string): string | undefined {
  return markerDetail(stderr, STEP_CAP_COMPLETED_MARKER);
}

export function parseStepCapWarning(stderr: string): boolean {
  return stderr.split(/\r?\n/).some((row) => row.includes(STEP_CAP_WARNING_MARKER));
}

export function isFinalAssistantAnswer(message: any): boolean {
  if (!message || message.role !== "assistant") return false;
  const content = Array.isArray(message.content) ? message.content : [];
  if (content.some((part: any) => part && (part.type === "toolCall" || part.type === "tool_use"))) return false;
  if (message.stopReason === "toolUse" || message.stopReason === "aborted" || message.stopReason === "error") return false;
  return assistantMessageText(message).trim().length > 0;
}

export function summarizeChildRun(input: {
  events: any[];
  stderr: string;
  outcome: ChildOutcome;
  aborted?: boolean;
}): Pick<ChildResult, "status" | "finalText" | "partialText" | "partialNote" | "error"> {
  const assistants = input.events.filter((event) =>
    event?.type === "message_end" && event.message?.role === "assistant");
  const lastMessage = assistants.length ? assistants[assistants.length - 1].message : undefined;
  const lastText = assistantMessageText(lastMessage);
  const stepCap = parseStepCapReason(input.stderr);
  const stepCapCompleted = parseStepCapCompleted(input.stderr);
  const warned = parseStepCapWarning(input.stderr);
  const answeredAtCap = Boolean(stepCapCompleted || stepCap) && isFinalAssistantAnswer(lastMessage);
  const responseFailed = lastMessage?.stopReason === "aborted" || lastMessage?.stopReason === "error";
  const failed = Boolean(input.outcome.error || input.outcome.signal ||
    input.outcome.code !== 0 || responseFailed);
  if (answeredAtCap) {
    const partialText = assistants.map((event) => assistantMessageText(event.message))
      .filter((text) => text.trim()).join("\n\n");
    const unfinished = warned && Boolean(stepCapCompleted || stepCap);
    return {
      status: unfinished ? "partial" : "completed",
      finalText: lastText || partialText,
      partialText: partialText && partialText !== lastText ? partialText : undefined,
      partialNote: unfinished
        ? "wrapped up at the step cap, may be unfinished, see Left"
        : (stepCapCompleted || "step cap reached; returned the final answer on the last allowed step (partial if scope remained)"),
      error: undefined,
    };
  }
  if (!stepCap && !failed && !stepCapCompleted) {
    const partialNote = stepCapCompleted;
    return {
      status: lastText ? "completed" : "UNAVAILABLE",
      finalText: lastText,
      ...(partialNote ? { partialNote } : {}),
    };
  }
  const partialText = assistants.map((event) => assistantMessageText(event.message))
    .filter((text) => text.trim()).join("\n\n");
  const error = stepCap ?? input.outcome.error ??
    (responseFailed ? (lastMessage.errorMessage || `child response ${lastMessage.stopReason}`) : undefined) ??
    (input.stderr.trim() || undefined);
  return {
    status: stepCap || input.aborted ? "aborted" : "failed",
    finalText: partialText || lastText,
    partialText: partialText || undefined,
    error,
  };
}

export function formatSubagentOutput(result: ChildResult): string {
  if (result.status === "completed" || result.status === "partial") {
    const note = result.partialNote?.trim();
    return note ? `${result.finalText}\n\nPartial note: ${note}` : result.finalText;
  }
  const reason = result.error || (result.status === "UNAVAILABLE" ? "no child output" : result.status);
  const partial = result.partialText?.trim();
  const base = `${result.status}: ${reason}`;
  return partial ? `${base}\n\nPartial child output:\n${partial}` : base;
}

export const DELEGATION_GUIDANCE =
  "Every kind of work goes to a subagent instead of being done in the main session: delegate code to " +
  "coder, tests to tester, prose to writer, visuals to designer, reading and research to researcher, and " +
  "review to reviewer. The main session plans, hands off, checks results, and answers, keeping only " +
  "conclusions from the subagents. Give each subagent a scoped brief with the paths and context it needs. " +
  "When delegating several independent tasks, send all subagent calls in one message so they run in parallel.";

function invocation(args: string[]): { command: string; args: string[] } {
  return { command: "pi", args };
}

/** Line-buffered JSONL parser that tolerates chunks split at any byte boundary. */
export class JsonlLineParser {
  private buffer = "";
  private readonly decoder = new StringDecoder("utf8");
  private readonly onEvent: (event: any) => void;

  constructor(onEvent: (event: any) => void) {
    this.onEvent = onEvent;
  }

  push(chunk: string | Buffer): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.parseLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  end(): void {
    this.buffer += this.decoder.end();
    if (this.buffer) {
      const line = this.buffer;
      this.buffer = "";
      this.parseLine(line);
    }
  }

  private parseLine(raw: string): void {
    if (!raw) return;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line) return;
    try {
      this.onEvent(JSON.parse(line));
    } catch {
      // Ignore malformed JSONL rows while keeping the raw transcript intact.
    }
  }
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

export async function runChild(request: ChildRequest): Promise<ChildResult> {
  const spawnId = request.spawnId ?? `wf-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const childSessionId = spawnId;
  const args = ["--mode", "json", "--agent-dir", request.agentDir, "--session-id", childSessionId,
    "--no-skills", "--no-prompt-templates"];
  if (request.agent.readonly) args.push("--no-context-files");
  args.push("--no-mcp", "--offline",
    "--model", request.model, "--thinking", request.thinking,
    "--append-system-prompt", request.agent.systemPrompt);
  if (request.sessionDir) args.push("--session-dir", request.sessionDir);
  if (request.agent.readonly && request.agent.tools.length === 0) args.push("--no-tools");
  else args.push("--tools", request.agent.tools.join(","));
  if (process.env.PWF_PROVIDER_EXTENSION) {
    args.push("--no-extensions", "-e", process.env.PWF_PROVIDER_EXTENSION, "-e", process.env.PWF_WORKFORCE_EXTENSION!);
  }
  args.push(request.prompt);
  const childDepth = String(Number(process.env.PI_WORKFORCE_DEPTH ?? "0") + 1);
  const env = {
    ...process.env,
    PI_WORKFORCE_CHILD: request.agent.name,
    PI_WORKFORCE_JUROR: request.agent.name === "juror" ? "1" : "",
    PI_WORKFORCE_DEPTH: childDepth,
    PI_WORKFORCE_PARENT: request.parentSession ?? spawnId,
    PI_WORKFORCE_STEPS: request.agent.steps ? String(request.agent.steps) : "",
  };
  let stderr = "";
  const events: any[] = [];
  let header: any;
  const parser = new JsonlLineParser((event) => {
    if (event?.type === "session" && header === undefined) header = event;
    if (event?.type === "message_end" && event.message?.role === "assistant") events.push(event);
  });
  const tempDir = mkdtempSync(join(tmpdir(), "pwf-child-"));
  const tempStdout = join(tempDir, "stdout.jsonl");
  let stdoutFd: number | undefined;
  try {
    stdoutFd = openSync(tempStdout, "wx", 0o600);
    const outcome = await new Promise<{ code: number | null; signal: string | null; error?: string }>((resolveOutcome) => {
      const child = spawn("pi", invocation(args).args, { cwd: request.cwd, env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
      const abort = () => child.kill("SIGTERM");
      if (request.signal) {
        if (request.signal.aborted) abort();
        else request.signal.addEventListener("abort", abort, { once: true });
      }
      child.stdout.on("data", (chunk) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (stdoutFd !== undefined) writeAll(stdoutFd, bytes);
        parser.push(chunk);
      });
      child.stderr.on("data", (chunk) => { if (stderr.length < 65536) stderr += chunk.toString(); });
      child.on("error", (error) => resolveOutcome({ code: null, signal: null, error: error.message }));
      child.on("close", (code, signal) => {
        request.signal?.removeEventListener("abort", abort);
        resolveOutcome({ code, signal });
      });
    });
    parser.end();
    if (stdoutFd !== undefined) {
      closeSync(stdoutFd);
      stdoutFd = undefined;
    }
    const summary = summarizeChildRun({ events, stderr, outcome, aborted: request.signal?.aborted });
    const childrenDir = join(paths(request.cwd).root, "children");
    const outputPath = join(childrenDir, `${spawnId}.jsonl`);
    withStateLock(request.cwd, () => {
      writeOwnedFile(request.cwd, outputPath, tempStdout, "pwf/plugin/subagent.ts:runChild");
      writeOwnedText(request.cwd, join(childrenDir, `${spawnId}.stderr`), stderr, "pwf/plugin/subagent.ts:runChild");
    });
    return {
      status: summary.status,
      spawnId,
      childSessionId: header?.id,
      finalText: summary.finalText,
      partialText: summary.partialText,
      partialNote: summary.partialNote,
      exitCode: outcome.code,
      error: summary.error,
      transcriptPath: outputPath,
    };
  } finally {
    if (stdoutFd !== undefined) {
      try { closeSync(stdoutFd); } catch { /* already closed */ }
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function registerNestedStepCap(pi: ExtensionAPI): void {
  if (!process.env.PI_WORKFORCE_CHILD) return;
  const cap = Number(process.env.PI_WORKFORCE_STEPS || 0);
  if (!Number.isInteger(cap) || cap <= 0) return;
  const warningTurn = stepCapWarningTurn(cap);
  let turns = 0;
  if (warningTurn === 0) {
    pi.on("before_agent_start", async (event: any) => {
      const warning = stepCapWarning(0, cap);
      process.stderr.write(`${STEP_CAP_WARNING_MARKER}: wrap-up warning sent at run start (cap ${cap})\n`);
      const sections = event?.systemPromptOptions?.sections;
      if (sections) sections["workforce-step-budget"] = warning;
      else return { systemPrompt: `${event?.systemPrompt ?? ""}\n\n${warning}` };
    });
  }
  pi.on("turn_end", async (event: any, ctx) => {
    turns += 1;
    if (stepCapReached(turns, cap)) {
      if (isFinalAssistantAnswer(event?.message)) {
        process.stderr.write(`${STEP_CAP_COMPLETED_MARKER}: completed on the last allowed step (cap ${cap})\n`);
        return;
      }
      process.stderr.write(`${STEP_CAP_MARKER}: ${stepCapReason(cap)}\n`);
      await ctx.abort();
      return;
    }
    if (turns === warningTurn) {
      process.stderr.write(`${STEP_CAP_WARNING_MARKER}: wrap-up warning sent at turn ${turns} (cap ${cap})\n`);
      return {
        entries: [...(event?.entries ?? []), {
          type: "custom_message",
          customType: STEP_CAP_WARNING_TYPE,
          content: stepCapWarning(turns, cap),
          display: false,
        }],
      };
    }
  });
}

export interface SubagentToolOptions {
  onActivityChange?: (ctx: any, session: string, reason: string) => void;
}

export const SUBAGENT_RESULT_CUSTOM_TYPE = "workforce-subagent-result";

interface BackgroundAgentEntry {
  spawnId: string;
  agent: string;
  controller: AbortController;
  cwd: string;
  ownerSession: string;
  issueId: string;
  stopReason?: "user" | "shutdown";
  finished: boolean;
  promise: Promise<void>;
}

export function registerSubagentTool(pi: ExtensionAPI, options: SubagentToolOptions = {}): void {
  const slots = new SlotPool(subagentLimit());
  const nestedSlots = new SlotPool(nestedSubagentLimit());
  const backgroundAgents = new Map<string, BackgroundAgentEntry>();
  let shuttingDown = false;
  const shutdownWaitMs = 2000;
  const stopWaitMs = 2000;

  const notifyCommand = (ctx: any, message: string, kind: "info" | "warning" = "info") => {
    try {
      if (ctx?.hasUI && typeof ctx.ui?.notify === "function") ctx.ui.notify(message, kind);
      else process.stderr.write(message + "\n");
    } catch (error) {
      process.stderr.write(`Workforce subagent command notify degraded: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  };

  const deliverBackgroundResult = (entry: BackgroundAgentEntry, result: ChildResult, limit: number) => {
    if (shuttingDown || entry.stopReason === "shutdown") return;
    const stopped = entry.stopReason === "user" && result.status === "aborted";
    const content = stopped
      ? `Subagent ${entry.agent} (${entry.spawnId}) stopped by user.`
      : `Subagent ${entry.agent} (${entry.spawnId}) ${result.status}.\n${formatSubagentOutput(result)}`;
    const details = {
      ...result,
      spawnId: entry.spawnId,
      id: entry.spawnId,
      agent: entry.agent,
      status: result.status,
      limit,
      background: true,
      ...(stopped ? { stopped: true } : {}),
    };
    const sendMessage = (pi as any).sendMessage;
    if (typeof sendMessage !== "function") {
      process.stderr.write(`Workforce subagent result delivery degraded: pi.sendMessage unavailable for ${entry.spawnId}\n`);
      return;
    }
    const fail = (error: unknown) => {
      process.stderr.write(`Workforce subagent result delivery failed for ${entry.spawnId}: ${error instanceof Error ? error.message : String(error)}\n`);
    };
    try {
      const pending = sendMessage.call(pi, {
        customType: SUBAGENT_RESULT_CUSTOM_TYPE,
        content,
        display: true,
        details,
      }, { triggerTurn: !stopped, deliverAs: "steer" });
      if (pending && typeof pending.catch === "function") pending.catch(fail);
    } catch (error) {
      fail(error);
    }
  };

  if (typeof (pi as any).registerCommand === "function") {
    (pi as any).registerCommand("subagent-stop", {
      description: "List running background subagents, or stop one with /subagent-stop <spawnId>",
      handler: async (args: string, ctx: any) => {
        const id = String(args ?? "").trim().split(/\s+/).filter(Boolean)[0] ?? "";
        if (!id) {
          const rows = [...backgroundAgents.values()].map((entry) => `- ${entry.spawnId} (${entry.agent})`);
          notifyCommand(ctx, rows.length ? `Running background subagents:\n${rows.join("\n")}` : "No background subagents are running.");
          return;
        }
        const entry = backgroundAgents.get(id);
        if (!entry) {
          notifyCommand(ctx, `No running background subagent with id ${id}`, "warning");
          return;
        }
        entry.stopReason = "user";
        try { entry.controller.abort(); } catch { /* abort is best effort */ }
        await Promise.race([
          entry.promise.catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, stopWaitMs)),
        ]);
        if (!entry.finished && entry.stopReason !== "shutdown") {
          try {
            finishSpawn(entry.cwd, entry.ownerSession, entry.issueId, entry.spawnId, "handoff", "stopped by user");
          } catch (error) {
            process.stderr.write(`Workforce subagent stop cleanup degraded for ${id}: ${error instanceof Error ? error.message : String(error)}\n`);
          }
        }
        notifyCommand(ctx, `Stopped background subagent ${id}.`);
      },
    });
  }

  if (typeof (pi as any).on === "function") {
    pi.on("session_shutdown", async () => {
      shuttingDown = true;
      const entries = [...backgroundAgents.values()];
      for (const entry of entries) {
        entry.stopReason = "shutdown";
        try { entry.controller.abort(); } catch { /* abort is best effort */ }
      }
      if (entries.length) {
        await Promise.race([
          Promise.allSettled(entries.map((entry) => entry.promise.catch(() => undefined))),
          new Promise((resolve) => setTimeout(resolve, shutdownWaitMs)),
        ]);
      }
      for (const entry of entries) {
        if (!entry.finished) {
          entry.stopReason = "shutdown";
          try { entry.controller.abort(); } catch { /* abort is best effort */ }
        }
      }
      backgroundAgents.clear();
      shuttingDown = false;
    });
  }

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate a task to a handbook-scoped Pi child with inherited model and thinking. " +
      DELEGATION_GUIDANCE,
    parameters: Type.Object({
      agent: Type.String(), prompt: Type.String(), description: Type.String(),
      canary: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params, signal, _onUpdate, ctx: any) {
      const depth = Number(process.env.PI_WORKFORCE_DEPTH ?? "0");
      if (depth >= 2) return { content: [{ type: "text", text: "SUBAGENT_UNAVAILABLE: depth ceiling 2" }],
        details: { status: "UNAVAILABLE", depth }, isError: true };
      const agents = discoverAgents(ctx.cwd);
      const agent = agents.find((candidate) => candidate.name === params.agent);
      const current = depth > 0 ? agents.find((candidate) => candidate.name === process.env.PI_WORKFORCE_CHILD) : undefined;
      if (!agent || !canSpawn(depth, current)) {
        return { content: [{ type: "text", text: `SUBAGENT_UNAVAILABLE: ${params.agent}` }],
          details: { status: "UNAVAILABLE", available: agents.map((candidate) => candidate.name) }, isError: true };
      }
      const session = ctx.sessionManager.getSessionId();
      const notifyActivity = (reason: string) => {
        try { options.onActivityChange?.(ctx, session, reason); } catch { /* UI refresh is advisory */ }
      };
      const ownerSession = loadLatestWork(ctx.cwd, session) ? session : (process.env.PI_WORKFORCE_PARENT ?? session);
      const work = loadLatestWork(ctx.cwd, ownerSession);
      if (!work) return { content: [{ type: "text", text: "SUBAGENT_UNAVAILABLE: no parent issue" }], details: {}, isError: true };
      const spawnId = `wf-${Date.now()}-${randomBytes(4).toString("hex")}`;
      const sidecar = agentSlotsSidecar(ctx.cwd);
      let limit = slots.limit;

      const acquireSlot = async (taskSignal: AbortSignal | undefined): Promise<() => void | Promise<void>> => {
        if (depth > 0) {
          // A nested child must not wait on a machine slot its own ancestor holds.
          const release = await nestedSlots.acquire(taskSignal);
          limit = nestedSlots.limit;
          return release;
        }
        if (sidecar) {
          try {
            const handle = await waitForAgentSlot(ctx.cwd, sidecar, {
              pid: process.pid, session: ownerSession, spawnId, signal: taskSignal,
              onLimit: (value) => { limit = value; },
            });
            limit = handle.limit;
            return handle.release;
          } catch (error) {
            if (taskSignal?.aborted || (error instanceof Error && error.message === "aborted")) throw error;
            const reason = error instanceof Error ? error.message : String(error);
            process.stderr.write(`Workforce subagent slots degraded: wf-agents sidecar failed (${reason}); using per-process SlotPool\n`);
            const release = await slots.acquire(taskSignal);
            limit = slots.limit;
            return release;
          }
        }
        process.stderr.write("Workforce subagent slots degraded: wf-agents sidecar unavailable; using per-process SlotPool\n");
        const release = await slots.acquire(taskSignal);
        limit = slots.limit;
        return release;
      };

      const prompt = params.canary ? `P2_CANARY ${agent.name}\n${params.prompt}` : params.prompt;

      if (ctx?.hasUI === true && depth === 0) {
        const controller = new AbortController();
        const childRequest: ChildRequest = {
          cwd: ctx.cwd, agentDir: agentDir(),
          sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR,
          model: `${ctx.model.provider}/${ctx.model.id}`, thinking: ctx.thinkingLevel,
          agent, prompt, spawnId, parentSession: ownerSession, signal: controller.signal,
        };
        const entry: BackgroundAgentEntry = {
          spawnId, agent: agent.name, controller,
          cwd: ctx.cwd, ownerSession, issueId: work.issue.id,
          finished: false, promise: Promise.resolve(),
        };
        backgroundAgents.set(spawnId, entry);
        try {
          startSpawn(ctx.cwd, ownerSession, work.issue.id, { id: spawnId, agent: agent.name,
            description: params.description, state: "running", childSession: spawnId });
        } catch (error) {
          backgroundAgents.delete(spawnId);
          throw error;
        }
        notifyActivity("subagent-started");
        entry.promise = (async () => {
          let release: (() => void | Promise<void>) | undefined;
          let result: ChildResult | undefined;
          try {
            try {
              release = await acquireSlot(controller.signal);
            } catch (error) {
              if (controller.signal.aborted || (error instanceof Error && error.message === "aborted")) {
                result = { status: "aborted", spawnId, finalText: "", exitCode: null,
                  error: "cancelled while waiting for a subagent slot" };
              } else {
                throw error;
              }
            }
            if (!result) {
              notifyActivity("subagent-acquired");
              result = await runChild(childRequest);
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            result = { status: "failed", spawnId, finalText: "", exitCode: null, error: reason };
          }
          if (!result) {
            result = { status: "failed", spawnId, finalText: "", exitCode: null, error: "background child produced no result" };
          }
          try {
            finishSpawn(ctx.cwd, ownerSession, work.issue.id, spawnId,
              result.status === "completed" ? "returned" : "handoff",
              result.error ?? result.partialNote);
          } catch (error) {
            process.stderr.write(`Workforce subagent spawn finish degraded for ${spawnId}: ${error instanceof Error ? error.message : String(error)}\n`);
          }
          if (release) {
            try {
              await release();
            } catch (error) {
              process.stderr.write(`Workforce subagent slot release degraded: ${error instanceof Error ? error.message : String(error)}\n`);
            }
          }
          notifyActivity("subagent-released");
          entry.finished = true;
          backgroundAgents.delete(spawnId);
          deliverBackgroundResult(entry, result, limit);
        })();
        return {
          content: [{ type: "text", text: `Subagent ${agent.name} started in background as ${spawnId} ` +
            `(status: running). Use /subagent-stop ${spawnId} to stop it.` }],
          details: { status: "running", spawnId, id: spawnId, agent: agent.name, background: true, limit },
        };
      }

      let release: (() => void | Promise<void>) | undefined;
      try {
        release = await acquireSlot(signal);
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.message === "aborted")) {
          return { content: [{ type: "text", text: "SUBAGENT_ABORTED: cancelled while waiting for a subagent slot" }],
            details: { status: "aborted", limit }, isError: true };
        }
        throw error;
      }
      notifyActivity("subagent-acquired");
      try {
        startSpawn(ctx.cwd, ownerSession, work.issue.id, { id: spawnId, agent: agent.name,
          description: params.description, state: "running", childSession: spawnId });
        notifyActivity("subagent-started");
        const result = await runChild({ cwd: ctx.cwd, agentDir: agentDir(),
          sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR,
          model: `${ctx.model.provider}/${ctx.model.id}`, thinking: ctx.thinkingLevel,
          agent, prompt,
          spawnId, parentSession: ownerSession, signal });
        finishSpawn(ctx.cwd, ownerSession, work.issue.id, spawnId,
          result.status === "completed" ? "returned" : "handoff",
          result.error ?? result.partialNote);
        return {
          content: [{ type: "text", text: formatSubagentOutput(result) }],
          details: { ...result, limit },
          isError: result.status !== "completed" && result.status !== "partial",
        };
      } finally {
        if (release) {
          try {
            await release();
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            process.stderr.write(`Workforce subagent slot release degraded: ${reason}\n`);
          }
        }
        notifyActivity("subagent-released");
      }
    },
  });
}
