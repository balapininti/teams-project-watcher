/** Loads and checks the watcher configuration. Paths are resolved against the config file's folder. */
import fs from 'node:fs';
import path from 'node:path';

const LIMITS = {
  maxConcurrent: 2, // jobs running at once, across projects
  triageSeconds: 120, // sorting one message
  turnMinutes: 60, // one Copilot run of a job
  jobMinutes: 240, // a whole job, waits included
  inputMinutes: 60, // how long a question to the chat stays open
  reprompts: 2, // times a run that ended without an outcome is sent back
  maxTurns: 20, // conversation entries passed to a run
  replyChars: 3500,
  contextMessages: 12, // earlier chat messages shown to the front desk and to a job; 0 shows none
};

export function loadConfig(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`Config file not found: ${abs}. Copy config/watcher.example.json to config/watcher.json.`);
  return normalise(JSON.parse(fs.readFileSync(abs, 'utf8')), path.dirname(abs));
}

export function normalise(raw, baseDir = process.cwd()) {
  const problems = [];
  const at = (value) => (value ? path.resolve(baseDir, value) : value);
  const cfg = {
    botName: raw.botName ?? 'AutoDev',
    triggers: raw.triggers ?? [],
    // A message to the bot that is not about the project gets one polite line by default.
    offTopic: raw.offTopic ?? 'decline',
    answersNeedMention: raw.answersNeedMention ?? false,
    personApproval: raw.personApproval ?? false,
    // The display name(s) of the Teams account the watcher posts from. When that person types in a
    // watched chat themselves, the watcher goes quiet there until told to resume.
    owners: raw.owners ?? (raw.owner ? [raw.owner] : []),
    takeover: { pauseOnOwnerMessage: true, pauseCommand: 'pause', resumeCommand: 'resume', announce: true, resumeAfterMinutes: null, ...raw.takeover },
    pollSeconds: raw.pollSeconds ?? 30,
    stateDir: at(raw.stateDir ?? 'state'),
    promptsDir: at(raw.promptsDir ?? path.join('..', 'prompts')),
    limits: { ...LIMITS, ...raw.limits },
    transport: { type: 'file', ...raw.transport },
    copilot: { command: ['copilot'], baseArgs: [], promptFlag: '-p', promptVia: 'arg', model: null, triageAgent: 'teams-watcher', ...raw.copilot },
    // Custom agents found on disk are offered as read-only work. Work that changes things needs a route.
    discovery: { enabled: true, dirs: [], exclude: [], userAgents: true, args: [], ...raw.discovery },
    chats: raw.chats ?? [],
    projects: raw.projects ?? {},
    routes: raw.routes ?? [],
  };
  cfg.replyPrefix = raw.replyPrefix ?? `[${cfg.botName}]`;
  if (typeof cfg.copilot.command === 'string') cfg.copilot.command = [cfg.copilot.command];

  if (!Array.isArray(cfg.owners) || cfg.owners.some((name) => typeof name !== 'string' || !name.trim())) problems.push('owners must be a list of display names.');
  for (const key of ['pauseCommand', 'resumeCommand']) {
    if (!/^[a-z][a-z -]{1,30}$/i.test(String(cfg.takeover[key])) || /^(status|help|cancel)$/i.test(cfg.takeover[key])) problems.push(`takeover.${key} must be a short word or phrase that is not status, help or cancel.`);
  }
  if (String(cfg.takeover.pauseCommand).toLowerCase() === String(cfg.takeover.resumeCommand).toLowerCase()) problems.push('takeover.pauseCommand and takeover.resumeCommand must differ.');
  if (cfg.takeover.resumeAfterMinutes !== null && !(Number(cfg.takeover.resumeAfterMinutes) > 0)) problems.push('takeover.resumeAfterMinutes must be a number of minutes, or null to wait for the resume command.');
  if (!['silent', 'decline'].includes(cfg.offTopic)) problems.push('offTopic must be "silent" or "decline".');
  if (!['file', 'command', 'copilot-skill'].includes(cfg.transport.type)) problems.push('transport.type must be file, command or copilot-skill.');
  if (cfg.transport.type === 'command' && !(Array.isArray(cfg.transport.read) && Array.isArray(cfg.transport.post))) problems.push('transport.read and transport.post must be argument arrays for the command transport.');
  if (cfg.transport.type === 'copilot-skill' && !cfg.transport.skill) problems.push('transport.skill must name the Teams skill for the copilot-skill transport.');
  if (!['arg', 'file'].includes(cfg.copilot.promptVia)) problems.push('copilot.promptVia must be "arg" or "file".');
  if (!cfg.chats.length) problems.push('chats: list at least one chat to watch.');
  if (!cfg.routes.length && !cfg.discovery.enabled) problems.push('routes: list at least one kind of work, or leave discovery on.');
  cfg.discovery.dirs = (cfg.discovery.dirs ?? []).map(at);
  if (!Array.isArray(cfg.discovery.exclude) || !Array.isArray(cfg.discovery.args)) problems.push('discovery.exclude and discovery.args must be lists.');

  const routeIds = new Set();
  for (const route of cfg.routes) {
    if (!route.id || !route.description || !route.instructions) problems.push(`route ${route.id ?? '(no id)'}: id, description and instructions are required.`);
    if (route.id === 'none') problems.push('route id "none" is reserved.');
    if (routeIds.has(route.id)) problems.push(`route ${route.id}: listed twice.`);
    routeIds.add(route.id);
  }
  for (const [id, project] of Object.entries(cfg.projects)) {
    if (!project.description) problems.push(`project ${id}: description is required; it is how messages are judged in or out of scope.`);
    project.cwd = at(project.cwd ?? '.');
    project.env = project.env ?? {};
    if (project.ticketPattern) {
      try {
        new RegExp(project.ticketPattern);
      } catch {
        problems.push(`project ${id}: ticketPattern is not a valid regular expression.`);
      }
    }
  }
  const chatIds = new Set();
  for (const chat of cfg.chats) {
    if (!chat.id) problems.push('chat: id is required.');
    if (chatIds.has(chat.id)) problems.push(`chat ${chat.id}: listed twice.`);
    chatIds.add(chat.id);
    if (!cfg.projects[chat.project]) problems.push(`chat ${chat.id}: project "${chat.project}" is not defined under projects.`);
    chat.name = chat.name ?? chat.id;
    chat.mentionRequired = chat.mentionRequired ?? true;
  }
  if (problems.length) throw new Error(`Configuration problems:\n- ${problems.join('\n- ')}`);
  return cfg;
}

export function render(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => String(values[key] ?? ''));
}

export function loadPrompt(cfg, name) {
  return fs.readFileSync(path.join(cfg.promptsDir, `${name}.md`), 'utf8');
}
