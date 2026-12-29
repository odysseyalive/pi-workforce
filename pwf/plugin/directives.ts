/** A write or edit may not change a block that the user marked immutable.
 *
 * Port of `owf/plugin/directives.js`. Pi gives no patch before a write, so the text of the file is
 * compared with the text that the call would leave. A marker counts at column 0 only: an indented
 * one is documentation about the format. Blanks after it do not matter. An unclosed block protects
 * nothing.
 *
 * One step stricter than the source, which protects only the lines between the markers: the markers
 * count too, or one edit could take the marker away and the next one the text.
 *
 * Shell commands are not covered, as in the source. */

const OPEN = [/^<!--\s*origin:\s*user\b/, /immutable:\s*true/];
const CLOSE = [/^<!--\s*\/origin\s*-->$/];
const NAME_MAX = 60;

/** Every line ending as \n, as Pi makes it in the old and new texts of an edit. */
export function plainLineEnds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** The text of a file as Pi's edit tool compares it: without its byte order mark too. */
export function plainText(text: string): string {
  return plainLineEnds(text.replace(/^\uFEFF/, ""));
}

/** Whether a line is one comment that every pattern finds, with only spaces and tabs after it.
 * The time grows only with the length of the line, which can be a whole file. */
function isMarker(line: string, patterns: RegExp[]): boolean {
  if (!line.startsWith("<!--")) return false;
  const end = line.indexOf(">") + 1;
  for (let at = end; at < line.length; at++) if (line[at] !== " " && line[at] !== "\t") return false;
  const comment = line.slice(0, end);
  return comment.endsWith("-->") && patterns.every((pattern) => pattern.test(comment));
}

/** The marked blocks of a plain text, markers included; the line numbers start at 1. */
export function immutableBlocks(text: string): Array<{ first: number; last: number; lines: string[] }> {
  const lines = text.split("\n");
  const blocks = [];
  let open = -1;
  for (let index = 0; index < lines.length; index++) {
    if (open < 0) {
      if (isMarker(lines[index], OPEN)) open = index;
    } else if (isMarker(lines[index], CLOSE)) {
      blocks.push({ first: open + 1, last: index + 1, lines: lines.slice(open, index + 1) });
      open = -1;
    }
  }
  return blocks;
}

/** Why a call may not make `after` of `before`, both plain texts. `after` is undefined where the
 * result of an edit cannot be told. */
export function immutableBlockReason(target: string, before: string, after: string | undefined): string | undefined {
  const blocks = immutableBlocks(before);
  if (!blocks.length) return undefined;
  if (after === undefined) {
    return `${target} has a block the user marked immutable, and what this edit makes of the file cannot be told; ` +
      "give the edit tool each old text exactly as it is there, once";
  }
  const left = `\n${after}\n`;
  let from = 0;
  for (const { first, last, lines } of blocks) {
    const block = `\n${lines.join("\n")}\n`;
    const at = left.indexOf(block, from);
    if (at < 0) {
      const text = Array.from(lines.slice(1, -1).find((line) => line.trim())?.trim() ?? "");
      const name = text.length > NAME_MAX ? text.slice(0, NAME_MAX).join("") + "..." : text.join("");
      return `this call would change the block${name ? ` "${name}"` : ""} (lines ${first}-${last} of ${target}), ` +
        "which the user marked `<!-- origin: user | immutable: true -->`. Do not retry this edit; edit around the block. " +
        "Only the user changes it, by hand in the file: not from the shell either, even when the user asked for the change. " +
        "If it must change, tell the user in one line what and why.";
    }
    // The line end after this block may be the one before the next.
    from = at + block.length - 1;
  }
  return undefined;
}
