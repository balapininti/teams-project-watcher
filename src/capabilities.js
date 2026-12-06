/**
 * What the watcher can do for a project: the kinds of work written in the
 * config (routes), plus the custom Copilot agents it finds on disk.
 *
 * Copilot CLI looks for agents in `.github/agents` of the folder it starts in
 * and in `~/.copilot/agents`. The watcher looks in the same places, and in
 * any extra folders the config lists, so an agent that is added later is
 * offered in the chat without anyone editing the config.
 *
 * A route says what its agent may do: whether it changes code, needs a
 * ticket, who may start it. A discovered agent comes with none of that, so
 * it is started with no extra permissions and told to change nothing. Work
 * that changes things needs a route.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SUFFIX = '.agent.md';
/** The watcher's own front desk is never offered as work. */
export const FRONT_DESK = 'teams-watcher';

/** `name` and `description` from an agent file's front matter. */
export function readAgent(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const field = (key) => {
    const raw = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(front)?.[1]?.trim() ?? '';
    const quoted = /^(["'])([\s\S]*)\1$/.exec(raw);
    return (quoted ? quoted[2] : raw).replace(/\\"/g, '"');
  };
  const name = field('name') || path.basename(file, SUFFIX);
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) ? { name, description: field('description').replace(/\s+/g, ' ').slice(0, 600), file } : null;
}

/** A folder is either an agents folder or a repository with `.github/agents` in it. */
function agentsFolder(dir) {
  const nested = path.join(dir, '.github', 'agents');
  return fs.existsSync(nested) ? { folder: nested, startIn: dir } : { folder: dir, startIn: null };
}

/** The agents in one folder. `startIn` is where Copilot must start to find them, or null for user-level agents. */
export function agentsIn(dir) {
  const { folder, startIn } = agentsFolder(dir);
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith(SUFFIX)).sort().map((name) => readAgent(path.join(folder, name))).filter(Boolean).map((agent) => ({ ...agent, startIn }));
}

export function userAgentsDir() {
  return path.join(os.homedir(), '.copilot', 'agents');
}

/**
 * Everything on offer for one project: routes first, then discovered agents.
 * @returns {Array<object>} route-shaped entries; discovered ones have `discovered: true`
 */
export function capabilities(cfg, projectId) {
  const project = cfg.projects[projectId];
  const routes = cfg.routes.filter((route) => !route.projects || route.projects.includes(projectId));
  const found = [...routes];
  const { enabled, dirs, exclude, userAgents } = cfg.discovery;
  if (!enabled || !project) return found;

  const taken = new Set([FRONT_DESK, ...exclude, ...routes.map((route) => route.agent).filter(Boolean)]);
  const ids = new Set(routes.map((route) => route.id));
  const places = [project.cwd, ...dirs, ...(userAgents ? [userAgentsDir()] : [])];
  for (const place of places) {
    for (const agent of agentsIn(place)) {
      if (taken.has(agent.name) || ids.has(agent.name) || !agent.description) continue;
      taken.add(agent.name);
      found.push({
        id: agent.name, agent: agent.name, description: agent.description, discovered: true,
        // User-level agents are found from any folder; the others only from their own repository.
        cwd: agent.startIn ?? project.cwd,
        args: cfg.discovery.args,
        instructions: 'Handle the request in the conversation below, following your agent instructions. Change nothing: no edits, no commits, no tickets, no approvals. If the request cannot be met without changing something, end with BLOCKED and say what would need to change.',
      });
    }
  }
  return found;
}

/** Where Copilot would find a route's agent, or null. */
export function locateAgent(cfg, projectId, route) {
  if (!route.agent) return 'no agent (default Copilot)';
  const startIn = route.cwd ?? cfg.projects[projectId]?.cwd;
  for (const folder of [startIn && path.join(startIn, '.github', 'agents'), userAgentsDir()].filter(Boolean)) {
    const file = path.join(folder, `${route.agent}${SUFFIX}`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}
