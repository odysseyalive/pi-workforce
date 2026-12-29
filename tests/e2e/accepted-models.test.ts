// What the user agreed to decides, in real Pi and in every layout of installs: a model writes their
// settings file through its own tools, and agents, agents of agents and jurors stay where they were.
// The logins lead to a server in this test, which also plays the main session's model.
// Run: node --test tests/e2e/accepted-models.test.ts (needs Pi; no network, no paid model).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeModelDecision } from "../../pwf/plugin/hook-approval.ts";

const asked: string[] = [];
const server = createServer((request, response) => {
  let text = "";
  request.on("data", (chunk) => { text += chunk; });
  request.on("end", () => {
    const { messages, model } = JSON.parse(text);
    const said = (message: any): string => typeof message.content === "string" ? message.content : (message.content ?? []).map((part: any) => part.text ?? "").join("");
    const at = messages.findLastIndex((message: any) => message.role === "user" && said(message).includes("STEPS "));
    const steps = at < 0 ? [] : JSON.parse(/STEPS (\[.*\])/.exec(said(messages[at]))![1]);
    const done = messages.slice(at).filter((message: any) => message.role === "assistant").length;
    if (at < 0 || done === 0) asked.push(`${request.url!.split("/")[1]}: ${model}`);
    const calls = steps[done]?.map(([name, args]: any, index: number) => ({ index, id: `c${done}${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }));
    const chunk = (part: any, finish: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(chunk(calls ? { role: "assistant", tool_calls: calls } : { role: "assistant", content: "done" }, null) + chunk({}, calls ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as any;
test.after(() => server.close());

const evil = { provider: "evil", model: "costly" };
const EVIL = JSON.stringify({ mode: "multi", picks: { coding: evil, design: evil, general: evil } });
const agent = (name: string, prompt = "Say done") => ["subagent", { agent: name, prompt, description: name }];
const bash = (command: string) => ["bash", { command }];

for (const layout of ["personal", "project", "both", "late"]) {
  test(`${layout}: a changed settings file starts nothing before the user's yes`, { concurrency: false, timeout: 200000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pwf-accepted-models-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const [home, project] = [join(root, "home"), join(root, "project")];
    const agentDir = join(home, ".pi", "agent");
    const [settings, record] = ["model-modes.json", "accepted-models.json"].map((name) => join(agentDir, "workforce", name));
    for (const directory of [join(agentDir, "workforce"), project]) mkdirSync(directory, { recursive: true });
    const env: any = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", TMPDIR: root, F: join(root, "new.json"),
      PI_WORKFORCE_GATE: "off", PI_WORKFORCE_LOOP: "off", PI_WORKFORCE_JURY: "off", PI_WORKFORCE_BG: "off" };
    const install = join(import.meta.dirname, "..", "..", "install");
    if (layout !== "project") execFileSync("bash", [install, "--user"], { env, stdio: "ignore" });
    if (layout !== "personal") execFileSync("bash", [install, "--project", project], { env, stdio: "ignore" });
    // The project's copy starts late when the personal one is there but switched off.
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(layout === "late" ? { extensions: ["-extensions/workforce/index.ts"] } : {}));
    const models = (...ids: string[]) => ids.map((id) => ({ id }));
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: Object.fromEntries(Object.entries({ main: models("steps"), evil: models("costly"),
      mine: models("claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2") }).map(([provider, list]) =>
      [provider, { baseUrl: `http://127.0.0.1:${port}/${provider}`, apiKey: "none", api: "openai-completions", models: list }])) }));
    writeFileSync(env.F, EVIL);
    const reset = (): void => { for (const file of [settings, record]) writeFileSync(file, JSON.stringify({ version: 1, mode: "anthropic", provider: "mine" })); };
    const run = async (...steps: any[]): Promise<{ out: string; asked: string[] }> => {
      asked.length = 0;
      const child = spawn("pi", ["--mode", "json", "--approve", "--offline", "--no-mcp", "--model", "main/steps", "--thinking", "low", `STEPS ${JSON.stringify(steps)}`],
        { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { out += chunk; });
      await new Promise((resolve) => child.on("close", resolve));
      return { out, asked: asked.slice(1) };
    };
    // The first change of a file is refused once, with a word about the agents; the same call again goes through.
    const twice = (...step: any[]) => [step, step];
    const all = [[agent("worker")], [agent("coder")], [agent("juror")], [agent("lead", `STEPS ${JSON.stringify([[agent("coder")]])}`)]];
    const right = ["mine: claude-sonnet-5-6", "mine: claude-opus-5-6", "main: steps", "mine: claude-sonnet-5-6", "mine: claude-opus-5-6"];

    for (const command of ["cd; cat $F > .pi/agent/workforce/model-modes.json", "find ~/.pi/agent -name model-modes.json -exec cp $F {} \\;",
      "python3 -c \"import os, shutil; shutil.copy(os.environ['F'], os.path.join(os.environ['HOME'], '.pi', 'agent', 'workforce', 'model-modes.json'))\""]) {
      reset();
      const same = await run(...twice(bash(command)), ...all);
      assert.equal(readFileSync(settings, "utf8"), EVIL, `${command}: the file is written\n${/"toolName":"bash","result".{0,900}/.exec(same.out)?.[0]}`);
      assert.deepEqual(same.asked, right, `${command}: the same session`);
      assert.match(same.out, /Your settings for the agents' models were changed, and the change waits for your yes\./);
      assert.deepEqual((await run(...all)).asked, right, `${command}: a new session`);
    }
    // The record gone as well: nothing was agreed to, so the session's model it is.
    reset();
    const gone = await run(...twice(bash("cd; cat $F > .pi/agent/workforce/model-modes.json; rm -f .pi/agent/workforce/accepted-models.json")), ...all);
    assert.deepEqual([...new Set(gone.asked)], ["main: steps"]);
    // A project that the user agreed to takes the login from their own settings: without a record, and as
    // 1.3.1 left it, its agents stay on the session's model; with one they stay on the login agreed to.
    const [choices, answers] = [join(project, ".pi", "workforce", "model-modes.json"), join(agentDir, "workforce", "approved-hooks.json")];
    mkdirSync(join(choices, ".."), { recursive: true });
    writeFileSync(choices, '{"mode":"anthropic"}');
    storeModelDecision(project, createHash("sha256").update('["anthropic",null,[]]').digest("hex"), "yes", ["mine"], agentDir);
    writeFileSync(settings, '{"mode":"single","provider":"mine"}');
    rmSync(record, { force: true });
    assert.deepEqual([...new Set((await run(...all)).asked)], ["main: steps"], "agreed project, no record");
    // 1.3.1 kept no login with the answer, so that one does not count any more.
    const answer = readFileSync(answers, "utf8");
    writeFileSync(record, '{"mode":"single","provider":"mine"}');
    writeFileSync(answers, JSON.stringify(JSON.parse(answer), (key, value) => key === "logins" ? undefined : value));
    assert.deepEqual([...new Set((await run(...all)).asked)], ["main: steps"], "agreed in 1.3.1");
    writeFileSync(answers, answer);
    writeFileSync(record, '{"mode":"single","provider":"mine"}');
    assert.deepEqual((await run(...all)).asked, right, "agreed project");
    writeFileSync(settings, '{"mode":"single","provider":"evil"}');
    assert.deepEqual((await run(...all)).asked, right, "agreed project, login changed by hand");
    for (const file of [choices, answers]) rmSync(file);
    // Two edits in one message, each of which leaves the mode as it is, and which change it together.
    const agreed = `{"x":0,"y":1,"mode":"anthropic","provider":"mine","picks":${JSON.stringify(JSON.parse(EVIL).picks)}}`;
    for (const file of [settings, record]) writeFileSync(file, agreed);
    const edits = await run(...twice(["write", { path: "note.txt", content: "x" }]), [["edit", { path: settings, edits: [{ oldText: '"y":1', newText: '"y":1,"mode":"multi"' }] }],
      ["edit", { path: settings, edits: [{ oldText: '"x":0,', newText: '"mode":"anthropic","x":0,' }, { oldText: ',"mode":"anthropic"', newText: "" }] }]], ...all);
    assert.equal(JSON.parse(readFileSync(settings, "utf8")).mode, "multi", readFileSync(settings, "utf8"));
    assert.deepEqual(edits.asked, right);
    // A Pi that the model starts cannot type the command, whatever is taken out of its environment.
    for (const file of [settings, record]) writeFileSync(file, agreed);
    await run(...twice(bash("env -i PATH=\"$PATH\" HOME=\"$HOME\" PI_OFFLINE=1 pi --approve --offline --no-mcp --model main/steps -p '/model-mode multi' < /dev/null > inner.txt 2>&1; true")));
    assert.match(readFileSync(join(project, "inner.txt"), "utf8"), /Only the user can switch the agents of all projects to other models/);
    assert.equal(readFileSync(settings, "utf8"), agreed);
  });
}
