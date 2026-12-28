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

function fixedOutput(tag: string, length: number): string {
  const prefix = `OUT-${tag}-`;
  return prefix + "z".repeat(length - prefix.length);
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

test("W5h: 12 neutral 3000-char calls show every output complete within the budget", async () => {
  const { composePrompt, PROMPT_LIMIT, EVIDENCE_LIMIT } = await import("../pwf/plugin/jury.ts");
  const evidence: any[] = [];
  for (let i = 0; i < 12; i += 1) {
    evidence.push({
      name: "bash", status: "completed",
      input: { command: `python3 step-${i}.py` },
      output: fixedOutput(`step-${i}`, 3000),
    });
  }
  const prompt = composePrompt({
    ask: { prompt: "x", kinds: [], senses: ["sight"] },
    reply: "R",
    docket: { senses: ["sight"], asks: [] },
    evidence,
  });
  assert.ok(prompt.length <= PROMPT_LIMIT, "prompt fits PROMPT_LIMIT");
  assert.ok(EVIDENCE_LIMIT >= 40000, "evidence budget is unchanged");
  const { body, evidenceBudget } = budgetFor(prompt);
  assert.ok(body.length <= evidenceBudget, "evidence body fits its budget");
  const entries = parseEntries(body);
  assert.equal(entries.length, 12);
  for (const entry of entries) {
    assert.equal(entry.hasOutput, true, "call " + entry.n + " has an output line");
    assert.equal(entry.output, evidence[entry.n - 1].output,
      "call " + entry.n + " shows its complete 3000-char output");
    assert.equal(entry.output.length, 3000);
  }
  assert.equal(body.includes("output cut:"), false, "no output is cut");
  assert.equal(body.includes("(output cut;"), false, "no short cut note");
});

test("W5h: leftover fills outputs in priority order and caps each call at 4000", async () => {
  const { composePrompt, PROMPT_LIMIT } = await import("../pwf/plugin/jury.ts");
  const evidence: any[] = [
    { name: "web_search", status: "completed", input: { query: "older web" },
      output: fixedOutput("web-old", 9000) },
    { name: "web_search", status: "completed", input: { query: "newer web" },
      output: fixedOutput("web-new", 9000) },
    { name: "read", status: "error", input: { path: "src/broken.ts" },
      output: fixedOutput("failed", 9000) },
    { name: "read", status: "completed", input: { path: "src/sample.ts" },
      output: fixedOutput("read-0", 9000) },
  ];
  for (let i = 0; i < 8; i += 1) {
    evidence.push({
      name: "bash", status: "completed",
      input: { command: `python3 step-${i}.py` },
      output: fixedOutput(`step-${i}`, 9000),
    });
  }
  const prompt = composePrompt({
    ask: { prompt: "x", kinds: [], senses: ["hearing"] },
    reply: "R",
    docket: { senses: ["hearing"], asks: [] },
    evidence,
  });
  assert.ok(prompt.length <= PROMPT_LIMIT);
  const { body, evidenceBudget } = budgetFor(prompt);
  assert.ok(body.length <= evidenceBudget, "evidence body fits its budget");
  const entries = parseEntries(body);
  assert.equal(entries.length, 12);
  const byNumber = new Map(entries.map((entry) => [entry.n, entry]));
  for (const entry of entries) {
    assert.equal(entry.hasOutput, true, "call " + entry.n + " has an output line");
    assert.ok(entry.output.length <= 4000,
      "call " + entry.n + " is capped at 4000, got " + entry.output.length);
    assert.match(entry.output, /output cut: 9000 chars total; cut does not mean not done/,
      "call " + entry.n + " marks its cut explicitly");
  }
  assert.equal(byNumber.get(1)!.output.length, 4000, "older web is completed from leftover");
  assert.equal(byNumber.get(2)!.output.length, 4000, "newer web is completed from leftover");
  assert.equal(byNumber.get(3)!.output.length, 4000, "failed newest call is completed from leftover");

  // Tier 3 is the newest 40 remainder: entries 4..12, newest first. Leftover
  // completes newer calls before older ones.
  const tier3 = entries.filter((entry) => entry.n >= 4).sort((a, b) => b.n - a.n);
  assert.ok(tier3.some((entry) => entry.output.length === 4000), "newer tier-3 calls complete");
  assert.ok(tier3.some((entry) => entry.output.length === 400), "older tier-3 calls keep only the first 400");
  let sawIncomplete = false;
  for (const entry of tier3) {
    if (entry.output.length === 4000) {
      assert.equal(sawIncomplete, false, "a newer tier-3 call was completed after an older one");
    } else {
      sawIncomplete = true;
    }
  }
});

test("W5h: older calls are topped up only after newer calls have their leftover", async () => {
  const { composePrompt, PROMPT_LIMIT } = await import("../pwf/plugin/jury.ts");
  const evidence: any[] = [
    { name: "bash", status: "error", input: { command: "python3 old.py" },
      output: fixedOutput("old", 9000) },
  ];
  for (let i = 1; i <= 38; i += 1) {
    evidence.push({
      name: "bash", status: "completed",
      input: { command: `python3 step-${i}.py` },
      output: fixedOutput(`step-${i}`, 9000),
    });
  }
  evidence.push({ name: "read", status: "error", input: { path: "src/broken.ts" },
    output: fixedOutput("failed", 9000) });
  evidence.push({ name: "web_search", status: "completed", input: { query: "newer web" },
    output: fixedOutput("web-new", 9000) });
  const prompt = composePrompt({
    ask: { prompt: "x", kinds: [], senses: ["hearing"] },
    reply: "R",
    docket: { senses: ["hearing"], asks: [] },
    evidence,
  });
  assert.ok(prompt.length <= PROMPT_LIMIT);
  const { body, evidenceBudget } = budgetFor(prompt);
  assert.ok(body.length <= evidenceBudget, "evidence body fits its budget");
  const entries = parseEntries(body);
  assert.equal(entries.length, 41);
  const byNumber = new Map(entries.map((entry) => [entry.n, entry]));
  assert.equal(byNumber.get(41)!.output.length, 4000, "newest web call completes");
  assert.equal(byNumber.get(40)!.output.length, 4000, "newest failed call completes");
  assert.equal(byNumber.get(39)!.output.length, 4000, "newest ordinary call completes");
  assert.equal(byNumber.get(1)!.output.length, 1500,
    "oldest call keeps its leftover first allocation and is not topped up");
  assert.ok(entries.some((entry) => entry.n > 1 && entry.output.length < 4000),
    "newer calls are still incomplete when the older call gets no top-up");
  for (const entry of entries) {
    assert.ok(entry.output.length <= 4000, "no call exceeds 4000");
  }
});
