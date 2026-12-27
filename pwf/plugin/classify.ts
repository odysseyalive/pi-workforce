/** Deterministic task and tool-channel classification. No model is consulted. */
export const SENSES = ["sight", "touch", "hearing", "taste"] as const;
export type Sense = typeof SENSES[number];
export type TaskKind = "inspection" | "modification" | "research" | "verification" | "judgment" | "conversation";

export interface Classification {
  kinds: TaskKind[];
  senses: Sense[];
}

const RULES: Array<{ kind: Exclude<TaskKind, "conversation">; sense?: Sense; pattern: RegExp }> = [
  { kind: "judgment", pattern: /\b(?:approve|approval|decide|decision|judgment|risk|production|security|legal|financial)\b/i },
  { kind: "verification", sense: "taste", pattern: /\b(?:test|tests|testing|verify|verification|validate|validation|probe|prove|proof|check|checks)\b/i },
  { kind: "modification", sense: "touch", pattern: /\b(?:edit|write|modify|fix|implement|create|change|update|delete|remove|install|refactor|build)\b/i },
  { kind: "research", sense: "hearing", pattern: /\b(?:search|research|web|online|fetch|browse|latest|news|documentation|docs)\b/i },
  { kind: "inspection", sense: "sight", pattern: /\b(?:read|inspect|review|examine|look|list|show|find|grep|map|survey|audit|see)\b/i },
];

export function classifyPrompt(prompt: string): Classification {
  const kinds: TaskKind[] = [];
  const senses: Sense[] = [];
  for (const rule of RULES) {
    if (rule.pattern.test(prompt)) {
      kinds.push(rule.kind);
      if (rule.sense && !senses.includes(rule.sense)) senses.push(rule.sense);
    }
  }
  return { kinds: kinds.length ? kinds : ["conversation"], senses };
}

function hasAny(text: string, pattern: RegExp): boolean {
  return pattern.test(text);
}

/** Map finalized tool metadata to senses; arguments are inspected but never stored here. */
export function channelsForTool(toolName: string, args: unknown): Sense[] {
  const name = toolName.toLowerCase();
  const senses = new Set<Sense>();
  if (/(?:web_?search|search)/.test(name)) senses.add("hearing");
  if (/(?:web_?fetch|fetch|read|grep|find|^ls$|page)/.test(name)) {
    senses.add("sight");
    if (/(?:web_?fetch|fetch)/.test(name)) senses.add("hearing");
  }
  if (/^(?:edit|write)$/.test(name)) senses.add("touch");
  if (/(?:test|probe)/.test(name)) senses.add("taste");

  if (name === "bash" || name === "powershell") {
    const command = String((args as any)?.command ?? "");
    if (hasAny(command, /(?:^|[;&|]\s*)(?:cat|rg|grep|find|ls|pwd|sed|awk|head|tail|less|git\s+(?:status|diff|show|log))\b/i)) {
      senses.add("sight");
    }
    if (hasAny(command, /(?:>>?|\b(?:mkdir|rmdir|rm|mv|cp|touch|chmod|chown|ln|install|npm\s+install|pnpm\s+install|yarn\s+add|git\s+(?:add|commit|checkout|restore|reset)|sed\s+-i)\b)/i)) {
      senses.add("touch");
    }
    if (hasAny(command, /\b(?:pytest|unittest|node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|go\s+test|cargo\s+test|make\s+test|ctest|prove)\b/i)) {
      senses.add("taste");
    }
    if (hasAny(command, /\b(?:curl|wget|gh\s+api)\b/i)) {
      senses.add("hearing");
      senses.add("sight");
    }
  }
  return SENSES.filter((sense) => senses.has(sense));
}
