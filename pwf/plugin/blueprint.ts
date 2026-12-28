/** Living blueprint tracker parsing with a hard stop before human gates. */
import type { AskItem } from "./asks.ts";
import { screenText } from "./short-text.ts";

export interface BlueprintStep {
  section: string;
  text: string;
  line: number;
}

interface SectionState { open: BlueprintStep[]; gatedLine?: number }

export function currentBlueprintSteps(markdown: string): BlueprintStep[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const sections = new Map<string, SectionState>();
  let section = "Blueprint";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const heading = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (heading) {
      section = heading[1];
      continue;
    }
    const current = sections.get(section) ?? { open: [] };
    const row = /^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/.exec(line);
    if (row && row[1] === " ") current.open.push({ section, text: row[2], line: index + 1 });
    if (/\bHUMAN[_ ]GATE\b/i.test(line)) current.gatedLine = index + 1;
    sections.set(section, current);
  }
  for (const value of sections.values()) {
    if (!value.open.length) continue;
    return value.open.filter((step) => value.gatedLine === undefined || step.line < value.gatedLine);
  }
  return [];
}

export function blueprintAskItems(steps: BlueprintStep[], source: string): AskItem[] {
  return steps.map((step, index) => ({
    ask: screenText(step.text),
    status: "open",
    from: screenText(`${source}#${step.section}:${index + 1}`),
  }));
}
