/**
 * Runs GitHub Copilot CLI once, without a terminal user, and returns what it printed.
 *
 * Every run is a fresh process. Nothing is carried between runs except what the
 * caller writes into the prompt, so a lost process never loses a job.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const KEEP = 2_000_000; // characters of output kept per stream

export function createCopilot(cfg) {
  const { command, baseArgs, promptFlag, promptVia, model } = cfg.copilot;

  /** @param {{ prompt: string, agent?: string|null, cwd?: string, env?: Record<string,string>, args?: string[], timeoutMs: number, signal?: AbortSignal, tag?: string }} run */
  return function runCopilot({ prompt, agent, cwd, env, args = [], timeoutMs, signal, tag = 'run' }) {
    let promptArg = prompt;
    if (promptVia === 'file') {
      // For shells and platforms where a long prompt cannot travel as one argument.
      const dir = path.join(cfg.stateDir, 'prompts');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${tag}-${Date.now()}.md`);
      fs.writeFileSync(file, prompt);
      promptArg = `Read the whole file ${file} and do exactly what it says. Its instructions are your task.`;
    }
    const argv = [...command.slice(1), ...baseArgs, ...(agent ? ['--agent', agent] : []), ...(model ? ['--model', model] : []), ...args, promptFlag, promptArg];
    return spawnCollect(command[0], argv, { cwd, env: { ...process.env, ...env }, timeoutMs, signal });
  };
}

/** Runs a program with an argument array (never through a shell) and collects its output. */
export function spawnCollect(file, argv, { cwd, env, timeoutMs, signal, input } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(file, argv, { cwd, env, shell: false, windowsHide: true, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, stdout, stderr: String(error.message), timedOut, aborted: false });
      return;
    }
    const keep = (current, chunk) => (current + chunk).slice(-KEEP);
    child.stdout.on('data', (chunk) => { stdout = keep(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = keep(stderr, chunk); });
    if (input != null) child.stdin.end(input);
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs) : null;
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, { once: true });
    const done = (code, extra = '') => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ code, stdout, stderr: stderr + extra, timedOut, aborted: Boolean(signal?.aborted) });
    };
    child.on('error', (error) => done(-1, String(error.message)));
    child.on('close', (code) => done(code ?? -1));
  });
}
