import { parse } from 'acorn';
import { isBuiltin } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { probeHeadlessEdgeSmoke } from './browser-probe.mjs';
import { TEST_FILE_PATTERN, scrubHostPaths } from './workspace.mjs';

const nodeTestRunnerSource = inProcess => String.raw`
'use strict';
const { readFileSync } = require('node:fs');
const { resolve, relative } = require('node:path');
const { run } = require('node:test');

const emit = process.stdout.write.bind(process.stdout);
(async () => {
  const inProcess = ${inProcess};
  if (inProcess) process.stdout.write = process.stderr.write.bind(process.stderr);
  const cwd = process.cwd();
  const paths = JSON.parse(readFileSync(0, 'utf8'));
  const files = paths.map(file => resolve(cwd, file));
  let passed = 0;
  let failed = 0;
  let skippedCount = 0;
  const failures = [];
  const cases = [];
  const diagnostics = [];
  const pushDiag = (tag, msg) => {
    const clean = String(msg || '').trim();
    if (!clean || diagnostics.length >= 24) return;
    diagnostics.push((tag ? '[' + tag + '] ' : '') + clean.slice(0, 240));
  };
  for await (const event of run({ files, isolation: inProcess ? 'none' : 'process', concurrency: 1 })) {
    if (event.type === 'test:stdout' || event.type === 'test:stderr' || event.type === 'test:diagnostic') {
      pushDiag(event.type.slice(5), event.data?.message);
    }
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
  emit(JSON.stringify({ success, passed, failed, skippedCount, cases, failures, diagnostics }));
  if (!success) process.exitCode = 1;
})().catch(cause => {
  emit(JSON.stringify({
    success: false,
    passed: 0,
    failed: 1,
    failures: [{ file: null, name: 'runner', message: String(cause?.message ?? 'runner failed').slice(0, 600), stack: '' }],
  }));
  process.exitCode = 1;
});
`;

function collectPatternNames(node, names) {
  if (!node) return;
  if (node.type === 'Identifier') names.add(node.name);
  else if (node.type === 'AssignmentPattern') collectPatternNames(node.left, names);
  else if (node.type === 'RestElement') collectPatternNames(node.argument, names);
  else if (node.type === 'ArrayPattern') node.elements.forEach(el => collectPatternNames(el, names));
  else if (node.type === 'ObjectPattern') node.properties.forEach(p => collectPatternNames(p.type === 'RestElement' ? p.argument : p.value, names));
}

function collectModuleExports(tree) {
  const names = new Set();
  let hasWildcard = false;
  for (const node of tree.body) {
    if (node.type === 'ExportDefaultDeclaration') names.add('default');
    else if (node.type === 'ExportAllDeclaration') hasWildcard = true;
    else if (node.type === 'ExportNamedDeclaration') {
      const decl = node.declaration;
      if (decl?.id?.name) names.add(decl.id.name);
      else if (decl?.type === 'VariableDeclaration') decl.declarations.forEach(d => collectPatternNames(d.id, names));
      for (const spec of node.specifiers ?? []) names.add(spec.exported?.name ?? spec.exported?.value);
    }
  }
  return { names, hasWildcard };
}

function parseEsmTrees(files, syntaxFailed) {
  const trees = new Map();
  const exportsByPath = new Map();
  for (const file of files) {
    if (syntaxFailed.has(file.path) || !/^(?:src|tests)\/.*\.mjs$/u.test(file.path)) continue;
    try {
      const tree = parse(file.content, { sourceType: 'module', ecmaVersion: 'latest' });
      trees.set(file.path, tree);
      exportsByPath.set(file.path, collectModuleExports(tree));
    } catch { /* Syntax errors are already reported by node --check. */ }
  }
  return { trees, exportsByPath };
}

async function checkBuiltinImport(filePath, source, specifiers, errors) {
  const mod = await import(source);
  for (const spec of specifiers) {
    if (spec.type === 'ImportSpecifier' && !(spec.imported.name in mod)) {
      errors.push({ file: filePath, error: `Module "${source}" does not export "${spec.imported.name}".` });
    }
  }
}

function checkRelativeImport(filePath, source, specifiers, fileSet, exportsByPath, errors, deferredImportSet = null) {
  if ((!source.startsWith('./') && !source.startsWith('../')) || !/\.(?:mjs|cjs|js)$/u.test(source)) return;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(filePath), source));
  if (!fileSet.has(resolved)) {
    if (deferredImportSet?.has(resolved.toLowerCase())) return;
    errors.push({ file: filePath, error: `Cannot find imported module "${source}" (${resolved}).` });
    return;
  }
  const info = exportsByPath.get(resolved);
  if (!info || info.hasWildcard) return;
  for (const spec of specifiers) {
    if (spec.type === 'ImportDefaultSpecifier' && !info.names.has('default')) {
      errors.push({ file: filePath, error: `Module "${source}" does not have a default export.` });
    } else if (spec.type === 'ImportSpecifier' && !info.names.has(spec.imported.name)) {
      errors.push({ file: filePath, error: `Module "${source}" does not export "${spec.imported.name}".` });
    }
  }
}

async function checkSingleImport(filePath, node, fileSet, exportsByPath, errors, deferredImportSet = null) {
  const source = node.source?.value;
  if (typeof source !== 'string') return;
  if (isBuiltin(source)) return checkBuiltinImport(filePath, source, node.specifiers, errors);
  checkRelativeImport(filePath, source, node.specifiers, fileSet, exportsByPath, errors, deferredImportSet);
}

const HTML_INLINE_STYLE = /<style\b|\sstyle\s*=\s*["']/iu;
const JS_INLINE_STYLE = /(?:<[a-z][^>\n]*\sstyle\s*=\s*["'`]|setAttribute\s*\(\s*['"`]style['"`]|<style\b|\.style\.cssText\b)/iu;

function checkInlineStyleCsp(files, errors) {
  for (const file of files) {
    const isHtml = /^public\/.*\.html?$/iu.test(file.path);
    const isJs = /^public\/.*\.(?:js|mjs)$/iu.test(file.path);
    if (!isHtml && !isJs) continue;
    const pattern = isHtml ? HTML_INLINE_STYLE : JS_INLINE_STYLE;
    const lines = String(file.content || '').split(/\r?\n/u);
    const hits = [];
    for (let i = 0; i < lines.length && hits.length < 5; i += 1) {
      if (pattern.test(lines[i])) hits.push(i + 1);
    }
    if (hits.length) {
      errors.push({
        file: file.path,
        error: `CSP style-src 'self' violation: inline style at line(s) ${hits.join(', ')}. Use CSS classes in public/styles.css or <progress> instead of style="..." or setAttribute("style", ...).`,
      });
    }
  }
}

export async function runSyntaxCheck(workspace, files, signal, options = {}) {
  const jsFiles = files.filter(file => /\.(?:mjs|cjs|js)$/u.test(file.path));
  const errors = [];
  const syntaxFailed = new Set();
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
      syntaxFailed.add(file.path);
      errors.push({
        file: file.path,
        error: scrubHostPaths((res.stderr || res.stdout || 'syntax error').trim(), workspace),
      });
    }
  }
  const fileSet = new Set(files.map(f => f.path));
  const deferredList = Array.isArray(options?.deferredImportPaths) ? options.deferredImportPaths : [];
  const deferredImportSet = deferredList.length ? new Set(deferredList.map(p => String(p).toLowerCase())) : null;
  const { trees, exportsByPath } = parseEsmTrees(files, syntaxFailed);
  for (const [filePath, tree] of trees) {
    for (const node of tree.body) {
      if (node.type === 'ImportDeclaration') {
        await checkSingleImport(filePath, node, fileSet, exportsByPath, errors, deferredImportSet);
      }
    }
  }
  checkInlineStyleCsp(files, errors);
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
    ...(!ok && Array.isArray(parsed.diagnostics) && parsed.diagnostics.length
      ? { diagnostics: parsed.diagnostics.slice(0, 16).map(line => scrubHostPaths(String(line), workspace)) }
      : {}),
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

// MXC can start the platform runner but not a second node.exe inside it.
// Keep process isolation by launching each file in its own sandbox invocation.
async function runSandboxFiles(testFiles, options) {
  const { workspace, signal, timeoutMs } = options;
  const deadline = performance.now() + timeoutMs;
  const results = [];
  for (const file of testFiles) {
    signal?.throwIfAborted();
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) {
      results.push(formatFallbackNodeTestResult([file], {
        stderr: 'Unit test time budget exhausted', terminationConfirmed: true, exitCode: 1,
      }, workspace));
      break;
    }
    const result = await runTestBatch([file], { ...options, timeoutMs: remaining });
    for (const failure of result.failures) {
      if (/\b(?:EPERM|EACCES|EROFS)\b.*\b(?:mkdtemp|mkdir)\b/i.test(failure.message)) {
        failure.message += ' The test workspace is read-only. Create temporary directories under os.tmpdir().';
      }
    }
    results.push(result);
    if (!result.terminationConfirmed) break;
  }
  const failure = results.find(r => !r.ok);
  return {
    ok: !failure, status: failure ? 'failed' : 'passed', skipped: false,
    passed: results.reduce((n, r) => n + r.passed, 0),
    failed: results.reduce((n, r) => n + r.failed, 0),
    skippedCount: results.reduce((n, r) => n + (r.skippedCount ?? 0), 0),
    cases: results.flatMap(r => r.cases ?? []),
    failures: results.flatMap(r => r.failures).slice(0, 12),
    diagnostics: results.flatMap(r => r.diagnostics ?? []).slice(0, 16),
    stderr: results.map(r => r.stderr).filter(Boolean).join('\n').slice(0, 4096),
    terminationConfirmed: results.every(r => r.terminationConfirmed),
    exitCode: failure ? failure.exitCode : 0,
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
  const inProcess = Boolean(sandbox && (process.platform === 'win32' || sandbox.supportsNestedProcesses === false));
  await writeFile(runnerFile, nodeTestRunnerSource(inProcess), 'utf8');
  const options = { workspace, runnerFile, tmpDir, sandbox, signal, timeoutMs };
  return inProcess ? runSandboxFiles(testFiles, options) : runTestBatch(testFiles, options);
}

async function runTestBatch(testFiles, { workspace, runnerFile, tmpDir, sandbox, signal, timeoutMs }) {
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
