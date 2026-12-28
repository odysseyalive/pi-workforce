import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const TYPEBOX_STUB = [
  "const mk = (kind) => (opts = {}) => ({ kind, ...opts });",
  "export const Type = {",
  "  Object: (properties) => ({ kind: 'object', properties }),",
  "  String: mk('string'),",
  "  Number: mk('number'),",
  "  Optional: (value) => ({ optional: true, ...value }),",
  "};",
].join("\n");
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

test("bash override adds an optional description parameter and delegates execution", async () => {
  const { buildBashTool, BASH_DESCRIPTION_GUIDANCE } = await import("../pwf/plugin/bash-tool.ts");
  const calls: any[] = [];
  const expected = { content: [{ type: "text", text: "ok" }], details: { exitCode: 0 } };
  const fake = (cwd: string) => ({
    name: "bash",
    label: "bash",
    inherited: true,
    renderCall() { return "call"; },
    renderResult() { return "result"; },
    execute(id: string, params: any, signal: any, onUpdate: any, ctx: any) {
      calls.push({ cwd, id, params, signal, onUpdate, ctx });
      return expected;
    },
  });
  const tool = buildBashTool(fake, "/first");
  assert.equal(tool.name, "bash");
  assert.equal(tool.inherited, true);
  assert.equal("renderCall" in tool, false, "built-in renderCall is inherited");
  assert.equal("renderResult" in tool, false, "built-in renderResult is inherited");
  assert.equal(tool.parameters.properties.command.kind, "string");
  assert.equal(tool.parameters.properties.timeout.kind, "number");
  assert.equal(tool.parameters.properties.description.kind, "string");
  assert.equal(tool.parameters.properties.description.optional, true);
  assert.ok(tool.promptGuidelines.includes(BASH_DESCRIPTION_GUIDANCE));
  assert.match(BASH_DESCRIPTION_GUIDANCE, /three to six plain words starting with a verb/);
  assert.match(BASH_DESCRIPTION_GUIDANCE, /no codes, ids, hashes, paths or flags/i);

  const result = await tool.execute("id-1", { command: "pwd", timeout: 5, description: "Show working directory" }, "sig", "cb", { cwd: "/second" });
  assert.deepEqual(result, expected);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, "/second", "execution delegates to createBashTool(ctx.cwd)");
  assert.equal(calls[0].params.command, "pwd");
  assert.equal(calls[0].params.timeout, 5);
  assert.equal("description" in calls[0].params, false, "description is not forwarded to the built-in bash tool");
});

test("bash override registration keeps built-in bash when the Pi module is unavailable", async () => {
  const { registerBashToolOverride } = await import("../pwf/plugin/bash-tool.ts");
  const tools: any[] = [];
  const pi = { registerTool(tool: any) { tools.push(tool); } };
  const registered = await registerBashToolOverride(pi, "/tmp/project");
  assert.equal(registered, false, "node tests have no Pi runtime module");
  assert.equal(tools.length, 0);
});
