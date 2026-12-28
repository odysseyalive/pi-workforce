// W5h: spend the juror output budget in priority order: web results first, then
// newest failed/needed calls, then the rest of the newest 40, then older calls.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

interface ParsedEntry {
  n: number;
  name: string;
  status: string;
  input: string;
  output: string;
  hasOutput: boolean;
}

function parseEntries(body: string): ParsedEntry[] {
  const headers = [...body.matchAll(/(?:^|\n)(\d+)\. ([^\n]+?) \(([^\n)]*)\)\n   input: /g)];
  const out: ParsedEntry[] = [];
  for (let i = 0; i < headers.length; i += 1) {
    const match = headers[i];
    const start = (match.index ?? 0) + (match[0].startsWith("\n") ? 1 : 0);
    const end = i + 1 < headers.length ? (headers[i + 1].index ?? body.length) : body.length;
    let chunk = body.slice(start, end);
    if (chunk.endsWith("\n")) chunk = chunk.slice(0, -1);
    const inputAt = chunk.indexOf("\n   input: ");
    const outputAt = chunk.indexOf("\n   output: ");
    const inputEnd = outputAt >= 0 ? outputAt : chunk.length;
    out.push({
      n: Number(match[1]),
      name: match[2],
      status: match[3],
      input: chunk.slice(inputAt + "\n   input: ".length, inputEnd),
      output: outputAt >= 0 ? chunk.slice(outputAt + "\n   output: ".length) : "",
      hasOutput: outputAt >= 0,
    });
  }
  return out;
}

function longText(tag: string): string {
  return `HEAD-${tag}-` + "q".repeat(2500) + `-TAIL-${tag}`;
}

function budgetFor(prompt: string): { body: string; evidenceBudget: number } {
  const marker = "## evidence\n";
  const start = prompt.indexOf(marker);
  assert.ok(start >= 0, "prompt has an evidence section");
  const bodyStart = start + marker.length;
  return { body: prompt.slice(bodyStart), evidenceBudget: Math.min(40000, 60000 - bodyStart) };
}

function cutRealChars(output: string): number {
  const marker = output.match(/\n\.\.\. \(output cut: \d+ chars total; cut does not mean not done\) \.\.\.\n/);
  if (!marker) return output.length;
  return output.replace(marker[0], "").length;
}

function assertNoTinyOutput(entries: ParsedEntry[]): void {
  for (const entry of entries) {
    if (!entry.hasOutput) continue;
    assert.equal(entry.output.includes("(output cut;"), false,
      "no short cut note for call " + entry.n);
    if (!entry.output.includes("output cut:")) continue;
    assert.ok(cutRealChars(entry.output) >= 200,
      `cut output has at least 200 real characters for call ${entry.n}, got ${cutRealChars(entry.output)}`);
  }
}

test("W5h: 60 neutral calls give at least 35 of the newest 40 useful output", async () => {
  const { composePrompt, PROMPT_LIMIT } = await import("../pwf/plugin/jury.ts");
  const evidence: any[] = [];
  for (let i = 0; i < 20; i += 1) {
    evidence.push({ name: "read", status: "completed", input: { path: `notes/old-${i}.txt` }, output: longText(`old-${i}`) });
  }
  for (let i = 20; i < 60; i += 1) {
    if (i === 39) {
      evidence.push({ name: "read", status: "error", input: { path: `src/broken-${i}.ts` }, output: longText(`broken-${i}`) });
    } else if (i < 30) {
      evidence.push({ name: "bash", status: "completed", input: { command: `node check-${i}.js` }, output: longText(`check-${i}`) });
    } else {
      evidence.push({ name: "read", status: "completed", input: { path: `src/module-${i}.ts` }, output: longText(`module-${i}`) });
    }
  }
  const prompt = composePrompt({
    ask: { prompt: "Check the sample modules.", kinds: ["work"], senses: ["touch"] },
    reply: "The sample modules were checked.",
    docket: { senses: ["touch"], asks: ["check the sample modules"] },
    evidence,
  });
  assert.ok(prompt.length <= PROMPT_LIMIT);
  assert.ok(prompt.indexOf("## docket") < prompt.indexOf("## evidence"));
  const { body, evidenceBudget } = budgetFor(prompt);
  assert.ok(body.length <= evidenceBudget);

  const entries = parseEntries(body);
  const newest = entries.filter((entry) => entry.n >= 21 && entry.n <= 60);
  assert.equal(newest.length, 40, "newest 40 calls listed");
  const useful = newest.filter((entry) => {
    const full = String(evidence[entry.n - 1].output).length;
    return entry.hasOutput && (entry.output.length >= 300 || entry.output.length === full);
  });
  assert.ok(useful.length >= 35, `at least 35 useful newest calls, got ${useful.length}`);
  assertNoTinyOutput(entries);
  for (const entry of entries) {
    if (entry.hasOutput) assert.ok(entry.output.length >= 200, "no short output line for call " + entry.n);
  }
});

test("W5h: 218 neutral calls show web results at 1500, newest 40 useful, older calls kept in bounds", async () => {
  const { composePrompt, PROMPT_LIMIT } = await import("../pwf/plugin/jury.ts");
  const evidence: any[] = [];
  for (let i = 0; i < 100; i += 1) {
    evidence.push({ name: "read", status: "completed", input: { path: `docs/page-${i}.txt` }, output: longText(`page-${i}`) });
  }
  for (let i = 100; i < 110; i += 1) {
    evidence.push({ name: "read", status: "error", input: { path: `logs/fail-${i}.txt` }, output: longText(`fail-${i}`) });
  }
  for (let i = 110; i < 130; i += 1) {
    evidence.push({ name: "web_search", status: "completed", input: { query: `sample query ${i}` }, output: longText(`web-${i}`) });
  }
  for (let i = 130; i < 178; i += 1) {
    evidence.push({ name: "read", status: "completed", input: { path: `docs/more-${i}.txt` }, output: longText(`more-${i}`) });
  }
  for (let i = 178; i < 218; i += 1) {
    evidence.push({
      name: "read",
      status: i === 217 ? "error" : "completed",
      input: { path: i === 217 ? `src/broken-${i}.ts` : `src/module-${i}.ts` },
      output: longText(i === 217 ? `broken-${i}` : `module-${i}`),
    });
  }
  assert.equal(evidence.length, 218);

  const prompt = composePrompt({
    ask: { prompt: "Check the sample modules.", kinds: ["work"], senses: ["touch"] },
    reply: "The sample modules were checked.",
    docket: { senses: ["touch"], asks: ["check the sample modules"] },
    evidence,
  });
  assert.ok(prompt.length <= PROMPT_LIMIT);
  assert.ok(prompt.indexOf("## docket") < prompt.indexOf("## evidence"));
  const { body, evidenceBudget } = budgetFor(prompt);
  assert.ok(body.length <= evidenceBudget);
  assert.match(prompt, /cut does not mean not done/);

  const entries = parseEntries(body);
  const byIndex = new Map(entries.map((entry) => [entry.n - 1, entry]));
  for (let i = 178; i < 218; i += 1) {
    assert.ok(byIndex.has(i), "newest call listed: " + (i + 1));
  }

  const summaryLines = body.split("\n").filter((line) => /^\d+ older .+ summarised/.test(line));
  assert.ok(summaryLines.length >= 1, "older plain reads are summarised");
  assert.equal(summaryLines.join("\n").includes("sample query"), false, "web calls are not summarised");
  assert.equal(summaryLines.join("\n").includes("logs/fail-"), false, "failed calls are not summarised");

  // The newest 8 web calls are all old here, and still get the full web allocation.
  const newestWeb = [129, 128, 127, 126, 125, 124, 123, 122];
  for (const index of newestWeb) {
    const entry = byIndex.get(index);
    assert.ok(entry, "web call listed: " + (index + 1));
    assert.equal(entry.name, "web_search");
    assert.equal(entry.output.length, 1500, "newest web call output is 1500 for index " + index);
    assert.match(entry.output, /HEAD-web-/, "web head kept");
    assert.match(entry.output, /-TAIL-web-/, "web tail kept");
  }
  // Older web calls beyond the newest 8 do not take the 1500 web allocation.
  for (let i = 110; i <= 121; i += 1) {
    const entry = byIndex.get(i);
    assert.ok(entry, "older web call listed: " + (i + 1));
    if (entry.hasOutput) assert.ok(entry.output.length <= 400, "older web call stays in the leftover tier");
  }
  // Older failed calls stay listed and either show real output or no output line.
  for (let i = 100; i < 110; i += 1) {
    const entry = byIndex.get(i);
    assert.ok(entry, "older failed call listed: " + (i + 1));
    if (entry.hasOutput) assert.ok(entry.output.length >= 200, "older failed output is not a tiny note");
  }

  const newest = entries.filter((entry) => entry.n >= 179 && entry.n <= 218);
  assert.equal(newest.length, 40);
  const useful = newest.filter((entry) => {
    const full = String(evidence[entry.n - 1].output).length;
    return entry.hasOutput && (entry.output.length >= 300 || entry.output.length === full);
  });
  assert.ok(useful.length >= 35, `at least 35 useful newest calls, got ${useful.length}`);
  assertNoTinyOutput(entries);
  for (const entry of entries) {
    if (entry.hasOutput && entry.output !== "(none)") {
      assert.ok(entry.output.length >= 200, "no short output line for call " + entry.n);
    }
  }
});
