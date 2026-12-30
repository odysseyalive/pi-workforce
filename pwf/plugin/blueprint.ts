/** Living blueprint tracker parsing with a hard stop before human gates. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { AskItem } from "./asks.ts";
import { askCut } from "./checklist.ts";
import { screenText, splitQuoted } from "./short-text.ts";

export interface BlueprintStep {
  section: string;
  text: string;
  line: number;
  /** Which one of the equal steps in its section this is, ticked ones counted: 1 for the first. */
  nth: number;
}

interface SectionState { open: BlueprintStep[]; gatedLine?: number }

/** The path in `/blueprint load <path>`, "" when none was typed. Undefined for any other text, also
 * for a plan about loading something: "load testing", "load balancer for the shop". */
export function blueprintToLoad(cwd: string, text: string): string | undefined {
  if (!/^load(?!\S)/.test(text)) return undefined;
  const path = text.slice("load".length).trim();
  if (!path || existsSync(resolve(cwd, path))) return path;
  const [word, ...more] = splitQuoted(path);
  return more.length || !(/[/.]/.test(word) || existsSync(resolve(cwd, word))) ? undefined : word;
}

export function currentBlueprintSteps(markdown: string): BlueprintStep[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const sections = new Map<string, SectionState>();
  const equal = new Map<string, number>();
  let section = "Blueprint";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    // A line can hold U+2028, which "." does not match without the s flag.
    const heading = /^#{1,6}\s+(.+?)\s*$/s.exec(line);
    if (heading) {
      section = heading[1];
      continue;
    }
    const current = sections.get(section) ?? { open: [] };
    const row = /^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/s.exec(line);
    if (row) {
      const key = stepKey(section, row[2]);
      const nth = (equal.get(key) ?? 0) + 1;
      equal.set(key, nth);
      if (row[1] === " ") current.open.push({ section, text: row[2], line: index + 1, nth });
    }
    if (/\bHUMAN[_ ]GATE\b/i.test(line)) current.gatedLine = index + 1;
    sections.set(section, current);
  }
  for (const value of sections.values()) {
    if (!value.open.length) continue;
    return value.open.filter((step) => value.gatedLine === undefined || step.line < value.gatedLine);
  }
  return [];
}

/** What a step is known by: its section and text. Its place changes when a step is ticked or added. */
function stepKey(section: string, text: string): string {
  return createHash("sha256").update(`${screenText(section)}\n${askCut(screenText(text))}`).digest("hex").slice(0, 12);
}

/** The steps as rows, without those that are among the `loaded` rows of the request already. */
export function blueprintAskItems(steps: BlueprintStep[], source: string, loaded: AskItem[] = []): AskItem[] {
  const known = new Set(loaded.map((row) => row.from));
  // Older versions named a row by its place, "plan.md#Section:3": such a row is found by its text.
  const older = [...new Map(loaded.map((row) => [`${row.from}\n${askCut(row.ask)}`, row])).values()];
  return steps.map((step): AskItem => ({
    ask: screenText(step.text),
    status: "open",
    from: `${screenText(source)}#${stepKey(step.section, step.text)}${step.nth > 1 ? `-${step.nth}` : ""}`,
  })).filter((item, index) => {
    if (known.has(item.from)) return false;
    const place = askCut(screenText(`${source}#${steps[index].section}:`));
    const sameStep = (ask: string) => ask === askCut(item.ask) ||
      ask === askCut((/^\(\d+\) /.exec(ask)?.[0] ?? "") + item.ask);
    const at = older.findIndex((row) => sameStep(askCut(screenText(row.ask))) &&
      askCut(screenText(row.from)).startsWith(place) && /^\d*$/.test(askCut(screenText(row.from)).slice(place.length)));
    if (at >= 0) older.splice(at, 1);
    return at < 0;
  });
}
