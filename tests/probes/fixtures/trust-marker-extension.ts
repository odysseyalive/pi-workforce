/** Probe-only project-local extension used to measure project trust loading. */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function trace(kind: string, data: Record<string, unknown> = {}): void {
  const file = process.env.PWF_PROBE_TRACE;
  if (!file) throw new Error("PWF_PROBE_TRACE is required");
  appendFileSync(file, JSON.stringify({
    source: "trust-marker",
    kind,
    tag: process.env.PWF_PROBE_RUN ?? null,
    ...data,
  }) + "\n");
}

export default function (pi: ExtensionAPI): void {
  trace("project_extension_loaded");
  pi.on("session_start", async (_event, ctx) => {
    trace("project_extension_session_start", {
      mode: ctx.mode,
      hasUI: ctx.hasUI,
      trusted: typeof (ctx as any).isProjectTrusted === "function"
        ? (ctx as any).isProjectTrusted()
        : null,
    });
  });
}
