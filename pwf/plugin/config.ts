/** Where Workforce files are: the Pi agent folder with the user's own, and this plugin's programs and data. */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

/** The variable is read as Pi 1.12.0 reads it, and as agent_dir() in pwf/audit does for the programs:
 * `~` and `~/...` are in the home folder, a file:// address is its path. */
export function agentDir(): string {
  const configured = process.env[AGENT_DIR_VARIABLE];
  const home = process.env.HOME || homedir();
  if (!configured) return join(home, ".pi", "agent");
  if (configured === "~") return home;
  if (configured.startsWith("~/")) return join(home, configured.slice(2));
  return configured.startsWith("file://") ? fileURLToPath(configured) : configured;
}

const PLUGIN = realpathSync(dirname(fileURLToPath(import.meta.url)));
// A checkout has the plugin in pwf/plugin, an install in extensions/workforce beside workforce/.
export const CHECKOUT = basename(PLUGIN) === "plugin" && existsSync(join(dirname(PLUGIN), "commands"));
const INSTALL = isPersonalInstall() ? agentDir() : join(PLUGIN, "..", "..");
const OWN = CHECKOUT ? dirname(PLUGIN) : join(INSTALL, "workforce");
const PROMPTS = CHECKOUT ? join(OWN, "commands") : join(INSTALL, "prompts");

/** Whether this is the plugin of the user's agent folder. Pi names a module by its real path, so
 * behind a linked extensions folder the rest of the install does not lie beside it. */
function isPersonalInstall(): boolean {
  try {
    return realpathSync(join(agentDir(), "extensions", "workforce", "config.ts")) === realpathSync(fileURLToPath(import.meta.url)) &&
      existsSync(join(agentDir(), "workforce", "data"));
  } catch { return false; }
}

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

/** A prompt file of the plugin with the user's text in it. Pi expands these by itself, but not when
 * an extension command has the same name. */
export function ownPrompt(name: string, text: string): string {
  const body = readFileSync(join(PROMPTS, `${name}.md`), "utf8").replace(/^---\r?\n[\s\S]*?\n---\r?\n/, "").trim();
  const filled = body.replace(/\$ARGUMENTS|\$@/g, () => text);
  return filled === body ? `${body}\n\n${text}` : filled;
}
