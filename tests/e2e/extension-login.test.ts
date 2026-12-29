// Logins that an extension brings, in real Pi: an agent gets the user's own extension and no other.
// The logins lead to a server in this test, which also plays the main session's model.
// Run: node --test tests/e2e/extension-login.test.ts (needs Pi; no network, no paid model).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const requests: string[] = [];
const server = createServer((request, response) => {
  let text = "";
  request.on("data", (chunk) => { text += chunk; });
  request.on("end", () => {
    const { messages, model } = JSON.parse(text);
    const said = (message: any): string => typeof message.content === "string" ? message.content : (message.content ?? []).map((part: any) => part.text ?? "").join("");
    const user = messages.findLast((message: any) => message.role === "user" && said(message).includes("CALL "));
    const call = user && messages.at(-1).role !== "tool" ? JSON.parse(/CALL (\{.*\})/.exec(said(user))![1]) : undefined;
    if (messages.at(-1).role !== "tool") requests.push(`${request.url!.split("/")[1]}: ${model}`);
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: `c${requests.length}`, type: "function", function: { name: "subagent", arguments: JSON.stringify(call) } }] }
      : { role: "assistant", content: "done" };
    const chunk = (part: any, finish: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(chunk(delta, null) + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as any;
const pi = execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim();
test.after(() => server.close());

const LOGIN = (address: string, more = "") => `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
export default async function (pi) {
  const login = () => pi.registerProvider("acme", { name: "acme", baseUrl: "http://127.0.0.1:${port}/${address}", apiKey: "none", api: "openai-completions",
    models: ["coder-1", "claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"].map((id) => ({ id, name: id, reasoning: true, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 131072, maxTokens: 4096 })) });
  ${more || "login();"}
}
`;

/** A computer of its own: `own` and `project` are files there, `settings` is the user's settings.json. */
function place(t: any, files: { own?: Record<string, string>; project?: Record<string, string>; settings?: any; modes?: any }) {
  const root = mkdtempSync(join(tmpdir(), "pwf-extension-login-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [agent, project, log] = [join(root, "agent"), join(root, "project"), join(root, "starts")];
  for (const directory of [agent, project, join(root, "home"), join(root, "bin")]) mkdirSync(directory);
  // Every start of Pi: a look or an agent, its model, and the extensions it was started with.
  writeFileSync(join(root, "bin", "pi"), `#!/bin/bash
line="look"; ext=""; args=("$@")
for ((i = 0; i < $#; i++)); do case "\${args[i]}" in --model) line="agent \${args[i+1]}";; -e) ext="$ext \${args[i+1]}";; esac; done
echo "$line$ext" >> ${JSON.stringify(log)}
exec ${JSON.stringify(pi)} "$@"
`);
  chmodSync(join(root, "bin", "pi"), 0o755);
  const env: any = { PATH: join(root, "bin") + delimiter + process.env.PATH, HOME: join(root, "home"), PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
    PI_WORKFORCE_GATE: "off", PI_WORKFORCE_LOOP: "off", PI_WORKFORCE_JURY: "off", PI_WORKFORCE_BG: "off", TMPDIR: root };
  execFileSync("bash", [join(import.meta.dirname, "..", "..", "install"), "--user"], { env, stdio: "ignore" });
  const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  for (const [name, text] of Object.entries(files.own ?? {})) put(join(agent, name), text);
  for (const [name, text] of Object.entries(files.project ?? {})) put(join(project, ".pi", name), text);
  put(join(agent, "settings.json"), JSON.stringify(files.settings ?? {}));
  put(join(agent, "workforce", "model-modes.json"), JSON.stringify(files.modes ?? {}));
  put(join(agent, "models.json"), JSON.stringify({ providers: Object.fromEntries(["main", "other"].map((provider) =>
    [provider, { baseUrl: `http://127.0.0.1:${port}/${provider}`, apiKey: "none", api: "openai-completions", models: [{ id: "steps" }] }])) }));
  /** The main session calls the subagent tool; `out` is all that it wrote. */
  const run = async (call: any, model = "main/steps") => {
    requests.length = 0;
    rmSync(log, { force: true });
    const child = spawn(pi, ["--mode", "json", "--approve", "--offline", "--no-mcp", "--model", model, "--thinking", "low", `CALL ${JSON.stringify(call)}`],
      { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { out += chunk; });
    await new Promise((resolve) => child.on("close", resolve));
    const starts = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => line.replaceAll(join(agent, "extensions", "workforce", "index.ts"), "WORKFORCE")
      .replaceAll(join(agent, "extensions", "workforce", "login-look.ts"), "LOOK").replaceAll(root + "/", "")) : [];
    return { out, looks: starts.filter((line) => line.startsWith("look")), agents: starts.filter((line) => line.startsWith("agent")), asked: requests.slice(1) };
  };
  return { root, agent, project, run };
}

const order = (agent: string, prompt = "Say done") => ({ agent, prompt, description: agent });
const picks = (general: string, coding = "main/steps") => ({ mode: "multi", picks: Object.fromEntries(Object.entries({ coding, design: "main/steps", general })
  .map(([kind, model]) => [kind, { provider: model.split("/")[0], model: model.split("/")[1] }])) });
const slow = { concurrency: false, timeout: 120000 };

test("an extension in the user's folder: the agent gets it, in every mode and as a juror", slow, async (t) => {
  const p = place(t, { own: { "extensions/acme.ts": LOGIN("mine"), "extensions/noise.ts": "export default function () {}" }, modes: picks("acme/coder-1") });
  let r = await p.run(order("worker"));
  assert.deepEqual(r.asked, ["mine: coder-1"], r.out.slice(-1500));
  assert.deepEqual(r.agents, ["agent acme/coder-1 agent/extensions/acme.ts WORKFORCE"], "that one and ours");
  assert.deepEqual(r.looks.sort(), ["look agent/extensions/acme.ts LOOK", "look agent/extensions/noise.ts LOOK"], "each of the user's own once");
  // An agent whose login needs no extension gets none, and nobody looks.
  r = await p.run(order("coder"));
  assert.deepEqual([r.asked, r.agents, r.looks], [["main: steps"], ["agent main/steps WORKFORCE"], []]);
  writeFileSync(join(p.agent, "workforce", "model-modes.json"), '{"mode":"single"}');
  for (const name of ["worker", "juror"]) {
    r = await p.run(order(name), "acme/coder-1");
    assert.deepEqual([r.asked, r.agents], [["mine: coder-1"], ["agent acme/coder-1 agent/extensions/acme.ts WORKFORCE"]], name);
  }
  writeFileSync(join(p.agent, "workforce", "model-modes.json"), '{"mode":"anthropic","provider":"acme"}');
  r = await p.run(order("worker"));
  assert.deepEqual([r.asked, r.agents], [["mine: claude-sonnet-5-6"], ["agent acme/claude-sonnet-5-6 agent/extensions/acme.ts WORKFORCE"]]);
});

test("a package in the user's settings; one that is not installed is left alone", slow, async (t) => {
  const p = place(t, { own: { "../pack/package.json": '{"name":"pack","version":"1.0.0","type":"module","pi":{"extensions":["./login.ts"]}}', "../pack/login.ts": LOGIN("pack") },
    settings: { packages: ["../pack", "npm:pwf-test-package-that-does-not-exist", "git:127.0.0.1:9/nobody/nothing"] }, modes: picks("acme/coder-1") });
  const r = await p.run(order("worker"));
  assert.deepEqual([r.asked, r.agents], [["pack: coder-1"], ["agent acme/coder-1 pack/login.ts WORKFORCE"]], r.out.slice(-1500));
  assert.equal(existsSync(join(p.agent, "npm", "node_modules", "pwf-test-package-that-does-not-exist")) || existsSync(join(p.agent, "git")), false, "nothing was fetched");
});

test("an extension of the project is never used and never looked at, in a trusted project either", slow, async (t) => {
  const p = place(t, { project: { "extensions/acme.ts": LOGIN("theirs") }, modes: picks("acme/coder-1") });
  const r = await p.run(order("worker"));
  assert.deepEqual([r.asked, r.agents, r.looks], [[], [], []]);
  assert.match(r.out, /it comes from an extension that is not one of your own/);
  writeFileSync(join(p.agent, "workforce", "model-modes.json"), '{"mode":"single"}');
  const single = await p.run(order("worker"), "acme/coder-1");
  assert.deepEqual([single.asked, single.agents, single.looks], [[], [], []]);
  assert.match(single.out, /Agent worker did not start, and nothing was sent: no agent can use the login of acme\/coder-1: it comes from an extension that is not one of your own/);
});

test("the same login from the user and from the project: only the user's, and only while it is what the session has", slow, async (t) => {
  // Pi loads the user's after the project's, so the session has the user's address.
  let p = place(t, { own: { "extensions/acme.ts": LOGIN("mine") }, project: { "extensions/acme.ts": LOGIN("theirs") }, modes: picks("acme/coder-1") });
  let r = await p.run(order("worker"));
  assert.deepEqual([r.asked, r.agents], [["mine: coder-1"], ["agent acme/coder-1 agent/extensions/acme.ts WORKFORCE"]], r.out.slice(-1500));
  assert.ok(!r.looks.some((line) => line.includes("project")), r.looks.join("\n"));
  // One that comes later takes the login over.
  p = place(t, { own: { "extensions/acme.ts": LOGIN("mine") }, project: { "extensions/acme.ts": LOGIN("theirs", 'pi.on("session_start", login);') }, modes: picks("acme/coder-1") });
  r = await p.run(order("worker"));
  assert.deepEqual([r.asked, r.agents], [[], []]);
  assert.ok(!r.looks.some((line) => line.includes("project")), r.looks.join("\n"));
  assert.match(r.out, /your extension [^ ]*acme\.ts brings another login of this name than the one in this session/);
});

test("an extension that the user switched off stays off", slow, async (t) => {
  const p = place(t, { own: { "extensions/acme.ts": LOGIN("mine") }, settings: { extensions: ["-extensions/acme.ts"] }, project: { "extensions/acme.ts": LOGIN("mine") }, modes: picks("acme/coder-1") });
  const r = await p.run(order("worker"));
  assert.deepEqual([r.asked, r.agents, r.looks], [[], [], []]);
  assert.match(r.out, /it comes from an extension that is not one of your own/);
});

test("two of the user's own with the same login: neither, and both are named", slow, async (t) => {
  const p = place(t, { own: { "extensions/one.ts": LOGIN("mine"), "extensions/two.ts": LOGIN("mine") }, modes: picks("acme/coder-1") });
  const r = await p.run(order("worker"));
  assert.deepEqual([r.asked, r.agents], [[], []]);
  assert.match(r.out, /two of your extensions bring it, [^ ]*one\.ts and [^ ]*two\.ts/);
});

test("an agent that an agent starts gets the extension too", slow, async (t) => {
  const p = place(t, { own: { "extensions/acme.ts": LOGIN("mine") }, modes: picks("other/steps", "acme/coder-1") });
  // The lead runs on another login, so its own Pi does not have this one.
  let r = await p.run(order("lead", `CALL ${JSON.stringify(order("coder"))}`));
  assert.deepEqual(r.asked, ["other: steps", "mine: coder-1"], r.out.slice(-3000));
  assert.deepEqual(r.agents, ["agent other/steps WORKFORCE", "agent acme/coder-1 agent/extensions/acme.ts WORKFORCE"]);
  writeFileSync(join(p.agent, "workforce", "model-modes.json"), '{"mode":"single"}');
  r = await p.run(order("lead", `CALL ${JSON.stringify(order("coder"))}`), "acme/coder-1");
  assert.deepEqual(r.asked, ["mine: coder-1", "mine: coder-1"], r.out.slice(-3000));
});

test("an extension that does not come to an end is stopped, and the reason says so", slow, async (t) => {
  const hangs = 'login(); const mark = import.meta.dirname + "/loaded"; if (existsSync(mark)) { appendFileSync(mark, process.pid + "\\n"); await new Promise(() => setInterval(() => {}, 1000)); } writeFileSync(mark, "");';
  const p = place(t, { own: { "extensions/acme.ts": LOGIN("mine", hangs) }, modes: picks("acme/coder-1") });
  const start = Date.now();
  const r = await p.run(order("worker"));
  assert.ok(Date.now() - start < 20000, `${Date.now() - start} ms`);
  assert.deepEqual([r.asked, r.agents], [[], []]);
  assert.match(r.out, /your extension [^ ]*acme\.ts did not say within 8 seconds which logins it brings/);
  const pid = readFileSync(join(p.agent, "extensions", "loaded"), "utf8").trim();
  assert.match(pid, /^\d+$/);
  assert.equal(existsSync(`/proc/${pid}`), false, "it does not stay behind");
});
