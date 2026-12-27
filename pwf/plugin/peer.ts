/** Pluggable peer-envelope parsing; envelopes arrive as ordinary user text. */
export interface PeerEnvelope {
  from: string;
  depth?: string;
  body: string;
}

export function parsePeerEnvelope(text: string): PeerEnvelope | undefined {
  const match = /^\[agent-msg\s+from=([^\s\]]+)(?:\s+depth=([^\]\s]+))?[^\]]*\]\s*([\s\S]+)$/.exec(text.trim());
  if (!match) return undefined;
  const body = match[3].trim();
  if (!body) return undefined;
  return { from: match[1], depth: match[2], body };
}
