// stop — the turn that says it is continuing and then ends.
// Behavioral source: opencode-workforce/owf/plugin/stop.js.

export const TAIL = 400;

export const PROMISE = new RegExp(
  "(?:^|[.\\n]\\s*)(?:now[, ]+)?(?:i['\\u2019]?ll|i am|i['\\u2019]?m|let me)\\s+" +
  "(?:now\\s+|then\\s+|just\\s+|go ahead and\\s+)?" +
  "(?:start|continue|keep|carry|build|do|go|move|fix|wire|write|run|land|finish" +
  "|report|add|revise|bring|state|clear)\\b" +
  "|(?:^|[.\\n]\\s*)(?:carrying on|continuing|starting|building|moving on|picking up)\\b",
  "i");

export const CONDITIONAL = new RegExp(
  "\\b(?:when|once|after|as soon as|if)\\b[^.\\n]{0,60}" +
  "\\b(?:finish|complete|land|fire|return|done|end|arrive|report)", "i");

export const HANDOFF = new RegExp(
  "\\?|\\byour call\\b|\\bunless you\\b|\\bsay the word\\b|\\blet me know\\b|\\bwant me to\\b" +
  "|\\bwhich (?:one|way)\\b|\\bdo you want\\b|\\bshould i\\b", "i");

export const WAITING = new RegExp(
  "\\b(?:holding|hold)\\b[^.\\n]{0,40}\\b(?:for|until|on)\\b" +
  "|\\bwaiting (?:on|for)\\b|\\bblocked on\\b[^.\\n]{0,60}" +
  "\\b(?:agents?|batch|background|tasks?|run|runs|gate|gates)\\b" +
  "|\\bstill (?:running|in flight|working)\\b" +
  "|\\b(?:let|letting) (?:it|them|those|the \\w+) finish\\b|\\bcontinuing to wait\\b" +
  "|\\b(?:is|are|['\\u2019]s|['\\u2019]re) (?:now |currently )?(?:still )?" +
  "(?:running|checking|reviewing|re-?checking|re-?sweeping|sweeping|gathering" +
  "|verifying|in progress|under way|underway)\\b" +
  "|\\bstill (?:reviewing|checking|verifying|gathering|going)\\b" +
  "|\\b(?:when|once|after|as|until)\\b[^.\\n]{0,40}" +
  "\\b(?:comes? back|passes|lands|stops?|finishes|returns?|reports? back)\\b" +
  "|\\b(?:when|once|after|until)\\b[^.\\n]{0,40}" +
  "\\b(?:runs?|agents?|batch(?:es)?|tasks?|reviews?|checks?|gates?|sweeps?|surveys?)\\b",
  "i");

export const REPORT_BACK = new RegExp(
  "\\bi['\\u2019]?ll report\\b" +
  "|\\bi['\\u2019]?ll (?:post|share|send)\\b[^.\\n]{0,80}\\b(?:when|once)\\b", "i");
export const FUTURE = new RegExp("\\b(?:i['\\u2019]?ll|i will|let me|i['\\u2019]?m going to)\\b", "i");

export function reportBackOnly(tail: string): boolean {
  const spans: Array<[number, number]> = [];
  let match: RegExpExecArray | null;
  const finder = new RegExp(REPORT_BACK.source, "gi");
  while ((match = finder.exec(tail)) !== null) spans.push([match.index, finder.lastIndex]);
  if (!spans.length) return false;
  const futures = new RegExp(FUTURE.source, "gi");
  while ((match = futures.exec(tail)) !== null) {
    if (!spans.some((span) => span[0] <= match!.index && match!.index < span[1])) return false;
  }
  return true;
}

export function declaredHold(reply: string, options?: { running?: number }): string | null {
  const running = Number(options?.running) > 0;
  const text = String(reply || "");
  if (running && reportBackOnly(text.slice(-TAIL))) {
    return "a task is still running and the turn promised to report on it";
  }
  if (!WAITING.test(text)) return null;
  if (running) return "a task it named is still running";
  return null;
}

export function unfinished(reply: string, options?: { running?: number }): string | null {
  const text = String(reply || "");
  if (declaredHold(text, options)) return null;
  const tail = text.slice(-TAIL);
  if (HANDOFF.test(tail) || CONDITIONAL.test(tail)) return null;
  const match = new RegExp(PROMISE.source, "i").exec(tail);
  return match ? match[0].replace(/^[\s.\n]+|[\s.\n]+$/g, "") : null;
}
