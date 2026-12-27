/** Project-local time zone, ported from opencode-workforce tz.js with Pi paths. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const ZONE_FILE = join(".pi", "workforce", "timezone");
export const ZONE = /^(?:UTC|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*)$/;

export function projectZone(root: string): string | null {
  try {
    const text = readFileSync(join(root, ZONE_FILE), "utf8").trim();
    if (text && ZONE.test(text)) return text;
  } catch { /* no file */ }
  return null;
}

export function applyZoneCommand(root: string, command: string): string {
  const zone = projectZone(root);
  if (!zone) return command;
  if (/(?:^|\s)TZ\s*=/.test(command)) return command;
  return `export TZ='${zone}'; ${command}`;
}
