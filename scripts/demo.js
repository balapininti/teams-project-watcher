#!/usr/bin/env node
/** A full pass with no Teams and no Copilot: file transport and the stand-in for Copilot CLI. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalise } from '../src/config.js';
import { createCopilot } from '../src/copilot.js';
import { createTransport } from '../src/transport/index.js';
import { Watcher } from '../src/watcher.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const example = JSON.parse(fs.readFileSync(path.join(root, 'config', 'watcher.example.json'), 'utf8'));
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-watcher-demo-'));
const cfg = normalise({
  ...example, stateDir, promptsDir: path.join(root, 'prompts'), transport: { type: 'file' },
  copilot: { command: [process.execPath, path.join(root, 'scripts', 'fake-copilot.js')] },
  discovery: { enabled: false },
  projects: { orders: { ...example.projects.orders, cwd: root } },
  routes: example.routes.map((route) => (route.id === 'ticket' ? { ...route, allowedSenders: ['Priya'] } : route)),
});
const runCopilot = createCopilot(cfg);
const transport = createTransport(cfg, runCopilot);
const watcher = new Watcher({ cfg, transport, runCopilot });
const chat = cfg.chats[0];
let shown = 0;

async function round(from, text) {
  await watcher.pass(); // the first pass on a chat only sets its starting point
  transport.say(chat, from, text);
  console.log(`\n${from}: ${text}`);
  await watcher.pass();
  await watcher.drain();
  for (const post of transport.posted(chat).slice(shown)) console.log(`  ${post.text.replace(/\n/g, '\n  ')}`);
  shown = transport.posted(chat).length;
}

await round('Priya', 'anyone up for lunch?');
await round('Priya', '@AutoDev what is a good pizza place nearby?');
await round('Sam', '@AutoDev where is the order total calculated?');
await round('Sam', '@AutoDev please implement S-01234');
await round('Priya', '@AutoDev please implement S-01234');
await round('Priya', 'release/2026.12');
await round('Sam', '@AutoDev the order build is failing with an error, can you investigate?');
console.log(`\nState and audit log: ${stateDir}`);
