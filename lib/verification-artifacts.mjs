import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from './project-files.mjs';

const README = 'README.md';
const MAX_TEST_FILES = 20;
const MAX_TEST_OUTPUT = 64 * 1024;
const MAX_TEST_DIAGNOSTICS = 8;
const testFailureReasons = new Set(['assertion_failed', 'test_failed', 'test_file_failed']);
const projectRoots = new Set(['src', 'public', 'migrations', 'tests', 'docs']);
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

function treeEntry(line) {
  const prefix = /^(?<indent>(?:[ \t\u00a0]|[│|](?=[ \u00a0]{3}))*)(?:(?:[├└]─{1,3}|[|`+\\]--)[ \t\u00a0]+)?/u.exec(line);
  const label = line.slice(prefix[0].length).trim().replace(/[ \t]+(?:#|\/\/|—|–|←).*$/u, '').trim().replace(/^`(.+)`$/u, '$1');
  if (!label) return null;
  const markedDirectory = label.endsWith('/'), name = markedDirectory ? label.slice(0, -1) : label;
  const indent = [...prefix.groups.indent].reduce((column, char) => char === '\t' ? column + 4 - column % 4 : column + 1, 0);
  return { indent, name, markedDirectory, valid: /^[\p{L}\p{M}\p{N}_. -]{1,255}$/u.test(name) && name === name.trim() && !name.endsWith('.') && name.normalize('NFC') === name };
}

function treeReferences(text, files, directories) {
  const entries = new Set(), invalid = new Set();
  let fence, baseIndent, stack = [];
  for (const line of text.split(/\r?\n/u)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (delimiter) {
      const [, marker, rest] = delimiter;
      if (!fence) { fence = marker; baseIndent = undefined; stack = []; }
      else if (marker[0] === fence[0] && marker.length >= fence.length && !rest.trim()) fence = undefined;
      continue;
    }
    if (!fence) continue;
    const node = treeEntry(line);
    if (!node) continue;
    const { indent, name, markedDirectory, valid } = node;
    while (stack.length && stack.at(-1).indent >= indent) stack.pop();
    const parent = stack.at(-1);
    baseIndent ??= indent;
    if (!parent && indent === baseIndent && name === '.' && !markedDirectory) {
      stack.push({ indent, relative: '', directory: true });
      continue;
    }
    if (!parent && indent !== baseIndent) continue;
    const depth = stack.length - (stack[0]?.relative === '' ? 1 : 0);
    if (depth >= 32) continue;
    const relative = parent?.relative ? `${parent.relative}/${name}` : name;
    const isDirectory = valid && directories.has(relative), isFile = valid && !markedDirectory && files.has(relative);
    const reachable = !parent || parent.directory;
    const projectPath = !!parent?.relative || projectRoots.has(name);
    const pathToken = valid && (markedDirectory || !name.includes(' '));
    const unsafePath = name.split('/').includes('..') || /^[.]{1,2}$|[\\%:]|^\//u.test(name);
    if (reachable && projectPath && (isFile || isDirectory)) entries.add(relative);
    else if (reachable && projectPath && (pathToken || unsafePath)) invalid.add(relative);
    stack.push({ indent, relative, directory: reachable && projectPath && isDirectory });
  }
  return { entries, invalid };
}

function projectReferences(text, files) {
  const visible = markdown(text), paths = /(?<![\p{L}\p{N}_:/\\.-])(?:src|public|migrations|tests|docs)\/(?:[\p{L}\p{N}_./-]*[\p{L}\p{N}_/-])?/gu;
  const explicit = new Set((visible.match(paths) ?? []).map(name => name.replace(/\/$/u, '')));
  const directories = new Set();
  for (const file of files.keys()) {
    for (let directory = path.posix.dirname(file); directory !== '.'; directory = path.posix.dirname(directory)) directories.add(directory);
  }
  const tree = treeReferences(visible, files, directories);
  for (const name of explicit) if (!files.has(name) && !directories.has(name)) tree.invalid.add(name);
  return { explicit, tree };
}

function checkLayout(artifact, files) {
  const { explicit, tree } = projectReferences(files.get(artifact.readme) ?? '', files);
  const absent = verificationArtifactPaths(artifact).filter(file => !files.has(file));
  const unlisted = artifact.paths.filter(file => file !== artifact.readme && !explicit.has(file) && !explicit.has(path.posix.dirname(file)) && !tree.entries.has(file));
  return { passed: absent.length + unlisted.length + tree.invalid.size === 0,
    actual: { missingPaths: absent, undocumentedPaths: unlisted, invalidReferenceCount: tree.invalid.size } };
}

function checkReadme(artifact, files) {
  const text = markdown(files.get(artifact.path) ?? '');
  const { explicit, tree } = projectReferences(text, files);
  const projectStructure = [...tree.entries].some(name => name.includes('/')) || [...explicit].some(name => !tree.invalid.has(name));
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
  "const { pathToFileURL } = require('node:url');",
  "const { run } = require('node:test');",
  '(async () => {',
  "  const paths = JSON.parse(readFileSync(0, 'utf8'));",
  '  const requested = new Map(paths.map(name => [resolve(name), name]));',
  '  const reports = [], diagnostics = []; let summary;',
  "  for await (const { type, data } of run({ files: [...requested.keys()], isolation: 'process', concurrency: 1 })) {",
  `    if (type === 'test:fail' && typeof data.file === 'string' && diagnostics.length < ${MAX_TEST_DIAGNOSTICS}) {`,
  '      const absolute = resolve(data.file), file = requested.get(absolute);',
  '      if (file) {',
  '        const error = data.details?.error, cause = error?.cause ?? error;',
  "        const reason = error?.failureType === 'testCodeFailure' && Number.isInteger(error.exitCode) ? 'test_file_failed'",
  "          : cause?.code === 'ERR_ASSERTION' ? 'assertion_failed' : 'test_failed';",
  '        let line;',
  "        if (typeof cause?.stack === 'string') {",
  '          const url = pathToFileURL(absolute).href;',
  "          for (const frame of cause.stack.slice(0, 16384).split('\\n')) {",
  '            const stackLine = frame.trim(), position = /:(\\d+):\\d+\\)?$/u.exec(stackLine);',
  "            if (!position || !stackLine.startsWith('at ')) continue;",
  "            const coordinates = position[0].replace(/\\)$/u, '');",
  "            if ([url, absolute].some(target => stackLine === 'at ' + target + coordinates || stackLine.endsWith(' (' + target + coordinates + ')'))) {",
  '              line = Number(position[1]); break;',
  '            }',
  '          }',
  '        }',
  '        diagnostics.push({ file, reason, line, ...(Number.isSafeInteger(data.line) ? { caseLine: data.line } : {}) });',
  '      }',
  '    }',
  "    if (type !== 'test:summary') continue;",
  '    if (data.file === undefined) { summary = data; continue; }',
  '    const file = requested.get(resolve(data.file));',
  "    if (!file) throw new Error('Unexpected test file');",
  '    reports.push({ file, success: data.success, counts: data.counts });',
  '  }',
  '  process.stdout.write(JSON.stringify({ reports, diagnostics, success: summary?.success === true }));',
  '  if (summary?.success !== true) process.exitCode = 1;',
  "})().catch(() => { process.exitCode = 1; });",
].join('\n');

function testReport(stdout, expectedPaths, files) {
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
  if (!passed) {
    const missingReports = expectedPaths.filter(name => !names.has(name));
    if (missingReports.length) actual.missingReports = missingReports;
    if (Array.isArray(output.diagnostics) && output.diagnostics.length <= MAX_TEST_DIAGNOSTICS) {
      const approved = new Map(files.filter(file => expectedPaths.includes(file.path)).map(file => [file.path, file.content.split(/\r?\n/u).length]));
      const diagnostics = output.diagnostics.flatMap(item => {
        if (!approved.has(item?.file) || !testFailureReasons.has(item?.reason)) return [];
        const { file, reason, line, caseLine } = item;
        const inFile = value => Number.isSafeInteger(value) && value > 0 && value <= approved.get(file);
        return [{ file, reason, ...(inFile(line) ? { line } : inFile(caseLine) ? { caseLine } : {}) }];
      });
      if (diagnostics.length) actual.diagnostics = diagnostics.sort((left, right) => left.file.localeCompare(right.file)
        || (left.line ?? left.caseLine ?? 0) - (right.line ?? right.caseLine ?? 0) || left.reason.localeCompare(right.reason));
    }
  }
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
    const result = testReport(command.stdout, artifact.paths, files);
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
