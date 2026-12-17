import { deliverySnapshot } from './delivery-evidence.mjs';
import { createSqliteFixture } from './sqlite-fixture.mjs';
import { safeTrace } from '../diagnostics.mjs';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { readProjectFiles } from '../../runtime/project-files.mjs';
import { verifyWebShell } from '../../runtime/web-delivery.mjs';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { computeLatencyStats } from '../reports.mjs';
import { HARNESS_SOURCE, TEST_RUNNER_SOURCE } from './harness-source.mjs';
import { enforceCapacityChecks } from './capacity-verification.mjs';
import { browserShutdown, incompleteHttpRun, suiteWindow } from './lifecycle.mjs';
import { validateAcceptanceScript } from './validation.mjs';
import { createPlaywrightProject, runNativePlaywright } from './playwright-native.mjs';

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
  return safeTrace(out).slice(0, 6000);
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
  const close = browserShutdown(server);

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
  return httpValidation.testCount;
}

function syntaxResult(check) {
  return {
    ok: check.ok, passed: 0, failed: check.ok ? 0 : 1, cases: [],
    failures: check.ok ? [] : [{ name: 'syntax', message: check.error, stack: '' }],
  };
}

async function prepareScripts({ testDir, httpTestCode, signal }) {
  const harnessPath = path.join(testDir, 'harness.mjs');
  const runnerPath = path.join(testDir, 'runner.cjs');
  const httpFilePath = path.join(testDir, 'http.test.mjs');

  await writeFile(harnessPath, HARNESS_SOURCE, 'utf8');
  await writeFile(runnerPath, TEST_RUNNER_SOURCE, 'utf8');
  await writeFile(httpFilePath, httpTestCode, 'utf8');

  const httpSyntax = await checkScriptSyntax(httpFilePath, testDir, signal);
  return { httpFilePath, runnerPath, httpSyntax };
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
          if (attempt === 9) throw err;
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
      timeoutMs: Math.min(600_000, timeoutMs),
      requestTimeoutMs: 12_000,
    });
    return runtime.url;
  };

  const currentUrl = async () => runtime?.url ?? startFreshRuntime();
  return { stopCurrentRuntime, startFreshRuntime, currentUrl };
}

function sqliteAction(fixture, route) {
  if (route === '/fixture/end') return fixture.end();
  if (route === '/fixture/busy') return fixture.start('busy');
  if (route === '/fixture/abort') return fixture.start('abort');
  throw Error('Unknown fixture.');
}

function isFixtureRequest(req) {
  return req.method === 'POST' && req.url.startsWith('/fixture/');
}

function inspectSubmission(req, delivery) {
  return delivery && req.method === 'POST' && req.url === '/delivery';
}

function createTestBridge({ token, testRuntime, workspace, testDir, fixture, delivery }) {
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
        if (inspectSubmission(req, delivery)) return reply(200, delivery);
        if (fixture && isFixtureRequest(req))
          return reply(200, sqliteAction(fixture, req.url));
        if (fixture?.busy()) return reply(409, { error: 'Wait for the isolated database fault request to finish.' });
        let url;
        if (req.method === 'GET' && req.url === '/status') {
          url = await currentUrl();
        } else if (req.method === 'POST' && (req.url === '/restart' || req.url === '/reset')) {
          url = await startFreshRuntime({ wipeDb: req.url === '/reset' });
        } else {
          return reply(404, { error: 'not found' });
        }
        reply(200, { url });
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

function createScriptRunner({ runnerPath, testDir, bridgeUrl, token, combinedSignal, workspace }) {
  return async (filePath, scriptTimeoutMs) => {
    const res = await runProcess(process.execPath, [runnerPath, filePath], {
      cwd: testDir,
      env: {
        ...minimalEnv(),
        TASKFLOW_BRIDGE_URL: bridgeUrl,
        TASKFLOW_BRIDGE_TOKEN: token,
        TASKFLOW_PROGRESS: '1',
      },
      signal: combinedSignal,
      timeoutMs: scriptTimeoutMs,
      maxOutputBytes: 256 * 1024,
    });
    if (res.stopReason) {
      const timeout = res.stopReason === 'timeout' || combinedSignal.reason?.name === 'TimeoutError';
      const reason = timeout ? 'HTTP test deadline reached (' + scriptTimeoutMs + ' ms)' : 'HTTP test stopped (' + res.stopReason + ')';
      res.stdout = JSON.stringify(await incompleteHttpRun(testDir, reason));
    }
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
  testPlan, replayCases,
  httpTestCode,
  browserTestCode,
  browserTitles,
  executable = defaultSandboxExecutable(),
  startRuntime = startWebRuntime,
  launchBrowser = launchEdgeBrowser,
  runBrowser = true,
  runAllBrowserCases = false,
  timeoutMs,
  signal,
  onHttpComplete = () => {},
  onBrowserComplete = () => {},
}, priorHttp) {
  const testCount = validateScripts(httpTestCode, browserTestCode, runBrowser);
  const windowMs = suiteWindow({ timeoutMs, http: priorHttp ? 0 : testCount, browser: runBrowser ? browserTitles?.length ?? 1 : 0 });
  const beforeFiles = await readProjectFiles(workspace);
  const expectedSourceHash = computeSourceHash(beforeFiles);
  await verifyWebShell({ workspace });

  const testDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'taskflow-agentic-tests-')));
  try {
    const scripts = priorHttp ? null : await prepareScripts({ testDir, httpTestCode, signal });
    if (scripts && !scripts.httpSyntax.ok) {
      return {
        ok: false, allPassed: false, sourceHash: expectedSourceHash, sourceUnchanged: true,
        terminationConfirmed: true, processes: [], browser: { version: null, closed: true },
        http: syntaxResult(scripts.httpSyntax), browserSuite: syntaxResult({ ok: true }), scriptSyntaxError: true,
      };
    }
    return await executeScripts({
      workspace, executable, startRuntime, launchBrowser, runBrowser, runAllBrowserCases, timeoutMs: windowMs, signal, browserTestCode, browserTitles,
      onHttpComplete, onBrowserComplete, expectedSourceHash, testDir, scripts, priorHttp, beforeFiles, httpTestCode, testPlan, replayCases,
    });
  } finally {
    await rm(testDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function withRuntimeBridge(options, task) {
  const { workspace, testDir } = options;
  const testRuntime = createTestRuntime(options);
  const token = randomBytes(24).toString('hex');
  const fixture = options.httpFixtures ? createSqliteFixture(workspace) : null;
  const server = createTestBridge({ token, testRuntime, workspace, testDir, fixture, delivery: options.delivery });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const bridgeUrl = 'http://127.0.0.1:' + server.address().port;
    return await task({ testRuntime, bridgeUrl, token });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    try { fixture?.close(); } finally { await testRuntime.stopCurrentRuntime(); }
  }
}

// The CLI and direct Playwright authoring use identical browser controls.
// The runtime bridge provides a fresh SQLite database for each Playwright test.
export async function withBrowserProject(options, task) {
  const { testDir, processes, launchBrowser, combinedSignal, timeoutMs, authoring, runAllBrowserCases = false, captureFailures = false } = options;
  return withRuntimeBridge(options, async ({ testRuntime, bridgeUrl, token }) => {
    const browser = await launchBrowser({ signal: combinedSignal, timeoutMs });
    try {
      const project = await createPlaywrightProject({
        dir: testDir, wsEndpoint: browser.wsEndpoint, bridgeUrl, token, authoring, runAll: runAllBrowserCases, captureFailures,
      });
      const resetApp = () => testRuntime.startFreshRuntime({ wipeDb: true });
      return await task(project, browser.version, { wsEndpoint: browser.wsEndpoint, resetApp });
    } finally {
      const record = await browser.close();
      processes.push(record);
      if (!record.terminationConfirmed) throw new Error('Playwright browser termination unconfirmed.');
    }
  });
}

async function runHttpScript(options, scripts) {
  const { testDir, workspace, combinedSignal, timeoutMs } = options;
  return withRuntimeBridge({ ...options, httpFixtures: true }, async ({ testRuntime, token, bridgeUrl }) => {
    await testRuntime.startFreshRuntime({ wipeDb: true });
    const runScriptFile = createScriptRunner({ runnerPath: scripts.runnerPath, testDir, bridgeUrl, token, combinedSignal, workspace });
    const result = await runScriptFile(scripts.httpFilePath, timeoutMs);
    result.latencyStats = computeLatencyStats(result.cases);
    return result;
  });
}

async function executeScripts({
  workspace, executable, startRuntime, launchBrowser, runBrowser, runAllBrowserCases, timeoutMs, signal, browserTestCode, browserTitles,
  onHttpComplete, onBrowserComplete, expectedSourceHash, testDir, scripts, priorHttp, beforeFiles, httpTestCode, testPlan, replayCases,
}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const processes = [];
  const options = { workspace, executable, startRuntime, launchBrowser, combinedSignal, timeoutMs, testDir, processes, runAllBrowserCases };
  const httpResult = priorHttp ?? await runHttpScript(options, scripts);
  if (!priorHttp) {
    enforceCapacityChecks(httpResult, testPlan?.testMatrix, replayCases);
    httpResult.testedSourceHash = expectedSourceHash;
    httpResult.testedScriptHash = createHash('sha256').update(httpTestCode).digest('hex');
    onHttpComplete(httpResult);
  }
  let browserVersion = null;
  let browserResult = { ok: true, skipped: true, passed: 0, failed: 0, cases: [], failures: [], terminationConfirmed: true };
  if (runBrowser) {
    const delivery = deliverySnapshot(beforeFiles, httpResult, expectedSourceHash, httpTestCode);
    browserResult = await withBrowserProject({ ...options, delivery }, (project, version) => {
      browserVersion = version;
      return runNativePlaywright(project, browserTestCode, combinedSignal, timeoutMs, browserTitles);
    });
  }
  onBrowserComplete(browserResult);
  const browserRecord = processes.find(p => p.kind === 'browser');
  return suiteResult({ workspace, expectedSourceHash, processes, httpResult, browserResult, browserVersion, browserRecord });
}
