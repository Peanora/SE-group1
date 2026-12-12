import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Include sandbox reset costs for each SQLite test and browser setup per case.
// Explicit deadlines and the parent abort signal always take precedence.
export function suiteWindow({ http = 0, browser = 0, timeoutMs }) {
  return timeoutMs ?? Math.min(900_000, Math.max(150_000, 30_000 + http * 8000 + browser * 20_000));
}

async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

// Closing the transport, including a rejected kill, is not the OS process
// event. Subscribe immediately and wait independently for the child's close.
export function browserShutdown(server, { gracefulMs = 12_000, forceMs = 8000 } = {}) {
  const child = server.process();
  let exited = child.exitCode != null || child.signalCode != null;
  const stopped = exited ? Promise.resolve() : new Promise(resolve => {
    child.once('close', () => { exited = true; resolve(); });
  });
  let closing;
  async function stop() {
    const graceful = Promise.resolve().then(() => server.close()).catch(() => {});
    await within(Promise.all([graceful, stopped]), gracefulMs);
    if (!exited) {
      Promise.resolve().then(() => server.kill()).catch(() => {});
      await within(stopped, forceMs);
    }
    return { kind: 'browser', pid: child.pid ?? null, exitCode: child.exitCode,
      status: exited ? 'stopped' : 'reconciliation_required', terminationConfirmed: exited };
  }
  return () => closing ??= stop();
}

// Progress is diagnostic only. A partial journal can never authorize release,
// even if every recorded case happened to pass before the runner was stopped.
export async function incompleteHttpRun(testDir, reason) {
  const log = await readFile(path.join(testDir, 'progress.jsonl'), 'utf8').catch(() => '');
  const cases = [];
  let active = '';
  for (const line of log.split('\n')) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { break; } // torn final write
    if (typeof entry.start === 'string') active = entry.start;
    if (entry.finished?.name) {
      cases.push(entry.finished);
      if (active === entry.finished.name) active = '';
    }
  }
  const failures = cases.filter(c => !c.passed && !c.skipped).map(c => ({
    name: c.name, message: 'Failed before the HTTP test runner stopped.', stack: '',
  }));
  failures.push({ name: 'http.test.mjs', message: reason + ' after ' + cases.length + ' cases' + (active ? ' during ' + active : ''), stack: '' });
  return { ok: false, passed: cases.filter(c => c.passed).length, failed: failures.length, cases, failures };
}
