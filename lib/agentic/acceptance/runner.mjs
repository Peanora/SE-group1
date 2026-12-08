import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { readProjectFiles } from '../../runtime/project-files.mjs';
import { verifyWebShell } from '../../runtime/web-delivery.mjs';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { computeLatencyStats } from '../reports.mjs';
import { HARNESS_SOURCE, TEST_RUNNER_SOURCE } from './harness-source.mjs';
import { validateAcceptanceScript } from './validation.mjs';

const require = createRequire(import.meta.url);

function scrubPaths(text, dirs = []) {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  for (const dir of dirs.filter(Boolean)) {
    const posix = dir.replace(/\\/gu, '/');
    const escWin = dir.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const escPosix = posix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    out = out.replace(new RegExp(`file:///${escPosix}/?`, 'giu'), '');
    out = out.replace(new RegExp(`${escWin}[\\\\/]?`, 'giu'), '');
    out = out.replace(new RegExp(`${escPosix}/?`, 'giu'), '');
  }
  out = out.replace(/[A-Za-z]:\\[^\s"'`)]+/gu, '<host-path>');
  return out.slice(0, 6000);
}

export async function launchEdgeBrowser({ signal, timeoutMs = 60_000 }) {
  const { chromium } = await import('playwright-core');
  signal?.throwIfAborted();
  const baseLaunch = {
    headless: true,
    chromiumSandbox: true,
    env: minimalEnv(),
    timeout: Math.min(15_000, timeoutMs),
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  };
  const channels = process.platform === 'darwin' ? ['msedge', 'chrome', undefined] : ['msedge'];
  let server = null;
  let lastLaunchErr = null;
  for (const channel of channels) {
    try {
      server = await chromium.launchServer(channel ? { ...baseLaunch, channel } : baseLaunch);
      break;
    } catch (err) {
      lastLaunchErr = err;
    }
  }
  if (!server) throw lastLaunchErr || new Error('无法启动受控无头浏览器。');
  const child = server.process();
  let exited = child.exitCode !== null || child.signalCode !== null;
  let resolveExit;
  const exitPromise = new Promise(resolve => { resolveExit = resolve; });
  if (exited) resolveExit();
  child.once('close', () => { exited = true; resolveExit(); });

  let closing = null;
  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      const waitBound = async (promise, ms) => {
        let timer;
        try {
          await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('browser close timeout')), ms); })]);
        } finally {
          clearTimeout(timer);
        }
      };
      try {
        await waitBound((async () => { await server.close(); await exitPromise; })(), 6000);
      } catch {
        try { await waitBound(server.kill().then(() => exitPromise), 3000); } catch { /* unconfirmed */ }
      }
      return {
        kind: 'browser',
        pid: child.pid ?? null,
        status: exited ? 'stopped' : 'reconciliation_required',
        exitCode: child.exitCode,
        terminationConfirmed: exited,
      };
    })();
    return closing;
  };

  let version = 'msedge';
  try {
    const probe = await chromium.connect(server.wsEndpoint(), { timeout: 5000 });
    version = probe.version();
    await probe.close();
  } catch { /* keep default */ }

  return {
    wsEndpoint: server.wsEndpoint(),
    pid: child.pid ?? null,
    version,
    close,
  };
}

function resolvePlaywrightModuleUrl() {
  try {
    const resolved = require.resolve('playwright-core');
    return pathToFileURL(resolved).href;
  } catch {
    return '';
  }
}

async function checkScriptSyntax(filePath, cwd, signal) {
  const res = await runProcess(process.execPath, ['--check', filePath], {
    cwd,
    env: minimalEnv(),
    signal,
    timeoutMs: 10_000,
    maxOutputBytes: 32_768,
  });
  return {
    ok: res.exitCode === 0 && res.terminationConfirmed === true,
    error: res.exitCode === 0 ? null : scrubPaths((res.stderr || res.stdout || 'syntax error').trim(), [cwd]),
  };
}

/**
 * Executes independent http.test.mjs and browser.test.mjs against a frozen candidate workspace.
 * Platform owns the runtime (MXC), browser (msedge), database lifecycle, and sourceHash integrity check.
 */
export async function runAcceptanceSuiteOnWorkspace({
  workspace,
  httpTestCode,
  browserTestCode,
  executable = defaultSandboxExecutable(),
  startRuntime = startWebRuntime,
  launchBrowser = launchEdgeBrowser,
  runBrowser = true,
  timeoutMs = 150_000,
  signal,
  onHttpComplete = () => {},
  onBrowserComplete = () => {},
} = {}) {
  const httpValidation = validateAcceptanceScript(httpTestCode, 'http');
  if (!httpValidation.ok) {
    throw new Error(`Invalid http.test.mjs: ${httpValidation.errors.join(' ')}`);
  }
  if (runBrowser) {
    const browserValidation = validateAcceptanceScript(browserTestCode, 'browser');
    if (!browserValidation.ok) {
      throw new Error(`Invalid browser.test.mjs: ${browserValidation.errors.join(' ')}`);
    }
  }

  const beforeFiles = await readProjectFiles(workspace);
  const expectedSourceHash = computeSourceHash(beforeFiles);
  await verifyWebShell({ workspace });

  const testDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-agentic-tests-'));
  const harnessPath = path.join(testDir, 'harness.mjs');
  const runnerPath = path.join(testDir, 'runner.cjs');
  const httpFilePath = path.join(testDir, 'http.test.mjs');
  const browserFilePath = path.join(testDir, 'browser.test.mjs');

  await writeFile(harnessPath, HARNESS_SOURCE, 'utf8');
  await writeFile(runnerPath, TEST_RUNNER_SOURCE, 'utf8');
  await writeFile(httpFilePath, httpTestCode, 'utf8');
  if (runBrowser) await writeFile(browserFilePath, browserTestCode, 'utf8');

  const httpSyntax = await checkScriptSyntax(httpFilePath, testDir, signal);
  const browserSyntax = runBrowser ? await checkScriptSyntax(browserFilePath, testDir, signal) : { ok: true, error: null };
  if (!httpSyntax.ok || !browserSyntax.ok) {
    await rm(testDir, { recursive: true, force: true }).catch(() => {});
    return {
      ok: false,
      allPassed: false,
      sourceHash: expectedSourceHash,
      sourceUnchanged: true,
      terminationConfirmed: true,
      processes: [],
      browser: { version: null, closed: true },
      http: { ok: httpSyntax.ok, passed: 0, failed: httpSyntax.ok ? 0 : 1, cases: [], failures: httpSyntax.ok ? [] : [{ name: 'syntax', message: httpSyntax.error, stack: '' }] },
      browserSuite: { ok: browserSyntax.ok, passed: 0, failed: browserSyntax.ok ? 0 : 1, cases: [], failures: browserSyntax.ok ? [] : [{ name: 'syntax', message: browserSyntax.error, stack: '' }] },
      scriptSyntaxError: true,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('acceptance_timeout')), timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const combinedSignal = controller.signal;

  const processes = [];
  let runtime = null;
  let browserSession = null;
  let bridgeServer = null;

  const stopCurrentRuntime = async () => {
    if (!runtime) return;
    const current = runtime;
    runtime = null;
    try {
      const record = await current.stop();
      processes.push({ kind: 'runtime', pid: current.pid ?? null, ...record });
    } catch {
      processes.push({ kind: 'runtime', pid: current.pid ?? null, status: 'reconciliation_required', terminationConfirmed: false, sourceUnchanged: false });
    }
  };

  const wipeSqliteFiles = async () => {
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const target = path.join(tmpDir, `app.sqlite${suffix}`);
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          await rm(target, { force: true });
          break;
        } catch (err) {
          if (err?.code === 'ENOENT') break;
          await new Promise(r => setTimeout(r, 100));
        }
      }
    }
  };

  const startFreshRuntime = async ({ wipeDb = false } = {}) => {
    await stopCurrentRuntime();
    if (wipeDb) await wipeSqliteFiles();
    runtime = await startRuntime({
      workspace,
      executable,
      signal: combinedSignal,
      timeoutMs: Math.min(90_000, timeoutMs),
      requestTimeoutMs: 12_000,
    });
    return runtime.url;
  };

  const token = randomBytes(24).toString('hex');
  const playwrightUrl = resolvePlaywrightModuleUrl();

  try {
    await startFreshRuntime({ wipeDb: true });
    if (runBrowser) {
      browserSession = await launchBrowser({ signal: combinedSignal, timeoutMs });
    }

    let bridgeLock = Promise.resolve();
    bridgeServer = http.createServer((req, res) => {
      const work = bridgeLock.catch(() => {}).then(async () => {
        if (req.headers['x-taskflow-token'] !== token) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'forbidden' }));
          return;
        }
        try {
          if (req.method === 'GET' && req.url === '/status') {
            if (!runtime) await startFreshRuntime({ wipeDb: false });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ url: runtime.url, wsEndpoint: browserSession?.wsEndpoint ?? null }));
            return;
          }
          if (req.method === 'POST' && req.url === '/restart') {
            const url = await startFreshRuntime({ wipeDb: false });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ url, wsEndpoint: browserSession?.wsEndpoint ?? null }));
            return;
          }
          if (req.method === 'POST' && req.url === '/reset') {
            const url = await startFreshRuntime({ wipeDb: true });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ url, wsEndpoint: browserSession?.wsEndpoint ?? null }));
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
        } catch (cause) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: scrubPaths(cause?.message ?? 'bridge error', [workspace, testDir]) }));
        }
      });
      bridgeLock = work;
    });
    await new Promise(resolve => bridgeServer.listen(0, '127.0.0.1', resolve));
    const bridgePort = bridgeServer.address().port;
    const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

    const runScriptFile = async (filePath, scriptTimeoutMs) => {
      const res = await runProcess(process.execPath, [runnerPath, filePath], {
        cwd: testDir,
        env: {
          ...minimalEnv(),
          TASKFLOW_BRIDGE_URL: bridgeUrl,
          TASKFLOW_BRIDGE_TOKEN: token,
          ...(playwrightUrl ? { TASKFLOW_PLAYWRIGHT_URL: playwrightUrl } : {}),
        },
        signal: combinedSignal,
        timeoutMs: scriptTimeoutMs,
        maxOutputBytes: 256 * 1024,
      });
      let parsed = null;
      try {
        parsed = JSON.parse((res.stdout || '').trim());
      } catch { /* fallback */ }
      if (parsed && typeof parsed === 'object') {
        return {
          ok: Boolean(parsed.ok && res.exitCode === 0 && res.terminationConfirmed),
          passed: Number(parsed.passed) || 0,
          failed: Number(parsed.failed) || 0,
          cases: Array.isArray(parsed.cases) ? parsed.cases : [],
          failures: (Array.isArray(parsed.failures) ? parsed.failures : []).map(item => ({
            name: item.name ?? 'test',
            message: scrubPaths(item.message ?? '', [workspace, testDir]),
            stack: scrubPaths(item.stack ?? '', [workspace, testDir]),
          })),
          stderr: scrubPaths(res.stderr ?? '', [workspace, testDir]),
          terminationConfirmed: Boolean(res.terminationConfirmed),
          exitCode: res.exitCode,
        };
      }
      return {
        ok: false,
        passed: 0,
        failed: 1,
        cases: [],
        failures: [{
          name: path.basename(filePath),
          message: scrubPaths((res.stderr || res.stdout || `Test process exited with code ${res.exitCode} (${res.stopReason || 'error'})`).trim(), [workspace, testDir]),
          stack: '',
        }],
        terminationConfirmed: Boolean(res.terminationConfirmed),
        exitCode: res.exitCode,
      };
    };

    const httpResult = await runScriptFile(httpFilePath, Math.min(60_000, timeoutMs));
    httpResult.latencyStats = computeLatencyStats(httpResult.cases);
    onHttpComplete(httpResult);
    let browserResult = { ok: true, skipped: !runBrowser, passed: 0, failed: 0, cases: [], failures: [], terminationConfirmed: true };
    if (runBrowser) {
      await startFreshRuntime({ wipeDb: true });
      browserResult = await runScriptFile(browserFilePath, Math.min(80_000, timeoutMs));
    }
    onBrowserComplete(browserResult);

    await stopCurrentRuntime();
    let browserRecord = null;
    const browserVersion = browserSession?.version ?? null;
    if (browserSession) {
      browserRecord = await browserSession.close();
      browserSession = null;
      processes.push(browserRecord);
    }

    const afterFiles = await readProjectFiles(workspace);
    const afterSourceHash = computeSourceHash(afterFiles);
    await verifyWebShell({ workspace });
    const sourceUnchanged = afterSourceHash === expectedSourceHash
      && processes.filter(p => p.kind === 'runtime').every(p => p.sourceUnchanged !== false);
    const terminationConfirmed = Boolean(
      httpResult.terminationConfirmed
      && browserResult.terminationConfirmed
      && processes.length > 0
      && processes.every(p => p.terminationConfirmed === true),
    );
    const allPassed = Boolean(httpResult.ok && browserResult.ok && sourceUnchanged && terminationConfirmed);

    return {
      ok: allPassed,
      allPassed,
      sourceHash: expectedSourceHash,
      sourceUnchanged,
      terminationConfirmed,
      processes,
      browser: {
        version: browserVersion,
        closed: browserRecord ? browserRecord.terminationConfirmed === true : true,
      },
      http: httpResult,
      browserSuite: browserResult,
      scriptSyntaxError: false,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await stopCurrentRuntime().catch(() => {});
    if (browserSession) {
      const record = await browserSession.close().catch(() => ({ kind: 'browser', terminationConfirmed: false, status: 'reconciliation_required' }));
      processes.push(record);
      browserSession = null;
    }
    if (bridgeServer) {
      await new Promise(resolve => bridgeServer.close(resolve)).catch(() => {});
    }
    await rm(testDir, { recursive: true, force: true }).catch(() => {});
  }
}
