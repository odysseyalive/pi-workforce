/** Probe-only extension that is installed twice, personally and in the project, to measure how Pi loads both. */
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const nameOf = (path: string): string => path.includes("/.pi/extensions/") ? "project" : "personal";
const COPY = nameOf(fileURLToPath(import.meta.url));

function trace(kind: string, data: Record<string, unknown> = {}): void {
  const file = process.env.PWF_PROBE_TRACE;
  if (!file) throw new Error("PWF_PROBE_TRACE is required");
  appendFileSync(file, JSON.stringify({ source: "dual-copy", kind, tag: process.env.PWF_PROBE_RUN ?? null,
    copy: COPY, ...data }) + "\n");
}

export default function (pi: ExtensionAPI): void {
  const shared = globalThis as any;
  shared.__pwfDualLoads = (shared.__pwfDualLoads ?? 0) + 1;
  trace("factory", { sharedLoads: shared.__pwfDualLoads, pid: process.pid });
  const tool = (name: string): any => ({ name, label: name, description: "Probe tool",
    parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) });
  if (process.env.PWF_DUAL_TOOL) pi.registerTool(tool("dual_tool"));

  pi.registerCommand("dual-same", { description: "Registered by both copies", handler: async () => trace("same_command") });
  pi.on("input", async () => { trace("input"); });
  pi.on("session_start", async (event) => {
    trace("session_start", { reason: event.reason, seen: pi.getCommands()
      .filter((command) => command.source === "extension" && command.name.startsWith("dual-same"))
      .map((command) => [command.name, nameOf(command.sourceInfo.path)]) });
    if (COPY !== "project") return;
    // What a copy can still register when it decides only now.
    pi.on("session_start", async () => { trace("late_session_start"); });
    pi.on("input", async () => { trace("late_input"); });
    pi.registerTool(tool("dual_late_tool"));
    pi.registerCommand("dual-late", { description: "Registered at session_start", handler: async () => {
      trace("late_command", { tool: pi.getAllTools().some((item) => item.name === "dual_late_tool"),
        active: pi.getActiveTools().includes("dual_late_tool") });
    } });
  });
  if (COPY === "personal") {
    pi.registerCommand("dual-reload", { description: "Reload", handler: async (_args, ctx) => { await ctx.reload(); } });
  }
}
