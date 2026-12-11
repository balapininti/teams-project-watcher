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

/** The person whose Teams account the watcher posts from. Their own typing has no reply prefix. */
export function isOwner(message, cfg) {
  const from = String(message.from ?? '').trim().toLowerCase();
  return cfg.owners.some((name) => name.trim().toLowerCase() === from);
}

/** Who may pause and resume: the owners, or anyone in the chat when no owner is configured. */
export function mayControl(message, cfg) {
  return cfg.owners.length === 0 || isOwner(message, cfg);
}

export function isOwn(message, cfg) {
  return message.from === cfg.botName || String(message.text).trimStart().startsWith(cfg.replyPrefix);
}

/**
 * `paused` is true while a person has taken the chat over. Then only "resume" gets through.
 * @returns {{ kind: 'ignore', why: string } | { kind: 'answer', job: object, text: string, addressed: boolean }
 *   | { kind: 'command', name: string, arg: string|null } | { kind: 'request', text: string }
 *   | { kind: 'takeover' }}
 */
export function gate(message, chat, cfg, jobs, paused = false) {
  if (isOwn(message, cfg)) return { kind: 'ignore', why: 'own message' };
  const raw = String(message.text ?? '').trim();
  if (!raw) return { kind: 'ignore', why: 'empty' };
  const pattern = mentionPattern(cfg);
  const mentioned = pattern.test(raw);
  const addressed = mentioned || !chat.mentionRequired;
  const text = raw.replace(pattern, '$1').trim();

  // Pause and resume must name the bot, even in a chat where a mention is not otherwise needed.
  const control = mentioned ? new RegExp(`^(${escape(cfg.takeover.pauseCommand)}|${escape(cfg.takeover.resumeCommand)})\\s*[.!?]?$`, 'i').exec(text) : null;
  if (control) return { kind: 'command', name: control[1].toLowerCase() === cfg.takeover.resumeCommand.toLowerCase() ? 'resume' : 'pause', arg: null };
  if (paused) return { kind: 'ignore', why: 'paused' };
  // The account owner typing to people in the chat, not to the bot: they are answering themselves.
  if (cfg.takeover.pauseOnOwnerMessage && isOwner(message, cfg) && !mentioned) return { kind: 'takeover' };

  const command = addressed ? /^(status|help|cancel)\b\s*(J-[0-9a-f]+)?\s*[.!?]?$/i.exec(text) : null;
  if (command) return { kind: 'command', name: command[1].toLowerCase(), arg: command[2] ?? null };

  // A question the bot asked is answered by the person who made the request, in the same chat.
  const waiting = jobs.find((job) => job.chatId === chat.id && job.status === 'awaiting_input' && job.requester === message.from);
  if (waiting && (addressed || !cfg.answersNeedMention)) return { kind: 'answer', job: waiting, text, addressed };

  if (!addressed) return { kind: 'ignore', why: 'not addressed' };
  if (!text) return { kind: 'ignore', why: 'mention only' };
  return { kind: 'request', text };
}
