import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gate } from '../src/gate.js';
import { redact } from '../src/redact.js';
import { parseMessages } from '../src/transport/copilot-skill.js';
import { findTicket, parseVerdict } from '../src/triage.js';
import { parseOutcome } from '../src/worker.js';

const cfg = { botName: 'AutoDev', triggers: ['dev bot'], replyPrefix: '[AutoDev]', answersNeedMention: false, owners: ['Bala'], takeover: { pauseOnOwnerMessage: true, pauseCommand: 'pause', resumeCommand: 'resume' } };
const chat = { id: 'c1', mentionRequired: true };
const msg = (text, from = 'Sam') => ({ id: 'm', from, text });

test('gate: unaddressed chatter and the bot\'s own posts are ignored', () => {
  assert.equal(gate(msg('lunch?'), chat, cfg, []).kind, 'ignore');
  assert.equal(gate(msg('[AutoDev] J-1 done'), chat, cfg, []).kind, 'ignore');
  assert.equal(gate(msg('hi', 'AutoDev'), chat, cfg, []).kind, 'ignore');
  assert.equal(gate(msg('the autodevs are here'), chat, cfg, []).kind, 'ignore');
});

test('gate: a mention or trigger makes a request, with the mention removed', () => {
  assert.deepEqual(gate(msg('@AutoDev, why did build 12 fail?'), chat, cfg, []), { kind: 'request', text: 'why did build 12 fail?' });
  assert.equal(gate(msg('hey dev bot what is S-1?'), chat, cfg, []).kind, 'request');
  assert.equal(gate(msg('anything'), { ...chat, mentionRequired: false }, cfg, []).kind, 'request');
});

test('gate: commands, and answers only from the requester of a waiting job', () => {
  assert.deepEqual(gate(msg('@AutoDev cancel J-12ab34'), chat, cfg, []), { kind: 'command', name: 'cancel', arg: 'J-12ab34' });
  assert.equal(gate(msg('@AutoDev status'), chat, cfg, []).kind, 'command');
  const jobs = [{ chatId: 'c1', status: 'awaiting_input', requester: 'Priya' }];
  assert.equal(gate(msg('yes', 'Priya'), chat, cfg, jobs).kind, 'answer');
  assert.equal(gate(msg('yes', 'Sam'), chat, cfg, jobs).kind, 'ignore');
  assert.equal(gate(msg('yes', 'Priya'), chat, { ...cfg, answersNeedMention: true }, jobs).kind, 'ignore');
});

test('parseVerdict takes the last valid verdict and survives surrounding text', () => {
  assert.equal(parseVerdict('thinking {x}\n{"projectRelated": true, "intent": "question", "summary": "s"}\n').intent, 'question');
  assert.equal(parseVerdict('no json here'), null);
  assert.equal(parseVerdict('{"intent":"ticket"}'), null);
});

test('findTicket reads the id from the message text only', () => {
  assert.equal(findTicket('please do s-01234 today', { ticketPattern: '\\b[SD]-\\d{4,6}\\b' }), 's-01234');
  assert.equal(findTicket('please do it', { ticketPattern: '\\b[SD]-\\d{4,6}\\b' }), null);
});

test('parseOutcome uses the last marker and what follows it', () => {
  assert.deepEqual(parseOutcome('log\n[[WATCHER:NEEDS_INPUT]]\nold\nmore\n[[WATCHER:DONE]]\nAll good.\n'), { kind: 'DONE', message: 'All good.' });
  assert.equal(parseOutcome('I am finished.'), null);
});

test('parseMessages reads the last block and drops malformed entries', () => {
  const out = 'x <<<MESSAGES\n[{"id":"1","from":"a","text":"hi","at":"t"},{"from":"b"}]\nMESSAGES>>>';
  assert.equal(parseMessages(out).length, 1);
  assert.throws(() => parseMessages('nothing'));
});

test('redact masks tokens, passwords and credentials in URLs', () => {
  const out = redact('Bearer abcdefghijklmnopqrstuvwxyz password=hunter2 jdbc://user:pw@host/db');
  assert.ok(!/hunter2|abcdefghijklmnop|user:pw/.test(out));
});

test('gate: the account owner typing to people takes the chat over; speaking to the bot does not', () => {
  assert.deepEqual(gate(msg('I will look at this myself', 'Bala'), chat, cfg, []), { kind: 'takeover' });
  assert.deepEqual(gate(msg('i am on it', 'bala'), chat, cfg, []), { kind: 'takeover' }, 'the name is matched whatever its case');
  assert.equal(gate(msg('[AutoDev] J-1 done', 'Bala'), chat, cfg, []).kind, 'ignore', 'the watcher\'s own post, from the same account, is not the owner typing');
  assert.equal(gate(msg('@AutoDev where is the total computed?', 'Bala'), chat, cfg, []).kind, 'request');
  assert.equal(gate(msg('I will look at this myself', 'Sam'), chat, cfg, []).kind, 'ignore');
  assert.equal(gate(msg('hello team', 'Bala'), chat, { ...cfg, takeover: { ...cfg.takeover, pauseOnOwnerMessage: false } }, []).kind, 'ignore');
});

test('gate: pause and resume must name the bot; while paused only resume gets through', () => {
  assert.deepEqual(gate(msg('@AutoDev pause', 'Bala'), chat, cfg, []), { kind: 'command', name: 'pause', arg: null });
  assert.deepEqual(gate(msg('@AutoDev resume.', 'Bala'), chat, cfg, [], true), { kind: 'command', name: 'resume', arg: null });
  assert.deepEqual(gate(msg('resume', 'Sam'), { ...chat, mentionRequired: false }, cfg, [], true), { kind: 'ignore', why: 'paused' });
  for (const text of ['@AutoDev why did build 12 fail?', '@AutoDev status', 'thanks', '@AutoDev please resume the deployment of S-1']) {
    assert.deepEqual(gate(msg(text, 'Sam'), chat, cfg, [], true), { kind: 'ignore', why: 'paused' }, text);
  }
  assert.deepEqual(gate(msg('still looking', 'Bala'), chat, cfg, [], true), { kind: 'ignore', why: 'paused' });
  const waiting = [{ chatId: 'c1', status: 'awaiting_input', requester: 'Sam' }];
  assert.equal(gate(msg('release/2.15', 'Sam'), chat, cfg, waiting, true).kind, 'ignore', 'an answer is not taken while a person has the chat');
});
