import { commandTransport } from './command.js';
import { copilotSkillTransport } from './copilot-skill.js';
import { fileTransport } from './file.js';

export function createTransport(cfg, runCopilot) {
  if (cfg.transport.type === 'command') return commandTransport(cfg);
  if (cfg.transport.type === 'copilot-skill') return copilotSkillTransport(cfg, runCopilot);
  return fileTransport(cfg);
}
