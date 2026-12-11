/**
 * The watch loop. One pass: read each chat, pass every new message through
 * the gate, sort requests, queue work, then start whatever may run.
 *
 * Ownership, as in the design this follows:
 *   checkpoints.json  which messages have been handled      (this file)
 *   jobs.json         every job and its state               (jobs.js)
 *   audit.jsonl       what was decided and why              (append only)
 * Copilot runs own nothing; they can die at any point and the job goes on.
 */
import path from 'node:path';
import { capabilities } from './capabilities.js';
import { gate, isOwn, mayControl } from './gate.js';
import { ACTIVE, Jobs } from './jobs.js';
import { clip, redact } from './redact.js';
import { appendLine, readJson, writeJson } from './store.js';
import { triage } from './triage.js';
import { fence, runTurn } from './worker.js';

const SEEN = 500;
/** Replies kept per chat while a person has taken it over. */
const HELD = 50;
/** Chat messages remembered per chat, and how much of each, as context for later requests. */
const HISTORY = 40;
const HISTORY_CHARS = 1500;
/** Other jobs of the chat a job is told about. */
const OTHERS = 8;

const minutes = (ms) => `${Math.max(0, Math.round(ms / 60_000))} min`;

export class Watcher {
  constructor({ cfg, transport, runCopilot, now = () => new Date(), log = () => {} }) {
    Object.assign(this, { cfg, transport, runCopilot, now, log });
    this.jobs = new Jobs(cfg.stateDir);
    this.checkpointFile = path.join(cfg.stateDir, 'checkpoints.json');
    this.checkpoints = readJson(this.checkpointFile, {});
    this.historyFile = path.join(cfg.stateDir, 'history.json');
    this.history = readJson(this.historyFile, {});
    this.active = new Map(); // job id -> { promise, abort }
    for (const job of this.jobs.recover(this.iso())) this.audit('recovered', { job: job.id });
  }

  iso() {
    return this.now().toISOString();
  }

  audit(event, data = {}) {
    appendLine(path.join(this.cfg.stateDir, 'audit.jsonl'), { at: this.iso(), event, ...data });
    this.log(`${event} ${JSON.stringify(data)}`);
  }

  /** Keeps what was said in a chat, so a later request can be read in its context. */
  remember(chat, { id = null, from, text, at }) {
    if (!this.cfg.limits.contextMessages) return;
    const entry = { id, from: String(from ?? ''), text: clip(redact(String(text ?? '')), HISTORY_CHARS), at: at ?? this.iso() };
    if (!entry.text) return;
    this.history[chat.id] = [...(this.history[chat.id] ?? []), entry].slice(-HISTORY);
    writeJson(this.historyFile, this.history);
  }

  /** The last messages of a chat before the given one. */
  recent(chat, exceptId) {
    const count = this.cfg.limits.contextMessages;
    if (!count) return [];
    return (this.history[chat.id] ?? []).filter((entry) => entry.id !== exceptId).slice(-count).map(({ from, text, at }) => ({ from, text, at }));
  }

  /** What else is going on in a job's chat: one line per other job that is open or ended lately. */
  others(job) {
    const now = this.now();
    const lines = this.jobs.list
      .filter((other) => other !== job && other.chatId === job.chatId && (ACTIVE.includes(other.status) || now - new Date(other.updatedAt) < 24 * 3_600_000))
      .slice(-OTHERS)
      .map((other) => {
        const asked = clip(redact(other.turns[0]?.text ?? ''), 200).replace(/\s+/g, ' ');
        const last = other.turns.findLast((turn) => turn.role === 'agent');
        const said = last ? ` Its last message to the chat (${last.kind}): "${clip(redact(last.text), 400).replace(/\s+/g, ' ')}"` : '';
        return `- ${other.id} (${other.routeId}${other.ticket ? ` ${other.ticket}` : ''}): ${other.status.replace('_', ' ')} for ${minutes(now - new Date(other.updatedAt))}; asked by ${fence(other.requester)} at ${other.createdAt}: "${fence(asked)}".${fence(said)}`;
      });
    return lines.join('\n');
  }

  chatOf(job) {
    return this.cfg.chats.find((chat) => chat.id === job.chatId);
  }

  /** Posts to a chat. While a person has taken the chat over, the message is kept and posted on resume. */
  async say(chat, text, replyTo, { evenIfPaused = false } = {}) {
    const mark = this.checkpoints[chat.id];
    if (mark?.paused && !evenIfPaused) {
      mark.held = [...(mark.held ?? []), { text, replyTo }].slice(-HELD);
      writeJson(this.checkpointFile, this.checkpoints);
      this.audit('held', { chat: chat.id });
      return;
    }
    const body = `${this.cfg.replyPrefix} ${clip(redact(text), this.cfg.limits.replyChars)}`;
    try {
      await this.transport.post(chat, body, { replyTo });
      this.remember(chat, { from: this.cfg.botName, text });
    } catch (error) {
      this.audit('post-failed', { chat: chat.id, error: String(error.message) });
    }
  }

  paused(chat) {
    return Boolean(this.checkpoints[chat.id]?.paused);
  }

  /** A person takes the chat over: nothing is sorted, started or posted there until resume. */
  async pause(chat, by, why, replyTo) {
    const mark = this.checkpoints[chat.id];
    if (mark.paused) return;
    mark.paused = { at: this.iso(), by, why };
    writeJson(this.checkpointFile, this.checkpoints);
    this.audit('paused', { chat: chat.id, by, why });
    if (this.cfg.takeover.announce) {
      await this.say(chat, `${by} is answering here now, so I will stay quiet. To hand the chat back to me: @${this.cfg.botName} ${this.cfg.takeover.resumeCommand}`, replyTo, { evenIfPaused: true });
    }
  }

  async resume(chat, by, replyTo) {
    const mark = this.checkpoints[chat.id];
    if (!mark.paused) return this.say(chat, 'I am already watching this chat.', replyTo);
    const held = mark.held ?? [];
    delete mark.paused;
    delete mark.held;
    writeJson(this.checkpointFile, this.checkpoints);
    this.audit('resumed', { chat: chat.id, by, held: held.length });
    // A question asked before the pause gets its full time to be answered again.
    const deadline = new Date(this.now().getTime() + this.cfg.limits.inputMinutes * 60_000).toISOString();
    for (const job of this.jobs.list) if (job.chatId === chat.id && job.status === 'awaiting_input') this.jobs.update(job, { inputDeadline: deadline }, this.iso());
    await this.say(chat, `I am watching this chat again.${held.length ? ` ${held.length} update(s) from while I was quiet follow.` : ''} Messages sent while I was quiet were not picked up; send them again if you still need them.`, replyTo);
    for (const entry of held) await this.say(chat, entry.text, entry.replyTo);
  }

  async pass() {
    for (const chat of this.cfg.chats) {
      await this.pollChat(chat);
      const since = this.checkpoints[chat.id]?.paused?.at;
      const limit = this.cfg.takeover.resumeAfterMinutes;
      if (since && limit && this.now() - new Date(since) > limit * 60_000) await this.resume(chat, 'the time limit');
    }
    await this.expire();
    this.startQueued();
  }

  async pollChat(chat) {
    // A chat seen for the first time starts from now: history is never answered.
    let mark = this.checkpoints[chat.id];
    if (!mark) {
      // Saved at once: a watcher started per pass ("once") must not move the starting point on every run.
      mark = this.checkpoints[chat.id] = { since: this.iso(), seen: [] };
      writeJson(this.checkpointFile, this.checkpoints);
    }
    let messages;
    try {
      messages = await this.transport.read(chat, mark.since);
    } catch (error) {
      this.audit('read-failed', { chat: chat.id, error: String(error.message) });
      return;
    }
    const fresh = messages
      .filter((message) => message?.id && !mark.seen.includes(message.id) && (!message.at || message.at >= mark.since))
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
    for (const message of fresh) {
      // The bot's own posts are remembered when they are made, not when they are read back.
      if (!isOwn(message, this.cfg)) this.remember(chat, message);
      try {
        await this.handle(chat, message);
      } catch (error) {
        this.audit('handle-failed', { chat: chat.id, message: message.id, error: String(error.message) });
      }
      // Checkpoint after each message, so a crash repeats at most one.
      mark.seen = [...mark.seen, message.id].slice(-SEEN);
      if (message.at && message.at > mark.since) mark.since = message.at;
      writeJson(this.checkpointFile, this.checkpoints);
    }
  }

  async handle(chat, message) {
    const decision = gate(message, chat, this.cfg, this.jobs.list, this.paused(chat));
    if (decision.kind === 'ignore') {
      if (decision.why === 'paused') this.audit('skipped-while-paused', { chat: chat.id, message: message.id });
      return;
    }
    if (decision.kind === 'takeover') return this.pause(chat, message.from, 'typed in the chat', message.id);
    if (decision.kind === 'command') return this.command(chat, message, decision);
    const context = this.recent(chat, message.id);
    let verdict = null;
    if (decision.kind === 'answer' && decision.addressed) {
      // The person may be asking for something else while a job waits for them. The front desk says which;
      // when it cannot, the message stays what it was before: the answer.
      const sorted = await triage({ cfg: this.cfg, runCopilot: this.runCopilot, chat, message, text: decision.text, context, waiting: decision.job });
      if (sorted.ok && !sorted.answersWaiting && (sorted.route || sorted.unmatched)) {
        verdict = sorted;
        this.audit('not-an-answer', { job: decision.job.id, message: message.id, summary: sorted.summary });
      }
    }
    if (decision.kind === 'answer' && !verdict) {
      const job = decision.job;
      job.turns.push({ role: 'requester', from: message.from, text: decision.text, at: message.at ?? this.iso() });
      this.jobs.update(job, { status: 'queued', inputDeadline: null }, this.iso());
      this.audit('answered', { job: job.id, by: message.from });
      return;
    }

    verdict ??= await triage({ cfg: this.cfg, runCopilot: this.runCopilot, chat, message, text: decision.text, context });
    if (!verdict.ok) {
      this.audit('triage-failed', { chat: chat.id, message: message.id, why: verdict.why });
      return this.say(chat, 'I could not work out what you need. Please say it again in one or two plain sentences.', message.id);
    }
    if (verdict.unmatched) {
      this.audit('no-capability', { chat: chat.id, message: message.id, summary: verdict.summary });
      return this.say(chat, `That is about the ${chat.project} project, but it is not something I can do yet. Say "help" to see what I can help with.`, message.id);
    }
    if (!verdict.projectRelated) {
      this.audit('off-topic', { chat: chat.id, message: message.id, summary: verdict.summary });
      if (this.cfg.offTopic === 'decline') await this.say(chat, `Sorry, I can't help with that one. I can only help with work on the ${chat.project} project: its code, tickets, builds and incidents.`, message.id);
      return;
    }
    const route = verdict.route;
    if (route.allowedSenders?.length && !route.allowedSenders.includes(message.from)) {
      this.audit('sender-refused', { chat: chat.id, message: message.id, route: route.id, from: message.from });
      return this.say(chat, `Sorry ${message.from}, you are not on the list of people who can start that kind of work here. Ask a project owner to start it or add you.`, message.id);
    }
    if (route.requiresTicket && !verdict.ticket) {
      return this.say(chat, `Which ticket is this for? Send the request again with the ticket id in it.`, message.id);
    }
    const { job, created } = this.jobs.create({ chat, message, route, ticket: verdict.ticket, text: decision.text, now: this.iso(), context });
    if (!created) return;
    this.audit('queued', { job: job.id, route: route.id, agent: route.agent ?? null, discovered: Boolean(route.discovered), ticket: job.ticket, from: message.from, summary: verdict.summary });
    if (!route.quiet) {
      const held = this.holder(job);
      // People in the chat need not know which agent or skill does the work.
      await this.say(chat, `${job.id}: I'm on it${job.ticket ? ` (${job.ticket})` : ''}.${held ? ` It waits behind ${held.id}, which is using this project.` : ''} I will report back here.`, message.id);
    }
  }

  async command(chat, message, { name, arg }) {
    if (name === 'pause' || name === 'resume') {
      if (!mayControl(message, this.cfg)) {
        if (!this.paused(chat)) await this.say(chat, `Sorry ${message.from}, only ${this.cfg.owners.join(' or ')} can pause or resume me here.`, message.id);
        return;
      }
      return name === 'pause' ? this.pause(chat, message.from, 'asked for a pause', message.id) : this.resume(chat, message.from, message.id);
    }
    if (name === 'help') {
      const kinds = capabilities(this.cfg, chat.project).map((route) => `- ${route.label ?? route.description}`).join('\n');
      return this.say(chat, `I help with the ${chat.project} project. Just say what you need in your own words. I can:\n${kinds}\nAlso: "status", "cancel J-xxxxxx", "${this.cfg.takeover.pauseCommand}" and "${this.cfg.takeover.resumeCommand}".`, message.id);
    }
    if (name === 'status') {
      const open = this.jobs.list.filter((job) => job.chatId === chat.id && ['queued', 'running', 'awaiting_input'].includes(job.status));
      const lines = open.map((job) => `${job.id} ${job.ticket ?? `"${clip(job.turns[0]?.text ?? '', 60)}"`}: ${job.status.replace('_', ' ')} for ${minutes(this.now() - new Date(job.updatedAt))} (asked by ${job.requester})`);
      return this.say(chat, lines.length ? lines.join('\n') : 'Nothing is running or queued for this chat.', message.id);
    }
    const job = arg ? this.jobs.get(arg) : null;
    if (!job || job.chatId !== chat.id) return this.say(chat, 'Say which job to cancel, for example "cancel J-1a2b3c". "status" lists them.', message.id);
    if (!['queued', 'running', 'awaiting_input'].includes(job.status)) return this.say(chat, `${job.id} is already ${job.status}.`, message.id);
    this.audit('cancelled', { job: job.id, by: message.from });
    const running = this.active.get(job.id);
    if (running) running.abort.abort(); // the run loop records the state and reports
    else {
      this.jobs.update(job, { status: 'cancelled', result: `Cancelled by ${message.from}.` }, this.iso());
      await this.say(chat, `${job.id}: cancelled. Work already on disk is left as it is.`, message.id);
    }
  }

  /** The other job that holds this job's project, when both change things. */
  holder(job) {
    const route = this.routeOf(job);
    if (!route?.exclusive) return null;
    return this.jobs.list.find((other) => other !== job && other.project === job.project && this.routeOf(other)?.exclusive
      && (other.status === 'running' || other.status === 'awaiting_input' || (other.status === 'queued' && other.started))) ?? null;
  }

  routeOf(job) {
    return capabilities(this.cfg, job.project).find((route) => route.id === job.routeId) ?? null;
  }

  startQueued() {
    for (const job of this.jobs.list) {
      if (this.active.size >= this.cfg.limits.maxConcurrent) return;
      if (job.status !== 'queued' || this.active.has(job.id)) continue;
      // A job that already started keeps its hold on the project; a new one waits its turn.
      if (!job.started && this.holder(job)) continue;
      const abort = new AbortController();
      this.jobs.update(job, { status: 'running', started: true }, this.iso());
      const promise = this.runJob(job, abort.signal)
        .catch((error) => this.finish(job, 'failed', `Stopped on an internal error: ${error.message}`))
        .finally(() => {
          this.active.delete(job.id);
          this.startQueued();
        });
      this.active.set(job.id, { promise, abort });
    }
  }

  async runJob(job, signal) {
    const route = this.routeOf(job);
    if (!route) return this.finish(job, 'failed', 'What this job needs is no longer available here. Ask a project owner.');
    for (;;) {
      if (this.now() - new Date(job.createdAt) > this.cfg.limits.jobMinutes * 60_000) {
        return this.finish(job, 'failed', `Stopped: the job passed its ${this.cfg.limits.jobMinutes} minute limit. Work done so far is kept on disk.`);
      }
      this.audit('turn', { job: job.id, route: route.id, reprompts: job.reprompts });
      const turn = await runTurn({ cfg: this.cfg, runCopilot: this.runCopilot, job, route, signal, others: this.others(job) });
      if (turn.status === 'again') {
        job.turns.push({ role: 'system', text: turn.message, at: this.iso() });
        this.jobs.update(job, { reprompts: job.reprompts + 1 }, this.iso());
        continue;
      }
      if (turn.status === 'awaiting_input') {
        job.turns.push({ role: 'agent', kind: 'a question to the chat', text: turn.message, at: this.iso() });
        const deadline = new Date(this.now().getTime() + this.cfg.limits.inputMinutes * 60_000).toISOString();
        this.jobs.update(job, { status: 'awaiting_input', reprompts: 0, inputDeadline: deadline }, this.iso());
        this.audit('needs-input', { job: job.id });
        return this.say(this.chatOf(job), `${job.id} needs ${job.requester}:\n${turn.message}`, job.messageId);
      }
      return this.finish(job, turn.status, turn.message);
    }
  }

  async finish(job, status, message) {
    job.turns.push({ role: 'agent', kind: status, text: message, at: this.iso() });
    this.jobs.update(job, { status, result: message, inputDeadline: null }, this.iso());
    this.audit('finished', { job: job.id, status });
    const label = { done: 'done', blocked: 'blocked', failed: 'failed', cancelled: 'cancelled' }[status] ?? status;
    const chat = this.chatOf(job);
    if (chat) await this.say(chat, this.routeOf(job)?.quiet && status === 'done' ? message : `${job.id} ${label}:\n${message}`, job.messageId);
  }

  /** A question nobody answered closes the job and frees the project. */
  async expire() {
    const nowIso = this.iso();
    for (const job of this.jobs.list) {
      // Nobody can answer the bot's question while a person has the chat, so the clock stops.
      if (job.status === 'awaiting_input' && job.inputDeadline && job.inputDeadline < nowIso && !this.checkpoints[job.chatId]?.paused) {
        await this.finish(job, 'blocked', `No answer in ${this.cfg.limits.inputMinutes} minutes, so I stopped waiting. Send the request again to pick it up; work on disk is kept.`);
      }
    }
  }

  /** Waits until every running job has stopped or is waiting on a person. */
  async drain() {
    while (this.active.size) await Promise.race([...this.active.values()].map((entry) => entry.promise));
  }
}
