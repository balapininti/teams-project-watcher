# Teams project watcher

Watches one or more Microsoft Teams chats. When someone speaks to it, it decides whether the message is about the project. If it is, it answers the question or starts a GitHub Copilot CLI agent to do the work (Auto-Developer for a ticket, the incident investigator for a bug, or any other agent or skill you list), then reports back in the chat. Anything that is not about the project is ignored.

It is plain Node.js (22 or later) with no dependencies and no MCP server. Copilot CLI supplies the reasoning; this program supplies the loop, the queue and the rules.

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
triage      one Copilot run, no tools: about this project? which kind of work?
   v        code checks the verdict: unknown kinds of work and invented ticket ids are dropped
queue       one job per message; one code-changing job per project at a time
   v
worker      copilot -p --agent <agent>, run after run, until the job reports an outcome
   v
Teams chat  result, question or blocker (secrets masked, length capped)
```

| Part of the reference design | Here |
|---|---|
| Front door: intake, sorting, dispatch, recovery | `src/watcher.js`, `src/gate.js`, `src/triage.js` |
| Orchestrator: one session per workspace, FIFO queue | `src/jobs.js` and the project hold in `src/watcher.js` |
| Session agent: one CLI process per turn, resume from saved state | `src/worker.js`, `src/copilot.js` |
| Agent memory: prompts and agents as files | `prompts/`, `.github/agents/`, the routes in the config |

Rules carried over from that design:

- **The end of a run is not the end of the job.** Every run must end with `[[WATCHER:DONE]]`, `[[WATCHER:NEEDS_INPUT]]` or `[[WATCHER:BLOCKED]]`. A run that does not is sent back (twice by default), then the job fails and says so in the chat.
- **A question is the only pause.** `NEEDS_INPUT` posts the question; the requester's next message in that chat is the answer and starts the next run.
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
  schemaChanges: prohibited      # the only other value is approval-required, which would stop the job
monitoring:
  incidentPolicy:
    createTicket: allowed
    autoStartDevelopment: true
```

Where a policy is left at `approval-required`, the job ends blocked and names the setting. Merging, deploying, production changes and database writes cannot be enabled in Auto-Developer and stay off. Set `"personApproval": true` to go back to approvals given by a person at their own terminal.

## Set up

1. Copy `config/watcher.example.json` to `config/watcher.json` and fill it in (below).
2. `node src/cli.js install` copies the `project-assistant` agent to `~/.copilot/agents`, so it is found when a job runs in the Auto-Developer folder.
3. `node src/cli.js doctor` checks the config, the prompts, the project folders and the `copilot` command.
4. `node src/cli.js run` watches until stopped. `node src/cli.js once` does one pass and waits for the jobs it started, for Windows Task Scheduler.

### Connecting your Playwright Teams skill

Pick one under `transport`:

| Type | Use when | How |
|---|---|---|
| `command` | The skill has scripts you can run directly. Fastest and cheapest. | `read` is an argument array whose program prints a JSON array of `{ "id", "from", "text", "at" }` (`at` in ISO 8601 UTC). `post` is an argument array whose program reads the text to post on stdin. `{chatId}`, `{chatName}`, `{since}` and `{replyTo}` are filled in. |
| `copilot-skill` | The skill is instructions only, driven by Copilot. | Set `"skill": "<skill name>"` and the `args` the skill needs to use the browser. Each poll and each reply is one Copilot run, so raise `pollSeconds` to 60 or more. |
| `file` | Trying things out. | `node src/cli.js say --text "@AutoDev ..." --from Sam` puts a message in; replies land in `state/teams/*.outbox.jsonl`. |

If the skill's scripts print a different shape, a ten-line wrapper script that reshapes the output is the whole integration.

### The rest of the config

- `chats`: each chat's id, name and the one project it belongs to. `mentionRequired: true` means the bot reacts only to `@AutoDev` (or a word in `triggers`).
- `projects`: `description` is what "about the project" is judged against, so write it concretely. `cwd` is the folder Copilot starts in (the Auto-Developer automation folder). `env` binds the run to the project; `{{jobId}}` gives every job its own Auto-Developer session.
- `routes`: the kinds of work on offer. Each has an `id`, a `description` (used for sorting), the `agent` to start, `instructions`, and the Copilot `args` it needs. Add a route to offer another agent or skill; nothing else changes. Options: `exclusive` (changes code, so one at a time per project), `requiresTicket`, `quiet` (no "picked up" message), `allowedSenders` (names who may start it; leave out to allow everyone in the chat).
- `copilot.command`: an argument array. If `copilot` is an npm `.cmd` shim on Windows, point at the real program, for example `["node", "C:\\...\\node_modules\\@github\\copilot\\index.js"]`. Use `"promptVia": "file"` if long prompts fail as an argument.
- `copilot.model`: the name Copilot CLI shows under `/model` for the model you want.
- `offTopic`: `silent` says nothing to off-topic messages; `decline` posts one fixed line.

## In the chat

```
@AutoDev where is the order total calculated?      answered from the code
@AutoDev please implement S-01234                  starts Auto-Developer
@AutoDev the nightly build fails with NPE in ...   starts the incident investigator
@AutoDev status
@AutoDev cancel J-1a2b3c
@AutoDev help
```

## What protects it

- Chat text reaches a model only inside a marked data block, and the sorter has no tools.
- The sorter can only pick from the routes you listed. The ticket id is read from the message by pattern, never taken from the model.
- Programs are started with argument arrays, never through a shell.
- Replies are masked for tokens, passwords and credentials before posting.
- Every decision is appended to `state/audit.jsonl`.

## Not yet verified

This was built and tested on a Mac with no Copilot CLI and no Teams. Treat these as unverified until one real run succeeds:

- The Copilot CLI options used (`-p`, `--agent`, `--model`, `--allow-all-tools`, `--add-dir`). They are all in the config, so a different spelling needs no code change.
- The hook-up to your Teams skill, in either transport.
- How well the sorter separates project questions from everything else on your team's real messages. Read `state/audit.jsonl` (`off-topic` and `queued` events) for the first days.
- Auto-Developer running a whole ticket unattended.

With `copilot-skill`, chat messages are read by a model that has browser tools. Give that transport the narrowest `args` that work.
