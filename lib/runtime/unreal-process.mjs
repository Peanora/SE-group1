import { execFile, spawn } from 'node:child_process';
import { open } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const owned = new WeakMap();

export function spawnControlledProcess(executable, args, options = {}, spawnImpl = spawn) {
  const child = spawnImpl(executable, args, { ...options, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', () => { if (!child.pid) resolve(); });
  });
  owned.set(child, exit);
  child.stderr?.resume();
  return child;
}

function exited(exit, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    exit.then(() => { clearTimeout(timer); resolve(true); });
  });
}

export async function terminateProcessTreeAndWait(child, { graceMs = 3000, timeoutMs = 15000 } = {}) {
  const exit = owned.get(child);
  if (!exit) throw Error('Not an owned process');
  if (await exited(exit, graceMs)) return;
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0 || child.pid === process.pid) throw Error('Invalid child PID');
  if (process.platform === 'win32') {
    await promisify(execFile)('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: timeoutMs })
      .catch(error => { if (child.exitCode == null && !child.signalCode) throw error; });
  } else child.kill('SIGKILL');
  if (!await exited(exit, timeoutMs)) throw Error('UE exit timeout');
}

export async function waitForFileUnlock(filePath, { timeoutMs = 15000, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const file = await open(filePath, 'r+');
      await file.close();
      return;
    } catch (error) {
      if (error.code === 'ENOENT') return;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || Date.now() >= deadline) throw error;
      await delay(100, undefined, { signal });
    }
  }
}
