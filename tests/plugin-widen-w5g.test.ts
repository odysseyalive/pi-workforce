// W5g: long-turn evidence fits its budget with the docket and asks first, newest/web/
// failed/needed calls listed, and only the oldest plain reads/listings summarised.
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

function evidenceBody(prompt: string): { body: string; budget: number } {
  const marker = "## evidence\n";
  const start = prompt.indexOf(marker);
  assert.ok(start >= 0, "prompt has an evidence section");
  const bodyStart = start + marker.length;
  return { body: prompt.slice(bodyStart), budget: start + marker.length };
}

function listedEntries(body: string): Array<{ n: number; name: string; status: string; input: string; output: string }> {
  const headers = [...body.matchAll(/(?:^|\n)(\d+)\. ([^\n]+?) \(([^\n)]*)\)\n   input: /g)];
  const out: Array<{ n: number; name: string; status: string; input: string; output: string }> = [];
  for (let i = 0; i < headers.length; i += 1) {
    const match = headers[i];
    const start = (match.index ?? 0) + (match[0].startsWith("\n") ? 1 : 0);
    const end = i + 1 < headers.length ? (headers[i + 1].index ?? body.length) : body.length;
    let chunk = body.slice(start, end);
    if (chunk.endsWith("\n")) chunk = chunk.slice(0, -1);
    const inputAt = chunk.indexOf("\n   input: ");
    const outputAt = chunk.indexOf("\n   output: ");
    out.push({
      n: Number(match[1]),
      name: match[2],
      status: match[3],
      input: chunk.slice(inputAt + "\n   input: ".length, outputAt),
      output: chunk.slice(outputAt + "\n   output: ".length),
    });
  }
  return out;
}

function longOutput(index: number): string {
  return `OUT-${index}-` + "o".repeat(1200);
}

test("long-turn evidence keeps docket first, lists protected calls, and summarises old plain reads", async () => {
  const { composePrompt, EVIDENCE_LIMIT, EVIDENCE_INPUT_LIMIT, EVIDENCE_OLD_INPUT_LIMIT,
    EVIDENCE_NEWEST_CALLS, PROMPT_LIMIT } = await import("../pwf/plugin/jury.ts");
  assert.ok(EVIDENCE_LIMIT > 24000, "evidence budget was raised");
  assert.equal(EVIDENCE_NEWEST_CALLS, 40);

  const evidence: any[] = [];
  const webQueries: string[] = [];
  const failedMarkers: string[] = [];
  // 0-119: old plain reads
  for (let i = 0; i < 120; i += 1) {
    evidence.push({ name: "read", status: "completed", input: { path: `old-read-${i}.txt` }, output: longOutput(i) });
  }
  // 120-139: old plain listings (grep)
  for (let i = 120; i < 140; i += 1) {
    evidence.push({ name: "grep", status: "completed", input: { pattern: `old-list-${i}`, path: "src" }, output: longOutput(i) });
  }
  // 140-149: old web searches
  for (let i = 140; i < 150; i += 1) {
    const query = `WEB-QUERY-${i}`;
    webQueries.push(query);
    evidence.push({ name: "web_search", status: "completed", input: { query }, output: longOutput(i) });
  }
  // 150-159: old failed reads, including one with a long input for the older 160 cap
  for (let i = 150; i < 160; i += 1) {
    const path = i === 151 ? "FAILED-LONG-" + "F".repeat(3000) + "-FAILED-TAIL" : `failed-file-${i}.txt`;
    if (i !== 151) failedMarkers.push(path);
    evidence.push({ name: "read", status: "error", input: { path }, output: longOutput(i) });
  }
  // 160-169: old needed calls (hearing via git log), one long input for the needed 2000 cap
  for (let i = 160; i < 170; i += 1) {
    const command = i === 160
      ? "git log -1 -- NEEDED-LONG-" + "R".repeat(3000) + "-NEEDED-TAIL"
      : `git log -1 -- NEEDED-${i}`;
    evidence.push({ name: "bash", status: "completed", input: { command }, output: longOutput(i) });
  }
  // 170-179: old plain bash cats
  for (let i = 170; i < 180; i += 1) {
    evidence.push({ name: "bash", status: "completed", input: { command: `cat old-bash-${i}.txt` }, output: longOutput(i) });
  }
  // 180-219: newest 40 calls, including long input, web and failed calls
  for (let i = 180; i < 220; i += 1) {
    if (i === 180) {
      evidence.push({ name: "read", status: "completed",
        input: { path: "NEWEST-LONG-" + "N".repeat(3000) + "-NEWEST-TAIL" }, output: longOutput(i) });
    } else if (i % 10 === 9) {
      const query = `NEWEST-WEB-${i}`;
      webQueries.push(query);
      evidence.push({ name: "web_search", status: "completed", input: { query }, output: longOutput(i) });
    } else if (i % 10 === 8) {
      const path = `NEWEST-FAILED-${i}.txt`;
      failedMarkers.push(path);
      evidence.push({ name: "read", status: "failed", input: { path }, output: longOutput(i) });
    } else {
      evidence.push({ name: "read", status: "completed", input: { path: `newest-file-${i}.txt` }, output: longOutput(i) });
    }
  }
  assert.equal(evidence.length, 220);

  const asks = ["First ask: investigate the lantern crash", "Second ask: name the cause in the record"];
  const prompt = composePrompt({
    ask: { prompt: "Investigate the lantern crash and name its cause.", kinds: ["cause"], senses: ["hearing"] },
    reply: "The lantern crash came from the timeout.",
    docket: { senses: ["hearing"], asks },
    evidence,
  });

  const { body, budget } = evidenceBody(prompt);
  const docketAt = prompt.indexOf("## docket");
  const evidenceAt = prompt.indexOf("## evidence");
  assert.ok(docketAt >= 0 && docketAt < evidenceAt, "docket stands before evidence");
  for (const ask of asks) {
    const at = prompt.indexOf(ask);
    assert.ok(at >= 0 && at < evidenceAt, "ask stands before evidence: " + ask);
  }
  const evidenceBudget = Math.min(EVIDENCE_LIMIT, PROMPT_LIMIT - budget);
  assert.ok(prompt.length <= PROMPT_LIMIT, "composed prompt stays within PROMPT_LIMIT");
  assert.ok(body.length <= evidenceBudget, "evidence body fits its budget");
  assert.match(prompt, /cut does not mean not done/, "cut/left-out wording is explicit");

  const entries = listedEntries(body);
  const byNumber = new Map(entries.map((entry) => [entry.n, entry]));
  for (let i = 180; i < 220; i += 1) {
    assert.ok(byNumber.has(i + 1), "newest call listed: " + (i + 1));
  }
  const newestEntries = entries.filter((entry) => entry.n >= 181 && entry.n <= 220);
  assert.equal(newestEntries.length, 40);

  const webEntries = entries.filter((entry) => entry.name === "web_search");
  assert.equal(webEntries.length, webQueries.length, "every web call is listed, not summarised");
  for (const query of webQueries) {
    assert.ok(webEntries.some((entry) => entry.input.includes(query)), "web query listed: " + query);
  }
  const failedEntries = entries.filter((entry) => /fail|error/i.test(entry.status));
  assert.equal(failedEntries.length, failedMarkers.length + 1, "every failed call is listed, not summarised");
  for (const marker of failedMarkers) {
    assert.ok(failedEntries.some((entry) => entry.input.includes(marker)), "failed call listed: " + marker);
  }
  assert.ok(failedEntries.some((entry) => entry.input.includes("FAILED-LONG-")));

  const summaryLines = body.split("\n").filter((line) => /^\d+ older .+ summarised/.test(line));
  assert.equal(summaryLines.length, 3, "one summary line per tool");
  const readSummary = summaryLines.find((line) => / older read /.test(line))!;
  const grepSummary = summaryLines.find((line) => / older grep /.test(line))!;
  const bashSummary = summaryLines.find((line) => / older bash /.test(line))!;
  assert.ok(readSummary && /120 older read calls summarised/.test(readSummary));
  assert.ok(grepSummary && /20 older grep calls summarised/.test(grepSummary));
  assert.ok(bashSummary && /10 older bash calls summarised/.test(bashSummary));
  assert.match(readSummary, /old-read-0\.txt/, "summary names the old reads");
  assert.match(prompt, /List not complete: older plain reads\/listings were summarised in one line per tool/);
  assert.equal(entries.some((entry) => entry.name === "read" && entry.input.includes("old-read-")), false,
    "old plain reads are summarised instead of listed individually");
  assert.equal(summaryLines.join("\n").includes("WEB-QUERY"), false, "web calls are never in a summary line");
  assert.equal(summaryLines.join("\n").includes("failed-file-"), false, "failed calls are never in a summary line");

  const shown = entries.filter((entry) => entry.output && !entry.output.startsWith("(left out"));
  assert.ok(shown.length >= 20, "at least 20 calls have shown/non-left-out outputs");
  const shownOutputChars = shown.reduce((sum, entry) => sum + entry.output.length, 0);
  assert.ok(shownOutputChars >= Math.floor(evidenceBudget / 2),
    "outputs keep at least half of the evidence budget");

  const newestLong = byNumber.get(181)!;
  assert.match(newestLong.input, /input cut:/);
  assert.ok(newestLong.input.length <= EVIDENCE_INPUT_LIMIT && newestLong.input.length > EVIDENCE_OLD_INPUT_LIMIT);
  assert.match(newestLong.input, /NEWEST-LONG-/);
  assert.match(newestLong.input, /-NEWEST-TAIL/);

  const neededLong = byNumber.get(161)!;
  assert.match(neededLong.input, /input cut:/);
  assert.ok(neededLong.input.length <= EVIDENCE_INPUT_LIMIT && neededLong.input.length > EVIDENCE_OLD_INPUT_LIMIT);
  assert.match(neededLong.input, /NEEDED-LONG-/);
  assert.match(neededLong.input, /-NEEDED-TAIL/);

  const olderLong = byNumber.get(152)!;
  assert.match(olderLong.input, /input cut:/);
  assert.ok(olderLong.input.length <= EVIDENCE_OLD_INPUT_LIMIT);
  assert.match(olderLong.input, /FAILED-LONG-/);
});

test("a 20k listing followed by a later web_search keeps both in evidence", async () => {
  const { composePrompt } = await import("../pwf/plugin/jury.ts");
  const prompt = composePrompt({
    ask: { prompt: "Find the lantern crash cause", kinds: ["cause"], senses: ["hearing"] },
    reply: "The listing and search agree.",
    docket: { senses: ["hearing"], asks: ["check the listing and the search"] },
    evidence: [
      { name: "bash", status: "completed", input: { command: "cat big-list.txt" }, output: "L".repeat(20000) },
      { name: "web_search", status: "completed", input: { query: "lantern crash timeout" },
        output: "WEB-HEAD " + "w".repeat(5000) + " WEB-TAIL" },
    ],
  });
  assert.match(prompt, /1\. bash \(completed\)/);
  assert.match(prompt, /2\. web_search \(completed\)/);
  assert.match(prompt, /lantern crash timeout/);
  assert.match(prompt, /WEB-HEAD/);
  assert.match(prompt, /WEB-TAIL/);
  assert.match(prompt, /output cut:/);
  assert.ok(prompt.indexOf("## docket") < prompt.indexOf("## evidence"));
});
