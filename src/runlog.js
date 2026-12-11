/**
 * Run logs: one text file per job (and one for the front desk) under state/logs.
 *
 * A Copilot run has no terminal, so this file is the only place to see what it
 * was asked and what it printed. It is written while the run is going, so it
 * can be followed live from a second window.
 */
import fs from 'node:fs';
import path from 'node:path';

export const logsDir = (cfg) => path.join(cfg.stateDir, 'logs');

/** The log of one job, or of the front desk (tag "triage"). The tag can never leave the logs folder. */
export function logFile(cfg, tag) {
  return path.join(logsDir(cfg), `${String(tag).replace(/[^\w-]/g, '_')}.log`);
}

export function appendLog(file, text) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, text);
  } catch { /* a log that cannot be written must never stop the work */ }
}

/** The log written to most recently, or null when there is none. */
export function latestLog(cfg, { jobsOnly = false } = {}) {
  let names;
  try {
    names = fs.readdirSync(logsDir(cfg)).filter((name) => name.endsWith('.log') && !(jobsOnly && name === 'triage.log'));
  } catch {
    return null;
  }
  const files = names.map((name) => path.join(logsDir(cfg), name)).map((file) => ({ file, at: fs.statSync(file).mtimeMs }));
  return files.sort((a, b) => b.at - a.at)[0]?.file ?? null;
}

/** The last `lines` lines of a file, reading only its end. */
export function tailText(file, lines = 40, maxBytes = 256_000) {
  let handle;
  try {
    handle = fs.openSync(file, 'r');
  } catch {
    return '';
  }
  try {
    const size = fs.fstatSync(handle).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(handle, buffer, 0, length, size - length);
    const all = buffer.toString('utf8').replace(/\n$/, '').split('\n');
    return `${all.slice(-lines).join('\n')}\n`;
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * Passes on everything appended to a file from now on, until the signal aborts.
 * Polls the size: file-change events are unreliable on Windows and network drives.
 */
export async function follow(file, write, { signal, everyMs = 500 } = {}) {
  const sizeOf = () => {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  };
  let offset = sizeOf();
  while (!signal?.aborted) {
    const size = sizeOf();
    if (size < offset) offset = 0; // the file was replaced
    if (size > offset) {
      const handle = fs.openSync(file, 'r');
      try {
        const buffer = Buffer.alloc(size - offset);
        fs.readSync(handle, buffer, 0, buffer.length, offset);
        write(buffer.toString('utf8'));
      } finally {
        fs.closeSync(handle);
      }
      offset = size;
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}
