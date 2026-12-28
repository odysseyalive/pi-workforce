/** Pluggable peer-envelope parsing and display, ported from opencode-workforce asks.js. */
import { commandInvocations } from "./heavy.ts";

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

/** The shown mailbox body for one id; tolerates a raw body when no mailbox header is present. */
export function shownPeerBody(output: string, id: string): { from?: string; body: string } | undefined {
  const entries = parseAgentSayShow(output);
  const match = entries.find((entry) => entry.id === id);
  if (match) return { ...(match.from ? { from: match.from } : {}), body: match.body };
  if (entries.length) return undefined;
  const raw = String(output || "").trim();
  if (!raw || /^agent-say:/i.test(raw)) return undefined;
  return { body: raw };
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

export function orderRows(prompt: string, ledger: OrderLedger): { issue: string; items: string[] | null } | null {
  const line = ISSUE_ORDER_LINE_RE.exec(String(prompt || ""));
  if (!line) return null;
  const issue = (ledger?.issues ?? []).find((row) => row && row.id === line[1]);
  if (!issue) return null;
  const open = (issue.items ?? []).filter((item) => item && !item.fallback && !item["channel"] &&
    !["done", "complete", "completed", "closed", "fixed", "shipped", "answered", "dropped",
      "withdrawn", "cancelled", "canceled", "n/a", "not needed", "superseded"]
      .includes(String(item.status || "").trim().toLowerCase().replace(/\.+$/, "")));
  if (!line[2]) return { issue: issue.id, items: null };
  const numbered = line[2].match(/[0-9]+/g) ?? [];
  const items = numbered.map((n) => open[Number(n) - 1])
    .filter(Boolean)
    .map((item) => String(item!.ask || "").slice(0, 200));
  return { issue: issue.id, items };
}
