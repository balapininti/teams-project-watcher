/**
 * Sorts one request: is it about this project, and which kind of work is it?
 *
 * The model proposes; this module checks. An intent that is not a configured
 * route, or a ticket id that is not in the message, is thrown away, so a
 * message cannot argue its way into work that was never offered.
 */
import { loadPrompt, render } from './config.js';

/** The last JSON object in the output that has the expected field. */
export function parseVerdict(stdout) {
  const end = stdout.lastIndexOf('}');
  for (let start = stdout.lastIndexOf('{', end); start >= 0; start = stdout.lastIndexOf('{', start - 1)) {
    try {
      const value = JSON.parse(stdout.slice(start, end + 1));
      if (value && typeof value.projectRelated === 'boolean') return value;
    } catch { /* keep looking further left */ }
    if (start === 0) break;
  }
  return null;
}

export function findTicket(text, project) {
  if (!project.ticketPattern) return null;
  return new RegExp(project.ticketPattern, 'i').exec(text)?.[0] ?? null;
}

const fence = (text) => String(text).replace(/<\/?chat-message/gi, '<chat-message-text');

/**
 * @returns {Promise<{ ok: true, projectRelated: boolean, route: object|null, ticket: string|null, summary: string }
 *   | { ok: false, why: string }>}
 */
export async function triage({ cfg, runCopilot, chat, message, text }) {
  const project = cfg.projects[chat.project];
  const prompt = render(loadPrompt(cfg, 'triage'), {
    botName: cfg.botName,
    project: chat.project,
    projectDescription: project.description,
    routes: cfg.routes.map((route) => `- ${route.id}: ${route.description}`).join('\n'),
    from: fence(message.from),
    text: fence(text),
  });
  const result = await runCopilot({ prompt, agent: cfg.copilot.triageAgent, cwd: project.cwd, args: cfg.copilot.triageArgs ?? [], timeoutMs: cfg.limits.triageSeconds * 1000, tag: 'triage' });
  if (result.code !== 0) return { ok: false, why: `triage run failed (${result.timedOut ? 'timed out' : result.code})` };
  const verdict = parseVerdict(result.stdout);
  if (!verdict) return { ok: false, why: 'triage printed no verdict' };

  const route = cfg.routes.find((candidate) => candidate.id === verdict.intent) ?? null;
  const projectRelated = verdict.projectRelated && route !== null;
  // The ticket comes from the message itself, never from the model's say-so.
  const ticket = findTicket(text, project);
  return { ok: true, projectRelated, route: projectRelated ? route : null, ticket, summary: String(verdict.summary ?? '').slice(0, 200) };
}
