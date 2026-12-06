/** Small durable JSON files: atomic writes, an append-only audit log, and a single-instance lock. */
import fs from 'node:fs';
import path from 'node:path';

export function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
  // A corrupt state file is a fault to look at, never a reason to start from nothing.
  return JSON.parse(text);
}

export function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function appendLine(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Only one watcher may run per state folder: two would answer every message twice. */
export function acquireLock(stateDir) {
  const file = path.join(stateDir, 'watcher.lock');
  fs.mkdirSync(stateDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => {
        try {
          if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.unlinkSync(file);
        } catch { /* already gone */ }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (pid && alive(pid)) throw new Error(`Another watcher (pid ${pid}) is using ${stateDir}.`);
      fs.unlinkSync(file);
    }
  }
  throw new Error(`Could not take the lock in ${stateDir}.`);
}
