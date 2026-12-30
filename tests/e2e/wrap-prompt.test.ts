// What the model gets for /wrap and /wrap commit in real Pi, typed as they are and behind /workforce.
// The only login leads to a server in this test. Run: node --test tests/e2e/wrap-prompt.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the words after /wrap reach the text", { timeout: 120000 }, async (t) => {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      bodies.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: any, finish: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.end(chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const root = mkdtempSync(join(tmpdir(), "pwf-wrap-prompt-"));
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });
  const [agent, cwd, home] = ["agent", "project", "home"].map((name) => join(root, name));
  for (const folder of [agent, cwd, home]) mkdirSync(folder);
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: {
    baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, apiKey: "none", api: "openai-completions", models: [{ id: "m" }] } } }));
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    PI_CODING_AGENT_DIR: agent, WORKFORCE_SUBAGENTS_DIR: join(root, "subagents"), WORKFORCE_BG_DIR: join(root, "bg"),
    PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_WORKFORCE_JURY: "off" };
  execFileSync("bash", [join(import.meta.dirname, "..", "..", "install"), "--user"], { env, stdio: "ignore" });

  for (const [typed, want] of [["/wrap", "/wrap "], ["/wrap commit", "/wrap commit"], ["/workforce wrap commit", "/wrap commit"]]) {
    bodies.length = 0;
    // A session that stays open: with -p Pi ends before a message of an extension command is sent.
    const pi = spawn("pi", ["--mode", "rpc", "--no-session", "--model", "local/m"], { cwd, env, stdio: ["pipe", "ignore", "pipe"] });
    const closed = new Promise((resolve) => pi.on("close", resolve));
    let errors = "";
    pi.stderr.on("data", (chunk) => { errors += chunk; });
    pi.stdin.write(JSON.stringify({ id: "1", type: "prompt", message: typed }) + "\n");
    for (let wait = 0; wait < 300 && !bodies.length; wait++) await new Promise((resolve) => setTimeout(resolve, 100));
    pi.kill();
    await closed;
    const said = bodies.flatMap((body) => JSON.parse(body).messages).filter((message: any) => message.role === "user")
      .map((message: any) => typeof message.content === "string" ? message.content : message.content.map((part: any) => part.text ?? "").join(""));
    const prompt = said.find((text: string) => text.includes("Asked for: "));
    assert.ok(prompt, `${typed}: ${bodies.length} requests ${errors}`);
    assert.ok(prompt.includes(`Asked for: \`${want}\``), `${typed}: ${prompt.slice(0, 200)}`);
    // Pi fills in $1 and $@; the shell variables must come through as they are.
    for (const line of ['for PWF in "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/workforce/bin/pwf" .pi/workforce/bin/pwf; do',
      '"$PWF" release --state', 'READY=$("$PWF" release --ready) &&', 'git tag -a "$T" -m "$MESSAGE" "$C"',
      'git push --atomic --no-follow-tags --recurse-submodules=check "$REMOTE" $(echo "$PUSH")', "Only patch, minor or major is a yes."]) assert.ok(prompt.includes(line), line);
  }
});
