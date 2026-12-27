/** Depth-scoped Pi child runtime shared by subagents and jurors. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { canSpawn, discoverAgents, stepCapReached, type AgentDefinition } from "./agents.ts";
import { agentDir } from "./config.ts";
import { finishSpawn, loadLatestWork, startSpawn } from "./issues.ts";
import { SlotPool, subagentLimit } from "./limits.ts";
import { paths, writeOwnedText, withStateLock } from "./state.ts";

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
  status: "completed" | "failed" | "aborted" | "UNAVAILABLE";
  spawnId: string;
  childSessionId?: string;
  finalText: string;
  exitCode: number | null;
  error?: string;
  transcriptPath?: string;
}

function invocation(args: string[]): { command: string; args: string[] } {
  return { command: "pi", args };
}

export async function runChild(request: ChildRequest): Promise<ChildResult> {
  const spawnId = request.spawnId ?? `wf-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const childSessionId = spawnId;
  const args = ["--mode", "json", "--agent-dir", request.agentDir, "--session-id", childSessionId,
    "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp", "--offline",
    "--model", request.model, "--thinking", request.thinking,
    "--append-system-prompt", request.agent.systemPrompt];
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
  let stdout = "";
  let stderr = "";
  const outcome = await new Promise<{ code: number | null; signal: string | null; error?: string }>((resolveOutcome) => {
    const child = spawn("pi", invocation(args).args, { cwd: request.cwd, env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const abort = () => child.kill("SIGTERM");
    if (request.signal) {
      if (request.signal.aborted) abort();
      else request.signal.addEventListener("abort", abort, { once: true });
    }
    child.stdout.on("data", (chunk) => { if (stdout.length < 2_000_000) stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { if (stderr.length < 65536) stderr += chunk.toString(); });
    child.on("error", (error) => resolveOutcome({ code: null, signal: null, error: error.message }));
    child.on("close", (code, signal) => {
      request.signal?.removeEventListener("abort", abort);
      resolveOutcome({ code, signal });
    });
  });
  const events = stdout.split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const header = events.find((event) => event.type === "session");
  const assistants = events.filter((event) => event.type === "message_end" && event.message?.role === "assistant");
  const finalText = assistants.length ? assistants[assistants.length - 1].message.content
    .filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n") : "";
  const childrenDir = join(paths(request.cwd).root, "children");
  const outputPath = join(childrenDir, `${spawnId}.jsonl`);
  withStateLock(request.cwd, () => {
    writeOwnedText(request.cwd, outputPath, stdout, "pwf/plugin/subagent.ts:runChild");
    writeOwnedText(request.cwd, join(childrenDir, `${spawnId}.stderr`), stderr, "pwf/plugin/subagent.ts:runChild");
  });
  const failed = outcome.error || outcome.signal || outcome.code !== 0;
  return {
    status: failed ? (request.signal?.aborted ? "aborted" : "failed") : finalText ? "completed" : "UNAVAILABLE",
    spawnId,
    childSessionId: header?.id,
    finalText,
    exitCode: outcome.code,
    error: failed ? (outcome.error ?? (stderr.trim() || undefined)) : undefined,
    transcriptPath: outputPath,
  };
}

export function registerNestedStepCap(pi: ExtensionAPI): void {
  if (!process.env.PI_WORKFORCE_CHILD) return;
  const cap = Number(process.env.PI_WORKFORCE_STEPS || 0);
  if (!cap) return;
  let turns = 0;
  pi.on("turn_end", async (_event, ctx) => {
    turns += 1;
    if (stepCapReached(turns, cap)) await ctx.abort();
  });
}

export function registerSubagentTool(pi: ExtensionAPI): void {
  const slots = new SlotPool(subagentLimit());
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate a task to a handbook-scoped Pi child with inherited model and thinking",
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
      const ownerSession = loadLatestWork(ctx.cwd, session) ? session : (process.env.PI_WORKFORCE_PARENT ?? session);
      const work = loadLatestWork(ctx.cwd, ownerSession);
      if (!work) return { content: [{ type: "text", text: "SUBAGENT_UNAVAILABLE: no parent issue" }], details: {}, isError: true };
      let release: () => void;
      try {
        release = await slots.acquire(signal);
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.message === "aborted")) {
          return { content: [{ type: "text", text: "SUBAGENT_ABORTED: cancelled while waiting for a subagent slot" }],
            details: { status: "aborted", limit: slots.limit }, isError: true };
        }
        throw error;
      }
      try {
        const spawnId = `wf-${Date.now()}-${randomBytes(4).toString("hex")}`;
        startSpawn(ctx.cwd, ownerSession, work.issue.id, { id: spawnId, agent: agent.name,
          description: params.description, state: "running", childSession: spawnId });
        const result = await runChild({ cwd: ctx.cwd, agentDir: agentDir(),
          sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR,
          model: `${ctx.model.provider}/${ctx.model.id}`, thinking: ctx.thinkingLevel,
          agent, prompt: params.canary ? `P2_CANARY ${agent.name}\n${params.prompt}` : params.prompt,
          spawnId, parentSession: ownerSession, signal });
        finishSpawn(ctx.cwd, ownerSession, work.issue.id, spawnId,
          result.status === "completed" ? "returned" : "handoff", result.error);
        return {
          content: [{ type: "text", text: result.finalText || `${result.status}: ${result.error ?? "no child output"}` }],
          details: { ...result, limit: slots.limit },
          isError: result.status !== "completed",
        };
      } finally {
        release();
      }
    },
  });
}
