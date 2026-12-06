/**
 * Runs one job turn by turn until it reports an outcome.
 *
 * The end of a Copilot run is not the end of the job. A run must finish with
 * an outcome marker; one that does not is sent back, a limited number of
 * times, and then the job fails loudly instead of ending quietly.
 */
import { loadPrompt, render } from './config.js';

const MARKER = /\[\[WATCHER:(DONE|NEEDS_INPUT|BLOCKED)\]\]/g;

export function parseOutcome(stdout) {
  let last = null;
  for (let found = MARKER.exec(stdout); found; found = MARKER.exec(stdout)) last = found;
  if (!last) return null;
  const message = stdout.slice(last.index + last[0].length).trim();
  return { kind: last[1], message };
}

const fence = (text) => String(text).replace(/<\/?chat-message/gi, '<chat-message-text');

export function conversation(job, maxTurns) {
  const first = job.turns[0];
  const rest = job.turns.slice(1).slice(-(maxTurns - 1));
  return [first, ...rest].map((turn) => {
    if (turn.role === 'requester') return `<chat-message from="${fence(turn.from)}" at="${turn.at}">\n${fence(turn.text)}\n</chat-message>`;
    if (turn.role === 'agent') return `An earlier run of this job ended with ${turn.kind}:\n${turn.text}`;
    return `Note from the watcher: ${turn.text}`;
  }).join('\n\n');
}

export function buildPrompt({ cfg, job, route }) {
  const values = { project: job.project, ticket: job.ticket ?? '', jobId: job.id, requester: job.requester };
  return render(loadPrompt(cfg, 'work'), {
    ...values,
    instructions: render(route.instructions, values),
    replyChars: cfg.limits.replyChars,
    approvalRule: loadPrompt(cfg, cfg.personApproval ? 'approval-person' : 'approval-none').trim(),
    conversation: conversation(job, cfg.limits.maxTurns),
  });
}

/**
 * One turn. Returns what the job should become; the caller records it and tells the chat.
 * @returns {Promise<{ status: 'done'|'awaiting_input'|'blocked'|'failed'|'cancelled'|'again', message: string }>}
 */
export async function runTurn({ cfg, runCopilot, job, route, signal }) {
  const project = cfg.projects[job.project];
  const values = { jobId: job.id, project: job.project, ticket: job.ticket ?? '' };
  const env = Object.fromEntries(Object.entries({ ...project.env, ...route.env }).map(([key, value]) => [key, render(String(value), values)]));
  const result = await runCopilot({
    prompt: buildPrompt({ cfg, job, route }), agent: route.agent ?? null, cwd: route.cwd ?? project.cwd, env,
    args: route.args ?? [], timeoutMs: cfg.limits.turnMinutes * 60_000, signal, tag: job.id,
  });
  if (result.aborted) return { status: 'cancelled', message: 'Cancelled.' };
  if (result.timedOut) return { status: 'failed', message: `Stopped: one run went past ${cfg.limits.turnMinutes} minutes. Work done so far is kept on disk.` };

  const outcome = parseOutcome(result.stdout);
  if (!outcome) {
    const why = result.code === 0 ? 'ended without saying whether it finished' : `stopped with an error (exit ${result.code})`;
    if (job.reprompts < cfg.limits.reprompts) return { status: 'again', message: `Your last run ${why}. Check what is already done, continue from there, and end with one outcome marker.` };
    return { status: 'failed', message: `Gave up: the agent ${why} ${job.reprompts + 1} times in a row.` };
  }
  const message = outcome.message || '(no details given)';
  if (outcome.kind === 'DONE') return { status: 'done', message };
  if (outcome.kind === 'NEEDS_INPUT') return { status: 'awaiting_input', message };
  return { status: 'blocked', message };
}
