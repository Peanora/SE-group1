import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createBrowserScenarioService } from './browser-scenarios.mjs';
import { runHttpScenarios } from './http-scenarios.mjs';
import { minimalEnv, runProcess } from './managed-process.mjs';
import { inspectPlannedArchive } from './planned-archive.mjs';
import { readWebArchiveEntries } from './web-archive.mjs';
import { verificationBehaviorResults } from './verification-behavior-witnesses.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bindingKeys = ['projectId', 'runId', 'specRevision', 'planRevision', 'candidateCommit', 'manifestHash'];
const preview = /^Preview URL: (http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5}))\r?$/gmu;
const need = condition => { if (!condition) throw new Error('无法核对同一源码包及其运行验收证据。'); };

async function privateDirectory(filename) {
  need(typeof filename === 'string' && path.isAbsolute(filename));
  const absolute = path.resolve(filename);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const info = await lstat(current), resolved = await realpath(current);
    need(info.isDirectory() && !info.isSymbolicLink() && (process.platform === 'win32' ? resolved.toLowerCase() === current.toLowerCase() : resolved === current));
  }
  need(absolute !== path.parse(absolute).root);
  return absolute;
}

async function assertEntry(filename, entry) {
  const info = await lstat(filename);
  need(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size === entry.bytes);
  need(digest(await readFile(filename)) === entry.sha256);
}

async function extractPackage(workspace, entries, candidatePaths, signal) {
  for (const [name, entry] of entries) {
    signal.throwIfAborted();
    const filename = path.join(workspace, ...name.split('/'));
    if (!candidatePaths.has(name)) {
      await privateDirectory(path.dirname(filename));
      await writeFile(filename, entry.content, { flag: 'wx', mode: 0o600 });
    }
    await assertEntry(filename, entry);
  }
  signal.throwIfAborted();
}

function refused(url) {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port: Number(new URL(url).port) });
    const finish = closed => { socket.destroy(); resolve(closed); };
    socket.once('connect', () => finish(false));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'));
    socket.setTimeout(400, () => finish(false));
  });
}

async function waitForExit(done, ms) {
  const timer = new AbortController();
  try { return await Promise.race([done, delay(ms, null, { signal: timer.signal })]); }
  finally { timer.abort(); }
}

async function launchPackage({ workspace, entries, executable, signal, timeoutMs }) {
  signal.throwIfAborted();
  need(process.platform === 'win32' && typeof executable === 'string' && path.isAbsolute(executable));
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  need((await lstat(npmCli)).isFile());
  signal.throwIfAborted();
  const env = minimalEnv();
  const child = spawn(process.execPath, [npmCli, 'start'], {
    cwd: workspace, env: { ...env, EXECUTION_SANDBOX_EXE: executable }, windowsHide: true,
    shell: false, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let exit, output = '', overflow = false, url, stopping;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (output.length + chunk.length > 16384) overflow = true;
    output = (output + chunk).slice(-16384);
  });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  const done = new Promise(resolve => {
    child.once('error', () => { exit = { exitCode: null }; resolve(exit); });
    child.once('close', exitCode => { exit = { exitCode }; resolve(exit); });
  });
  const stop = () => stopping ??= (async () => {
    signal.removeEventListener('abort', cancel);
    if (!exit) child.stdin.end('STOP\n');
    await waitForExit(done, 1400);
    let forced = false;
    if (!exit && child.pid) {
      forced = true;
      await runProcess(path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { env, timeoutMs: 650, maxOutputBytes: 4096 }).catch(() => {});
      await waitForExit(done, 400);
    }
    if (!exit) { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.unref(); }
    const stopAcknowledged = /^STOP_CONFIRMED\r?$/mu.test(output);
    const portClosed = Boolean(url && await refused(url));
    const terminationConfirmed = Boolean(exit && (!child.pid || stopAcknowledged && portClosed));
    let sourceUnchanged = false;
    try {
      await Promise.all([...entries].map(([name, entry]) => assertEntry(path.join(workspace, ...name.split('/')), entry)));
      sourceUnchanged = true;
    } catch { /* Binding does not survive a changed extracted package. */ }
    return { command: 'npm start', pid: child.pid || null, started: Boolean(url), terminationConfirmed,
      status: !terminationConfirmed ? 'reconciliation_required'
        : !forced && url && sourceUnchanged && exit?.exitCode === 0 && !overflow ? 'stopped' : 'failed',
      exitCode: exit?.exitCode ?? null, stopAcknowledged, portClosed, sourceUnchanged };
  })();
  const cancel = () => { void stop(); };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const startup = AbortSignal.any([signal, AbortSignal.timeout(Math.min(timeoutMs, 25000))]);
  try {
    while (!exit && !overflow) {
      startup.throwIfAborted();
      const markers = [...output.matchAll(preview)];
      if (markers.length) {
        need(markers.length === 1 && Number(markers[0][2]) > 0 && Number(markers[0][2]) <= 65535);
        url = markers[0][1];
        return { url, pid: child.pid, stop };
      }
      await delay(35, null, { signal: startup });
    }
    throw new Error('保护启动器没有开放本地预览。');
  } catch {
    const result = await stop();
    throw Object.assign(new Error('交付包未按指南启动。'), { result, reconciliationRequired: !result.terminationConfirmed });
  }
}

export function createPlannedArchiveDeliveryCheck({ browserFactory = createBrowserScenarioService, http = runHttpScenarios,
  startPackage = launchPackage } = {}) {
  return async function checkArchive({ buffer, expected, outputDir, executable = process.env.EXECUTION_SANDBOX_EXE,
    signal, timeoutMs = 150000 } = {}) {
    need(Buffer.isBuffer(buffer) && buffer.length <= 8 * 1024 * 1024 && expected
      && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 180000);
    const started = Date.now(), limit = AbortSignal.timeout(timeoutMs), checking = signal ? AbortSignal.any([signal, limit]) : limit;
    const zip = Buffer.from(buffer), archive = await inspectPlannedArchive(zip);
    need(archive.startGuidePresent && !archive.evolution && bindingKeys.every(key => expected[key] === archive.binding[key])
      && (expected.archiveHash === undefined || expected.archiveHash === archive.archiveHash));
    checking.throwIfAborted();
    const { entries, archiveHash } = readWebArchiveEntries(zip), canonicalPaths = new Set(archive.files.map(file => file.path));
    need(archiveHash === archive.archiveHash);
    const root = await privateDirectory(outputDir), target = await mkdtemp(path.join(root, 'release-'));
    const id = randomUUID(), { executorPolicyHash, ...original } = archive.binding;
    const binding = { ...original, taskId: 'delivery-recheck', attemptId: id };
    const browser = browserFactory({ async startRuntime(options) {
      await extractPackage(options.workspace, entries, canonicalPaths, options.signal);
      const runtime = await startPackage({ ...options, entries });
      return { ...runtime, stop: async () => ({ ...await runtime.stop(), archiveHash }) };
    } });
    const report = { id, status: 'checking', archiveHash, binding: archive.binding, totalModelCalls: 0, test: null, browser: null,
      terminationConfirmed: false, startedAt: new Date(started).toISOString(), reportPath: path.join(target, 'release-verification.json') };
    try {
      checking.throwIfAborted();
      const input = { manifest: archive.manifest, rootDir: target, files: archive.files, binding, executable, signal: checking };
      const remaining = Math.max(1, timeoutMs - (Date.now() - started));
      const results = await Promise.allSettled([
        http({ ...input, timeoutMs: Math.min(remaining, archive.manifest.limits.timeoutMs) }).then(value => { report.test = value; }),
        browser({ ...input, timeoutMs: Math.min(remaining, archive.manifest.browser.limits.timeoutMs) }).then(value => { report.browser = value; }),
      ]);
      report.terminationConfirmed = results.every(value => value.status === 'fulfilled')
        && report.test?.terminationConfirmed === true && report.browser?.terminationConfirmed === true;
      const startups = report.browser?.processes?.filter(value => value.kind === 'runtime') ?? [];
      const openedPackage = startups.length >= 2 && startups.every(value => value.command === 'npm start' && value.started === true
        && value.archiveHash === archiveHash && value.exitCode === 0 && value.status === 'stopped'
        && value.portClosed === true && value.stopAcknowledged === true && value.sourceUnchanged === true);
      const checksPassed = value => value.status === 'passed' && value.sourceHash === binding.sourceHash && value.manifestHash === binding.manifestHash
        && [...bindingKeys, 'attemptId', 'taskId'].every(key => value.binding?.[key] === binding[key]);
      const exercised = openedPackage && [report.test, report.browser].every(checksPassed);
      if (exercised && archive.manifest.behaviorCoverage) report.behaviorResults = verificationBehaviorResults(archive.manifest, report.test, report.browser);
      report.status = !report.terminationConfirmed ? 'reconciliation_required' : checking.aborted ? 'interrupted'
        : exercised ? 'checks_passed' : 'failed';
    } finally {
      report.finishedAt = new Date().toISOString();
      await writeFile(report.reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    }
    return report;
  };
}

export const verifyPlannedArchiveDelivery = createPlannedArchiveDeliveryCheck();
