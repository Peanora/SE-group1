import { createHash } from 'node:crypto';
import { lstat, mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv, runProcess } from './managed-process.mjs';
import { diagnosePlannedNodeTests } from './planned-node-test-diagnostic.mjs';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from './project-files.mjs';
import { verifyArtifact } from './verification-artifacts.mjs';
import { getWebShellFiles, installWebShell, validateWebDeliverySources, verifyWebShell } from './web-delivery.mjs';
import { startWebRuntime } from './web-runtime.mjs';
import { createWindowsSandbox } from './windows-sandbox.mjs';
import { createZip } from './zip.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const sha1 = /^[a-f0-9]{40}$/u;
const testFile = /^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.test\.mjs$/u;
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const unconfirmed = error => error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false;

export function lightweightSourceHash(files) {
  return digest(JSON.stringify(validateProjectFiles(files)));
}

async function checkedRoot(rootDir) {
  if (!path.isAbsolute(rootDir ?? '')) throw new Error('轻量开发运行目录必须是绝对路径。');
  const root = path.resolve(rootDir);
  if (root === path.parse(root).root || !(await lstat(root)).isDirectory() || !samePath(root, await realpath(root))) {
    throw new Error('轻量开发运行目录必须是已有的普通目录。');
  }
  return root;
}

export async function preflightLightweightCandidate({ rootDir, signal, executable } = {}) {
  signal?.throwIfAborted();
  return createWindowsSandbox({ executable }).preflight({ workspace: await checkedRoot(rootDir), signal });
}

function issue(owner, code, message, evidence) {
  return { owner, code, key: code, rootCause: code, message, ...(evidence ? { evidence } : {}) };
}

function processSummary(process) {
  if (!process) return null;
  const { pid, startedAt, exitCode, stopReason, status, terminationConfirmed, sourceUnchanged,
    stopAcknowledged, startupDiagnostic, controlDirectory } = process;
  return { pid, startedAt, exitCode, stopReason, status, terminationConfirmed, sourceUnchanged,
    stopAcknowledged, ...(startupDiagnostic ? { startupDiagnostic } : {}),
    ...(controlDirectory ? { controlDirectory } : {}) };
}

async function commitCandidate(workspace, snapshot, shellPaths, signal, remaining) {
  const env = { ...minimalEnv({ PATH: process.env.PATH || '' }), GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(workspace, '.platform', 'gitconfig'), GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' };
  async function git(args) {
    signal.throwIfAborted();
    const command = await runProcess('git', ['-c', 'core.hooksPath=.platform/no-hooks', '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', '-c', 'commit.gpgsign=false', ...args], {
      cwd: workspace, env, signal, timeoutMs: remaining(15_000), maxOutputBytes: 65_536,
    });
    if (command.terminationConfirmed !== true || command.exitCode !== 0 || command.stopReason || command.truncated) {
      throw Object.assign(new Error('固定候选的 Git 操作未正常结束。'), { result: processSummary(command) });
    }
    return command.stdout;
  }
  await git(['init', '--quiet', '--template=', '--object-format=sha1']);
  await git(['--literal-pathspecs', 'add', '--force', '--', ...shellPaths, ...snapshot.map(file => file.path)]);
  await git(['-c', 'user.name=Taskflow', '-c', 'user.email=taskflow@localhost', 'commit', '--quiet', '-m', 'Freeze lightweight candidate']);
  const commit = (await git(['rev-parse', 'HEAD'])).trim();
  if (!sha1.test(commit)) throw new Error('固定候选缺少有效 Git 提交。');
  const tree = new Map((await git(['ls-tree', '-rz', '--full-tree', commit])).split('\0').filter(Boolean).map(line => {
    const entry = /^100644 blob ([a-f0-9]{40})\t(.+)$/su.exec(line);
    if (!entry) throw new Error('候选 Git 树包含非普通文件。');
    return [entry[2], entry[1]];
  }));
  for (const file of snapshot) {
    const bytes = Buffer.from(file.content);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (tree.get(file.path) !== blob) throw new Error('固定 Git 版本与候选源码字节不一致。');
  }
  return commit;
}

function startupFailure(error, evidence) {
  const diagnostic = evidence.process?.startupDiagnostic;
  if (diagnostic) return issue('development', diagnostic.code, '受控应用启动失败，请检查候选入口、模块导入和初始化。', evidence);
  if (error?.code === 'request_timeout') return issue('development', 'smoke_request_timeout', '受控应用未及时响应启动检查。', evidence);
  if (evidence.started || evidence.process?.pid) return issue('development', 'application_smoke_failed', '受控应用启动、响应或退出异常。', evidence);
  return issue('environment', 'runtime_unavailable', '无法启动 Windows MXC 保护的应用运行器，请核对隔离环境。', evidence);
}

async function smokeCheck({ workspace, executable, signal, remaining }) {
  const evidence = { method: 'GET', path: '/', started: false, status: null, process: null };
  let runtime, problem;
  try {
    signal.throwIfAborted();
    runtime = await startWebRuntime({ workspace, executable, signal, timeoutMs: remaining(30_000), requestTimeoutMs: remaining(7500) });
    evidence.started = true;
    const response = await fetch(new URL('/', runtime.url), {
      redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(remaining(7500))]),
    });
    evidence.status = response.status;
    await response.body?.cancel();
  } catch (error) {
    problem = error;
    evidence.process = processSummary(error?.result);
    if (unconfirmed(error)) return { evidence, terminationConfirmed: false };
  } finally {
    if (runtime) {
      try { evidence.process = processSummary(await runtime.stop()); }
      catch { evidence.process = { pid: runtime.pid, terminationConfirmed: false }; }
    }
  }
  if (evidence.process?.terminationConfirmed === false) return { evidence, terminationConfirmed: false };
  if (problem) return { evidence, failure: startupFailure(problem, evidence), terminationConfirmed: true };
  const stopped = evidence.process;
  if (stopped?.status !== 'stopped' || stopped.exitCode !== 0 || stopped.stopAcknowledged !== true || stopped.sourceUnchanged !== true
    || evidence.status === null || evidence.status >= 500) {
    return { evidence, failure: startupFailure(null, evidence), terminationConfirmed: true };
  }
  return { evidence, terminationConfirmed: true };
}

export async function createLightweightCandidate({ rootDir, files, previousFiles = [], signal, executable, deadlineAt } = {}) {
  const development = { status: 'pending', git: null, nodeTests: [], smoke: null };
  const result = { files: null, workspace: null, candidateCommit: null, sourceHash: null, shellHash: null, development, terminationConfirmed: true };
  const fail = failure => {
    development.status = 'failed';
    return { ...result, failure };
  };
  let snapshot;
  try {
    const proposed = validateProjectFiles(files);
    if (!proposed.length) throw new Error('编码输出缺少文件。');
    if (proposed.some(file => file.path.startsWith('tests/') && /\.test\.[cm]?js$/u.test(file.path) && !testFile.test(file.path))) {
      throw new Error('目标 Node 测试文件必须使用 tests/<name>.test.mjs。');
    }
    const merged = new Map(validateProjectFiles(previousFiles).map(file => [file.path, file]));
    for (const file of proposed) merged.set(file.path, file);
    snapshot = validateWebDeliverySources([...merged.values()]);
  } catch (error) {
    const finding = issue('development', 'invalid_candidate_files', error.message);
    finding.key = finding.rootCause = `${finding.code}:${digest(error.message).slice(0, 12)}`;
    return fail(finding);
  }
  const deadline = deadlineAt ?? Date.now() + 120_000;
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) return fail(issue('environment', 'development_deadline', '开发运行时间预算已耗尽。'));
  const timer = AbortSignal.timeout(Math.max(1, Math.min(2_147_483_647, deadline - Date.now())));
  const stopSignal = signal ? AbortSignal.any([signal, timer]) : timer;
  function remaining(cap) {
    stopSignal.throwIfAborted();
    if (deadline <= Date.now()) throw new Error('开发运行时间预算已耗尽。');
    return Math.min(cap, deadline - Date.now());
  }
  try {
    stopSignal.throwIfAborted();
    const root = await checkedRoot(rootDir);
    result.workspace = await mkdtemp(path.join(root, 'candidate-'));
    const shell = await installWebShell({ workspace: result.workspace });
    await applyProjectFiles({ workspace: result.workspace, files: snapshot });
    const fixed = await readProjectFiles(result.workspace);
    const sourceHash = lightweightSourceHash(fixed);
    if (sourceHash !== lightweightSourceHash(snapshot)) throw new Error('候选快照写入后字节不一致。');
    const commit = await commitCandidate(result.workspace, fixed, shell.files, stopSignal, remaining);
    Object.assign(result, { files: fixed, candidateCommit: commit, sourceHash, shellHash: shell.hash });
    development.git = { commit, sourceHash, files: snapshot.length };
    const testPaths = fixed.map(file => file.path).filter(file => testFile.test(file));
    const sandbox = createWindowsSandbox({ executable });
    for (let offset = 0; offset < testPaths.length; offset += 20) {
      const artifact = { kind: 'node-tests', paths: testPaths.slice(offset, offset + 20) };
      const test = await verifyArtifact({ artifact, files: fixed, workspace: root, sandbox, signal: stopSignal, timeoutMs: remaining(60_000) });
      const evidence = { paths: artifact.paths, ...test };
      development.nodeTests.push(evidence);
      if (test.process?.terminationConfirmed === false) {
        result.terminationConfirmed = false;
        return fail(issue('environment', 'candidate_stop_unconfirmed', '目标测试进程停止待核对。', evidence));
      }
      if (!test.passed) {
        if (test.actual.reason === 'test_environment_unavailable') return fail(issue('environment', 'test_environment_unavailable', '目标 Node 测试无法在 Windows MXC 中运行。', evidence));
        if (!stopSignal.aborted && deadline - Date.now() >= 1000) {
          evidence.diagnostics = await diagnosePlannedNodeTests({ artifact, files: fixed, workspace: root, sandbox, signal: stopSignal, timeoutMs: remaining(15_000) });
        }
        const finding = issue('development', 'candidate_node_tests_failed', '目标 Node 测试未完整通过；请核对测试文件和实际失败结果。', evidence);
        const primary = evidence.diagnostics?.diagnostics?.[0];
        finding.key = finding.rootCause = [finding.code, primary?.reason, primary?.file, primary?.caseLine ?? primary?.line].filter(Boolean).join(':');
        return fail(finding);
      }
    }
    const smoke = await smokeCheck({ workspace: result.workspace, executable, signal: stopSignal, remaining });
    development.smoke = smoke.evidence;
    result.terminationConfirmed = smoke.terminationConfirmed;
    if (!smoke.terminationConfirmed) return fail(issue('environment', 'candidate_stop_unconfirmed', '候选应用进程停止待核对。', smoke.evidence));
    if (smoke.failure) return fail(smoke.failure);
    stopSignal.throwIfAborted();
    if (lightweightSourceHash(await readProjectFiles(result.workspace)) !== result.sourceHash
      || (await verifyWebShell({ workspace: result.workspace })).hash !== result.shellHash) {
      return fail(issue('environment', 'candidate_snapshot_changed', '开发自检期间候选快照变化。'));
    }
    development.status = 'passed';
    return result;
  } catch (error) {
    result.terminationConfirmed = !unconfirmed(error);
    if (!result.terminationConfirmed) return fail(issue('environment', 'candidate_stop_unconfirmed', '候选过程停止待核对。', { process: processSummary(error.result) }));
    if (timer.aborted || deadline <= Date.now()) return fail(issue('environment', 'development_deadline', '开发运行时间预算已耗尽。'));
    if (signal?.aborted) return fail(issue('environment', 'development_cancelled', '开发运行已取消。'));
    return fail(issue('environment', 'candidate_workspace_failed', '候选工作区、保护启动文件或 Git 版本无法固定。', { process: processSummary(error.result) }));
  }
}

/** The controller must first establish current, independent acceptance. */
export async function createLightweightArchive({ files, candidateCommit, sourceHash, shellHash } = {}) {
  const source = validateWebDeliverySources(files);
  const shell = await getWebShellFiles();
  if (!sha1.test(candidateCommit ?? '') || lightweightSourceHash(source) !== sourceHash || digest(JSON.stringify(shell)) !== shellHash) {
    throw new Error('交付源码或保护启动文件与已验收候选不一致。');
  }
  const binding = { format: 'taskflow-lightweight-delivery-v1', candidateCommit, sourceHash, shellHash };
  return createZip([...shell, ...source, { path: 'delivery/manifest.json', content: JSON.stringify(binding, null, 2) + '\n' }]
    .map(file => ({ name: file.path, content: file.content })));
}
