/**
 * Runs GitHub Copilot CLI once, without a terminal user, and returns what it printed.
 *
 * Every run is a fresh process. Nothing is carried between runs except what the
 * caller writes into the prompt, so a lost process never loses a job.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { appendLog, logFile } from './runlog.js';

const KEEP = 2_000_000; // characters of output kept per stream

/**
 * @param {{ echo?: (tag: string, text: string) => void }} [options] `echo` also receives the output as it arrives,
 *   for a watcher started with --verbose.
 */
export function createCopilot(cfg, { echo } = {}) {
  const { command, baseArgs, promptFlag, promptVia, model } = cfg.copilot;

  /** @param {{ prompt: string, agent?: string|null, cwd?: string, env?: Record<string,string>, args?: string[], timeoutMs: number, signal?: AbortSignal, tag?: string }} run */
  return async function runCopilot({ prompt, agent, cwd, env, args = [], timeoutMs, signal, tag = 'run' }) {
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
    // The run's log: what it was asked, then everything it prints, as it prints it.
    const file = logFile(cfg, tag);
    const started = Date.now();
    appendLog(file, `\n===== ${new Date().toISOString()} ${tag} run starts: agent ${agent ?? '(none)'}, folder ${cwd ?? process.cwd()} =====\n----- asked -----\n${prompt.trim()}\n----- output -----\n`);
    const onOutput = (text) => {
      appendLog(file, text);
      echo?.(tag, text);
    };
    const result = await spawnCollect(command[0], argv, { cwd, env: { ...process.env, ...env }, timeoutMs, signal, onOutput });
    const how = result.aborted ? 'cancelled' : result.timedOut ? 'stopped at the time limit' : `exit ${result.code}`;
    appendLog(file, `\n===== ${new Date().toISOString()} ${tag} run ended: ${how} after ${Math.round((Date.now() - started) / 1000)}s =====\n`);
    return { ...result, logFile: file };
  };
}

/** Runs a program with an argument array (never through a shell) and collects its output. */
export function spawnCollect(file, argv, { cwd, env, timeoutMs, signal, input, onOutput } = {}) {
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
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout = keep(stdout, chunk); onOutput?.(chunk); });
    child.stderr.on('data', (chunk) => { stderr = keep(stderr, chunk); onOutput?.(chunk); });
    if (input != null) child.stdin.end(input);
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs) : null;
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, { once: true });
    const done = (code, extra = '') => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ code, stdout, stderr: stderr + extra, timedOut, aborted: Boolean(signal?.aborted) });
    };
    child.on('error', (error) => { onOutput?.(`could not start ${file}: ${error.message}\n`); done(-1, String(error.message)); });
    child.on('close', (code) => done(code ?? -1));
  });
}
