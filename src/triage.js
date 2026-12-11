/**
 * Sorts one request: is it about this project, and which kind of work is it?
 *
 * The sorting is done by the watcher's own custom Copilot agent, the front
 * desk (.github/agents/teams-watcher.agent.md). It is given the project and
 * everything on offer for it: the configured routes and the agents found on
 * disk. The agent proposes; this module checks. An intent that is not a configured
 * route, or a ticket id that is not in the message, is thrown away, so a
 * message cannot argue its way into work that was never offered.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilities } from './capabilities.js';
import { loadPrompt, render } from './config.js';
import { earlier, fence } from './worker.js';

/** The watcher's own folder: Copilot started here finds the front-desk agent in .github/agents. */
export const WATCHER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

/**
 * `context` is what was said in the chat before the message. `waiting` is a job that asked this person a
 * question and has no answer yet; the front desk then also says whether the message is that answer.
 * @returns {Promise<{ ok: true, projectRelated: boolean, route: object|null, ticket: string|null, summary: string, answersWaiting: boolean }
 *   | { ok: false, why: string }>}
 */
export async function triage({ cfg, runCopilot, chat, message, text, context = [], waiting = null }) {
  const project = cfg.projects[chat.project];
  const offered = capabilities(cfg, chat.project);
  const prompt = render(loadPrompt(cfg, 'triage'), {
    botName: cfg.botName,
    project: chat.project,
    projectDescription: project.description,
    routes: offered.map((route) => `- ${route.id}: ${route.description}`).join('\n'),
    from: fence(message.from),
    text: fence(text),
    context: earlier(context),
    waiting: waiting ? render(loadPrompt(cfg, 'triage-waiting'), {
      jobId: waiting.id, kind: waiting.routeId, from: fence(message.from), ticket: waiting.ticket ?? '',
      question: fence(waiting.turns.findLast((turn) => turn.role === 'agent')?.text ?? ''),
    }).trim() : 'No job is waiting for a reply from this person.',
  });
  const result = await runCopilot({ prompt, agent: cfg.copilot.triageAgent, cwd: cfg.copilot.triageCwd ?? WATCHER_ROOT, args: cfg.copilot.triageArgs ?? [], timeoutMs: cfg.limits.triageSeconds * 1000, tag: 'triage' });
  if (result.code !== 0) return { ok: false, why: `triage run failed (${result.timedOut ? 'timed out' : result.code})` };
  const verdict = parseVerdict(result.stdout);
  if (!verdict) return { ok: false, why: 'triage printed no verdict' };

  const route = offered.find((candidate) => candidate.id === verdict.intent) ?? null;
  // About the project, but nothing on offer fits: said plainly, not treated as off-topic.
  const unmatched = verdict.projectRelated === true && route === null;
  const projectRelated = verdict.projectRelated && route !== null;
  // The ticket comes from the message itself, never from the model's say-so.
  const ticket = findTicket(text, project);
  // Only a plain "false" takes a reply away from the job that asked for it.
  const answersWaiting = Boolean(waiting) && verdict.answersWaiting !== false;
  return { ok: true, answersWaiting, projectRelated, unmatched, route: projectRelated ? route : null, ticket, summary: String(verdict.summary ?? '').slice(0, 200) };
}
