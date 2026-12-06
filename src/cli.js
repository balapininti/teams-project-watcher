#!/usr/bin/env node
/** teams-watcher: run | once | status | doctor | say | install */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createCopilot, spawnCollect } from './copilot.js';
import { Jobs } from './jobs.js';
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

function build() {
  const cfg = loadConfig(configPath);
  const runCopilot = createCopilot(cfg);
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
    const jobs = new Jobs(cfg.stateDir).list.map(({ id, project, routeId, ticket, status, requester, updatedAt, result }) => ({ id, project, route: routeId, ticket, status, requester, updatedAt, result }));
    console.log(JSON.stringify({ ok: true, jobs }, null, 2));
    return;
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
      for (const name of ['triage', 'work', ...(cfg.transport.type === 'copilot-skill' ? ['teams-read', 'teams-post'] : [])]) {
        const file = path.join(cfg.promptsDir, `${name}.md`);
        checks.push({ check: `prompt ${name}`, ok: fs.existsSync(file), detail: file });
      }
      for (const [id, project] of Object.entries(cfg.projects)) checks.push({ check: `project ${id} folder`, ok: fs.existsSync(project.cwd), detail: project.cwd });
      const [file, ...rest] = cfg.copilot.command;
      const version = await spawnCollect(file, [...rest, '--version'], { timeoutMs: 20_000 });
      checks.push({ check: 'copilot command', ok: version.code === 0, detail: version.code === 0 ? version.stdout.trim().split('\n')[0] : `could not run ${cfg.copilot.command.join(' ')}: ${version.stderr.trim().slice(-200)}` });
    }
    console.log(JSON.stringify({ ok: checks.every((entry) => entry.ok), checks }, null, 2));
    process.exitCode = checks.every((entry) => entry.ok) ? 0 : 2;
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

  run       watch the chats until stopped
  once      one pass, then wait for the jobs it started (for Task Scheduler)
  status    jobs and their states, as JSON
  doctor    check the config, prompts, project folders and the copilot command
  say       file transport only: --text "<message>" [--from <name>] [--chat <id>]
  install   copy the project-assistant agent to ~/.copilot/agents`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(2);
});
