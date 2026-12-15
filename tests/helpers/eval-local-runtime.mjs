import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv } from '../../lib/runtime/managed-process.mjs';

const LOCAL_RUNTIME_CHILD_SCRIPT = String.raw`
import http from 'node:http';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const workspace = process.env.TASKFLOW_LOCAL_WORKSPACE;
const dbPath = process.env.TASKFLOW_LOCAL_DB;
const appPath = path.join(workspace, 'src', 'app.mjs');
await mkdir(path.dirname(dbPath), { recursive: true });
const mod = await import(pathToFileURL(appPath).href);
const app = await mod.createApp({ databasePath: dbPath });
const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k.toLowerCase(), v]),
    );
    const out = await app.handle({ method: req.method, path: req.url, headers, body });
    res.writeHead(out?.status ?? 200, out?.headers || {});
    res.end(out?.body ?? '');
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: err?.message || 'internal_error' }));
  }
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const { port } = server.address();
process.stdout.write(JSON.stringify({ ready: true, url: 'http://127.0.0.1:' + port }) + '\n');
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); } catch {}
  try { if (typeof app.close === 'function') await app.close(); } catch {}
  process.exit(0);
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { if (chunk.includes('STOP')) void shutdown(); });
process.stdin.resume();
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
`;

function killQuietly(child, signal) {
  try { child.kill(signal); } catch { /* process may have already exited */ }
}

function waitForLocalRuntimeReady(child) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      killQuietly(child, 'SIGKILL');
      reject(new Error(`Local runtime startup timed out. ${stderr.slice(0, 400)}`));
    }, 15_000);
    const cleanup = () => { clearTimeout(timer); };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk; });
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const nl = stdout.indexOf('\n');
      if (nl < 0) return;
      const line = stdout.slice(0, nl).trim();
      try {
        const msg = JSON.parse(line);
        if (msg?.ready && msg.url) { cleanup(); resolve(msg.url); }
      } catch {
        // Ignore non-JSON candidate log lines before readiness handshake.
      }
    });
    child.once('error', err => { cleanup(); reject(err); });
    child.once('exit', code => { cleanup(); reject(new Error(`Local runtime exited early (code ${code}): ${stderr.slice(0, 600)}`)); });
  });
}

function stopLocalRuntimeChild(child) {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.killed) {
      resolve({ status: 'stopped', exitCode: child.exitCode ?? 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true });
      return;
    }
    const timer = setTimeout(() => {
      killQuietly(child, 'SIGKILL');
    }, 3000);
    child.once('exit', code => {
      clearTimeout(timer);
      resolve({ status: 'stopped', exitCode: code ?? 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true });
    });
    try { child.stdin.write('STOP\n'); child.stdin.end(); } catch { killQuietly(child); }
  });
}

export function createLocalProtocolRuntime() {
  return async ({ workspace }) => {
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const dbPath = path.join(tmpDir, 'app.sqlite');
    const child = spawn(process.execPath, ['--input-type=module', '-e', LOCAL_RUNTIME_CHILD_SCRIPT], {
      cwd: workspace,
      env: { ...minimalEnv(), TASKFLOW_LOCAL_WORKSPACE: workspace, TASKFLOW_LOCAL_DB: dbPath },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const url = await waitForLocalRuntimeReady(child);
    return {
      url,
      pid: child.pid,
      stop: () => stopLocalRuntimeChild(child),
    };
  };
}
