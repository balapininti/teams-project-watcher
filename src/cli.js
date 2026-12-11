#!/usr/bin/env node
/** teams-watcher: run | once | status | logs | doctor | agents | say | install */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilities, locateAgent } from './capabilities.js';
import { loadConfig } from './config.js';
import { createCopilot, spawnCollect } from './copilot.js';
import { Jobs } from './jobs.js';
import { follow, latestLog, logFile, logsDir, tailText } from './runlog.js';
import { acquireLock } from './store.js';
import { createTransport } from './transport/index.js';
import { Watcher } from './watcher.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const command = argv[0] ?? 'help';
const option = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
};
const configPath = option('config') ?? process.env.WATCHER_CONFIG ?? path.join(root, 'config', 'watcher.json');
const log = (line) => console.error(`${new Date().toISOString()} ${line}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const flag = (name) => argv.includes(`--${name}`);

/** For `run --verbose`: every line a job prints, in this window, with the job it belongs to. */
function echo(tag, text) {
  if (tag === 'triage') return;
  for (const line of text.split(/\r?\n/)) if (line.trim()) console.error(`  ${tag} | ${line}`);
}

function build() {
  const cfg = loadConfig(configPath);
  const runCopilot = createCopilot(cfg, { echo: flag('verbose') ? echo : undefined });
  return { cfg, runCopilot, transport: createTransport(cfg, runCopilot) };
}

async function main() {
  if (command === 'run' || command === 'once') {
    const { cfg, runCopilot, transport } = build();
    const release = acquireLock(cfg.stateDir);
    const watcher = new Watcher({ cfg, transport, runCopilot, log });
    let stopping = false;
    const stop = () => {
      if (stopping) process.exit(1);
      stopping = true;
      log('stopping after the current pass; running jobs go back in the queue on the next start');
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
      if (command === 'once') {
        // One bounded pass for a scheduled task: handle new messages and run what they start.
        await watcher.pass();
        await watcher.drain();
      } else {
        log(`watching ${cfg.chats.length} chat(s) every ${cfg.pollSeconds}s as ${cfg.botName}`);
        log(`what each job is asked and prints is in ${logsDir(cfg)}; in a second window: node src/cli.js logs --follow${flag('verbose') ? '' : ' (or start with: run --verbose)'}`);
        while (!stopping) {
          await watcher.pass();
          await sleep(cfg.pollSeconds * 1000);
        }
      }
    } finally {
      release();
    }
    if (stopping) process.exit(0);
    return;
  }

  if (command === 'status') {
    const cfg = loadConfig(configPath);
    const all = new Jobs(cfg.stateDir).list;
    const jobs = (flag('all') ? all : all.slice(-20)).map(({ id, project, routeId, ticket, status, requester, updatedAt, result, turns }) => ({
      id, project, route: routeId, ticket, status, requester, updatedAt,
      minutesInState: Math.round((Date.now() - new Date(updatedAt)) / 60_000),
      asked: String(turns?.[0]?.text ?? '').slice(0, 200), result, log: logFile(cfg, id),
    }));
    console.log(JSON.stringify({ ok: true, shown: jobs.length, total: all.length, jobs }, null, 2));
    return;
  }

  if (command === 'logs') {
    // What a job was asked and what it printed. With no job id: the job that wrote last.
    const cfg = loadConfig(configPath);
    const id = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
    const lines = Number(option('lines') ?? 60);
    const pick = () => (id ? logFile(cfg, id.toLowerCase() === 'triage' ? 'triage' : new Jobs(cfg.stateDir).get(id)?.id ?? id) : latestLog(cfg, { jobsOnly: true }));
    let file = pick();
    if (!file || !fs.existsSync(file)) {
      if (!flag('follow') || id) throw new Error(id ? `No log for ${id} in ${logsDir(cfg)}. "status" lists the jobs.` : `No job has run yet; logs appear in ${logsDir(cfg)}.`);
      console.error('waiting for the first job to start...');
      while (!file) {
        await sleep(1000);
        file = pick();
      }
    }
    console.error(`--- ${file}`);
    process.stdout.write(tailText(file, lines));
    if (!flag('follow')) return;
    // Follow this log; with no job id, move on to whichever job writes next.
    for (;;) {
      const stop = new AbortController();
      const current = file;
      const switcher = id ? null : setInterval(() => {
        const newest = pick();
        if (newest && newest !== current) {
          file = newest;
          stop.abort();
        }
      }, 1000);
      await follow(current, (text) => process.stdout.write(text), { signal: stop.signal });
      clearInterval(switcher);
      console.error(`\n--- ${file}`);
      process.stdout.write(tailText(file, 20));
    }
  }

  if (command === 'doctor') {
    const checks = [];
    let cfg = null;
    try {
      cfg = loadConfig(configPath);
      checks.push({ check: 'config', ok: true, detail: configPath });
    } catch (error) {
      checks.push({ check: 'config', ok: false, detail: error.message });
    }
    if (cfg) {
      for (const name of ['triage', 'triage-waiting', 'work', ...(cfg.transport.type === 'copilot-skill' ? ['teams-read', 'teams-post'] : [])]) {
        const file = path.join(cfg.promptsDir, `${name}.md`);
        checks.push({ check: `prompt ${name}`, ok: fs.existsSync(file), detail: file });
      }
      for (const [id, project] of Object.entries(cfg.projects)) checks.push({ check: `project ${id} folder`, ok: fs.existsSync(project.cwd), detail: project.cwd });
      // Every kind of work must name an agent Copilot can find from the folder the job starts in.
      const frontDesk = path.join(root, '.github', 'agents', `${cfg.copilot.triageAgent}.agent.md`);
      if (cfg.copilot.triageAgent) checks.push({ check: 'front-desk agent', ok: fs.existsSync(frontDesk) || Boolean(cfg.copilot.triageCwd), detail: frontDesk });
      for (const id of Object.keys(cfg.projects)) {
        for (const route of capabilities(cfg, id)) {
          const found = locateAgent(cfg, id, route);
          checks.push({ check: `${id}: ${route.discovered ? 'discovered agent' : 'route'} ${route.id}`, ok: found !== null, detail: found ?? `agent "${route.agent}" is not in ${path.join(route.cwd ?? cfg.projects[id].cwd, '.github', 'agents')} or ~/.copilot/agents` });
        }
      }
      const [file, ...rest] = cfg.copilot.command;
      const version = await spawnCollect(file, [...rest, '--version'], { timeoutMs: 20_000 });
      checks.push({ check: 'copilot command', ok: version.code === 0, detail: version.code === 0 ? version.stdout.trim().split('\n')[0] : `could not run ${cfg.copilot.command.join(' ')}: ${version.stderr.trim().slice(-200)}` });
    }
    console.log(JSON.stringify({ ok: checks.every((entry) => entry.ok), checks }, null, 2));
    process.exitCode = checks.every((entry) => entry.ok) ? 0 : 2;
    return;
  }

  if (command === 'agents') {
    const cfg = loadConfig(configPath);
    const projects = Object.fromEntries(Object.keys(cfg.projects).map((id) => [id, capabilities(cfg, id).map((route) => ({
      id: route.id, agent: route.agent ?? null, source: route.discovered ? 'discovered' : 'route', startsIn: route.cwd ?? cfg.projects[id].cwd,
      mayChangeThings: !route.discovered, found: locateAgent(cfg, id, route) !== null, description: route.description,
    }))]));
    console.log(JSON.stringify({ ok: true, projects }, null, 2));
    return;
  }

  if (command === 'say') {
    // File transport only: drop a message into a chat, to try the watcher without Teams.
    const { cfg, transport } = build();
    if (!transport.say) throw new Error('"say" works with the file transport only.');
    const chat = cfg.chats.find((entry) => entry.id === (option('chat') ?? cfg.chats[0].id));
    if (!chat) throw new Error(`No chat with id ${option('chat')}.`);
    const text = option('text');
    if (!text) throw new Error('Usage: say --text "<message>" [--from <name>] [--chat <id>]');
    console.log(JSON.stringify({ ok: true, message: transport.say(chat, option('from') ?? 'Someone', text) }));
    return;
  }

  if (command === 'install') {
    // Copilot CLI finds agents in the start folder's .github/agents and in ~/.copilot/agents.
    const target = path.join(os.homedir(), '.copilot', 'agents');
    fs.mkdirSync(target, { recursive: true });
    const source = path.join(root, '.github', 'agents');
    const copied = fs.readdirSync(source).filter((name) => name.endsWith('.agent.md'));
    for (const name of copied) fs.copyFileSync(path.join(source, name), path.join(target, name));
    console.log(JSON.stringify({ ok: true, target, copied }));
    return;
  }

  console.log(`teams-watcher <command> [--config <file>]

  run       watch the chats until stopped; --verbose also prints every line the jobs print
  once      one pass, then wait for the jobs it started (for Task Scheduler)
  status    the last 20 jobs (--all for every job): state, minutes in it, what was asked, its log file
  logs      what a job was asked and printed: logs [J-xxxxxx|triage] [--follow] [--lines N]
            with no job id, the job that wrote last; --follow keeps printing, also while the watcher runs
  doctor    check the config, prompts, project folders, every agent a job would start, and the copilot command
  agents    what is on offer in each project: the routes, and the agents found on disk
  say       file transport only: --text "<message>" [--from <name>] [--chat <id>]
  install   copy the watcher's agents to ~/.copilot/agents`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(2);
});
