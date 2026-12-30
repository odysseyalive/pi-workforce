/** Pluggable peer-envelope parsing and display, ported from opencode-workforce asks.js. */
import { isUserHeld, itemDone, numberedRows, openFallbackRows } from "./checklist.ts";
import { commandInvocations } from "./heavy.ts";
import { shortRowText } from "./short-text.ts";

export interface PeerEnvelope {
  from: string;
  depth?: string;
  re?: string;
  body: string;
}

export interface PeerInfo {
  from: string;
  re?: string;
  show?: string;
}

export interface ShownMailboxMessage {
  id: string;
  from?: string;
  to?: string;
  body: string;
}

const PEER_SHOW_ID = /^[0-9]+-[0-9]+$/;
const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);

function peerHeader(text: string): { from: string; re?: string } | undefined {
  const line = /^\s*\[agent-msg\s+from=([^\s\]]+)([^\]]*)\]/i.exec(String(text || ""));
  if (!line) return undefined;
  const re = /(?:^|\s)re=([0-9a-f]{8}\/i[0-9]{1,4})(?:\s|$)/i.exec(line[2] || "");
  const out: PeerInfo = { from: line[1] };
  if (re) out.re = re[1].toLowerCase();
  return out;
}

function peerBody(raw: string): string {
  return raw.replace(/^\s*\[agent-msg\b[^\]]*\]\s*/i, "")
    .replace(/[^.!?\n]*\bagent-say (?!show\b)(?:[^\s"]+ ){1,4}"(?:<|&lt;)[^"]{1,40}"\s*/, "").trim();
}

function pointerInBody(body: string): string | undefined {
  const pointer = /\bagent-say show ([0-9]+-[0-9]+)\b/.exec(body);
  return pointer && body.length < 160 ? pointer[1] : undefined;
}

export function peerFrom(text: string): PeerInfo | undefined {
  const raw = String(text || "");
  const header = peerHeader(raw);
  if (!header) return undefined;
  const out: PeerInfo = { from: header.from };
  if (header.re) out.re = header.re;
  const show = pointerInBody(peerBody(raw));
  if (show) out.show = show;
  return out;
}

/** The show id a pointer peer message asks the agent to read, if it is a pointer notice. */
export function peerShowId(text: string): string | undefined {
  return peerFrom(text)?.show;
}

export function parsePeerEnvelope(text: string): PeerEnvelope | undefined {
  const match = /^\[agent-msg\s+from=([^\s\]]+)(?:\s+depth=([^\]\s]+))?[^\]]*\]\s*([\s\S]+)$/.exec(String(text || "").trim());
  if (!match) return undefined;
  const body = match[3].trim();
  if (!body) return undefined;
  const peer = peerFrom(text);
  const out: PeerEnvelope = { from: match[1], body };
  if (match[2]) out.depth = match[2];
  if (peer?.re) out.re = peer.re;
  return out;
}

/** The words a peer said, without the transport's own header and reply instruction. */
export function peerWords(text: string): string {
  const raw = String(text || "");
  const peer = peerFrom(raw);
  if (!peer) return raw;
  return peer.show
    ? "Message from " + peer.from + ", not read yet (agent-say show " + peer.show + ")"
    : "From " + peer.from + ": " + peerBody(raw);
}

/** Render a mailbox message read with `agent-say show` as the peer's ask row words. */
export function peerShownWords(from: string, body: string): string {
  return "From " + from + ": " + String(body || "").trim();
}

/** Parse `agent-say show <id>` output: `## [<from> -> <to> ...] #<id>` followed by the message body. */
export function parseAgentSayShow(output: string): ShownMailboxMessage[] {
  const entries: ShownMailboxMessage[] = [];
  let current: { id?: string; from?: string; to?: string; lines: string[] } | undefined;
  const flush = () => {
    if (!current || !current.id) { current = undefined; return; }
    const body = current.lines.join("\n").trim();
    if (body) {
      entries.push({ id: current.id, ...(current.from ? { from: current.from } : {}),
        ...(current.to ? { to: current.to } : {}), body });
    }
    current = undefined;
  };
  const lines = String(output || "").replace(/\r\n?/g, "\n").split("\n");
  for (const line of lines) {
    if (line.startsWith("## ")) {
      const match = /^##\s+\[([^\s\]]+)\s+->\s+([^\s\]]+)[^\]]*\]\s+#([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line);
      flush();
      if (match) current = { id: match[3], from: match[1], to: match[2], lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  flush();
  return entries;
}

/** The shown mailbox body for one id. Without its mailbox header the output is some other text, as
 * when the message went into a file. */
export function shownPeerBody(output: string, id: string): { from?: string; body: string } | undefined {
  const match = parseAgentSayShow(output).find((entry) => entry.id === id);
  return match && { ...(match.from ? { from: match.from } : {}), body: match.body };
}

function shellCodeArgument(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return undefined;
    if (arg === "-o" || arg === "+o" || arg === "--rcfile") { i++; continue; }
    if (arg.startsWith("-") || arg.startsWith("+")) {
      if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return args[i + 1];
      continue;
    }
    return undefined;
  }
  return undefined;
}

/** Show ids invoked by actual command-position `agent-say show <id>` calls in a shell command. */
export function agentSayShowIds(command: string): string[] {
  const ids: string[] = [];
  const visit = (text: string, depth: number) => {
    if (!text || depth > 3) return;
    for (const invocation of commandInvocations(text)) {
      if (SHELL_INTERPRETERS.has(invocation.name)) {
        const code = shellCodeArgument(invocation.args);
        if (code !== undefined) visit(code, depth + 1);
        continue;
      }
      if (invocation.name !== "agent-say") continue;
      const id = invocation.args[0] === "show" ? invocation.args[1] : undefined;
      if (id && PEER_SHOW_ID.test(id)) ids.push(id);
    }
  };
  visit(String(command || ""), 0);
  return [...new Set(ids)];
}

export interface OrderRow {
  ask?: string;
  fallback?: boolean;
  [key: string]: unknown;
}
export interface OrderIssue { id: string; items?: OrderRow[]; fallback?: boolean; [key: string]: unknown }
export interface OrderLedger { issues?: OrderIssue[] }

/** Shared Issue order line: accepts trailing `.` or `;` and spaces; captures issue id and item numbers. */
export const ISSUE_ORDER_LINE_RE =
  /^Issue:[ \t]*(i[0-9]{1,9})(?:[ \t]+items?[ \t]+([0-9][0-9, \t]*(?:and[ \t]+[0-9]+)?))?[ \t]*[.;]?[ \t]*$/im;

/** A line of nothing but the words and numbers of an order that is not written as one, such as
 * "Issue: i1 items 1-9" or "Issue i1 (items 2)". It is no order, but the answer names it. */
const NEAR_ORDER_LINE_RE = new RegExp("^(?=.*\\b(?:i[0-9]+|items?|rows?)\\b)[ \\t*_`-]*Issue[^\\w\\n]+i?[0-9]+" +
  "(?:[^\\w\\n]+(?:items?|rows?|and|to|all|one|two|three|four|five|[0-9]+))*[^\\w\\n]*$", "gim");

/** The text with the lines of its fenced blocks blanked, every other character at its place. A fence that
 * is never closed is none, nor is one round the whole text. */
function outsideFences(text: string): string {
  const lines = text.split("\n");
  const out = lines.slice();
  let from = -1;
  let fence = "";
  let blocks = 0;
  for (const [index, line] of lines.entries()) {
    const mark = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""));
    if (!mark) continue;
    if (!fence) {
      if (mark[1][0] === "`" && mark[2].includes("`")) continue;
      fence = mark[1];
      from = index;
    } else if (mark[1].startsWith(fence) && !mark[2].trim()) {
      for (let at = from; at <= index; at += 1) out[at] = " ".repeat(lines[at].length);
      fence = "";
      blocks += 1;
    }
  }
  return blocks === 1 && !out.some((line) => line.trim()) ? text : out.join("\n");
}

/** The first order line of a prompt that does not stand in a fenced block. */
export function orderLine(prompt: string): RegExpExecArray | null {
  return ISSUE_ORDER_LINE_RE.exec(outsideFences(String(prompt || "")));
}

const orderNumbers = (line: RegExpExecArray | null): number[] =>
  [...new Set((line?.[2]?.match(/[0-9]+/g) ?? []).map(Number))];

/** A row as an "Issue:" line calls it, with its name. The name cannot pose as another entry or as a tag. */
export const numberedName = (issue: string, number: number | undefined, row: any): string =>
  `${issue}${number ? ` ${number}` : ""} = ` +
    shortRowText(row.short, row.ask).replace(/;/g, ",").replace(/=/g, ":").replace(/</g, "(");

const listed = (issue: string, rows: Array<{ number: number; row: any }>): string => {
  const more = rows.length - 5;
  return rows.slice(0, 5).map(({ number, row }) => numberedName(issue, number, row)).join("; ") +
    (more > 0 ? `; and ${more} more` : "");
};

/** What is wrong with the order line of a prompt, in words; "" when it names rows that are open. */
export function missingFromOrder(prompt: string, ledger: OrderLedger): string {
  const line = orderLine(prompt);
  if (!line) return "";
  const issue = (ledger?.issues ?? []).find((row) => row && row.id === line[1]);
  if (!issue) return `this session has no issue ${line[1]}`;
  const rows = numberedRows(issue);
  const named = orderNumbers(line);
  const plural = (numbers: number[]) => `row${numbers.length === 1 ? "" : "s"} ${numbers.join(", ")}`;
  const missing = named.filter((n) => !rows[n - 1]);
  const closed = named.filter((n) => rows[n - 1] && itemDone(rows[n - 1]));
  if (!missing.length && !closed.length) return "";
  const open = rows.map((row, index) => ({ number: index + 1, row })).filter(({ row }) => !itemDone(row) && !isUserHeld(row));
  return [missing.length ? `issue ${issue.id} has no ${plural(missing)}` : "",
    closed.length ? `${plural(closed)} of issue ${issue.id} ${closed.length === 1 ? "is" : "are"} closed` : ""]
    .filter(Boolean).join(" and ") + " (" + (open.length ? `open: ${listed(issue.id, open)}`
      : openFallbackRows(issue, { includeAgents: true }).length
        ? `only its unsplit request is open: "Issue: ${issue.id}" without items names it` : "it has no open rows") + ")";
}

/** The lines of a prompt that look like orders and do not count, in words. They stop nothing. */
function idleOrderLines(prompt: string): string[] {
  const text = outsideFences(String(prompt || ""));
  const near = [...text.matchAll(NEAR_ORDER_LINE_RE)].find(([line]) => !ISSUE_ORDER_LINE_RE.test(line));
  const lines = [...text.matchAll(new RegExp(ISSUE_ORDER_LINE_RE, "gim"))];
  return [
    ...(near ? [`the line "${near[0].trim().slice(0, 80)}" cannot be read (write it like "Issue: i1 items 2, 3", with every number)`] : []),
    ...(new Set(lines.map((line) => [line[1], ...orderNumbers(line)].join())).size > 1
      ? [`only the first of ${lines.length} "Issue:" lines counts`] : []),
  ];
}

export function orderRows(prompt: string, ledger: OrderLedger): { issue: string; items: string[] | null } | null {
  const line = orderLine(prompt);
  if (!line) return null;
  const issue = (ledger?.issues ?? []).find((row) => row && row.id === line[1]);
  if (!issue) return null;
  if (!line[2]) return { issue: issue.id, items: null };
  const rows = numberedRows(issue);
  const items = orderNumbers(line).map((n) => rows[n - 1])
    .filter((row) => row && !itemDone(row))
    .map((row) => String(row.ask).slice(0, 200));
  return { issue: issue.id, items: [...new Set(items)] };
}

/** For the answer to a call whose order line names row numbers, or is wrong: what is wrong, and the rows that
 * the agent holds, by name. A number that was counted in another way shows there. A row that waits for the
 * user is named as such: he told us to hold it. `held` is null for a continued agent whose prompt names no
 * rows. */
export function heldNote(prompt: string, ledger: OrderLedger, held: { issue: string; items: string[] | null } | null): string {
  const wrong = [...idleOrderLines(prompt), missingFromOrder(prompt, ledger)].filter(Boolean).join("; ");
  const line = orderLine(prompt);
  const named = orderNumbers(line);
  const issue = (ledger?.issues ?? []).find((row) => row && row.id === held?.issue);
  const numbers = numberedRows(issue);
  const waits = !line || !held ? [] : numbers.map((row, index) => ({ number: index + 1, row })).filter(({ row }) =>
    isUserHeld(row) && (!held.items || held.items.some((ask) => ask.slice(0, 200) === String(row.ask).slice(0, 200))));
  if (!wrong && !named.length && !waits.length) return "";
  const note = wrong && `Note: ${wrong}. `;
  if (!held) return `${note}It keeps the rows it had.`;
  const rows = (held.items ?? []).map((ask) => {
    const same = numbers.flatMap((row, index) =>
      String(row.ask).slice(0, 200) === ask.slice(0, 200) ? [{ number: index + 1, row }] : []);
    const open = same.filter(({ row }) => !itemDone(row));
    return open.find(({ number }) => named.includes(number)) ?? open[0] ?? same[0] ?? { number: 0, row: { ask } };
  });
  const holds = named.length || wrong ? `It holds ${rows.length ? listed(held.issue, rows) : "no row of the list"}.` : "";
  return [note + holds, waits.length ? `Waiting for the user, so no agent works on it before his go: ${listed(held.issue, waits)}.` : ""]
    .filter(Boolean).join(" ");
}
