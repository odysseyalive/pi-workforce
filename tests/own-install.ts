// The plugin takes its programs from its own install, so a test that needs one missing, or another
// one in its place, loads the plugin from an install of its own.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PWF = join(dirname(dirname(fileURLToPath(import.meta.url))), "pwf");

/** An install below `root` with these programs and no others; returns how to load a module of it. */
export function ownInstall(root: string, programs: Record<string, string> = {}): (module: string) => Promise<any> {
  const install = join(root, "own-install");
  cpSync(join(PWF, "plugin"), join(install, "extensions", "workforce"), { recursive: true });
  cpSync(join(PWF, "data"), join(install, "workforce", "data"), { recursive: true });
  mkdirSync(join(install, "workforce", "bin"));
  for (const [name, text] of Object.entries(programs)) {
    writeFileSync(join(install, "workforce", "bin", name), text, { mode: 0o755 });
  }
  return (module) => import(pathToFileURL(join(install, "extensions", "workforce", module)).href);
}
