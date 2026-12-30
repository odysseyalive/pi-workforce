// A child in real Pi runs on exactly the login and model it was started for, or sends nothing.
// The logins are entries of models.json that lead to a server in this test, so every request is seen.
// Run: node --test tests/e2e/child-model.test.ts (needs Pi; no network, no paid model).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "typebox") return nextResolve(specifier, context);
    return { url: "data:text/javascript,export const Type = new Proxy({}, { get: () => () => ({}) });", shortCircuit: true };
  },
});
const { runChild } = await import("../../pwf/plugin/subagent.ts");

const requests: string[] = [];
const asked: string[] = []; // the same with the login as it is written
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    requests.push(`${request.url!.split("/")[1]}: ${JSON.parse(body).model}`);
    asked.push(`${decodeURIComponent(request.url!.split("/")[1])}: ${JSON.parse(body).model}`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: any, finish: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.end(chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

const root = mkdtempSync(join(tmpdir(), "pwf-child-model-"));
const [agentDir, cwd] = [join(root, "agent"), join(root, "project")];
for (const directory of [agentDir, cwd, join(root, "home")]) mkdirSync(directory);
for (const key of Object.keys(process.env)) if (/^(?:PI_|PWF_)/.test(key)) delete process.env[key];
Object.assign(process.env, { HOME: join(root, "home"), PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
  WORKFORCE_SUBAGENTS_DIR: join(root, "slots"), WORKFORCE_HEAVY_DIR: join(root, "heavy"), WORKFORCE_BG_DIR: join(root, "background") });
test.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });

function logins(models: Record<string, string[]>): void {
  const { port } = server.address() as any;
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: Object.fromEntries(Object.entries(models).map(([provider, ids]) =>
    [provider, { baseUrl: `http://127.0.0.1:${port}/${encodeURIComponent(provider)}`, apiKey: "none", api: "openai-completions", models: ids.map((id) => ({ id })) }])) }));
}

async function start(model: string, over: any = {}) {
  requests.length = 0;
  const agent = { name: "worker", description: "work", tools: ["read"], spawn: false, readonly: true, systemPrompt: "Work.", filePath: "", ...over.agent };
  return runChild({ cwd, agentDir, model, thinking: "off", agent, prompt: "work", mode: over.mode, login: over.login });
}

// [what the logins offer, the model to start, whether there is one]
const CASES: Array<[Record<string, string[]>, string, boolean]> = [
  [{ router: ["acme/coder-1"] }, "acme/coder-1", false], // the login acme comes from an extension
  [{ router: ["acme/coder-1-max"] }, "acme/coder-1", false],
  [{ router: ["foo-1-max"] }, "acme/coder-1", false],
  [{ router: ["foo-1-max"] }, "router/foo-1", false],
  [{ router: ["router/foo-1"] }, "router/foo-1", false],
  [{ router: ["foo-1", "foo-1-max", "router/foo-1"] }, "router/foo-1", true],
  [{ acme: ["coder-1"], router: ["acme/coder-1"] }, "acme/coder-1", true],
  [{ acme: ["coder-1"], router: ["acme/coder-1"] }, "router/acme/coder-1", true],
  [{ router: ["odd:high", "odd"] }, "router/odd:high", true],
];
for (const mode of ["json", "rpc"]) {
  test(`only the chosen login and model get a request (${mode})`, { concurrency: false, timeout: 120000 }, async () => {
    for (const [offered, model, there] of CASES) {
      logins(offered);
      for (const agent of [{}, { name: "juror", tools: [] }]) {
        const result = await start(model, { mode, agent });
        const label = `${JSON.stringify(offered)} ${model} ${JSON.stringify(result)}`;
        if (there) {
          assert.deepEqual(requests, [model.replace("/", ": ")], label);
          assert.equal(result.status, "completed", label);
        } else {
          assert.deepEqual(requests, [], label);
          assert.equal(result.status, "failed", label);
          assert.match(result.error!, /^Agent \w+ did not start, and nothing was sent: /, label);
          assert.doesNotMatch(result.error!, /\/login|\n/, label);
        }
      }
    }
  });
}

test("a project's copy that starts late in the child checks the model as well", { concurrency: false, timeout: 120000 }, async () => {
  // The files of a personal install are there, so the project's copy starts inside session_start (one-copy.ts).
  const install = join(import.meta.dirname, "..", "..", "install");
  for (const args of [["--user"], ["--project", cwd]]) execFileSync("bash", [install, ...args], { stdio: "ignore" });
  process.env.PWF_WORKFORCE_EXTENSION = join(cwd, ".pi", "extensions", "workforce", "index.ts");
  logins({ router: ["foo-1-max"], acme: ["coder-1"] });
  for (const mode of ["json", "rpc"]) {
    const refused = await start("router/foo-1", { mode });
    assert.deepEqual(requests, [], mode);
    assert.match(refused.error!, /would have used router\/foo-1-max instead/, mode);
    assert.equal((await start("acme/coder-1", { mode })).status, "completed", mode);
    assert.deepEqual(requests, ["acme: coder-1"], mode);
  }
});

test("a login with a slash in its name, and names that differ only in capitals", { concurrency: false, timeout: 120000 }, async () => {
  asked.length = 0;
  logins({ a: ["b/c"], "a/b": ["c"], Acme: ["Coder-1"], acme: ["coder-1"], mixed: ["Big", "big"] });
  for (const [login, id] of [["a", "b/c"], ["a/b", "c"]]) {
    assert.equal((await start(`${login}/${id}`, { login })).status, "completed");
    assert.deepEqual(asked.splice(0), [`${login}: ${id}`]);
  }
  for (const [login, id] of [["Acme", "Coder-1"], ["acme", "coder-1"], ["mixed", "Big"], ["mixed", "big"]]) {
    const result = await start(`${login}/${id}`, { login });
    const sent = asked.splice(0);
    if (result.status === "completed") assert.deepEqual(sent, [`${login}: ${id}`]);
    else {
      assert.deepEqual(sent, []);
      assert.match(result.error!, /two names that differ only in capitals/);
    }
  }
});
