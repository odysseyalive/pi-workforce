/** Where Workforce files are: the Pi agent folder with the user's own, and this plugin's programs and data. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

export function agentDir(): string {
  const configured = process.env[AGENT_DIR_VARIABLE];
  if (configured) return configured;
  const home = process.env.HOME || homedir();
  return join(home, ".pi", "agent");
}

const PLUGIN = dirname(fileURLToPath(import.meta.url));
// A checkout has the plugin in pwf/plugin, an install in extensions/workforce beside workforce/.
const OWN = basename(PLUGIN) === "plugin" ? dirname(PLUGIN) : join(PLUGIN, "..", "..", "workforce");

/** A program or data file of the plugin itself. It comes from the install that is running and from
 * nowhere else: a cloned project can bring a .pi/workforce/bin of its own, and nobody approved that. */
export function ownPath(...parts: string[]): string {
  return join(OWN, ...parts);
}

/** The same for a program to run; undefined when this install lacks it. */
export function ownProgram(name: string): string | undefined {
  const path = ownPath("bin", name);
  return existsSync(path) ? path : undefined;
}
