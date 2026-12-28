/** Resolve the Pi agent config root for user-level Workforce helper and data files. */
import { homedir } from "node:os";
import { join } from "node:path";

export const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

export function agentDir(): string {
  const configured = process.env[AGENT_DIR_VARIABLE];
  if (configured) return configured;
  const home = process.env.HOME || homedir();
  return join(home, ".pi", "agent");
}
