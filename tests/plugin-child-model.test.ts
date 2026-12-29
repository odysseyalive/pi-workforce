// A child ends before its first request when Pi found another model than the one it was started for.
// What Pi itself makes of the arguments is in tests/e2e/child-model.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { childModelArgs, childModelEnv, childModelRefusal } from "../pwf/plugin/child-model.ts";
import { formatAgentRunFailure } from "../pwf/plugin/model-modes.ts";

/** A child in which Pi found `model`. */
function child(wanted: string, model: any, login?: string) {
  const code = `import { registerChildModelCheck } from ${JSON.stringify(new URL("../pwf/plugin/child-model.ts", import.meta.url).href)};
    registerChildModelCheck({ on: (name, run) => { if (name === "session_start") run({}, { model: ${JSON.stringify(model)} }); } });
    console.log("goes on", process.env.PI_WORKFORCE_MODEL);`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, ...childModelEnv(wanted, login) } });
}

test("the arguments name the login on its own", () => {
  assert.deepEqual(childModelArgs("router/acme/coder-1"), ["--provider", "router", "--model", "router/acme/coder-1"]);
  assert.deepEqual(childModelArgs("plain"), ["--model", "plain"]);
  assert.deepEqual(childModelArgs("a/b/c", "a/b"), ["--provider", "a/b", "--model", "a/b/c"]);
});

test("a child goes on with its model and ends with any other", () => {
  const same = child("acme/coder-1", { provider: "acme", id: "coder-1" });
  assert.equal(same.stdout, "goes on undefined\n", "a Pi that the child starts itself is not checked");
  for (const [model, named] of [[{ provider: "router", id: "acme/coder-1" }, "router/acme/coder-1"], [{ provider: "acme", id: "coder-1-max" }, "acme/coder-1-max"],
    [{ provider: "acme", id: "a\u001bb" }, String.raw`"acme/a\u001bb"`]] as const) {
    const other = child("acme/coder-1", model);
    assert.equal(other.status, 1);
    assert.equal(other.stdout, "");
    const reason = childModelRefusal("worker", "acme/coder-1", `Warning: something else\n${other.stderr}`)!;
    assert.equal(reason, `Agent worker did not start, and nothing was sent: an agent's own Pi has no acme/coder-1, and would have used ${named} instead. ` +
      "Agents start without the other extensions of your session, so what one of them adds is not there for them. " +
      "Choose another model: /model for your session, /model-mode for the agents.");
    // "Run /login acme" cannot help here, so it is not added.
    assert.equal(formatAgentRunFailure("worker", { model: "acme/coder-1", provider: "acme" } as any, reason), reason);
  }
  assert.match(child("acme/coder-1", null).stderr, /WORKFORCE_OTHER_MODEL \[\]/);
});

test("a login that Pi does not know is named, and other failures stay as they are", () => {
  assert.match(childModelRefusal("worker", "acme/coder-1", 'Error: Unknown provider "acme". Use --list-models to see available providers/models.')!,
    /^Agent worker did not start, and nothing was sent: an agent's own Pi has no acme\/coder-1\. Agents start without /);
  assert.equal(childModelRefusal("worker", "acme/coder-1", "Error: 401 no key"), undefined);
});

test("logins and ids that hold a slash are not mixed up", () => {
  assert.equal(child("a/b/c", { provider: "a/b", id: "c" }, "a/b").status, 0);
  for (const [login, model] of [["a", { provider: "a/b", id: "c" }], ["a/b", { provider: "a", id: "b/c" }]] as const) {
    const other = child("a/b/c", model, login);
    assert.equal(other.status, 1);
    assert.match(childModelRefusal("worker", "a/b/c", other.stderr, login)!, new RegExp(`would have used a/b/c through the login ${model.provider}, not ${login}, instead`));
  }
});

test("two names that differ only in capitals are named as the reason", () => {
  const other = child("acme/coder-1", { provider: "Acme", id: "coder-1" });
  assert.equal(childModelRefusal("worker", "acme/coder-1", other.stderr), "Agent worker did not start, and nothing was sent: there are two names that differ only in capitals, " +
    "acme/coder-1 and Acme/coder-1, and Pi takes the second for the first. Choose another model: /model for your session, /model-mode for the agents.");
});
