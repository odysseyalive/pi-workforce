/** How badly a regular expression can backtrack, for patterns that come with a project.
 *
 * JavaScript cannot stop a regular expression once it runs, so a hostile one would hang the
 * window. The cost is roughly the power of the text length that the search can take: each
 * repetition adds one, each choice a part of one. A repeated group that can itself vary has no
 * bound. The pattern is read without being compiled: compiling can be the attack.
 */
const NAME_LENGTH = 128;
const COST_LIMIT = 3.2;
/** Longer names are not matched by a regular expression; the caller treats them as a match. */
export const MAX_REGEX_TEXT = NAME_LENGTH;

const choices = (count: number): number => Math.log(count) / Math.log(NAME_LENGTH);

export function regexCost(pattern: string): number {
  let index = 0;
  const alternatives = (depth: number): number => {
    if (depth > 20) return Infinity;
    let branches = 1;
    let worst = 0;
    let sum = 0;
    while (index < pattern.length && pattern[index] !== ")") {
      if (pattern[index] === "|") {
        index++;
        branches++;
        worst = Math.max(worst, sum);
        sum = 0;
        continue;
      }
      let inner = 0;
      const ch = pattern[index++];
      if (ch === "\\") {
        // A back reference compares text again and again; count it as a repetition.
        if (/[1-9k]/.test(pattern[index] ?? "")) inner = 1;
        index++;
      } else if (ch === "[") {
        while (index < pattern.length && pattern[index] !== "]") index += pattern[index] === "\\" ? 2 : 1;
        index++;
      } else if (ch === "(") {
        const head = /^\?(?:[:=!]|<[=!]|<[^>]*>|[a-z-]*:)/.exec(pattern.slice(index, index + 80));
        if (head) index += head[0].length;
        inner = alternatives(depth + 1);
        index++;
      }
      const quantifier = /^(?:([*+?])|\{(\d+)(,?)(\d*)\})\??/.exec(pattern.slice(index, index + 40));
      if (quantifier) {
        index += quantifier[0].length;
        const [, sign, low, comma, high] = quantifier;
        const most = sign ? (sign === "?" ? 1 : Infinity) : comma ? (high ? Number(high) : Infinity) : Number(low);
        if (most > 1) {
          if (inner > 0 || most > 1000 && most !== Infinity) return Infinity;
          // A fixed count costs little by itself, but fixed counts inside each other multiply.
          inner = sign || comma ? 1 : 0.01;
        } else inner += choices(2);
      }
      sum += inner;
    }
    return Math.max(worst, sum) + choices(branches);
  };
  const cost = alternatives(0);
  // A stray `)` ends the walk early; such a pattern does not compile either.
  return index < pattern.length ? Infinity : cost;
}

/** Why this pattern is not run, or undefined when it is safe enough. */
export function regexRefusal(pattern: string): string | undefined {
  return regexCost(pattern) > COST_LIMIT
    ? "it can take too long to match: use fewer *, + and ? and no repeated group that repeats inside" : undefined;
}
