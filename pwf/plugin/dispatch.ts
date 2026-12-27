/** Role-routing dispatch guard for subagent calls. */
import { canSpawn, discoverAgents } from "./agents.ts";

export function dispatchBlockReason(cwd: string, toolName: string, input: unknown,
  depth: number, currentAgent: string | undefined): string | undefined {
  if (toolName !== "subagent") return undefined;
  const target = String((input as any)?.agent ?? "");
  const agents = discoverAgents(cwd);
  if (!agents.some((agent) => agent.name === target)) return `unknown agent role: ${target || "(missing)"}`;
  const current = depth > 0 ? agents.find((agent) => agent.name === currentAgent) : undefined;
  if (!canSpawn(depth, current)) return `agent ${currentAgent ?? "main"} at depth ${depth} cannot dispatch`;
  return undefined;
}
