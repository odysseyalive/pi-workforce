// Manifest completeness: a plugin or bin file that exists in the tree but is
// missing from manifest.txt never installs, so fail here before packaging.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const IGNORED_DIRS = new Set(["__pycache__"]);
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db"]);
const IGNORED_SUFFIXES = [".pyc", ".pyo", ".swp", ".swo", "~"];

function isIgnored(name: string): boolean {
  return IGNORED_NAMES.has(name) || IGNORED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function walkFiles(directory: string): string[] {
  const absolute = join(ROOT, directory);
  if (!existsSync(absolute)) return [];
  const found: string[] = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        visit(path);
      } else if (entry.isFile()) {
        if (isIgnored(entry.name)) continue;
        found.push(relative(ROOT, path).split(sep).join("/"));
      }
    }
  };
  visit(absolute);
  return found.sort();
}

function payloadFiles(): string[] {
  const walked = ["pwf/plugin", "pwf/bin", "bin"].flatMap((directory) => walkFiles(directory));
  try {
    const tracked = execFileSync("git",
      ["ls-files", "-z", "--", "pwf/plugin", "pwf/bin", "bin"],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\0").filter(Boolean);
    return [...new Set([...walked, ...tracked])].sort();
  } catch {
    return walked;
  }
}

function manifestRows() {
  const text = readFileSync(join(ROOT, "manifest.txt"), "utf8");
  return text.split(/\r?\n/).flatMap((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return [];
    const fields = line.split("\t");
    assert.equal(fields.length, 2, `manifest.txt:${index + 1}: expected source<TAB>mode`);
    return [{ source: fields[0], mode: fields[1] }];
  });
}

test("manifest.txt lists every payload file under pwf/plugin, pwf/bin and bin", () => {
  const rows = manifestRows();
  const sources = rows.map((row) => row.source);
  assert.deepEqual(sources, [...new Set(sources)], "manifest has duplicate source entries");
  const missing = payloadFiles().filter((source) => !sources.includes(source));
  assert.deepEqual(missing, [], "payload files missing from manifest.txt");
});

test("manifest.txt rows name existing sources with four-digit modes", () => {
  const rows = manifestRows();
  for (const row of rows) {
    assert.match(row.mode, /^[0-7]{4}$/, `${row.source}: expected a four-digit octal mode`);
    assert.equal(Number.parseInt(row.mode, 8) & ~0o777, 0, `${row.source}: special mode bit`);
    assert.equal(existsSync(join(ROOT, row.source)), true, `${row.source}: source is missing`);
    if (row.source.startsWith("pwf/plugin/")) {
      assert.equal(row.mode, "0644", `${row.source}: plugin sources ship as 0644`);
    }
  }
});
