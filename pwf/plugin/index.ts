/** Pi Workforce: work tree, one-shot gate, bounded plan/work loop, and question UI. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAgents } from "./agents.ts";
import { openCount } from "./asks.ts";
import { blueprintAskItems, currentBlueprintSteps } from "./blueprint.ts";
import { asksLine, itemDone, opensIssue } from "./checklist.ts";
import { discoverJobs } from "./heal.ts";
import { channelsForTool, hitForKind, isWriteTool, SENSES } from "./classify.ts";
import { blockingSenses, correctionText, decide as decideGate, evaluateGate, persistGate, planCheck } from "./gate.ts";
import { registerGuards } from "./guards.ts";
import { handoffAskItems, loadHandoff } from "./handoff.ts";
import { absorbAllSessionChecklists, absorbSessionChecklist, appendAskItems, carriedFor, checklistPrompt, createIssue, loadIssue, loadLatestWork, loadSessionIssues, markReminderDue } from "./issues.ts";
import { composePrompt, continuationReason, runJuror, shouldContinue, verdictRecord, type EvidenceRow } from "./jury.ts";
import { emptyChannels, ledgerDegraded, ledgerInput, ledgerTool, ledgerTurnEnd, recordChannels } from "./ledger.ts";
import { readMemory } from "./memory.ts";
import { registerQuestionTool } from "./question.ts";
import { registerNestedStepCap, registerSubagentTool } from "./subagent.ts";
import { appendOwnedJsonl, paths, readBytesNoFollow, withStateLock } from "./state.ts";
import { claimTrips, gateTrips, loadThresholds, seat, sampleRate } from "./seating.ts";
import { unfinished } from "./stop.ts";
import { initialLoopState, liveItems, nextLoopStep, type LoopState } from "./worklist-continue.ts";
import { renderCommand, renderSystemSection, renderVisibleList, renderWidget } from "./worklist.ts";
import { renderStop as renderWidenStop } from "./widenline.ts";
import { renderVisible as renderJuryVisible } from "./juryline.ts";
import { groundingLine } from "./stoplines.ts";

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
  const toolArgs = new Map<string, any>();
  const channels = new Map<string, ReturnType<typeof emptyChannels>>();
  const evidence = new Map<string, EvidenceRow[]>();
  const changedTree = new Map<string, boolean>();
  const correctedIssues = new Set<string>();
  const asksSent = new Set<string>();
  const skipGateTurn = new Set<string>();
  const juryRounds = new Map<string, number>();
  const loops = new Map<string, LoopState>();
  const gateDisabled = process.env.PI_WORKFORCE_GATE === "off" || process.env.OWF_GATE === "off";
  const juryDisabled = process.env.PI_WORKFORCE_JURY === "off" || process.env.OWF_JURY === "off";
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
    process.env.PI_WORKFORCE_SESSION_ID = session;
    process.env.PI_WORKFORCE_PROJECT_DIR = ctx.cwd;
    try {
      absorbAllSessionChecklists(ctx.cwd, session);
      const admitted = opensIssue(event.text);
      const work = admitted ? createIssue(ctx.cwd, session, event.text)
        : loadLatestWork(ctx.cwd, session);
      if (!work) return { action: "continue" };
      currentIssue.set(session, work.issue.id);
      toolCounts.set(session, 0);
      channels.set(session, emptyChannels());
      evidence.set(session, []);
      changedTree.set(session, false);
      juryRounds.set(session, 0);
      asksSent.delete(session);
      loops.set(session, initialLoopState(work.issue.id,
        Number(process.env.PI_WORKFORCE_LOOP_CAP ?? 25)));
      ledgerInput(ctx.cwd, session, event.source, event.text, work.issue.id);
    } catch (error) { degrade(ctx, "input", error); }
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    const session = sessionId(ctx);
    process.env.PI_WORKFORCE_SESSION_ID = session;
    process.env.PI_WORKFORCE_PROJECT_DIR = ctx.cwd;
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
      const view = { ...work, carried: carriedFor(ctx.cwd, session, work.issue.id) };
      _event.systemPromptOptions.sections["workforce"] = renderSystemSection(view)
        + "\nUse the question tool when human input is required; a question stops the work-list loop."
        + "\n" + checklistPrompt(ctx.cwd, session, work.issue.id);
      _event.systemPromptOptions.sections["workforce-work-list"] =
        "Show this work list as the first text of your reply, before any next tool call:\n" +
        renderVisibleList(view);
      const agents = discoverAgents(ctx.cwd);
      if (agents.length) {
        _event.systemPromptOptions.sections["workforce-org"] = agents
          .map((agent) => `- ${agent.name} (${agent.readonly ? "readonly" : "write"}, spawn=${agent.spawn}): ${agent.description}`)
          .join("\n");
      }
      const jobs = discoverJobs(ctx.cwd);
      if (jobs.note) _event.systemPromptOptions.sections["workforce-jobs"] = jobs.note;
      const memory = readMemory(ctx.cwd);
      if (memory.error) degrade(ctx, "memory", new Error(memory.error));
      else if (memory.lines.length) {
        _event.systemPromptOptions.sections["workforce-memory"] = memory.lines.map((line) => `- ${line}`).join("\n");
      }
      if (ctx.hasUI) {
        ctx.ui.setWidget("workforce", renderWidget(view));
        ctx.ui.setStatus("workforce", `${work.issue.id}: ${openCount(work.asks)} open`);
      }
    } catch (error) { degrade(ctx, "before_agent_start", error); }
  });

  pi.on("tool_call", async (event, _ctx) => {
    if (event.toolCallId) toolArgs.set(event.toolCallId, event.input);
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const session = sessionId(ctx);
    try {
      toolCounts.set(session, (toolCounts.get(session) ?? 0) + 1);
      const args = toolArgs.get(event.toolCallId) ?? (event as any).args ?? (event as any).input ?? {};
      toolArgs.delete(event.toolCallId);
      const toolChannels = channelsForTool(event.toolName, args);
      const counts = recordChannels(channels.get(session) ?? emptyChannels(), toolChannels, event.isError);
      channels.set(session, counts);
      if (isWriteTool(event.toolName) && !event.isError) changedTree.set(session, true);
      evidence.get(session)?.push({ name: event.toolName, status: event.isError ? "error" : "completed",
        input: args, output: (event as any).result ?? "" });
      ledgerTool(ctx.cwd, session, currentIssue.get(session), event.toolName,
        args, event.isError, toolChannels, counts, event.durationMs);
    } catch (error) { degrade(ctx, "tool_execution_end", error); }
  });

  pi.on("turn_end", async (event, ctx) => {
    const session = sessionId(ctx);
    const issueId = currentIssue.get(session);
    const reply = assistantText(event.message);
    try {
      const sessionChannels = channels.get(session) ?? emptyChannels();
      ledgerTurnEnd(ctx.cwd, session, issueId, reply, toolCounts.get(session) ?? 0, sessionChannels);
      if (!issueId) return;
      absorbSessionChecklist(ctx.cwd, session, issueId);
      const work = loadLatestWork(ctx.cwd, session);
      if (!work || work.issue.id !== issueId) return;
      const issue = loadIssue(ctx.cwd, session, issueId);
      // Pi fires turn_end after every model response; only a finished reply is judged.
      if (Array.isArray((event as any).toolResults) && (event as any).toolResults.length > 0) return;
      markReminderDue(ctx.cwd, session, issueId);
      const key = `${session}.${issueId}`;
      const numericCounts: Record<string, number> = Object.fromEntries(
        SENSES.map((sense) => [sense, sessionChannels[sense]?.successes ?? 0]));
      const evidenceRows = evidence.get(session) ?? [];
      const claim = claimTrips({ reply, evidence: evidenceRows, injected: Boolean(issue.injected),
        testimony: issue.injected ? (work.asks.prompt || issue.ask || "") : "" });
      const trips = claim.trips;
      const gateKinds = issue.kinds.map((kind) => hitForKind(kind)).filter(Boolean) as any[];
      const askForGate = { injected: Boolean(issue.injected),
        kinds: gateKinds.concat(gateTrips(trips)) };
      const line = asksLine(work.asks.prompt || issue.ask || "", reply);
      const neededSenses = blockingSenses(askForGate);
      const missingSenses = neededSenses.filter((sense) => (numericCounts[sense] ?? 0) <= 0);
      const stopLine = groundingLine(evidenceRows) + "\n" + renderWidenStop({
        turn: (event as any).turnIndex ?? (event as any).turn ?? null,
        kinds: issue.kinds, needed: neededSenses, missing: missingSenses,
        sampled: false, asks: line || null,
      });
      event.entries.push({ type: "custom_message", customType: "workforce-stop",
        content: stopLine, display: true });
      const gateSkipped = skipGateTurn.delete(session);
      const loop = loops.get(session);
      const running = issue.spawns.filter((spawn) => spawn.state === "running").length;
      const promise = unfinished(reply, { running });
      if (promise) {
        skipGateTurn.add(session);
        return {
          entries: [...event.entries, { type: "custom_message", customType: "workforce-promise",
            content: "You said you would " + promise + ", and the turn ended. Do it now, or present " +
              "the user with the choice if the work cannot continue without one.", display: true }],
          continue: true,
        };
      }
      if (line && !asksSent.has(key)) {
        asksSent.add(key);
        skipGateTurn.add(session);
        return {
          entries: [...event.entries, { type: "custom_message", customType: "workforce-asks",
            content: "Stop hook reported a problem:\n" + line, display: true }], continue: true,
        };
      }
      if (!gateDisabled && !gateSkipped) {
        // The plan turn names its row and intended action before work starts.
        if (loop && loop.phase === "plan" && loop.planned && reply.trim()) {
          const bad = planCheck(reply, loop.planned);
          if (bad) {
            skipGateTurn.add(session);
            return {
              entries: [...event.entries, { type: "custom_message", customType: "workforce-plan-correction",
                content: "Stop hook reported a problem:\n" + bad, display: true }],
              continue: true,
            };
          }
        }
        const decision = decideGate({ ask: askForGate, counts: numericCounts, continuation: false, enabled: true });
        if (decision.block) {
          const input = { required: issue.senses as any, counts: sessionChannels, reply,
            corrected: false, openCount: openCount(work.asks) };
          persistGate(ctx.cwd, session, issueId, "continue", input, decision.missing as any);
          skipGateTurn.add(session);
          return {
            entries: [...event.entries, { type: "custom_message", customType: "workforce-gate-correction",
              content: "Stop hook reported a problem:\n" + (decision.reason || correctionText(issueId, decision.missing as any)), display: true }],
            continue: true,
          };
        }
      }
      if (!juryDisabled) {
        try {
          const thresholds = loadThresholds();
          const blind = sampleRate("OWF_BLIND_SAMPLE", thresholds?.samples?.blind ?? 20);
          const audit = sampleRate("OWF_AUDIT_SAMPLE", thresholds?.samples?.audit ?? 5);
          const decision = seat({
            ask: { injected: Boolean(issue.injected), senses: issue.senses, kinds: gateKinds },
            reply, testimony: issue.injected ? (work.asks.prompt || "") : "",
            injected: Boolean(issue.injected), evidence: evidenceRows,
            blind, audit, changedTree: Boolean(changedTree.get(session)),
          });
          if (decision.seats.length) {
            const rounds = juryRounds.get(session) ?? 0;
            if (rounds >= 3) {
              notify(ctx, `Workforce jury ${issueId}: cap 3 reached; ask remains open.`, "warning");
            } else {
              const asksList = work.asks.items.filter((item) => !item.fallback && !item.channel)
                .map((item) => ({ ask: item.ask, status: item.status }));
              const docket = { senses: decision.seats, asks: asksList.length > 1 ? asksList : [] };
              const askText = work.asks.prompt || issue.ask || "";
              const prompt = composePrompt({ ask: { prompt: askText, kinds: issue.kinds,
                senses: issue.senses }, reply, evidence: evidenceRows, docket });
              const result = await runJuror({ cwd: ctx.cwd,
                agentDir: process.env.PI_CODING_AGENT_DIR!, sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR,
                model: `${ctx.model.provider}/${ctx.model.id}`, thinking: ctx.thinkingLevel, prompt });
              const record = verdictRecord({ sessionID: session, agent: "juror",
                docket: decision.seats, trips: decision.trips, seats: decision.seats,
                sampled: decision.sampled, verdict: result.verdict, diagnostic: result.diagnostic,
                exit: result.exit ?? undefined, promptChars: prompt.length });
              const target = join(paths(ctx.cwd).jury, `${session}.${issueId}.jsonl`);
              withStateLock(ctx.cwd, () => appendOwnedJsonl(ctx.cwd, target, record, "pwf/plugin/jury.ts:runJury"));
              const juryText = renderJuryVisible(record);
              if (juryText) event.entries.push({ type: "custom_message", customType: "workforce-jury",
                content: juryText, display: true });
              if (result.verdict) notify(ctx, `Workforce jury ${issueId}: ${result.verdict.ok} — ${result.verdict.reason}`,
                result.verdict.ok === "yes" ? "info" : "warning");
              if (shouldContinue(result.verdict)) {
                juryRounds.set(session, rounds + 1);
                if (rounds + 1 < 3) {
                  return {
                    entries: [...event.entries, { type: "custom_message", customType: "workforce-jury-no",
                      content: "Stop hook reported a problem:\n" + continuationReason(result.verdict!, [], undefined, numericCounts), display: true }],
                    continue: true,
                  };
                }
              } else {
                juryRounds.set(session, 0);
              }
            }
          }
        } catch (error) { degrade(ctx, "jury", error); }
      }
      if (loopDisabled || !loop) return { entries: event.entries };
      const sessionIssues = loadSessionIssues(ctx.cwd, session);
      const normAsk = (value: unknown) => String(value || "").replace(/\s+/g, " ").trim();
      const currentRows = liveItems(work.asks, issue);
      const currentKeys = new Set(currentRows.map((row: any) => normAsk(row.ask)));
      const carriedOpen = (work.asks.carried ?? []).filter((row: any) => {
        if (!row || typeof row.ask !== "string" || !row.ask.trim() || row.issue === issueId) return false;
        const askKey = normAsk(row.ask);
        if (!askKey || currentKeys.has(askKey)) return false;
        const status = String(row.status || "open").trim().toLowerCase();
        if (["done", "answered", "dropped", "standing", "blocked", "superseded", "tracked"].includes(status)) return false;
        const home = sessionIssues.find((candidate) => candidate.id === row.issue);
        if (!home || home.state !== "open") return false;
        const homeItem = (home.items ?? []).find((candidate: any) =>
          candidate && !candidate.channel && normAsk(candidate.ask) === askKey);
        if (homeItem && (itemDone(homeItem) ||
            ["standing", "blocked"].includes(String(homeItem.status || "").trim().toLowerCase()))) return false;
        return true;
      });
      const liveAsks = { ...work.asks, items: currentRows.concat(carriedOpen) } as typeof work.asks;
      const next = nextLoopStep(loop, liveAsks, reply, running);
      if (next.action === "stop") {
        if (next.reason === "cap") notify(ctx, `Workforce ${issueId}: plan/work cap ${loop.cap} reached; choose the next action.`, "warning");
        return { entries: event.entries };
      }
      return {
        entries: [...event.entries, { type: "custom_message", customType: `workforce-${next.reason ?? "loop"}`,
          content: next.content!, display: false }],
        continue: true,
      };
    } catch (error) { degrade(ctx, "turn_end", error); }
  });

  pi.registerCommand("workforce", {
    description: "Show this session's checksummed Workforce issue and open asks, or route a Workforce command",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (trimmed === "update" || trimmed.startsWith("update ")) {
        try {
          const tokens = trimmed.split(/\s+/).slice(1);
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
      const tokens = trimmed ? trimmed.split(/\s+/) : [];
      const first = tokens[0] ?? "";
      const orgCommands = new Set(["audit", "org", "hire", "roster", "checksums", "conform",
        "companion", "ratchet", "stamp", "legacy", "ledger", "issues"]);
      if (orgCommands.has(first)) {
        try {
          const helper = [
            join(ctx.cwd, ".pi", "workforce", "bin", "org_engine.py"),
            join(process.env.PI_CODING_AGENT_DIR ?? "", "workforce", "bin", "org_engine.py"),
          ].find((path) => existsSync(path));
          if (!helper) throw new Error("org engine unavailable; re-run the installer");
          const argv = [helper, ...tokens];
          if (!tokens.includes("--project")) argv.push("--project", ctx.cwd);
          const output = execFileSync("python3", argv, { cwd: ctx.cwd, env: process.env,
            encoding: "utf8", timeout: 180000 });
          notify(ctx, output.trim() || `Workforce ${first} completed`);
        } catch (error: any) {
          const detail = error?.stdout ? String(error.stdout).trim() : "";
          if (detail) notify(ctx, detail, "warning"); else degrade(ctx, `workforce_${first}`, error);
        }
        return;
      }
      if (first === "release" || first === "handoff") {
        try {
          const script = `${first}_engine.py`;
          const helper = [
            join(ctx.cwd, ".pi", "workforce", "bin", script),
            join(process.env.PI_CODING_AGENT_DIR ?? "", "workforce", "bin", script),
          ].find((path) => existsSync(path));
          if (!helper) throw new Error(`${first} helper unavailable; re-run the installer`);
          const output = execFileSync("python3", [helper, ...tokens.slice(1)], { cwd: ctx.cwd,
            env: process.env, encoding: "utf8", timeout: 180000 });
          notify(ctx, output.trim() || `Workforce ${first} completed`);
        } catch (error: any) {
          const detail = error?.stderr ? String(error.stderr).trim() : "";
          if (detail) notify(ctx, detail, "warning"); else degrade(ctx, `workforce_${first}`, error);
        }
        return;
      }
      const skills: Record<string, string> = {
        "text-eval": "text-eval", "code-eval": "code-evaluator",
        "security-evaluator": "security-evaluator", "ui-design": "ui-design",
        "app-demo": "app-demo", "build-as-you-go": "build-as-you-go",
        "decompile": "decompile", "notebooklm-prep": "notebooklm-prep",
        "reconcile-memory": "reconcile-memory", "records-code-map": "records-code-map",
        "shared-artifact": "shared-artifact", "timezone": "timezone",
        "working-files": "working-files", "handoff": "handoff",
        "blueprint": "blueprint",
      };
      if (first === "wrap") {
        const rest = trimmed.slice(first.length).trim();
        await pi.sendUserMessage("/wrap" + (rest ? " " + rest : ""), { expandPromptTemplates: true });
        return;
      }
      if (first && skills[first]) {
        const command = "/skill:" + skills[first] + (trimmed.slice(first.length).trim() ? " " + trimmed.slice(first.length).trim() : "");
        await pi.sendUserMessage(command, { expandPromptTemplates: true });
        return;
      }
      try {
        const work = loadLatestWork(ctx.cwd, sessionId(ctx));
        const view = work ? { ...work, carried: carriedFor(ctx.cwd, sessionId(ctx), work.issue.id) } : work;
        const lines = renderCommand(view);
        if (ctx.hasUI) {
          ctx.ui.notify(lines.join("\n"), "info");
          if (view) ctx.ui.setWidget("workforce", renderWidget(view));
        } else process.stderr.write(lines.join("\n") + "\n");
      } catch (error) { degrade(ctx, "workforce_command", error); }
    },
  });

  pi.registerCommand("handoff", {
    description: "Write or pick up a Workforce handoff through the handoff skill",
    handler: async (args) => {
      const command = ("/skill:handoff" + (args.trim() ? " " + args.trim() : "")).trim();
      await pi.sendUserMessage(command, { expandPromptTemplates: true });
    },
  });

  pi.registerCommand("blueprint", {
    description: "Author, track, or revise a blueprint through the blueprint skill",
    handler: async (args) => {
      const command = ("/skill:blueprint" + (args.trim() ? " " + args.trim() : "")).trim();
      await pi.sendUserMessage(command, { expandPromptTemplates: true });
    },
  });

  pi.registerCommand("workforce-handoff", {
    description: "Load a versioned handoff into the current work list",
    handler: async (args, ctx) => {
      try {
        const session = sessionId(ctx);
        const work = loadLatestWork(ctx.cwd, session);
        if (!work) throw new Error("no current issue");
        const jobs = resolve(paths(ctx.cwd).jobs);
        const tokens = args.trim().split(/\s+/).filter(Boolean);
        if (!tokens.length) throw new Error("handoff path required");
        const rawPath = resolve(ctx.cwd, tokens[0]);
        const folder = rawPath.endsWith("items.json") ? dirname(rawPath) : rawPath;
        const rel = relative(jobs, folder);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("handoff must be inside .pi/workforce/jobs");
        const asksPath = join(paths(ctx.cwd).asks, `${session}.${work.issue.id}.json`);
        const helper = [
          join(ctx.cwd, ".pi", "workforce", "bin", "handoff_engine.py"),
          join(process.env.PI_CODING_AGENT_DIR ?? "", "workforce", "bin", "handoff_engine.py"),
        ].find((path) => existsSync(path));
        if (!helper) throw new Error("handoff helper unavailable; re-run the installer");
        const output = execFileSync("python3", [helper, "load", folder, "--asks", asksPath, ...tokens.slice(1)],
          { cwd: ctx.cwd, env: process.env, encoding: "utf8", timeout: 60000 });
        absorbSessionChecklist(ctx.cwd, session, work.issue.id);
        notify(ctx, output.trim() || "Workforce handoff loaded");
      } catch (error: any) {
        const detail = error?.stderr ? String(error.stderr).trim() : "";
        if (detail) notify(ctx, detail, "warning"); else degrade(ctx, "workforce_handoff", error);
      }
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
