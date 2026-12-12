import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { readProjectFiles } from '../../runtime/project-files.mjs';
import { verifyWebShell } from '../../runtime/web-delivery.mjs';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { MAX_WEB_BODY, filterWebRequestHeaders } from '../../runtime/web-protocol.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { computeLatencyStats } from '../reports.mjs';
import { HARNESS_SOURCE, MAX_FAILURE_SCREENSHOTS, MAX_PNG_BYTES, TEST_RUNNER_SOURCE } from './harness-source.mjs';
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

function getSkippedSuites(httpResult, browserResult) {
  const skipped = [];
  if (httpResult.skipped) skipped.push('api_test');
  if (browserResult.skipped) skipped.push('e2e_test');
  return skipped;
}

function skippedSuite() {
  return { ok: null, skipped: true, passed: 0, failed: 0, cases: [], failures: [], terminationConfirmed: true };
}

async function prepareAcceptanceScript({ kind, code, enabled, filePath, testDir, signal }) {
  if (!enabled) return null;
  const validation = validateAcceptanceScript(code, kind);
  if (validation.syntaxError) return { ok: false, error: validation.errors[0] };
  if (!validation.ok) throw new Error(`Invalid ${path.basename(filePath)}: ${validation.errors.join(' ')}`);
  await writeFile(filePath, code, 'utf8');
  return checkScriptSyntax(filePath, testDir, signal);
}

function syntaxCheckResult(check) {
  if (!check) return skippedSuite();
  return {
    ok: false, passed: 0, failed: check.ok ? 0 : 1, cases: [],
    failures: check.ok ? [] : [{ name: 'syntax', message: check.error, stack: '' }],
  };
}

async function prepareAcceptanceScripts({ testDir, httpTestCode, browserTestCode, runApiTest, runBrowser, signal }) {
  const httpFilePath = path.join(testDir, 'http.test.mjs');
  const browserFilePath = path.join(testDir, 'browser.test.mjs');
  await writeFile(path.join(testDir, 'harness.mjs'), HARNESS_SOURCE, 'utf8');
  await writeFile(path.join(testDir, 'runner.cjs'), TEST_RUNNER_SOURCE, 'utf8');
  const httpSyntax = await prepareAcceptanceScript({ kind: 'http', code: httpTestCode, enabled: runApiTest, filePath: httpFilePath, testDir, signal });
  const browserSyntax = await prepareAcceptanceScript({ kind: 'browser', code: browserTestCode, enabled: runBrowser, filePath: browserFilePath, testDir, signal });
  if (httpSyntax?.ok === false || browserSyntax?.ok === false) {
    return { syntaxError: { http: syntaxCheckResult(httpSyntax), browserSuite: syntaxCheckResult(browserSyntax) } };
  }
  return { httpFilePath, browserFilePath };
}

function emptyExecutionResult(sourceHash, http, browserSuite, scriptSyntaxError) {
  return {
    ok: !scriptSyntaxError,
    allPassed: !scriptSyntaxError,
    sourceHash,
    sourceUnchanged: true,
    terminationConfirmed: true,
    processes: [],
    browser: { version: null, closed: true },
    skippedSuites: getSkippedSuites(http, browserSuite),
    http,
    browserSuite: { ...browserSuite, screenshots: [] },
    scriptSyntaxError,
  };
}

// Browser cookies live in a per-preview namespace. HTTP acceptance tests speak
// the application contract through the very same validated runtime.request()
// the preview uses. Never expose bridge credentials to the candidate.
async function serveApplication(req, res, runtime) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_WEB_BODY) throw Object.assign(new Error('Body too large'), { code: 'body_limit' });
      chunks.push(chunk);
    }
    const result = await runtime.request({
      method: req.method, path: req.url.slice('/application'.length),
      headers: filterWebRequestHeaders(req.headers),
      body: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
    });
    res.writeHead(result.status, { ...result.headers, 'content-length': result.body.length });
    res.end(req.method === 'HEAD' ? undefined : result.body);
  } catch (cause) {
    if (res.destroyed || res.headersSent) return;
    const code = /^[a-z0-9_]{1,50}$/iu.test(cause?.code ?? '') ? cause.code : 'runtime_error';
    res.writeHead(502, { 'x-taskflow-runtime-error': code });
    res.end();
  }
}

function createAcceptanceBridge({ token, workspace, testDir, currentRuntime, browserEndpoint, startFreshRuntime }) {
  let bridgeLock = Promise.resolve();
  async function handleRequest(req) {
    if (req.method === 'GET' && req.url === '/status') {
      if (!currentRuntime()) await startFreshRuntime({ wipeDb: false });
      const runtime = currentRuntime();
      return { url: runtime.url, wsEndpoint: browserEndpoint(), applicationApi: typeof runtime.request === 'function' };
    }
    if (req.method === 'POST' && ['/restart', '/reset'].includes(req.url)) {
      return { url: await startFreshRuntime({ wipeDb: req.url === '/reset' }) };
    }
    return null;
  }
  return http.createServer((req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['x-taskflow-token'] !== token) {
      json(403, { error: 'forbidden' });
      return;
    }
    // Serialize lifecycle changes, never serialize concurrent business requests.
    if (req.url.startsWith('/application/')) {
      void serveApplication(req, res, currentRuntime());
      return;
    }
    const work = bridgeLock.catch(() => {}).then(async () => {
      try {
        const body = await handleRequest(req);
        if (body) json(200, body);
        else json(404, { error: 'not found' });
      } catch (cause) {
        json(500, { error: scrubPaths(cause?.message ?? 'bridge error', [workspace, testDir]) });
      }
    });
    bridgeLock = work;
  });
}

function formatParsedScriptResult(parsed, res, workspace, testDir) {
  return {
    ok: Boolean(parsed.ok && res.exitCode === 0 && res.terminationConfirmed),
    passed: Number(parsed.passed) || 0,
    ...(parsed.viewports?.length && { viewports: parsed.viewports }),
    failed: Number(parsed.failed) || 0,
    cases: Array.isArray(parsed.cases) ? parsed.cases : [],
    durationMs: Number(parsed.durationMs) || 0,
    failures: (Array.isArray(parsed.failures) ? parsed.failures : []).map(item => ({
      name: item.name ?? 'test',
      ...(item.observations?.length && { observations: item.observations }),
      message: scrubPaths(item.message ?? '', [workspace, testDir]),
      stack: scrubPaths(item.stack ?? '', [workspace, testDir]),
    })),
    stderr: scrubPaths(res.stderr ?? '', [workspace, testDir]),
    terminationConfirmed: Boolean(res.terminationConfirmed),
    exitCode: res.exitCode,
  };
}

async function readScreenshot(testDir, item) {
  if (!/^failure-[1-4]\.png$/u.test(item?.filename)) return null;
  const filename = path.join(testDir, 'screenshots', item.filename);
  try {
    const stat = await lstat(filename);
    if (!stat.isFile() || stat.size > MAX_PNG_BYTES) return null;
    const bytes = await readFile(filename);
    if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return null;
    return {
      filename: item.filename,
      viewport: item.viewport === 'mobile' ? 'mobile' : 'desktop',
      testName: String(item.testName).slice(0, 800),
      bytesBase64: bytes.toString('base64'),
    };
  } catch {
    return null;
  }
}

async function readFailureScreenshots(testDir, metadata) {
  if (!Array.isArray(metadata)) return [];
  const files = await Promise.all(metadata.slice(0, MAX_FAILURE_SCREENSHOTS).map(item => readScreenshot(testDir, item)));
  return files.filter(Boolean);
}

async function runAcceptanceScript({ filePath, scriptTimeoutMs, testDir, bridgeUrl, token, playwrightUrl, combinedSignal, workspace, stopOnFirstFailure, requireViewports }) {
  const res = await runProcess(process.execPath, [path.join(testDir, 'runner.cjs'), filePath], {
    cwd: testDir,
    env: {
      ...minimalEnv(),
      TASKFLOW_BRIDGE_URL: bridgeUrl,
      TASKFLOW_BRIDGE_TOKEN: token,
      ...(stopOnFirstFailure && { TASKFLOW_STOP_ON_FAILURE: '1' }),
      ...(requireViewports && { TASKFLOW_REQUIRE_VIEWPORTS: '1' }),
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
    const result = formatParsedScriptResult(parsed, res, workspace, testDir);
    const screenshots = playwrightUrl ? await readFailureScreenshots(testDir, parsed.screenshots) : [];
    return { ...result, ...(playwrightUrl && { screenshots }) };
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
}

function runSuiteOrSkip(enabled, options) {
  return enabled ? runAcceptanceScript(options) : skippedSuite();
}

async function summarizeExecutedSuites({ workspace, profile, expectedSourceHash, processes, browserVersion, browserRecord, httpResult, browserResult }) {
  const afterFiles = await readProjectFiles(workspace, { profile });
  const afterSourceHash = computeSourceHash(afterFiles, { profile });
  await verifyWebShell({ workspace });
  const sourceUnchanged = afterSourceHash === expectedSourceHash
    && processes.filter(p => p.kind === 'runtime').every(p => p.sourceUnchanged !== false);
  const terminationConfirmed = Boolean(
    httpResult.terminationConfirmed
    && browserResult.terminationConfirmed
    && processes.length > 0
    && processes.every(p => p.terminationConfirmed === true),
  );
  const allPassed = Boolean((httpResult.skipped || httpResult.ok) && (browserResult.skipped || browserResult.ok) && sourceUnchanged && terminationConfirmed);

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
    skippedSuites: getSkippedSuites(httpResult, browserResult),
    http: httpResult,
    browserSuite: browserResult,
    scriptSyntaxError: false,
  };
}

function shouldStartBrowser(runBrowser, runApiTest, httpResult, stopOnFirstFailure) {
  return runBrowser && !(stopOnFirstFailure && runApiTest && !httpResult.ok);
}

async function executePreparedSuites({
  workspace, profile, expectedSourceHash, testDir, httpFilePath, browserFilePath, executable, startRuntime,
  launchBrowser, runApiTest, runBrowser, timeoutMs, signal, onHttpComplete, onBrowserComplete, stopOnFirstFailure, requireViewports,
}) {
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
          if (attempt === 9) throw new Error('Acceptance environment: database reset failed');
          await new Promise(r => setTimeout(r, 100));
        }
      }
    }
  };

  const startFreshRuntime = async ({ wipeDb = false } = {}) => {
    await stopCurrentRuntime();
    if (processes.at(-1)?.terminationConfirmed === false) throw new Error('Acceptance environment: runtime stop unconfirmed');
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

  try {
    await startFreshRuntime({ wipeDb: true });
    bridgeServer = createAcceptanceBridge({
      token, workspace, testDir, startFreshRuntime,
      currentRuntime: () => runtime, browserEndpoint: () => browserSession?.wsEndpoint ?? null,
    });
    await new Promise(resolve => bridgeServer.listen(0, '127.0.0.1', resolve));
    const bridgePort = bridgeServer.address().port;
    const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

    const scriptOptions = { testDir, bridgeUrl, token, combinedSignal, workspace, stopOnFirstFailure };
    const httpResult = await runSuiteOrSkip(runApiTest, {
      ...scriptOptions, filePath: httpFilePath, scriptTimeoutMs: Math.min(60_000, timeoutMs),
    });
    if (runApiTest) httpResult.latencyStats = computeLatencyStats(httpResult.cases);
    onHttpComplete(httpResult);
    const proceed = shouldStartBrowser(runBrowser, runApiTest, httpResult, stopOnFirstFailure);
    if (proceed) {
      if (runApiTest) await startFreshRuntime({ wipeDb: true });
      browserSession = await launchBrowser({ signal: combinedSignal, timeoutMs });
    }
    const browserResult = await runSuiteOrSkip(proceed, {
      ...scriptOptions, requireViewports, filePath: browserFilePath, scriptTimeoutMs: Math.min(80_000, timeoutMs),
      playwrightUrl: browserSession?.playwrightModuleUrl ?? resolvePlaywrightModuleUrl(),
    });
    browserResult.screenshots ??= [];
    onBrowserComplete(browserResult);

    await stopCurrentRuntime();
    let browserRecord = null;
    const browserVersion = browserSession?.version ?? null;
    if (browserSession) {
      browserRecord = await browserSession.close();
      browserSession = null;
      processes.push(browserRecord);
    }

    return await summarizeExecutedSuites({ workspace, profile, expectedSourceHash, processes, browserVersion, browserRecord, httpResult, browserResult });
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

/**
 * Executes independent http.test.mjs and browser.test.mjs against a frozen candidate workspace.
 * Platform owns the runtime (MXC), browser (msedge), database lifecycle, and sourceHash integrity check.
 */
export async function runAcceptanceSuiteOnWorkspace({
  workspace,
  profile,
  httpTestCode,
  browserTestCode,
  executable = defaultSandboxExecutable(),
  startRuntime = startWebRuntime,
  launchBrowser = launchEdgeBrowser,
  runBrowser = true,
  runApiTest = true,
  timeoutMs = 150_000,
  stopOnFirstFailure = false,
  requireViewports = false,
  signal,
  onHttpComplete = () => {},
  onBrowserComplete = () => {},
} = {}) {
  const beforeFiles = await readProjectFiles(workspace, { profile });
  const expectedSourceHash = computeSourceHash(beforeFiles, { profile });
  await verifyWebShell({ workspace });

  if (!runApiTest && !runBrowser) {
    const result = emptyExecutionResult(expectedSourceHash, skippedSuite(), skippedSuite(), false);
    onHttpComplete(result.http);
    onBrowserComplete(result.browserSuite);
    return result;
  }
  const testDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-agentic-tests-'));
  try {
    const { httpFilePath, browserFilePath, syntaxError } = await prepareAcceptanceScripts({
      testDir, httpTestCode, browserTestCode, runApiTest, runBrowser, signal,
    });
    if (syntaxError) {
      onHttpComplete(syntaxError.http);
      onBrowserComplete(syntaxError.browserSuite);
      return emptyExecutionResult(expectedSourceHash, syntaxError.http, syntaxError.browserSuite, true);
    }
    return await executePreparedSuites({
      workspace, profile, expectedSourceHash, testDir, httpFilePath, browserFilePath, executable, startRuntime,
      launchBrowser, runApiTest, runBrowser, timeoutMs, signal, onHttpComplete, onBrowserComplete, stopOnFirstFailure, requireViewports,
    });
  } finally {
    await rm(testDir, { recursive: true, force: true }).catch(() => {});
  }
}
