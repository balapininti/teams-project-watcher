import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalise } from '../src/config.js';
import { createCopilot } from '../src/copilot.js';
import { follow, latestLog, logFile, tailText } from '../src/runlog.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = (copilot) => normalise({
  stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'watcher-log-')), chats: [{ id: 'c1', project: 'orders' }],
  projects: { orders: { description: 'Orders', cwd: root } }, routes: [{ id: 'q', description: 'd', instructions: 'i' }],
  copilot: { command: [process.execPath, ...copilot] },
});

test('every run is written to the job\'s log as it happens: what was asked, what was printed, how it ended', async () => {
  const cfg = config(['-e', 'console.log("reading OrderService"); console.error("a warning"); console.log("[[WATCHER:DONE]]\\nok")', '--']);
  const echoed = [];
  const run = createCopilot(cfg, { echo: (tag, text) => echoed.push(`${tag}|${text}`) });
  const result = await run({ prompt: 'Find the total.', agent: 'project-assistant', cwd: root, timeoutMs: 20_000, tag: 'J-abc123' });
  assert.equal(result.code, 0);
  const file = logFile(cfg, 'J-abc123');
  assert.equal(result.logFile, file);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /run starts.*agent project-assistant/);
  assert.match(text, /Find the total\./);
  assert.match(text, /reading OrderService/);
  assert.match(text, /a warning/);
  assert.match(text, /run ended: exit 0/);
  assert.ok(echoed.some((line) => line.startsWith('J-abc123|') && line.includes('reading OrderService')));

  await run({ prompt: 'Second run.', cwd: root, timeoutMs: 20_000, tag: 'J-abc123' });
  assert.equal(fs.readFileSync(file, 'utf8').match(/run starts/g).length, 2);
  assert.equal(latestLog(cfg), file);
  assert.match(tailText(file, 1), /^=====.*run ended: exit 0.*\n$/);
  assert.equal(tailText(file, 4).trimEnd().split('\n').length, 4);
});

test('a log can be followed while the run is still writing it', async () => {
  const cfg = config(['-e', 'setTimeout(() => console.log("late line"), 300)', '--']);
  const file = logFile(cfg, 'J-live');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'old line\n');
  const seen = [];
  const stop = new AbortController();
  const following = follow(file, (text) => seen.push(text), { signal: stop.signal, everyMs: 20 });
  await createCopilot(cfg)({ prompt: 'p', cwd: root, timeoutMs: 20_000, tag: 'J-live' });
  await new Promise((resolve) => setTimeout(resolve, 80));
  stop.abort();
  await following;
  assert.doesNotMatch(seen.join(''), /old line/);
  assert.match(seen.join(''), /late line/);
});

test('a tag cannot place a log outside the logs folder', () => {
  const cfg = config(['-e', '']);
  assert.equal(path.dirname(logFile(cfg, '../../x')), path.join(cfg.stateDir, 'logs'));
});
