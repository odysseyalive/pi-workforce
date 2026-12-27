/** Fetch guard, protected-path/directive guard, bash stdin warning, heavy queue. */
import { basename, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBackgroundLogPath, extractBackgroundLog, extractBackgroundPid, isBackgroundCommand, registerBackgroundJob, sampleBackground, wrapAutoBackgroundCommand, wrapBackgroundCommand, wrapHeavyBackgroundCommand } from "./background.ts";
import { dispatchBlockReason } from "./dispatch.ts";
import { commandDigest, heavyLane, heavyRequestId, isHeavyCommand, isTestCommand, releaseAdvisory, reownHeavySlot, sidecarPath, waitForHeavySlot, type HeavySlotHandle } from "./heavy.ts";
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

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface GuardOptions {
  onActivityChange?: (ctx: any, session: string, reason: string) => void;
}

export function registerGuards(pi: ExtensionAPI, options: GuardOptions = {}): void {
  const notifyActivity = (ctx: any, session: string, reason: string) => {
    try { options.onActivityChange?.(ctx, session, reason); } catch { /* UI refresh is advisory */ }
  };
  const stdinWarnings = new Set<string>();
  const heavyNotices = new Map<string, string>();
  const heavyTickets = new Map<string, string>();
  const backgroundHeavyTickets = new Set<string>();
  const backgroundCalls = new Set<string>();
  const autoBackgroundTests = new Set<string>();
  const autoBackgroundLogs = new Map<string, string>();

  pi.on("before_agent_start", async (event, ctx) => {
    if (process.env.PI_WORKFORCE_BG === "off") return;
    const messages = sampleBackground(ctx.cwd, ctx.sessionManager.getSessionId());
    if (!messages.length) return;
    const current = event.systemPromptOptions.sections["workforce-bg"];
    const lines = messages.map((message) => `- ${message}`);
    event.systemPromptOptions.sections["workforce-bg"] = current ? `${current}\n${lines.join("\n")}` : lines.join("\n");
    for (const message of messages) {
      if (ctx.hasUI) ctx.ui.notify(`Workforce background: ${message}`, "info");
      else process.stderr.write(`Workforce background: ${message}\n`);
    }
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
      if (isFetchCommand(command) && process.env.PI_WORKFORCE_FETCH_BYPASS !== "1") {
        return { block: true, reason: "P03_FETCH_GUARD: use e2e-proof-mcp web_fetch for HTTP(S) page fetches, not curl/wget." };
      }
      if (needsStdinWarning(command)) stdinWarnings.add(event.toolCallId);
      const bgEnabled = process.env.PI_WORKFORCE_BG !== "off";
      const explicitBackground = isBackgroundCommand(command);
      if (bgEnabled && event.toolName === "bash" && !explicitBackground && isTestCommand(command)) {
        const logPath = createBackgroundLogPath("test");
        const heavyTest = process.env.PI_WORKFORCE_HEAVY !== "off" && isHeavyCommand(command);
        let wrapped: string | undefined;
        if (heavyTest) {
          const sidecar = sidecarPath(ctx.cwd);
          if (sidecar) {
            const session = ctx.sessionManager.getSessionId();
            wrapped = wrapHeavyBackgroundCommand({
              command,
              sidecar,
              logPath,
              session,
              digest: commandDigest(command),
              label: "test",
              lane: heavyLane(command),
              requestId: heavyRequestId(session, event.toolCallId, command),
            });
          } else {
            const notice = "Workforce heavy sidecar unavailable; continuing without heavy queue.";
            heavyNotices.set(event.toolCallId, notice);
            process.stderr.write(`Workforce heavy degraded: ${notice}\n`);
            if (ctx.hasUI) ctx.ui.notify(notice, "warning");
          }
        }
        if (!wrapped) wrapped = wrapAutoBackgroundCommand(command, logPath);
        command = wrapped;
        (event.input as any).command = command;
        backgroundCalls.add(event.toolCallId);
        autoBackgroundTests.add(event.toolCallId);
        autoBackgroundLogs.set(event.toolCallId, logPath);
      } else {
        if (process.env.PI_WORKFORCE_HEAVY !== "off" && isHeavyCommand(command)) {
          const session = ctx.sessionManager.getSessionId();
          const signal = (ctx as any).signal as AbortSignal | undefined;
          let handle: HeavySlotHandle;
          try {
            handle = await waitForHeavySlot(ctx.cwd, {
              session, command, pid: process.pid,
              lane: heavyLane(command),
              requestId: heavyRequestId(session, event.toolCallId, command),
              toolCallId: event.toolCallId,
              signal,
              onQueued: ({ position, active, limit, notice }) => {
                const message = notice || `Heavy slot busy (${active}/${limit}); session ${session} queued at position ${position}; waiting for slot.`;
                if (ctx.hasUI) ctx.ui.notify(`Workforce heavy: ${message}`, "info");
                else process.stderr.write(`Workforce heavy: ${message}\n`);
              },
            });
          } catch (error) {
            if (signal?.aborted || (error instanceof Error && error.message === "aborted")) {
              return { block: true, reason: "P03_HEAVY_ABORTED: cancelled while waiting for a heavy slot" };
            }
            const reason = error instanceof Error ? error.message : String(error);
            if (reason.startsWith("heavy wait timeout")) {
              return { block: true, reason: `P03_HEAVY_WAIT_TIMEOUT: ${reason}` };
            }
            handle = {
              acquired: false, degraded: true, queued: false,
              notice: `Workforce heavy sidecar degraded (${reason}); continuing without heavy queue.`,
              release: async () => {},
            };
          }
          heavyNotices.set(event.toolCallId, handle.notice);
          if (handle.ticketId) heavyTickets.set(event.toolCallId, handle.ticketId);
          if (handle.acquired && handle.ticketId) notifyActivity(ctx, session, "heavy-acquired");
          if (handle.degraded) {
            process.stderr.write(`Workforce heavy degraded: ${handle.notice}\n`);
            if (ctx.hasUI) ctx.ui.notify(handle.notice, "warning");
          } else if (handle.acquired && /GPU load unknown/i.test(handle.notice)) {
            process.stderr.write(`Workforce heavy: ${handle.notice}\n`);
            if (ctx.hasUI) ctx.ui.notify(`Workforce heavy: ${handle.notice}`, "warning");
          }
          const backgroundTracked = process.env.PI_WORKFORCE_BG !== "off" && isBackgroundCommand(command);
          if (handle.acquired && handle.ticketId && event.toolName === "bash" && !backgroundTracked) {
            const sidecar = sidecarPath(ctx.cwd);
            if (sidecar) {
              command = `python3 ${shellQuote(sidecar)} reown --id ${shellQuote(handle.ticketId)} --pid $$ >/dev/null 2>&1 || true; ${command}`;
              (event.input as any).command = command;
            }
          }
        }
        if (process.env.PI_WORKFORCE_BG !== "off" && isBackgroundCommand(command)) {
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
      const isAutoTest = autoBackgroundTests.has(event.toolCallId);
      autoBackgroundLogs.delete(event.toolCallId);
      autoBackgroundTests.delete(event.toolCallId);
      if (pid) {
        const command = String((event.input as any)?.command ?? "");
        const ticket = heavyTickets.get(event.toolCallId);
        if (ticket) {
          const sidecar = sidecarPath(ctx.cwd);
          let reowned = false;
          let failure = "";
          if (!sidecar) {
            failure = "heavy sidecar unavailable";
          } else {
            try {
              const result = await reownHeavySlot(ctx.cwd, sidecar, ticket, pid);
              reowned = Boolean(result.reowned);
              if (!reowned) failure = `sidecar reported ticket ${ticket} not found`;
            } catch (error) {
              failure = error instanceof Error ? error.message : String(error);
            }
          }
          if (reowned) {
            backgroundHeavyTickets.add(event.toolCallId);
          } else {
            const message = `Workforce heavy reown failed for ticket ${ticket} (pid ${pid}): ${failure}; releasing at tool end.`;
            process.stderr.write(`${message}\n`);
            if (ctx.hasUI) ctx.ui.notify(message, "warning");
          }
        }
        const message = registerBackgroundJob(ctx.cwd, ctx.sessionManager.getSessionId(), pid, command, logPath);
        notifyActivity(ctx, ctx.sessionManager.getSessionId(), "background-registered");
        const detail = isAutoTest
          ? `test command running in background as pid ${pid}${logPath ? `; log: ${logPath}` : ""}; ${message}`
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

  pi.on("tool_execution_end", async (event, ctx) => {
    if (backgroundHeavyTickets.delete(event.toolCallId)) {
      heavyTickets.delete(event.toolCallId);
      return;
    }
    const ticket = heavyTickets.get(event.toolCallId);
    if (!ticket) return;
    heavyTickets.delete(event.toolCallId);
    releaseAdvisory(ctx.cwd, ticket);
    notifyActivity(ctx, ctx.sessionManager.getSessionId(), "heavy-released");
  });
}
