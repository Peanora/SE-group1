import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { probeHeadlessEdgeSmoke } from './browser-probe.mjs';
import { hashTaskFiles } from './task-ledger.mjs';
import { TEST_FILE_PATTERN, scrubHostPaths } from './workspace.mjs';

const NODE_TEST_RUNNER_SOURCE = String.raw`
'use strict';
const { readFileSync } = require('node:fs');
const { resolve, relative } = require('node:path');
const { run } = require('node:test');

(async () => {
  const cwd = process.cwd();
  const { paths, stopOnFirstFailure } = JSON.parse(readFileSync(0, 'utf8'));
  const files = paths.map(file => resolve(cwd, file));
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const byFile = Object.create(null);
  const failures = [];
  const controller = new AbortController();
  for await (const event of run({ files, isolation: 'process', concurrency: 1, signal: controller.signal })) {
    if (event.type === 'test:pass' || event.type === 'test:fail') {
      const file = event.data.file ? relative(cwd, event.data.file).replace(/\\/g, '/') : null;
      const wasSkipped = Boolean(event.data.skip || event.data.todo);
      if (event.data?.nesting === 0 && event.type === 'test:pass') {
        if (wasSkipped) skipped += 1;
        else passed += 1;
      }
      if (file) {
        byFile[file] ??= { passed: 0, failed: 0, skipped: 0, skippedCases: 0, cases: [] };
        const status = wasSkipped ? 'skipped' : event.type === 'test:pass' ? 'passed' : 'failed';
        if (event.data.nesting === 0 || status === 'failed') byFile[file][status] += 1;
        if (wasSkipped) byFile[file].skippedCases += 1;
        if (status === 'passed' && event.data.line !== undefined) {
          byFile[file].cases.push(JSON.stringify([
            event.data.nesting, event.data.name, event.data.line, event.data.column,
          ]));
        }
      }
    }
    if (event.type === 'test:fail') {
      if (controller.signal.aborted) continue;
      if (stopOnFirstFailure) controller.abort();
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
  const success = failed === 0;
  process.stdout.write(JSON.stringify({ success, passed, failed, skipped, byFile, failures }));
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
  const executed = Boolean(parsed.success && result.exitCode === 0 && result.terminationConfirmed);
  const skipped = executed && !parsed.passed && Boolean(parsed.skipped);
  const ok = executed && !skipped;
  return {
    ok,
    skipped,
    status: skipped ? 'skipped' : (ok ? 'passed' : 'failed'),
    passed: Number(parsed.passed) || 0,
    failed: Number(parsed.failed) || 0,
    byFile: parsed.byFile,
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

export async function runCandidateNodeTests({ workspace, files, sandbox, signal, stopOnFirstFailure, timeoutMs = 45_000 }) {
  const testFiles = files.filter(file => TEST_FILE_PATTERN.test(file.path)).map(file => file.path);
  if (!testFiles.length) {
    return { ok: false, skipped: true, status: 'skipped', passed: 0, failed: 0, failures: [], terminationConfirmed: true };
  }
  const platformDir = path.join(workspace, '.platform');
  const tmpDir = path.join(platformDir, 'tmp');
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const runnerFile = path.join(platformDir, 'runner.cjs');
  await writeFile(runnerFile, NODE_TEST_RUNNER_SOURCE, 'utf8');

  const input = JSON.stringify({ paths: testFiles, stopOnFirstFailure });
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

function sliceTestFailure(hash, prior, actual, checked) {
  if (!hash || (prior && prior.hash !== hash)) return 'Dedicated or previously committed test file is missing or changed.';
  if (!checked) return null;
  if (!actual?.cases?.length || !actual.passed || actual.failed !== 0 || actual.skippedCases !== 0) {
    return 'Every owned and prior test must run and pass with zero skipped or failed cases.';
  }
  if (prior && JSON.stringify(prior.cases) !== JSON.stringify(actual.cases)) {
    return 'Previously committed test case identities or counts changed.';
  }
  return null;
}

export function inspectSliceTests({ files, tests, requiredPaths, priorTestInventory }) {
  const hashes = hashTaskFiles(files.filter(file => TEST_FILE_PATTERN.test(file.path)));
  const inventory = {};
  const failures = [];
  for (const file of requiredPaths) {
    const result = tests?.byFile?.[file];
    const actual = result && { ...result, cases: result.cases?.slice().sort() };
    const message = sliceTestFailure(hashes[file], priorTestInventory[file], actual, Boolean(tests));
    if (message) failures.push({ file, name: 'slice_test_inventory', message });
    else if (actual) inventory[file] = { hash: hashes[file], cases: actual.cases };
  }
  return { inventory, failures };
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
  smoke.ok = true;
  if (browserSmoke && /text\/html/iu.test(smoke.contentType)) {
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
