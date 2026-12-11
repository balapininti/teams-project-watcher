# Teams project watcher

Watches one or more Microsoft Teams chats. People ask in their own words; they never need to know which agent or skill is behind the answer. A custom Copilot agent, the front desk, reads each message addressed to the bot, decides whether it is about the project, and picks the agent that should handle it (Auto-Developer for a ticket, the incident investigator for a bug, or any other custom agent it can find). The watcher starts that agent and reports back in the chat. A message that is not about the project's work gets one polite line saying so.

It has two halves:

- **The front desk** (`.github/agents/teams-watcher.agent.md`) is a custom Copilot agent. It does the judging: is this about the project, and which agent fits.
- **The loop** (`src/`) is plain Node.js (22 or later) with no dependencies and no MCP server. An agent run ends, so something has to keep watching: the loop polls the chats, starts the front desk for each new message, checks its decision, queues the work, starts the chosen agent, and posts the result.

## Try it without Teams or Copilot

```
npm test
npm run demo
```

The demo plays a short chat through the real loop, with a file standing in for Teams and a script standing in for Copilot CLI.

## How it works

```
Teams chat
   |  read (your Playwright Teams skill)
   v
gate        code: own message? addressed to the bot? a command? an answer to a waiting job?
   v
front desk  the teams-watcher agent: about this project? which agent on offer fits?
   v        code checks the decision: it must be on the list; ticket ids come from the message only
queue       one job per message; one code-changing job per project at a time
   v
worker      copilot -p --agent <agent>, run after run, until the job reports an outcome
   v
Teams chat  result, question or blocker (secrets masked, length capped)
```

| Part of the reference design | Here |
|---|---|
| Front door: intake, sorting, dispatch, recovery | the `teams-watcher` agent, `src/watcher.js`, `src/gate.js`, `src/triage.js`, `src/capabilities.js` |
| Orchestrator: one session per workspace, FIFO queue | `src/jobs.js` and the project hold in `src/watcher.js` |
| Session agent: one CLI process per turn, resume from saved state | `src/worker.js`, `src/copilot.js` |
| Agent memory: prompts and agents as files | `prompts/`, `.github/agents/`, the routes in the config |

Rules carried over from that design:

- **The end of a run is not the end of the job.** Every run must end with `[[WATCHER:DONE]]`, `[[WATCHER:NEEDS_INPUT]]` or `[[WATCHER:BLOCKED]]`. A run that does not is sent back (twice by default), then the job fails and says so in the chat.
- **A question is the only pause.** `NEEDS_INPUT` posts the question; the requester's next message in that chat is the answer and starts the next run, unless it clearly asks for something else (see "What a job knows about the chat").
- **Runs own nothing.** Each run is a fresh `copilot -p` process that receives the conversation so far. If the watcher dies, its running jobs are queued again on the next start and told to check what is already done.
- **One message, one job.** Handled messages are checkpointed one at a time, and a job is keyed by its message, so a message delivered twice does not start two jobs.
- **Limits.** 60 minutes per run, 240 per job, 60 for an unanswered question, two jobs at once. All are under `limits` in the config.

## No person approval

`"personApproval": false` (the default) tells every job that nobody approves anything: it goes ahead as soon as the automated gates its agent requires have passed (independent plan evaluation, tests, automated and independent code review). Those gates are not removed.

Auto-Developer enforces its approvals in code, so the project must also be set to run without them. In each `projects/<id>/project.yaml`:

```yaml
policies:
  createPR: allowed
  createDefect: allowed
  updateTicket: allowed
  publishDocs: allowed           # documents to the wiki, through your wiki skill
  confirmPlan: allowed           # nobody confirms the plan; its two independent evaluations decide
  schemaChanges: prohibited      # the only other value is approval-required, which would stop the job
monitoring:
  incidentPolicy:
    createTicket: allowed
    autoStartDevelopment: true
```

Where a policy is left at `approval-required`, the job ends blocked and names the setting. Merging, deploying, production changes and database writes cannot be enabled in Auto-Developer and stay off. Set `"personApproval": true` to go back to approvals given by a person at their own terminal.

## When you answer yourself

The watcher posts from your Teams account, because the Teams skill uses your signed-in browser. So when you type in a watched chat, your message and the watcher's come from the same person. The watcher tells them apart by the reply prefix (`[AutoDev]`): a message from you without it is you typing.

Set `"owners": ["<your Teams display name>"]`. Then, per chat:

| What happens | What the watcher does |
|---|---|
| You type a message to people in the chat (not to the bot) | Pauses that chat and posts one line saying you are answering and how to hand it back. |
| You, or it, are asked `@AutoDev pause` by an owner | The same. |
| Anyone writes while it is paused | Nothing: no sorting, no new work, no replies, and answers to its open questions are not taken. |
| A job that was already running finishes | The work completes, but its reply is kept and not posted. |
| An owner writes `@AutoDev resume` | It says it is watching again, posts the replies it kept, and gives any open question its full time again. |

- Speaking to the bot (`@AutoDev where is ...`) does not pause it, so you can still use it yourself.
- Messages sent while it was paused are not picked up afterwards; people send them again.
- Only an owner can pause or resume. With no `owners` set, typing never pauses it, and anyone in the chat can use the two commands.
- The pause is per chat and is saved, so it survives a restart.
- `takeover.resumeAfterMinutes` ends a pause by itself after that long; the default, `null`, waits for the command. `pauseCommand`, `resumeCommand`, `announce` and `pauseOnOwnerMessage` are under `takeover` too.

## Set up

1. Copy `config/watcher.example.json` to `config/watcher.json` and fill it in (below).
2. `node src/cli.js install` copies the watcher's agents to `~/.copilot/agents`, so `project-assistant` is found when a job runs in the Auto-Developer folder.
3. `node src/cli.js doctor` checks the config, the prompts, the project folders, that every agent a job would start can be found, and the `copilot` command. `node src/cli.js agents` lists what is on offer in each project.
4. `node src/cli.js run` watches until stopped. `node src/cli.js once` does one pass and waits for the jobs it started, for Windows Task Scheduler.

### Connecting your Playwright Teams skill

Pick one under `transport`:

| Type | Use when | How |
|---|---|---|
| `command` | The skill has scripts you can run directly. Fastest and cheapest. | `read` is an argument array whose program prints a JSON array of `{ "id", "from", "text", "at" }` (`at` in ISO 8601 UTC). `post` is an argument array whose program reads the text to post on stdin. `{chatId}`, `{chatName}`, `{since}` and `{replyTo}` are filled in. |
| `copilot-skill` | The skill is instructions only, driven by Copilot. | Set `"skill": "<skill name>"` and the `args` the skill needs to use the browser. Each poll and each reply is one Copilot run, so raise `pollSeconds` to 60 or more. |
| `file` | Trying things out. | `node src/cli.js say --text "@AutoDev ..." --from Sam` puts a message in; replies land in `state/teams/*.outbox.jsonl`. |

If the skill's scripts print a different shape, a ten-line wrapper script that reshapes the output is the whole integration.

### How the watcher finds agents

Copilot CLI finds a custom agent in two places only: `.github/agents` of the folder it is started in, and `~/.copilot/agents`. The watcher looks in the same places, so it offers exactly what Copilot can start:

| Where | Found when |
|---|---|
| `<project cwd>/.github/agents` | Always. With `cwd` set to the Auto-Developer folder, this is how its agents are found. |
| Each folder in `discovery.dirs` | You list it: another repository with `.github/agents` in it, or an agents folder. Jobs for those agents start in that repository. |
| `~/.copilot/agents` | `discovery.userAgents` is true (the default). |

The folders are read again for every message, so an agent added later is on offer without a restart or a config change.

There are two ways an agent gets used:

- **A route** (under `routes`) is written by you and says what the agent may do: its permissions (`args`), whether it changes code (`exclusive`), whether it needs a ticket, and who may start it. Anything that changes code, tickets or pull requests needs a route.
- **A discovered agent** has no route. It is offered under its own description, started with no extra permissions (`discovery.args`, empty by default) and told to change nothing. Use `discovery.exclude` for agents that should never be started from chat, such as reviewers that only make sense inside another agent's work.

`node src/cli.js agents` shows both, and whether each can be found.

### The rest of the config

- `chats`: each chat's id, name and the one project it belongs to. `mentionRequired: true` means the bot reacts only to `@AutoDev` (or a word in `triggers`).
- `projects`: `description` is what "about the project" is judged against, so write it concretely. `cwd` is the folder Copilot starts in (the Auto-Developer automation folder). `env` binds the run to the project; `{{jobId}}` gives every job its own Auto-Developer session.
- `routes`: the kinds of work you have set up. Each has an `id`, a `description` (what the front desk sorts by), the `agent` to start, `instructions`, and the Copilot `args` it needs. `label` is what "help" shows people in the chat; ids and agent names are never shown. `cwd` starts the job in another folder than the project's. Options: `exclusive` (changes code, so one at a time per project), `requiresTicket`, `quiet` (no "picked up" message), `allowedSenders` (names who may start it; leave out to allow everyone in the chat).
- `copilot.command`: an argument array. If `copilot` is an npm `.cmd` shim on Windows, point at the real program, for example `["node", "C:\\...\\node_modules\\@github\\copilot\\index.js"]`. Use `"promptVia": "file"` if long prompts fail as an argument.
- `copilot.model`: the name Copilot CLI shows under `/model` for the model you want.
- `offTopic`: `decline` (the default) answers a message that is not about the project with one fixed, polite line; `silent` says nothing. Either way only messages addressed to the bot are considered.
- `copilot.triageAgent`: the front-desk agent, `teams-watcher` by default. It is started in the watcher's own folder, where its file lives.

## Seeing what a job is doing

A job has no terminal of its own, so everything it is asked and everything it prints is written, as it happens, to `state/logs/<job id>.log` (the front desk's sorting goes to `state/logs/triage.log`).

```
node src/cli.js logs --follow            in a second window: follows whichever job is writing, and moves to the next one
node src/cli.js logs J-1a2b3c            the end of one job's log;  --lines 200 for more;  "logs triage" for the sorting
node src/cli.js run --verbose            the watcher's own window also prints every line the jobs print
node src/cli.js status                   the last 20 jobs: state, minutes in it, what was asked, the result, the log file
```

Each run in a log starts with the exact prompt it was given (`----- asked -----`), then its output, then how it ended and after how long. How much a run prints while it works is up to Copilot CLI; if the log shows only the final answer, add the Copilot option that prints more to `copilot.baseArgs`. The logs hold chat text and are not masked; they stay in `state/`, which git ignores.

In the chat, `status` lists the open jobs and how long each has been in its state. A question such as "are you looking into the outage?" is answered from the job list too.

## What a job knows about the chat

- **The chat before the request.** The watcher keeps the last messages of each chat (chatter not addressed to it and its own replies included) and shows the newest `limits.contextMessages` (12 by default) to the front desk and to the job, as background. "Start looking into that issue" then means the issue described two messages earlier. Set it to `0` to show a job nothing but its own request.
- **The other jobs of the chat**, with their state and their last message to the chat.
- **A reply is checked before it is taken as an answer.** While a job waits for a person, that person's next message addressed to the bot is shown to the front desk together with the open question. Only when it clearly asks for something else does it start its own job, and the first job keeps waiting. Anything else, and anything the front desk cannot sort, is the answer, as before.

## In the chat

```
@AutoDev where is the order total calculated?      answered from the latest code
@AutoDev please implement S-01234                  "I'm on it (S-01234)", then the pull request links
@AutoDev the nightly build fails with NPE in ...   "I'm on it", then the cause with evidence
@AutoDev orders show wrong totals in production   "I'm on it", then the cause, found on the deployed version
@AutoDev what's a good pizza place?                "Sorry, I can't help with that one..."
@AutoDev status
@AutoDev pause                                     (owner) go quiet in this chat
@AutoDev resume                                    (owner) take the chat back
@AutoDev cancel J-1a2b3c
@AutoDev help
```

## What protects it

- Chat text reaches a model only inside a marked data block. The front desk has read and search tools only.
- The front desk can only pick from what is on offer; anything else is dropped in code. The ticket id is read from the message by pattern, never taken from the model.
- A discovered agent runs with no extra permissions. Only a route you wrote can give an agent the right to change things.
- Every job is told to refresh the code before reading or changing it; for ticket work Auto-Developer fetches and creates the ticket's own branch.
- Programs are started with argument arrays, never through a shell.
- Replies are masked for tokens, passwords and credentials before posting.
- Every decision is appended to `state/audit.jsonl`, and every run's prompt and output to `state/logs/`.

## Not yet verified

This was built and tested on a Mac with no Copilot CLI and no Teams. Treat these as unverified until one real run succeeds:

- The Copilot CLI options used (`-p`, `--agent`, `--model`, `--allow-all-tools`, `--add-dir`). They are all in the config, so a different spelling needs no code change.
- The hook-up to your Teams skill, in either transport.
- That your Teams skill reports the sender of your own messages with the same display name you put in `owners`. If it differs, typing will not pause the watcher; check `from` in what the skill returns.
- Whether Copilot CLI starts a custom agent with `-p` and `--agent` from the watcher folder as assumed, and whether an agent file's `tools` list limits it as intended.
- How well the front desk separates project questions from everything else, and picks between agents, on your team's real messages. Read `state/audit.jsonl` (`off-topic` and `queued` events) for the first days.
- Auto-Developer running a whole ticket unattended.

With `copilot-skill`, chat messages are read by a model that has browser tools. Give that transport the narrowest `args` that work.
