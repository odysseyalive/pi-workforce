/** Pi Workforce: work tree, one-shot gate, bounded plan/work loop, and question UI. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAgents } from "./agents.ts";
import { openCount } from "./asks.ts";
import { blueprintAskItems, currentBlueprintSteps } from "./blueprint.ts";
import { channelsForTool } from "./classify.ts";
import { correctionText, evaluateGate, persistGate } from "./gate.ts";
import { registerGuards } from "./guards.ts";
import { handoffAskItems, loadHandoff } from "./handoff.ts";
import { appendAskItems, closeWithGate, createIssue, loadIssue, loadLatestWork } from "./issues.ts";
import { runJury } from "./jury.ts";
import { emptyChannels, ledgerDegraded, ledgerInput, ledgerTool, ledgerTurnEnd, recordChannels } from "./ledger.ts";
import { readMemory } from "./memory.ts";
import { registerQuestionTool } from "./question.ts";
import { registerNestedStepCap, registerSubagentTool } from "./subagent.ts";
import { paths, readBytesNoFollow } from "./state.ts";
import { initialLoopState, nextLoopStep, type LoopState } from "./worklist-continue.ts";
import { renderCommand, renderSystemSection, renderWidget } from "./worklist.ts";

function assistantText(message: any): string {
  if (!Array.isArray(message?.content)) return "";
  return message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
}

export default function workforce(pi: ExtensionAPI): void {
  process.env.PWF_WORKFORCE_EXTENSION = fileURLToPath(import.meta.url);
  registerNestedStepCap(pi);
  registerSubagentTool(pi);
  registerGuards(pi);
  if (process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR) return;

  const currentIssue = new Map<string, string>();
  const toolCounts = new Map<string, number>();
  const channels = new Map<string, ReturnType<typeof emptyChannels>>();
  const correctedIssues = new Set<string>();
  const loops = new Map<string, LoopState>();
  const gateDisabled = process.env.PI_WORKFORCE_GATE === "off";
  const juryDisabled = process.env.PI_WORKFORCE_JURY === "off";
  const loopDisabled = process.env.PI_WORKFORCE_LOOP === "off";
  const sessionId = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();

  function degrade(ctx: ExtensionContext, where: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const text = `Workforce degraded at ${where}: ${message}`;
    process.stderr.write(text + "\n");
    if (ctx.hasUI) ctx.ui.notify(text, "warning");
    try { ledgerDegraded(ctx.cwd, sessionId(ctx), where, message); } catch { /* fail open, loudly */ }
  }

  function notify(ctx: ExtensionContext, message: string, kind: "info" | "warning" = "info"): void {
    if (ctx.hasUI) ctx.ui.notify(message, kind);
    else process.stderr.write(message + "\n");
  }

  registerQuestionTool(pi, (session) => {
    const loop = loops.get(session);
    if (loop) loop.questionStop = true;
  });

  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") return { action: "continue" };
    const session = sessionId(ctx);
    try {
      const work = createIssue(ctx.cwd, session, event.text);
      currentIssue.set(session, work.issue.id);
      toolCounts.set(session, 0);
      channels.set(session, emptyChannels());
      loops.set(session, initialLoopState(work.issue.id,
        Number(process.env.PI_WORKFORCE_LOOP_CAP ?? 25)));
      ledgerInput(ctx.cwd, session, event.source, event.text, work.issue.id);
    } catch (error) { degrade(ctx, "input", error); }
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    const session = sessionId(ctx);
    try {
      const work = loadLatestWork(ctx.cwd, session);
      if (!work) {
        if (ctx.hasUI) {
          ctx.ui.setWidget("workforce", undefined);
          ctx.ui.setStatus("workforce", undefined);
        }
        return;
      }
      currentIssue.set(session, work.issue.id);
      _event.systemPromptOptions.sections["workforce"] = renderSystemSection(work)
        + "\nUse the question tool when human input is required; a question stops the work-list loop.";
      const agents = discoverAgents(ctx.cwd);
      if (agents.length) {
        _event.systemPromptOptions.sections["workforce-org"] = agents
          .map((agent) => `- ${agent.name} (${agent.readonly ? "readonly" : "write"}, spawn=${agent.spawn}): ${agent.description}`)
          .join("\n");
      }
      const memory = readMemory(ctx.cwd);
      if (memory.error) degrade(ctx, "memory", new Error(memory.error));
      else if (memory.lines.length) {
        _event.systemPromptOptions.sections["workforce-memory"] = memory.lines.map((line) => `- ${line}`).join("\n");
      }
      if (ctx.hasUI) {
        ctx.ui.setWidget("workforce", renderWidget(work));
        ctx.ui.setStatus("workforce", `${work.issue.id}: ${work.issue.openCount} open`);
      }
    } catch (error) { degrade(ctx, "before_agent_start", error); }
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const session = sessionId(ctx);
    try {
      toolCounts.set(session, (toolCounts.get(session) ?? 0) + 1);
      const toolChannels = channelsForTool(event.toolName, event.args);
      const counts = recordChannels(channels.get(session) ?? emptyChannels(), toolChannels, event.isError);
      channels.set(session, counts);
      ledgerTool(ctx.cwd, session, currentIssue.get(session), event.toolName,
        event.args, event.isError, toolChannels, counts, event.durationMs);
    } catch (error) { degrade(ctx, "tool_execution_end", error); }
  });

  pi.on("turn_end", async (event, ctx) => {
    const session = sessionId(ctx);
    const issueId = currentIssue.get(session);
    const reply = assistantText(event.message);
    try {
      ledgerTurnEnd(ctx.cwd, session, issueId, reply, toolCounts.get(session) ?? 0,
        channels.get(session) ?? emptyChannels());
      if (!issueId) return;
      const work = loadLatestWork(ctx.cwd, session);
      if (!work || work.issue.id !== issueId) return;
      const issue = loadIssue(ctx.cwd, session, issueId);
      const key = `${session}.${issueId}`;
      if (!gateDisabled) {
        const corrected = correctedIssues.has(key);
        const input = { required: issue.senses, counts: channels.get(session), reply,
          corrected, openCount: openCount(work.asks) };
        const decision = evaluateGate(input);
        if (decision.action !== "none") {
          if (decision.action === "continue") {
            persistGate(ctx.cwd, session, issueId, "continue", input, decision.missing);
            correctedIssues.add(key);
            return {
              entries: [...event.entries, { type: "custom_message", customType: "workforce-gate-correction",
                content: correctionText(issueId, decision.missing), display: false }],
              continue: true,
            };
          }
          if (decision.action === "complete") {
            let juryOk = true;
            if (corrected && !juryDisabled) {
              const verdict = await runJury(ctx.cwd, session, issue, work.asks.prompt, reply,
                JSON.stringify({ counts: channels.get(session), tools: toolCounts.get(session) ?? 0 }),
                true, `${ctx.model.provider}/${ctx.model.id}`, ctx.thinkingLevel);
              if (verdict) {
                notify(ctx, `Workforce jury ${issueId}: ${verdict.ok} — ${verdict.reason}`, verdict.ok === "yes" ? "info" : "warning");
                juryOk = verdict.ok === "yes";
              }
            }
            if (!juryOk) {
              persistGate(ctx.cwd, session, issueId, "incomplete", input, []);
              notify(ctx, `Workforce ${issueId}: jury did not approve closure; asks remain open.`, "warning");
              return;
            }
            const persisted = persistGate(ctx.cwd, session, issueId, "complete", input, decision.missing);
            const changed = closeWithGate(ctx.cwd, session, issueId, persisted.evidenceRef);
            const updated = loadLatestWork(ctx.cwd, session);
            if (updated && ctx.hasUI) {
              ctx.ui.setWidget("workforce", renderWidget(updated));
              ctx.ui.setStatus("workforce", `${updated.issue.id}: ${updated.issue.openCount} open`);
              ctx.ui.notify(`Workforce ${issueId}: ${changed} ask(s) closed with ${persisted.record.id}`, "info");
            }
            return;
          }
          persistGate(ctx.cwd, session, issueId, decision.action, input, decision.missing);
          notify(ctx, `Workforce ${issueId}: ${decision.reason ?? "gate degraded"}`, "warning");
          return;
        }
      }
      if (loopDisabled) return;
      const loop = loops.get(session);
      if (!loop) return;
      const next = nextLoopStep(loop, work.asks);
      if (next.action === "stop") {
        if (next.reason === "cap") notify(ctx, `Workforce ${issueId}: plan/work cap ${loop.cap} reached; choose the next action.`, "warning");
        return;
      }
      return {
        entries: [...event.entries, { type: "custom_message", customType: `workforce-${next.reason ?? "loop"}`,
          content: next.content!, display: false }],
        continue: true,
      };
    } catch (error) { degrade(ctx, "turn_end", error); }
  });

  pi.registerCommand("workforce", {
    description: "Show this session's checksummed Workforce issue and open asks, or update the install",
    handler: async (args, ctx) => {
      if (args.trim() === "update" || args.trim().startsWith("update ")) {
        try {
          const tokens = args.trim().split(/\s+/).slice(1);
          const helper = [
            join(ctx.cwd, ".pi", "workforce", "bin", "workforce_update.py"),
            join(process.env.PI_CODING_AGENT_DIR ?? "", "workforce", "bin", "workforce_update.py"),
          ].find((path) => existsSync(path));
          if (!helper) throw new Error("update helper unavailable; re-run the one-line installer");
          const output = execFileSync("python3", [helper, ...tokens], {
            cwd: ctx.cwd, env: process.env, encoding: "utf8", timeout: 180000,
          });
          notify(ctx, (output.trim() || "Workforce update completed") + "\nRestart Pi or use /reload to load updated files.");
        } catch (error) { degrade(ctx, "workforce_update", error); }
        return;
      }
      try {
        const work = loadLatestWork(ctx.cwd, sessionId(ctx));
        const lines = renderCommand(work);
        if (ctx.hasUI) {
          ctx.ui.notify(lines.join("\n"), "info");
          if (work) ctx.ui.setWidget("workforce", renderWidget(work));
        } else process.stderr.write(lines.join("\n") + "\n");
      } catch (error) { degrade(ctx, "workforce_command", error); }
    },
  });

  pi.registerCommand("workforce-handoff", {
    description: "Load a versioned handoff items.json into the current work list",
    handler: async (args, ctx) => {
      try {
        const work = loadLatestWork(ctx.cwd, sessionId(ctx));
        if (!work) throw new Error("no current issue");
        const jobs = resolve(paths(ctx.cwd).jobs);
        const file = resolve(ctx.cwd, args.trim());
        const rel = relative(jobs, file);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("handoff must be inside .pi/workforce/jobs");
        const handoff = loadHandoff(file);
        const source = file.slice(jobs.length + 1).replace(/\\/g, "/");
        const added = appendAskItems(ctx.cwd, sessionId(ctx), work.issue.id, handoffAskItems(handoff, source));
        notify(ctx, `Workforce handoff: ${added} row(s) added`);
      } catch (error) { degrade(ctx, "workforce_handoff", error); }
    },
  });

  pi.registerCommand("workforce-blueprint", {
    description: "Load the current blueprint section's open steps before any human gate",
    handler: async (args, ctx) => {
      try {
        const work = loadLatestWork(ctx.cwd, sessionId(ctx));
        if (!work) throw new Error("no current issue");
        const root = resolve(ctx.cwd);
        const file = resolve(ctx.cwd, args.trim());
        const rel = relative(root, file);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("blueprint must be inside the project");
        const steps = currentBlueprintSteps(readBytesNoFollow(file).toString("utf8"));
        const added = appendAskItems(ctx.cwd, sessionId(ctx), work.issue.id, blueprintAskItems(steps, rel));
        notify(ctx, `Workforce blueprint: ${added} row(s) added`);
      } catch (error) { degrade(ctx, "workforce_blueprint", error); }
    },
  });

  pi.registerCommand("org", {
    description: "Show available Workforce agent handbooks and roles",
    handler: async (_args, ctx) => {
      try {
        const agents = discoverAgents(ctx.cwd);
        if (!agents.length) return notify(ctx, "Workforce org: no agent handbooks found.", "warning");
        const lines = ["Workforce org", ...agents.map((agent) =>
          `- ${agent.name} (${agent.readonly ? "readonly" : "write"}, spawn=${agent.spawn}): ${agent.description}`)];
        notify(ctx, lines.join("\n"));
      } catch (error) { degrade(ctx, "org_command", error); }
    },
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const session = sessionId(ctx);
    currentIssue.delete(session);
    toolCounts.delete(session);
    channels.delete(session);
    loops.delete(session);
  });
}
