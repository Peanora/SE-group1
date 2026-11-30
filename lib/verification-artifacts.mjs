import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from './project-files.mjs';

const README = 'README.md';
const MAX_TEST_FILES = 20;
const MAX_TEST_OUTPUT = 64 * 1024;
const kinds = { layout: ['kind', 'paths', 'readme'], readme: ['kind', 'path'], 'node-tests': ['kind', 'paths'], delivery: ['kind', 'paths'] };
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
const digest = input => createHash('sha256').update(input).digest('hex');
const invalid = () => Object.assign(new Error('交付产物检查须使用支持的类型和明确的项目相对路径。'), { code: 'invalid_contract' });

export function normalizeVerificationArtifact(raw) {
  try {
    const artifact = copyBrowserScenarioData(raw, 32 * 1024);
    const expected = artifact && Object.hasOwn(kinds, artifact.kind) && kinds[artifact.kind];
    if (!expected || Object.keys(artifact).length !== expected.length || expected.some(key => !Object.hasOwn(artifact, key))) throw invalid();
    if (artifact.kind === 'readme') {
      if (artifact.path !== README) throw invalid();
      return { kind: 'readme', path: README };
    }
    if (!Array.isArray(artifact.paths) || !artifact.paths.length) throw invalid();
    const paths = validateProjectFiles(artifact.paths.map(file => ({ path: file, content: '' }))).map(file => file.path);
    if (artifact.kind === 'layout') {
      if (artifact.readme !== README || !paths.some(file => file.startsWith('src/')) || !paths.some(file => file.startsWith('public/'))) throw invalid();
      return { kind: 'layout', paths, readme: README };
    }
    if (artifact.kind === 'delivery') {
      if (!paths.includes('src/app.mjs') || !paths.some(file => file.startsWith('public/') && file.endsWith('.html'))) throw invalid();
      return { kind: 'delivery', paths };
    }
    if (paths.length > MAX_TEST_FILES || paths.some(file => !/^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.test\.mjs$/u.test(file))) throw invalid();
    return { kind: 'node-tests', paths };
  } catch {
    throw invalid();
  }
}

export function verificationArtifactPaths(artifact) {
  if (artifact.kind === 'readme') return [artifact.path];
  if (artifact.kind === 'layout') return [...new Set([...artifact.paths, artifact.readme])];
  return [...artifact.paths];
}

function markdown(text) {
  return text.replace(/<!--[\s\S]*?-->/gu, '');
}

function projectReferences(text) {
  const paths = /(?<![\p{L}\p{N}_:/\\.-])(?:src|public|migrations|tests|docs)\/(?:[\p{L}\p{N}_./-]*[\p{L}\p{N}_/-])?/gu;
  return [...new Set((markdown(text).match(paths) ?? []).map(name => name.replace(/\/$/u, '')))];
}

function checkLayout(artifact, files) {
  const mentions = projectReferences(files.get(artifact.readme) ?? '');
  const absent = verificationArtifactPaths(artifact).filter(file => !files.has(file));
  const unlisted = artifact.paths.filter(file => file !== artifact.readme && !mentions.includes(file) && !mentions.includes(path.posix.dirname(file)));
  const invalidReferences = mentions.filter(name => !files.has(name) && ![...files.keys()].some(file => file.startsWith(name + '/')));
  return { passed: absent.length + unlisted.length + invalidReferences.length === 0,
    actual: { missingPaths: absent, undocumentedPaths: unlisted, invalidReferenceCount: invalidReferences.length } };
}

function checkReadme(artifact, files) {
  const text = markdown(files.get(artifact.path) ?? '');
  const projectStructure = projectReferences(text).some(name => files.has(name) || [...files.keys()].some(file => file.startsWith(name + '/')));
  const technology = [/\bNode(?:\.js)?\b/iu, /\bSQLite\b/iu, /\bHTML\b/iu, /\bCSS\b/iu, /\bJavaScript\b/iu].every(pattern => pattern.test(text));
  const command = /(?:^|\n)[ \t]*(?:\$[ \t]*)?npm[ \t]+start[ \t]*(?:\r?\n|$)|\x60npm[ \t]+start\x60/u.test(text);
  const prerequisite = /\bEXECUTION_SANDBOX_EXE\b/u.test(text);
  const address = /(?:终端|控制台).{0,30}(?:输出|打印|显示).{0,25}(?:地址|链接|URL|网址)|(?:printed|console output).{0,30}(?:URL|address)/iu.test(text);
  const actual = { projectStructure, technology, command, prerequisite, address, entry: files.has('src/app.mjs') };
  return { passed: Object.values(actual).every(Boolean), actual };
}

const runnerSource = [
  "const { readFileSync } = require('node:fs');",
  "const { resolve } = require('node:path');",
  "const { run } = require('node:test');",
  '(async () => {',
  "  const paths = JSON.parse(readFileSync(0, 'utf8'));",
  '  const requested = new Map(paths.map(name => [resolve(name), name]));',
  '  const reports = []; let summary;',
  "  for await (const { type, data } of run({ files: [...requested.keys()], isolation: 'process', concurrency: 1 })) {",
  "    if (type !== 'test:summary') continue;",
  '    if (data.file === undefined) { summary = data; continue; }',
  '    const file = requested.get(resolve(data.file));',
  "    if (!file) throw new Error('Unexpected test file');",
  '    reports.push({ file, success: data.success, counts: data.counts });',
  '  }',
  '  process.stdout.write(JSON.stringify({ reports, success: summary?.success === true }));',
  '  if (summary?.success !== true) process.exitCode = 1;',
  "})().catch(() => { process.exitCode = 1; });",
].join('\n');

function testReport(stdout, expectedPaths) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > MAX_TEST_OUTPUT) return null;
  let output;
  try { output = JSON.parse(stdout); } catch { return null; }
  if (!output || typeof output.success !== 'boolean' || !Array.isArray(output.reports) || output.reports.length > expectedPaths.length) return null;
  const names = new Set(), actual = { files: output.reports.length, tests: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0, todo: 0 };
  for (const report of output.reports) {
    if (!report || typeof report.success !== 'boolean' || !expectedPaths.includes(report.file) || names.has(report.file)) return null;
    const counts = report.counts;
    const keys = ['tests', 'passed', 'failed', 'skipped', 'cancelled', 'todo'];
    if (!counts || keys.some(key => !Number.isSafeInteger(counts[key]) || counts[key] < 0 || counts[key] > 10000)) return null;
    if (counts.tests !== keys.slice(1).reduce((sum, key) => sum + counts[key], 0)) return null;
    names.add(report.file);
    for (const key of keys) actual[key] += counts[key];
  }
  const passed = output.success && names.size === expectedPaths.length
    && output.reports.every(report => report.success && report.counts.tests > 0 && report.counts.tests === report.counts.passed);
  return { passed, actual };
}

function processEvidence(command, sourceUnchanged) {
  const confirmed = command.terminationConfirmed === true;
  return { terminationConfirmed: confirmed, status: confirmed ? 'stopped' : 'reconciliation_required',
    ...(Number.isSafeInteger(command.pid) && command.pid > 0 ? { pid: command.pid } : {}),
    ...(typeof command.startedAt === 'string' && Number.isFinite(Date.parse(command.startedAt)) ? { startedAt: new Date(command.startedAt).toISOString() } : {}),
    exitCode: Number.isSafeInteger(command.exitCode) ? command.exitCode : null,
    stopReason: ['timeout', 'cancelled', 'output_limit'].includes(command.stopReason) ? command.stopReason : command.stopReason === null ? null : 'unknown',
    stopAcknowledged: confirmed && command.exitCode === 0 && command.stopReason === null, sourceUnchanged };
}

async function runNodeTests(artifact, files, { workspace, sandbox, signal, timeoutMs }) {
  if (!path.isAbsolute(workspace ?? '') || path.resolve(workspace) === path.parse(workspace).root || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < 1 || timeoutMs > 60000 || (signal !== undefined && !(signal instanceof AbortSignal))
    || typeof sandbox?.preflight !== 'function' || typeof sandbox?.run !== 'function') return { passed: false, actual: { reason: 'test_environment_unavailable' } };
  const missing = artifact.paths.filter(name => !files.some(file => file.path === name));
  if (missing.length) return { passed: false, actual: { missingPaths: missing } };
  const checkingSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const deadline = Date.now() + timeoutMs, root = path.resolve(workspace);
  const sourceHash = digest(JSON.stringify(files));
  let scratch, command, sourceUnchanged = false, uncertain = false;
  try {
    checkingSignal.throwIfAborted();
    if (!(await lstat(root)).isDirectory() || !samePath(await realpath(root), root)) throw new Error('Unowned test directory');
    scratch = await mkdtemp(path.join(root, 'artifact-tests-'));
    const { installWebShell, verifyWebShell } = await import('./web-delivery.mjs');
    const shell = await installWebShell({ workspace: scratch });
    await applyProjectFiles({ workspace: scratch, files });
    await mkdir(path.join(scratch, '.platform'), { recursive: true });
    const runnerFile = path.join(scratch, '.platform', 'runner.cjs');
    await writeFile(runnerFile, runnerSource, { flag: 'wx', mode: 0o600 });
    async function unchanged() {
      try {
        const runner = await lstat(runnerFile);
        return runner.isFile() && !runner.isSymbolicLink() && runner.nlink === 1 && samePath(await realpath(runnerFile), runnerFile)
          && await readFile(runnerFile, 'utf8') === runnerSource && (await verifyWebShell({ workspace: scratch })).hash === shell.hash
          && digest(JSON.stringify(await readProjectFiles(scratch))) === sourceHash;
      } catch { return false; }
    }
    await sandbox.preflight({ workspace: scratch, signal: checkingSignal });
    checkingSignal.throwIfAborted();
    if (!await unchanged()) return { passed: false, actual: { reason: 'test_snapshot_changed' } };
    command = await sandbox.run({ workspace: scratch, runnerFile, input: JSON.stringify(artifact.paths), signal: checkingSignal,
      timeoutMs: Math.max(1, deadline - Date.now()), maxOutputBytes: MAX_TEST_OUTPUT });
    uncertain = command?.terminationConfirmed !== true;
    if (!uncertain) sourceUnchanged = await unchanged();
    const process = command ? processEvidence(command, sourceUnchanged) : { terminationConfirmed: false, status: 'reconciliation_required' };
    if (uncertain) return { passed: false, actual: { reason: 'test_process_unconfirmed' }, process };
    const result = testReport(command.stdout, artifact.paths);
    return {
      passed: !!(result?.passed && sourceUnchanged && !checkingSignal.aborted && command.exitCode === 0 && command.stopReason === null && command.truncated === false),
      actual: sourceUnchanged ? result?.actual ?? { reason: 'test_report_missing' } : { reason: 'test_snapshot_changed' },
      process,
    };
  } catch (error) {
    uncertain = uncertain || !!error?.reconciliationRequired || error?.result?.terminationConfirmed === false;
    const execution = command ?? error?.result;
    return { passed: false, actual: { reason: uncertain ? 'test_process_unconfirmed' : checkingSignal.aborted ? 'test_cancelled_or_timed_out' : 'test_environment_unavailable' },
      ...(execution ? { process: processEvidence(execution, sourceUnchanged) }
        : uncertain ? { process: { terminationConfirmed: false, status: 'reconciliation_required' } } : {}) };
  } finally {
    if (scratch && !uncertain) try {
      const resolved = await realpath(scratch);
      if (samePath(resolved, scratch) && samePath(path.dirname(resolved), root) && path.basename(resolved).startsWith('artifact-tests-')) {
        await rm(resolved, { recursive: true, force: true });
      }
    } catch { /* Leave unexpected directory state in place for investigation. */ }
  }
}

/** Evaluate the approved artifact definition against a fixed candidate snapshot. */
export async function verifyArtifact({ artifact, files, workspace, sandbox, signal, timeoutMs = 60000 } = {}) {
  const checked = normalizeVerificationArtifact(artifact), snapshot = validateProjectFiles(files);
  if (signal?.aborted) return { passed: false, actual: { reason: 'artifact_cancelled' } };
  if (checked.kind === 'node-tests') return runNodeTests(checked, snapshot, { workspace, sandbox, signal, timeoutMs });
  const byPath = new Map(snapshot.map(file => [file.path, file.content]));
  if (checked.kind === 'layout') return checkLayout(checked, byPath);
  if (checked.kind === 'readme') return checkReadme(checked, byPath);
  // The combined manifest separately requires a real application start, HTTP, Edge and Review.
  const missingPaths = checked.paths.filter(name => !byPath.get(name)?.trim());
  return { passed: missingPaths.length === 0, actual: { missingPaths, sourceFiles: snapshot.length } };
}
