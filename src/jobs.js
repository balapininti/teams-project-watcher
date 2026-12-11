/** The job list: the one owner of what is queued, running, waiting on a person, or finished. */
import crypto from 'node:crypto';
import path from 'node:path';
import { readJson, writeJson } from './store.js';

export const ACTIVE = ['queued', 'running', 'awaiting_input'];

export class Jobs {
  constructor(stateDir) {
    this.file = path.join(stateDir, 'jobs.json');
    this.list = readJson(this.file, []);
  }

  save() {
    writeJson(this.file, this.list);
  }

  get(id) {
    return this.list.find((job) => job.id.toLowerCase() === String(id).toLowerCase()) ?? null;
  }

  /** One job per chat message, however many times the message is delivered. */
  create({ chat, message, route, ticket, text, now, context = [] }) {
    const existing = this.list.find((job) => job.chatId === chat.id && job.messageId === message.id);
    if (existing) return { job: existing, created: false };
    const job = {
      id: `J-${crypto.randomBytes(3).toString('hex')}`,
      chatId: chat.id, messageId: message.id, project: chat.project, routeId: route.id, ticket,
      requester: message.from, status: 'queued', started: false, reprompts: 0,
      turns: [{ role: 'requester', from: message.from, text, at: message.at ?? now }],
      // What was said in the chat just before the request: without it "look into that issue" means nothing.
      context,
      createdAt: now, updatedAt: now, inputDeadline: null, result: null,
    };
    this.list.push(job);
    this.save();
    return { job, created: true };
  }

  update(job, changes, now) {
    Object.assign(job, changes, { updatedAt: now });
    this.save();
  }

  /** Jobs a dead watcher left "running" go back in the queue; their progress is on disk. */
  recover(now) {
    const stranded = this.list.filter((job) => job.status === 'running');
    for (const job of stranded) {
      job.turns.push({ role: 'system', text: 'The previous run of this job was interrupted. Check what is already done before repeating anything.', at: now });
      Object.assign(job, { status: 'queued', updatedAt: now });
    }
    if (stranded.length) this.save();
    return stranded;
  }
}
