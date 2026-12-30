/** Pi Workforce: work tree, one-shot gate, bounded plan/work loop, and question UI. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { activityCounts, listSessionScripts } from "./activity.ts";
import { AGENT_LIST_WIDGET, MAIN_AGENT_ID, createAgentListState, createAgentListWidgetComponent, formatStoppedAgentLine, formatStoppedAgentsLine, renderAgentListLines, syncAgentListState, type AgentListState } from "./agents-ui.ts";
import { installAgentListEditor, type AgentListEditorBinding } from "./agent-editor.ts";
import { AgentViewComponent, agentOverlayOptions, withRetainedAgentSnapshots, type MainPromptNotice } from "./agent-view.ts";
import { discoverAgents, type BrokenHandbook } from "./agents.ts";
import { openCount } from "./asks.ts";
import { asksPathFor, captureAsks, checkAsksFile, recoverAsksFile, resolveAsksTarget } from "./asks-recovery.ts";
import { blueprintAskItems, blueprintToLoad, currentBlueprintSteps } from "./blueprint.ts";
import { agentSpawnIdFor, asksLine, countAsks, HOLD_LINE, isUserHeld, itemDone, openFallbackCount, opensIssue, releaseUnchecked, sideQuestion, statusWord } from "./checklist.ts";
import { discoverJobs } from "./heal.ts";
import { channelsForTool, hitForKind, isWriteTool, SENSES } from "./classify.ts";
import { AGENT_DIR_VARIABLE, agentDir, ownProgram, ownPrompt } from "./config.ts";
import { askOwnSettings, confirmModelChoice } from "./model-consent.ts";
import { askModelPicks } from "./model-picker.ts";
import { brokenHandbookLines, loadModelModes, modelModesPaths, questionFirst, renderModelModeStatus, scopedModeCommand, setModelMode, type ModelConsentQuestion, type ModelMode, type ModelModeScope, type ModelPicks } from "./model-modes.ts";
import { delegationReminder, file_change, inChildSession, isCountedTool, isSubagentTool, INLINE_REASON, REMINDER_EVERY, workItemIdentity, type WorkItemGuardState } from "./dispatch-guard.ts";
import { blockerScope, blockingSenses, claimWidenFire, correctionText, decide as decideGate, evaluateGate, persistGate, planCheck, reasonFor, widenFireKey } from "./gate.ts";
import { listInstruments, unusedInstruments, usedSources } from "./instruments.ts";
import { registerBashToolOverride } from "./bash-tool.ts";
import { screenText, splitQuoted } from "./short-text.ts";
import { registerCodeOrigin } from "./code-origin.ts";
import { registerGuards } from "./guards.ts";
import { registerClaudeHooks } from "./hooks.ts";
import { registerClaudeSessionHooks, registerClaudeStopHooks } from "./session-hooks.ts";
import { handoffAskItems, loadHandoff } from "./handoff.ts";
import { cameWithRepository, handoffToLoad, onCommandLine, registerHandoffModel } from "./handoff-model.ts";
import { absorbAllSessionChecklists, absorbSessionChecklist, appendAskItems, carriedDocket, carriedFor, checklistPrompt, createIssue, earlierRepliesOf, fullAskFor, issueAskFull, issueHasOpenWork, issueIsAnswered, loadAskFile, loadIssue, loadLatestWork, loadSessionIssues, markAskRow, markReminderDue, openCountFor, openWrittenRow, queueForSession, recordAnswerReply, recordQuestionReply, repliedQuestion, recordIssueReply, releaseUserHeld, replyDigest, resolveCurrentWork, resolvePeerShow, updateQueueItem, writeQueueFile, finishedReleasedRows, holdUnasked, noteHoldAsked, settleReleased, type Go, type TypedText } from "./issues.ts";
import { continuationReason, INCIDENT_QUESTIONS, incidentJurors, isJudged, judgeAndRecord, recordEnd, shouldContinue, turnsElsewhere, verdictRecord, type EvidenceRow, type SessionRecord } from "./jury.ts";
import { emptyChannels, ledgerInput, ledgerPrintDropped, ledgerTool, ledgerTurnEnd, recordChannels } from "./ledger.ts";
import { readMemory } from "./memory.ts";
import { startOneCopy } from "./one-copy.ts";
import { registerQuestionTool } from "./question.ts";
import { bindReportContext, currentReportContext, reportDegrade, reportNotice } from "./report.ts";
import { DELEGATION_GUIDANCE, registerNestedStepCap, registerSubagentTool, WAITING_ROW_GUIDANCE, type LiveAgentSnapshot } from "./subagent.ts";
import { registerChildModelCheck } from "./child-model.ts";
import { registerChildStuckCheck } from "./child-stuck.ts";
import { appendOwnedJsonl, linkedFolder, paths, readBytesNoFollow, readJsonFile, recordsLink, safeId, sha256, tellLinkedFolder, withStateLock, writeOwnedJson } from "./state.ts";
import { causeAskBlocker, claimTrips, evidenceHearing, failedAttempt, failedWebSearch, gateTrips, hasLimitText, hasWebSearchTool, loadThresholds, seat, sampleRate } from "./seating.ts";
import { declaredHold, unfinished } from "./stop.ts";
import { initialLoopState, isHandoff, lastTurn, listNews, shouldContinue as shouldContinueQueue, type LoopState } from "./worklist-continue.ts";
import { HEAD, WAITING, fileRows, heldByAgent, rowKey, signature, workable } from "./queue.ts";
import { agentSayShowIds } from "./peer.ts";
import { modelRowName, normalizeAgentDescription, renderCommand, renderSystemSection, renderVisibleList, renderWidget, shortAgentDescription, shortRowText } from "./worklist.ts";
import { renderStop as renderWidenStop } from "./widenline.ts";
import { staleHandoffLine } from "./stale.ts";
import { groundingLine } from "./stoplines.ts";
import { HANDOFF_ENTRY_TYPE, JURY_ENTRY_TYPE, JUDGE_STATUS_KEY, STOP_ENTRY_TYPE, WHY_ENTRY_TYPE, registerTuiLineRenderers, stopEntryData, verdictEntryData, whyEntryData } from "./tui-lines.ts";

function assistantText(message: any): string {
  if (!Array.isArray(message?.content)) return "";
  return message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
}

function oneLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

const RUNNING_STATUS_RX = /\b(?:still\s+(?:running|working|going|in\s+progress|at\s+it)|has\s+not\s+(?:ended|finished|completed|returned)|hasn['’]t\s+(?:ended|finished|completed|returned)|not\s+yet\s+(?:ended|finished|completed|done|returned)|is\s+not\s+(?:done|finished|complete|completed)|in\s+progress|under\s*way|waiting\s+(?:on|for)|holding\s+(?:for|until|on)|logs?\s+ends?\s+at|tick\s+\d+)\b/i;

function replyOnlyReportsRunning(reply: string): boolean {
  const text = String(reply || "").trim();
  if (!text) return false;
  if (declaredHold(text, { running: 1 })) return true;
  return RUNNING_STATUS_RX.test(text);
}

interface AsksRepairInfo {
  path: string;
  issueId: string;
  message: string;
  source?: string;
}

function toolResultText(result: any): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return result == null ? "" : String(result);
  const textOf = (parts: any) => Array.isArray(parts)
    ? parts.filter((part: any) => part && typeof part.text === "string").map((part: any) => part.text).join("\n")
    : "";
  const content = textOf(result.content);
  if (content) return content;
  if (typeof result.output === "string") return result.output;
  if (typeof result.text === "string") return result.text;
  const details = result.details;
  if (details && typeof details === "object") {
    if (typeof details.output === "string") return details.output;
    if (typeof details.text === "string") return details.text;
    const nested = textOf(details.content);
    if (nested) return nested;
  }
  return "";
}

function toolResultStatus(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const details = (result as any).details;
  if (details && typeof details === "object" && typeof details.status === "string") return details.status;
  if (typeof (result as any).status === "string") return (result as any).status;
  return undefined;
}

interface AgentOverlayController {
  openId: string;
  component: AgentViewComponent;
  requestRender: () => void;
  close: () => void;
  listAgents: () => any[];
}

export default function workforce(pi: ExtensionAPI): void {
  startOneCopy(pi, start);
}

function start(pi: ExtensionAPI): void {
  process.env.PWF_WORKFORCE_EXTENSION = fileURLToPath(import.meta.url);
  // A shell line of a skill uses the variable as it is; a ~ in it would be a folder of the project there.
  if (process.env[AGENT_DIR_VARIABLE]) process.env[AGENT_DIR_VARIABLE] = agentDir();
  registerTuiLineRenderers(pi);
  let activityChanged: ((ctx: ExtensionContext, session: string, reason?: string) => void) | undefined;
  const reportActivityChange = (ctx: any, session: string, reason?: string) => {
    activityChanged?.(ctx, session, reason);
  };
  let agentsChanged: ((ctx: ExtensionContext, session: string, agents: LiveAgentSnapshot[]) => void) | undefined;
  const reportAgentsChange = (ctx: any, session: string, agents: LiveAgentSnapshot[]) => {
    agentsChanged?.(ctx, session, agents);
  };
  const tuiMode = (ctx: ExtensionContext): boolean => Boolean(ctx && ctx.mode === "tui" && ctx.hasUI);
  const appendTuiEntry = (ctx: ExtensionContext, customType: string, data: any): void => {
    if (!tuiMode(ctx)) return;
    const api: any = pi as any;
    if (typeof api.appendEntry !== "function") return;
    try { api.appendEntry(customType, data); }
    catch (error) { degrade(ctx, "tui_entry", error); }
  };
  const setJudgeStatus = (ctx: ExtensionContext, message: string | undefined): void => {
    if (!ctx?.hasUI) return;
    try { (ctx.ui as any)?.setStatus?.(JUDGE_STATUS_KEY, message === undefined ? undefined : screenText(message)); } catch { /* status advisory */ }
  };
  const judgeReadingStatus = (seats: unknown, fallback: unknown): string => {
    const list = Array.isArray(seats) ? seats.filter(Boolean).map((seat) => String(seat)) : [];
    const raw = list.length ? list.join(", ") : (oneLine(fallback) || "reply");
    const label = raw.length > 60 ? raw.slice(0, 57) + "..." : raw;
    return "Judge is reading: " + label;
  };
  const liveAgents = new Map<string, LiveAgentSnapshot[]>();
  const agentListStates = new Map<string, AgentListState>();
  const agentEditorBindings = new Map<string, AgentListEditorBinding>();
  const agentOverlays = new Map<string, AgentOverlayController>();
  /** How many lines the panel had. Under an open view it gets no shorter: Pi would then draw the whole
   * page again and drop what the terminal held from before it started. */
  const panelHeights = new Map<string, number>();
  const agentDrafts = new Map<string, Map<string, string>>();
  const mainPromptNotices = new Map<string, Map<string, MainPromptNotice>>();
  let mainPromptSequence = 0;
  const agentListState = (session: string): AgentListState => {
    let state = agentListStates.get(session);
    if (!state) {
      state = createAgentListState();
      agentListStates.set(session, state);
    }
    return state;
  };
  const draftsFor = (session: string): Map<string, string> => {
    let drafts = agentDrafts.get(session);
    if (!drafts) {
      drafts = new Map<string, string>();
      agentDrafts.set(session, drafts);
    }
    return drafts;
  };
  const pushMainPrompt = (session: string, key: string, notice: Omit<MainPromptNotice, "sequence">): void => {
    const notices = mainPromptNotices.get(session) ?? new Map<string, MainPromptNotice>();
    notices.set(key, { ...notice, sequence: ++mainPromptSequence });
    mainPromptNotices.set(session, notices);
    agentOverlays.get(session)?.requestRender();
  };
  const popMainPrompt = (session: string, key: string): void => {
    const notices = mainPromptNotices.get(session);
    if (!notices) return;
    if (key) notices.delete(key);
    else notices.clear();
    if (!notices.size) mainPromptNotices.delete(session);
    agentOverlays.get(session)?.requestRender();
  };
  const currentMainPrompt = (session: string): MainPromptNotice | undefined => {
    const notices = mainPromptNotices.get(session);
    if (!notices || !notices.size) return undefined;
    let active: MainPromptNotice | undefined;
    for (const notice of notices.values()) {
      if (!active || (notice.sequence ?? 0) > (active.sequence ?? 0)) active = notice;
    }
    return active;
  };
  const listAgentsFor = (session: string, live?: LiveAgentSnapshot[]): any[] => {
    const state = agentListState(session);
    const overlayOpen = agentOverlays.has(session);
    const openId = overlayOpen ? state.openId : MAIN_AGENT_ID;
    let agents: any[];
    if (live) {
      agents = [...live];
    } else {
      try { agents = subagentRuntime.listedAgentSnapshots(session, openId); }
      catch { agents = [...(liveAgents.get(session) ?? [])]; }
    }
    if (!overlayOpen) return agents;
    return withRetainedAgentSnapshots(agents, openId,
      (id) => subagentRuntime.agentTranscript(id));
  };
  const currentIssue = new Map<string, string>();
  const asksWrites = new Map<string, { path: string; captured?: string }>();
  const asksRepairs = new Map<string, Map<string, AsksRepairInfo>>();
  const sideIssues = new Map<string, Set<string>>();
  // The questions since the user's last message: their unsplit row does not make a turn continue.
  const turnQuestions = new Map<string, Set<string>>();
  // The question whose reply a juror refused, until the corrected reply or a new message comes.
  const refusedQuestions = new Map<string, string>();
  const checklistSynced = new Set<string>();
  const loops = new Map<string, LoopState>();
  const waitingMarked = new Map<string, Set<string>>();
  const waitingRowKey = (session: string, targetSession: string, issueId: string, ask: string) =>
    [targetSession === safeId(session) || targetSession === session ? "" : targetSession, issueId, ask].join("\n");
  const recordWaitingMark = (session: string, targetSession: string, issueId: string, ask: string) => {
    const key = waitingRowKey(session, targetSession, issueId, ask);
    const marks = waitingMarked.get(session) ?? new Set<string>();
    marks.add(key);
    waitingMarked.set(session, marks);
  };
  const clearPassedFor = (session?: string) => {
    if (!session) return;
    const loop = loops.get(session);
    if (!loop) return;
    if (Array.isArray(loop.passed) && loop.passed.length) loop.passed.length = 0;
    loop.still = 0;
    loop.result = true;
  };
  const recordWaitingFromAsks = (session: string, cwd: string, targetSession: string, issueId: string) => {
    let issue: any;
    let asks: any;
    const live = (liveAgents.get(session) ?? []).map((agent) => agent.spawnId);
    try { issue = loadIssue(cwd, targetSession, issueId); } catch { issue = undefined; }
    try { asks = loadAskFile(cwd, targetSession, issueId); } catch { return; }
    for (const item of Array.isArray(asks?.items) ? asks.items : []) {
      if (!item || item.channel || itemDone(item) || isUserHeld(item)) continue;
      const status = String(item.status || "").trim().toLowerCase().replace(/\.+$/, "");
      if (status !== "waiting" && status !== "blocked" && !item.waitingOn) continue;
      const agentWait = status === "waiting" || Boolean(item.waitingOn) ||
        (status === "blocked" && Boolean(agentSpawnIdFor(issue, item, status, live)));
      if (agentWait) recordWaitingMark(session, targetSession, issueId, String(item.ask || ""));
    }
  };
  registerChildModelCheck(pi);
  const nestedStepCap = registerNestedStepCap(pi);
  registerChildStuckCheck(pi, { stepCap: nestedStepCap });
  const subagentRuntime = registerSubagentTool(pi, {
    onActivityChange: reportActivityChange, onAgentsChange: reportAgentsChange,
    onResultArrived: (session) => { clearPassedFor(session); scheduleIdleJuryDrain(session); },
    onResultDelivered: (session, agent, result, background) => {
      if (!background) return; // sync results are recorded by tool_execution_end
      const success = result.status === "completed" || result.status === "partial";
      const rowResult = { ...result, agent, background: true };
      const transcriptPath = result.transcriptPath;
      const rows = evidence.get(session) ?? [];
      rows.push({
        name: "subagent",
        agent,
        status: success ? "completed" : "error",
        input: { agent },
        result: rowResult,
        output: {
          content: result.finalText ? [{ type: "text", text: result.finalText }] : [],
          details: rowResult,
          ...(result.status ? { status: result.status } : {}),
        },
        ...(transcriptPath ? { transcriptPath, transcript_path: transcriptPath } : {}),
      });
      evidence.set(session, rows);
      const senses = channelsForTool("subagent", { agent });
      if (!senses.length) return;
      channels.set(session, recordChannels(channels.get(session) ?? emptyChannels(), senses, !success));
    },
    currentWorkRow: (session, cwd) => {
      const issueId = currentIssue.get(session);
      if (!issueId) return null;
      const loop = loops.get(session);
      const liveSnapshots = liveAgents.get(session) ?? [];
      const liveSpawnIds = new Set(liveSnapshots.map((agent) => agent.spawnId));
      let rows: any[];
      try { rows = queueForSession(cwd, session, issueId, { liveSpawnIds }).rows; }
      catch { return null; }
      if (loop?.worked) {
        const parts = String(loop.worked.key).split("\n");
        if (parts.length >= 3) {
          const issue = parts[1];
          const ask = parts.slice(2).join("\n");
          const hit = rows.find((row: any) => row.issue === issue && row.ask === ask);
          if (hit) return { issue: hit.issue, ask: hit.ask };
        }
      }
      if (loop?.planned) {
        const hit = rows.find((row: any) => row.issue === issueId && row.ask === loop.planned)
          ?? rows.find((row: any) => row.ask === loop.planned);
        if (hit) return { issue: hit.issue, ask: hit.ask };
      }
      const candidates = workable(rows, {
        current: issueId, prompt: loop?.prompt || "", passed: loop?.passed ?? [],
        running: loop ? loop.count > 0 : false, wrote: true,
      });
      const pick = candidates.find((row: any) => row.issue === issueId) ?? candidates[0];
      return pick ? { issue: pick.issue, ask: pick.ask } : null;
    },
  });
  const claudeHooks = registerClaudeHooks(pi);
  registerClaudeSessionHooks(pi, claudeHooks);
  registerGuards(pi, {
    onActivityChange: reportActivityChange,
    onResultArrived: (session) => { clearPassedFor(session); scheduleIdleJuryDrain(session); },
    getLiveAgentPids: () => subagentRuntime.liveAgentPids(),
    getLiveAgents: () => subagentRuntime.liveAgents(),
  });
  registerCodeOrigin(pi);
  pi.on("session_start", async (_event, ctx) => {
    await registerBashToolOverride(pi, ctx?.cwd ?? process.cwd());
  });
  if (process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR) {
    registerClaudeStopHooks(pi, { ...claudeHooks, stepCap: nestedStepCap });
    return;
  }

  const handoffModel = registerHandoffModel(pi);
  const activeTools = new Map<string, Set<string>>();
  const sessionContexts = new Map<string, ExtensionContext>();
  const activityTimers = new Map<string, ReturnType<typeof setInterval>>();
  const toolCounts = new Map<string, number>();
  const toolArgs = new Map<string, any>();
  const channels = new Map<string, ReturnType<typeof emptyChannels>>();
  const evidence = new Map<string, EvidenceRow[]>();
  const loadedSkills = new Map<string, unknown[]>();
  const skillUseMessages = new Map<string, any[]>();
  const rememberSkillMessage = (session: string, message: any) => {
    if (!message) return;
    const list = skillUseMessages.get(session) ?? [];
    if (list.length < 100) list.push(message);
    skillUseMessages.set(session, list);
  };
  const changedTree = new Map<string, boolean>();
  const correctedIssues = new Set<string>();
  const asksSent = new Set<string>();
  const skipGateTurn = new Set<string>();
  const widenFired = new Map<string, Set<string>>();
  const rowEvidenceStarts = new Map<string, Map<string, number>>();
  // The last session entry before the evidence of the current turn, null for the first turn.
  const turnStarts = new Map<string, string | null>();
  const failedAttempts = new Map<string, Map<string, number>>();
  const askRowCalls = new Map<string, Map<string, { ids: Set<string>; rows: any[] }>>();
  const askWidenRows = new Map<string, Set<string>>();
  const issueInputText = new Map<string, { issueId: string; text: string }>();
  const juryRounds = new Map<string, number>();
  const juryRowKeys = new Map<string, string>();
  const juryNotices = new Map<string, { issueId: string; rowAsk?: string; message: string; keep?: boolean }>();
  const pendingJury = new Map<string, any>();
  const pendingJuryLoaded = new Set<string>();
  const juryDrainChains = new Map<string, Promise<void>>();
  const closedThisTurn = new Map<string, Set<string>>();
  const unjudgedRows = new Map<string, Set<string>>();
  const MAX_PENDING_JURY = 16;
  // Sessions that had a message or a finished turn in this process.
  const evidenceKnown = new Set<string>();
  // What was done for a released, finished row before a message cleared the evidence, by row. Its
  // own juror reads it at a later stop; until then and after it nothing else asks for the row.
  const keptWork = new Map<string, { freed: unknown; evidence: any[]; counts: Record<string, number> }>();
  const keptKey = (issue: any, ask: unknown) =>
    [issue?.session, issue?.id, String(ask ?? "").replace(/\s+/g, " ").trim()].join("\n");
  // Released rows whose juror is reading now.
  const readingReleased = new Set<string>();
  /** The work list lets go of a row that is no longer asked for in this turn. */
  function letGo(session: string, ask: unknown): void {
    const loop = loops.get(session);
    const current = loop?.planned || String(loop?.worked?.key ?? "").split("\n").slice(2).join("\n");
    if (loop && sameRowAsk(current, ask)) Object.assign(loop, { planned: "", worked: null });
  }
  /** A new message: the evidence and the jury rounds start again. A released row that is done but
   * not checked keeps both, so that its check is still made at the end of this turn or a later one.
   * Returns the failed jurors that still count against those rows. */
  function restartEvidence(ctx: ExtensionContext, session: string): number {
    const loop = loops.get(session);
    const failed = loop?.unjudged ?? 0;
    let kept: string[] = [];
    if (failed >= 3 || !evidenceKnown.has(session)) {
      endReleased(ctx, session, failed >= 3 ? "its juror failed 3 times." : undefined);
      if (loop) loop.unjudged = 0;
    } else {
      try {
        const [rows, counts] = [evidence.get(session) ?? [], channels.get(session) ?? emptyChannels()];
        kept = finishedReleasedRows(ctx.cwd, session).map(({ issue, row }) => {
          const before = keptWork.get(keptKey(issue, row.ask));
          const same = before?.freed === row.freed ? before : undefined;
          keptWork.set(keptKey(issue, row.ask), { freed: row.freed, evidence: [...(same?.evidence ?? []), ...rows],
            counts: Object.fromEntries(SENSES.map((sense) =>
              [sense, (same?.counts[sense] ?? 0) + (counts[sense]?.successes ?? 0)])) });
          letGo(session, row.ask);
          return `${issue.id}\u0000${row.ask}`;
        });
      } catch (error) { degrade(ctx, "released_row", error); }
    }
    channels.set(session, emptyChannels());
    evidence.set(session, []);
    refusedQuestions.delete(session);
    turnStarts.delete(session);
    try {
      const leaf = ctx.sessionManager.getLeafId?.();
      if (leaf !== undefined) turnStarts.set(session, leaf);
    } catch (error) { degrade(ctx, "jury_record", error); }
    if (!kept.includes(juryRowKeys.get(session) ?? "")) {
      juryRounds.set(session, 0);
      juryRowKeys.delete(session);
    }
    return kept.length ? failed : 0;
  }
  /** A released row that is done but not checked has nothing left to be judged on, as after a
   * restart: end its check visibly. */
  function endReleased(ctx: ExtensionContext, session: string, why = "the turn was interrupted."): void {
    evidenceKnown.add(session);
    if (!evidence.has(session)) evidence.set(session, []);
    try {
      for (const { session: home, issue, row } of finishedReleasedRows(ctx.cwd, session)) {
        settleReleased(ctx.cwd, home, issue.id, row, "unchecked");
        notify(ctx, `Workforce ${issue.id}: "${shortRowText(row.short, row.ask)}" could not be checked: ` +
          why, "warning");
        letGo(session, row.ask);
      }
    } catch (error) { degrade(ctx, "released_row", error); }
  }
  const guardStates = new Map<string, WorkItemGuardState>();
  const currentItemHints = new Map<string, string>();
  const seenAnswers = new Map<string, Map<string, string | null>>();
  /** What the user typed himself for the turn that runs now; without it the session cannot free a held
   * row. `queued`: how Pi delivers a message that he typed during a turn. */
  const typedNow = new Map<string, { texts: TypedText[]; queued?: string }>();
  /** Held rows that the user's last go left alone, until the model is told. `word`: it was the word "go". */
  const stillHeld = new Map<string, { rows: string[]; word: boolean }>();
  /** What the reply that streams now has said so far: the session's branch does not hold it yet. */
  const streaming = new Map<string, any>();
  const turnOrigins = new Map<string, { kind: string; source?: string; text?: string; bareContinue?: boolean }>();
  const gateDisabled = process.env.PI_WORKFORCE_GATE === "off" || process.env.OWF_GATE === "off";
  const juryDisabled = process.env.PI_WORKFORCE_JURY === "off" || process.env.OWF_JURY === "off";
  const loopDisabled = process.env.PI_WORKFORCE_LOOP === "off";
  const sessionId = (ctx: ExtensionContext) => {
    bindReportContext(ctx);
    return ctx.sessionManager.getSessionId();
  };
  const PEER_NOTE_INPUT = /^\s*\[agent-msg\s+from=/i;
  const CONTINUE_INPUT = /^\s*(?:(?:please|can\s+you|could\s+you|let'?s)\s+)?(?:continue|resume|pick\s+up|carry\s+on)\b/i;
  const CONTINUE_BARE_INPUT = /^\s*(?:(?:please|can\s+you|could\s+you|let'?s)\s+)?(?:continue|resume|pick\s+up|carry\s+on)\b[\s,.:;!-]*(?:(?:please|now|just|right|on|from\s+(?:the\s+)?hand-?off|where\s+we\s+left\s+off|the\s+(?:work|task|job)|working|what\s+you\s+were\s+doing|this|it)\b[\s,.:;!-]*)*$/i;
  const CARRIED_TURN_KINDS = new Set(["peer", "agent-result", "background", "continue"]);
  function turnText(value: any): string {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      return value.map((part: any) => typeof part === "string" ? part
        : (part && typeof part.text === "string" ? part.text : "")).filter(Boolean).join("\n");
    }
    return "";
  }
  function classifyTurnOrigin(info: any): { kind: string; source?: string; text?: string; bareContinue?: boolean } {
    const source = String(info?.source || "");
    const message = info?.message || {};
    const customType = String(info?.customType || message.customType || "").toLowerCase();
    const details = info?.details || message.details || {};
    const text = turnText(info?.text ?? info?.content ?? message.content ?? info?.prompt ?? "");
    if (customType === "workforce-subagent-result" || customType.includes("subagent-result")) {
      return { kind: "agent-result", source, text };
    }
    if (customType === "workforce-background" || /^\s*workforce background:/i.test(text)) {
      return { kind: "background", source, text };
    }
    if (customType === "workforce-loop" || customType === "workforce-work-list" ||
        customType === "workforce-jury-no") {
      return { kind: "continue", source, text };
    }
    if (PEER_NOTE_INPUT.test(text)) return { kind: "peer", source, text };
    if (CONTINUE_INPUT.test(text)) {
      return { kind: "continue", source, text,
        bareContinue: CONTINUE_BARE_INPUT.test(text) };
    }
    if (source === "extension") {
      if (details && typeof details === "object" &&
          (typeof (details as any).agent === "string" || typeof (details as any).spawnId === "string") &&
          (typeof (details as any).status === "string" || (details as any).background === true)) {
        return { kind: "agent-result", source, text };
      }
      if (/^\s*Subagent\s+\S+\s+\([^)]+\)\s+(?:completed|failed|stopped|error)\b/i.test(text)) {
        return { kind: "agent-result", source, text };
      }
      if (/background (?:job|command)|running .* in background/i.test(text)) {
        return { kind: "background", source, text };
      }
      if (/^\s*(?:Current work list:|The ask you planned is:|The work list has\b|PLAN THIS ASK)/i.test(text)) {
        return { kind: "continue", source, text };
      }
      return { kind: "extension", source, text };
    }
    return { kind: "user", source, text };
  }
  function rememberTurnOrigin(session: string, info: any): void {
    const origin = classifyTurnOrigin(info);
    turnOrigins.set(session, origin);
  }
  function qualifiesCarriedTurn(session: string): boolean {
    const origin = turnOrigins.get(session);
    return Boolean(origin && CARRIED_TURN_KINDS.has(origin.kind));
  }
  function carriedEntryOrigin(entries: any): string | undefined {
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || typeof entry !== "object") continue;
      const customType = String(entry.customType || entry.message?.customType || "").toLowerCase();
      if (customType === "workforce-subagent-result") return "agent-result";
      if (customType === "workforce-background") return "background";
      if (customType === "workforce-loop" || customType === "workforce-work-list" ||
          customType === "workforce-jury-no") return "continue";
    }
    return undefined;
  }
  const activeToolNames = (): string[] => {
    try {
      const api: any = pi as any;
      const names = typeof api.getActiveTools === "function" ? api.getActiveTools() : [];
      return Array.isArray(names) ? names.map((name: any) => String(name)) : [];
    } catch { return []; }
  };

  function claimWidenOnce(ctx: ExtensionContext, session: string, issueId: string,
    rowAsk: string, blocker: string, kind: string): boolean {
    const key = widenFireKey(kind, issueId, rowAsk, blocker);
    const claimed = widenFired.get(session) ?? new Set<string>();
    widenFired.set(session, claimed);
    if (claimed.has(key)) return false;
    try {
      if (!claimWidenFire(ctx.cwd, session, issueId, rowAsk, blocker, kind)) {
        claimed.add(key);
        return false;
      }
    } catch (error) { degrade(ctx, "widen_state", error); }
    claimed.add(key);
    return true;
  }

  function ownRowAsk(session: string, issueId: string, candidate: string): string {
    const stored = issueInputText.get(session);
    if (!stored || stored.issueId !== issueId) return candidate;
    const full = String(stored.text || "");
    const normalized = full.replace(/\s+/g, " ").trim();
    const truncated = normalized.slice(0, 200);
    const current = String(candidate || "");
    if (!current || current === truncated) return full || current;
    if (current.length >= 190 && normalized.startsWith(current) && current.length < normalized.length) {
      return full;
    }
    return current;
  }

  function currentRowStuckContext(session: string, cwd: string): { issueId: string; rowAsk: string; incoming: string } {
    const loop = loops.get(session);
    const issueId = currentIssue.get(session) || "";
    let rowAsk = "";
    if (loop && loop.worked) {
      const parts = String(loop.worked.key || "").split("\n");
      if (parts.length >= 3) rowAsk = parts.slice(2).join("\n");
    }
    if (!rowAsk) rowAsk = loop?.planned || currentItemHints.get(session) || "";
    rowAsk = ownRowAsk(session, issueId, rowAsk);
    let issue: any;
    let asks: any;
    try {
      if (issueId) {
        issue = loadIssue(cwd, session, issueId);
        asks = loadAskFile(cwd, session, issueId);
      }
    } catch { issue = undefined; asks = undefined; }
    rowAsk = fullAskFor(issue, asks, rowAsk);
    if (isApart(issue, asks, rowAsk)) rowAsk = "";
    const fullIssueAsk = issue ? issueAskFull(issue, asks) : "";
    const incoming = [fullIssueAsk, currentItemHints.get(session) || "", loop?.prompt || "", rowAsk]
      .filter(Boolean).join("\n");
    return { issueId, rowAsk, incoming };
  }

  function askRowKey(issueId: string, rowAsk: string): string {
    return [issueId, rowAsk].join("\u0000");
  }

  function askRowStateFor(session: string, issueId: string, rowAsk: string): { ids: Set<string>; rows: any[] } {
    let bySession = askRowCalls.get(session);
    if (!bySession) {
      bySession = new Map();
      askRowCalls.set(session, bySession);
    }
    const key = askRowKey(issueId, rowAsk);
    let state = bySession.get(key);
    if (!state) {
      state = { ids: new Set<string>(), rows: [] };
      bySession.set(key, state);
    }
    return state;
  }

  function askRowEvidence(session: string, issueId: string, rowAsk: string): any[] {
    const bySession = askRowCalls.get(session);
    if (!bySession) return [];
    return bySession.get(askRowKey(issueId, rowAsk))?.rows ?? [];
  }

  function markAskFired(session: string, issueId: string, rowAsk: string): void {
    const fired = askWidenRows.get(session) ?? new Set<string>();
    askWidenRows.set(session, fired);
    fired.add(askRowKey(issueId, rowAsk));
  }

  function askAlreadyFired(session: string, issueId: string, rowAsk: string): boolean {
    return Boolean(askWidenRows.get(session)?.has(askRowKey(issueId, rowAsk)));
  }

  function askWidenInstruction(ctx: ExtensionContext, session: string, rowAsk: string,
    blocker: string, counts: Record<string, number>, extraRows: any[] = []): string {
    const unused = unusedForRow(ctx.cwd, session, rowAsk || "row cause ask", extraRows);
    return reasonFor(["hearing"], {
      injected: false, senses: [], kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
      blocker, blockerScope: "outside", trigger: "ask",
    }, unused, counts);
  }

  function unusedForRow(cwd: string, session: string, askText: string, extraRows: any[] = []): any {
    let found: any;
    try { found = listInstruments({ cwd, loadedSkills: loadedSkills.get(session) }); }
    catch (error) {
      reportDegrade({ ctx: currentReportContext(), where: "instruments", error });
      found = { agents: [], skills: [], skillEntries: [] };
    }
    const rows = [...(evidence.get(session) ?? []), ...(Array.isArray(extraRows) ? extraRows : [])];
    const used = usedSources(rows, skillUseMessages.get(session) ?? []);
    const failedSearchError = failedWebSearch(rows);
    return unusedInstruments(found, used, {
      ask: askText, cwd, activeTools: activeToolNames(),
      ...(failedSearchError ? { failedSearchError } : {}),
    });
  }

  function currentGuardState(session: string): WorkItemGuardState {
    const loop = loops.get(session);
    const itemKey = workItemIdentity(currentIssue.get(session),
      loop ? { worked: loop.worked, planned: loop.planned } : null,
      currentItemHints.get(session) || "");
    const existing = guardStates.get(session);
    if (existing && existing.itemKey === itemKey) return existing;
    const state: WorkItemGuardState = { itemKey, blocked: false, dispatched: false, calls: 0 };
    guardStates.set(session, state);
    return state;
  }

  function degrade(ctx: ExtensionContext, where: string, error: unknown): void {
    bindReportContext(ctx);
    reportDegrade({ ctx, where, error });
  }

  function notify(ctx: ExtensionContext, message: string, kind: "info" | "warning" = "info"): void {
    bindReportContext(ctx);
    reportNotice({ ctx, message, kind });
  }

  function stoppedAgentInfoFor(session: string, id: string): { name: string; task: string } {
    const snapshot = listAgentsFor(session).find((agent: any) => oneLine(agent?.spawnId) === id);
    const transcript = subagentRuntime.agentTranscript(id);
    const name = oneLine(snapshot?.agent) || oneLine(transcript?.agent) || "agent";
    const task = shortAgentDescription(snapshot?.description, snapshot?.task)
      || shortAgentDescription(transcript?.description, transcript?.task);
    return { name, task };
  }

  function stoppedAgentLineFor(session: string, id: string): string {
    return formatStoppedAgentLine(stoppedAgentInfoFor(session, id));
  }

  function stopAgentFromList(ctx: ExtensionContext, session: string, id: string): void {
    const line = stoppedAgentLineFor(session, id);
    let pending: Promise<boolean>;
    try {
      pending = Promise.resolve(subagentRuntime.stopAgent(ctx, id, session));
    } catch (error) {
      degrade(ctx, "agent_list_stop", error);
      return;
    }
    pending.then((stopped) => {
      if (stopped) notify(ctx, line, "info");
    }, (error) => degrade(ctx, "agent_list_stop", error));
  }

  function stopAllAgentsFromList(ctx: ExtensionContext, session: string): void {
    const known = new Map<string, { name: string; task: string }>();
    for (const agent of listAgentsFor(session)) {
      const id = oneLine(agent?.spawnId);
      if (!id) continue;
      known.set(id, {
        name: oneLine(agent?.agent),
        task: normalizeAgentDescription(agent?.description) || normalizeAgentDescription(agent?.task),
      });
    }
    let pending: Promise<string[]>;
    try {
      pending = Promise.resolve(subagentRuntime.stopAllAgents(ctx, session));
    } catch (error) {
      degrade(ctx, "agent_list_stop_all", error);
      return;
    }
    pending.then((stoppedIds) => {
      const stopped = stoppedIds.map((id) => {
        const pre = known.get(id);
        const fallback = pre && pre.name && pre.task ? pre : stoppedAgentInfoFor(session, id);
        return {
          name: oneLine(pre?.name) || fallback.name,
          task: oneLine(pre?.task) || fallback.task,
        };
      });
      if (!stopped.length) return;
      const line = stopped.length === 1
        ? formatStoppedAgentLine(stopped[0])
        : formatStoppedAgentsLine(stopped);
      notify(ctx, line, "info");
    }, (error) => degrade(ctx, "agent_list_stop_all", error));
  }

  /** Whether a linked folder keeps the records of this project off. Then the session goes on without
   * a work list: it lets go of what it had there, so nothing is continued, judged or demanded. */
  function recordsOff(ctx: ExtensionContext, session: string): boolean {
    const link = recordsLink(ctx.cwd);
    if (!link) return false;
    tellLinkedFolder(ctx.cwd, link);
    for (const map of [currentIssue, currentItemHints, issueInputText, loops, sideIssues, turnQuestions, refusedQuestions,
      asksRepairs, waitingMarked, closedThisTurn, unjudgedRows, typedNow, stillHeld, streaming]) map.delete(session);
    for (const entry of pendingSessionEntries(session)) pendingJury.delete(entry.key);
    skipGateTurn.delete(session);
    if (juryNotices.delete(session)) setJudgeStatus(ctx, undefined);
    return true;
  }

  /** The answer to a command or tool that needs the work list, when there is none. */
  function noWorkList(ctx: ExtensionContext): string {
    return `No work list here: ${relative(ctx.cwd, recordsLink(ctx.cwd) ?? paths(ctx.cwd).root)} is a link, and Workforce keeps no work list in such a project.`;
  }

  let doneToolOff = false;
  /** Without a work list the model is not offered `workforce_done`. Only a tool that this took away
   * comes back; a new session and a reload of Pi start with it again. */
  function offerDoneTool(on: boolean): void {
    const names = pi.getActiveTools?.() ?? [];
    if (names.includes("workforce_done") === on || on && !doneToolOff) return;
    doneToolOff = !on;
    pi.setActiveTools?.(on ? [...names, "workforce_done"] : names.filter((name) => name !== "workforce_done"));
  }

  function markAskRepair(session: string, info: AsksRepairInfo): void {
    const map = asksRepairs.get(session) ?? new Map<string, AsksRepairInfo>();
    map.set(info.path, info);
    asksRepairs.set(session, map);
  }

  function clearAskRepair(session: string, path?: string): void {
    const map = asksRepairs.get(session);
    if (!map) return;
    if (path) map.delete(path);
    else map.clear();
    if (!map.size) asksRepairs.delete(session);
  }

  function pendingAskRepairs(session: string): AsksRepairInfo[] {
    return [...(asksRepairs.get(session)?.values() ?? [])];
  }

  function consumeAskRepair(session: string, issueId?: string): AsksRepairInfo | undefined {
    const map = asksRepairs.get(session);
    if (!map || !map.size) return undefined;
    let chosen: AsksRepairInfo | undefined;
    if (issueId) chosen = [...map.values()].find((info) => info.issueId === issueId);
    if (!chosen) chosen = map.values().next().value as AsksRepairInfo | undefined;
    if (!chosen) return undefined;
    map.delete(chosen.path);
    if (!map.size) asksRepairs.delete(session);
    return chosen;
  }

  function checkAndRecoverAsks(ctx: ExtensionContext, session: string, issueId?: string): AsksRepairInfo | undefined {
    if (!issueId) return undefined;
    try {
      const path = asksPathFor(ctx.cwd, session, issueId);
      const check = checkAsksFile(path);
      if (!check.exists || check.valid) return undefined;
      let recovered: any;
      try {
        recovered = withStateLock(ctx.cwd, () => recoverAsksFile(ctx.cwd, session, issueId));
      } catch (error) {
        degrade(ctx, "asks_recovery", error);
        recovered = undefined;
      }
      const message = `Workforce asks repair: ${path} the file was not valid JSON (${check.error || "invalid JSON"}); ` +
        (recovered?.recovered
          ? `it was restored from ${recovered.source}; `
          : "the plugin is using the issue record or last-good copy; ") +
        "write the whole file as valid JSON now, or tick rows with workforce_done { item, status, proof }.";
      const info: AsksRepairInfo = { path, issueId, message, ...(recovered?.source ? { source: recovered.source } : {}) };
      markAskRepair(session, info);
      return info;
    } catch (error) {
      degrade(ctx, "asks_recovery", error);
      return undefined;
    }
  }

  function sameRowAsk(left: unknown, right: unknown): boolean {
    const norm = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
    const a = norm(left);
    return Boolean(a) && a === norm(right);
  }

  const mergeTags = (list: any[]) => ({ kinds: [...new Set(list.flatMap((tags) => tags.kinds ?? []))],
    senses: [...new Set(list.flatMap((tags) => tags.senses ?? []))] });
  /** Finished rows nothing may be demanded for any more: unchecked ones, and those with a check of
   * their own on work from before the last message. */
  const apartRows = (issue: any): any[] => (issue?.items ?? []).filter((item: any) => {
    if (!item || item.channel || !item.ask) return false;
    if (item.freed === "unchecked") return true;
    const kept = keptWork.get(keptKey(issue, item.ask));
    return Boolean(kept) && itemDone(item) && [kept!.freed, "checked", "capped"].includes(item.freed);
  });
  /** `ask` is such a row, or the message's own whole row that one was split from. */
  function isApart(issue: any, asks: any, ask: string): boolean {
    const norm = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
    const full = fullAskFor(issue, asks, ask);
    const whole = sameRowAsk(full, issueAskFull(issue, asks));
    return apartRows(issue).some((row) => sameRowAsk(row.ask, ask) ||
      (whole && norm(full).includes(norm(row.ask))));
  }
  /** Take the rows that stand apart by now out of a saved docket, with the kinds and senses
   * that no other row has. False when nothing is left to judge. */
  function dropApart(issue: any, snapshot: any): boolean {
    const apart = apartRows(issue);
    if (!apart.length) return true;
    if (snapshot.rowAsk) return !isApart(issue, undefined, snapshot.rowAsk);
    const left = issue.items.filter((item: any) =>
      item && !item.channel && item.ask && !isApart(issue, undefined, item.ask));
    const ask = left.map((row: any) => fullAskFor(issue, undefined, row.ask)).join("\n");
    // The same text: they stood apart, and were left out, before the docket was saved.
    if (!ask || sameRowAsk(ask, snapshot.askText)) return Boolean(ask);
    const asks = (snapshot.asks ?? []).filter((row: any) => !isApart(issue, undefined, row.ask));
    const [ended, kept] = [apart, left].map((rows) => Object.values(mergeTags(rows)).flat());
    const keep = (tag: any) => !ended.includes(tag) || kept.includes(tag);
    Object.assign(issue, { ask, askFull: ask });
    Object.assign(snapshot, { askText: ask, asks: asks.length > 1 ? asks : [],
      sources: (snapshot.sources ?? []).filter((source: any) => keep(source?.sense)) });
    for (const field of ["useKinds", "useSenses", "seats", "missing"]) snapshot[field] = (snapshot[field] ?? []).filter(keep);
    if (!incidentJurors(snapshot.useKinds).length) {
      // The incident went with the rows that stand apart, and its questions go with it.
      snapshot.seats = snapshot.seats.filter((seat: string) => !(seat in INCIDENT_QUESTIONS));
      snapshot.sources = snapshot.sources.filter((source: any) => !(source?.sense in INCIDENT_QUESTIONS));
    }
    return snapshot.seats.length > 0;
  }

  function juryNoticeStillOpen(cwd: string, session: string,
    notice: { issueId: string; rowAsk?: string; keep?: boolean }): boolean {
    if (notice.keep) return true;
    try {
      const issue = loadIssue(cwd, session, notice.issueId);
      if (!issue || issue.state !== "open" || issueIsAnswered(issue)) return false;
      if (!notice.rowAsk) return true;
      const items = Array.isArray(issue.items) ? issue.items : [];
      const row = items.find((item: any) => item && !item.channel &&
        sameRowAsk(item.ask, notice.rowAsk));
      if (row) return !itemDone(row);
      const asks = loadAskFile(cwd, session, notice.issueId);
      const askRow = (Array.isArray(asks?.items) ? asks.items : []).find((item: any) =>
        item && !item.channel && sameRowAsk(item.ask, notice.rowAsk));
      if (askRow) return !itemDone(askRow);
      return false;
    } catch {
      return false;
    }
  }

  function clearJuryNotice(ctx: ExtensionContext, session: string): void {
    const notice = juryNotices.get(session);
    setJudgeStatus(ctx, undefined);
    if (!notice) return;
    juryNotices.delete(session);
    juryRowKeys.delete(session);
    juryRounds.set(session, 0);
    if (ctx.hasUI && ctx.mode !== "tui") {
      notify(ctx, `Workforce jury ${notice.issueId}: cap notice cleared.`, "info");
    }
  }

  function activeJuryNotice(ctx: ExtensionContext, session: string): string | undefined {
    const notice = juryNotices.get(session);
    if (!notice) return undefined;
    if (juryNoticeStillOpen(ctx.cwd, session, notice)) return notice.message;
    clearJuryNotice(ctx, session);
    return undefined;
  }

  function setJuryCapNotice(ctx: ExtensionContext, session: string, issueId: string,
    message: string, rowAsk?: string): void {
    juryNotices.set(session, { issueId, ...(rowAsk ? { rowAsk } : {}), message });
    setJudgeStatus(ctx, message);
    // Pi's TUI appends a warning notify as a permanent chat line; the cap notice lives in
    // the refreshed widget/status carrier there so closing the ask removes it. Other hosts
    // still get the one-shot notification, with a matching clear when the notice goes.
    if (ctx.mode !== "tui") notify(ctx, message, "warning");
  }

  function noteClosedIssue(session: string, issueId: string): void {
    if (!issueId) return;
    const set = closedThisTurn.get(session) ?? new Set<string>();
    set.add(issueId);
    closedThisTurn.set(session, set);
  }

  function observeTurnAnswers(cwd: string, session: string, reply: string): Map<string, string> {
    const seen = seenAnswers.get(session) ?? new Map<string, string | null>();
    const recorded = new Map<string, string>();
    const closed = closedThisTurn.get(session);
    let issues: any[] = [];
    try { issues = loadSessionIssues(cwd, session); } catch { issues = []; }
    for (const issue of issues) {
      if (!issue || !issue.id || repliedQuestion(issue)) continue;
      if (issueIsAnswered(issue)) {
        const prior = seen.get(issue.id);
        const closedNow = Boolean(closed && closed.has(issue.id));
        if (closedNow || (!issue.answerDigest && (prior === undefined || prior !== null))) {
          try {
            if (recordAnswerReply(cwd, session, issue.id, reply)) {
              issue.answerReply = String(reply ?? "").trim();
              issue.answerDigest = replyDigest(reply);
              recorded.set(issue.id, issue.answerDigest);
            } else if (closedNow && !issue.answerDigest && String(reply ?? "").trim()) {
              issue.answerDigest = replyDigest(reply);
              recorded.set(issue.id, issue.answerDigest);
            }
          } catch (error) { degrade(ctx, "answer_reply", error); }
        }
        // Keep the closed mark for this user turn: our own continuation keeps the same
        // logical turn, and the last reply of it must replace the earlier digest.
        seen.set(issue.id, issue.answerDigest ?? null);
      } else if (issue.state === "open") {
        seen.delete(issue.id);
      }
    }
    seenAnswers.set(session, seen);
    return recorded;
  }

  function buildWorkView(cwd: string, session: string, issueId?: string) {
    if (recordsLink(cwd)) return undefined;
    const work = resolveCurrentWork(cwd, session, issueId ?? currentIssue.get(session));
    if (!work) return undefined;
    const id = work.issue.id;
    const agents = liveAgents.get(session) ?? [];
    const liveSpawnIds = new Set(agents.map((agent) => agent.spawnId));
    const queue = queueForSession(cwd, session, id, { liveSpawnIds });
    const activity = activityCounts(cwd, session);
    const waitingAgents = agents.filter((agent: any) => agent?.state === "waiting-heavy").length;
    if (waitingAgents > 0) activity.waitingHeavy = (activity.waitingHeavy ?? 0) + waitingAgents;
    return { ...work, carried: carriedFor(cwd, session, id), queueRows: queue.rows, activity, agents };
  }

  function hasOpenWorkRows(view: any): boolean {
    if (!view) return false;
    if (openCountFor(view.issue, view.asks) > 0) return true;
    if (Array.isArray(view.queueRows) && view.queueRows.length > 0) return true;
    const closed = new Set(["done", "answered", "dropped", "standing", "superseded"]);
    if (Array.isArray(view.carried) && view.carried.some((row: any) =>
      row && !closed.has(String(row.status || "").trim().toLowerCase()))) return true;
    const items = Array.isArray(view.asks?.items) ? view.asks.items : [];
    return items.some((item: any) => item && !item.channel && item.fallback !== true &&
      !closed.has(String(item.status || "").trim().toLowerCase()));
  }

  function panelHasWork(view: any, session: string, agents: any[]): boolean {
    if (hasOpenWorkRows(view)) return true;
    if (agents.length > 0) return true;
    if ((view?.activity?.runningScripts ?? 0) > 0) return true;
    const tools = activeTools.get(session);
    return Boolean(tools && tools.size > 0);
  }

  function refreshWorkforceUi(ctx: ExtensionContext, session: string, issueId?: string) {
    try {
      const preferredId = issueId ?? currentIssue.get(session);
      if (preferredId) checkAndRecoverAsks(ctx, session, preferredId);
      const notice = activeJuryNotice(ctx, session);
      let view = buildWorkView(ctx.cwd, session, issueId);
      if (view && view.issue.id !== preferredId) {
        const repaired = checkAndRecoverAsks(ctx, session, view.issue.id);
        if (repaired) view = buildWorkView(ctx.cwd, session, issueId);
      }
      if (ctx.hasUI) {
        const listState = agentListState(session);
        const agents = listAgentsFor(session);
        let scripts: any[] = [];
        try { scripts = listSessionScripts(ctx.cwd, session); } catch { scripts = []; }
        const liveForPanel = liveAgents.get(session) ?? [];
        syncAgentListState(listState, agents, scripts);
        const editorBinding = agentEditorBindings.get(session);
        if (editorBinding && !agents.length && !scripts.length && editorBinding.focus === "list") {
          editorBinding.setFocus("editor");
        }
        const focused = editorBinding?.focus === "list";
        const overlayOpen = agentOverlays.has(session);
        const agentLines = renderAgentListLines(agents, listState, undefined, Date.now(), { focused, scripts });
        if (agentLines.length) {
          if (ctx.mode === "tui") {
            const snapshotAgents = agents;
            const snapshotScripts = scripts;
            ctx.ui.setWidget(AGENT_LIST_WIDGET, () => createAgentListWidgetComponent({
              getAgents: () => snapshotAgents,
              getScripts: () => snapshotScripts,
              state: listState,
              getOptions: () => {
                const open = overlayOpen || agentOverlays.has(session);
                return { focused, hidden: open, overlayOpen: open, scripts: snapshotScripts };
              },
            }), { placement: "belowEditor" });
          } else {
            ctx.ui.setWidget(AGENT_LIST_WIDGET, agentLines, { placement: "belowEditor" });
          }
        } else {
          ctx.ui.setWidget(AGENT_LIST_WIDGET, undefined);
        }
        const lines = view && (panelHasWork(view, session, liveForPanel) || notice) ? renderWidget(view) : [];
        if (lines.length && notice) lines.push(screenText(notice));
        // Pi leaves out a line that is empty, so these hold a code that shows nothing.
        while (overlayOpen && lines.length < (panelHeights.get(session) ?? 0)) lines.push("\x1b[0m");
        panelHeights.set(session, lines.length);
        ctx.ui.setWidget("workforce", lines.length ? lines : undefined);
        agentOverlays.get(session)?.requestRender();
      }
      return view;
    } catch (error) {
      degrade(ctx, "workforce_ui", error);
      return undefined;
    }
  }

  function openAgentOverlay(ctx: ExtensionContext, session: string, agentId: string): void {
    try {
      if (!agentId || agentId === MAIN_AGENT_ID) return;
      if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui?.custom !== "function") return;
      if (agentOverlays.has(session)) return;
      const state = agentListState(session);
      const drafts = draftsFor(session);
      let component: AgentViewComponent | undefined;
      const promise = ctx.ui.custom((tui: any, theme: any, keybindings: any, done: any) => {
        component = new AgentViewComponent({
          tui, theme, keybindings,
          state,
          initialAgentId: agentId,
          getAgents: () => listAgentsFor(session),
          getScripts: () => { try { return listSessionScripts(ctx.cwd, session); } catch { return []; } },
          getTranscript: (id) => subagentRuntime.agentTranscript(id),
          getDraft: (id) => drafts.get(id) ?? "",
          setDraft: (id, text) => {
            if (text) drafts.set(id, text);
            else drafts.delete(id);
          },
          onSendMessage: async (id, text) => {
            const result = await subagentRuntime.sendAgentMessage(ctx, id, text, session);
            try { refreshWorkforceUi(ctx, session, currentIssue.get(session)); } catch { /* refresh advisory */ }
            return result;
          },
          getMainPrompt: () => currentMainPrompt(session),
          onStopAgent: (id) => stopAgentFromList(ctx, session, id),
          onStopAll: () => stopAllAgentsFromList(ctx, session),
          onChange: () => { try { refreshWorkforceUi(ctx, session, currentIssue.get(session)); } catch { /* advisory */ } },
          done: (result: any) => { try { done(result); } catch { /* overlay may already be closed */ } },
        });
        const controller: AgentOverlayController = {
          openId: agentId,
          component,
          requestRender: () => { try { tui.requestRender(); } catch { /* render advisory */ } },
          close: () => { try { done({ action: "shutdown" }); } catch { /* overlay may already be closed */ } },
          listAgents: () => listAgentsFor(session),
        };
        agentOverlays.set(session, controller);
        return component;
      }, agentOverlayOptions());
      Promise.resolve(promise).then((result: any) => {
        const current = agentOverlays.get(session);
        if (!current || (component && current.component !== component)) return;
        agentOverlays.delete(session);
        try { component?.dispose?.(); } catch { /* cleanup advisory */ }
        if (result?.action === "main") {
          state.selectedId = MAIN_AGENT_ID;
          state.openId = MAIN_AGENT_ID;
          const binding = agentEditorBindings.get(session);
          if (binding) binding.setFocus("list");
          refreshWorkforceUi(ctx, session, currentIssue.get(session));
        } else if (result?.action !== "shutdown") {
          if (state.openId === agentId) state.openId = MAIN_AGENT_ID;
          refreshWorkforceUi(ctx, session, currentIssue.get(session));
        }
      }).catch((error: unknown) => {
        const current = agentOverlays.get(session);
        if (current && component && current.component === component) {
          agentOverlays.delete(session);
          try { refreshWorkforceUi(ctx, session, currentIssue.get(session)); } catch { /* restore advisory */ }
        }
        degrade(ctx, "agent_view", error);
      });
    } catch (error) { degrade(ctx, "agent_view_open", error); }
  }

  function activityRefreshMs(): number {
    const raw = process.env.PI_WORKFORCE_ACTIVITY_REFRESH_MS;
    if (raw !== undefined && raw.trim() !== "") {
      const value = Number(raw);
      if (Number.isFinite(value) && value > 0) return value;
    }
    return 2000;
  }

  function ownSessionBusy(ctx: ExtensionContext, session: string): boolean {
    const agents = liveAgents.get(session);
    if (agents && agents.length > 0) return true;
    try { return activityCounts(ctx.cwd, session).runningScripts > 0; } catch { return false; }
  }

  function pendingJuryPath(cwd: string, session: string): string {
    return join(paths(cwd).jury, `${safeId(session)}.pending.json`);
  }
  function pendingSessionEntries(session: string): any[] {
    const out: any[] = [];
    for (const entry of pendingJury.values()) {
      if (entry && entry.session === session) out.push(entry);
    }
    return out;
  }
  function cloneEvidenceRows(rows: EvidenceRow[]): EvidenceRow[] {
    return (Array.isArray(rows) ? rows : []).map((row) => {
      try { return structuredClone(row); } catch { return { ...row }; }
    });
  }
  function dropPendingJuryForIssue(ctx: ExtensionContext, session: string, issueId: string): void {
    loadPendingJury(ctx, session);
    let changed = false;
    for (const [key, entry] of [...pendingJury.entries()]) {
      if (entry && entry.session === session && entry.issueId === issueId) {
        pendingJury.delete(key);
        changed = true;
      }
    }
    if (changed) persistPendingJury(ctx.cwd, session);
  }
  function persistPendingJury(cwd: string, session: string): void {
    try {
      const file = pendingJuryPath(cwd, session);
      const entries = pendingSessionEntries(session);
      if (!entries.length && !existsSync(file)) return;
      const data = { version: 1, session, entries };
      withStateLock(cwd, () => writeOwnedJson(cwd, file, data, "pwf/plugin/index.ts:pendingJury"));
    } catch (error) {
      reportDegrade({ ctx: currentReportContext(), where: "pending_jury", error });
    }
  }
  function loadPendingJury(ctx: ExtensionContext, session: string): void {
    if (pendingJuryLoaded.has(session)) return;
    pendingJuryLoaded.add(session);
    const file = pendingJuryPath(ctx.cwd, session);
    if (!existsSync(file)) return;
    try {
      const data = readJsonFile<any>(file);
      for (const entry of Array.isArray(data?.entries) ? data.entries : []) {
        if (!entry || typeof entry !== "object" || entry.session !== session || !entry.key) continue;
        if (!pendingJury.has(entry.key)) pendingJury.set(entry.key, entry);
      }
    } catch (error) { degrade(ctx, "pending_jury_load", error); }
  }
  function unjudgedNotice(ctx: ExtensionContext, session: string, issueId: string,
    rowKey: string, diagnostic: string): void {
    const message = `Workforce jury ${issueId}: unjudged verdict (${diagnostic}); not judged.`;
    setJudgeStatus(ctx, message);
    appendTuiEntry(ctx, JURY_ENTRY_TYPE, verdictEntryData({ verdict: null, diagnostic }));
    notify(ctx, message, "warning");
    const keys = unjudgedRows.get(session) ?? new Set<string>();
    keys.add([issueId, rowKey || ""].join("\0"));
    unjudgedRows.set(session, keys);
  }
  function appendUnjudgedRecord(ctx: ExtensionContext, session: string, issueId: string,
    snapshot: any, diagnostic: string, attempt = 0): any {
    const record = verdictRecord({
      sessionID: session, turn: snapshot?.turn ?? null, agent: "juror",
      docket: snapshot?.seats || [], trips: snapshot?.trips || [], seats: snapshot?.seats || [],
      sampled: Boolean(snapshot?.sampled), verdict: null, diagnostic,
      carried: snapshot?.carried ?? null,
      sources: Array.isArray(snapshot?.sources) ? snapshot.sources : [],
      seatOnly: Boolean(snapshot?.seatOnly),
      attempt, promptChars: snapshot?.promptChars ?? null,
    });
    try {
      const target = join(paths(ctx.cwd).jury, `${safeId(session)}.${safeId(issueId)}.jsonl`);
      withStateLock(ctx.cwd, () => appendOwnedJsonl(ctx.cwd, target, record, "pwf/plugin/index.ts:unjudged"));
    } catch (error) { degrade(ctx, "jury_unjudged_record", error); }
    return record;
  }
  /** Where the record of a reply that is judged now ends. A held check keeps only this. */
  function recordMark(ctx: ExtensionContext, session: string): { end: string | null; known: boolean; elsewhere?: boolean; error?: string } | undefined {
    if (typeof ctx.sessionManager?.getBranch !== "function") return undefined;
    try {
      return { ...recordEnd(ctx.sessionManager.getBranch(), turnStarts.get(session)), elsewhere: turnsElsewhere(ctx.sessionManager) };
    }
    catch (error) {
      degrade(ctx, "jury_record", error);
      return { end: null, known: turnStarts.has(session), error: error instanceof Error ? error.message : String(error) };
    }
  }
  /** The session up to that mark. Without it the jury still judges, and is told that turns are missing. */
  function recordUpTo(ctx: ExtensionContext, mark: ReturnType<typeof recordMark>): SessionRecord | undefined {
    if (!mark) return undefined;
    if (mark.error) return { entries: [], turnKnown: mark.known, error: mark.error };
    if (mark.end === null && !mark.elsewhere) return undefined;
    try {
      const branch = mark.end === null ? [] : ctx.sessionManager.getBranch(mark.end);
      const last = branch.findIndex((entry) => entry.id === mark.end);
      if (last < 0 && mark.end !== null) throw new Error(`session entry ${mark.end} not found`);
      const file = ctx.sessionManager.getSessionFile();
      return { entries: branch.slice(0, last + 1), turnKnown: mark.known, elsewhere: mark.elsewhere, ...(file && existsSync(file) ? { file } : {}) };
    } catch (error) {
      degrade(ctx, "jury_record", error);
      return { entries: [], turnKnown: mark.known, error: error instanceof Error ? error.message : String(error) };
    }
  }
  function addPendingJury(ctx: ExtensionContext, snapshot: any): void {
    for (const [key, entry] of [...pendingJury.entries()]) {
      if (entry && entry.session === snapshot.session && entry.issueId === snapshot.issueId) {
        pendingJury.delete(key);
      }
    }
    pendingJury.set(snapshot.key, snapshot);
    while (pendingJury.size > MAX_PENDING_JURY) {
      const oldestKey = pendingJury.keys().next().value as string;
      const evicted = pendingJury.get(oldestKey);
      pendingJury.delete(oldestKey);
      if (!evicted) continue;
      const diagnostic = "pending jury snapshot evicted (bound " + MAX_PENDING_JURY + " reached)";
      appendUnjudgedRecord(ctx, evicted.session, evicted.issueId, evicted, diagnostic, 0);
      unjudgedNotice(ctx, evicted.session, evicted.issueId, evicted.rowKey || "", diagnostic);
      persistPendingJury(ctx.cwd, evicted.session);
    }
    persistPendingJury(ctx.cwd, snapshot.session);
  }
  function enqueueJuryDrain<T>(session: string, task: () => Promise<T>): Promise<T> {
    const prior = juryDrainChains.get(session) ?? Promise.resolve();
    const run = prior.catch(() => undefined).then(task);
    juryDrainChains.set(session, run.then(() => undefined, () => undefined));
    return run;
  }
  function sendJuryWake(ctx: ExtensionContext, content: string): boolean {
    if (!ctx || ctx.mode === "print") return false;
    const sendMessage = (pi as any).sendMessage;
    if (typeof sendMessage !== "function") {
      notify(ctx, "Workforce jury continuation could not wake the session: pi.sendMessage unavailable; row stays open.", "warning");
      return false;
    }
    try {
      const pending = sendMessage.call(pi, { customType: "workforce-jury-no", content, display: false },
        { triggerTurn: true, deliverAs: "steer" });
      if (pending && typeof pending.catch === "function") {
        pending.catch((error: unknown) => degrade(ctx, "jury_wake", error));
      }
      return true;
    } catch (error) {
      degrade(ctx, "jury_wake", error);
      notify(ctx, "Workforce jury continuation could not wake the session; row stays open.", "warning");
      return false;
    }
  }
  /** The next reply is the corrected one, unless a newer message came while the juror read. */
  function questionRefused(session: string, issueId: string): void {
    if (!turnQuestions.get(session)?.has(issueId)) return;
    refusedQuestions.set(session, issueId);
    juryRowKeys.set(session, issueId);
  }
  async function drainPendingEntries(ctx: ExtensionContext, session: string, mode: "turn" | "idle"):
    Promise<{ continue: boolean; entries: any[] }> {
    if (ownSessionBusy(ctx, session)) return { continue: false, entries: [] };
    const entries = pendingSessionEntries(session);
    const outEntries: any[] = [];
    let continuation = false;
    for (const snapshot of entries) {
      pendingJury.delete(snapshot.key);
      persistPendingJury(ctx.cwd, session);
      let issue: any;
      try { issue = loadIssue(ctx.cwd, snapshot.session, snapshot.issueId); }
      catch { issue = undefined; }
      if (!issue) {
        const diagnostic = "jury snapshot unreachable: issue " + snapshot.issueId + " not found";
        appendUnjudgedRecord(ctx, session, snapshot.issueId, snapshot, diagnostic, 0);
        unjudgedNotice(ctx, session, snapshot.issueId, snapshot.rowKey || "", diagnostic);
        continue;
      }
      if (!dropApart(issue, snapshot)) continue;
      try {
        setJudgeStatus(ctx, judgeReadingStatus(snapshot.seats,
          snapshot.askText || snapshot.rowAsk || snapshot.issueId));
        let outcome: any;
        const snapshotEarlierReplies = Array.isArray(snapshot.earlierReplies)
          ? snapshot.earlierReplies
          : earlierRepliesOf(issue).filter((text) => text !== String(snapshot.reply ?? "").trim());
        try {
          outcome = await judgeAndRecord({
            cwd: ctx.cwd, sessionId: session,
            issue: { ...issue, id: snapshot.issueId,
              kinds: Array.isArray(snapshot.useKinds) ? snapshot.useKinds : issue.kinds,
              senses: Array.isArray(snapshot.useSenses) ? snapshot.useSenses : issue.senses },
            ask: snapshot.askText || issueAskFull(issue) || issue.ask || "", reply: snapshot.reply || "",
            evidence: Array.isArray(snapshot.evidence) ? snapshot.evidence : [],
            docket: { senses: Array.isArray(snapshot.seats) ? snapshot.seats : [],
              asks: Array.isArray(snapshot.asks) ? snapshot.asks : [],
              ...(snapshot.carried ? { carried: snapshot.carried } : {}),
              ...(Array.isArray(snapshot.sources) && snapshot.sources.length
                ? { sources: snapshot.sources } : {}) },
            earlierReplies: snapshotEarlierReplies,
            missing: Array.isArray(snapshot.missing) ? snapshot.missing : [],
            record: recordUpTo(ctx, snapshot.recordMark),
            trips: Array.isArray(snapshot.trips) ? snapshot.trips : [],
            sampled: Boolean(snapshot.sampled), model: `${ctx.model.provider}/${ctx.model.id}`, login: ctx.model.provider,
            thinking: ctx.thinkingLevel, agentDir: agentDir(),
            sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR, modelRegistry: ctx.modelRegistry,
            turn: snapshot.turn ?? null,
          });
        } finally {
          setJudgeStatus(ctx, undefined);
        }
        if (!isJudged(outcome.record) || !outcome.verdict) {
          unjudgedNotice(ctx, session, snapshot.issueId, snapshot.rowKey || "",
            outcome.diagnostic || outcome.record.diagnostic || "no verdict");
          continue;
        }
        appendTuiEntry(ctx, JURY_ENTRY_TYPE, verdictEntryData(outcome.record));
        if (shouldContinue(outcome.record)) {
          const rounds = Number(snapshot.rounds ?? 0);
          const nextRounds = rounds + 1;
          juryRounds.set(session, nextRounds);
          if (nextRounds < 3) {
            const content = "Stop hook reported a problem:\n" + continuationReason(outcome.verdict,
              Array.isArray(snapshot.missing) ? snapshot.missing : [], snapshot.unused, snapshot.counts);
            if (mode === "turn") {
              outEntries.push({ type: "custom_message", customType: "workforce-jury-no",
                content, display: false });
              continuation = true;
            }
            const goesOn = mode === "turn" || sendJuryWake(ctx, content);
            if (goesOn && !snapshot.rowKey && repliedQuestion(issue)) questionRefused(session, snapshot.issueId);
          } else {
            const message = `Workforce jury ${snapshot.issueId}: cap 3 reached; ask remains open.`;
            setJuryCapNotice(ctx, session, snapshot.issueId, message, snapshot.rowAsk);
          }
        } else {
          juryRounds.set(session, 0);
        }
      } catch (error) {
        const diagnostic = "deferred jury failed: " + (error instanceof Error ? error.message : String(error));
        appendUnjudgedRecord(ctx, session, snapshot.issueId, snapshot, diagnostic, 0);
        unjudgedNotice(ctx, session, snapshot.issueId, snapshot.rowKey || "", diagnostic);
      }
    }
    persistPendingJury(ctx.cwd, session);
    return { continue: continuation, entries: outEntries };
  }
  function drainPendingJury(ctx: ExtensionContext, session: string, mode: "turn" | "idle"):
    Promise<{ continue: boolean; entries: any[] }> {
    return enqueueJuryDrain(session, async () => {
      loadPendingJury(ctx, session);
      return drainPendingEntries(ctx, session, mode);
    });
  }
  function scheduleIdleJuryDrain(session: string): void {
    const ctx = sessionContexts.get(session);
    if (!ctx || ctx.mode === "print" || recordsOff(ctx, session)) return;
    loadPendingJury(ctx, session);
    if (!pendingSessionEntries(session).length) return;
    if (ownSessionBusy(ctx, session)) return;
    void drainPendingJury(ctx, session, "idle").catch((error) => degrade(ctx, "jury_drain", error));
  }
  function finalizeSessionPending(ctx: ExtensionContext, session: string, diagnostic: string): void {
    if (recordsLink(ctx.cwd)) {
      for (const entry of pendingSessionEntries(session)) pendingJury.delete(entry.key);
      return;
    }
    loadPendingJury(ctx, session);
    for (const snapshot of pendingSessionEntries(session)) {
      pendingJury.delete(snapshot.key);
      appendUnjudgedRecord(ctx, session, snapshot.issueId, snapshot, diagnostic, 0);
      unjudgedNotice(ctx, session, snapshot.issueId, snapshot.rowKey || "", diagnostic);
    }
    persistPendingJury(ctx.cwd, session);
  }

  function hasLiveActivity(session: string): boolean {
    const tools = activeTools.get(session);
    if (tools && tools.size > 0) return true;
    const agents = liveAgents.get(session);
    if (agents && agents.length > 0) return true;
    const ctx = sessionContexts.get(session);
    if (!ctx) return false;
    try { return activityCounts(ctx.cwd, session).runningScripts > 0; } catch { return false; }
  }

  function hasListedAgents(session: string): boolean {
    try { return listAgentsFor(session).length > 0; } catch { return false; }
  }

  function hasTimerActivity(session: string): boolean {
    return hasLiveActivity(session) || hasListedAgents(session);
  }

  function stopActivityTimer(session: string): void {
    const timer = activityTimers.get(session);
    if (timer !== undefined) {
      clearInterval(timer);
      activityTimers.delete(session);
    }
  }

  function ensureActivityTimer(session: string): void {
    if (activityTimers.has(session)) return;
    if (!hasTimerActivity(session)) return;
    const timer = setInterval(() => {
      const ctx = sessionContexts.get(session);
      if (!ctx) {
        stopActivityTimer(session);
        return;
      }
      subagentRuntime.refreshAgents(ctx, session, "timer");
      refreshWorkforceUi(ctx, session, currentIssue.get(session));
      if (!hasTimerActivity(session)) {
        stopActivityTimer(session);
        scheduleIdleJuryDrain(session);
      }
    }, activityRefreshMs());
    if (typeof (timer as any).unref === "function") (timer as any).unref();
    activityTimers.set(session, timer);
  }

  function syncActivityTimer(session: string): void {
    if (hasTimerActivity(session)) ensureActivityTimer(session);
    else stopActivityTimer(session);
  }

  activityChanged = (ctx, session) => {
    if (!ctx || !session) return;
    sessionContexts.set(session, ctx);
    refreshWorkforceUi(ctx, session, currentIssue.get(session));
    syncActivityTimer(session);
    if (!ownSessionBusy(ctx, session)) scheduleIdleJuryDrain(session);
  };

  agentsChanged = (ctx, session, agents) => {
    if (!ctx || !session) return;
    sessionContexts.set(session, ctx);
    if (agents && agents.length) liveAgents.set(session, agents);
    else liveAgents.delete(session);
    refreshWorkforceUi(ctx, session, currentIssue.get(session));
    syncActivityTimer(session);
  };

  registerQuestionTool(pi, (session, activity) => {
    const loop = loops.get(session);
    if (loop && (!activity || activity.phase === "start")) loop.questionStop = true;
    if (!activity) return;
    if (activity.phase === "start") {
      pushMainPrompt(session, "question", {
        kind: "question", title: activity.question, question: activity.question,
      });
    } else {
      popMainPrompt(session, "question");
    }
  });

  pi.on("ui_prompt_start", async (event: any, ctx) => {
    const session = sessionId(ctx);
    const kind = String(event?.kind ?? "dialog");
    if (kind === "custom") return; // the agent overlay's own custom prompt
    pushMainPrompt(session, `ui:${kind}`, {
      kind,
      ...(typeof event?.title === "string" && event.title ? { title: event.title } : {}),
    });
  });

  pi.on("ui_prompt_end", async (event: any, ctx) => {
    const session = sessionId(ctx);
    const kind = String(event?.kind ?? "");
    if (kind === "custom") return;
    if (kind) popMainPrompt(session, `ui:${kind}`);
    else {
      const notices = mainPromptNotices.get(session);
      if (notices) {
        for (const key of [...notices.keys()]) {
          if (key.startsWith("ui:")) notices.delete(key);
        }
        if (!notices.size) mainPromptNotices.delete(session);
        agentOverlays.get(session)?.requestRender();
      }
    }
  });

  pi.registerTool({
    name: "workforce_done",
    label: "Workforce Done",
    description: "Tick or add a row in the current Workforce issue asks checklist " +
      "(status: done, answered, dropped, standing, blocked, waiting, waiting: user, held, open, or working)",
    promptSnippet: "Tick or add a Workforce asks row with optional one-line proof",
    promptGuidelines: [
      "Use only workforce_done { item, status, proof } to change a row's status or add a row " +
        "for the current issue; do not edit the asks checklist by hand.",
      "When the user asks you to wait with something, its row is \"held\" with \"quote\", his own words: only " +
        "his go frees it. A row that waits for his answer to your question is \"waiting: user\".",
    ],
    parameters: Type.Object({
      item: Type.String({ description: "The row's full ask or short text to update, or the new row text" }),
      status: Type.String({ description: "done, answered, dropped, standing, blocked, waiting, waiting: user, held, open, or working" }),
      quote: Type.Optional(Type.String({ description: "For held: the user's words that ask you to wait" })),
      proof: Type.Optional(Type.String({ description: "Optional one-line proof or reason" })),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const session = sessionId(ctx);
      sessionContexts.set(session, ctx);
      if (recordsOff(ctx, session)) {
        const text = `workforce_done: ${noWorkList(ctx)} There is nothing to mark; go on with the work.`;
        return { content: [{ type: "text", text }], details: { status: "error", error: text }, isError: true };
      }
      let issueId = currentIssue.get(session);
      if (!issueId) {
        try {
          issueId = resolveCurrentWork(ctx.cwd, session)?.issue.id
            ?? loadLatestWork(ctx.cwd, session)?.issue.id;
        } catch { issueId = undefined; }
      }
      if (!issueId) {
        return {
          content: [{ type: "text", text: "workforce_done: no current Workforce issue" }],
          details: { status: "error" }, isError: true,
        };
      }
      try {
        const result = markAskRow(ctx.cwd, session, issueId, {
          item: params.item, status: params.status,
          ...(params.proof !== undefined ? { proof: params.proof } : {}),
          quote: params.quote, typed: typedNow.get(session)?.texts,
        });
        if (result.closed) noteClosedIssue(session, result.targetIssue || issueId);
        currentIssue.set(session, issueId);
        clearAskRepair(session, result.path);
        try {
          const rawStatus = String(result.status || "").trim().toLowerCase().replace(/\.+$/, "");
          const targetIssue = loadIssue(ctx.cwd, result.targetSession, result.targetIssue);
          const targetRow = (targetIssue?.items ?? []).find((entry: any) =>
            entry && !entry.channel && String(entry.ask) === result.ask)
            ?? (targetIssue?.items ?? []).find((entry: any) =>
              entry && !entry.channel && oneLine(entry.ask) === oneLine(result.ask));
          const rowStatus = String(targetRow?.status || "").trim().toLowerCase();
          const userHeld = rawStatus === "waiting: user" || rowStatus === "waiting: user" ||
            isUserHeld(targetRow) || /^user$/i.test(String(targetRow?.waitingOn ?? "").trim());
          const agentWait = !userHeld && (rawStatus === "waiting" || rowStatus === "waiting" || Boolean(targetRow?.waitingOn) ||
            ((["blocked", "open"].includes(rawStatus) || ["blocked", "open"].includes(rowStatus)) &&
              Boolean(agentSpawnIdFor(targetIssue, targetRow ||
                { ask: result.ask, status: rawStatus, proof: result.proof }, rawStatus || rowStatus,
                (liveAgents.get(session) ?? []).map((agent) => agent.spawnId)))));
          if (agentWait) recordWaitingMark(session, result.targetSession, result.targetIssue, result.ask);
        } catch { /* waiting-intent bookkeeping is advisory */ }
        refreshWorkforceUi(ctx, session, issueId);
        const proofText = result.proof ? ` (proof: ${result.proof})` : "";
        const carried = result.location === "carried" && result.targetIssue !== issueId
          ? ` (carried row from ${result.targetIssue})` : "";
        const closeText = result.closed
          ? ` Issue ${result.targetIssue} closed.`
          : ` ${result.openCount} open.`;
        const splitText = result.fallbackPending
          ? " The request still has to be split into items." : "";
        const text = `Marked "${result.short}" ${result.status}${proofText}${carried}.${closeText}${splitText}`;
        return {
          content: [{ type: "text", text }],
          details: { status: "ok", ...result },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `workforce_done failed: ${message}` }],
          details: { status: "error", error: message }, isError: true,
        };
      }
    },
  });

  /** The next turns work on this request, asked for with this text: evidence and loop start afresh. */
  function startRequest(ctx: ExtensionContext, session: string, work: { issue: any; asks: any }, text: string): void {
    currentIssue.set(session, work.issue.id);
    currentItemHints.set(session, issueAskFull(work.issue, work.asks) || work.issue.ask || work.asks.prompt || "");
    issueInputText.set(session, { issueId: work.issue.id, text });
    toolCounts.set(session, 0);
    const failedJurors = restartEvidence(ctx, session);
    rowEvidenceStarts.set(session, new Map());
    failedAttempts.set(session, new Map());
    askRowCalls.set(session, new Map());
    askWidenRows.set(session, new Set());
    changedTree.set(session, false);
    clearJuryNotice(ctx, session);
    asksSent.delete(session);
    const loop = initialLoopState(work.issue.id,
      Number(process.env.PI_WORKFORCE_LOOP_CAP ?? 25));
    loop.prompt = text;
    loop.unjudged = failedJurors;
    loops.set(session, loop);
  }

  const BARE_CONTINUE = /^\s*(?:(?:ok|okay|yes|yeah|sure|right|alright)[,\s]+)*(?:please\s+)?(?:(?<go>go(?:\s+(?:on|ahead|for\s+it))?|start)|continue|resume|carry\s+on|keep\s+going|proceed|next)(?:[\s,.:;!-]+(?:please|now|then|with\s+(?:it|that|the\s+rest|the\s+list))?)*[\s.,;:!?\u2026]*$/i;
  const GO_WORD = /^\s*(?:ok(?:ay)?[\s,]+)?go[\s.,;:!\u2026]*$/i;
  const isGo = (text: string): boolean => Boolean(BARE_CONTINUE.exec(text)?.groups?.go) && !text.includes("?");
  const typedByUser = (text: string): boolean => opensIssue(text) &&
    !PEER_NOTE_INPUT.test(text) && !/^\s*\[agent-msg\s/i.test(text);

  /** His go, and the turn that it follows. */
  function goOf(ctx: ExtensionContext, session: string, text: string, queued: boolean): Go {
    const go: Go = { word: GO_WORD.test(text), queued };
    if (typeof ctx.sessionManager?.getBranch === "function") {
      try {
        go.last = lastTurn(ctx.sessionManager.getBranch(), typedByUser, queued ? assistantText(streaming.get(session)) : undefined);
      } catch (error) { degrade(ctx, "last_turn", error); }
    }
    // A go that he took back out of Pi's queue was none.
    const untold = ctx.hasPendingMessages?.() === false ? undefined : stillHeld.get(session);
    // He has said "go" already, or the reply to a longer go told him that this word is needed.
    go.again = go.word && (untold ? untold.word : Boolean(go.last) && (GO_WORD.test(go.last!.typed) ||
      !queued && go.last!.left !== "cut" && isGo(go.last!.typed)));
    return go;
  }

  function stillHeldLine(session: string): string {
    const rows = stillHeld.get(session)?.rows;
    stillHeld.delete(session);
    return rows ? "The user's go answers your last question or goes on with the work before it. Say in one line of your reply that this is " +
      "still held and that \"go\" frees it: " + rows.join("; ") : "";
  }

  const receiveInput = async (event: any, ctx: ExtensionContext, whole = String(event.text || "")): Promise<{ action: "continue" }> => {
    const session = sessionId(ctx);
    rememberTurnOrigin(session, {
      source: event.source, text: event.text,
      customType: (event as any).customType, message: (event as any).message,
      details: (event as any).details,
    });
    if (event.source === "extension") return { action: "continue" };
    if (!PEER_NOTE_INPUT.test(String(event.text || ""))) await handoffModel.typed(ctx, String(event.text || ""), whole);
    rememberSkillMessage(session, { role: "user", content: event.text });
    waitingMarked.delete(session);
    sessionContexts.set(session, ctx);
    process.env.PI_WORKFORCE_SESSION_ID = session;
    process.env.PI_WORKFORCE_PROJECT_DIR = ctx.cwd;
    closedThisTurn.delete(session);
    if (recordsOff(ctx, session)) {
      refreshWorkforceUi(ctx, session);
      return { action: "continue" };
    }
    try {
      checklistSynced.delete(session);
      absorbAllSessionChecklists(ctx.cwd, session);
      const text = String(event.text || "");
      // Pi sends "interactive" for typed text and "rpc" for API clients.
      const userTyped = ["interactive", "rpc"].includes(event.source) && typedByUser(text);
      if (userTyped) turnQuestions.set(session, new Set(sideIssues.get(session)));
      const queued = event.streamingBehavior;
      if (userTyped && !inChildSession()) {
        typedNow.set(session, { queued, texts: [...(queued ? typedNow.get(session)?.texts ?? [] : []),
          { text, at: new Date().toISOString() }] });
      } else if (!queued) typedNow.delete(session);
      const bareContinue = userTyped && BARE_CONTINUE.exec(text);
      const go = userTyped && isGo(text) ? goOf(ctx, session, text, Boolean(queued)) : undefined;
      const released = userTyped ? releaseUserHeld(ctx.cwd, session, text, go,
        resolveCurrentWork(ctx.cwd, session, currentIssue.get(session))?.issue.id) : undefined;
      if (released?.freed) absorbAllSessionChecklists(ctx.cwd, session);
      if (released?.kept.length) stillHeld.set(session, { rows: released.kept, word: go!.word });
      else if (go || !queued) stillHeld.delete(session);
      // A bare "go on" after a hold is the user freeing the held rows, not a new ask.
      const goesOn = Boolean(released?.issue && (bareContinue || released.ordered));
      const previousWork = resolveCurrentWork(ctx.cwd, session, goesOn ? released!.issue : currentIssue.get(session));
      const continueExisting = Boolean(goesOn && previousWork);
      const admitted = opensIssue(event.text) && !continueExisting;
      const previous = admitted
        ? previousWork
        : undefined;
      const question = Boolean(admitted && sideQuestion(event.text));
      const side = Boolean(question && previous && issueHasOpenWork(previous.issue) && !repliedQuestion(previous.issue));
      const work = admitted
        ? createIssue(ctx.cwd, session, event.text, { typed: userTyped && !inChildSession(), ...(question ? { carry: false } : {}) })
        : (previousWork ?? loadLatestWork(ctx.cwd, session));
      if (!work) return { action: "continue" };
      if (question) {
        for (const map of [sideIssues, turnQuestions]) {
          map.set(session, (map.get(session) ?? new Set<string>()).add(work.issue.id));
        }
      }
      if (side && previous) {
        // A side question is recorded and answered, but it does not become the current work
        // issue or reset the loop that is still working the earlier rows.
        currentIssue.set(session, previous.issue.id);
        currentItemHints.set(session, issueAskFull(previous.issue, previous.asks) || previous.issue.ask || previous.asks.prompt || "");
        issueInputText.set(session, { issueId: previous.issue.id, text: event.text });
        if (!loops.has(session)) {
          const loop = initialLoopState(previous.issue.id,
            Number(process.env.PI_WORKFORCE_LOOP_CAP ?? 25));
          loop.prompt = issueAskFull(previous.issue, previous.asks) || previous.asks.prompt || previous.issue.ask || "";
          loops.set(session, loop);
        }
        toolCounts.set(session, 0);
        restartEvidence(ctx, session);
        rowEvidenceStarts.set(session, new Map());
        failedAttempts.set(session, new Map());
        askRowCalls.set(session, new Map());
        askWidenRows.set(session, new Set());
        changedTree.set(session, false);
        ledgerInput(ctx.cwd, session, event.source, event.text, work.issue.id);
        refreshWorkforceUi(ctx, session, previous.issue.id);
        return { action: "continue" };
      }
      startRequest(ctx, session, work, event.text);
      if (admitted) {
        try { writeQueueFile(ctx.cwd, session, work.issue.id); }
        catch (error) { degrade(ctx, "queue_file", error); }
      }
      ledgerInput(ctx.cwd, session, event.source, event.text, work.issue.id);
      refreshWorkforceUi(ctx, session, work.issue.id);
    } catch (error) { degrade(ctx, "input", error); }
    return { action: "continue" };
  };
  pi.on("input", (event, ctx) => receiveInput(event, ctx));

  pi.on("before_agent_start", async (_event, ctx) => {
    const session = sessionId(ctx);
    sessionContexts.set(session, ctx);
    process.env.PI_WORKFORCE_SESSION_ID = session;
    process.env.PI_WORKFORCE_PROJECT_DIR = ctx.cwd;
    try {
      const startEvent: any = _event || {};
      if (startEvent.messageType === "custom" || startEvent.message?.customType) {
        const message = startEvent.message || {};
        typedNow.delete(session);
        rememberTurnOrigin(session, {
          source: "extension", customType: message.customType,
          text: message.content, details: message.details,
        });
      } else if (startEvent.messageType === "user" && typeof startEvent.prompt === "string" && startEvent.prompt) {
        rememberTurnOrigin(session, { source: "user", text: startEvent.prompt });
      }
      const promptOptions = (_event as any)?.systemPromptOptions;
      if (promptOptions && Array.isArray(promptOptions.skills)) {
        loadedSkills.set(session, promptOptions.skills);
      }
      if (typeof (_event as any)?.prompt === "string" && (_event as any).prompt) {
        rememberSkillMessage(session, { role: "user", content: (_event as any).prompt });
      }
      if ((_event as any)?.message) rememberSkillMessage(session, (_event as any).message);
      const off = recordsOff(ctx, session);
      offerDoneTool(!off);
      if (off && Array.isArray(promptOptions?.skills)) {
        promptOptions.skills = promptOptions.skills.filter((skill: any) => skill?.name !== "workforce"); // it is about the list
      }
      if (!off) loadPendingJury(ctx, session);
      if (!ownSessionBusy(ctx, session)) scheduleIdleJuryDrain(session);
      const preId = currentIssue.get(session);
      if (preId) checkAndRecoverAsks(ctx, session, preId);
      const view = refreshWorkforceUi(ctx, session, currentIssue.get(session));
      const repairs = pendingAskRepairs(session);
      if (repairs.length) {
        _event.systemPromptOptions.sections["workforce-repair"] = repairs
          .map((info) => info.message)
          .concat("Repair the asks checklist now by writing the whole valid JSON file, or use workforce_done to tick rows.")
          .join("\n");
      }
      if (!view && !off) return;
      if (view) {
        currentIssue.set(session, view.issue.id);
        const stillHeldNow = stillHeldLine(session);
        _event.systemPromptOptions.sections["workforce"] = renderSystemSection(view)
          + "\nUse the question tool when human input is required; a question stops the work-list loop."
          + "\n" + checklistPrompt(ctx.cwd, session, view.issue.id)
          + (stillHeldNow && `\n${stillHeldNow}`);
        _event.systemPromptOptions.sections["workforce-work-list"] =
          "Show this work list as the first text of your reply, before any next tool call: print\n" +
          "every line below exactly as shown, including the and N more items line, and add no others:\n" +
          renderVisibleList(view);
      }
      const agents = discoverAgents(ctx.cwd);
      if (agents.length) {
        _event.systemPromptOptions.sections["workforce-org"] = DELEGATION_GUIDANCE + (view ? ` ${WAITING_ROW_GUIDANCE}` : "") +
          "\nAvailable agents:\n" + agents
            .map((agent) => `- ${agent.name} (${agent.readonly ? "readonly" : "write"}, spawn=${agent.spawn}): ${agent.description}`)
            .join("\n");
      }
      const jobs = discoverJobs(ctx.cwd, (project, folders) => cameWithRepository(project, folders, 2000));
      const stale = inChildSession() ? "" : staleHandoffLine(ctx.cwd, jobs.rows.filter((row) => !row.came).map((row) => row.name));
      if (jobs.note) _event.systemPromptOptions.sections["workforce-jobs"] = jobs.note + (stale && `\n${stale}`);
      const memory = readMemory(ctx.cwd, promptOptions?.contextFiles);
      if (memory.error) degrade(ctx, "memory", new Error(memory.error));
      if (memory.entries) degrade(ctx, "memory_entries", new Error(memory.entries));
      if (memory.ledger) degrade(ctx, "memory_ledger", new Error(memory.ledger));
      if (memory.lines.length) {
        _event.systemPromptOptions.sections["workforce-memory"] = memory.lines.map((line) => `- ${line}`).join("\n");
      }
    } catch (error) { degrade(ctx, "before_agent_start", error); }
  });

  pi.on("tool_call", async (event, ctx) => {
    const session = sessionId(ctx);
    sessionContexts.set(session, ctx);
    if (event.toolCallId) {
      const active = activeTools.get(session) ?? new Set<string>();
      active.add(event.toolCallId);
      activeTools.set(session, active);
      syncActivityTimer(session);
      toolArgs.set(event.toolCallId, event.input);
    }
    try {
      if (inChildSession()) return;
      const name = String(event.toolName || "");
      if (["write", "edit", "patch"].includes(name.toLowerCase()) && event.toolCallId) {
        const input = event.input ?? {};
        const target = resolveAsksTarget(ctx.cwd, (input as any).path ?? (input as any).file_path);
        if (target) {
          let captured: string | undefined;
          try { captured = captureAsks(target.path); }
          catch { captured = undefined; }
          asksWrites.set(event.toolCallId, { path: target.path, captured });
        }
      }
      const state = currentGuardState(session);
      if (isSubagentTool(name)) {
        state.dispatched = true;
        return;
      }
      if (!file_change(name, event.input, ctx.cwd, ctx.cwd)) return;
      if (!discoverAgents(ctx.cwd).length) return;
      if (state.dispatched || state.blocked) return;
      state.blocked = true;
      return { block: true, reason: INLINE_REASON };
    } catch { /* the dispatch guard is fail-open */ }
  });

  pi.on("tool_result", async (event, ctx) => {
    const session = sessionId(ctx);
    try {
      const name = String(event.toolName || "").toLowerCase();
      const additions: any[] = [];
      const off = recordsOff(ctx, session);
      const pendingAsk = event.toolCallId ? asksWrites.get(event.toolCallId) : undefined;
      if (event.toolCallId) asksWrites.delete(event.toolCallId);
      if (!off && !inChildSession() && !event.isError && ["write", "edit", "patch"].includes(name)) {
        const input = (event as any).input ?? {};
        const rawPath = pendingAsk?.path ?? (input as any).path ?? (input as any).file_path;
        const target = resolveAsksTarget(ctx.cwd, rawPath);
        if (target) {
          const check = checkAsksFile(target.path);
          if (check.exists && !check.valid) {
            let recovered: any;
            try {
              recovered = withStateLock(ctx.cwd, () => recoverAsksFile(ctx.cwd, target.session, target.issue,
                { capturedText: pendingAsk?.captured, createMissing: true }));
            } catch (error) { degrade(ctx, "asks_recovery", error); }
            const info: AsksRepairInfo = {
              path: target.path,
              issueId: target.issue,
              source: recovered?.source,
              message: `Workforce asks repair: ${target.path} the file was not valid JSON ` +
                `(${check.error || "invalid JSON"}); ` +
                (recovered?.recovered
                  ? `it was restored from ${recovered.source}; `
                  : "the plugin is using the issue record or last-good copy; ") +
                "write the whole file as valid JSON now, or tick rows with workforce_done { item, status, proof }.",
            };
            markAskRepair(session, info);
            additions.push({
              type: "text",
              text: `[workforce] ${target.path}: the file was not valid JSON, your change was undone; ` +
                "write the whole file as valid JSON, or use workforce_done { item, status, proof }." +
                (recovered?.recovered ? ` Restored from ${recovered.source}.` : ""),
            });
          } else if (check.exists && check.valid) {
            clearAskRepair(session, target.path);
            recordWaitingFromAsks(session, ctx.cwd, target.session, target.issue);
          }
        }
      }
      if (!inChildSession()) {
        try {
          const row = currentRowStuckContext(session, ctx.cwd);
          const args = (event as any).input ?? (event as any).args ?? {};
          if (row.issueId && row.rowAsk && !gateDisabled) {
            const state = askRowStateFor(session, row.issueId, row.rowAsk);
            const callId = String((event as any).toolCallId ?? "");
            const marker = callId || ("call-" + state.rows.length);
            if (!state.ids.has(marker)) {
              state.ids.add(marker);
              state.rows.push({
                name: event.toolName,
                status: (event as any).isError ? "error" : "completed",
                input: args,
                output: event,
              });
            }
            if (state.rows.length >= 25 && !hasLimitText(row.incoming)) {
              const blocker = causeAskBlocker({
                rowAsk: row.rowAsk,
                incoming: row.incoming,
                scopeEvidence: state.rows,
                activeTools: activeToolNames(),
              });
              if (blocker && claimWidenOnce(ctx, session, row.issueId, row.rowAsk, blocker, "ask")) {
                markAskFired(session, row.issueId, row.rowAsk);
                const current = channels.get(session) ?? emptyChannels();
                const counts = Object.fromEntries(SENSES.map((sense) =>
                  [sense, current[sense]?.successes ?? 0]));
                additions.push({ type: "text",
                  text: "Stop hook reported a problem:\n" +
                    askWidenInstruction(ctx, session, row.rowAsk, blocker, counts, state.rows) });
              }
            }
          }
          const failure = failedAttempt({
            toolName: event.toolName, args, result: event, isError: Boolean((event as any).isError),
            incoming: row.incoming,
          });
          if (failure && row.issueId) {
            const attempts = failedAttempts.get(session) ?? new Map<string, number>();
            failedAttempts.set(session, attempts);
            const key = [row.issueId, row.rowAsk, failure.key].join("\u0000");
            const count = (attempts.get(key) ?? 0) + 1;
            attempts.set(key, count);
            if (count >= 2 && claimWidenOnce(ctx, session, row.issueId, row.rowAsk, failure.blocker, "midrun")) {
              const unused = unusedForRow(ctx.cwd, session, row.rowAsk || row.issueId);
              const current = channels.get(session) ?? emptyChannels();
              const counts = Object.fromEntries(SENSES.map((sense) =>
                [sense, current[sense]?.successes ?? 0]));
              const instruction = reasonFor(["hearing"], {
                injected: false, senses: [], kinds: [{ kind: "stuck", sense: "hearing", juryOnly: false }],
                blocker: failure.blocker,
                blockerScope: blockerScope(failure.blocker, row.incoming || ""),
              }, unused, counts);
              additions.push({ type: "text",
                text: "Stop hook reported a problem:\n" + instruction });
            }
          }
        } catch (error) { degrade(ctx, "widen_midrun", error); }
      }
      if (isSubagentTool(name)) {
        if (!inChildSession()) currentGuardState(session).dispatched = true;
        if (additions.length) return { content: [...(event.content ?? []), ...additions] };
        return;
      }
      if (inChildSession()) {
        if (additions.length) return { content: [...(event.content ?? []), ...additions] };
        return;
      }
      if (isCountedTool(name)) {
        const state = currentGuardState(session);
        if (!state.dispatched) {
          state.calls += 1;
          if (state.calls % REMINDER_EVERY === 0 && discoverAgents(ctx.cwd).length) {
            additions.push({ type: "text", text: delegationReminder(state.calls) });
          }
        }
      }
      if (additions.length) return { content: [...(event.content ?? []), ...additions] };
    } catch { /* delegation reminder and asks recovery are advisory; never fail a tool result */ }
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const session = sessionId(ctx);
    sessionContexts.set(session, ctx);
    const active = activeTools.get(session);
    if (event.toolCallId) asksWrites.delete(event.toolCallId);
    if (event.toolCallId && active) {
      active.delete(event.toolCallId);
      if (active.size === 0) activeTools.delete(session);
    }
    if (recordsOff(ctx, session)) {
      toolArgs.delete(event.toolCallId);
      refreshWorkforceUi(ctx, session);
      syncActivityTimer(session);
      return;
    }
    try {
      toolCounts.set(session, (toolCounts.get(session) ?? 0) + 1);
      const answer = event.toolName === "question" ? (event as any).result?.details : undefined;
      if (answer?.custom && answer.answer) {
        typedNow.set(session, { ...typedNow.get(session), texts: [...(typedNow.get(session)?.texts ?? []),
          { text: String(answer.answer), at: new Date().toISOString() }] });
      }
      const args = toolArgs.get(event.toolCallId) ?? (event as any).args ?? (event as any).input ?? {};
      toolArgs.delete(event.toolCallId);
      // A call that only started an agent, or was refused, is no evidence yet.
      const noAgentResult = isSubagentTool(event.toolName) &&
        ["running", "refused"].includes(toolResultStatus((event as any).result) ?? "");
      const toolChannels = noAgentResult ? [] : channelsForTool(event.toolName, args);
      const counts = recordChannels(channels.get(session) ?? emptyChannels(), toolChannels, event.isError);
      channels.set(session, counts);
      if (isWriteTool(event.toolName) && !event.isError) changedTree.set(session, true);
      evidence.get(session)?.push({ name: event.toolName, status: event.isError ? "error" : "completed",
        input: args, output: (event as any).result ?? "" });
      ledgerTool(ctx.cwd, session, currentIssue.get(session), event.toolName,
        args, event.isError, toolChannels, counts, event.durationMs);
      const writtenPath = String((args as any)?.path ?? (args as any)?.file_path ?? "");
      if (!event.isError && isWriteTool(event.toolName) && /[\\/]\.pi[\\/]workforce[\\/]asks[\\/]/.test(writtenPath)) {
        try {
          const asksTarget = resolveAsksTarget(ctx.cwd, writtenPath);
          if (asksTarget) recordWaitingFromAsks(session, ctx.cwd, asksTarget.session, asksTarget.issue);
          const fileName = writtenPath.replace(/\\/g, "/").split("/").pop() || "";
          const prefix = safeId(session) + ".";
          const targetId = fileName.startsWith(prefix) && fileName.endsWith(".json")
            ? fileName.slice(prefix.length, -5) : "";
          if (/^i[0-9]+$/.test(targetId)) absorbSessionChecklist(ctx.cwd, session, targetId);
          else absorbAllSessionChecklists(ctx.cwd, session);
          checklistSynced.add(session);
        } catch (error) { degrade(ctx, "tool_checklist", error); }
      } else if (isWriteTool(event.toolName) || ["bash", "shell"].includes(String(event.toolName || "").toLowerCase())) {
        checklistSynced.delete(session);
      }
      if (!event.isError && ["bash", "shell"].includes(String(event.toolName || "").toLowerCase())) {
        const command = String((args as any)?.command ?? (args as any)?.cmd ?? "");
        const showIds = agentSayShowIds(command);
        if (showIds.length) {
          const result = (event as any).result;
          const exitCode = result && typeof result === "object"
            ? (result.details?.exitCode ?? result.exitCode) : undefined;
          if (exitCode === undefined || Number(exitCode) === 0) {
            const output = toolResultText(result);
            for (const id of showIds) {
              try {
                resolvePeerShow(ctx.cwd, session, id, output, (resolved) => {
                  const active = currentIssue.get(session);
                  if (active && active !== resolved.issueId) return;
                  const oldHint = currentItemHints.get(session) || "";
                  currentItemHints.set(session, resolved.fullAsk);
                  issueInputText.set(session, { issueId: resolved.issueId, text: resolved.fullAsk });
                  const loop = loops.get(session);
                  if (!loop || loop.issue !== resolved.issueId) return;
                  const replaced = [...(resolved.replacedAsks || []), oldHint].filter(Boolean);
                  const wasReplaced = (value: unknown) => replaced.some((old) => sameRowAsk(old, value));
                  if (loop.planned && wasReplaced(loop.planned)) loop.planned = resolved.ask;
                  if (loop.worked) {
                    const parts = String(loop.worked.key || "").split("\n");
                    if (parts.length >= 3 && wasReplaced(parts.slice(2).join("\n"))) {
                      loop.worked = { ...loop.worked,
                        key: [parts[0], parts[1], resolved.ask].join("\n") };
                    }
                  }
                });
              } catch (error) { degrade(ctx, "peer_show", error); }
            }
          }
        }
      }
      refreshWorkforceUi(ctx, session, currentIssue.get(session));
    } catch (error) { degrade(ctx, "tool_execution_end", error); }
    syncActivityTimer(session);
  });

  pi.on("message_update", (event: any, ctx) => { streaming.set(sessionId(ctx), event.message); });

  const isLastStep = (event: any): boolean =>
    !event.toolResults?.length || ["aborted", "error"].includes(event.outcome);
  /** True when Pi hands the model a message that he typed during the turn after this step of it. */
  const delivers = (event: any, queued: string): boolean => queued === "steer" || isLastStep(event);

  // No before_agent_start runs for a message that he typed during a turn.
  pi.on("turn_end", (event, ctx) => {
    const session = sessionId(ctx);
    streaming.delete(session);
    const queued = typedNow.get(session)?.queued;
    // Pi gives him back what he had queued when he stops the turn.
    if (!queued || !delivers(event, queued) || (event as any).outcome === "aborted" || ctx.hasPendingMessages?.() === false) return;
    const content = stillHeldLine(session);
    if (content) return { entries: [...(event.entries ?? []), { type: "custom_message", customType: "workforce-still-held", content, display: false }] };
  });

  pi.on("turn_end", async (event, ctx) => {
    const session = sessionId(ctx);
    // No records, no gate, jury or loop: the turn ends as it would without Workforce.
    if (recordsOff(ctx, session)) {
      refreshWorkforceUi(ctx, session);
      return;
    }
    let issueId = currentIssue.get(session);
    const reply = assistantText(event.message);
    const lastStep = isLastStep(event);
    const typed = typedNow.get(session);
    if (typed?.queued && delivers(event, typed.queued)) delete typed.queued;
    else if (lastStep) typedNow.delete(session);
    let replyHistoryTargets: Array<{ issueId: string; reply: string }> = [];
    const incomingEntries = Array.isArray(event.entries) ? event.entries.slice() : [];
    const incomingCount = incomingEntries.length;
    const entryOrigin = carriedEntryOrigin(event.entries);
    const originNow = turnOrigins.get(session);
    if (entryOrigin && (!originNow || originNow.kind === "extension")) {
      rememberTurnOrigin(session, { kind: entryOrigin, source: "entries" });
    }
    const printMode = ctx.mode === "print";
    // Pi print mode prints only when the final message is the assistant's; drop trailing
    // custom messages this handler added when the turn really ends, keeping their text.
    const finishEntries = (): any[] => {
      closedThisTurn.delete(session);
      if (!printMode) return event.entries;
      const added = Array.isArray(event.entries) ? event.entries.slice(incomingCount) : [];
      const dropped = added.filter((entry: any) => entry?.type === "custom_message");
      if (dropped.length) {
        try { ledgerPrintDropped(ctx.cwd, session, issueId, dropped); }
        catch (error) { degrade(ctx, "ledger_print_dropped", error); }
      }
      const kept = added.filter((entry: any) => entry?.type !== "custom_message");
      return [...incomingEntries, ...kept];
    };
    try {
      const sessionChannels = channels.get(session) ?? emptyChannels();
      if (issueId) checkAndRecoverAsks(ctx, session, issueId);
      if (!issueId) {
        const resolved = resolveCurrentWork(ctx.cwd, session);
        issueId = resolved?.issue.id;
        if (issueId) {
          currentIssue.set(session, issueId);
          checkAndRecoverAsks(ctx, session, issueId);
        }
      }
      ledgerTurnEnd(ctx.cwd, session, issueId, reply, toolCounts.get(session) ?? 0, sessionChannels);
      if (!issueId) {
        closedThisTurn.delete(session);
        return;
      }
      let closedBefore = new Set<string>();
      try { closedBefore = new Set(loadSessionIssues(ctx.cwd, session).filter((row: any) => row?.state === "closed").map((row: any) => row.id)); } catch { closedBefore = new Set(); }
      if (!checklistSynced.has(session)) absorbAllSessionChecklists(ctx.cwd, session);
      checklistSynced.delete(session);
      try {
        for (const row of loadSessionIssues(ctx.cwd, session)) {
          if (row && row.state === "closed" && !closedBefore.has(row.id)) noteClosedIssue(session, row.id);
        }
      } catch { /* closure bookkeeping is advisory */ }
      if (!(event as any).toolResults?.length && !evidenceKnown.has(session)) endReleased(ctx, session);
      const active = resolveCurrentWork(ctx.cwd, session, issueId);
      if (!active) {
        closedThisTurn.delete(session);
        return;
      }
      issueId = active.issue.id;
      currentIssue.set(session, issueId);
      let work = active;
      let issue = work.issue;
      refreshWorkforceUi(ctx, session, issueId);
      // Pi fires turn_end after every model response; only a finished reply is judged.
      if (Array.isArray((event as any).toolResults) && (event as any).toolResults.length > 0) return;
      if (reply.trim()) {
        replyHistoryTargets = [{ issueId, reply }];
        dropPendingJuryForIssue(ctx, session, issueId);
      }
      const drained = await drainPendingJury(ctx, session, "turn");
      if (drained.entries.length) event.entries = [...(event.entries ?? []), ...drained.entries];
      if (drained.continue) return { entries: event.entries, continue: true };
      const repair = consumeAskRepair(session, issueId);
      if (repair) {
        refreshWorkforceUi(ctx, session, issueId);
        return {
          entries: [
            ...(event.entries ?? []),
            { type: "custom_message", customType: "workforce-repair",
              content: repair.message, display: false },
          ],
          continue: true,
        };
      }
      let answeredSide = false;
      let lastSideId: string | undefined;
      const answeredSideIds: string[] = [];
      const correctedId = refusedQuestions.get(session);
      if (correctedId) {
        // This is the corrected reply: it is taken and judged as the first one was.
        refusedQuestions.delete(session);
        sideIssues.set(session, new Set([correctedId, ...(sideIssues.get(session) ?? [])]));
      }
      const pendingSide = sideIssues.get(session);
      if (pendingSide && pendingSide.size) {
        for (const sideId of [...pendingSide]) {
          try {
            // With rows of its own the current message is work: judged and continued as such.
            if (sideId !== issueId || !openWrittenRow(loadIssue(ctx.cwd, session, sideId))) {
              recordQuestionReply(ctx.cwd, session, sideId, reply);
              answeredSide = true;
              if (reply.trim()) {
                lastSideId = sideId;
                answeredSideIds.push(sideId);
              }
            }
          } catch (error) { degrade(ctx, "side_question", error); }
          pendingSide.delete(sideId);
        }
        if (!pendingSide.size) sideIssues.delete(session);
        if (answeredSide) {
          if (answeredSideIds.length) {
            replyHistoryTargets = answeredSideIds.map((sideId) => ({ issueId: sideId, reply }));
          }
          refreshWorkforceUi(ctx, session, issueId);
        }
      }
      const recordedAnswers = observeTurnAnswers(ctx.cwd, session, reply);
      if (answeredSide && lastSideId && lastSideId === issueId) {
        const refreshed = resolveCurrentWork(ctx.cwd, session, issueId);
        if (refreshed) {
          work = refreshed;
          issue = work.issue;
        }
      } else if (issue && recordedAnswers.has(issue.id)) {
        issue.answerDigest = recordedAnswers.get(issue.id);
        if (!issue.answerReply) issue.answerReply = String(reply ?? "").trim();
      }
      const numericCounts: Record<string, number> = Object.fromEntries(
        SENSES.map((sense) => [sense, sessionChannels[sense]?.successes ?? 0]));
      const evidenceRows = evidence.get(session) ?? [];
      const rowTagChoice = (row: any, fallbackKinds: any, fallbackSenses: any) => {
        const kinds = Array.isArray(row?.kinds) && row.kinds.length ? row.kinds
          : (Array.isArray(fallbackKinds) ? fallbackKinds : []);
        const senses = Array.isArray(row?.senses) && row.senses.length ? row.senses
          : (Array.isArray(fallbackSenses) ? fallbackSenses : []);
        return { kinds, senses };
      };
      const workedRowFor = (loopState: any) => {
        if (!loopState || loopState.phase !== "work" || !loopState.worked) return undefined;
        const parts = String(loopState.worked.key || "").split("\n");
        if (parts.length < 3) return undefined;
        const rowSession = parts[0] || session;
        const rowIssueId = parts[1] || issueId;
        const rowAsk = parts.slice(2).join("\n");
        let rowIssue: any;
        let rowAsks: any;
        if (rowIssueId === issueId) { rowIssue = issue; rowAsks = work.asks; }
        else {
          try {
            rowIssue = loadIssue(ctx.cwd, rowSession, rowIssueId);
            rowAsks = loadAskFile(ctx.cwd, rowSession, rowIssueId);
          } catch { rowIssue = undefined; rowAsks = undefined; }
        }
        const rows = [...(Array.isArray(rowIssue?.items) ? rowIssue.items : []),
          ...(Array.isArray(rowAsks?.items) ? rowAsks.items : [])];
        const row = rows.find((entry: any) => entry && !entry.channel && sameRowAsk(entry.ask, rowAsk));
        return { row, rowAsk, rowIssue, rowAsks, rowSession, rowIssueId };
      };
      const loop = loops.get(session);
      const workedNow = workedRowFor(loop);
      const bareContinueTurn = Boolean(turnOrigins.get(session)?.bareContinue);
      const bareCarryOnly = bareContinueTurn && !workedNow;
      // Rows the user released that are finished but not checked bring their own tags to the
      // WIDEN line, the gate and the jury, next to those of the current request.
      // A row whose juror failed three times waits for the next message, which ends its check.
      const released = ((loop?.unjudged ?? 0) < 3 ? finishedReleasedRows(ctx.cwd, session) : []).map((entry) => {
        const before = keptWork.get(keptKey(entry.issue, entry.row.ask));
        const kept = before?.freed === entry.row.freed ? {
          evidence: [...before!.evidence, ...evidenceRows],
          counts: Object.fromEntries(SENSES.map((sense) => [sense, before!.counts[sense] + numericCounts[sense]])),
        } : undefined;
        const tags = rowTagChoice(entry.row, entry.issue.kinds, entry.issue.senses);
        // A channel opened before the last message is not asked for again.
        const asks = (sense: any) => !(kept && kept.counts[sense] > 0 && numericCounts[sense] <= 0);
        return { ...entry, kept, tags: { senses: tags.senses.filter(asks), kinds: tags.kinds.filter((kind: any) =>
          asks((typeof kind === "string" ? hitForKind(kind) : kind)?.sense)) } };
      });
      const askRows = (target: any): any[] => (target?.items ?? []).filter((item: any) =>
        item && !item.channel && item.ask && statusWord(item) !== "superseded" && (!item.fallback || item.freed));
      // The current request is nothing but released rows, each judged on its own when finished.
      const askedNow = workedNow?.row ? [workedNow.row] : askRows(workedNow?.rowIssue ?? issue);
      const onlyReleased = askedNow.some((item) => item.freed && itemDone(item)) &&
        askedNow.every((item) => item.freed);
      // Nothing is demanded for a row that waits for the user, nor for an open one before the session was
      // asked whether he holds it: that comes with the loop's next message (HOLD_LINE).
      // Nor for a request that its rows replaced: only its place is kept, for the numbers of the others.
      const ownRows = (issue.items ?? []).filter((item: any) =>
        item && !item.channel && item.ask && statusWord(item) !== "superseded");
      const noStatus = ownRows.every((item: any) => item.fallback === true);
      const unasked = Boolean(loop && !loopDisabled && !loop.choiceSent && loop.count < loop.cap) && !workedNow &&
        !answeredSide && holdUnasked(issue) && !(noStatus && turnQuestions.get(session)?.has(issueId));
      const waits = workedNow ? [] : ownRows.filter((item: any) => !itemDone(item) && (isUserHeld(item) || unasked));
      const heldNow = waits.length > 0 && waits.length === ownRows.length;
      const worked = (rows: any[]) => rows.some((row: any) => !["workforce_done", "question"].includes(row.name));
      // A reply or a request that ends in a question stops the loop. It still asks when there is work to
      // judge, or when the gate would send this reply back.
      const mustAsk = heldNow && unasked && (isHandoff(reply) || /\?\s*$/.test(loop!.prompt || "")) &&
        (noStatus && worked(evidenceRows) || !gateDisabled && decideGate({ counts: numericCounts, continuation: false,
          enabled: true, ask: { injected: false, senses: issue.senses ?? [],
            kinds: (issue.kinds ?? []).map((kind: any) => hitForKind(kind)).filter(Boolean) as any[] } }).block);
      // Once the user has freed rows of this message, the ones that were done or checked before ask
      // for nothing, and a freed one that is still open only for what this turn has opened for it.
      const past = workedNow || openFallbackCount(issue) ? [] : askRows(issue).filter((item) =>
        item.freed && !(releaseUnchecked(item) && itemDone(item)));
      const met = (sense: any) => numericCounts[sense] > 0;
      const begun = past.filter((item) => !itemDone(item)).map((item) => ({
        senses: (item.senses ?? []).filter(met),
        kinds: (item.kinds ?? []).filter((kind: any) => met((typeof kind === "string" ? hitForKind(kind) : kind)?.sense)) }));
      const apart = [...new Set([...apartRows(issue), ...past, ...(heldNow ? [] : waits)])];
      if (apart.length) {
        // Nothing may be demanded for these: go on with what else the message asked.
        const items = askRows(issue).filter((item) => !apart.includes(item) && !isApart(issue, work.asks, item.ask));
        const ask = items.map((item) => item.ask).join("\n");
        // A row without own tags keeps those of the message that none of these rows brought.
        const ended = mergeTags(apart);
        const rest = { kinds: (issue.kinds ?? []).filter((kind: any) => !ended.kinds.includes(kind)),
          senses: (issue.senses ?? []).filter((sense: any) => !ended.senses.includes(sense)) };
        const tags = mergeTags(items.filter((item) => !item.freed).map((item) =>
          item.kinds?.length || item.senses?.length ? item : rest));
        issue = { ...issue, ...tags, items, ask, askFull: ask,
          // Its finished rows are judged on this reply, though the message still has open ones.
          ...((past.length || waits.length) && !issueIsAnswered(issue) ? { answerDigest: replyDigest(reply) } : {}) };
        work = { ...work, issue, asks: { ...work.asks, prompt: ask, promptFull: ask, items } };
      }
      const turnTags = mergeTags([bareCarryOnly || heldNow ? {} : rowTagChoice(workedNow?.row, issue.kinds, issue.senses),
        ...begun, ...released.map((entry) => entry.tags)]);
      const rowStarts = rowEvidenceStarts.get(session) ?? new Map<string, number>();
      rowEvidenceStarts.set(session, rowStarts);
      const fullIssueAskNow = issueAskFull(issue, work.asks);
      const rowAskNow = ownRowAsk(session, issueId,
        fullAskFor(issue, work.asks,
          workedNow?.rowAsk || loop?.planned || fullIssueAskNow || work.asks?.prompt || issue.ask || ""));
      const rowIdNow = [issueId, rowAskNow].join("\n");
      if (!rowStarts.has(rowIdNow)) rowStarts.set(rowIdNow, 0);
      const rowStartNow = rowStarts.get(rowIdNow) ?? 0;
      const rowEvidenceNow = evidenceRows.slice(rowStartNow);
      const rowHearingNow = evidenceHearing(rowEvidenceNow);
      const incomingNow = [...new Set([fullIssueAskNow, issue.ask, work.asks?.promptFull,
        work.asks?.prompt, loop?.prompt, rowAskNow].filter(Boolean))].join("\n");
      const foundInstruments = (() => {
        try {
          return listInstruments({ cwd: ctx.cwd, loadedSkills: loadedSkills.get(session) });
        } catch (error) {
          degrade(ctx, "instruments", error);
          return { agents: [], skills: [], skillEntries: [] };
        }
      })();
      const usedAtStop = usedSources(evidenceRows, skillUseMessages.get(session) ?? []);
      const activeToolsNow = activeToolNames();
      const failedSearchError = failedWebSearch(evidenceRows);
      const unusedForAsk = (preferred?: string, used = usedAtStop): any => {
        const workedRow = workedRowFor(loop);
        const askText = fullAskFor(issue, work.asks,
          preferred ?? workedRow?.rowAsk ?? loop?.planned ??
            (fullIssueAskNow || work.asks?.prompt || issue.ask || ""));
        return unusedInstruments(foundInstruments, used,
          { ask: askText, cwd: ctx.cwd, activeTools: activeToolsNow,
            ...(failedSearchError ? { failedSearchError } : {}) });
      };
      const tryJury = async (targetWork: { issue: any; asks: any }, targetId: string,
        rowOptions: { rowAsk?: string; rowStatus?: string; rowKinds?: any[]; rowSenses?: any[];
          releasedIn?: string; kept?: { evidence: any[]; counts: Record<string, number> } } = {},
        passedUnused?: any):
        Promise<{ continue: boolean; entries: any[]; unjudged?: boolean; capped?: boolean }> => {
        if (juryDisabled) return { continue: false, entries: event.entries };
        if (!rowOptions.rowAsk && targetId !== lastSideId && repliedQuestion(targetWork.issue)) {
          return { continue: false, entries: event.entries };
        }
        const targetIssue = targetWork.issue;
        const seenRows = rowOptions.kept?.evidence ?? evidenceRows;
        const seenCounts = rowOptions.kept?.counts ?? numericCounts;
        if (!rowOptions.rowAsk && issueIsAnswered(targetIssue) &&
            (!targetIssue.answerDigest || targetIssue.answerDigest !== replyDigest(reply))) {
          return { continue: false, entries: event.entries };
        }
        const rowStillOpen = (() => {
          if (!targetIssue || targetIssue.state === "closed" || issueIsAnswered(targetIssue)) return false;
          if (rowOptions.rowAsk) {
            if (rowOptions.rowStatus && itemDone({ ask: rowOptions.rowAsk, status: rowOptions.rowStatus })) return false;
            const items = [...(Array.isArray(targetIssue.items) ? targetIssue.items : []),
              ...(Array.isArray(targetWork.asks?.items) ? targetWork.asks.items : [])];
            const match = items.find((item: any) => item && !item.channel && sameRowAsk(item.ask, rowOptions.rowAsk));
            return match ? !itemDone(match) : true;
          }
          return true;
        })();
        const isQuestion = !rowOptions.rowAsk && targetId === lastSideId;
        if (rowStillOpen && ownSessionBusy(ctx, session) && replyOnlyReportsRunning(reply)) {
          if (isQuestion && targetId === correctedId) refusedQuestions.set(session, targetId);
          return { continue: false, entries: event.entries };
        }
        try {
          const thresholds = loadThresholds();
          const blind = sampleRate("OWF_BLIND_SAMPLE", thresholds?.samples?.blind ?? 20);
          const audit = sampleRate("OWF_AUDIT_SAMPLE", thresholds?.samples?.audit ?? 5);
          const useKinds = bareCarryOnly && !rowOptions.releasedIn ? []
            : (Array.isArray(rowOptions.rowKinds) && rowOptions.rowKinds.length
              ? rowOptions.rowKinds : (targetIssue.kinds || []));
          const useSenses: any[] = bareCarryOnly && !rowOptions.releasedIn ? []
            : (Array.isArray(rowOptions.rowSenses) && rowOptions.rowSenses.length
              ? rowOptions.rowSenses.slice()
              : (Array.isArray(targetIssue.senses) ? targetIssue.senses.slice() : []));
          const gateKinds = useKinds.map((kind: any) =>
            typeof kind === "string" ? hitForKind(kind) : kind).filter(Boolean) as any[];
          for (const hit of gateKinds) {
            if (hit && hit.sense && (SENSES as readonly string[]).includes(hit.sense) && !useSenses.includes(hit.sense)) {
              useSenses.push(hit.sense);
            }
          }
          const recordItemsEarly = Array.isArray(targetIssue.items) ? targetIssue.items : [];
          const allItemsEarly = Array.isArray(targetWork.asks?.items) ? targetWork.asks.items : [];
          const askTextEarly = fullAskFor(targetIssue, targetWork.asks,
            rowOptions.rowAsk || issueAskFull(targetIssue, targetWork.asks) ||
              targetWork.asks?.prompt || targetIssue.ask || "");
          const uniqueRows = (items: any[]) => [...new Map(items.map((item) => [String(item.ask), item])).values()];
          const checklistRowsEarly = uniqueRows([...recordItemsEarly, ...allItemsEarly].filter((item: any) =>
            item && !item.channel && item.ask &&
            (rowOptions.rowAsk ? sameRowAsk(item.ask, rowOptions.rowAsk) : !item.fallback)));
          const peerChecklistRows = uniqueRows([...recordItemsEarly, ...allItemsEarly].filter((item: any) =>
            item && !item.channel && item.ask));
          const ownSensesBeforeAsks = useSenses.slice();
          const wantsAsks = countAsks(askTextEarly).count >= 2 || checklistRowsEarly.length >= 2 ||
            (Boolean(targetIssue.peer) && peerChecklistRows.length > 0);
          if (wantsAsks && !useSenses.includes("asks")) useSenses.push("asks");
          const seatInput: any = {
            ask: { injected: Boolean(targetIssue.injected), senses: useSenses, kinds: gateKinds },
            reply, testimony: targetIssue.injected ? (issueAskFull(targetIssue, targetWork.asks) || "") : "",
            injected: Boolean(targetIssue.injected), evidence: seenRows,
            scopeEvidence: rowOptions.kept ? seenRows : rowEvidenceNow,
            hearing: rowOptions.kept ? evidenceHearing(seenRows) : rowHearingNow, incoming: incomingNow,
            running: (liveAgents.get(session) ?? []).length,
            blind, audit, changedTree: Boolean(changedTree.get(session)),
          };
          let decision = seat(seatInput);
          const ownDocketEmpty = ownSensesBeforeAsks.length === 0 && gateKinds.length === 0;
          if (!rowOptions.releasedIn && ownDocketEmpty && !decision.trips.length && !targetIssue.injected &&
              qualifiesCarriedTurn(session) &&
              !process.env.PI_WORKFORCE_CHILD && !process.env.PI_WORKFORCE_JUROR) {
            const carried = carriedDocket(ctx.cwd, session, [targetId, issueId]);
            if (carried && carried.senses.length) {
              seatInput.ask = { ...seatInput.ask, carried };
              decision = seat(seatInput);
            }
          }
          if (!decision.seats.length) return { continue: false, entries: event.entries };
          // An incident adds four questions to the run that is made anyway. They are no channels:
          // they come after seat(), so they never start a run, and stay out of useSenses.
          for (const name of incidentJurors(useKinds)) {
            if (decision.seats.includes(name)) continue;
            decision.seats.push(name);
            decision.sources.push({ kind: "docket", name: "incident", sense: name });
          }
          const targetKey = rowOptions.rowAsk ? `${targetId}\u0000${rowOptions.rowAsk}` : targetId;
          if (juryRowKeys.get(session) !== targetKey) {
            juryRowKeys.set(session, targetKey);
            juryRounds.set(session, 0);
          }
          const rounds = juryRounds.get(session) ?? 0;
          if (rounds >= 3) {
            const message = `Workforce jury ${targetId}: cap 3 reached; ask remains open.`;
            setJuryCapNotice(ctx, session, targetId, message, rowOptions.rowAsk);
            refreshWorkforceUi(ctx, session, issueId);
            return { continue: false, entries: event.entries, capped: true };
          }
          const allItems = Array.isArray(targetWork.asks?.items) ? targetWork.asks.items : [];
          const recordItems = Array.isArray(targetIssue.items) ? targetIssue.items : [];
          let targetItems = allItems;
          if (rowOptions.rowAsk) {
            const match = recordItems.find((item: any) => item && !item.channel &&
              sameRowAsk(item.ask, rowOptions.rowAsk))
              ?? allItems.find((item: any) => item && !item.channel &&
                sameRowAsk(item.ask, rowOptions.rowAsk));
            targetItems = match ? [match] : [{ ask: rowOptions.rowAsk,
              status: rowOptions.rowStatus || "open",
              ...(Array.isArray(rowOptions.rowKinds) && rowOptions.rowKinds.length ? { kinds: rowOptions.rowKinds } : {}),
              ...(Array.isArray(rowOptions.rowSenses) && rowOptions.rowSenses.length ? { senses: rowOptions.rowSenses } : {}) }];
          }
          const asksList = targetItems.filter((item: any) =>
            item && !item.channel && (rowOptions.rowAsk || !item.fallback))
            .map((item: any) => ({ ask: item.ask, short: shortRowText(item.short, item.ask), status: item.status }));
          const docket = { senses: decision.seats,
            asks: rowOptions.rowAsk ? asksList : (asksList.length > 1 ? asksList : []),
            ...(decision.carried ? { carried: decision.carried } : {}),
            ...(Array.isArray(decision.sources) && decision.sources.length
              ? { sources: decision.sources } : {}) };
          const askText = askTextEarly;
          const unused = passedUnused ?? unusedForAsk(askText);
          const missingChannels = SENSES.filter((sense: string) =>
            useSenses.includes(sense) && (seenCounts[sense] ?? 0) <= 0);
          const rowKeyNow = rowOptions.rowAsk || "";
          const pendingKey = [session, targetId, rowKeyNow].join("\0");
          let evidenceDigest = "";
          try { evidenceDigest = sha256(JSON.stringify(seenRows)); }
          catch { evidenceDigest = sha256(String(seenRows.length)); }
          const snapshot = {
            version: 1, key: pendingKey, session, issueId: targetId, rowKey: rowKeyNow,
            rowAsk: rowOptions.rowAsk, rowStatus: rowOptions.rowStatus,
            rowKinds: rowOptions.rowKinds, rowSenses: rowOptions.rowSenses,
            askText, useKinds, useSenses, reply, replyDigest: replyDigest(reply),
            earlierReplies: earlierRepliesOf(targetIssue),
            evidence: cloneEvidenceRows(seenRows), evidenceDigest, seats: decision.seats,
            trips: decision.trips, sampled: decision.sampled, docket, asks: docket.asks,
            sources: Array.isArray(decision.sources) ? decision.sources : [],
            carried: decision.carried ?? null,
            seatOnly: Boolean(decision.seatOnly),
            missing: missingChannels, counts: { ...seenCounts }, unused, rounds,
            recordMark: recordMark(ctx, session),
            turn: (event as any).turnIndex ?? (event as any).turn ?? null,
          };
          if (ownSessionBusy(ctx, session)) {
            addPendingJury(ctx, snapshot);
            return { continue: false, entries: event.entries };
          }
          setJudgeStatus(ctx, judgeReadingStatus(decision.seats, askText || targetId));
          let outcome: any;
          try {
            outcome = await judgeAndRecord({
              cwd: ctx.cwd, sessionId: rowOptions.releasedIn ?? session,
              issue: { ...targetIssue, id: targetId, kinds: useKinds, senses: useSenses },
              ask: askText, reply, evidence: seenRows, docket, missing: missingChannels,
              earlierReplies: earlierRepliesOf(targetIssue),
              record: recordUpTo(ctx, snapshot.recordMark),
              trips: decision.trips, sampled: decision.sampled,
              model: `${ctx.model.provider}/${ctx.model.id}`, login: ctx.model.provider, thinking: ctx.thinkingLevel,
              agentDir: agentDir(), sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR,
              modelRegistry: ctx.modelRegistry,
              turn: (event as any).turnIndex ?? (event as any).turn ?? null,
            });
          } finally {
            setJudgeStatus(ctx, undefined);
          }
          if (!isJudged(outcome.record) || !outcome.verdict) {
            unjudgedNotice(ctx, session, targetId, rowKeyNow,
              outcome.diagnostic || outcome.record.diagnostic || "no verdict");
            const keys = unjudgedRows.get(session) ?? new Set<string>();
            keys.add([targetId, rowKeyNow].join("\0"));
            unjudgedRows.set(session, keys);
            return { continue: false, entries: event.entries, unjudged: true };
          }
          appendTuiEntry(ctx, JURY_ENTRY_TYPE, verdictEntryData(outcome.record));
          // Routine verdicts stay in the TUI entry and record; the cap-3 user-action notice
          // (setJuryCapNotice) and hidden continuations still reach the model/UI as before.
          if (shouldContinue(outcome.record)) {
            juryRounds.set(session, rounds + 1);
            if (rounds + 1 < 3) {
              if (isQuestion) questionRefused(session, targetId);
              refreshWorkforceUi(ctx, session, issueId);
              return {
                continue: true,
                entries: [...event.entries, { type: "custom_message", customType: "workforce-jury-no",
                  content: "Stop hook reported a problem:\n" + continuationReason(outcome.verdict, missingChannels, unused, seenCounts), display: false }],
              };
            }
            if (rowOptions.releasedIn || isQuestion) {
              // Nothing would ask again for a done row or a question: say it at the third "no" itself.
              setJuryCapNotice(ctx, session, targetId,
                `Workforce jury ${targetId}: cap 3 reached; ask remains open.`, rowOptions.rowAsk);
              juryNotices.get(session)!.keep = true;
              refreshWorkforceUi(ctx, session, issueId);
              return { continue: false, entries: event.entries, capped: true };
            }
          } else {
            juryRounds.set(session, 0);
          }
        } catch (error) {
          degrade(ctx, "jury", error);
          return { continue: false, entries: event.entries, unjudged: true };
        }
        return { continue: false, entries: event.entries };
      };
      const judgeReleased = async () => {
        for (const { session: releasedIn, issue: rowIssue, row, kept } of released) {
          // The row may be held, reopened or dropped while a juror reads.
          const waits = () => finishedReleasedRows(ctx.cwd, session).some((entry) =>
            entry.row.freed === row.freed && sameRowAsk(entry.row.ask, row.ask));
          const reading = keptKey(rowIssue, row.ask);
          if (!waits() || readingReleased.has(reading)) continue;
          // While an agent or script runs the row keeps its mark for a later stop.
          if (ownSessionBusy(ctx, session)) return undefined;
          readingReleased.add(reading);
          const outcome = await tryJury({ issue: rowIssue, asks: undefined }, rowIssue.id,
            { rowAsk: row.ask, rowStatus: row.status, rowKinds: row.kinds, rowSenses: row.senses, releasedIn, kept },
            unusedForAsk(fullAskFor(rowIssue, undefined, row.ask),
              kept && usedSources(kept.evidence, skillUseMessages.get(session) ?? [])))
            .finally(() => readingReleased.delete(reading));
          if (outcome.continue && waits()) return { entries: outcome.entries, continue: true };
          const loopNow = loops.get(session);
          if (!outcome.unjudged) {
            try { settleReleased(ctx.cwd, releasedIn, rowIssue.id, row, outcome.capped ? "capped" : undefined); }
            catch (error) { degrade(ctx, "released_row", error); }
            const before = keptWork.get(reading);
            if (before) before.evidence = [];
          } else if (loopNow) loopNow.unjudged = (loopNow.unjudged ?? 0) + 1;
        }
        return undefined;
      };
      try {
        const stopClaim = claimTrips({ reply, evidence: evidenceRows, injected: Boolean(issue.injected),
          scopeEvidence: rowEvidenceNow, hearing: rowHearingNow,
          incoming: rowAskNow || incomingNow, running: (liveAgents.get(session) ?? []).length,
          testimony: issue.injected ? (issueAskFull(issue, work.asks) || work.asks.prompt || issue.ask || "") : "" });
        const stopWebTool = hasWebSearchTool(activeToolsNow);
        const stopRowWidened = askAlreadyFired(session, issueId, rowAskNow);
        const stopTrips = stopClaim.trips.filter((trip: string) =>
          trip !== "stuck" || (stopWebTool && !stopRowWidened));
        const stopStuck = stopWebTool && !stopRowWidened ? stopClaim.stuck : null;
        const stopTags = turnTags;
        const stopKinds = stopTags.kinds.map((kind: any) =>
          typeof kind === "string" ? hitForKind(kind) : kind).filter(Boolean) as any[];
        const stopAsk: any = { injected: Boolean(issue.injected), senses: stopTags.senses,
          kinds: stopKinds.concat(gateTrips(stopTrips)),
          ...(stopStuck ? { blocker: stopStuck } : {}) };
        const stopAsks = asksLine(work.asks.prompt || issue.ask || "", reply);
        const stopSeatSenses: string[] = [];
        const addStopSense = (sense: unknown) => {
          const value = String(sense || "");
          if ((SENSES as readonly string[]).includes(value) && !stopSeatSenses.includes(value)) {
            stopSeatSenses.push(value);
          }
        };
        for (const sense of stopTags.senses) addStopSense(sense);
        for (const hit of stopKinds) addStopSense(hit?.sense);
        for (const hit of gateTrips(stopTrips)) addStopSense(hit?.sense);
        const stopNeeded = [...new Set([...stopSeatSenses, ...blockingSenses(stopAsk)])];
        const stopMissing = stopNeeded.filter((sense: string) => (numericCounts[sense] ?? 0) <= 0);
        const stopCarried = (() => {
          if (!qualifiesCarriedTurn(session)) return undefined;
          if (process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR) return undefined;
          if (issue.injected || stopTrips.length || stopTags.senses.length || stopTags.kinds.length) return undefined;
          const skip = [issueId, workedNow?.rowIssueId].filter(Boolean);
          const car = carriedDocket(ctx.cwd, session, skip);
          return car && car.senses.length ? car : undefined;
        })();
        const stopGrounding = groundingLine(evidenceRows);
        const stopWiden = renderWidenStop({
          turn: (event as any).turnIndex ?? (event as any).turn ?? null,
          kinds: stopCarried ? ["carried work"] : stopTags.kinds,
          needed: stopCarried ? stopCarried.senses.slice() : stopNeeded,
          missing: stopCarried ? [] : stopMissing,
          sampled: false, asks: stopAsks || null,
        });
        appendTuiEntry(ctx, STOP_ENTRY_TYPE, stopEntryData(stopGrounding, stopWiden));
      } catch (error) { degrade(ctx, "stop_lines", error); }
      let sideWork: { issue: any; asks: any } | undefined;
      if (answeredSide && lastSideId) {
        try {
          sideWork = { issue: loadIssue(ctx.cwd, session, lastSideId),
            asks: loadAskFile(ctx.cwd, session, lastSideId) };
        } catch (error) { degrade(ctx, "side_question", error); }
      }
      if (sideWork) {
        const outcome = await tryJury(sideWork, lastSideId!, {},
          unusedForAsk(issueAskFull(sideWork.issue, sideWork.asks) || sideWork.asks?.prompt || sideWork.issue.ask || ""));
        if (outcome.continue) return { entries: outcome.entries, continue: true };
      }
      // Count only agents alive in this process; stale on-disk spawn rows from a crashed
      // session must not silence promise/gate/loop handling forever.
      const liveSnapshots = liveAgents.get(session) ?? [];
      const running = liveSnapshots.length;
      const liveSpawnIds = new Set(liveSnapshots.map((agent) => agent.spawnId));
      const loopRows = () => queueForSession(ctx.cwd, session, issueId, { liveSpawnIds }).rows.filter((row) =>
        row.item.fallback !== true || !turnQuestions.get(session)?.has(row.issue));
      // After the reply to a question the loop goes on with the earlier rows.
      const wrote = () => repliedQuestion(issue) || (issue.items ?? []).some((item: any) =>
        item && !item.channel && item.fallback !== true);
      if (running > 0) {
        const liveRows = loopRows();
        const liveWorkable = workable(liveRows, {
          current: issueId, prompt: loop?.prompt || "", passed: loop?.passed ?? [],
          running: loop ? loop.count > 0 : false, wrote: wrote(),
        });
        if (!liveWorkable.length) {
          // Every open row is held by a running agent, or no other row is workable.
          // The result arrives by itself and wakes the session when it ends.
          if (loop?.worked) {
            const heldRow = liveRows.find((entry: any) => rowKey(entry) === loop.worked!.key);
            if (!heldRow || heldByAgent(heldRow)) loop.worked = null;
          }
          refreshWorkforceUi(ctx, session, issueId);
          return { entries: finishEntries() };
        }
      }
      const plannedHeld = Boolean(loop?.planned) && loopRows().some((row) => row.ask === loop!.planned && isUserHeld(row.item));
      if (!answeredSide && (!heldNow || released.length || (loop?.planned && !plannedHeld))) {
        markReminderDue(ctx.cwd, session, issueId);
        const key = `${session}.${issueId}`;
        const claim = claimTrips({ reply, evidence: evidenceRows, injected: Boolean(issue.injected),
          scopeEvidence: rowEvidenceNow, hearing: rowHearingNow,
          incoming: rowAskNow || incomingNow, running,
          testimony: issue.injected ? (issueAskFull(issue, work.asks) || work.asks.prompt || issue.ask || "") : "" });
        const webToolActive = hasWebSearchTool(activeToolsNow);
        const askRowWidened = askAlreadyFired(session, issueId, rowAskNow);
        const trips = claim.trips.filter((trip: string) =>
          trip !== "stuck" || (webToolActive && !askRowWidened));
        const stuckClaim = webToolActive && !askRowWidened ? claim.stuck : null;
        const gateUnused = unusedForAsk(fullAskFor(issue, work.asks,
          workedNow?.rowAsk || loop?.planned || fullIssueAskNow || work.asks?.prompt || issue.ask || ""));
        const gateTags = turnTags;
        const gateKinds = gateTags.kinds.map((kind: any) =>
          typeof kind === "string" ? hitForKind(kind) : kind).filter(Boolean) as any[];
        const askForGate: any = { injected: Boolean(issue.injected), senses: gateTags.senses,
          kinds: gateKinds.concat(gateTrips(trips)),
          ...(stuckClaim ? { blocker: stuckClaim } : {}) };
        const line = heldNow ? "" : asksLine(work.asks.prompt || issue.ask || "", reply);
        const gateSkipped = skipGateTurn.delete(session);
        // "I will delete it when you say go" is no promise to hold the session to.
        const promise = waits.length ? null : unfinished(reply, { running });
        if (promise) {
          appendTuiEntry(ctx, WHY_ENTRY_TYPE, whyEntryData("gate",
            "reply promised work and ended: " + oneLine(promise)));
          refreshWorkforceUi(ctx, session, issueId);
          skipGateTurn.add(session);
          return {
            entries: [...event.entries, { type: "custom_message", customType: "workforce-promise",
              content: "You said you would " + promise + ", and the turn ended. Do it now, or present " +
                "the user with the choice if the work cannot continue without one.", display: false }],
            continue: true,
          };
        }
        if (line && !asksSent.has(key)) {
          asksSent.add(key);
          appendTuiEntry(ctx, WHY_ENTRY_TYPE, whyEntryData("gate",
            "the ASKS line fired: sections missing for the requests"));
          skipGateTurn.add(session);
          refreshWorkforceUi(ctx, session, issueId);
          return {
            entries: [...event.entries, { type: "custom_message", customType: "workforce-asks",
              content: "Stop hook reported a problem:\n" + line, display: false }], continue: true,
          };
        }
        const limitStop = hasLimitText(incomingNow);
        if (!gateDisabled && !gateSkipped && !limitStop && webToolActive) {
          const askEvidence = rowEvidenceNow.concat(askRowEvidence(session, issueId, rowAskNow));
          const causeBlocker = causeAskBlocker({
            rowAsk: rowAskNow,
            incoming: incomingNow,
            scopeEvidence: askEvidence,
            activeTools: activeToolsNow,
          });
          if (causeBlocker && claimWidenOnce(ctx, session, issueId, rowAskNow, causeBlocker, "ask")) {
            markAskFired(session, issueId, rowAskNow);
            const countsForAsk = { ...numericCounts, hearing: rowHearingNow };
            const reason = askWidenInstruction(ctx, session, rowAskNow, causeBlocker,
              countsForAsk, askEvidence);
            appendTuiEntry(ctx, WHY_ENTRY_TYPE, whyEntryData("stuck",
              "no hearing source opened for the cause ask"));
            skipGateTurn.add(session);
            refreshWorkforceUi(ctx, session, issueId);
            return {
              entries: [...event.entries, { type: "custom_message",
                customType: "workforce-stuck-correction",
                content: "Stop hook reported a problem:\n" + reason, display: false }],
              continue: true,
            };
          }
        }
        let stuckSuppressed = false;
        if (!gateDisabled && !gateSkipped && !limitStop && webToolActive &&
            stuckClaim && trips.indexOf("stuck") !== -1) {
          const fired = claimWidenOnce(ctx, session, issueId, rowAskNow, stuckClaim, "stuck");
          if (fired) {
            const countsForStuck = { ...numericCounts, hearing: rowHearingNow };
            const askStuck = { ...askForGate, blocker: stuckClaim,
              blockerScope: blockerScope(stuckClaim, rowAskNow || incomingNow) };
            const decision = decideGate({ ask: askStuck, counts: countsForStuck, continuation: false,
              enabled: true, unused: gateUnused });
            const reason = decision.block && decision.reason
              ? decision.reason
              : reasonFor(["hearing"], askStuck as any, gateUnused, countsForStuck);
            const blockerText = oneLine(stuckClaim);
            appendTuiEntry(ctx, WHY_ENTRY_TYPE, whyEntryData("stuck",
              "blocker reported and no hearing source opened" +
                (blockerText ? ": " + (blockerText.length > 120 ? blockerText.slice(0, 117) + "..." : blockerText) : "")));
            skipGateTurn.add(session);
            refreshWorkforceUi(ctx, session, issueId);
            return {
              entries: [...event.entries, { type: "custom_message",
                customType: "workforce-stuck-correction",
                content: "Stop hook reported a problem:\n" + reason, display: false }],
              continue: true,
            };
          }
          stuckSuppressed = true;
        }
        if (!gateDisabled && !gateSkipped && !limitStop) {
          // The plan turn names its row and intended action before work starts.
          if (loop && loop.phase === "plan" && loop.planned && !plannedHeld && reply.trim()) {
            const bad = planCheck(reply, loop.planned);
            if (bad) {
              appendTuiEntry(ctx, WHY_ENTRY_TYPE, whyEntryData("gate",
                "the plan turn did not name the ask"));
              skipGateTurn.add(session);
              refreshWorkforceUi(ctx, session, issueId);
              return {
                entries: [...event.entries, { type: "custom_message", customType: "workforce-plan-correction",
                  content: "Stop hook reported a problem:\n" + bad, display: false }],
                continue: true,
              };
            }
          }
          const genericAsk: any = stuckSuppressed
            ? { ...askForGate, blocker: undefined,
                kinds: (askForGate.kinds || []).filter((hit: any) => hit.kind !== "stuck") }
            : askForGate;
          const decision = decideGate({ ask: genericAsk, counts: numericCounts, continuation: false, enabled: true, unused: gateUnused });
          if (decision.block) {
            const input = { required: gateTags.senses as any, counts: sessionChannels, reply,
              corrected: false, openCount: openCount(work.asks) };
            persistGate(ctx.cwd, session, issueId, "continue", input, decision.missing as any);
            appendTuiEntry(ctx, WHY_ENTRY_TYPE, whyEntryData("gate",
              "blocked on " + ((decision.missing || []).join(", ") || "an unopened channel")));
            skipGateTurn.add(session);
            refreshWorkforceUi(ctx, session, issueId);
            return {
              entries: [...event.entries, { type: "custom_message", customType: "workforce-gate-correction",
                content: "Stop hook reported a problem:\n" + (decision.reason || correctionText(issueId, decision.missing as any)), display: false }],
              continue: true,
            };
          }
        }
        const planTurn = Boolean(loop && loop.phase === "plan" && loop.planned);
        const releasedOutcome = await judgeReleased();
        if (releasedOutcome) return releasedOutcome;
        if (!juryDisabled && !planTurn && !onlyReleased && !heldNow) {
          let targetWork = { issue, asks: work.asks };
          let targetId = issueId;
          let rowOptions: { rowAsk?: string; rowStatus?: string; rowKinds?: any[]; rowSenses?: any[] } = {};
          if (loop && loop.phase === "work" && loop.worked) {
            const parts = String(loop.worked.key).split("\n");
            if (parts.length >= 3) {
              const rowSession = parts[0] || session;
              const rowIssueId = parts[1] || issueId;
              const rowAsk = parts.slice(2).join("\n");
              if (rowIssueId && rowIssueId !== issueId) {
                try {
                  targetWork = { issue: loadIssue(ctx.cwd, rowSession, rowIssueId),
                    asks: loadAskFile(ctx.cwd, rowSession, rowIssueId) };
                  targetId = rowIssueId;
                } catch (error) { degrade(ctx, "jury_row", error); }
              }
              const items = Array.isArray(targetWork.issue?.items) ? targetWork.issue.items : [];
              const askItems = Array.isArray(targetWork.asks?.items) ? targetWork.asks.items : [];
              const row = items.find((item: any) => item && !item.channel &&
                sameRowAsk(item.ask, rowAsk))
                ?? askItems.find((item: any) => item && !item.channel &&
                  sameRowAsk(item.ask, rowAsk));
              rowOptions = { rowAsk, rowStatus: row?.status || "open",
                ...(Array.isArray(row?.kinds) && row.kinds.length ? { rowKinds: row.kinds } : {}),
                ...(Array.isArray(row?.senses) && row.senses.length ? { rowSenses: row.senses } : {}) };
            }
          }
          const outcome = await tryJury(targetWork, targetId, rowOptions,
            rowOptions.rowAsk ? unusedForAsk(fullAskFor(issue, work.asks, rowOptions.rowAsk)) : undefined);
          if (outcome.continue) return { entries: outcome.entries, continue: true };
        }
      } else {
        // The gate never runs on the turn of a side question or a held request; the released rows' jurors do.
        const releasedOutcome = await judgeReleased();
        if (releasedOutcome) return releasedOutcome;
      }
      if (loopDisabled || !loop) {
        refreshWorkforceUi(ctx, session, issueId);
        return { entries: finishEntries() };
      }
      const rows = loopRows();
      const passed = loop.passed ?? (loop.passed = []);
      const busy = running > 0 || ownSessionBusy(ctx, session);
      const news = listNews(loop, rows) || Boolean(loop.result);
      if (loop.worked && answeredSide) {
        refreshWorkforceUi(ctx, session, issueId);
      } else if (loop.worked) {
        const workedKey = loop.worked.key;
        const workedParts = String(workedKey).split("\n");
        const unjudgedKey = workedParts.length >= 3
          ? [workedParts[1] || issueId, workedParts.slice(2).join("\n")].join("\0") : "";
        const unjudgedSet = unjudgedRows.get(session);
        if (unjudgedSet && unjudgedSet.has(unjudgedKey)) {
          unjudgedSet.delete(unjudgedKey);
          if (!unjudgedSet.size) unjudgedRows.delete(session);
          loop.still = 0;
          loop.worked = null;
          refreshWorkforceUi(ctx, session, issueId);
          return { entries: finishEntries() };
        }
        const markedWaiting = Boolean(waitingMarked.get(session)?.has(workedKey));
        const moved = markedWaiting || signature(rows) !== loop.worked.before;
        loop.still = moved || busy ? 0 : (loop.still || 0) + 1;
        const workRow = rows.find((entry: any) => rowKey(entry) === workedKey);
        if (!moved && workRow && busy) {
          if (!heldByAgent(workRow)) passed.push(workedKey);
        }
        else if (!moved && workRow) {
          passed.push(workedKey);
          try { updateQueueItem(ctx.cwd, session, workRow, (item: any) => {
            item.tries = (item.tries || 0) + 1;
          }); } catch (error) { degrade(ctx, "queue_item", error); }
          const since = rowStarts.get([workRow.issue, String(workRow.ask || "")].join("\n")) ?? 0;
          if (workRow.untouched && !workRow.item.freed && !worked(evidenceRows.slice(since))) {
            // Asked, and it neither began nor gave a status: that is not pushed a second time.
            (loop.passedHandled ??= []).push(workedKey);
            loop.still = 0;
          }
        }
        if (moved) {
          const at = passed.indexOf(workedKey);
          if (news && at !== -1) passed.splice(at, 1);
          else if (!news && at === -1 && workRow && !heldByAgent(workRow)) passed.push(workedKey);
        }
        loop.worked = null;
        const marks = waitingMarked.get(session);
        if (marks) {
          marks.delete(workedKey);
          if (!marks.size) waitingMarked.delete(session);
        }
      }
      if (loop.choiceSent) {
        refreshWorkforceUi(ctx, session, issueId);
        return { entries: finishEntries() };
      }
      let queueWork = workable(rows, {
        current: issueId, prompt: mustAsk ? "" : loop.prompt || "", passed,
        running: loop.count > 0, wrote: wrote(),
      });
      if (loop.planned && !news && queueWork[0]?.ask !== loop.planned) {
        // The planned row is not the next one after all, and its plan turn brought no news.
        const planned = rows.find((row: any) => row.ask === loop.planned && !heldByAgent(row));
        if (planned) {
          passed.push(rowKey(planned));
          queueWork = queueWork.filter((row: any) => row !== planned);
        }
      }
      const waiting = rows.filter((row: any) => row.rank === WAITING && !["standing", "held"].includes(row.status))
        .map((row: any) => modelRowName(row));
      const blockedOwn = rows.filter((row: any) => row.rank === WAITING && row.status === "blocked");
      loop.blockedHandled ??= [];
      // One extra hand-out per row, whichever of the two states it is in by then.
      const handled = (row: any) => [loop.blockedHandled, loop.passedHandled].some((keys) => keys?.includes(rowKey(row)));
      const freshBlocked = busy ? [] : blockedOwn.filter((row: any) => !handled(row));
      const passedKeys = new Set(passed);
      const openRemaining = rows.filter((row: any) => !heldByAgent(row) && row.rank !== WAITING);
      const passedRemaining = openRemaining.filter((row: any) => passedKeys.has(rowKey(row)));
      loop.passedHandled = (loop.passedHandled ?? []).filter((key) => passedKeys.has(key));
      const freshPassed = !busy && !queueWork.length && openRemaining.length > 0 &&
        passedRemaining.length === openRemaining.length
        ? passedRemaining.filter((row: any) => !handled(row))
        : [];
      const capped = loop.count >= loop.cap;
      const closedWithNoWork = (issue.state === "closed" || repliedQuestion(issue)) && !queueWork.length;
      let wl = shouldContinueQueue({
        rows: queueWork, left: rows.length,
        shown: (row: any) => rows.indexOf(row) < HEAD,
        waiting,
        stuck: (loop.still || 0) >= 2 || (Boolean(loop.still) && !queueWork.length) || (capped && freshPassed.length > 0),
        mark: (row: any) => " (mark it with workforce_done { \"item\": " +
          JSON.stringify(row.ask) + ", \"status\": \"done\", \"proof\": \"<commit, file or run>\" })",
        reply, running, done: loop.count, cap: loop.cap, enabled: true, planned: loop.planned,
        resumePrompt: queueWork[0]?.untouched ? issueAskFull(loadIssue(ctx.cwd, session, queueWork[0].issue)) : "",
        unasked: mustAsk,
      });
      let handed: any[] = wl.continue && !wl.choice ? wl.batch ?? [wl.item] : [];
      if (!closedWithNoWork && !wl.continue && !busy && !queueWork.length && freshBlocked.length) {
        // Hand a blocked row out once more before the session ends; if it still waits on the
        // user or the outside world, main must say so plainly to the user.
        for (const row of freshBlocked) loop.blockedHandled!.push(rowKey(row));
        handed = freshBlocked;
        const names = freshBlocked.map((row: any) => modelRowName(row));
        const asks = freshBlocked.map((row: any) => String(row.ask));
        wl = {
          continue: true,
          rows: asks,
          reason: "The work list has blocked item(s) that wait on the user or the outside world: " +
            names.join("; ") + ". No agent is running. This row is handed out once more: if it " +
            "can be done now, do it and mark it done with workforce_done" +
            asks.map((ask) => " (workforce_done { \"item\": " + JSON.stringify(ask) +
              ", \"status\": \"done\", \"proof\": \"<commit, file or run>\" })").join("") +
            "; if it still cannot be done, say so plainly to the user in your " +
            "reply, naming the blocked row and what the user or the outside world must settle. " +
            "Do not mark it done unless it is done.",
        };
      }
      if (!closedWithNoWork && !busy && !capped && !queueWork.length && freshPassed.length) {
        // Every remaining open row was already marked passed. Hand each out once more; if a
        // row still does not move, main must name it and why to the user, then the loop stops.
        // At the cap the user has the choice instead.
        for (const row of freshPassed) loop.passedHandled!.push(rowKey(row));
        handed = freshPassed;
        loop.still = 0;
        const names = freshPassed.map((row: any) => modelRowName(row));
        const asks = freshPassed.map((row: any) => String(row.ask));
        wl = {
          continue: true,
          rows: asks,
          reason: "The work list has open item(s) that did not move when last worked: " +
            names.join("; ") + ". No agent is running. This row is handed out once more: if it " +
            "can be done now, do it and mark it done with workforce_done" +
            asks.map((ask) => " (workforce_done { \"item\": " + JSON.stringify(ask) +
              ", \"status\": \"done\", \"proof\": \"<commit, file or run>\" })").join("") +
            "; if it still does not move, say so plainly to the user in your reply, naming the " +
            "open row and why it did not move. Do not mark it done unless it is done.",
        };
      }
      if (closedWithNoWork) {
        loop.planned = "";
        return { entries: finishEntries() };
      }
      try { writeQueueFile(ctx.cwd, session, issueId); }
      catch (error) { degrade(ctx, "queue_file", error); }
      if (!wl.continue) {
        loop.planned = "";
        refreshWorkforceUi(ctx, session, issueId);
        return { entries: finishEntries() };
      }
      for (const id of new Set(handed.map((row: any) => row.issue))) {
        const owner = loadIssue(ctx.cwd, session, id);
        const asks = holdUnasked(owner);
        if (!asks && !(owner.typed && handed.some((row: any) => row.issue === id && row.item.fallback && !row.item.freed))) continue;
        if (asks) noteHoldAsked(ctx.cwd, session, id);
        if (!wl.reason!.includes(HOLD_LINE)) wl.reason += HOLD_LINE;
        if (id !== issueId && !handed[0].item.fallback) wl.reason += " His message was: " + issueAskFull(owner);
      }
      loop.count += 1;
      loop.result = false;
      if (wl.choice) {
        loop.choiceSent = true;
        notify(ctx, `Workforce ${issueId}: plan/work cap ${loop.cap} reached; choose the next action.`, "warning");
      }
      for (const row of wl.batch || []) {
        try { updateQueueItem(ctx.cwd, session, row, (item: any) => { item.asked = true; }); }
        catch (error) { degrade(ctx, "queue_item", error); }
      }
      if (wl.phase === "work" && wl.item) {
        loop.worked = { key: rowKey(wl.item), before: signature(rows) };
        const starts = rowEvidenceStarts.get(session) ?? new Map<string, number>();
        rowEvidenceStarts.set(session, starts);
        starts.set([wl.item.issue, String(wl.item.ask || "")].join("\n"),
          evidence.get(session)?.length ?? 0);
      }
      loop.phase = wl.phase === "work" ? "work" : "plan";
      loop.planned = wl.phase === "plan" ? (wl.row || "") : "";
      rememberTurnOrigin(session, { kind: "continue", source: "worklist", text: wl.reason || "" });
      const currentView = refreshWorkforceUi(ctx, session, issueId)
        ?? { ...work, carried: carriedFor(ctx.cwd, session, issueId), queueRows: rows };
      return {
        entries: [
          ...event.entries,
          { type: "custom_message", customType: "workforce-work-list", display: false,
            content: "This replaces the earlier work list in the system prompt. Current work list:\n" +
              renderVisibleList(currentView) },
          { type: "custom_message",
            customType: `workforce-${wl.choice ? "cap" : "loop"}`,
            content: wl.reason!, display: false },
        ],
        continue: true,
      };
    } catch (error) {
      degrade(ctx, "turn_end", error);
      if (!(Array.isArray((event as any).toolResults) && (event as any).toolResults.length > 0)) {
        closedThisTurn.delete(session);
      }
      if (printMode && Array.isArray(event.entries) && event.entries.length > incomingCount) {
        return { entries: finishEntries() };
      }
    } finally {
      for (const target of replyHistoryTargets) {
        try { recordIssueReply(ctx.cwd, session, target.issueId, target.reply); }
        catch (error) { degrade(ctx, "reply_history", error); }
      }
    }
  });

  pi.registerCommand("workforce", {
    description: "Show the work list, run a Workforce command such as audit, lint or update, or hand any other request to the skill that fits",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (trimmed === "update" || trimmed.startsWith("update ")) {
        try {
          const tokens = trimmed.split(/\s+/).slice(1);
          const helper = ownProgram("workforce_update.py");
          if (!helper) throw new Error("update helper unavailable; re-run the one-line installer");
          const output = execFileSync("python3", [helper, ...tokens], {
            cwd: ctx.cwd, env: process.env, encoding: "utf8", timeout: 180000,
            stdio: ["ignore", "pipe", "pipe"],
          });
          notify(ctx, (output.trim() || "Workforce update completed") + "\nRestart Pi or use /reload to load updated files.");
        } catch (error) { degrade(ctx, "workforce_update", error); }
        return;
      }
      const tokens = splitQuoted(trimmed);
      const first = tokens[0] ?? "";
      const orgCommands = new Set(["audit", "org", "hire", "roster", "checksums", "conform",
        "companion", "ratchet", "stamp", "legacy", "ledger", "issues", "lint"]);
      if (orgCommands.has(first)) {
        try {
          const helper = ownProgram(first === "lint" ? "host_engine.py" : "org_engine.py");
          if (!helper) throw new Error("org engine unavailable; re-run the installer");
          const argv = [helper, ...tokens];
          if (!tokens.includes("--project")) argv.push("--project", ctx.cwd);
          const output = execFileSync("python3", argv, { cwd: ctx.cwd, env: process.env,
            encoding: "utf8", timeout: 180000, stdio: ["ignore", "pipe", "pipe"] });
          notify(ctx, output.trim() || `Workforce ${first} completed`);
        } catch (error: any) {
          const detail = error?.stdout ? String(error.stdout).trim() : "";
          if (detail) notify(ctx, detail, "warning"); else degrade(ctx, `workforce_${first}`, error);
        }
        return;
      }
      if (first === "release" || first === "handoff") {
        try {
          const helper = ownProgram(`${first}_engine.py`);
          if (!helper) throw new Error(`${first} helper unavailable; re-run the installer`);
          const output = execFileSync("python3", [helper, ...tokens.slice(1)], { cwd: ctx.cwd,
            env: process.env, encoding: "utf8", timeout: 180000, stdio: ["ignore", "pipe", "pipe"] });
          notify(ctx, output.trim() || `Workforce ${first} completed`);
          if (first === "handoff") await handoffModel.loaded(ctx, output, `/workforce ${trimmed}`);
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
      if (Object.hasOwn(skills, first)) {
        const command = "/skill:" + skills[first] + (trimmed.slice(first.length).trim() ? " " + trimmed.slice(first.length).trim() : "");
        await pi.sendUserMessage(command, { expandPromptTemplates: true });
        return;
      }
      if (trimmed) {
        try {
          const message = ownPrompt("workforce", trimmed);
          // The work list takes the request as if it was typed without the command.
          await receiveInput({ source: "interactive", text: trimmed,
            streamingBehavior: ctx.isIdle?.() === false ? "followUp" : undefined }, ctx, `/workforce ${trimmed}`);
          await pi.sendUserMessage(message, ctx.isIdle?.() === false ? { deliverAs: "followUp" } : undefined);
          if (ctx.hasUI) return;
          // Without a window Pi ends after the command: wait for the answer, which starts a moment later.
          for (let waited = 0; waited < 10_000 && ctx.isIdle(); waited += 20) await new Promise((done) => setTimeout(done, 20));
          await ctx.waitForIdle();
        } catch (error) { degrade(ctx, "workforce_command", error); }
        return;
      }
      try {
        const off = recordsOff(ctx, sessionId(ctx));
        const view = refreshWorkforceUi(ctx, sessionId(ctx));
        const lines = off ? [noWorkList(ctx)] : renderCommand(view);
        notify(ctx, lines.join("\n"), "info");
      } catch (error) { degrade(ctx, "workforce_command", error); }
    },
  });

  /** The request that a command puts rows on. A slash command opens none, as a typed message does:
   * as the first input, or after a finished request, `prompt` opens one. */
  function requestFor(ctx: ExtensionContext, prompt: string): { issueId: string; opened: boolean } {
    const session = sessionId(ctx);
    turnQuestions.set(session, new Set(sideIssues.get(session)));
    const work = loadLatestWork(ctx.cwd, session);
    if (work && work.issue.state !== "closed" && !repliedQuestion(work.issue)) return { issueId: work.issue.id, opened: false };
    const issueId = createIssue(ctx.cwd, session, prompt, { typed: true }).issue.id;
    currentIssue.set(session, issueId);
    return { issueId, opened: true };
  }

  /** `keep`: the prompt asks for more than the rows, so it stays when nothing is loaded. */
  async function withRequest(ctx: ExtensionContext, prompt: string, load: (issueId: string) => unknown, keep = false): Promise<void> {
    const { issueId, opened } = requestFor(ctx, prompt);
    try { await load(issueId); }
    finally {
      // Nothing was loaded: the request opened for it is no work that is left.
      const session = sessionId(ctx);
      const { items } = loadIssue(ctx.cwd, session, issueId);
      if (opened && !keep && items.every((item) => item.fallback)) {
        markAskRow(ctx.cwd, session, issueId, { item: items[0].ask, status: "dropped" });
        refreshWorkforceUi(ctx, session);
      }
    }
  }

  /** Put the rows of a handoff on the work list, show the result and select the handoff's model. */
  async function loadHandoffRows(ctx: ExtensionContext, prompt: string, folder: string, options: string[], keep: boolean, typed: string): Promise<void> {
    const helper = ownProgram("handoff_engine.py");
    if (!helper) throw new Error("handoff helper unavailable; re-run the installer");
    await withRequest(ctx, prompt, async (issueId) => {
      const session = sessionId(ctx);
      const asksPath = join(paths(ctx.cwd).asks, `${session}.${issueId}.json`);
      const output = execFileSync("python3", [helper, "load", folder, "--asks", asksPath, ...options],
        { cwd: ctx.cwd, env: process.env, encoding: "utf8", timeout: 60000,
          stdio: ["ignore", "pipe", "pipe"] });
      absorbSessionChecklist(ctx.cwd, session, issueId);
      refreshWorkforceUi(ctx, session, issueId);
      // Pi replaces a notice by the next one, so the line about the model would hide this one.
      if (tuiMode(ctx)) appendTuiEntry(ctx, HANDOFF_ENTRY_TYPE, { version: 1, kind: "handoff", text: output.trim() });
      else notify(ctx, output.trim() || "Workforce handoff loaded");
      await handoffModel.loaded(ctx, output, typed);
    }, keep);
  }

  /** The handoff was refused, the rest of what the user typed was not: it is an open row, where there is
   * a work list, and goes to the model. */
  async function goOnWithout(ctx: ExtensionContext, text: string, why: string): Promise<void> {
    const session = sessionId(ctx);
    if (!recordsOff(ctx, session)) {
      const latest = loadLatestWork(ctx.cwd, session);
      // withRequest kept the request that it opened for these words; beside an open one they are a new one.
      const kept = latest?.issue.items.some((item) => !itemDone(item) && oneLine(item.ask) === oneLine(text));
      const work = latest && kept ? latest : createIssue(ctx.cwd, session, text, { typed: true });
      startRequest(ctx, session, work, text);
      writeQueueFile(ctx.cwd, session, work.issue.id);
      refreshWorkforceUi(ctx, session, work.issue.id);
    }
    await pi.sendUserMessage(`${text}\n\nThis handoff was not loaded: ${why}\nDo not load it unless the user says so; do the rest of the request.`,
      ctx.isIdle?.() === false ? { deliverAs: "followUp" } : undefined);
  }

  /** The words of `pwf/bin/handoff_engine.py`, which is not asked where there are no rows to load. */
  const handoffFromElsewhere = (cwd: string, folder: string): string => {
    const link = linkedFolder(cwd, folder);
    return `pwf handoff: ${link ? `${relative(cwd, link)} is a link` : "git tracks this handoff, or cannot rule it out"}, ` +
      "so it may not be from a session here. Ask the user, and load it with --tracked-ok on their yes";
  };

  pi.registerCommand("handoff", {
    description: "Write or pick up a handoff; with the path of one, load its rows onto the work list and go on with it",
    handler: async (args, ctx) => {
      const text = args.trim();
      let note = "";
      // During an answer the rows join the list that is worked on, and Pi queues plain text only.
      let busy = false;
      let askedMore = false;
      try {
        const handoff = handoffToLoad(ctx.cwd, text);
        if (handoff?.missing) {
          notify(ctx, `There is no handoff at ${handoff.missing}; type ` +
            "/handoff and the path of a handoff folder in .pi/workforce/jobs.", "warning");
          return;
        }
        const off = recordsOff(ctx, sessionId(ctx));
        const rows = Boolean(handoff?.folder && existsSync(join(handoff.folder, "items.json")));
        const trackedOk = splitQuoted(text).filter((word) => word === "--tracked-ok");
        if (off && rows && !trackedOk.length && cameWithRepository(ctx.cwd, [handoff!.folder!]).length) {
          const why = handoffFromElsewhere(ctx.cwd, handoff!.folder!); // what `pwf handoff load` says elsewhere
          notify(ctx, why, "warning");
          if (handoff!.more) await goOnWithout(ctx, text, why);
          return;
        }
        const hasRows = !off && rows;
        if (!hasRows) await handoffModel.typed(ctx, args, `/handoff ${text}`);
        if (off) {
          busy = ctx.isIdle?.() === false;
          if (handoff?.folder) note = `\n\n${noWorkList(ctx)} Do not load the rows of the handoff; the rest of the skill applies.`;
        } else if (handoff?.folder) {
          const prompt = handoff.more ? text : `Continue from the handoff in ${relative(ctx.cwd, handoff.folder)}`;
          if (hasRows) {
            askedMore = handoff.more;
            await loadHandoffRows(ctx, prompt, handoff.folder, trackedOk, askedMore, `/handoff ${text}`);
            askedMore = false;
            note = "\n\nIts rows are on the work list already: do not load them again.";
          } else requestFor(ctx, prompt);
          busy = ctx.isIdle?.() === false;
          const session = sessionId(ctx);
          const work = loadLatestWork(ctx.cwd, session);
          if (!busy && work && work.issue.state !== "closed") startRequest(ctx, session, work, text);
          refreshWorkforceUi(ctx, session);
        }
      } catch (error: any) {
        const detail = error?.stderr ? String(error.stderr).trim() : "";
        if (detail) notify(ctx, detail, "warning"); else degrade(ctx, "workforce_handoff", error);
        if (askedMore) {
          try { await goOnWithout(ctx, text, detail || String(error?.message ?? error)); }
          catch (failure) { degrade(ctx, "workforce_handoff", failure); }
        }
        return;
      }
      if (busy) await pi.sendUserMessage(`Pick this up with the handoff skill: ${text}${note}`, { deliverAs: "followUp" });
      else await pi.sendUserMessage(`/skill:handoff ${text}`.trim() + note, { expandPromptTemplates: true });
    },
  });

  pi.registerCommand("blueprint", {
    description: "Author, track, or revise a blueprint through the blueprint skill; load PATH puts its open steps on the work list",
    handler: async (args, ctx) => {
      const path = blueprintToLoad(ctx.cwd, args.trim());
      if (path === undefined) {
        await pi.sendUserMessage(`/skill:blueprint ${args.trim()}`.trim(), { expandPromptTemplates: true });
        return;
      }
      try {
        const session = sessionId(ctx);
        const file = resolve(ctx.cwd, path);
        const rel = relative(resolve(ctx.cwd), file);
        const inside = Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
        if (!inside || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
          notify(ctx, `${path ? `There is no blueprint at ${path}; type` : "Type"} ` +
            "/blueprint load and the path of a blueprint file in this project.", "warning");
          return;
        }
        if (recordsOff(ctx, session)) {
          notify(ctx, `The steps of ${rel} were not loaded. ${noWorkList(ctx)}`, "warning");
          return;
        }
        const steps = currentBlueprintSteps(readBytesNoFollow(file).toString("utf8"));
        await withRequest(ctx, `Continue from the blueprint in ${rel}`, (issueId) => {
          const loaded = [...loadAskFile(ctx.cwd, session, issueId).items, ...loadIssue(ctx.cwd, session, issueId).items];
          const added = appendAskItems(ctx.cwd, session, issueId, blueprintAskItems(steps, rel, loaded));
          refreshWorkforceUi(ctx, session, issueId);
          notify(ctx, `Workforce blueprint: ${added} row(s) added`);
        });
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

  interface ModelModeOutcome {
    ok: boolean;
    text: string;
    kind: "info" | "warning";
    details: Record<string, unknown>;
  }

  const MODEL_MODE_USAGE =
    'Usage: /model-mode [single|anthropic [--provider <name>]|multi [choose]|provider <name>|status] [--project|--all], or ' +
    'model_mode { action: "status"|"single"|"anthropic"|"multi"|"provider", provider?: "<name>", scope?: "all"|"project" }';

  async function executeModelMode(actionInput: unknown, scopeInput: unknown,
    providerInput: unknown, ctx: ExtensionContext, byModel: boolean, choose = false, atStart = false): Promise<ModelModeOutcome> {
    const action = String(actionInput ?? "status").trim().toLowerCase() || "status";
    const rawScope = scopeInput === undefined || scopeInput === null ? "" : String(scopeInput).trim().toLowerCase();
    const rawProvider = providerInput === undefined || providerInput === null ? "" : String(providerInput).trim();
    const sessionModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    const broken: BrokenHandbook[] = [];
    if (rawScope && !["all", "project", "--all", "--project", "user", "--user"].includes(rawScope)) {
      return {
        ok: false, kind: "warning", text: `Unknown scope ${rawScope}. ${MODEL_MODE_USAGE}`,
        details: { status: "error", action, scope: rawScope },
      };
    }
    if (action === "status") {
      const text = await renderModelModeStatus({
        cwd: ctx.cwd, agentDir: agentDir(),
        sessionModel, sessionThinking: String(ctx.thinkingLevel ?? "off"),
        agents: discoverAgents(ctx.cwd, broken), registry: ctx.modelRegistry,
      });
      return { ok: true, kind: "info", text: [text, ...brokenHandbookLines(ctx.cwd, broken)].join("\n"), details: { status: "ok", action } };
    }
    const scope: ModelModeScope = rawScope === "project" || rawScope === "--project" ? "project" : "all";
    // Only a window has a user at it: into the other modes, and onto the command line that starts one
    // (`atStart`), any shell command of the model can write too.
    const typed = !byModel && !atStart && ctx.mode === "tui";
    const confirm = typed ? undefined : (question: ModelConsentQuestion) =>
      confirmModelChoice(ctx, question, atStart ? "The command that started Pi" : "The model");
    // A command builds on what the user agreed to, so what waits for their answer comes first.
    if (["anthropic", "multi", "provider"].includes(action)) {
      await askOwnSettings(ctx, typed ? "typed" : "answer");
      const first = questionFirst(ctx.cwd, loadModelModes(ctx.cwd));
      if (first) return { ok: false, kind: "warning", text: first, details: { status: "error", action } };
    }
    if (action === "provider") {
      if (!rawProvider) {
        return {
          ok: false, kind: "warning", text: `Provider name is required. ${MODEL_MODE_USAGE}`,
          details: { status: "error", action },
        };
      }
      const result = await setModelMode({
        cwd: ctx.cwd, agentDir: agentDir(), scope, provider: rawProvider, sessionModel,
        registry: ctx.modelRegistry, confirm,
      });
      return {
        ok: result.ok, text: result.message, kind: result.ok ? "info" : "warning",
        details: { status: result.ok ? "ok" : "error", action, provider: rawProvider, ...result },
      };
    }
    if (action !== "single" && action !== "anthropic" && action !== "multi") {
      return {
        ok: false, kind: "warning", text: MODEL_MODE_USAGE,
        details: { status: "error", action },
      };
    }
    if (action !== "anthropic" && rawProvider) {
      return {
        ok: false, kind: "warning", text: `--provider is only for anthropic or provider mode. ${MODEL_MODE_USAGE}`,
        details: { status: "error", action, provider: rawProvider },
      };
    }
    const agents = action === "multi" ? discoverAgents(ctx.cwd, broken) : undefined;
    let picks: ModelPicks | undefined;
    if (agents) {
      // Only the user picks, also when the model asks for the mode. Without a window setModelMode says so.
      const current = loadModelModes(ctx.cwd);
      if (choose || (!current.picks && ctx.mode === "tui")) {
        const answer = await askModelPicks(ctx, agents, scope, byModel);
        if (typeof answer === "string") {
          return { ok: false, kind: "warning", text: `${answer}Nothing changed; the mode is still ${current.mode}.`,
            details: { status: "error", action } };
        }
        picks = answer;
      }
    }
    const result = await setModelMode({
      cwd: ctx.cwd, agentDir: agentDir(), scope, mode: action as ModelMode,
      ...(rawProvider ? { provider: rawProvider } : {}), picks, agents, typed: !byModel,
      sessionModel,
      registry: ctx.modelRegistry, confirm,
    });
    return {
      ok: result.ok, text: [result.message, ...brokenHandbookLines(ctx.cwd, broken)].join("\n"), kind: result.ok ? "info" : "warning",
      details: { status: result.ok ? "ok" : "error", action, ...result },
    };
  }

  pi.registerTool({
    name: "model_mode",
    label: "Model Mode",
    description: "Show or switch the Workforce agent model mode: single inherits the session model, " +
      "anthropic uses the shared Anthropic agent map, multi uses the three models the user picked for coding, " +
      "for design and web UI, and for general work (only the user picks them, in Pi's window). Turning on anthropic or multi and " +
      "changing the provider asks the user in the window first. provider chooses the login used for Anthropic models, " +
      "and action provider changes only the provider. Runs the same code as /model-mode without a model turn.",
    promptSnippet: "Use model_mode to check or switch agent model modes or the Anthropic-mode provider; never edit the mode field by hand",
    promptGuidelines: [
      'Use model_mode { action: "status"|"single"|"anthropic"|"multi"|"provider", provider?: "<provider>", scope?: "all"|"project" } for every ' +
      'model-mode status, switch, or provider request, including "Use radius for the Anthropic models" ' +
      '(action "provider" or action "anthropic" with provider "radius") and "which login do my agents use?" (action "status"); ' +
      'action "multi" uses the models the user picked before, or asks them in the window; to pick others the user types /model-mode multi choose; ' +
      "do not edit the mode or picks in the model modes file by hand.",
    ],
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("status"), Type.Literal("single"), Type.Literal("anthropic"), Type.Literal("multi"), Type.Literal("provider"),
      ], { description: "status, single, anthropic, multi, or provider" }),
      provider: Type.Optional(Type.String({ description: "provider login for Anthropic models, e.g. radius or anthropic" })),
      scope: Type.Optional(Type.Union([
        Type.Literal("all"), Type.Literal("project"),
      ], { description: "all projects (default) or this project" })),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      try {
        const outcome = await executeModelMode(params.action, params.scope, params.provider, ctx, true);
        return {
          content: [{ type: "text", text: outcome.text }],
          details: outcome.details,
          isError: !outcome.ok,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        degrade(ctx, "model_mode_tool", error);
        return {
          content: [{ type: "text", text: `model_mode failed: ${message}` }],
          details: { status: "error", error: message }, isError: true,
        };
      }
    },
  });

  pi.registerCommand("model-mode", {
    description: "Switch agents between the one inherited model (single), the Anthropic model map and your own three models (multi), choose the Anthropic-mode provider, or show status",
    handler: async (args, ctx) => {
      try {
        const tokens = String(args ?? "").trim().split(/\s+/).filter(Boolean);
        const first = (tokens[0] ?? "status").toLowerCase();
        if (first === "status") {
          const outcome = await executeModelMode("status", undefined, undefined, ctx, false);
          notify(ctx, outcome.text, outcome.kind);
          return;
        }
        if (first !== "single" && first !== "anthropic" && first !== "multi" && first !== "provider") {
          notify(ctx, MODEL_MODE_USAGE, "warning");
          return;
        }
        let scope: ModelModeScope = "all";
        let provider: string | undefined;
        let choose = false;
        const rest = tokens.slice(1);
        for (let i = 0; i < rest.length; i++) {
          const token = rest[i];
          const lower = token.toLowerCase();
          if (lower === "--project" || lower === "project") scope = "project";
          else if (lower === "--all" || lower === "all" || lower === "--user" || lower === "user") scope = "all";
          else if (first === "multi" && lower === "choose") choose = true;
          else if (lower === "--provider" || lower === "provider") {
            const value = rest[i + 1];
            if (!value || value.startsWith("-")) {
              notify(ctx, `Provider name is required. ${MODEL_MODE_USAGE}`, "warning");
              return;
            }
            provider = value;
            i += 1;
          } else if (lower.startsWith("--provider=")) {
            const value = token.slice("--provider=".length).trim();
            if (!value) {
              notify(ctx, `Provider name is required. ${MODEL_MODE_USAGE}`, "warning");
              return;
            }
            provider = value;
          } else if (first === "provider" && provider === undefined && !lower.startsWith("-")) {
            provider = token;
          } else {
            notify(ctx, `Unknown option ${token}. ${MODEL_MODE_USAGE}`, "warning");
            return;
          }
        }
        if (first === "provider" && !provider) {
          notify(ctx, `Provider name is required. ${MODEL_MODE_USAGE}`, "warning");
          return;
        }
        if ((first === "single" || first === "multi") && provider) {
          notify(ctx, `--provider is only for anthropic or provider mode. ${MODEL_MODE_USAGE}`, "warning");
          return;
        }
        const outcome = await executeModelMode(first, scope, provider, ctx, false, choose, onCommandLine(`/model-mode ${args}`));
        notify(ctx, outcome.text, outcome.kind);
      } catch (error) {
        const reason = screenText(error instanceof Error ? error.message : error);
        const scope = reason.includes(modelModesPaths(ctx.cwd).project) ? "project" : undefined;
        const message = `/model-mode ${args} did nothing: ${reason}` + (/^model modes override/.test(reason)
          ? `\nTo get out of it, type ${scopedModeCommand("single", scope)}. The broken file is kept under another name.` : "");
        reportDegrade({ ctx, where: "model_mode_command", error, short: message, stderrLine: message, answer: true });
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      const session = sessionId(ctx);
      sessionContexts.set(session, ctx);
      if (ctx.mode !== "tui" || !ctx.hasUI) return;
      const existing = agentEditorBindings.get(session);
      if (existing) {
        existing.dispose(ctx);
        agentEditorBindings.delete(session);
      }
      const binding = installAgentListEditor(ctx, {
        state: agentListState(session),
        getAgents: () => listAgentsFor(session),
        getScripts: () => { try { return listSessionScripts(ctx.cwd, session); } catch { return []; } },
        onOpen: (id) => {
          if (id === MAIN_AGENT_ID) agentEditorBindings.get(session)?.setFocus("editor");
          else openAgentOverlay(ctx, session, id);
        },
        onStopAgent: (id) => stopAgentFromList(ctx, session, id),
        onStopAll: () => stopAllAgentsFromList(ctx, session),
        onChange: () => refreshWorkforceUi(ctx, session, currentIssue.get(session)),
      });
      if (binding) agentEditorBindings.set(session, binding);
    } catch (error) { degrade(ctx, "agent_editor_install", error); }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const session = sessionId(ctx);
    const overlay = agentOverlays.get(session);
    agentOverlays.delete(session);
    if (overlay) {
      try { overlay.close(); } catch { /* overlay cleanup must not block shutdown */ }
      try { overlay.component.dispose(); } catch { /* overlay cleanup must not block shutdown */ }
    }
    agentDrafts.delete(session);
    mainPromptNotices.delete(session);
    const editorBinding = agentEditorBindings.get(session);
    agentEditorBindings.delete(session);
    if (editorBinding) {
      try { editorBinding.dispose(ctx); } catch { /* editor cleanup must not block shutdown */ }
    }
    stopActivityTimer(session);
    activeTools.delete(session);
    liveAgents.delete(session);
    agentListStates.delete(session);
    panelHeights.delete(session);
    sessionContexts.delete(session);
    currentIssue.delete(session);
    asksWrites.clear();
    asksRepairs.delete(session);
    sideIssues.delete(session);
    turnQuestions.delete(session);
    refusedQuestions.delete(session);
    toolCounts.delete(session);
    channels.delete(session);
    loops.delete(session);
    widenFired.delete(session);
    rowEvidenceStarts.delete(session);
    turnStarts.delete(session);
    askRowCalls.delete(session);
    askWidenRows.delete(session);
    issueInputText.delete(session);
    turnOrigins.delete(session);
    failedAttempts.delete(session);
    waitingMarked.delete(session);
    guardStates.delete(session);
    currentItemHints.delete(session);
    finalizeSessionPending(ctx, session, "session shut down before deferred jury could run");
    pendingJuryLoaded.delete(session);
    juryDrainChains.delete(session);
    closedThisTurn.delete(session);
    unjudgedRows.delete(session);
    juryRowKeys.delete(session);
    keptWork.clear();
    juryNotices.delete(session);
    if (ctx.hasUI) {
      ctx.ui.setWidget("workforce", undefined);
      ctx.ui.setWidget(AGENT_LIST_WIDGET, undefined);
    }
    setJudgeStatus(ctx, undefined);
  });

  // Last: Stop hooks run only when no turn_end handler above continues the turn.
  registerClaudeStopHooks(pi, claudeHooks);
}
