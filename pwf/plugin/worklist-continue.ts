/** Bounded two-message plan/work loop. Gate corrections take precedence in index.ts. */
import type { AskFile } from "./asks.ts";

export const WORKLIST_LOOP_CAP = 25;
export type LoopPhase = "plan" | "work";

export interface LoopState {
  issue: string;
  phase: LoopPhase;
  count: number;
  cap: number;
  questionStop: boolean;
}

export interface LoopDecision {
  action: "continue" | "stop";
  content?: string;
  reason?: "complete" | "cap" | "question";
}

export function initialLoopState(issue: string, cap = WORKLIST_LOOP_CAP): LoopState {
  if (!Number.isInteger(cap) || cap < 1 || cap > WORKLIST_LOOP_CAP) throw new Error("loop cap must be 1..25");
  return { issue, phase: "plan", count: 0, cap, questionStop: false };
}

export function nextLoopStep(state: LoopState, asks: AskFile): LoopDecision {
  if (state.questionStop) return { action: "stop", reason: "question" };
  const item = asks.items.find((row) => row.status === "open" || row.status === "working");
  if (!item) return { action: "stop", reason: "complete" };
  if (state.count >= state.cap) return { action: "stop", reason: "cap" };
  state.count += 1;
  const phase = state.phase;
  state.phase = phase === "plan" ? "work" : "plan";
  return {
    action: "continue",
    content: [
      `P1C_${phase.toUpperCase()} ${state.issue} step ${state.count}/${state.cap}`,
      `Ask: ${item.ask}`,
      phase === "plan"
        ? "Plan the next concrete action for this row. Do not claim it is complete."
        : "Work on this row using the required evidence channels, then report the result.",
    ].join("\n"),
  };
}
