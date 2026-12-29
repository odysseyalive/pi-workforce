import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHost, fakeSession, isolated } from "./jury-host.ts";

const FOUR = ["cause-from-the-record", "own-part-first", "proportional-fix", "no-self-caused-fix-as-a-choice"];
const jury = (project: string, name: RegExp) => {
  const dir = join(project, ".pi", "workforce", "jury");
  return readFileSync(join(dir, readdirSync(dir).find((file) => name.test(file))!), "utf8");
};

test("an incident adds its four questions to the one juror run and opens no channel", { concurrency: false }, async (t) => {
  const box = isolated(t);
  const host = await createHost(box.project, fakeSession("ses-incident"));
  await host.ask("What is the root cause of the lantern crash?");
  await host.reply("The root cause was the timeout.");
  const prompts = box.prompts();
  assert.equal(prompts.length, 1, "one juror run");
  assert.match(prompts[0], /^kinds: .*incident/m);
  for (const name of FOUR) assert.match(prompts[0], new RegExp(`^- ${name}: `, "m"));
  assert.match(prompts[0], /^unopened channels: hearing \(/m, "the questions are no channels");
  const record = JSON.parse(jury(box.project, /\.jsonl$/).trim());
  assert.deepEqual(record.docket.slice(-4), FOUR);
  await host.emit("session_shutdown");
});

test("an ordinary ask gets none of the four", { concurrency: false }, async (t) => {
  const box = isolated(t);
  const host = await createHost(box.project, fakeSession("ses-ordinary"));
  await host.ask("Check this question: what is 17 times 23? Just the number.");
  await host.reply("391");
  assert.equal(box.prompts().length, 1);
  for (const name of FOUR) assert.ok(!box.prompts()[0].includes(name), name);
  await host.emit("session_shutdown");
});

test("a held check of an incident keeps the four questions", { concurrency: false }, async (t) => {
  const box = isolated(t);
  const host = await createHost(box.project, fakeSession("ses-held"));
  await host.ask("What is the root cause of the lantern crash?");
  box.busy("ses-held", true);
  await host.reply("The root cause was the timeout.");
  assert.equal(box.prompts().length, 0);
  const [held] = JSON.parse(jury(box.project, /pending\.json$/)).entries;
  assert.deepEqual(held.seats.slice(-4), FOUR);
  assert.deepEqual(held.missing, ["hearing"]);
  assert.ok(!held.useSenses.some((sense: string) => FOUR.includes(sense)));
  box.busy("ses-held", false);
  await host.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
  for (let wait = 0; !box.prompts().length && wait < 400; wait += 1) await new Promise((done) => setTimeout(done, 10));
  assert.equal(box.prompts().length, 1);
  for (const name of FOUR) assert.match(box.prompts()[0], new RegExp(`^- ${name}: `, "m"));
  await host.emit("session_shutdown");
});
