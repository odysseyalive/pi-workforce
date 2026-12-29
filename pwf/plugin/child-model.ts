/** A child runs on exactly the login and model it was started for, or sends nothing.
 *
 * Pi takes --model for a search pattern, and a child starts without the user's other extensions: a
 * login or model that one of them adds is not there, and Pi would take the nearest one that is, on
 * whatever login has it. So the child looks at what Pi found before its first request, and stops.
 */
import { writeSync } from "node:fs";
import { visible } from "./hooks.ts";

const WANTED_ENV = "PI_WORKFORCE_MODEL";
const OTHER_MODEL = "WORKFORCE_OTHER_MODEL ";

/** The arguments that name `login/id` as closely as Pi can take it. */
export function childModelArgs(model: string): string[] {
  const slash = model.indexOf("/");
  return [...(slash > 0 ? ["--provider", model.slice(0, slash)] : []), "--model", model];
}

export function childModelEnv(model: string): Record<string, string> {
  return { [WANTED_ENV]: model };
}

/** In the child: end before anything is sent when Pi found another model. */
export function registerChildModelCheck(pi: any): void {
  const wanted = process.env[WANTED_ENV];
  delete process.env[WANTED_ENV]; // it is not about a Pi that this child starts itself
  if (!wanted) return;
  pi.on("session_start", (_event: any, ctx: any) => {
    const found = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    if (found === wanted) return;
    writeSync(2, `\n${OTHER_MODEL}${JSON.stringify(found)}\n`);
    process.exit(1);
  });
}

/** Why a child did not start on its model, from what it left on stderr. */
export function childModelRefusal(agent: string, model: string, stderr: string): string | undefined {
  const other = stderr.split("\n").find((line) => line.startsWith(OTHER_MODEL));
  if (!other && !/^Error: Unknown provider "/m.test(stderr)) return undefined;
  const found = other ? JSON.parse(other.slice(OTHER_MODEL.length)) : "";
  const name = (word: string): string => /^[\w./:@+-]+$/.test(word) ? word : visible(JSON.stringify(word));
  return `${notStarted(agent)} an agent's own Pi has no ${name(model)}` +
    (found ? `, and would have used ${name(found)} instead. ` : ". ") +
    "Agents start without your other extensions, so a login or model that comes from one is not there for them. " +
    "Choose another model: /model for your session, /model-mode for the agents.";
}

/** How the text begins that needs no other way out added to it. */
export function notStarted(agent: string): string {
  return `Agent ${agent} did not start, and nothing was sent:`;
}
