# Pi Workforce

*A skill tells an AI what to do. An employee knows what to do, refuses to do anything else, and can prove it did the job.*

> **ALSO AVAILABLE FOR:** [Claude Code](https://github.com/odysseyalive/claude-workforce) and [OpenCode](https://github.com/odysseyalive/opencode-workforce).

You use one AI assistant for everything. It writes the copy, debugs the build, reviews the design. It does all of it, and none of it well enough. You've probably noticed already: you switch models in the middle of a session without thinking about it, because the coder can't write and the writer can't debug.

Pi Workforce turns that instinct into a company. One command installs a team, each with a handbook and a lane to stay in, and you hire the rest as your project needs them. By default every employee runs on the model you already picked in Pi; an opt-in Anthropic mode can give each default agent its own model from one shared map. Or pick three models yourself, one for coding, one for design and one for everything else. Nothing closes on a claim alone: not "looks good," evidence has to show up.

> **PAIRS WELL WITH:** [e2e-proof-mcp](https://github.com/odysseyalive/e2e-proof-mcp) (formerly playwright-mcp). Web-facing employees are the hardest to hire, because clicking around a page rarely leaves behind a clean pass-or-fail signal the way finished code does. This tool records you logging into a site once, then turns that recording into a repeatable test the employee can run, so the proof is a test that passes, not a model's say-so. It also opens and reads web pages for them.

> [!TIP]
> 😎 **If Pi Workforce is part of your workflow, [give it a star](https://github.com/odysseyalive/pi-workforce).** It helps other people find the project.
>
> [![GitHub stars](https://img.shields.io/github/stars/odysseyalive/pi-workforce?style=social)](https://github.com/odysseyalive/pi-workforce)

![A conductor standing before a diverse orchestra in a warm-lit hall, hands raised mid-gesture, directing many specialists](assets/images/conductor.png)

## Contents

- [Install](#install)
- [Cheat sheet](#cheat-sheet)
- [Quick start](#quick-start)
- [Commands worth knowing](#commands-worth-knowing)
- [Convert a Claude project](#convert-a-claude-project)
- [Uninstall](#uninstall)
- [Why This Exists](#why-this-exists)
- [Known limits](#known-limits)
- [The Full Theory](#the-full-theory)
- [Standing on Shoulders](#standing-on-shoulders)
- [License](#license)

## Install

One command, and the same one updates it later. You need [Pi](https://pi.dev), Python 3 and `curl`.

Current release: v1.5.2.

Linux / macOS:
```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)"
```

The first install asks one question: personal or project. Personal puts one copy in `~/.pi/agent/` and serves every project you open. Project puts it in that project's `.pi/` folder, so it travels with a clone.

You can have both. Your personal copy is then the one that runs, and Pi tells you so when it starts.

It never writes to `.claude/` and never edits your `CLAUDE.md`. If you already have an agent with one of our names, or you've edited one of ours, yours is kept.

To see every file before anything is written, do a dry run. For a personal install:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)" -- --user --dry-run
```

For the project folder you're in:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)" -- --project . --dry-run
```

You get 13 agents (a lead, coder, writer, designer, tester, researcher, reviewer and a few more) and 30 skills.

To update later, type this inside Pi:

```text
/workforce update
```

Then load the new version:

```text
/reload
```

## Cheat sheet

Four things to know. Type these inside Pi.

### 1. Pick a provider and a model

A provider is the company whose AI you use. Log in once, and Pi remembers it:

```text
/login
```

Choose how you want to log in, with an account or an API key, and then the provider. Next, pick a model:

```text
/model
```

You see the models from the providers you're logged in to. Press `Ctrl+S` on one to make it the default for new sessions.

**Connecting to Claude? Use an API key, not your Claude subscription.** Anthropic says the subscription login is [meant for Claude Code and its own apps](https://code.claude.com/docs/en/legal-and-compliance), and that it can enforce this without notice. An API key is the safe way in, and you pay per token for what you use.

Create a key in the [Claude Console](https://platform.claude.com/settings/keys). Then run this in a normal terminal, not inside Pi, and paste the key when it asks:

```bash
pi auth login anthropic --api-key
```

This keeps the key in Pi. Don't put it in your shell settings, such as `~/.zshrc`. Claude Code can find it there too, and once it uses the key, you pay per token instead of using your Claude plan. And never paste a key into a chat.

### 2. Choose the mode for your agents

The mode decides which model your agents use and which login pays for it. That makes it a choice about quality and money.

**Single mode** is the default. Every agent uses the same model as your session:

```text
/model-mode single
```

**Anthropic mode** gives most of the default agents a Claude model that fits their job. A few, such as the juror that checks answers, stay on your session's model. Add your Anthropic API key first, as shown in part 1. Then switch:

```text
/model-mode anthropic
```

Pi tells you who bills you when you switch. An API key is billed per token, separately from any Claude plan you have.

You can also reach the Claude models through another login you have in Pi. Replace `radius` with yours:

```text
/model-mode anthropic --provider radius
```

**Multi mode** uses three models that you pick yourself: one for coding, one for design and web pages, and one for everything else. It's worth it when you have more than one login, or when one model writes your best code and another makes better pages:

```text
/model-mode multi
```

The first time, Pi asks you for the three models and shows every model your logins offer. Type a few letters to search. Your picks are saved for all your projects, so after that the same command switches right away. To pick again:

```text
/model-mode multi choose
```

Each pick is paid through the login you chose it from.

To see the mode you're in and the model each agent uses:

```text
/model-mode status
```

Your own session never changes with the mode. Agents that are already running keep the model they started with.

### 3. Read the work list

The work list is what you asked for and what isn't finished yet. You don't fill it in. Just ask, and each request becomes a row. It shows above the prompt while there's work, and you can open it any time:

```text
/workforce
```

| A row says | What it means |
| --- | --- |
| `open` | Still to do |
| `waiting` | An agent is working on it, or Pi waits for your answer |
| `held` | You told Pi to wait with it. Type `go` when Pi is idle, and it starts. If Pi had just asked you something else, it says the work is still held, and the next `go` starts it |
| `blocked` | It needs something from you or from outside |
| `decision` | It's a question only you can answer |

Finished rows disappear. Each session has its own list, and a new session starts with an empty one. To carry your rows over, you need a handoff.

### 4. Hand off, then pick up again

A handoff saves your work so a new session can continue it. Write one before you close Pi, before you start fresh with `/new`, when a session has become long, or when you stop for the day.

**To save**, type:

```text
/handoff
```

It writes down what's done, what isn't committed yet, the next step and the questions waiting for you. It stops the agents and scripts this session started and notes how to restart them. It doesn't commit anything.

**To pick up**, open Pi in the same project and say:

```text
continue from the handoff
```

Pi doesn't remind you that a handoff is waiting, so you have to say it.

**Your work list comes along.** This is how it moves:

1. When you save, every unfinished row goes into the handoff. A row with several things in it is split up.
2. When you pick up, each item is a row on the new session's work list.
3. Questions come back as `decision` and wait for your answer.
4. The session works through the rows and ticks them off.

The model you used comes back too, and a line starting with `Model from the handoff:` tells you so. If you already chose another model, or you're not logged in to that provider, Pi doesn't switch and tells you why.

You can pick up a handoff once. After that, its rows live in the new session. Handoffs are kept in `.pi/workforce/jobs/` and aren't put in git, so they stay on this computer.

Text you put between `<!-- origin: user | immutable: true -->` and `<!-- /origin -->` is left alone by Pi's write and edit tools; shell commands are not checked.

## Quick start

Open a project in Pi. If you chose a project install, trust the project when Pi asks. Then:

1. **Ask for something real.** Say it the way you'd say it to a person: "fix the login bug, then write the release note." The session is told to hand the code to the coder and the prose to the writer.
2. **Watch them work.** Press `↓` from the prompt. Every running agent is in the list with the job it's doing. `Enter` opens one, and you can read along or type to it. `x` stops it, `Esc` takes you back.
3. **Set something aside.** If you want a request left alone for now, say so ("only do the first one, then stop"), and it stays untouched until you write again.
4. **Meet the team.** This lists who you have. When a job keeps coming up that nobody owns, hire for it.

```text
/org
```

### Reading the lines under an answer

After each answer you'll see two dimmed lines. The first says how many things were read. The second says what kind of check the job needed, and whether anyone did it.

Some answers also go to a juror, an agent that had no part in the work. You get its verdict and the reason for it. If the juror couldn't reach a verdict, it says so. No verdict doesn't count as a pass.

When you ask about the cause of something outside your project, and nobody has looked outside it, the session is told once to go search the web. That goes for the agents too.

## Commands worth knowing

Inside Pi, besides the ones in the [cheat sheet](#cheat-sheet):

| Type this | What it does |
| --- | --- |
| `↓` from the prompt | Opens the list of running agents. `←` / `→` switches to running scripts |
| `/org` | Shows your agents and what each one is for |
| `/subagent-stop` | Lists running agents. Add an id to stop one |
| `/blueprint` | Writes a plan without building it |
| `/workforce update` | Updates Pi Workforce |

The rest runs in a terminal, through a small program called `pwf`. Run these inside your project's folder. They're written for a personal install; for a project install, replace `~/.pi/agent/workforce/bin/pwf` with `.pi/workforce/bin/pwf`.

Is the install complete and unchanged?

```bash
~/.pi/agent/workforce/bin/pwf verify --user
```

For a project install, use this one instead:

```bash
.pi/workforce/bin/pwf verify --project .
```

What does this project have?

```bash
~/.pi/agent/workforce/bin/pwf audit survey --project .
```

Is a role missing?

```bash
~/.pi/agent/workforce/bin/pwf audit design --project .
```

Hire an agent. Change the name, the description and the tools to fit the job:

```bash
~/.pi/agent/workforce/bin/pwf hire --name release-notes --description "Draft release notes" --tools read --project .
```

`hire` writes a handbook to `.pi/agents/` in your project. Open it and fill in the real check, because that's the part nobody can guess for you. Every command and option is in [COMMANDS.md](COMMANDS.md).

## Convert a Claude project

Already have a project set up for Claude Code? Inside Pi, say "convert this Claude project to Pi," or type:

```text
/skill:convert-claude
```

It shows you the plan first, in plain words, and waits for your yes. Your `.claude/` folder isn't changed, and the project keeps working in Claude Code.

Skills, agents, commands and MCP servers come over. Secrets don't. They're replaced by placeholders and never printed, and you set those variables yourself.

Hooks and deny rules come over too, if you say yes. They aren't advice to the model. A hook that says no stops the tool call, for the main session and for its agents. When you open a project that came with hooks, such as one you downloaded, Pi shows you the commands and asks before any of them run.

Commit `.pi/workforce/claude-hooks.json` after converting. Without it a clone or a second worktree has no hooks, and Pi says so when you start.

You can do the same from a terminal, inside the project's folder.

Show the plan and write nothing:

```bash
~/.pi/agent/workforce/bin/pwf convert --project . --text
```

Convert, without the hooks:

```bash
~/.pi/agent/workforce/bin/pwf convert --project . --apply
```

Convert and bring the hooks and deny rules. It asks you to type yes:

```bash
~/.pi/agent/workforce/bin/pwf convert --project . --apply --accept-hooks
```

Approve the hooks of a project someone else converted. This asks for a yes too:

```bash
~/.pi/agent/workforce/bin/pwf convert --project . --approve-hooks
```

Test the result. This runs the hooks you approved once:

```bash
~/.pi/agent/workforce/bin/pwf convert --project . --check
```

Go on without the list of hooks when it's gone for good:

```bash
~/.pi/agent/workforce/bin/pwf convert --project . --forget-hooks
```

Take the conversion back out:

```bash
~/.pi/agent/workforce/bin/pwf convert --project . --undo
```

A few things wait for a separate yes, each with its own flag:

- `--accept-agents-md` adds your Claude instructions to `AGENTS.md`
- `--accept-org-chart` writes an org chart proposed from the converted agents
- `--accept-model-rows` keeps the models those agents used, for when you switch on Anthropic models
- `--copy-handoff NAME` brings over an open handoff

Not everything in the source project has a match in Pi. A hook or rule marked `NOT PROTECTED IN PI` in the plan is not enforced the way it was in Claude Code, so read those lines before you rely on one. The [full list](COMMANDS.md#claude-hooks-and-deny-rules-in-pi) is in COMMANDS.md.

## Uninstall

A personal install:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)" -- --user --uninstall
```

A project install, from inside the project's folder:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)" -- --project . --uninstall
```

It removes only the files it installed. Anything you've changed is kept and named. Each project's records stay in its `.pi/workforce/` folder until you delete it.

## Why This Exists

### One brain can't do every job

![An overwhelmed craftsperson at a cluttered workbench trying to do too many trades at once, while through doorways behind them specialists each work calmly at their own station](assets/images/one-brain-every-job.png)
*The people who actually do those jobs are one room away. We keep handing everything to the one person we already have.*

You ask your AI assistant to write homepage copy, then debug the checkout flow, then review a design comp. It does all three. The copy reads like a machine wrote it because the model that was running is built to write code, not sentences. The design review says "looks good" when the hero image is missing because a code model doesn't know what to look for in a layout. And the debug takes three passes because it's running on a model optimized for prose.

That isn't a broken tool. That's one employee being asked to do marketing, engineering, and QA at the same time. Nobody is good at all three of those things.

### Different brains for different work

We spent two years asking which model was best. [The answer turned out to be a routing problem, not a ranking one.](https://odysseyalive.com/focus/two-brains) The model that writes the strongest prose can't debug a callback. The one that untangles code can't write a sentence a person would say out loud. They are specialties, the same way a surgeon and a plumber both do excellent work and neither can do the other's job.

You already knew this. You switch models by feel. That instinct is right. But managing it by hand means remembering which model is good at what, swapping at the right moment, and hoping you don't forget.

By default Pi Workforce keeps one model: every employee runs on the one your Pi session is using. If you'd rather match the model to the job, `/model-mode anthropic` does that for the whole team, and your own session stays on the model you picked. What Workforce takes off your hands either way is who owns the job, where it stops, and what counts as finished.

### Instructions fade, structure doesn't

There is a second problem, and it compounds the first. Instructions you give at the start of a conversation lose their grip as the conversation grows. Nelson Liu and colleagues [measured this](https://aclanthology.org/2024.tacl-1.9/) (TACL, 2024) and named it "lost in the middle." A model retrieves worst from the middle of a long input and best from its edges. So the rules you wrote at the top are loudest before any work has happened, and faintest by the time the session is making the decisions that actually matter.

Managing by hand works until it doesn't, and the failure is invisible. The assistant stops following a rule it was given an hour ago, and you don't notice because it doesn't announce that it forgot.

![A forest path where breadcrumbs are being eaten by woodland creatures, but ahead the path leads to a warmly lit village of distinct workshops](assets/images/from-breadcrumbs-to-company.png)
*The crumbs get eaten along the way. The workshops don't go anywhere.*

### Name an owner, a scope, a check

The fix is structure, borrowed from how real companies already work.

**Name the owner.** Now someone is responsible. **Name the scope.** Now they won't wander into someone else's job. **Name the check.** Now they have to prove they did the work instead of just claiming it.

A set of instructions with those three things is an employee. A set of employees is a company you can talk to. Your session is the CEO. The install gives you a starting team, `audit design` tells you if one of them is missing, and `hire` adds your own. Each follows a handbook. Each stays inside a lane.

### Breaking out of the tunnel vision

![A craftsperson hunched over a workbench peering through a magnifying loupe at a tiny mechanism, completely absorbed, while the wall behind them has a large obvious crack. Through an open window, a second figure outside points directly at the crack the focused worker cannot see](assets/images/tunnel-and-outside-eye.png)
*You look through the loupe long enough, you stop seeing the crack in the wall. Someone who just walked up sees it right away.*

A model deep in a task locks onto its first reading and stops questioning it. Kumaran et al. [measured it](https://www.nature.com/articles/s42256-026-01217-9) in *Nature Machine Intelligence* (2026): when a model can see its own first answer, the odds that it changes its mind drop by 71%. Sharma et al. at Anthropic [documented sycophancy](https://arxiv.org/abs/2310.13548), models telling users what they want to hear, and Perez et al. [found it gets worse](https://arxiv.org/abs/2212.09251) as models get bigger. Jhaveri et al. [showed confirmation bias](https://arxiv.org/abs/2604.02485) in hypothesis exploration. Put those together and you get a model that walks confidently in the wrong direction.

We measured it on Claude Workforce, the project this one came from. Ten tunnels, ten wrong readings. Nine of the ten escapes came from outside the turn that formed the reading. Zero came from the model noticing on its own.

So the fix is never "look again." Pi Workforce works out what kind of evidence each request needs, then checks whether any was gathered before it accepts "done." If it wasn't, the work goes back once. Then a juror who had no part in the work can read the request, the answer, and the tool record. A no sends the work back with the reason, and you see the verdict either way.

### "Done" means proven

![A craftsperson holding a finished piece up to a measuring gauge on the wall that reads PASSED, with completed items tagged green in a row on the bench and one rejected piece tagged red set apart](assets/images/done-means-proven.png)
*You can think it's ready all day. It still has to pass the gauge.*

This is the part that separates the system from a prompt template. Every employee should name something that proves the work is finished: a command that returns successful, a set of tests that pass, a file that has to exist. Work that can't be checked by a command can be checked against a written catalog, a list of specific tells a reviewer grades against. *"Does this read as machine-written?"* is a matter of opinion. *"Does this trip three of these twelve specific tells?"* is close to mechanical.

Nothing closes on a claim alone. The gate wants a successful tool call of the right kind first. That's a floor, not a guarantee, so name a real check in every handbook you write. An honest "not proven yet" beats a department that rubber-stamps itself.

## Known limits

- **The check is a floor.** It can tell that a test ran or a page was opened. It can't tell whether that was the right test. The juror helps, but it doesn't read every answer. A real check in each handbook is still on you.
- **A web page needs a browser tool.** Without e2e-proof-mcp or something like it, browser checks are reported as unavailable, not as passed.
- **You may have to wait.** Four agents run at once on one computer, across all your Pi sessions, and the rest wait their turn. Heavy jobs such as video or 3D rendering wait in a line too. Set `PI_WORKFORCE_SUBAGENTS` to change the number of agents.
- **Agents have a step limit.** On a long job, one can stop with part of it done. It says so, and you can open it in the list and tell it to go on. Finished agents stay there for about five minutes.
- **The first edit can be stopped once.** If the main session starts changing files without handing the job to anyone, it's told to hand it over. If no agent fits, it tries again and goes ahead.
- **Deny rules cover Pi's file tools, not the shell.** A rule against reading `.env` stops the read tool. It doesn't stop `cat .env`. A rule against a shell command, such as `rm`, stops the usual ways to run it. It's a strong hint, not a sandbox: a script can still do the same thing under another name.
- **The agent list needs Pi's normal terminal screen.** In print or JSON mode there's no list, and a session waits for each agent to finish.
- **An older project copy can stop Pi.** If you have a personal copy too, Pi stops with `Tool "subagent" conflicts with`. The project's copy is then version 1.3.0 or older. Update it from the project's folder:

  ```bash
  bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/pi-workforce/main/install)" -- --project .
  ```

## The Full Theory

Everything behind these ideas is written out in the [Claude Workforce doctrine](https://github.com/odysseyalive/claude-workforce/blob/main/DOCTRINE.md), the project this one was ported from: the document hierarchy borrowed from Sam Carpenter's *Work the System*, the minimal instruction shape Boris Cherny argues modern models need, the measurement that set the three-tier ceiling before a line of code was written, the evaluators that grade against a written catalog instead of taste, and the honest parts stated without cushioning.

It is written for Claude Code, and things work differently here. Every employee runs on your session's model unless you switch that on, and your `CLAUDE.md` is never edited or deleted.

### Further Reading

- [Two Brains: Why Dynamic Model Routing Beats Picking One AI](https://odysseyalive.com/focus/two-brains). The routing insight underneath this project.
- [Context Is the Interface](https://odysseyalive.com/focus/context-is-the-interface). Why what you show a model before you speak matters more than what you say.
- [Your AI Has Amnesia](https://odysseyalive.com/focus/your-ai-has-amnesia). Why assistants forget instructions, and why a cold reader can test a handbook its author can't.

## Standing on Shoulders

This project has two intellectual parents, and they disagree on almost everything.

**Sam Carpenter** wrote [*Work the System*](https://www.workthesystem.com), and the document hierarchy holding this project together is his: Strategic Objective at the top, operating principles underneath, working procedures at the bottom. Every decision conforms to the layer above it. So is his conviction that a procedure must be written for someone who has never seen the job, and that when work goes wrong the document is at fault.

**Boris Cherny** built [Claude Code](https://docs.anthropic.com/en/docs/claude-code), and his argument runs the other direction: modern models need the task, the guardrails, and the exit criteria, nothing more. Over-specifying steps is how experienced engineers hobble models that are already smarter than the instructions they're being given.

Both are right, for different readers. Carpenter is right for workers executing cold, with no history and nobody to ask. Cherny is right for coordinators reasoning about how to get something done. That disagreement settled the shape of the handbooks: ICs get procedures, leads get charters, and neither side had to win.

### People

Special thanks to **Joe Loudermilk**, who helped me understand why giving an LLM a second opinion opens doors. That conversation started everything the agent system became. There is a direct line from that moment to the adversarial panels the audit runs today.

Special thanks to **Wouter Dieters**, who helped me connect organizational theory to agency. An agent behaves differently once it has a role, a scope it won't leave, a check to pass, and someone it answers to. That observation is the design.

Thanks to **Sjoerd Tiemensma**, who convinced me to toss CLAUDE.md in favor of more agency. Thanks to **Jeff Polack**, who pointed out that this should support a personal install. Thanks to **Goda Go**, who never stops saying *save everything*. Thanks also to [**Autonomee**](https://www.skool.com/autonomee/about?ref=ab20c334980842ac864a041f7c84f88c) for hooking together some of the sharpest minds in the business.

## License

MIT. See [LICENSE](LICENSE).
