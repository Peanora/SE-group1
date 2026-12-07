import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { minimalEnv, runProcess } from './managed-process.mjs';
import { applyProjectFiles, readProjectFiles } from './project-files.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from './web-delivery.mjs';
import { startWebRuntime } from './web-runtime.mjs';
import { computeSourceHash } from './agentic-coder.mjs';
import { extractJsonObject, summarizeReceipts } from './agentic-llm.mjs';

const require = createRequire(import.meta.url);
const MAX_SCRIPT_BYTES = 128 * 1024;
const ALLOWED_IMPORTS = new Set(['node:test', 'node:assert', 'node:assert/strict', './harness.mjs']);
const FORBIDDEN_PATTERNS = [
  { pattern: /\bchild_process\b/u, reason: 'child_process is forbidden in independent test scripts.' },
  { pattern: /\bnode:fs\b|\bfs\/promises\b/u, reason: 'Direct filesystem access is forbidden in independent test scripts.' },
  { pattern: /\bprocess\.env\b/u, reason: 'Accessing process.env is forbidden in independent test scripts.' },
  { pattern: /\bEXECUTION_SANDBOX_EXE\b/u, reason: 'Referencing sandbox executable is forbidden.' },
  { pattern: /\beval\s*\(|\bnew\s+Function\b/u, reason: 'Dynamic code evaluation is forbidden.' },
  { pattern: /\brequire\s*\(/u, reason: 'CommonJS require() is forbidden in ESM test scripts.' },
  { pattern: /\btest\s*\.\s*skip\b|\bdescribe\s*\.\s*skip\b|\bskip\s*:\s*true\b|\btodo\s*:\s*true\b/u, reason: 'Skipping or marking tests todo is forbidden.' },
];

export const ACCEPTANCE_POLICY_VERSION = 'agentic-acceptance-v1';
export const ACCEPTANCE_POLICY_HASH = createHash('sha256').update(ACCEPTANCE_POLICY_VERSION).digest('hex');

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

export function validateAcceptanceScript(code, kind = 'http') {
  const errors = [];
  if (typeof code !== 'string' || !code.trim()) {
    return { ok: false, errors: [`${kind}.test.mjs must be a non-empty string.`], testCount: 0, assertCount: 0 };
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_SCRIPT_BYTES) {
    errors.push(`${kind}.test.mjs exceeds 128 KiB limit.`);
  }
  for (const { pattern, reason } of FORBIDDEN_PATTERNS) {
    if (pattern.test(code)) errors.push(reason);
  }
  const importRegex = /\bimport\s+(?:[^'"]+from\s+)?['"]([^'"]+)['"]/gu;
  for (const match of code.matchAll(importRegex)) {
    const spec = match[1];
    if (!ALLOWED_IMPORTS.has(spec)) {
      errors.push(`Disallowed import "${spec}". Only node:test, node:assert/strict, and ./harness.mjs are allowed.`);
    }
  }
  if (/\bimport\s*\(/u.test(code)) {
    errors.push('Dynamic import() is forbidden in independent test scripts.');
  }
  const testCount = (code.match(/\btest\s*\(/gu) || []).length;
  const assertCount = (code.match(/\bassert\s*\./gu) || []).length;
  if (testCount < 1) errors.push(`${kind}.test.mjs must declare at least 1 test(...) case.`);
  if (assertCount < 1) errors.push(`${kind}.test.mjs must include real assert.* checks.`);
  if (kind === 'browser') {
    const hasDesktop = /['"]desktop['"]|1280|1365/u.test(code);
    const hasMobile = /['"]mobile['"]|390/u.test(code);
    if (!hasDesktop || !hasMobile) {
      errors.push('browser.test.mjs must test BOTH desktop (1280x800) and mobile (390x844) viewports.');
    }
  }
  return { ok: errors.length === 0, errors, testCount, assertCount };
}

export function assertNoScriptRelaxation(previousScript, nextScript, kind) {
  const prev = validateAcceptanceScript(previousScript, kind);
  const next = validateAcceptanceScript(nextScript, kind);
  if (!next.ok) {
    throw new Error(`Revised ${kind}.test.mjs failed validation: ${next.errors.join(' ')}`);
  }
  if (prev.ok && prev.testCount >= 3 && next.testCount < Math.ceil(prev.testCount * 0.5)) {
    throw new Error(`Revised ${kind}.test.mjs dropped too many test cases (${prev.testCount} -> ${next.testCount}); test relaxation is forbidden.`);
  }
  if (prev.ok && prev.assertCount >= 4 && next.assertCount < Math.max(2, Math.floor(prev.assertCount * 0.3))) {
    throw new Error(`Revised ${kind}.test.mjs sharply reduced assertions (${prev.assertCount} -> ${next.assertCount}); test relaxation is forbidden.`);
  }
  return next;
}

const HARNESS_SOURCE = String.raw`
import assert from 'node:assert/strict';

const BRIDGE_URL = process.env.TASKFLOW_BRIDGE_URL;
const BRIDGE_TOKEN = process.env.TASKFLOW_BRIDGE_TOKEN;
const PLAYWRIGHT_URL = process.env.TASKFLOW_PLAYWRIGHT_URL;

if (!BRIDGE_URL || !BRIDGE_TOKEN) {
  throw new Error('Platform acceptance bridge is not configured.');
}

async function bridgeCall(method, route) {
  const res = await fetch(new URL(route, BRIDGE_URL), {
    method,
    headers: { 'x-taskflow-token': BRIDGE_TOKEN },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || 'Acceptance bridge error');
  return data;
}

let cachedStatus = null;
const openedSessions = [];

export async function getBaseUrl() {
  cachedStatus = await bridgeCall('GET', '/status');
  return cachedStatus.url;
}

export async function restartApp() {
  cachedStatus = await bridgeCall('POST', '/restart');
  return cachedStatus.url;
}

export async function resetApp() {
  cachedStatus = await bridgeCall('POST', '/reset');
  return cachedStatus.url;
}

export async function requestJson(route, { method = 'GET', body, headers = {} } = {}) {
  const baseUrl = await getBaseUrl();
  const reqHeaders = { accept: 'application/json', ...headers };
  let payload;
  if (body !== undefined) {
    reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await fetch(new URL(route, baseUrl), {
    method,
    headers: reqHeaders,
    body: payload,
    redirect: 'manual',
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  return { status: response.status, headers: Object.fromEntries(response.headers.entries()), text, json };
}

export async function openPage({ viewport = 'desktop', path = '/' } = {}) {
  const status = await bridgeCall('GET', '/status');
  if (!status.wsEndpoint || !PLAYWRIGHT_URL) {
    throw new Error('Browser runtime is not available for this test run.');
  }
  const pw = await import(PLAYWRIGHT_URL);
  const chromium = pw.chromium ?? pw.default?.chromium;
  if (!chromium) throw new Error('Playwright chromium driver not found.');
  const browser = await chromium.connect(status.wsEndpoint, { timeout: 10_000 });
  const size = viewport === 'mobile' ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  const context = await browser.newContext({ viewport: size, locale: 'zh-CN' });
  const page = await context.newPage();
  const origin = new URL(status.url).origin;
  const consoleErrors = [];
  const pageErrors = [];
  const externalRequests = [];

  await page.route('**/*', route => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith(origin) || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
      return route.continue();
    }
    externalRequests.push(reqUrl);
    return route.abort();
  });
  page.on('pageerror', err => pageErrors.push(String(err?.message || err)));
  page.on('console', msg => {
    if (msg.type() === 'error' && !/^Failed to load resource: the server responded with a status of 4\d\d\b/u.test(msg.text())) {
      consoleErrors.push(msg.text());
    }
  });

  await page.goto(new URL(path, status.url).href, { waitUntil: 'networkidle', timeout: 15_000 });

  const session = {
    page,
    context,
    baseUrl: status.url,
    consoleErrors,
    pageErrors,
    externalRequests,
    async assertNoOverflow() {
      const dims = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      assert.ok(
        dims.scrollWidth <= dims.innerWidth + 1,
        'Horizontal overflow detected on ' + viewport + ': scrollWidth=' + dims.scrollWidth + ' > innerWidth=' + dims.innerWidth,
      );
    },
    assertClean() {
      assert.deepEqual(pageErrors, [], 'Unexpected uncaught page errors: ' + pageErrors.join('; '));
      assert.deepEqual(consoleErrors, [], 'Unexpected console errors: ' + consoleErrors.join('; '));
      assert.deepEqual(externalRequests, [], 'Disallowed external network requests: ' + externalRequests.join('; '));
    },
    async close() {
      try { await context.close(); } catch { /* ignore */ }
      try { await browser.close(); } catch { /* ignore */ }
    },
  };
  openedSessions.push(session);
  return session;
}

export async function closeAllPages() {
  while (openedSessions.length) {
    await openedSessions.pop().close();
  }
}
`;

const TEST_RUNNER_SOURCE = String.raw`
'use strict';
const { run } = require('node:test');
const path = require('node:path');

(async () => {
  const target = process.argv[2];
  let passed = 0;
  let failed = 0;
  const cases = [];
  const failures = [];
  for await (const event of run({ files: [path.resolve(target)], isolation: 'none', concurrency: 1 })) {
    if (event.type === 'test:pass' && event.data?.nesting === 0) {
      passed += 1;
      cases.push({ name: event.data.name, passed: true, durationMs: Math.round(event.data.details?.duration_ms ?? 0) });
    }
    if (event.type === 'test:fail') {
      if (event.data?.nesting === 0) {
        failed += 1;
        cases.push({ name: event.data.name, passed: false, durationMs: Math.round(event.data.details?.duration_ms ?? 0) });
      }
      if (failures.length < 16) {
        const err = event.data?.details?.error;
        const cause = err?.cause ?? err;
        failures.push({
          name: event.data?.name ?? 'unknown',
          message: String(cause?.message ?? err?.message ?? 'assertion failed').slice(0, 800),
          stack: String(cause?.stack ?? err?.stack ?? '').slice(0, 1400),
        });
      }
    }
  }
  const ok = failed === 0 && passed > 0;
  process.stdout.write(JSON.stringify({ ok, passed, failed, cases, failures }));
  if (!ok) process.exitCode = 1;
})().catch(cause => {
  process.stdout.write(JSON.stringify({
    ok: false,
    passed: 0,
    failed: 1,
    cases: [],
    failures: [{ name: 'runner', message: String(cause?.message ?? 'runner crashed').slice(0, 800), stack: String(cause?.stack ?? '').slice(0, 1200) }],
  }));
  process.exitCode = 1;
});
`;

async function launchEdgeBrowser({ signal, timeoutMs = 60_000 }) {
  const { chromium } = await import('playwright-core');
  signal?.throwIfAborted();
  const server = await chromium.launchServer({
    channel: 'msedge',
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
  });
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
  executable = process.env.EXECUTION_SANDBOX_EXE,
  startRuntime = startWebRuntime,
  launchBrowser = launchEdgeBrowser,
  runBrowser = true,
  timeoutMs = 150_000,
  signal,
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
    let browserResult = { ok: true, skipped: !runBrowser, passed: 0, failed: 0, cases: [], failures: [], terminationConfirmed: true };
    if (runBrowser) {
      await startFreshRuntime({ wipeDb: true });
      browserResult = await runScriptFile(browserFilePath, Math.min(80_000, timeoutMs));
    }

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

export async function generateAcceptanceScripts({
  llm,
  requirements,
  spec = null,
  candidateFiles,
  previousScripts = null,
  feedback = null,
  signal,
} = {}) {
  const receipts = [];
  const chat = async opts => {
    const res = await llm.chat({ ...opts, signal, role: 'verification' });
    if (res.receipt) receipts.push(res.receipt);
    return res;
  };

  const fileList = candidateFiles.map(file => `--- FILE: ${file.path} ---\n${file.content}`).join('\n\n');
  const systemPrompt = [
    'You are an Independent Software Acceptance Test Engineer.',
    'Generate two standard Node.js ESM test files (`httpTestCode` and `browserTestCode`) that thoroughly verify the raw user requirements against a running web application.',
    '',
    '## Independence & Anti-Relaxation Rules (STRICT)',
    '1. Base ALL business assertions on the RAW USER REQUIREMENTS. NEVER omit, weaken, or skip any user requirement!',
    '2. Inspect the read-only candidate files ONLY to discover the exact implemented HTTP route paths, JSON field names, and DOM `data-testid` / button labels so your test calls match the real interface.',
    '3. If the candidate is missing a required feature or gets business logic wrong, your test MUST FAIL loudly on that requirement.',
    '4. Allowed imports ONLY: `node:test`, `node:assert/strict`, and `./harness.mjs`. NEVER import `node:fs`, `child_process`, `playwright-core`, or read `process.env`.',
    '5. NEVER use `test.skip`, `skip: true`, or `todo: true`.',
    '',
    '## `./harness.mjs` API (Platform-Provided — ALL functions are async, ALWAYS use `await`!)',
    '- `import { getBaseUrl, restartApp, resetApp, requestJson, openPage, closeAllPages } from "./harness.mjs";`',
    '- `await getBaseUrl()` -> returns the live base URL string (MUST await!).',
    '- `await requestJson(path, { method, body, headers })` -> `{ status, headers, text, json }` (body can be a JS object, auto-JSON-serialized).',
    '- `await restartApp()` -> stops the sandboxed app cleanly and restarts it keeping the SAME SQLite database (USE THIS to test real persistence across restart!).',
    '- `await resetApp()` -> stops app, clears SQLite database, and restarts fresh.',
    '- `await openPage({ viewport: "desktop" | "mobile", path: "/" })` -> opens real Microsoft Edge at 1280x800 (`desktop`) or 390x844 (`mobile`), returns `{ page, baseUrl, consoleErrors, pageErrors, externalRequests, assertNoOverflow, assertClean, close }`.',
    '- Always call `await session.assertNoOverflow()`, `session.assertClean()`, and `await session.close()` (in `finally` or `after`) inside browser tests!',
    '',
    '## Requirements for `httpTestCode` (http.test.mjs)',
    '- Cover every API endpoint, happy path CRUD / calculation / state transitions, validation & conflict/error cases (400/404/409), and if persistence is required, call `await restartApp()` and verify saved records survive restart.',
    '- STATE ISOLATION RULE: Call `await resetApp()` at the start of EVERY independent `test(...)` block that expects a fresh empty database so unique codes and counts never leak from earlier tests!',
    '- Keep code concise and modular (use small helper functions; target <= 180 lines so the full JSON response fits cleanly well within token limits).',
    '',
    '## Requirements for `browserTestCode` (browser.test.mjs)',
    '- Test real end-to-end user flows in Microsoft Edge on BOTH `viewport: "desktop"` AND `viewport: "mobile"` (narrow screen).',
    '- Reuse a shared `async function runFlow(viewport)` helper instead of duplicating desktop and mobile code! Target <= 150 lines.',
    '- STATE ISOLATION RULE: Call `await resetApp()` at the start of `runFlow(viewport)` BEFORE `await openPage(...)` so desktop and mobile runs each start from a clean empty database (otherwise duplicate unique codes will cause 409 conflicts on mobile!).',
    '- Verify real DOM interactions (fill inputs, click buttons, verify visible output, filter/status/delete, reload page to verify persistence when applicable), `await session.assertNoOverflow()`, and `session.assertClean()`.',
    '- MOBILE DRAG RELIABILITY RULE: On narrow/mobile viewports (390x844), columns are often vertically stacked offscreen. Before calling `dragTo()`, call `await source.scrollIntoViewIfNeeded()` and `await target.scrollIntoViewIfNeeded()` (or use an explicit status button/select if the UI offers one on mobile) so offscreen HTML5 drag-and-drop never flakes or times out.',
    '- Use `page.getByTestId(...)` or accessible locators based on the actual `public/index.html` and `public/app.js`. Wait for visible elements/state with Playwright auto-waiting (`await page.getByTestId(...).waitFor(...)` or `textContent()`).',
    '',
    '## Output Format (STRICT JSON OBJECT)',
    'Return ONLY a JSON object with keys:',
    '{ "coverageSummary": string, "httpTestCode": string, "browserTestCode": string }',
  ].join('\n');

  const userParts = [
    '## Raw User Requirements',
    requirements.trim(),
  ];
  if (spec) {
    userParts.push('', '## Confirmed Specification', typeof spec === 'string' ? spec : JSON.stringify(spec, null, 2));
  }
  userParts.push('', '## Read-Only Candidate Source (Inspect ONLY for routes, fields, and data-testids)', fileList);
  if (previousScripts) {
    userParts.push(
      '',
      '## Previous Test Scripts (Revise without relaxing business requirements)',
      '--- http.test.mjs ---',
      previousScripts.httpTestCode,
      '--- browser.test.mjs ---',
      previousScripts.browserTestCode,
    );
  }
  if (feedback) {
    userParts.push('', '## Feedback / Issues to Fix in Tests', typeof feedback === 'string' ? feedback : JSON.stringify(feedback, null, 2));
  }

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userParts.join('\n') },
  ];

  const generateSingleScript = async kind => {
    const label = kind === 'http' ? 'httpTestCode (http.test.mjs)' : 'browserTestCode (browser.test.mjs)';
    const res = await chat({
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `${userParts.join('\n')}\n\nGenerate ONLY ${label}. Return a JSON object with keys: { "coverageSummary": string, "${kind === 'http' ? 'httpTestCode' : 'browserTestCode'}": string }. Keep it concise (<= 160 lines).`,
        },
      ],
      jsonMode: true,
      maxOutputTokens: 6144,
      purpose: `generate_${kind}_script`,
    });
    const parsed = extractJsonObject(res.content);
    return {
      code: typeof parsed[kind === 'http' ? 'httpTestCode' : 'browserTestCode'] === 'string'
        ? parsed[kind === 'http' ? 'httpTestCode' : 'browserTestCode']
        : '',
      coverageSummary: typeof parsed.coverageSummary === 'string' ? parsed.coverageSummary : '',
    };
  };

  let lastErrors = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await chat({
      messages,
      jsonMode: true,
      maxOutputTokens: 8192,
      purpose: previousScripts ? `revise_tests_${attempt}` : `generate_tests_${attempt}`,
    });

    let parsed = null;
    try {
      if (response.finishReason === 'length') throw new Error('truncated');
      parsed = extractJsonObject(response.content);
    } catch {
      // Combined response truncated or malformed JSON: fall back cleanly to two focused script calls.
      const httpPart = await generateSingleScript('http');
      const browserPart = await generateSingleScript('browser');
      parsed = {
        coverageSummary: [httpPart.coverageSummary, browserPart.coverageSummary].filter(Boolean).join(' | '),
        httpTestCode: httpPart.code,
        browserTestCode: browserPart.code,
      };
    }

    const httpTestCode = typeof parsed.httpTestCode === 'string' ? parsed.httpTestCode : '';
    const browserTestCode = typeof parsed.browserTestCode === 'string' ? parsed.browserTestCode : '';
    const coverageSummary = typeof parsed.coverageSummary === 'string' ? parsed.coverageSummary : '';

    const httpCheck = validateAcceptanceScript(httpTestCode, 'http');
    const browserCheck = validateAcceptanceScript(browserTestCode, 'browser');
    const relaxationErrors = [];
    if (httpCheck.ok && browserCheck.ok && previousScripts) {
      try { assertNoScriptRelaxation(previousScripts.httpTestCode, httpTestCode, 'http'); }
      catch (err) { relaxationErrors.push(err.message); }
      try { assertNoScriptRelaxation(previousScripts.browserTestCode, browserTestCode, 'browser'); }
      catch (err) { relaxationErrors.push(err.message); }
    }
    if (httpCheck.ok && browserCheck.ok && !relaxationErrors.length) {
      return {
        httpTestCode,
        browserTestCode,
        coverageSummary,
        httpHash: createHash('sha256').update(httpTestCode).digest('hex'),
        browserHash: createHash('sha256').update(browserTestCode).digest('hex'),
        receipts,
        usage: summarizeReceipts(receipts),
      };
    }
    lastErrors = [...httpCheck.errors, ...browserCheck.errors, ...relaxationErrors];
    messages.push({ role: 'assistant', content: response.content });
    messages.push({
      role: 'user',
      content: `Your generated test scripts failed static validation:\n- ${lastErrors.join('\n- ')}\nPlease fix these issues and return the complete JSON object again.`,
    });
  }
  throw new Error(`Independent Test Agent failed to produce valid test scripts: ${lastErrors.join('; ')}`);
}

export async function reviewCandidateAndTests({
  llm,
  requirements,
  candidateFiles,
  httpTestCode,
  browserTestCode,
  executionResult,
  previousIssues = [],
  signal,
} = {}) {
  const receipts = [];
  const res = await llm.chat({
    signal,
    role: 'review',
    purpose: executionResult.allPassed ? 'independent_review' : 'failure_triage_review',
    jsonMode: true,
    maxOutputTokens: 4096,
    messages: [
      {
        role: 'system',
        content: [
          'You are an Independent Code & Acceptance Review Agent.',
          'Evaluate whether the frozen candidate application genuinely satisfies ALL raw user requirements AND whether the independent test results are trustworthy.',
          '',
          'Classify every finding into one of EXACTLY three categories:',
          '1. "code_defect": The candidate application violates a user requirement, has a bug, crashes, fails security/CSP, or fails persistence. (severity: "blocking")',
          '2. "verification_gap": An independent test script has a bug (wrong selector/API path mismatch where the app is actually right) OR misses a critical user requirement. (severity: "blocking")',
          '3. "documentation_evidence": Missing README notes, minor evidence/comment polish, or non-functional documentation suggestions. (ALWAYS severity: "advisory", NEVER blocking!)',
          '',
          'Rules:',
          '- If tests FAILED: carefully check the exact failure messages + candidate code + test code. If the app is wrong -> "code_defect". If the app satisfies the requirement and the test script itself made a wrong assumption/selector/syntax error -> "verification_gap".',
          '- If all tests PASSED: check for any glaring unimplemented user requirement, security issue, or missing persistence/conflict check. Do NOT invent nitpicks or reject working software over style/docs.',
          '- Return ONLY a JSON object:',
          '{ "verdict": "pass" | "fail", "summary": string, "issues": [{ "category": "code_defect"|"verification_gap"|"documentation_evidence", "severity": "blocking"|"advisory", "key": string, "title": string, "detail": string, "target": string }] }',
        ].join('\n'),
      },
      {
        role: 'user',
        content: JSON.stringify({
          requirements: requirements.trim(),
          executionSummary: {
            allPassed: executionResult.allPassed,
            sourceUnchanged: executionResult.sourceUnchanged,
            terminationConfirmed: executionResult.terminationConfirmed,
            scriptSyntaxError: Boolean(executionResult.scriptSyntaxError),
            http: {
              ok: executionResult.http.ok,
              passed: executionResult.http.passed,
              failed: executionResult.http.failed,
              cases: executionResult.http.cases,
              failures: executionResult.http.failures,
            },
            browser: {
              ok: executionResult.browserSuite.ok,
              passed: executionResult.browserSuite.passed,
              failed: executionResult.browserSuite.failed,
              cases: executionResult.browserSuite.cases,
              failures: executionResult.browserSuite.failures,
            },
          },
          previousIssues,
          candidateFiles: candidateFiles.map(file => ({ path: file.path, content: file.content })),
          httpTestCode,
          browserTestCode,
        }),
      },
    ],
  });
  if (res.receipt) receipts.push(res.receipt);
  const parsed = extractJsonObject(res.content);
  const rawIssues = Array.isArray(parsed.issues) ? parsed.issues : [];

  const normalizedIssues = rawIssues.map((item, idx) => {
    const rawCat = item?.category;
    const category = ['code_defect', 'verification_gap', 'documentation_evidence'].includes(rawCat)
      ? rawCat
      : 'code_defect';
    // Deterministic platform rule: documentation_evidence is ALWAYS non-blocking advisory.
    const severity = category === 'documentation_evidence'
      ? 'advisory'
      : (item?.severity === 'advisory' ? 'advisory' : 'blocking');
    const key = typeof item?.key === 'string' && item.key.trim()
      ? item.key.trim().slice(0, 80)
      : `${category}_${idx + 1}`;
    return {
      category,
      severity,
      key,
      title: String(item?.title ?? key).slice(0, 200),
      detail: String(item?.detail ?? '').slice(0, 1200),
      target: String(item?.target ?? '').slice(0, 200),
    };
  });

  // Deterministic platform guard: never allow "pass" if execution failed!
  if (!executionResult.allPassed) {
    const hasBlocking = normalizedIssues.some(i => i.severity === 'blocking');
    if (!hasBlocking) {
      const category = executionResult.scriptSyntaxError ? 'verification_gap' : 'code_defect';
      const firstFail = executionResult.http.failures[0] || executionResult.browserSuite.failures[0];
      normalizedIssues.push({
        category,
        severity: 'blocking',
        key: executionResult.scriptSyntaxError ? 'test_script_syntax' : 'acceptance_test_failure',
        title: firstFail?.name || 'Independent acceptance test failed',
        detail: firstFail?.message || 'Execution did not pass all independent checks.',
        target: executionResult.http.ok ? 'browser.test.mjs' : 'http.test.mjs',
      });
    }
  }

  const blockingCodeDefects = normalizedIssues.filter(i => i.severity === 'blocking' && i.category === 'code_defect');
  const blockingVerificationGaps = normalizedIssues.filter(i => i.severity === 'blocking' && i.category === 'verification_gap');
  const advisories = normalizedIssues.filter(i => i.severity === 'advisory');

  let routing = 'accepted';
  let verdict = 'pass';
  if (blockingCodeDefects.length > 0) {
    routing = 'rework_code';
    verdict = 'fail';
  } else if (blockingVerificationGaps.length > 0) {
    routing = 'reverify_same_candidate';
    verdict = 'fail';
  } else if (!executionResult.allPassed) {
    routing = 'rework_code';
    verdict = 'fail';
  }

  return {
    verdict,
    routing,
    summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
    issues: normalizedIssues,
    blockingCodeDefects,
    blockingVerificationGaps,
    advisories,
    openBlockingIssues: blockingCodeDefects.length + blockingVerificationGaps.length,
    policyHash: ACCEPTANCE_POLICY_HASH,
    receipts,
    usage: summarizeReceipts(receipts),
  };
}

export function buildEvidenceIndexMarkdown({
  requirements,
  candidateCommit,
  sourceHash,
  httpHash,
  browserHash,
  executionResult,
  reviewResult,
}) {
  const lines = [
    '# Delivery Evidence Index',
    '',
    `- **Candidate Commit**: \`${candidateCommit}\``,
    `- **Source SHA-256**: \`${sourceHash}\``,
    `- **HTTP Acceptance Script SHA-256**: \`${httpHash}\``,
    `- **Browser Acceptance Script SHA-256**: \`${browserHash}\``,
    `- **Source Unchanged During Verification**: \`${executionResult.sourceUnchanged}\``,
    `- **Process Termination Confirmed**: \`${executionResult.terminationConfirmed}\``,
    `- **Independent HTTP Tests**: ${executionResult.http.passed} passed / ${executionResult.http.failed} failed`,
    `- **Independent Browser Tests (Desktop + Mobile Edge)**: ${executionResult.browserSuite.passed} passed / ${executionResult.browserSuite.failed} failed`,
    `- **Independent Review Verdict**: \`${reviewResult.verdict}\` (open blocking issues: ${reviewResult.openBlockingIssues})`,
    '',
    '## Requirement Snapshot (Excerpt)',
    '',
    requirements.trim().slice(0, 600),
    '',
    '## Independent Review Summary',
    '',
    reviewResult.summary || 'All acceptance checks and review criteria passed.',
  ];
  if (reviewResult.advisories?.length) {
    lines.push('', '## Non-Blocking Advisories (Documentation / Evidence)');
    for (const item of reviewResult.advisories) {
      lines.push(`- **${item.title}** (${item.category}): ${item.detail}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Full independent acceptance & 3-category routing loop on a frozen candidate snapshot.
 * Never mutates the caller's candidate workspace; always verifies sourceHash integrity.
 */
export async function runAgenticAcceptance({
  llm,
  requirements,
  spec = null,
  candidateFiles,
  candidateCommit,
  rootDir,
  executable = process.env.EXECUTION_SANDBOX_EXE,
  startRuntime = startWebRuntime,
  launchBrowser = launchEdgeBrowser,
  runBrowser = true,
  maxTestRounds = 2,
  previousScripts = null,
  signal,
  onProgress = () => {},
} = {}) {
  const validatedFiles = validateWebDeliverySources(candidateFiles);
  const sourceHash = computeSourceHash(validatedFiles);
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(rootDir);
  const workspace = await mkdtemp(path.join(canonicalRoot, 'agentic-verify-'));
  const allReceipts = [];

  try {
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files: validatedFiles });
    await verifyWebShell({ workspace });

    let scripts = previousScripts;
    let testFeedback = null;
    let lastExecution = null;
    let lastReview = null;
    let previousGapKeys = null;
    let stalledSameCandidate = false;
    const rounds = [];

    for (let round = 1; round <= maxTestRounds; round += 1) {
      signal?.throwIfAborted();
      if (!scripts || testFeedback) {
        onProgress({ phase: 'generate_tests', round });
        const generated = await generateAcceptanceScripts({
          llm,
          requirements,
          spec,
          candidateFiles: validatedFiles,
          previousScripts: scripts,
          feedback: testFeedback,
          signal,
        });
        allReceipts.push(...generated.receipts);
        scripts = generated;
      }

      onProgress({ phase: 'execute_tests', round });
      lastExecution = await runAcceptanceSuiteOnWorkspace({
        workspace,
        httpTestCode: scripts.httpTestCode,
        browserTestCode: scripts.browserTestCode,
        executable,
        startRuntime,
        launchBrowser,
        runBrowser,
        signal,
      });

      onProgress({ phase: 'independent_review', round, allPassed: lastExecution.allPassed });
      lastReview = await reviewCandidateAndTests({
        llm,
        requirements,
        candidateFiles: validatedFiles,
        httpTestCode: scripts.httpTestCode,
        browserTestCode: scripts.browserTestCode,
        executionResult: lastExecution,
        previousIssues: rounds.at(-1)?.review?.issues ?? [],
        signal,
      });
      allReceipts.push(...lastReview.receipts);

      rounds.push({ round, execution: lastExecution, review: lastReview });

      if (lastReview.routing === 'accepted') {
        const evidenceIndex = buildEvidenceIndexMarkdown({
          requirements,
          candidateCommit,
          sourceHash,
          httpHash: scripts.httpHash,
          browserHash: scripts.browserHash,
          executionResult: lastExecution,
          reviewResult: lastReview,
        });
        return {
          status: 'passed',
          routing: 'accepted',
          candidateCommit,
          sourceHash,
          scripts: {
            httpTestCode: scripts.httpTestCode,
            browserTestCode: scripts.browserTestCode,
            httpHash: scripts.httpHash,
            browserHash: scripts.browserHash,
            coverageSummary: scripts.coverageSummary,
          },
          execution: lastExecution,
          review: lastReview,
          evidenceIndex,
          rounds,
          stalled: false,
          receipts: allReceipts,
          usage: summarizeReceipts(allReceipts),
        };
      }

      if (lastReview.routing === 'rework_code') {
        return {
          status: 'failed',
          routing: 'rework_code',
          candidateCommit,
          sourceHash,
          scripts: {
            httpTestCode: scripts.httpTestCode,
            browserTestCode: scripts.browserTestCode,
            httpHash: scripts.httpHash,
            browserHash: scripts.browserHash,
            coverageSummary: scripts.coverageSummary,
          },
          execution: lastExecution,
          review: lastReview,
          evidenceIndex: null,
          rounds,
          stalled: false,
          receipts: allReceipts,
          usage: summarizeReceipts(allReceipts),
        };
      }

      // routing === 'reverify_same_candidate' (test script defect or verification_gap)
      const gapKeys = lastReview.blockingVerificationGaps.map(i => i.key).sort().join('|');
      if (previousGapKeys && previousGapKeys === gapKeys) {
        stalledSameCandidate = true;
        break;
      }
      previousGapKeys = gapKeys;
      testFeedback = {
        issues: lastReview.blockingVerificationGaps,
        httpFailures: lastExecution.http.failures,
        browserFailures: lastExecution.browserSuite.failures,
      };
    }

    return {
      status: 'failed',
      routing: stalledSameCandidate ? 'stalled' : 'rework_code',
      candidateCommit,
      sourceHash,
      scripts: scripts ? {
        httpTestCode: scripts.httpTestCode,
        browserTestCode: scripts.browserTestCode,
        httpHash: scripts.httpHash,
        browserHash: scripts.browserHash,
        coverageSummary: scripts.coverageSummary,
      } : null,
      execution: lastExecution,
      review: lastReview,
      evidenceIndex: null,
      rounds,
      stalled: stalledSameCandidate,
      receipts: allReceipts,
      usage: summarizeReceipts(allReceipts),
    };
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}
