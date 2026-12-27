/** Pluggable peer-envelope parsing and display, ported from opencode-workforce asks.js. */
export interface PeerEnvelope {
  from: string;
  depth?: string;
  re?: string;
  body: string;
}

export interface PeerInfo {
  from: string;
  re?: string;
}

export function peerFrom(text: string): PeerInfo | undefined {
  const line = /^\s*\[agent-msg\s+from=([^\s\]]+)([^\]]*)\]/i.exec(String(text || ""));
  if (!line) return undefined;
  const re = /(?:^|\s)re=([0-9a-f]{8}\/i[0-9]{1,4})(?:\s|$)/i.exec(line[2] || "");
  const out: PeerInfo = { from: line[1] };
  if (re) out.re = re[1].toLowerCase();
  return out;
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
  const body = raw.replace(/^\s*\[agent-msg\b[^\]]*\]\s*/i, "")
    .replace(/[^.!?\n]*\bagent-say (?!show\b)(?:[^\s"]+ ){1,4}"(?:<|&lt;)[^"]{1,40}"\s*/, "").trim();
  const pointer = /\bagent-say show ([0-9]+-[0-9]+)\b/.exec(body);
  return pointer && body.length < 160
    ? "Message from " + peer.from + ", not read yet (agent-say show " + pointer[1] + ")"
    : "From " + peer.from + ": " + body;
}

export interface OrderRow {
  ask?: string;
  fallback?: boolean;
  [key: string]: unknown;
}
export interface OrderIssue { id: string; items?: OrderRow[]; fallback?: boolean; [key: string]: unknown }
export interface OrderLedger { issues?: OrderIssue[] }

export function orderRows(prompt: string, ledger: OrderLedger): { issue: string; items: string[] | null } | null {
  const line = /^Issue:[ \t]*(i[0-9]{1,9})(?:[ \t]+items?[ \t]+([0-9][0-9, \t]*(?:and[ \t]+[0-9]+)?))?[ \t]*$/im.exec(String(prompt || ""));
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
