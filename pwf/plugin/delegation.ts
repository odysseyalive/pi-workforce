/** Per-turn delegation hints for review, bug-check, research, and explain asks. */

export type DelegationKind = "review" | "bug-check" | "research" | "explain";
export type DelegationAgent = "reviewer" | "researcher";

export interface DelegationHint {
  kind: DelegationKind;
  agent: DelegationAgent;
  line: string;
}

const SUBAGENT_MENTION = /\bsubagent\s+(?:tool|agent)\b|\b(?:call|use|dispatch|spawn)\s+(?:the\s+)?subagent\b/i;
const BUG_CHECK = /\b(?:bug[\s-]?check|(?:check|review|inspect|audit|scan|look\s+over|go\s+over)\b[^.\n]{0,120}\bfor\s+(?:bugs|issues|problems|defects)|find\b[^.\n]{0,60}\bbugs|bugs?\s+(?:in|and|or)|prioriti[sz]ed\s+list|hunt\s+for\s+bugs)\b/i;
const EXPLAIN = /\b(?:explain|walk\s+(?:me\s+)?through|teach\s+me|end\s+to\s+end|how\s+(?:does|do)\b[^?\n]{0,100}\bwork|what\s+does\b[^?\n]{0,80}\bdo)\b/i;
const RESEARCH = /\b(?:research|investigate|survey|explore|map\b|summari[sz]e|find\s+(?:all|every|out)|look\s+up|look\s+through)\b/i;
const REVIEW = /\b(?:review|code\s+review|audit|critique|assess|evaluate|inspect)\b/i;

export function delegationHint(prompt: string): DelegationHint | undefined {
  const text = String(prompt || "").trim();
  if (!text || SUBAGENT_MENTION.test(text)) return undefined;
  let kind: DelegationKind | undefined;
  let agent: DelegationAgent | undefined;
  if (BUG_CHECK.test(text)) { kind = "bug-check"; agent = "reviewer"; }
  else if (EXPLAIN.test(text)) { kind = "explain"; agent = "researcher"; }
  else if (RESEARCH.test(text)) { kind = "research"; agent = "researcher"; }
  else if (REVIEW.test(text)) { kind = "review"; agent = "reviewer"; }
  if (!kind || !agent) return undefined;
  return {
    kind,
    agent,
    line: `Delegation: before reading files yourself, dispatch the ${agent} subagent for this ${kind} ask: call the subagent tool with agent "${agent}" and the scope; trust the agent's findings, spot-check at most one or two, then answer; keep only its conclusions in the main session.`,
  };
}

export function delegationNudge(hint: DelegationHint, count: number): string {
  return `[workforce delegation] You have made ${count} read/search calls without dispatching a subagent. ` +
    `This ${hint.kind} ask should go to the ${hint.agent} subagent; dispatch it now for the remaining scope and keep only conclusions.`;
}
