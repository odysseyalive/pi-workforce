/** Dimmed TUI-only transcript entries for Stop lines, jury verdicts, and continuation reasons.
 * These are stored with pi.appendEntry() and never enter LLM context. */
import { cutToWidth, screenText, visibleWidth } from "./short-text.ts";

export const STOP_ENTRY_TYPE = "workforce-stop";
export const JURY_ENTRY_TYPE = "workforce-jury";
export const WHY_ENTRY_TYPE = "workforce-why";
export const HANDOFF_ENTRY_TYPE = "workforce-handoff";
export const JUDGE_STATUS_KEY = "workforce-jury";
export const MAX_REASON = 400;

const STOP_LABELS = ["Stop says: GROUNDING", "Stop says: WIDEN"];

export interface DimLineSpec { label: string; rest: string }

function textValue(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function clipReason(value: unknown): string {
  const text = textValue(value);
  return text.length > MAX_REASON ? text.slice(0, MAX_REASON - 3) + "..." : text;
}

function stopLineSpec(line: string): DimLineSpec {
  for (const label of STOP_LABELS) {
    if (line === label) return { label, rest: "" };
    if (line.startsWith(label)) return { label, rest: line.slice(label.length) };
  }
  return { label: "", rest: line };
}

export function stopEntryData(grounding: string, widen: string): Record<string, unknown> {
  const groundingText = String(grounding ?? "");
  const widenText = String(widen ?? "");
  const lines = [groundingText, ...widenText.split("\n").filter(Boolean)];
  const text = [groundingText, widenText].filter(Boolean).join("\n");
  return { version: 1, kind: "stop", grounding: groundingText, widen: widenText, lines, text };
}

export function verdictWord(record: any): "yes" | "no" | "no verdict" {
  const verdict = record && typeof record === "object" ? record.verdict : undefined;
  if (!verdict || typeof verdict !== "object") return "no verdict";
  const ok = String(verdict.ok || "").toLowerCase();
  if (ok === "yes") return "yes";
  if (ok === "no") return "no";
  return "no verdict";
}

export function verdictEntryData(record: any): Record<string, unknown> {
  const word = verdictWord(record);
  const verdict = record && typeof record === "object" ? record.verdict : undefined;
  const diagnostic = record && typeof record === "object" ? record.diagnostic : "";
  const reason = verdict && typeof verdict === "object"
    ? clipReason(verdict.reason || "(no reason recorded)")
    : clipReason(diagnostic || "the juror returned no verdict");
  const turn = record && typeof record === "object" && record.turn !== undefined && record.turn !== null
    ? record.turn : null;
  const label = "Judge says: " + word + " — ";
  return { version: 1, kind: "verdict", verdict: word, reason, turn, label, text: label + reason };
}

export function whyEntryData(kind: string, reason: unknown): Record<string, unknown> {
  const label = kind === "gate" ? "Gate says: " : kind === "stuck" ? "Stuck says: " : "Why: ";
  const text = clipReason(reason) || "continuation requested";
  return { version: 1, kind: kind || "why", label, reason: text, text: label + text };
}

export function lineSpecsFor(data: any): DimLineSpec[] {
  return entrySpecs(data).map(({ label, rest }) => ({ label: screenText(label), rest: screenText(rest) }));
}

function entrySpecs(data: any): DimLineSpec[] {
  if (!data || typeof data !== "object") return [];
  if (Array.isArray(data.lines) && data.lines.length) {
    return data.lines.map((line: unknown) => stopLineSpec(String(line ?? "")));
  }
  if (typeof data.label === "string") {
    return [{ label: data.label, rest: textValue(data.reason) || textValue(data.text) }];
  }
  if (typeof data.text === "string") {
    return data.text.split("\n").filter(Boolean).map((line: string) => stopLineSpec(line));
  }
  return [];
}

export function fitLineSpec(spec: DimLineSpec, width: number): string {
  const max = Number.isFinite(width) && width > 0 ? Math.floor(width) : 120;
  const label = spec.label || "";
  const rest = spec.rest || "";
  if (!label) return cutToWidth(rest, max, "...");
  const labelWidth = visibleWidth(label);
  if (labelWidth + visibleWidth(rest) <= max) return label + rest;
  const budget = max - labelWidth;
  if (budget <= 0) return label;
  const room = Math.max(0, budget - (rest.startsWith(" ") ? 1 : 0));
  const clipped = cutToWidth(rest.replace(/^\s+/, ""), room, "...");
  return label + (clipped ? (rest.startsWith(" ") ? " " : "") + clipped : "");
}

export class DimLineComponent {
  private specs: DimLineSpec[];
  private theme: any;
  constructor(specs: DimLineSpec[], theme: any) {
    this.specs = specs;
    this.theme = theme;
  }
  render(width: number): string[] {
    return this.specs.map((spec) => {
      const line = fitLineSpec(spec, width);
      try {
        if (this.theme && typeof this.theme.fg === "function") return this.theme.fg("dim", line);
      } catch { /* fall through to plain text */ }
      return line;
    });
  }
  invalidate(): void { /* no cache */ }
}

export function renderDimEntry(entry: any, _options: any, theme: any): DimLineComponent {
  const data = entry && typeof entry === "object" ? entry.data : undefined;
  return new DimLineComponent(lineSpecsFor(data), theme);
}

export function registerTuiLineRenderers(pi: any): void {
  if (!pi || typeof pi.registerEntryRenderer !== "function") return;
  for (const type of [STOP_ENTRY_TYPE, JURY_ENTRY_TYPE, WHY_ENTRY_TYPE, HANDOFF_ENTRY_TYPE]) {
    pi.registerEntryRenderer(type, renderDimEntry);
  }
}
