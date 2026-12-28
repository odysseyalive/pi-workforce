#!/usr/bin/env node
// Read-only replay of Pi sessions through the live widening pure functions.
//
//   node tools/replay_widen.mjs [--sessions-dir DIR] [--examples N] [--json]
//
// It prints turns, per-trip fires and rates, blocking-trip rate, the ask-cause end-of-turn
// and 25-call mid-run widening forms, and a small set of sanitized examples. It writes
// nothing and names no project, peer, or user in its output: paths, URLs, session ids and
// the session folder's project name are scrubbed.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  JURY_ONLY_TRIPS, TRIP_SENSE, asksForCause, claimTrips, evidenceHearing, evidenceHearingForScope,
  gateTrips, hasLimitText, hasOwnRefusal, hasWebSearchTool, scopeFromAsk,
} from "../pwf/plugin/seating.ts";

function argsOf(argv) {
  const out = { sessionsDir: join(homedir(), ".pi", "agent", "sessions"),
    examples: 10, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--sessions-dir") out.sessionsDir = argv[++i];
    else if (arg === "--examples") out.examples = Number(argv[++i]) || 0;
  }
  return out;
}

function sessionFiles(dir) {
  const out = [];
  const walk = (path) => {
    let entries;
    try { entries = readdirSync(path, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text).join("\n");
}

function scrub(text, words) {
  let out = String(text || "");
  for (const word of words) {
    if (word && word.length > 2) out = out.split(word).join("<project>");
  }
  return out
    .replace(/\/home\/[A-Za-z0-9._-]+/g, "/home/user")
    .replace(/https?:\/\/[^\s>"'`)\]]+/g, "<url>")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<email>")
    .replace(/(?:[A-Za-z0-9._-]+\/){2,}[A-Za-z0-9._-]+/g, "<path>")
    .replace(/[0-9a-f]{12,}/gi, "<id>")
    .replace(/\s+/g, " ").trim();
}

function projectWords(file) {
  const folder = basename(join(file, ".."));
  const match = /^--home-[^-]+-lab-(.+?)--$/.exec(folder);
  return match ? [match[1], match[1].replace(/-/g, " ")] : [];
}

function systemToolNames(message) {
  const section = String(message?.sections?.tools ?? "");
  const names = [];
  for (const match of section.matchAll(/^\s*-\s*([A-Za-z0-9_.-]+)\s*:/gm)) names.push(match[1]);
  if (!names.length && Array.isArray(message?.toolsAdded)) {
    for (const tool of message.toolsAdded) if (tool && typeof tool.name === "string") names.push(tool.name);
  }
  return names;
}

const options = argsOf(process.argv.slice(2));
const files = sessionFiles(options.sessionsDir);
const tripsCount = new Map();
const blockingCount = new Map();
const examples = new Map();
const askMid = { fires: 0, examples: [] };
const askEnd = { fires: 0, examples: [] };
let turns = 0;
let mainTurns = 0;

function pushExample(list, item) {
  if (list.length < options.examples) list.push(item);
}

for (const file of files) {
  const childSession = /_wf-/.test(basename(file));
  const words = projectWords(file);
  const session = createHash("sha1").update(file).digest("hex").slice(0, 8);
  let lines;
  try { lines = readFileSync(file, "utf8").split("\n"); } catch { continue; }
  const calls = new Map();
  let evidence = [];
  let incoming = "";
  let turnIndex = 0;
  let webTool = false;
  let callCount = 0;
  let midFired = false;
  let endFired = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record.type !== "message" || !record.message) continue;
    const message = record.message;
    if (message.role === "system") {
      const section = message?.sections?.tools;
      if (typeof section === "string" || Array.isArray(message?.toolsAdded) || Array.isArray(message?.toolsRemoved)) {
        webTool = hasWebSearchTool(systemToolNames(message));
      }
      continue;
    }
    if (message.role === "user") {
      incoming = textOf(message.content) || String(message.content || "");
      evidence = [];
      callCount = 0;
      midFired = false;
      endFired = false;
      continue;
    }
    if (message.role === "assistant") {
      const parts = Array.isArray(message.content) ? message.content : [];
      const toolCalls = parts.filter((part) => part && part.type === "toolCall");
      for (const call of toolCalls) {
        if (call.id) calls.set(call.id, { name: call.name || "", args: call.arguments ?? {} });
      }
      const reply = textOf(message.content);
      if (!reply.trim() || toolCalls.length) continue;
      turnIndex += 1;
      turns += 1;
      if (!childSession) mainTurns += 1;
      const hearing = evidenceHearing(evidence);
      const claim = claimTrips({
        reply, evidence, hearing, incoming,
        running: 0,
      });
      for (const trip of claim.trips) {
        tripsCount.set(trip, (tripsCount.get(trip) || 0) + 1);
        if (!examples.has(trip)) examples.set(trip, []);
        const list = examples.get(trip);
        pushExample(list, {
          session, turn: turnIndex, trip,
          blocker: scrub(claim.stuck || "", words),
          reply: scrub(reply, words).slice(0, 160),
        });
      }
      for (const hit of gateTrips(claim.trips)) {
        blockingCount.set(hit.kind, (blockingCount.get(hit.kind) || 0) + 1);
      }
      if (!childSession && !midFired && !endFired && webTool && !hasLimitText(incoming) &&
          asksForCause(incoming) && scopeFromAsk(incoming) === "outside" &&
          !hasOwnRefusal(evidence) && evidenceHearingForScope(evidence, "outside") === 0) {
        endFired = true;
        askEnd.fires += 1;
        pushExample(askEnd.examples, {
          session, turn: turnIndex, form: "ask-end",
          calls: callCount,
          ask: scrub(incoming, words).slice(0, 160),
          reply: scrub(reply, words).slice(0, 120),
        });
      }
      continue;
    }
    if (message.role === "toolResult") {
      const call = calls.get(message.toolCallId) || {};
      const name = message.toolName || call.name || "";
      const output = {
        content: Array.isArray(message.content) ? message.content : [],
        details: message.details,
        isError: message.isError === true,
      };
      const row = {
        name,
        status: message.isError ? "error" : "completed",
        isError: message.isError === true,
        input: call.args ?? {},
        output,
      };
      evidence.push(row);
      callCount += 1;
      if (/agent-say show/.test(String(call.args?.command || ""))) {
        incoming += "\n" + textOf(message.content);
      }
      if (!childSession && !midFired && !endFired && callCount >= 25 && webTool && !hasLimitText(incoming) &&
          asksForCause(incoming) && scopeFromAsk(incoming) === "outside" &&
          !hasOwnRefusal(evidence) && evidenceHearingForScope(evidence, "outside") === 0) {
        midFired = true;
        askMid.fires += 1;
        pushExample(askMid.examples, {
          session, turn: turnIndex + 1, form: "ask-mid",
          calls: callCount,
          ask: scrub(incoming, words).slice(0, 160),
        });
      }
    }
  }
}

const rateOf = (n, denom = turns) => denom ? Number((100 * n / denom).toFixed(2)) : 0;
const rate = (n, denom = turns) => denom ? (100 * n / denom).toFixed(2) + "%" : "0.00%";
const report = {
  sessions: files.length,
  turns,
  mainTurns,
  trips: Object.fromEntries(Array.from(tripsCount.entries()).sort()
    .map(([trip, count]) => [trip, { fires: count, turns, rate: rateOf(count) }])),
  blocking: Object.fromEntries(Array.from(blockingCount.entries()).sort()
    .map(([trip, count]) => [trip, { fires: count, turns, rate: rateOf(count) }])),
  askMid: { fires: askMid.fires, turns: mainTurns, rate: rateOf(askMid.fires, mainTurns), examples: askMid.examples },
  askEnd: { fires: askEnd.fires, turns: mainTurns, rate: rateOf(askEnd.fires, mainTurns), examples: askEnd.examples },
  examples: Array.from(examples.entries()).sort()
    .flatMap(([trip, list]) => list.map((example) => ({ ...example, trip }))),
};
if (options.json) {
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} else {
  console.log("sessions: " + report.sessions + "  turns: " + report.turns +
    "  main turns: " + report.mainTurns);
  console.log("trip fires (all claim trips; blocking trips marked *):");
  const allTrips = Array.from(new Set([...Object.keys(TRIP_SENSE),
    ...Object.keys(report.trips), ...Object.keys(report.blocking)])).sort();
  for (const trip of allTrips) {
    const entry = report.trips[trip] || { fires: 0, rate: 0 };
    const blocking = JURY_ONLY_TRIPS.indexOf(trip) === -1 && TRIP_SENSE[trip];
    console.log("  " + (blocking ? "* " : "  ") + trip.padEnd(12) +
      String(entry.fires).padStart(5) + "  " + rate(entry.fires));
  }
  const blockingFires = Array.from(blockingCount.values()).reduce((a, b) => a + b, 0);
  console.log("blocking-trip turns (sum of blocking trip fires): " + blockingFires + "  " + rate(blockingFires));
  console.log("W4 ask-cause widening (main sessions, " + mainTurns + " turns):");
  console.log("  ask-mid      " + String(askMid.fires).padStart(5) + "  " + rate(askMid.fires, mainTurns));
  console.log("  ask-end      " + String(askEnd.fires).padStart(5) + "  " + rate(askEnd.fires, mainTurns));
  if (report.examples.length) {
    console.log("sanitized examples:");
    for (const example of report.examples) {
      console.log("  [" + example.session + " #" + example.turn + " " + example.trip + "] " +
        (example.blocker ? JSON.stringify(example.blocker) + " :: " : "") + example.reply);
    }
  }
  for (const [form, group] of [["ask-mid", askMid], ["ask-end", askEnd]]) {
    if (!group.examples.length) continue;
    console.log("sanitized " + form + " examples:");
    for (const example of group.examples) {
      console.log("  [" + example.session + " #" + example.turn + " calls=" + example.calls + "] " +
        JSON.stringify(example.ask) + (example.reply ? " :: " + example.reply : ""));
    }
  }
}
