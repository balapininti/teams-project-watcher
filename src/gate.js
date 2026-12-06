/**
 * The door every message passes before a model sees it. Pure functions.
 *
 * Deciding in code who is being spoken to, and which messages are the bot's
 * own, costs nothing and cannot be talked out of its answer.
 */
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function mentionPattern(cfg) {
  const names = [cfg.botName, ...cfg.triggers].map(escape).join('|');
  return new RegExp(`(^|[^\\w])@?(${names})(?![\\w])[,:]?`, 'i');
}

export function isOwn(message, cfg) {
  return message.from === cfg.botName || String(message.text).trimStart().startsWith(cfg.replyPrefix);
}

/**
 * @returns {{ kind: 'ignore', why: string } | { kind: 'answer', job: object, text: string }
 *   | { kind: 'command', name: string, arg: string|null } | { kind: 'request', text: string }}
 */
export function gate(message, chat, cfg, jobs) {
  if (isOwn(message, cfg)) return { kind: 'ignore', why: 'own message' };
  const raw = String(message.text ?? '').trim();
  if (!raw) return { kind: 'ignore', why: 'empty' };
  const pattern = mentionPattern(cfg);
  const mentioned = pattern.test(raw);
  const addressed = mentioned || !chat.mentionRequired;
  const text = raw.replace(pattern, '$1').trim();

  const command = addressed ? /^(status|help|cancel)\b\s*(J-[0-9a-f]+)?\s*[.!?]?$/i.exec(text) : null;
  if (command) return { kind: 'command', name: command[1].toLowerCase(), arg: command[2] ?? null };

  // A question the bot asked is answered by the person who made the request, in the same chat.
  const waiting = jobs.find((job) => job.chatId === chat.id && job.status === 'awaiting_input' && job.requester === message.from);
  if (waiting && (addressed || !cfg.answersNeedMention)) return { kind: 'answer', job: waiting, text };

  if (!addressed) return { kind: 'ignore', why: 'not addressed' };
  if (!text) return { kind: 'ignore', why: 'mention only' };
  return { kind: 'request', text };
}
