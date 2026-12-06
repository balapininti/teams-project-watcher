/**
 * Copilot-skill transport: asks Copilot CLI to use your existing Teams skill.
 *
 * It works with any skill that can read and post, at the price of one model
 * call per poll and per reply. Where the skill ships a script, the command
 * transport calling that script directly is faster, cheaper and safer.
 */
import { loadPrompt, render } from '../config.js';

export function parseMessages(stdout) {
  const match = /<<<MESSAGES\s*([\s\S]*?)\s*MESSAGES>>>/g;
  let last = null;
  for (let found = match.exec(stdout); found; found = match.exec(stdout)) last = found[1];
  if (last == null) throw new Error('The Teams skill run printed no MESSAGES block.');
  const messages = JSON.parse(last);
  if (!Array.isArray(messages)) throw new Error('The MESSAGES block is not a JSON array.');
  return messages.filter((message) => message && message.id && typeof message.text === 'string');
}

export function copilotSkillTransport(cfg, runCopilot) {
  const { skill, args = [], cwd, timeoutSeconds = 180 } = cfg.transport;
  const run = async (name, values, tag) => {
    const prompt = render(loadPrompt(cfg, name), { skill, ...values });
    const result = await runCopilot({ prompt, cwd, args, timeoutMs: timeoutSeconds * 1000, tag });
    if (result.code !== 0) throw new Error(`Teams skill run failed (${result.code}${result.timedOut ? ', timed out' : ''}): ${result.stderr.slice(-300)}`);
    return result.stdout;
  };
  return {
    async read(chat, since) {
      return parseMessages(await run('teams-read', { chatId: chat.id, chatName: chat.name, since }, 'teams-read'));
    },
    async post(chat, text, { replyTo } = {}) {
      const out = await run('teams-post', { chatId: chat.id, chatName: chat.name, replyTo: replyTo ?? 'none', text }, 'teams-post');
      if (!/\[\[POSTED\]\]/.test(out)) throw new Error('The Teams skill run did not confirm the post.');
    },
  };
}
