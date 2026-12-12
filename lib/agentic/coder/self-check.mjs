import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { probeHeadlessEdgeSmoke } from './browser-probe.mjs';
import { TEST_FILE_PATTERN, scrubHostPaths } from './workspace.mjs';

const NODE_TEST_RUNNER_SOURCE = String.raw`
'use strict';
const { readFileSync } = require('node:fs');
const { resolve, relative } = require('node:path');
const { run } = require('node:test');

(async () => {
  const cwd = process.cwd();
  const paths = JSON.parse(readFileSync(0, 'utf8'));
  const files = paths.map(file => resolve(cwd, file));
  let passed = 0;
  let failed = 0;
  let skippedCount = 0;
  const failures = [];
  const cases = [];
  for await (const event of run({ files, isolation: 'process', concurrency: 1 })) {
    if ((event.type === 'test:pass' || event.type === 'test:fail') && event.data?.nesting === 0) {
      const item = event.data;
      const skipped = Boolean(item.skip || item.todo);
      const ok = !skipped && event.type === 'test:pass';
      if (ok) passed += 1;
      if (skipped) skippedCount += 1;
      cases.push({
        name: String(item.name || 'unit').slice(0, 256), passed: ok, skipped,
        durationMs: Number(item.details?.duration_ms) || 0,
      });
    }
    if (event.type === 'test:fail') {
      if (event.data?.nesting === 0) failed += 1;
      if (failures.length < 12) {
        const err = event.data?.details?.error;
        const cause = err?.cause ?? err;
        failures.push({
          file: event.data?.file ? relative(cwd, event.data.file).replace(/\\/g, '/') : null,
          name: event.data?.name ?? 'unknown',
          message: String(cause?.message ?? err?.message ?? 'test failed').slice(0, 600),
          stack: String(cause?.stack ?? err?.stack ?? '').slice(0, 1200),
        });
      }
    }
  }
  if (skippedCount || (!passed && !failed)) {
    failures.push({ file: null, name: 'unit coverage', message: skippedCount
      ? 'Execute all unit tests. Remove skip/todo and run the checks.' : 'No unit tests were executed.' });
  }
  const success = passed > 0 && failed === 0 && skippedCount === 0;
  process.stdout.write(JSON.stringify({ success, passed, failed, skippedCount, cases, failures }));
  if (!success) process.exitCode = 1;
})().catch(cause => {
  process.stdout.write(JSON.stringify({
    success: false,
    passed: 0,
    failed: 1,
    failures: [{ file: null, name: 'runner', message: String(cause?.message ?? 'runner failed').slice(0, 600), stack: '' }],
  }));
  process.exitCode = 1;
});
`;

export async function runSyntaxCheck(workspace, files, signal) {
  const jsFiles = files.filter(file => /\.(?:mjs|cjs|js)$/u.test(file.path));
  const errors = [];
  for (const file of jsFiles) {
    signal?.throwIfAborted();
    const target = path.join(workspace, ...file.path.split('/'));
    const res = await runProcess(process.execPath, ['--check', target], {
      cwd: workspace,
      env: minimalEnv(),
      signal,
      timeoutMs: 10_000,
      maxOutputBytes: 32_768,
    });
    if (res.exitCode !== 0 || !res.terminationConfirmed) {
      errors.push({
        file: file.path,
        error: scrubHostPaths((res.stderr || res.stdout || 'syntax error').trim(), workspace),
      });
    }
  }
  return { ok: errors.length === 0, checked: jsFiles.length, errors };
}

function parseJsonOutput(rawText) {
  try {
    return JSON.parse((rawText || '').trim());
  } catch {
    return null;
  }
}

function formatParsedNodeTestResult(parsed, result, workspace) {
  const ok = Boolean(parsed.success && result.exitCode === 0 && result.terminationConfirmed);
  return {
    ok,
    skipped: false,
    status: ok ? 'passed' : 'failed',
    passed: Number(parsed.passed) || 0,
    skippedCount: Number(parsed.skippedCount) || 0,
    cases: parsed.cases ?? [],
    failed: Number(parsed.failed) || 0,
    failures: (Array.isArray(parsed.failures) ? parsed.failures : []).map(item => ({
      file: item.file ?? null,
      name: item.name ?? 'test',
      message: scrubHostPaths(item.message ?? '', workspace),
      stack: scrubHostPaths(item.stack ?? '', workspace),
    })),
    stderr: scrubHostPaths(result.stderr ?? '', workspace),
    terminationConfirmed: Boolean(result.terminationConfirmed),
    exitCode: result.exitCode,
  };
}

function formatFallbackNodeTestResult(testFiles, result, workspace) {
  return {
    ok: false,
    skipped: false,
    status: 'failed',
    passed: 0,
    failed: 1,
    failures: [{
      file: testFiles[0],
      name: 'node_test_runner',
      message: scrubHostPaths((result.stderr || result.stdout || `node test runner exited with ${result.exitCode}`).trim(), workspace),
      stack: '',
    }],
    terminationConfirmed: Boolean(result.terminationConfirmed),
    exitCode: result.exitCode,
  };
}

export async function runCandidateNodeTests({ workspace, files, sandbox, signal, timeoutMs = 45_000 }) {
  const testFiles = files.filter(file => TEST_FILE_PATTERN.test(file.path)).map(file => file.path);
  if (!testFiles.length) {
    return { ok: false, skipped: true, status: 'skipped', passed: 0, failed: 0, failures: [], terminationConfirmed: true };
  }
  const platformDir = path.join(workspace, '.platform');
  const tmpDir = path.join(platformDir, 'tmp');
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const runnerFile = path.join(platformDir, 'runner.cjs');
  await writeFile(runnerFile, NODE_TEST_RUNNER_SOURCE, 'utf8');

  const input = JSON.stringify(testFiles);
  const result = sandbox
    ? await sandbox.run({ workspace, runnerFile, input, signal, timeoutMs, maxOutputBytes: 128 * 1024 })
    : await runProcess(process.execPath, [runnerFile], {
      cwd: workspace,
      env: minimalEnv({ TEMP: tmpDir, TMP: tmpDir }),
      input,
      signal,
      timeoutMs,
      maxOutputBytes: 128 * 1024,
    });

  const parsed = parseJsonOutput(result.stdout);
  if (parsed && typeof parsed === 'object') {
    return formatParsedNodeTestResult(parsed, result, workspace);
  }
  return formatFallbackNodeTestResult(testFiles, result, workspace);
}

async function verifyRuntimeHttpAndBrowser(runtime, smoke, { browserSmoke, signal, timeoutMs }) {
  const response = await fetch(new URL('/', runtime.url), {
    redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(8000, timeoutMs))]),
  });
  smoke.status = response.status;
  smoke.contentType = response.headers.get('content-type') || '';
  const body = await response.text();
  if (response.status < 200 || response.status >= 400 || body.trim().length === 0) {
    smoke.error = `GET / returned HTTP ${response.status} (body length ${body.length})`;
    return;
  }
  if (browserSmoke && !/^text\/html(?:\s*;|$)/iu.test(smoke.contentType)) {
    smoke.error = 'GET / returned ' + (smoke.contentType || 'no Content-Type') +
      '. Resolve / to public/index.html before choosing the MIME type. Return text/html for the entry page so the browser can render it.';
    return;
  }
  smoke.ok = true;
  if (browserSmoke) {
    smoke.browserSmoke = await probeHeadlessEdgeSmoke({ url: runtime.url, signal, timeoutMs: Math.min(20_000, timeoutMs) });
    if (!smoke.browserSmoke.ok) {
      smoke.ok = false;
      smoke.error = `Browser smoke failed: ${smoke.browserSmoke.error}`;
    }
  }
}

async function finalizeSmokeRuntimeStop(runtime, smoke) {
  if (!runtime) {
    smoke.terminationConfirmed = true;
    return;
  }
  try {
    const stopped = await runtime.stop();
    smoke.terminationConfirmed = stopped?.terminationConfirmed === true;
    if (!smoke.terminationConfirmed || stopped?.sourceUnchanged === false || (smoke.ok && stopped?.exitCode !== 0)) {
      smoke.ok = false;
      smoke.error = smoke.error || `Runtime did not stop cleanly (status=${stopped?.status}, exitCode=${stopped?.exitCode}).`;
    }
  } catch {
    smoke.ok = false;
    smoke.terminationConfirmed = false;
  }
}

export async function runRuntimeSmoke({ workspace, executable, startRuntime = startWebRuntime, browserSmoke = false, signal, timeoutMs = 35_000 }) {
  let runtime = null;
  const smoke = { ok: false, started: false, status: null, contentType: null, startupDiagnostic: null, browserSmoke: null, error: null, terminationConfirmed: false };
  try {
    runtime = await startRuntime({
      workspace,
      executable,
      signal,
      timeoutMs,
      requestTimeoutMs: Math.min(8000, timeoutMs),
    });
    smoke.started = true;
    await verifyRuntimeHttpAndBrowser(runtime, smoke, { browserSmoke, signal, timeoutMs });
  } catch (cause) {
    smoke.error = scrubHostPaths(cause?.message ?? 'runtime startup failed', workspace);
    smoke.startupDiagnostic = cause?.result?.startupDiagnostic ?? null;
  } finally {
    await finalizeSmokeRuntimeStop(runtime, smoke);
  }
  return smoke;
}
