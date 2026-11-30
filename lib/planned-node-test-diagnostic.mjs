import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from './project-files.mjs';
import { normalizeVerificationArtifact } from './verification-artifacts.mjs';
import { installWebShell, verifyWebShell } from './web-delivery.mjs';

const maxOutputBytes = 64 * 1024;
const maxDiagnostics = 8;
const scratchPrefix = 'node-test-diagnostic-';
const reasonCodes = new Set(['assertion_failed', 'test_failed', 'test_file_failed']);
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
const sourceDigest = files => createHash('sha256').update(JSON.stringify(files)).digest('hex');

const runnerSource = String.raw`
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { run } = require('node:test');
const { pathToFileURL } = require('node:url');

function failureLine(stack, absolute) {
  if (typeof stack !== 'string') return;
  const locations = [pathToFileURL(absolute).href, absolute];
  for (const frame of stack.slice(0, 16384).split('\n')) {
    const text = frame.trim();
    const position = /:(\d+):\d+\)?$/u.exec(text);
    if (!position || !text.startsWith('at ')) continue;
    const coordinates = position[0].replace(/\)$/u, '');
    if (locations.some(location => text === 'at ' + location + coordinates || text.endsWith(' (' + location + coordinates + ')'))) {
      return Number(position[1]);
    }
  }
}

(async () => {
  const paths = JSON.parse(readFileSync(0, 'utf8'));
  const requested = new Map(paths.map(file => [resolve(file), file]));
  const reports = new Set(), diagnostics = [];
  let success = false;
  for await (const { type, data } of run({ files: [...requested.keys()], isolation: 'process', concurrency: 1 })) {
    if (type === 'test:summary' && data.file === undefined) {
      success = data.success === true;
      continue;
    }
    if (typeof data.file !== 'string') continue;
    const absolute = resolve(data.file), file = requested.get(absolute);
    if (!file) continue;
    if (type === 'test:summary') reports.add(file);
    if (type === 'test:fail' && diagnostics.length < ${maxDiagnostics}) {
      const error = data.details?.error, cause = error?.cause ?? error;
      const reason = error?.failureType === 'testCodeFailure' && Number.isInteger(error.exitCode) ? 'test_file_failed'
        : cause?.code === 'ERR_ASSERTION' ? 'assertion_failed' : 'test_failed';
      diagnostics.push({ file, reason, line: failureLine(cause?.stack, absolute), caseLine: data.line });
    }
  }
  process.stdout.write(JSON.stringify({ success, reports: [...reports], diagnostics }));
  if (!success) process.exitCode = 1;
})().catch(() => { process.exitCode = 1; });
`;

function diagnosticReport(stdout, expectedFiles) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > maxOutputBytes) return null;
  let report;
  try { report = JSON.parse(stdout); } catch { return null; }
  if (report?.success !== false || !Array.isArray(report.reports) || !Array.isArray(report.diagnostics)
    || report.reports.length > expectedFiles.size || report.reports.some(file => !expectedFiles.has(file))
    || report.diagnostics.length > maxDiagnostics) return null;
  const reported = new Set(report.reports);
  if (reported.size !== report.reports.length) return null;
  const missingReports = [...expectedFiles.keys()].filter(file => !reported.has(file));
  const diagnostics = report.diagnostics.flatMap(item => {
    if (!expectedFiles.has(item?.file) || !reasonCodes.has(item.reason)) return [];
    const { file, reason, line, caseLine } = item;
    const inFile = value => Number.isSafeInteger(value) && value > 0 && value <= expectedFiles.get(file);
    return [{ file, reason, ...(inFile(line) ? { line } : {}), ...(caseLine !== line && inFile(caseLine) ? { caseLine } : {}) }];
  });
  return missingReports.length || diagnostics.length ? { missingReports, diagnostics } : null;
}

function unresolvedProcess(command) {
  const result = { terminationConfirmed: false };
  if (Number.isSafeInteger(command?.pid) && command.pid > 0) result.pid = command.pid;
  if (typeof command?.startedAt === 'string' && Number.isFinite(Date.parse(command.startedAt))) {
    result.startedAt = new Date(command.startedAt).toISOString();
  }
  if (['timeout', 'cancelled', 'output_limit'].includes(command?.stopReason)) result.stopReason = command.stopReason;
  return Object.assign(new Error('Node 测试诊断进程停止尚未确认。'), { reconciliationRequired: true, result });
}

/** Produce bounded repair hints from the approved test files on a fresh, fixed candidate snapshot. */
export async function diagnosePlannedNodeTests({ artifact, files, workspace, sandbox, signal, timeoutMs = 60000 } = {}) {
  if (artifact?.kind !== 'node-tests' || !path.isAbsolute(workspace ?? '') || path.resolve(workspace) === path.parse(workspace).root
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000 || (signal !== undefined && !(signal instanceof AbortSignal))
    || signal?.aborted || typeof sandbox?.preflight !== 'function' || typeof sandbox?.run !== 'function') return null;
  const root = path.resolve(workspace), timer = AbortSignal.timeout(timeoutMs);
  const checkingSignal = signal ? AbortSignal.any([signal, timer]) : timer;
  const deadline = Date.now() + timeoutMs;
  let scratch, uncertain = false;
  try {
    const checked = normalizeVerificationArtifact(artifact);
    const snapshot = validateProjectFiles(files), digest = sourceDigest(snapshot);
    const approved = new Map(snapshot.filter(file => checked.paths.includes(file.path))
      .map(file => [file.path, file.content.split(/\r?\n/u).length]));
    if (approved.size !== checked.paths.length || !(await lstat(root)).isDirectory() || !samePath(await realpath(root), root)) return null;
    checkingSignal.throwIfAborted();
    scratch = await mkdtemp(path.join(root, scratchPrefix));
    const shell = await installWebShell({ workspace: scratch });
    await applyProjectFiles({ workspace: scratch, files: snapshot });
    await mkdir(path.join(scratch, '.platform'), { recursive: true });
    const runnerFile = path.join(scratch, '.platform', 'runner.cjs');
    await writeFile(runnerFile, runnerSource, { flag: 'wx', mode: 0o600 });
    async function unchanged() {
      const runner = await lstat(runnerFile);
      return runner.isFile() && !runner.isSymbolicLink() && runner.nlink === 1 && samePath(await realpath(runnerFile), runnerFile)
        && await readFile(runnerFile, 'utf8') === runnerSource && (await verifyWebShell({ workspace: scratch })).hash === shell.hash
        && sourceDigest(await readProjectFiles(scratch)) === digest;
    }
    await sandbox.preflight({ workspace: scratch, signal: checkingSignal });
    checkingSignal.throwIfAborted();
    if (!await unchanged()) return null;
    checkingSignal.throwIfAborted();
    const command = await sandbox.run({ workspace: scratch, runnerFile, input: JSON.stringify(checked.paths), signal: checkingSignal,
      timeoutMs: Math.max(1, deadline - Date.now()), maxOutputBytes });
    if (command?.terminationConfirmed !== true) throw unresolvedProcess(command);
    if (checkingSignal.aborted || command.exitCode !== 1 || command.stopReason !== null || command.truncated !== false || !await unchanged()) return null;
    return diagnosticReport(command.stdout, approved);
  } catch (error) {
    uncertain = error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false;
    if (uncertain) throw unresolvedProcess(error.result);
    return null;
  } finally {
    if (scratch && !uncertain) try {
      const resolved = await realpath(scratch);
      if (samePath(resolved, scratch) && samePath(path.dirname(resolved), root) && path.basename(resolved).startsWith(scratchPrefix)) {
        await rm(resolved, { recursive: true, force: true });
      }
    } catch { /* Keep unexpected directory state for inspection. */ }
  }
}
