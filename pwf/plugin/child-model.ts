/** A child runs on exactly the login and model it was started for, or sends nothing.
 *
 * Pi takes --model for a search pattern, and a child starts without the other extensions of the
 * session, but for the one that brings its login (login-extension.ts): a login or model that is not
 * there would be the nearest one that is, on whatever login has it. So the child looks at what Pi
 * found before its first request, and stops.
 */
import { writeSync } from "node:fs";
import { visible } from "./hooks.ts";

const WANTED_ENV = "PI_WORKFORCE_MODEL";
const OTHER_MODEL = "WORKFORCE_OTHER_MODEL ";

/** The login of `login/id` and the id. Both can hold a slash, so the login says where it ends. */
export function loginAndId(model: string, login = model.slice(0, Math.max(0, model.indexOf("/")))): [string, string] {
  return [login, login ? model.slice(login.length + 1) : model];
}

/** The arguments that name `login/id` as closely as Pi can take it. */
export function childModelArgs(model: string, login?: string): string[] {
  const [provider] = loginAndId(model, login);
  return [...(provider ? ["--provider", provider] : []), "--model", model];
}

export function childModelEnv(model: string, login?: string): Record<string, string> {
  return { [WANTED_ENV]: JSON.stringify(loginAndId(model, login)) };
}

/** In the child: end before anything is sent when Pi found another model. */
export function registerChildModelCheck(pi: any): void {
  const wanted = process.env[WANTED_ENV];
  delete process.env[WANTED_ENV]; // it is not about a Pi that this child starts itself
  if (!wanted) return;
  pi.on("session_start", (_event: any, ctx: any) => {
    const found = JSON.stringify(ctx.model ? [ctx.model.provider, ctx.model.id] : []);
    if (found === wanted) return;
    writeSync(2, `\n${OTHER_MODEL}${found}\n`);
    process.exit(1);
  });
}

/** Why a child did not start on its model, from what it left on stderr. */
export function childModelRefusal(agent: string, model: string, stderr: string, login?: string): string | undefined {
  const other = stderr.split("\n").find((line) => line.startsWith(OTHER_MODEL));
  if (!other && !/^Error: Unknown provider "/m.test(stderr)) return undefined;
  const [provider, id]: string[] = other ? JSON.parse(other.slice(OTHER_MODEL.length)) : [];
  const [wantedLogin] = loginAndId(model, login);
  const found = provider ? `${shown(`${provider}/${id}`)}${`${provider}/${id}` === model ? ` through the login ${shown(provider)}, not ${shown(wantedLogin)},` : ""}` : "";
  if (found && `${provider}/${id}`.toLowerCase() === model.toLowerCase() && `${provider}/${id}` !== model) {
    return `${notStarted(agent)} there are two names that differ only in capitals, ${shown(model)} and ${found}, and Pi takes the second for the first. ${OTHER_WAYS}`;
  }
  return `${notStarted(agent)} an agent's own Pi has no ${shown(model)}` +
    (found ? `, and would have used ${found} instead. ` : ". ") +
    `Agents start without the other extensions of your session, so what one of them adds is not there for them. ${OTHER_WAYS}`;
}

/** The same for a login that no agent can have, before anything is started (login-extension.ts). */
export function childLoginRefusal(agent: string, model: string, reason: string): string {
  return `${notStarted(agent)} no agent can use the login of ${shown(model)}: ${reason}. ${OTHER_WAYS}`;
}

function shown(model: string): string {
  return /^[\w./:@+-]+$/.test(model) ? model : visible(JSON.stringify(model));
}

const OTHER_WAYS = "Choose another model: /model for your session, /model-mode for the agents.";

/** How the text begins that needs no other way out added to it. */
export function notStarted(agent: string): string {
  return `Agent ${agent} did not start, and nothing was sent:`;
}
