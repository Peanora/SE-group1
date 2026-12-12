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

function validateScripts(httpTestCode, browserTestCode, runBrowser) {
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
}

function syntaxResult(check) {
  return {
    ok: check.ok, passed: 0, failed: check.ok ? 0 : 1, cases: [],
    failures: check.ok ? [] : [{ name: 'syntax', message: check.error, stack: '' }],
  };
}

async function prepareScripts({ testDir, httpTestCode, browserTestCode, runBrowser, signal }) {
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
  return { httpFilePath, browserFilePath, runnerPath, httpSyntax, browserSyntax };
}

function createTestRuntime({ workspace, startRuntime, executable, combinedSignal, timeoutMs, processes }) {
  let runtime = null;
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

  // A restart keeps the same SQLite database and its session cookies. A reset
  // (including the HTTP-to-browser transition) starts an isolated session.
  let cookieScope;
  const startFreshRuntime = async ({ wipeDb = false } = {}) => {
    await stopCurrentRuntime();
    if (wipeDb) {
      await wipeSqliteFiles();
      cookieScope = {};
    }
    runtime = await startRuntime({
      workspace,
      cookieScope,
      executable,
      signal: combinedSignal,
      timeoutMs: Math.min(90_000, timeoutMs),
      requestTimeoutMs: 12_000,
    });
    return runtime.url;
  };

  const currentUrl = async () => runtime?.url ?? startFreshRuntime();
  return { stopCurrentRuntime, startFreshRuntime, currentUrl };
}

function createTestBridge({ token, testRuntime, wsEndpoint, workspace, testDir }) {
  const { currentUrl, startFreshRuntime } = testRuntime;
  let bridgeLock = Promise.resolve();
  return http.createServer((req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    bridgeLock = bridgeLock.catch(() => {}).then(async () => {
      if (req.headers['x-taskflow-token'] !== token) return reply(403, { error: 'forbidden' });
      try {
        let url;
        if (req.method === 'GET' && req.url === '/status') {
          url = await currentUrl();
        } else if (req.method === 'POST' && (req.url === '/restart' || req.url === '/reset')) {
          url = await startFreshRuntime({ wipeDb: req.url === '/reset' });
        } else {
          return reply(404, { error: 'not found' });
        }
        reply(200, { url, wsEndpoint });
      } catch (cause) {
        reply(500, { error: scrubPaths(cause?.message ?? 'bridge error', [workspace, testDir]) });
      }
    });
  });
}

function parseScriptResult(res, filePath, workspace, testDir) {
  let parsed = null;
  try {
    parsed = JSON.parse((res.stdout || '').trim());
  } catch { /* fallback */ }
  if (parsed && typeof parsed === 'object') {
    const cases = Array.isArray(parsed.cases) ? parsed.cases : [];
    const skipped = cases.filter(c => c.skipped);
    const failures = Array.isArray(parsed.failures) ? parsed.failures : [];
    for (const c of skipped) failures.push({ name: c.name, message: 'Independent tests cannot be skipped.' });
    return {
      ok: Boolean(parsed.ok && !skipped.length && res.exitCode === 0 && res.terminationConfirmed),
      passed: Number(parsed.passed) || 0,
      failed: (Number(parsed.failed) || 0) + skipped.length,
      cases,
      failures: failures.map(item => ({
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
      message: scriptError(res, workspace, testDir),
      stack: '',
    }],
    terminationConfirmed: Boolean(res.terminationConfirmed),
    exitCode: res.exitCode,
  };
}

function scriptError(res, workspace, testDir) {
  return scrubPaths((res.stderr || res.stdout || `Test process exited with code ${res.exitCode} (${res.stopReason || 'error'})`).trim(), [workspace, testDir]);
}

function createScriptRunner({ runnerPath, testDir, bridgeUrl, token, playwrightUrl, combinedSignal, workspace }) {
  return async (filePath, scriptTimeoutMs) => {
    const res = await runProcess(process.execPath, [runnerPath, filePath], {
      cwd: testDir,
      env: {
        ...minimalEnv(),
        TASKFLOW_BRIDGE_URL: bridgeUrl,
        TASKFLOW_BRIDGE_TOKEN: token,
        ...(playwrightUrl ? {
          TASKFLOW_PLAYWRIGHT_URL: playwrightUrl,
          TASKFLOW_EXPECT_URL: pathToFileURL(require.resolve('@playwright/test')).href,
        } : {}),
      },
      signal: combinedSignal,
      timeoutMs: scriptTimeoutMs,
      maxOutputBytes: 256 * 1024,
    });
    return parseScriptResult(res, filePath, workspace, testDir);
  };
}

async function suiteResult({ workspace, expectedSourceHash, processes, httpResult, browserResult, browserVersion, browserRecord }) {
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
}

/**
 * Executes independent http.test.mjs and browser.test.mjs against a frozen candidate workspace.
 * Platform owns the runtime (MXC), browser (msedge), database lifecycle, and sourceHash integrity check.
 */
export function runAcceptanceSuiteOnWorkspace(options = {}) {
  return runSuite(options, null);
}

// Separate from the public full-suite entry used by release verification.
export function runBrowserStageOnWorkspace(options, http) {
  if (!http?.terminationConfirmed || !options.runBrowser) throw new Error('Expected a completed HTTP stage.');
  return runSuite(options, http);
}

async function runSuite({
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
}, priorHttp) {
  validateScripts(httpTestCode, browserTestCode, runBrowser);
  const beforeFiles = await readProjectFiles(workspace);
  const expectedSourceHash = computeSourceHash(beforeFiles);
  await verifyWebShell({ workspace });

  const testDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-agentic-tests-'));
  try {
    const scripts = await prepareScripts({ testDir, httpTestCode, browserTestCode, runBrowser, signal });
    const { httpSyntax, browserSyntax } = scripts;
    if (!httpSyntax.ok || !browserSyntax.ok) {
      return {
        ok: false, allPassed: false, sourceHash: expectedSourceHash, sourceUnchanged: true,
        terminationConfirmed: true, processes: [], browser: { version: null, closed: true },
        http: syntaxResult(httpSyntax), browserSuite: syntaxResult(browserSyntax), scriptSyntaxError: true,
      };
    }
    return await executeScripts({
      workspace, executable, startRuntime, launchBrowser, runBrowser, timeoutMs, signal,
      onHttpComplete, onBrowserComplete, expectedSourceHash, testDir, scripts, priorHttp,
    });
  } finally {
    await rm(testDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function executeScripts({
  workspace, executable, startRuntime, launchBrowser, runBrowser, timeoutMs, signal,
  onHttpComplete, onBrowserComplete, expectedSourceHash, testDir, scripts, priorHttp,
}) {
  const { httpFilePath, browserFilePath, runnerPath } = scripts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('acceptance_timeout')), timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const combinedSignal = controller.signal;

  const processes = [];
  let browserSession = null;
  let bridgeServer = null;
  const testRuntime = createTestRuntime({ workspace, startRuntime, executable, combinedSignal, timeoutMs, processes });
  const { startFreshRuntime, stopCurrentRuntime } = testRuntime;
  const token = randomBytes(24).toString('hex');
  const playwrightUrl = resolvePlaywrightModuleUrl();

  try {
    await startFreshRuntime({ wipeDb: true });
    if (runBrowser) {
      browserSession = await launchBrowser({ signal: combinedSignal, timeoutMs });
    }

    bridgeServer = createTestBridge({
      token, testRuntime, wsEndpoint: browserSession?.wsEndpoint ?? null, workspace, testDir,
    });
    await new Promise(resolve => bridgeServer.listen(0, '127.0.0.1', resolve));
    const bridgePort = bridgeServer.address().port;
    const bridgeUrl = `http://127.0.0.1:${bridgePort}`;
    const runScriptFile = createScriptRunner({
      runnerPath, testDir, bridgeUrl, token, playwrightUrl, combinedSignal, workspace,
    });

    const httpResult = priorHttp ?? await runScriptFile(httpFilePath, Math.min(60_000, timeoutMs));
    if (!priorHttp) {
      httpResult.latencyStats = computeLatencyStats(httpResult.cases);
      onHttpComplete(httpResult);
    }
    let browserResult = { ok: true, skipped: !runBrowser, passed: 0, failed: 0, cases: [], failures: [], terminationConfirmed: true };
    if (runBrowser) {
      if (!priorHttp) await startFreshRuntime({ wipeDb: true });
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

    return await suiteResult({
      workspace, expectedSourceHash, processes, httpResult, browserResult, browserVersion, browserRecord,
    });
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
  }
}
