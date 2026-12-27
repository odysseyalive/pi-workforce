/** Read-only nested juror with deterministic seating and a three-verdict cap. */
import { join } from "node:path";
import type { IssueRecord } from "./issues.ts";
import { discoverAgents } from "./agents.ts";
import { appendOwnedJsonl, paths, safeId, utcNow, withStateLock } from "./state.ts";
import { runChild } from "./subagent.ts";
import { parseVerdict, shouldSeat, type Verdict } from "./verdict.ts";

export async function runJury(cwd: string, sessionId: string, issue: IssueRecord, ask: string, reply: string,
  toolRecord: string, afterGate: boolean, model: string, thinking: string): Promise<Verdict | undefined> {
  if (!shouldSeat(issue, afterGate)) return undefined;
  const juror = discoverAgents(cwd).find((agent) => agent.name === "juror");
  if (!juror) return { ok: "abstain", reason: "juror handbook unavailable", notes: "" };
  let verdict: Verdict = { ok: "abstain", reason: "juror did not run", notes: "" };
  for (let round = 1; round <= 3; round += 1) {
    const child = await runChild({ cwd, agentDir: process.env.PI_CODING_AGENT_DIR!,
      sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR, model, thinking, agent: juror,
      prompt: `P2_JUROR round=${round}\nASK:\n${ask}\nREPLY:\n${reply}\nTOOL RECORD:\n${toolRecord}` });
    verdict = child.finalText ? (parseVerdict(child.finalText) ?? {
      ok: "abstain", reason: "invalid juror output", notes: child.finalText.slice(0, 500),
    }) : { ok: "abstain", reason: child.error ?? "juror unavailable", notes: "" };
    const record = { version: 1, timestamp: utcNow(), issue: issue.id, round,
      childSession: child.childSessionId, childStatus: child.status, ...verdict };
    const target = join(paths(cwd).jury, `${safeId(sessionId)}.${safeId(issue.id)}.jsonl`);
    withStateLock(cwd, () => appendOwnedJsonl(cwd, target, record, "pwf/plugin/jury.ts:runJury"));
    if (verdict.ok !== "no") break;
  }
  return verdict;
}
