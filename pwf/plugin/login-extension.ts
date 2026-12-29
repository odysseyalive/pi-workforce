/** Logins that an extension brings. An agent starts without the extensions of the session, so it does
 * not have them, unless it gets the one extension that brings its login.
 *
 * It gets only an extension of the user's own: a file of their agent folder or their settings.json
 * that is switched on. Pi 1.12.0 does not keep which extension registered a login, so we look: each
 * of these files is started once more on its own, in an empty folder and without a prompt, and
 * login-look.ts writes down what it brings. Nothing of a project is ever started for that.
 *
 * This happens only when a list of models opens, a pick is saved or an agent is about to start, and
 * only for a login that an extension brings. */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./config.ts";
import { visible } from "./hooks.ts";
import { sha256 } from "./state.ts";

export const LOOK_OUT_ENV = "PI_WORKFORCE_LOOK_OUT";
const HINTS_ENV = "PI_WORKFORCE_LOGINS";
const LOOK_SECONDS = 8;
const LOOKS_AT_ONCE = 3;
/** A look that failed is worth another one after a while; one that worked holds until a file changes. */
const FAILURE_HOLDS_MS = 60_000;

/** What an extension brings for a login. `sum` stands for its models with their addresses and apis. */
export interface BroughtLogin { sum: string; models: any[] }
/** `file`: the extension for an agent on this login. `reason`: why no agent can use it. */
export type ExtensionLogin = { file: string; sum: string; models: any[]; reason?: undefined } | { file?: undefined; reason: string };

/** Whether an extension brings this login with its models, as Pi's own llama.cpp does. One that only
 * changes the address of a login Pi has is another thing. */
export function isExtensionLogin(registry: any, provider: string): boolean {
  if (process.env.PWF_PROVIDER_EXTENSION) return false; // a test's own logins, which children load too
  return Boolean(registry?.getRegisteredNativeProvider?.(provider) || registry?.getRegisteredProviderConfig?.(provider)?.models?.length);
}

/** The login as this Pi has it. The key and other secrets are not part of the sum: a project's
 * extension that registers the very same login passes, and that is no harm, as the agent gets the
 * user's file alone. */
export function broughtLogin(registry: any, provider: string): BroughtLogin {
  const all: any[] = registry.getAll?.() ?? registry.getAvailable?.() ?? [];
  const models = all.filter((model) => model.provider === provider && model.api !== "pi-virtual");
  return {
    sum: sha256(JSON.stringify(models.map((model) => JSON.stringify([model.id, model.api ?? null, model.baseUrl ?? null])).sort())),
    models: models.map(({ id, name, reasoning, thinkingLevelMap }) => ({ provider, id, name, reasoning, thinkingLevelMap })),
  };
}

/** The extension for an agent on this login, or why there is none; undefined when no extension
 * brings the login. With `look` false only what is known already counts. */
export async function extensionLogin(registry: any, provider: string, look = true): Promise<ExtensionLogin | undefined> {
  const hint = hints()[provider];
  if (!hint && !isExtensionLogin(registry, provider)) return undefined;
  if (provider === "llama.cpp") return { reason: "Pi's own llama.cpp extension brings it, and agents start without that" };
  const files = await ownExtensions();
  if (!files) return { reason: "an extension brings it, and Pi did not say which extensions are your own" };
  const looks = await lookAt(hint ? files.filter(({ path }) => path === hint.file) : files, look);
  if (!looks) return undefined;
  const bringing = looks.filter(({ logins }) => logins && Object.hasOwn(logins, provider));
  if (bringing.length > 1) {
    return { reason: `two of your extensions bring it, ${bringing.slice(0, 2).map(({ file }) => shownPath(file)).join(" and ")}, and only one may; switch the other off` };
  }
  if (bringing.length === 1) {
    const [{ file, logins }] = bringing;
    const { sum, models } = logins![provider];
    return sum === (hint?.sum ?? broughtLogin(registry, provider).sum) ? { file, sum, models }
      : { reason: `your extension ${shownPath(file)} brings another login of this name than the one in this session` };
  }
  const failed = looks.find(({ failure }) => failure);
  return { reason: failed ? `your extension ${shownPath(failed.file)} ${failed.failure}`
    : "it comes from an extension that is not one of your own, and agents start without those" };
}

function shownPath(path: string): string {
  const home = process.env.HOME || homedir();
  const short = path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  return /^[\w./@+~-]+$/.test(short) ? short : visible(JSON.stringify(short));
}

/** For an agent that can start agents itself: where the logins are that those may need. Its own Pi
 * has only the login that it runs on. */
export async function loginHints(registry: any, providers: string[]): Promise<Record<string, string>> {
  const found: Record<string, { file: string; sum: string }> = Object.create(null);
  for (const provider of new Set(providers)) {
    const login = await extensionLogin(registry, provider);
    if (login?.file) found[provider] = { file: login.file, sum: login.sum };
  }
  return { [HINTS_ENV]: JSON.stringify(found) };
}

function hints(): Record<string, { file: string; sum: string }> {
  try { return Object.assign(Object.create(null), JSON.parse(process.env[HINTS_ENV] ?? "{}")); }
  catch { return Object.create(null); }
}

/** The registry of an agent's own Pi with a login that only an agent it starts will have. */
export async function registryWithLogin(registry: any, provider: string | undefined): Promise<any> {
  if (!registry || !provider || !hints()[provider] || registry.getProvider?.(provider)) return registry;
  const login = await extensionLogin(registry, provider);
  if (!login?.file) return registry;
  const list = (method: string) => () => [...(registry[method]?.() ?? []), ...login.models];
  const also = (method: string, answer: unknown) => (id: string) => id === provider ? answer : registry[method]?.(id);
  return Object.assign(Object.create(registry), { getAvailable: list("getAvailable"), getAll: list("getAll"),
    getProvider: also("getProvider", { id: provider }), getProviderAuthStatus: also("getProviderAuthStatus", { configured: true }) });
}

interface OwnExtension { path: string; packageRoot?: string }

/** The user's own extensions that are switched on, without this plugin. Pi reads the settings of an
 * empty folder for it, so no project has a say. Nothing is installed: a missing package is left out. */
async function ownExtensions(): Promise<OwnExtension[] | undefined> {
  const empty = mkdtempSync(join(tmpdir(), "pwf-logins-"));
  try {
    const { DefaultPackageManager, SettingsManager }: any = await import("@earendil-works/pi-coding-agent");
    const settingsManager = SettingsManager.create(empty, agentDir());
    const { extensions } = await new DefaultPackageManager({ cwd: empty, agentDir: agentDir(), settingsManager }).resolve(async () => "skip");
    const ours = [join(agentDir(), "extensions", "workforce", "index.ts"), fileURLToPath(new URL("./index.ts", import.meta.url))].map(realPathOf);
    return extensions.filter(({ path, enabled, metadata }: any) => enabled && metadata.scope === "user" && metadata.source !== "builtin" && !ours.includes(realPathOf(path)))
      .map(({ path, metadata }: any) => ({ path, packageRoot: metadata.packageRoot })).sort((a: OwnExtension, b: OwnExtension) => a.path < b.path ? -1 : 1);
  } catch { return undefined; }
  finally { rmSync(empty, { recursive: true, force: true }); }
}

function realPathOf(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

interface Look { file: string; logins?: Record<string, BroughtLogin>; failure?: string }
const known = new Map<string, { look: Promise<Look>; until: number }>();

/** What each file brings, at most a few looks at a time. Undefined when one is not known and may not be looked at. */
async function lookAt(files: OwnExtension[], look: boolean): Promise<Look[] | undefined> {
  const keys = files.map(stateOf);
  const isKnown = (key: string): boolean => (known.get(key)?.until ?? 0) > Date.now();
  if (!look && !keys.every(isKnown)) return undefined;
  const open = files.map((file, index) => ({ file, key: keys[index] })).filter(({ key }) => !isKnown(key));
  for (const { key } of open) known.delete(key);
  const running = new Set<Promise<unknown>>();
  for (const { file, key } of open) {
    while (running.size >= LOOKS_AT_ONCE) await Promise.race(running);
    if (isKnown(key)) continue; // another agent asked in the meantime
    const entry = { look: startLook(file.path), until: Infinity };
    known.set(key, entry);
    const done: Promise<unknown> = entry.look.then((result) => {
      if (result.failure) entry.until = Date.now() + FAILURE_HOLDS_MS;
      running.delete(done);
    });
    running.add(done);
  }
  return Promise.all(keys.map((key) => known.get(key)!.look));
}

/** The file and all that decides what it brings, as they are now. */
function stateOf({ path, packageRoot }: OwnExtension): string {
  const files = [path, ...(packageRoot ? [join(packageRoot, "package.json")] : []), join(agentDir(), "settings.json"), join(agentDir(), "models.json")];
  return files.map((file) => {
    try {
      const { size, mtimeMs } = statSync(file);
      return `${file} ${size} ${mtimeMs}`;
    } catch { return file; }
  }).join("\n");
}

/** Start Pi with this extension alone and read what login-look.ts wrote. */
async function startLook(file: string): Promise<Look> {
  const folder = mkdtempSync(join(tmpdir(), "pwf-look-"));
  const out = join(folder, "logins.json");
  const cwd = mkdtempSync(join(folder, "empty-"));
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:PI_WORKFORCE_|PWF_)/.test(name)));
  try {
    const ended = await new Promise<string>((resolve) => {
      const child = spawn("pi", ["--mode", "rpc", "--agent-dir", agentDir(), "--no-session", "--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates",
        "--no-themes", "--no-context-files", "--no-mcp", "--offline", "-e", file, "-e", fileURLToPath(new URL("./login-look.ts", import.meta.url))],
      { cwd, env: { ...env, [LOOK_OUT_ENV]: out }, detached: true, stdio: ["ignore", "pipe", "ignore"] });
      child.stdout?.resume(); // what an extension says there is not for anybody
      // Its own process group: what the extension started ends with it, also when this Pi ends first.
      const stop = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* all of it is gone */ } };
      const timer = setTimeout(() => { stop(); end(`did not say within ${LOOK_SECONDS} seconds which logins it brings`); }, LOOK_SECONDS * 1000);
      const end = (failure: string) => { clearTimeout(timer); process.removeListener("exit", stop); resolve(failure); };
      process.once("exit", stop);
      child.once("error", () => end("could not be looked at, because Pi did not start"));
      child.once("exit", () => { stop(); end(""); });
    });
    if (ended) return { file, failure: ended };
    try { return { file, logins: Object.assign(Object.create(null), JSON.parse(readFileSync(out, "utf8"))) }; }
    catch { return { file, failure: "ended before it said which logins it brings" }; }
  } finally { rmSync(folder, { recursive: true, force: true }); }
}
