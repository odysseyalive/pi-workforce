import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyZoneCommand, projectZone, ZONE } from "../pwf/plugin/timezone.ts";

test("a valid project zone is applied only to commands that do not set TZ", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pwf-tz-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".pi", "workforce"), { recursive: true });
  writeFileSync(join(root, ".pi", "workforce", "timezone"), "America/New_York\n");
  assert.equal(projectZone(root), "America/New_York");
  assert.equal(applyZoneCommand(root, "date +%Z"), "export TZ='America/New_York'; date +%Z");
  assert.equal(applyZoneCommand(root, "TZ=UTC date +%Z"), "TZ=UTC date +%Z");
  assert.equal(ZONE.test("bad zone!"), false);
  writeFileSync(join(root, ".pi", "workforce", "timezone"), "bad zone!\n");
  assert.equal(projectZone(root), null);
});
