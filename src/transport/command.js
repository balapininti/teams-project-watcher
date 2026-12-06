/**
 * Command transport: your own programs read and post.
 *
 *   read  prints a JSON array of { id, from, text, at, replyTo? } on stdout
 *   post  receives the message text on stdin
 *
 * Arguments may contain {chatId}, {chatName}, {since} and {replyTo}. Programs are
 * started with an argument array, never through a shell, so chat text cannot
 * become a command.
 */
import { spawnCollect } from '../copilot.js';

export function commandTransport(cfg) {
  const fill = (argv, values) => argv.map((arg) => arg.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? '')));
  const timeoutMs = (cfg.transport.timeoutSeconds ?? 60) * 1000;
  return {
    async read(chat, since) {
      const [file, ...argv] = fill(cfg.transport.read, { chatId: chat.id, chatName: chat.name, since });
      const result = await spawnCollect(file, argv, { timeoutMs });
      if (result.code !== 0) throw new Error(`read command failed (${result.code}): ${result.stderr.slice(-300)}`);
      const messages = JSON.parse(result.stdout);
      if (!Array.isArray(messages)) throw new Error('read command did not print a JSON array.');
      return messages;
    },
    async post(chat, text, { replyTo } = {}) {
      const [file, ...argv] = fill(cfg.transport.post, { chatId: chat.id, chatName: chat.name, replyTo: replyTo ?? '' });
      const result = await spawnCollect(file, argv, { timeoutMs, input: text });
      if (result.code !== 0) throw new Error(`post command failed (${result.code}): ${result.stderr.slice(-300)}`);
    },
  };
}
