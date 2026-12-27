/** Optional carried memory notices; absent file is silent, malformed file degrades loudly. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readBytesNoFollow } from "./state.ts";

export function readMemory(cwd: string): { lines: string[]; error?: string } {
  const path = join(cwd, ".pi", "workforce", "memory.json");
  if (!existsSync(path)) return { lines: [] };
  try {
    const value = JSON.parse(readBytesNoFollow(path).toString("utf8"));
    if (Array.isArray(value)) return { lines: value.map(String).filter(Boolean) };
    if (value && Array.isArray(value.lines)) return { lines: value.lines.map(String).filter(Boolean) };
    return { lines: [], error: "memory.json must be an array or {lines:[]}" };
  } catch (error) {
    return { lines: [], error: error instanceof Error ? error.message : String(error) };
  }
}
