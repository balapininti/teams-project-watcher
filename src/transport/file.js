/** Local transport: one inbox and one outbox file per chat. For tests, demos and dry runs. */
import fs from 'node:fs';
import path from 'node:path';
import { appendLine } from '../store.js';

const safe = (chatId) => chatId.replace(/[^\w.-]/g, '_');

export function fileTransport(cfg) {
  const dir = path.resolve(cfg.stateDir, cfg.transport.dir ?? 'teams');
  const inbox = (chat) => path.join(dir, `${safe(chat.id)}.inbox.jsonl`);
  const outbox = (chat) => path.join(dir, `${safe(chat.id)}.outbox.jsonl`);
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return {
    async read(chat) {
      return lines(inbox(chat));
    },
    async post(chat, text, { replyTo } = {}) {
      appendLine(outbox(chat), { at: new Date().toISOString(), text, replyTo: replyTo ?? null });
    },
    /** Test and demo helper: put a message in the chat. */
    say(chat, from, text) {
      const message = { id: `m-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`, from, text, at: new Date().toISOString() };
      appendLine(inbox(chat), message);
      return message;
    },
    posted: (chat) => lines(outbox(chat)),
  };
}
