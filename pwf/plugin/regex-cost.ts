/** How badly a regular expression can backtrack, for patterns that come with a project.
 *
 * JavaScript cannot stop a regular expression once it runs, so a hostile one would hang the
 * window. The cost is roughly the power of the text length that the search can take: each
 * repetition adds one, each choice a part of one. A repeated group that can itself vary has no
 * bound. The pattern is read without being compiled: compiling can be the attack.
 *
 * `pwf convert` computes the same cost (pwf/bin/hook_limits.py); tests/fixtures/hook-limits.json
 * holds both to it.
 */
const NAME_LENGTH = 128;
const COST_LIMIT = 3.2;
/** Longer names are not matched by a regular expression; the caller treats them as a match. */
export const MAX_REGEX_TEXT = NAME_LENGTH;

const choices = (count: number): number => Math.log(count) / Math.log(NAME_LENGTH);

/** Plain words of which none starts another, as in (create|delete): only one of them can match at
 * a place, so the choice costs nothing. */
const PLAIN_WORDS = /^\((?:\?:)?([\w-]+(?:\|[\w-]+)*)\)/;

export function regexCost(given: string): number {
  // `.*` at the end takes whatever is left and never has to try again.
  const pattern = given.replace(/(?<!\\)\.\*\??$/, "");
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
      } else if (ch === "(" && plainWords(pattern.slice(index - 1))) {
        index += PLAIN_WORDS.exec(pattern.slice(index - 1))![0].length - 1;
        // Repeated, the words could be cut in more than one way.
        if (/^[*+{]/.test(pattern[index] ?? "")) inner = 0.01;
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

function plainWords(text: string): boolean {
  const words = PLAIN_WORDS.exec(text)?.[1].split("|");
  return Boolean(words?.every((word, at) => words.every((other, place) => at === place || !other.startsWith(word))));
}

/** Why this pattern is not run, or undefined when it is safe enough. */
export function regexRefusal(pattern: string): string | undefined {
  return regexCost(pattern) > COST_LIMIT
    ? "its matcher can take too long: use fewer *, + and ?, and no repeated group that repeats inside" : undefined;
}
