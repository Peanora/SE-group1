import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { freezeDeliveryDesign } from './delivery-workflow-contract.mjs';
import { runLightweightAcceptance, validateLightweightAcceptancePlan } from './lightweight-acceptance.mjs';
import { lightweightSourceHash } from './lightweight-candidate.mjs';
import { minimalEnv, runProcess } from './managed-process.mjs';
import { applyProjectFiles, readProjectFiles } from './project-files.mjs';
import { readWebArchiveEntries } from './web-archive.mjs';
import { getWebShellFiles, installWebShell, validateWebDeliverySources, verifyWebShell } from './web-delivery.mjs';

const SHA256 = /^[a-f0-9]{64}$/u;
const SHA1 = /^[a-f0-9]{40}$/u;
const MANIFEST = 'delivery/manifest.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sameBinding = (actual, expected) => Object.entries(expected).every(([key, value]) => actual?.[key] === value);

/** Compare the ZIP to independently retained run metadata before extracting or running anything. */
export async function inspectLightweightArchive(bytes, run, { sealing = false } = {}) {
  const { archiveHash, entries } = readWebArchiveEntries(bytes);
  const saved = run?.delivery;
  const unpublished = sealing && run?.version === 2 && run.status === 'sealing';
  if (![1, 2].includes(run?.version) || (run.status !== 'delivered' && !unpublished) || !SHA256.test(saved?.sha256 ?? '')
    || archiveHash !== saved.sha256) throw new Error('交付 ZIP 的 SHA-256 与已保存运行记录不一致。');

  let manifest;
  try { manifest = JSON.parse(entries.get(MANIFEST)?.content); }
  catch { throw new Error('轻量交付 ZIP 缺少有效的交付清单。'); }
  const { plan, planHash } = validateLightweightAcceptancePlan(run.plan?.plan);
  if (manifest?.format !== 'taskflow-lightweight-delivery-v1' || !SHA1.test(manifest.candidateCommit ?? '')
    || !SHA256.test(manifest.sourceHash ?? '') || typeof run.requirements !== 'string' || !run.requirements.trim()
    || hash(run.requirements) !== saved.requirementHash || run.specRevision !== saved.requirementHash
    || planHash !== run.plan.planHash || planHash !== saved.planHash
    || manifest.candidateCommit !== saved.candidateCommit || manifest.sourceHash !== saved.sourceHash) {
    throw new Error('交付包与运行记录中的需求、清单或候选版本不一致。');
  }
  const binding = { projectId: run.runId, runId: run.runId, taskId: 'lightweight', attemptId: saved.attemptId,
    specRevision: saved.requirementHash, planRevision: planHash, candidateCommit: manifest.candidateCommit };
  const attempts = Array.isArray(run.attempts) ? run.attempts.filter(attempt => attempt?.attemptId === binding.attemptId) : [];
  const attempt = attempts.length === 1 ? attempts[0] : null;
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(binding.runId ?? '') || !/^[A-Za-z0-9_-]{1,128}$/u.test(binding.attemptId ?? '')
    || attempt?.candidateCommit !== manifest.candidateCommit || attempt?.sourceHash !== manifest.sourceHash
    || attempt?.acceptance?.sourceHash !== manifest.sourceHash || attempt?.acceptance?.planHash !== planHash
    || !sameBinding(attempt?.acceptance?.binding, binding)) {
    throw new Error('交付记录无法关联到同一次候选及验收尝试。');
  }

  if (run.version === 2) {
    const design = freezeDeliveryDesign(run.design, run.requirements);
    if (design.revision !== run.design.revision || !sameBinding(manifest.workflow, {
      designRevision: design.revision, requirementHash: saved.requirementHash, planHash,
    }) || saved.designRevision !== design.revision) {
      throw new Error('交付 ZIP 无法绑定到已冻结设计。');
    }
    const review = attempt.reviews?.at(-1);
    if (attempt.development?.status !== 'passed' || attempt.acceptance.status !== 'passed'
      || attempt.acceptance.terminationConfirmed !== true || attempt.acceptance.pendingGroups?.length !== 0
      || review?.status !== 'passed' || review.issues?.length !== 0
      || review.candidateCommit !== binding.candidateCommit || review.sourceHash !== manifest.sourceHash
      || !unpublished && (run.releaseVerification?.status !== 'checks_passed'
        || run.releaseVerification.archiveHash !== archiveHash)) {
      throw new Error('交付缺少当前提交的完整独立检查或封存复验。');
    }
  }

  const shell = await getWebShellFiles();
  const shellHash = hash(JSON.stringify(shell));
  if (manifest.shellHash !== shellHash || attempt.shellHash !== shellHash
    || shell.some(file => entries.get(file.path)?.content !== file.content)) {
    throw new Error('交付 ZIP 的启动器或保护运行时与本机可信版本不一致。');
  }
  const shellPaths = new Set(shell.map(file => file.path));
  const files = validateWebDeliverySources([...entries]
    .filter(([name]) => name !== MANIFEST && !shellPaths.has(name))
    .map(([name, file]) => ({ path: name, content: file.content })));
  if (!files.some(file => file.path === 'src/app.mjs') || lightweightSourceHash(files) !== manifest.sourceHash) {
    throw new Error('交付 ZIP 的业务源码与候选摘要不一致。');
  }
  return { archiveHash, binding, plan, planHash, files, manifest, manifestText: entries.get(MANIFEST).content,
    shellHash, sourceHash: manifest.sourceHash, fileCount: entries.size };
}

function probeClosed(port) {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    const finish = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(false));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'));
    socket.setTimeout(2000, () => finish(false));
  });
}

async function probeHomepage(origin, signal) {
  let url = new URL('/', origin);
  const redirects = new Set([301, 302, 303, 307, 308]);
  for (let followed = 0; followed <= 5; followed++) {
    const response = await fetch(url, { redirect: 'manual', signal });
    const status = response.status;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!redirects.has(status) || !location || followed === 5) return status;
    const next = new URL(location, url);
    if (next.origin !== origin || next.username || next.password) return status;
    url = next;
  }
}

async function coldStart(workspace, executable, signal) {
  signal.throwIfAborted();
  if (!executable) throw new Error('需配置 EXECUTION_SANDBOX_EXE 才能冷启动交付包。');
  const env = minimalEnv();
  const cmd = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const child = spawn(cmd, ['/d', '/s', '/c', 'npm start'], {
    cwd: workspace, env: { ...env, EXECUTION_SANDBOX_EXE: executable }, shell: false,
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let exit, stdout = '', port = null;
  const done = new Promise(resolve => {
    const finish = (exitCode, spawnError) => { exit = { exitCode, spawnError }; resolve(exit); };
    child.once('error', error => finish(null, error.code));
    child.once('close', exitCode => { if (!exit) finish(exitCode, null); });
  });
  child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-16384); });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  const result = { command: 'npm start', pid: child.pid ?? null, started: false, httpStatus: null,
    stopAcknowledged: false, portClosed: false, forced: false, terminationConfirmed: false, exitCode: null };
  try {
    while (!exit) {
      const marker = /^Preview URL: (http:\/\/localhost:(\d{1,5}))\r?$/mu.exec(stdout);
      if (marker && Number(marker[2]) > 0 && Number(marker[2]) <= 65535) {
        port = Number(marker[2]);
        result.httpStatus = await probeHomepage(marker[1], signal);
        result.started = result.httpStatus === 200;
        if (!result.started) result.error = `保护启动器的首页冷启动返回 HTTP ${result.httpStatus}，预期 HTTP 200。`;
        break;
      }
      await delay(50, undefined, { signal });
    }
  } catch (error) {
    result.error = signal.aborted ? '冷启动等待被取消或已超时。' : '保护启动器打开的端口未返回有效 HTTP 响应。';
  } finally {
    if (!exit) child.stdin.end('STOP\n');
    await waitForExit(done, 7000);
    if (!exit && child.pid) {
      result.forced = true;
      await runProcess(path.join(path.dirname(cmd), 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
        env, timeoutMs: 3000, maxOutputBytes: 4096,
      }).catch(() => {});
      await waitForExit(done, 3000);
    }
    if (!exit) {
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.unref();
    }
    result.exitCode = exit?.exitCode ?? null;
    result.stopAcknowledged = /^STOP_CONFIRMED\r?$/mu.test(stdout);
    result.portClosed = port !== null && await probeClosed(port);
    result.terminationConfirmed = Boolean(exit && (result.stopAcknowledged && result.portClosed || !child.pid));
    result.passed = result.started && !result.forced && result.terminationConfirmed && result.exitCode === 0;
    if (!result.passed && !result.error) result.error = exit?.spawnError || '保护启动器没有完成正常启动及 STOP 确认。';
  }
  return result;
}

async function waitForExit(done, timeoutMs) {
  const timer = new AbortController();
  try { await Promise.race([done, delay(timeoutMs, undefined, { signal: timer.signal })]); }
  finally { timer.abort(); }
}

async function readInput(filename, maxSize) {
  const stat = await lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxSize) {
    throw new Error('交付 ZIP 和运行记录必须是普通文件。');
  }
  const bytes = await readFile(filename);
  if (bytes.length > maxSize) throw new Error('交付 ZIP 超过 8 MiB。');
  return bytes;
}

/** Run the package launcher and re-run the frozen business plan with platform-owned runners. */
export async function verifyLightweightArchive({ archiveFile, runFile, outputDir,
  executable = process.env.EXECUTION_SANDBOX_EXE, signal, timeoutMs = 300_000, sealing = false } = {}) {
  const archivePath = path.resolve(archiveFile);
  const recordPath = path.resolve(runFile ?? path.join(path.dirname(archivePath), 'run.json'));
  const timeLimit = AbortSignal.timeout(timeoutMs);
  const checking = signal ? AbortSignal.any([signal, timeLimit]) : timeLimit;
  const startedAt = Date.now();
  const [bytes, record] = await Promise.all([readInput(archivePath, 8 * 1024 * 1024), readInput(recordPath, Infinity)]);
  const archive = await inspectLightweightArchive(bytes, JSON.parse(record.toString('utf8')), { sealing });
  checking.throwIfAborted();

  const parent = path.resolve(outputDir);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (path.relative(await realpath(parent), parent)) throw new Error('复验输出目录不能使用目录链接。');
  const directory = await mkdtemp(path.join(parent, 'lightweight-archive-'));
  const workspace = path.join(directory, 'extracted');
  const reportPath = path.join(directory, 'revalidation.json');
  const { archiveHash, binding, planHash, shellHash, sourceHash, fileCount } = archive;
  const report = { status: 'failed', historicalAcceptanceVerified: false, taskAccepted: false, integrityVerified: true,
    archiveHash, binding, planHash, shellHash, sourceHash, fileCount, workspace, reportPath,
    coldStart: null, acceptance: null, sourceUnchanged: false, startedAt: new Date(startedAt).toISOString() };
  try {
    await mkdir(workspace, { mode: 0o700 });
    await applyProjectFiles({ workspace, files: archive.files });
    await installWebShell({ workspace });
    await mkdir(path.join(workspace, 'delivery'), { mode: 0o700 });
    await writeFile(path.join(workspace, MANIFEST), archive.manifestText, { flag: 'wx', mode: 0o600 });
    if ((await verifyWebShell({ workspace })).hash !== shellHash
      || lightweightSourceHash(await readProjectFiles(workspace)) !== sourceHash) {
      throw new Error('解压后的业务源码或启动器摘要不一致。');
    }
    report.coldStart = await coldStart(workspace, executable, checking);
    if (!report.coldStart.passed) {
      report.status = report.coldStart.terminationConfirmed ? 'failed' : 'reconciliation_required';
      return report;
    }
    const files = await readProjectFiles(workspace);
    report.sourceUnchanged = lightweightSourceHash(files) === sourceHash && (await verifyWebShell({ workspace })).hash === shellHash;
    if (!report.sourceUnchanged) throw new Error('冷启动期间交付源码或保护运行时发生变化。');
    checking.throwIfAborted();

    // Keep browser and sandbox workspaces shallow on Windows. The report retains their evidence.
    const rootDir = await mkdtemp(path.join(parent, 'accept-'));
    report.acceptance = await runLightweightAcceptance({ plan: archive.plan, files, rootDir, binding, executable,
      signal: checking, timeoutMs: Math.max(1, timeoutMs - (Date.now() - startedAt)) });
    const checked = report.acceptance;
    if (!checked.terminationConfirmed) report.status = 'reconciliation_required';
    else if (checked.status !== 'passed') report.status = checked.status;
    else if (sameBinding(checked.binding, binding) && checked.sourceHash === sourceHash
      && checked.planHash === planHash && checked.pendingGroups.length === 0) report.status = 'checks_passed';
    else report.error = '新验收结果无法绑定到解压后的候选和原验收计划。';
  } catch (error) {
    report.status = timeLimit.aborted ? 'timed_out' : signal?.aborted ? 'cancelled' : 'failed';
    report.error = error.message;
  } finally {
    report.finishedAt = new Date().toISOString();
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  }
  return report;
}
