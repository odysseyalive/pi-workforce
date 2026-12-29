/** What the user last agreed to for the models of their agents.
 *
 * Their settings file (model-modes.json) can be changed by anything that runs here, and no filter on
 * shell text finds every way. So the file is a request, and this record holds the values that the
 * user agreed to in Pi's window: agents run on the file only while it says the same. Otherwise they
 * run on the record, and one question in the window settles the difference (model-consent.ts).
 *
 * Going to one model needs no yes: a file that says single counts at once, and the record follows.
 * A record that is missing or damaged means "one model, nothing else", so deleting it gains nothing.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  modelModesPaths, parseOverrideObject, readOverrideRaw, writeOverrideRaw, type AgentModelBase, type ModelModesOverride,
} from "./model-modes.ts";
import { atomicWriteJson, atomicWriteText, readJsonFile, sha256, utcNow, withFileLock } from "./state.ts";

const RECORD = "accepted-models.json";

/** A settings file that says something else than the user agreed to. */
export interface WaitingSettings {
  /** What the file says, and a key for it. */
  asked: ModelModesOverride;
  key: string;
  /** Nothing was ever agreed to here, as after an update from 1.3.x. */
  first: boolean;
}

const settingsPath = (agentRoot: string): string => modelModesPaths(".", agentRoot).user;

/** Never throws: what cannot be read was not agreed to. */
function readRecord(agentRoot: string): { values: ModelModesOverride; found: boolean } {
  try {
    const path = join(dirname(settingsPath(agentRoot)), RECORD);
    return { values: parseOverrideObject(readJsonFile(path), path), found: true };
  } catch { return { values: {}, found: false }; }
}

function writeRecord(agentRoot: string, { mode, provider, agents, picks }: ModelModesOverride): void {
  atomicWriteJson(join(dirname(settingsPath(agentRoot)), RECORD), { version: 1, date: utcNow(), mode, provider, agents, picks });
}

/** The settings by their values: no formatting, no order, and a default is the same as nothing. */
function keyOf({ mode, provider, agents, picks }: ModelModesOverride, base: AgentModelBase): string {
  const rows = Object.entries(agents ?? {}).filter(([, row]) => row.model || row.thinking).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([name, row]) => [name, row.model ?? null, row.thinking ?? null]);
  const { coding, design, general } = picks ?? {};
  return sha256(JSON.stringify([mode ?? base.defaultMode, provider ?? base.provider, rows,
    [coding, design, general].map((pick) => pick ? [pick.provider, pick.model] : null)]));
}

function withSettingsLock<T>(agentRoot: string, operation: () => T): T {
  return withFileLock(`${settingsPath(agentRoot)}.lock`, "model settings", operation);
}

/** The user's settings that count, and the ones that wait for their yes. Throws when the file cannot be read. */
export function acceptedSettings(agentRoot: string, base: AgentModelBase): { user: ModelModesOverride; waiting?: WaitingSettings } {
  const compare = (): { asked: ModelModesOverride; record: ReturnType<typeof readRecord>; same: boolean } => {
    const asked = readOverrideRaw(settingsPath(agentRoot)).override;
    const record = readRecord(agentRoot);
    return { asked, record, same: keyOf(asked, base) === keyOf(record.values, base) };
  };
  let now = compare();
  if (now.same) return { user: now.asked };
  const isSingle = ({ mode }: ModelModesOverride): boolean => (mode ?? base.defaultMode) === "single";
  const follow = (): boolean => isSingle(now.asked) && !isSingle(now.record.values);
  try {
    // Both files change in one step under this lock.
    withSettingsLock(agentRoot, () => {
      now = compare();
      if (!now.same && follow()) {
        writeRecord(agentRoot, { ...now.record.values, mode: "single" });
        now = compare();
      }
    });
  } catch { /* the record cannot be written now; what it says still counts, but for the mode below */ }
  if (now.same) return { user: now.asked };
  const { asked, record: { values, found } } = now;
  return { user: isSingle(asked) ? { ...values, mode: "single" } : values, waiting: { asked, key: keyOf(asked, base), first: !found } };
}

/** The user agreed to a change: the settings file and the record get it in one step. What else the
 * file says by now stays a request. */
export function changeSettings(agentRoot: string, change: ModelModesOverride): void {
  withSettingsLock(agentRoot, () => {
    // The record comes first: a reader in between then sees nothing that was not agreed to.
    const { values } = readRecord(agentRoot);
    writeRecord(agentRoot, { ...values, ...change });
    try { writeOverrideRaw(settingsPath(agentRoot), { ...readOverrideRaw(settingsPath(agentRoot)).raw, ...change }); }
    catch (error) {
      writeRecord(agentRoot, values);
      throw error;
    }
  });
}

/** The user agreed to these settings as a whole. With `key` only while the file still says that. */
export function acceptSettings(agentRoot: string, base: AgentModelBase, values: ModelModesOverride, key?: string): boolean {
  return withSettingsLock(agentRoot, () => {
    if (key && keyOf(readOverrideRaw(settingsPath(agentRoot)).override, base) !== key) return false;
    writeRecord(agentRoot, values);
    return true;
  });
}

/** The user said not now: the file gets back what they agreed to, and its text is kept beside it.
 * Undefined when the file says something else by now. */
export function refuseSettings(agentRoot: string, base: AgentModelBase, key: string): string | undefined {
  return withSettingsLock(agentRoot, () => {
    const path = settingsPath(agentRoot);
    const { raw, override } = readOverrideRaw(path);
    if (keyOf(override, base) !== key) return undefined;
    const kept = `${path}.not-used`;
    atomicWriteText(kept, readFileSync(path, "utf8"));
    const { mode: _mode, provider: _provider, agents: _agents, picks: _picks, ...rest } = raw;
    const { version: _version, ...values } = readRecord(agentRoot).values;
    writeOverrideRaw(path, { ...rest, ...values });
    return kept;
  });
}
