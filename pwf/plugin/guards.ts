/** Fetch guard, protected-path/directive guard, bash stdin warning, heavy queue. */
import { readFileSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { backgroundGraceMs, backgroundNotifyMs, createBackgroundLogPath, extractBackgroundLog, extractBackgroundPid, formatBackgroundNotice, isBackgroundCommand, isLongScriptCommand, registerBackgroundJob, sampleBackgroundState, stripBackgroundSuffix, wrapAutoBackgroundCommand, wrapBackgroundCommand, wrapGraceBackgroundCommand, wrapHeavyBackgroundCommand, wrapHeavyDetachedQueueCommand, wrapHeavyForegroundCommand } from "./background.ts";
import { dispatchBlockReason } from "./dispatch.ts";
import { commandDigest, commandInvocations, heavyLane, heavyRequestId, isHeavyBypassCommand, isHeavyCommand, isManualChildPiCommand, isTestCommand, shellScriptTargets, sidecarPath } from "./heavy.ts";
import { applyZoneCommand } from "./timezone.ts";

export { isTestCommand };

const PROTECTED_SEGMENTS = new Set([".claude", ".opencode"]);
const PROTECTED_PATHS = new Set([
  ".pi/workforce/installed.tsv",
  ".pi/workforce/directives.md",
  ".pi/workforce/issues/index.json",
  ".pi/workforce/owners",
  ".pi/workforce/owners/issues__index.json.json",
]);
const PROTECTED_PREFIXES = [".pi/workforce/owners/"];

export function protectedPathReason(cwd: string, target: string): string | undefined {
  const absolute = resolve(cwd, target);
  const rel = relative(resolve(cwd), absolute).replace(/\\/g, "/");
  if (basename(absolute) === "CLAUDE.md") return "CLAUDE.md is forbidden";
  if (rel.split("/").some((part) => PROTECTED_SEGMENTS.has(part))) return ".claude/.opencode are forbidden";
  if (PROTECTED_PATHS.has(rel) || PROTECTED_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    return "protected Workforce directive/ownership file";
  }
  return undefined;
}

export function isFetchCommand(command: string): boolean {
  return /\b(?:curl|wget)\b[^\n]*(?:https?:\/\/)/i.test(command);
}

export function isProtectedBashWrite(command: string): string | undefined {
  const writes = /(?:>>?|\btee\b|\btouch\b|\bmkdir\b|\bcp\b|\bmv\b|\brm\b)/;
  if (!writes.test(command)) return undefined;
  if (/(?:^|[\s/])\.claude(?:[/\s]|$)|(?:^|[\s/])\.opencode(?:[/\s]|$)/.test(command)) return "protected .claude/.opencode path";
  if (/\bCLAUDE\.md\b/.test(command)) return "CLAUDE.md is forbidden";
  if (/\.pi\/workforce\/installed\.tsv|\.pi\/workforce\/directives\.md/.test(command)) return "protected Workforce file";
  if (/\.pi\/workforce\/issues\/index\.json(?![A-Za-z0-9._-])/.test(command)) return "protected Workforce issue index/ownership file";
  if (/\.pi\/workforce\/owners(?![A-Za-z0-9._-])/.test(command)) return "protected Workforce issue index/ownership file";
  return undefined;
}

export function needsStdinWarning(command: string): boolean {
  const trimmed = command.trim();
  return /(?:^|[;&|]\s*)read\b/.test(trimmed) || /(?:^|[;&|]\s*)cat\s*(?:$|[;&|])/.test(trimmed);
}

/** Shell script file bodies are inspected so a heavy script is queued without parsing its output. */
export function scriptHeavyContent(cwd: string, command: string): string {
  for (const target of shellScriptTargets(command)) {
    try {
      const path = resolve(cwd, target);
      const stats = statSync(path);
      if (!stats.isFile() || stats.size > 256 * 1024) continue;
      const text = readFileSync(path, "utf8");
      if (isHeavyCommand(text)) return text;
    } catch { /* a missing target stays a plain script command */ }
  }
  return "";
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface LiveAgentTarget {
  pid?: number;
  agent?: string;
  spawnId?: string;
}

export interface GuardOptions {
  onActivityChange?: (ctx: any, session: string, reason: string) => void;
  getLiveAgents?: () => LiveAgentTarget[];
  getLiveAgentPids?: () => number[];
  liveAgentPids?: number[] | (() => number[]);
}

const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);

function numericPid(value: unknown): number | undefined {
  const pid = typeof value === "number" ? value
    : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function liveAgentTargets(options: GuardOptions = {}): LiveAgentTarget[] {
  const targets: LiveAgentTarget[] = [];
  const add = (source: LiveAgentTarget) => {
    const pid = numericPid(source.pid);
    if (pid === undefined) return;
    const existing = targets.find((target) => target.pid === pid);
    if (!existing) {
      targets.push({ pid, ...(source.agent ? { agent: source.agent } : {}),
        ...(source.spawnId ? { spawnId: source.spawnId } : {}) });
      return;
    }
    if (source.agent && !existing.agent) existing.agent = source.agent;
    if (source.spawnId && !existing.spawnId) existing.spawnId = source.spawnId;
  };
  if (typeof options.getLiveAgents === "function") {
    try {
      for (const agent of options.getLiveAgents() ?? []) if (agent) add(agent);
    } catch { /* guard degrades open */ }
  }
  try {
    const source = typeof options.getLiveAgentPids === "function" ? options.getLiveAgentPids()
      : typeof options.liveAgentPids === "function" ? options.liveAgentPids()
        : options.liveAgentPids;
    if (Array.isArray(source)) {
      for (const pid of source) add({ pid: pid as number });
    }
  } catch { /* guard degrades open */ }
  return targets;
}

function killTargetPids(args: string[]): { pids: number[]; signal?: string } {
  const pids: number[] = [];
  let signal: string | undefined;
  let afterDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!afterDash && arg === "--") { afterDash = true; continue; }
    if (!afterDash && (arg === "-s" || arg === "-n")) {
      signal = args[i + 1];
      i++;
      continue;
    }
    if (!afterDash && /^-(?:s|n).+/.test(arg)) {
      signal = arg.slice(2);
      continue;
    }
    if (!afterDash && /^-[A-Za-z]+$/.test(arg)) {
      if (arg === "-l" || arg === "-L") return { pids: [], signal: undefined };
      signal = arg.slice(1);
      continue;
    }
    if (!afterDash && /^-\d+$/.test(arg)) {
      signal = arg.slice(1);
      continue;
    }
    if (!afterDash && arg.startsWith("-")) continue;
    const pid = numericPid(arg);
    if (pid !== undefined) pids.push(pid);
  }
  return { pids, signal };
}

function shellCodeArgument(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return undefined;
    if (arg === "-o" || arg === "+o" || arg === "--rcfile") { i++; continue; }
    if (arg.startsWith("-") || arg.startsWith("+")) {
      if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return args[i + 1];
      continue;
    }
    return undefined;
  }
  return undefined;
}

function findAgentStopTarget(command: string, targets: LiveAgentTarget[], depth = 0): LiveAgentTarget | undefined {
  if (!command || !targets.length) return undefined;
  const byPid = new Map<number, LiveAgentTarget>();
  for (const target of targets) if (target.pid !== undefined) byPid.set(target.pid, target);
  for (const invocation of commandInvocations(command)) {
    if (invocation.name === "kill") {
      const { pids, signal } = killTargetPids(invocation.args);
      if (signal === "0") continue;
      for (const pid of pids) {
        const target = byPid.get(pid);
        if (target) return target;
      }
      continue;
    }
    if (invocation.name === "pkill") {
      for (const arg of invocation.args) {
        if (!arg || arg === "--") continue;
        if (/^\d+$/.test(arg)) {
          const target = byPid.get(Number(arg));
          if (target) return target;
        }
        if (/^-\d+$/.test(arg)) {
          const target = byPid.get(Number(arg.slice(1)));
          if (target) return target;
        }
        for (const target of targets) {
          if (target.spawnId && arg.includes(target.spawnId)) return target;
        }
      }
      continue;
    }
    if (SHELL_INTERPRETERS.has(invocation.name) && depth < 3) {
      const code = shellCodeArgument(invocation.args);
      if (code) {
        const found = findAgentStopTarget(code, targets, depth + 1);
        if (found) return found;
      }
    }
  }
  return undefined;
}

/** Reason for blocking a bash command that kills a running agent's child process. */
export function agentStopReason(
  command: string,
  agentsOrPids: Array<number | LiveAgentTarget> = [],
): string | undefined {
  const targets: LiveAgentTarget[] = [];
  for (const entry of agentsOrPids) {
    const source = typeof entry === "number" ? { pid: entry } : entry;
    const pid = numericPid(source?.pid);
    if (pid === undefined) continue;
    targets.push({ pid, ...(source.agent ? { agent: source.agent } : {}),
      ...(source.spawnId ? { spawnId: source.spawnId } : {}) });
  }
  const target = findAgentStopTarget(command, targets);
  if (!target) return undefined;
  const pidPart = target.pid !== undefined ? ` process ${target.pid}` : "";
  const who = target.agent || target.spawnId
    ? ` (${[target.agent, target.spawnId].filter(Boolean).join(", ")})` : "";
  const stop = target.spawnId
    ? `Use /subagent-stop ${target.spawnId} instead.`
    : "Use /subagent-stop instead.";
  return `P03_AGENT_STOP_GUARD: refusing to kill running subagent${pidPart}${who}; ${stop}`;
}

export function registerGuards(pi: ExtensionAPI, options: GuardOptions = {}): void {
  const notifyActivity = (ctx: any, session: string, reason: string) => {
    try { options.onActivityChange?.(ctx, session, reason); } catch { /* UI refresh is advisory */ }
  };
  const stdinWarnings = new Set<string>();
  const heavyNotices = new Map<string, string>();
  const backgroundCalls = new Set<string>();
  const autoBackgroundLabels = new Map<string, string>();
  const autoBackgroundLogs = new Map<string, string>();
  const backgroundWakeTimers = new Map<string, ReturnType<typeof setInterval>>();
  const backgroundWakeContexts = new Map<string, any>();

  const stopBackgroundWakeTimer = (session: string) => {
    const timer = backgroundWakeTimers.get(session);
    if (timer !== undefined) {
      clearInterval(timer);
      backgroundWakeTimers.delete(session);
    }
    backgroundWakeContexts.delete(session);
  };
  const stopAllBackgroundWakeTimers = () => {
    for (const session of [...backgroundWakeTimers.keys()]) stopBackgroundWakeTimer(session);
  };
  const runningForSession = (sample: { running: number; runningBySession?: Record<string, number> }, session: string): number => {
    if (sample.runningBySession && typeof sample.runningBySession === "object") {
      return Number(sample.runningBySession[session] ?? 0);
    }
    return sample.running;
  };
  const deliverBackgroundNotice = (ctx: any, notice: any) => {
    const content = `Workforce background: ${formatBackgroundNotice(notice)}`;
    const sendMessage = (pi as any).sendMessage;
    if (typeof sendMessage !== "function") {
      process.stderr.write("Workforce background delivery degraded: pi.sendMessage unavailable\n");
      return;
    }
    const fail = (error: unknown) => {
      process.stderr.write(`Workforce background delivery failed: ${error instanceof Error ? error.message : String(error)}\n`);
    };
    try {
      const pending = sendMessage.call(pi, {
        customType: "workforce-background",
        content,
        display: true,
        details: notice,
      }, { triggerTurn: true, deliverAs: "steer" });
      if (pending && typeof pending.catch === "function") pending.catch(fail);
    } catch (error) {
      fail(error);
    }
  };
  const pollBackgroundWake = (session: string) => {
    const ctx = backgroundWakeContexts.get(session);
    if (!ctx) {
      stopBackgroundWakeTimer(session);
      return;
    }
    const sample = sampleBackgroundState(ctx.cwd);
    for (const notice of sample.notices) {
      if (notice.session === session) deliverBackgroundNotice(ctx, notice);
    }
    if (runningForSession(sample, session) <= 0) stopBackgroundWakeTimer(session);
  };
  const ensureBackgroundWakeTimer = (ctx: any, session: string) => {
    if (!ctx?.hasUI || !session) return;
    if (process.env.PI_WORKFORCE_BG === "off") return;
    const depth = Number(process.env.PI_WORKFORCE_DEPTH ?? "0");
    if ((Number.isFinite(depth) && depth > 0) || process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR) return;
    backgroundWakeContexts.set(session, ctx);
    if (backgroundWakeTimers.has(session)) return;
    pollBackgroundWake(session);
    if (!backgroundWakeContexts.has(session) || backgroundWakeTimers.has(session)) return;
    const timer = setInterval(() => pollBackgroundWake(session), Math.max(10, backgroundNotifyMs()));
    if (typeof (timer as any).unref === "function") (timer as any).unref();
    backgroundWakeTimers.set(session, timer);
  };

  pi.on("before_agent_start", async (event, ctx) => {
    if (process.env.PI_WORKFORCE_BG === "off") return;
    const session = ctx.sessionManager.getSessionId();
    if (backgroundWakeTimers.has(session) && ctx?.hasUI) backgroundWakeContexts.set(session, ctx);
    const sample = sampleBackgroundState(ctx.cwd);
    const notices = sample.notices.filter((notice) => notice.session === session);
    if (backgroundWakeTimers.has(session) && runningForSession(sample, session) <= 0) {
      stopBackgroundWakeTimer(session);
    }
    if (!notices.length) return;
    const messages = notices.map((notice) => formatBackgroundNotice(notice));
    const current = event.systemPromptOptions.sections["workforce-bg"];
    const lines = messages.map((message) => `- ${message}`);
    event.systemPromptOptions.sections["workforce-bg"] = current ? `${current}\n${lines.join("\n")}` : lines.join("\n");
    for (const message of messages) {
      if (ctx.hasUI) ctx.ui.notify(`Workforce background: ${message}`, "info");
      else process.stderr.write(`Workforce background: ${message}\n`);
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const session = ctx?.sessionManager?.getSessionId?.();
    if (session) stopBackgroundWakeTimer(session);
    else stopAllBackgroundWakeTimers();
  });

  pi.on("tool_call", async (event, ctx) => {
    const dispatchReason = dispatchBlockReason(ctx.cwd, event.toolName, event.input,
      Number(process.env.PI_WORKFORCE_DEPTH ?? "0"), process.env.PI_WORKFORCE_CHILD);
    if (dispatchReason) return { block: true, reason: `P03_DISPATCH_GUARD: ${dispatchReason}` };
    if (event.toolName === "write" || event.toolName === "edit") {
      const target = String((event.input as any)?.path ?? (event.input as any)?.file_path ?? "");
      const reason = target ? protectedPathReason(ctx.cwd, target) : undefined;
      if (reason) return { block: true, reason: `P03_GUARD_PROTECTED_WRITE: ${reason}` };
    }
    if (event.toolName === "bash" || event.toolName === "powershell") {
      let command = String((event.input as any)?.command ?? "");
      if (process.env.PI_WORKFORCE_TZ !== "off") {
        const zoned = applyZoneCommand(ctx.cwd, command);
        if (zoned !== command) { (event.input as any).command = zoned; command = zoned; }
      }
      const protectedReason = isProtectedBashWrite(command);
      if (protectedReason) return { block: true, reason: `P03_GUARD_PROTECTED_WRITE: ${protectedReason}` };
      const stopReason = agentStopReason(command, liveAgentTargets(options));
      if (stopReason) return { block: true, reason: stopReason };
      if (isManualChildPiCommand(command)) {
        return {
          block: true,
          reason: "P03_DISPATCH_GUARD: do not start a child pi by hand with PI_WORKFORCE_CHILD " +
            "(or PI_WORKFORCE_JUROR) in the environment; dispatch the agent with the subagent tool instead.",
        };
      }
      if (isHeavyBypassCommand(command)) {
        return {
          block: true,
          reason: "P03_HEAVY_GUARD: refusing to set or export PI_WORKFORCE_HEAVY in a bash command to bypass " +
            "the heavy queue; let heavy commands wait in the queue, and use the Workforce plugin control " +
            "(not a bash environment override) when heavy queueing must be disabled for a session.",
        };
      }
      if (isFetchCommand(command) && process.env.PI_WORKFORCE_FETCH_BYPASS !== "1") {
        return { block: true, reason: "P03_FETCH_GUARD: use e2e-proof-mcp web_fetch for HTTP(S) page fetches, not curl/wget." };
      }
      if (needsStdinWarning(command)) stdinWarnings.add(event.toolCallId);
      const bgEnabled = process.env.PI_WORKFORCE_BG !== "off";
      const depth = Number(process.env.PI_WORKFORCE_DEPTH ?? "0");
      const inChild = (Number.isFinite(depth) && depth > 0) || Boolean(process.env.PI_WORKFORCE_CHILD || process.env.PI_WORKFORCE_JUROR);
      const autoBackgroundAllowed = bgEnabled && !inChild && Boolean(ctx.hasUI);
      const explicitBackground = isBackgroundCommand(command);
      const heavyScriptContent = scriptHeavyContent(ctx.cwd, command);
      const heavyEnabled = process.env.PI_WORKFORCE_HEAVY !== "off";
      const heavy = heavyEnabled && (isHeavyCommand(command) || Boolean(heavyScriptContent));
      const laneSource = heavyScriptContent ? `${command}\n${heavyScriptContent}` : command;
      const testCommand = isTestCommand(command);
      const scriptCandidate = !testCommand && !heavy && isLongScriptCommand(command);
      const autoBackground = autoBackgroundAllowed && event.toolName === "bash" && !explicitBackground && (testCommand || heavy || scriptCandidate);
      const heavyOptions = (source: string, label: string, logPath: string) => {
        const sidecar = sidecarPath(ctx.cwd);
        if (!sidecar) {
          const notice = "Workforce heavy sidecar unavailable; continuing without heavy queue.";
          heavyNotices.set(event.toolCallId, notice);
          process.stderr.write(`Workforce heavy degraded: ${notice}\n`);
          if (ctx.hasUI) ctx.ui.notify(notice, "warning");
          return undefined;
        }
        const session = ctx.sessionManager.getSessionId();
        return {
          command: source,
          sidecar,
          logPath,
          session,
          digest: commandDigest(source),
          label,
          lane: heavyLane(laneSource),
          requestId: heavyRequestId(session, event.toolCallId, source),
        };
      };
      const wrapHeavy = (source: string, label: string, logPath: string, graceMs?: number): string | undefined => {
        const options = heavyOptions(source, label, logPath);
        if (!options) return undefined;
        return wrapHeavyBackgroundCommand({
          ...options,
          ...(graceMs !== undefined ? { graceMs } : {}),
        });
      };
      if (autoBackground) {
        const label = testCommand ? "test" : heavy ? "heavy" : "script";
        const logPath = createBackgroundLogPath(label);
        let wrapped: string | undefined;
        if (testCommand) {
          const graceMs = backgroundGraceMs();
          if (heavy) wrapped = wrapHeavy(command, label, logPath, graceMs);
          if (!wrapped) wrapped = wrapGraceBackgroundCommand(command, logPath, graceMs);
        } else if (heavy) {
          wrapped = wrapHeavy(command, label, logPath);
          if (!wrapped) wrapped = wrapAutoBackgroundCommand(command, logPath);
        } else {
          wrapped = wrapGraceBackgroundCommand(command, logPath, backgroundGraceMs());
        }
        command = wrapped;
        (event.input as any).command = command;
        backgroundCalls.add(event.toolCallId);
        autoBackgroundLabels.set(event.toolCallId, label);
        autoBackgroundLogs.set(event.toolCallId, logPath);
      } else if (autoBackgroundAllowed && event.toolName === "bash" && explicitBackground && heavy) {
        const logPath = createBackgroundLogPath("heavy");
        const wrapped = wrapHeavy(stripBackgroundSuffix(command), "heavy", logPath) ?? wrapAutoBackgroundCommand(stripBackgroundSuffix(command), logPath);
        (event.input as any).command = wrapped;
        command = wrapped;
        backgroundCalls.add(event.toolCallId);
        autoBackgroundLabels.set(event.toolCallId, "heavy");
        autoBackgroundLogs.set(event.toolCallId, logPath);
      } else {
        let skipBackgroundWrap = false;
        if (heavyEnabled && heavy) {
          const label = testCommand ? "test" : "heavy";
          const logPath = createBackgroundLogPath(label);
          const explicit = isBackgroundCommand(command);
          const source = explicit ? stripBackgroundSuffix(command) : command;
          const options = heavyOptions(source, label, logPath);
          if (options) {
            if (explicit) {
              const wrapped = wrapHeavyDetachedQueueCommand(options);
              (event.input as any).command = wrapped;
              command = wrapped;
              skipBackgroundWrap = true;
            } else {
              const rawTimeout = (event.input as any)?.timeout;
              const timeoutSeconds = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
                ? rawTimeout : undefined;
              const wrapped = timeoutSeconds !== undefined
                ? wrapHeavyForegroundCommand({ ...options, timeoutSeconds })
                : wrapHeavyForegroundCommand(options);
              (event.input as any).command = wrapped;
              command = wrapped;
              if (timeoutSeconds !== undefined) {
                const raised = Math.max(3600, timeoutSeconds * 20);
                (event.input as any).timeout = Number.isFinite(raised) ? raised : 3600;
              }
            }
          }
        }
        if (!skipBackgroundWrap && process.env.PI_WORKFORCE_BG !== "off" && isBackgroundCommand(command)) {
          const wrapped = wrapBackgroundCommand(command);
          (event.input as any).command = wrapped;
          backgroundCalls.add(event.toolCallId);
        }
      }
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    const additions: any[] = [];
    if (stdinWarnings.delete(event.toolCallId)) {
      additions.push({ type: "text", text: "[workforce] This bash command reads stdin; pass a heredoc or file instead." });
    }
    if (backgroundCalls.delete(event.toolCallId)) {
      const resultText = JSON.stringify(event.content ?? []);
      const pid = extractBackgroundPid(resultText);
      const autoLog = autoBackgroundLogs.get(event.toolCallId);
      const logPath = autoLog ?? extractBackgroundLog(resultText);
      const autoLabel = autoBackgroundLabels.get(event.toolCallId);
      autoBackgroundLogs.delete(event.toolCallId);
      autoBackgroundLabels.delete(event.toolCallId);
      if (pid) {
        const command = String((event.input as any)?.command ?? "");
        const session = ctx.sessionManager.getSessionId();
        const message = registerBackgroundJob(ctx.cwd, session, pid, command, logPath);
        if (message.startsWith("tracked")) ensureBackgroundWakeTimer(ctx, session);
        notifyActivity(ctx, session, "background-registered");
        const detail = autoLabel
          ? `${autoLabel} command running in background as pid ${pid}${logPath ? `; log: ${logPath}` : ""}; ${message}`
          : logPath ? `tracked background pid ${pid}; log: ${logPath}; ${message}` : message;
        additions.push({ type: "text", text: `[workforce background] ${detail}` });
      }
    }
    const heavyNotice = heavyNotices.get(event.toolCallId);
    if (heavyNotice !== undefined) {
      heavyNotices.delete(event.toolCallId);
      additions.push({ type: "text", text: `[workforce heavy advisory] ${heavyNotice}` });
    }
    if (additions.length) return { content: [...(event.content ?? []), ...additions] };
  });

}
