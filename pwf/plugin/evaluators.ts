/** Deterministic evaluator and e2e-proof-mcp browser-proof helpers. */
export interface EvaluatorResult {
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
}

export function evaluateEvidence(required: string[], counts: Record<string, { successes: number }>): EvaluatorResult {
  const checks = required.map((sense) => ({
    name: `channel:${sense}`,
    ok: (counts?.[sense]?.successes ?? 0) > 0,
    detail: `${counts?.[sense]?.successes ?? 0} successful call(s)`,
  }));
  return { ok: checks.every((check) => check.ok), checks };
}

export function isBrowserProofTool(toolName: string): boolean {
  return /^mcp__e2e_proof_mcp__/.test(toolName) || /^e2e[_-]proof/.test(toolName);
}

export function evaluateBrowserProof(toolNames: string[]): EvaluatorResult {
  const hasFetch = toolNames.some((name) => isBrowserProofTool(name) && /web_fetch|browser_|browser$/.test(name));
  return {
    ok: hasFetch,
    checks: [{ name: "e2e-proof-mcp browser/fetch proof", ok: hasFetch,
      detail: hasFetch ? "proof tool observed" : "UNAVAILABLE: no e2e-proof-mcp proof tool observed" }],
  };
}
