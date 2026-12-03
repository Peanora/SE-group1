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

export { lightweightStarterFiles } from './lightweight-scaffold.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const sha1 = /^[a-f0-9]{40}$/u;
const testFile = /^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.test\.mjs$/u;
const invalidTestPath = relative => relative.startsWith('tests/') && /\.test\.[cm]?js$/u.test(relative) && !testFile.test(relative);
const invalidNodeTest = '目标 Node 测试文件必须使用 tests/<name>.test.mjs。';
const invalidLocalConfig = '本地环境配置不能加入交付包。';
const invalidSourceMaterial = '项目源码包含凭据或宿主绝对路径，不能加入交付包。';
const fileValidationMessages = new Set([
  '文件建议必须是最多 60 个文件的数组。',
  '每项文件建议必须包含 path 和 content。',
  '文件路径必须是不含编码或特殊字符的相对 POSIX 路径。',
  '文件路径包含空段、保留名称或不安全目录。',
  '文件只能位于 src、public、migrations、tests、docs 或根 README.md。',
  '文件扩展名不在允许的纯文本类型中。',
  '文件建议包含大小写重复路径。',
  '文件内容必须是有效 UTF-8 纯文本。',
  '单个文件不得超过 128 KiB。',
  '全部项目源码不得超过 2 MiB。',
  '文件建议中的文件与父目录冲突。',
  '编码输出缺少文件。',
  '交付项目必须包含 src/app.mjs。',
  invalidNodeTest, invalidLocalConfig, invalidSourceMaterial,
]);
const protectedShellPaths = new Set(['package.json', 'package-lock.json', 'server.mjs', 'START-HERE.md', '.env.example', '.gitignore']);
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

function printableFilePath(file) {
  const relative = file && Object.getOwnPropertyDescriptor(file, 'path')?.value;
  if (protectedShellPaths.has(relative)) return relative;
  if (typeof relative !== 'string' || relative.length > 160 || relative.includes('..') ||
    !/^(?:[A-Za-z0-9][A-Za-z0-9_.-]*\/){0,4}[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(relative) ||
    /[A-Za-z0-9_-]{24,}/u.test(relative)) return null;
  try {
    validateWebDeliverySources([{ path: 'src/app.mjs', content: relative }]);
    return relative;
  } catch {
    return null;
  }
}

function failingFileIndex(files, reason) {
  if (!Array.isArray(files) || files.length > 60) return -1;
  if (reason === invalidNodeTest) return files.findIndex(file => invalidTestPath(file.path));
  if (reason === invalidLocalConfig || reason === invalidSourceMaterial) {
    return files.findIndex(file => {
      const batch = file.path === 'src/app.mjs' ? [file] : [{ path: 'src/app.mjs', content: '' }, file];
      try { validateWebDeliverySources(batch); return false; }
      catch (error) { return error.message === reason; }
    });
  }
  // Project-file validity is monotonic across prefixes. Reuse the same validator
  // so path collisions and aggregate limits identify the item triggering them.
  let low = 0;
  let high = files.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    try { validateProjectFiles(files.slice(0, middle + 1)); low = middle + 1; }
    catch { high = middle; }
  }
  return low < files.length ? low : -1;
}

function invalidCandidateFiles(error, batch, origin) {
  const detail = fileValidationMessages.has(error?.message) ? error.message : '候选源码建议格式无效。请核对文件数组和完整文本内容。';
  let index = -1;
  let relative;
  try {
    if (fileValidationMessages.has(detail)) index = failingFileIndex(batch, detail);
    if (index >= 0) relative = printableFilePath(batch[index]);
  } catch { /* No untrusted path or validator exception is needed for diagnosis. */ }
  const protectedPath = relative && (protectedShellPaths.has(relative) || relative.startsWith('runtime/'));
  const reason = protectedPath ? '该路径由平台启动外壳管理。请从文件建议中移除此路径，由平台提供启动入口和依赖清单。' : detail;
  const item = index >= 0 ? `${origin}第 ${index + 1} 项${relative ? `（${relative}）` : ''}。` : '';
  const finding = issue('development', 'invalid_candidate_files', item + reason,
    { reason, ...(index >= 0 ? { item: index + 1, origin } : {}), ...(relative ? { path: relative } : {}) });
  finding.key = finding.rootCause = `${finding.code}:${digest(JSON.stringify([detail, relative ?? index])).slice(0, 12)}`;
  return finding;
}

function processSummary(process) {
  if (!process) return null;
  const { pid, startedAt, exitCode, stopReason, status, terminationConfirmed, sourceUnchanged,
    stopAcknowledged, startupDiagnostic, controlDirectory } = process;
  return { pid, startedAt, exitCode, stopReason, status, terminationConfirmed, sourceUnchanged,
    stopAcknowledged, ...(startupDiagnostic ? { startupDiagnostic } : {}),
    ...(controlDirectory ? { controlDirectory } : {}) };
}

async function commitCandidate(workspace, snapshot, shellPaths, signal, remaining, base) {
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
  if (base) {
    await git(['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules',
      '--', path.join(base.workspace, '.git'), base.candidateCommit]);
    await git(['update-ref', 'HEAD', base.candidateCommit]);
  }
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

export async function createLightweightCandidate({ rootDir, files, previousFiles = [], signal, executable, deadlineAt, base } = {}) {
  const development = { status: 'pending', git: null, nodeTests: [], smoke: null };
  const result = { files: null, workspace: null, candidateCommit: null, sourceHash: null, shellHash: null, development, terminationConfirmed: true };
  const fail = failure => {
    development.status = 'failed';
    return { ...result, failure };
  };
  let snapshot;
  let batch = files;
  let origin = '本轮文件建议';
  try {
    const proposed = validateProjectFiles(files);
    if (!proposed.length) throw new Error('编码输出缺少文件。');
    if (proposed.some(file => invalidTestPath(file.path))) throw new Error(invalidNodeTest);
    batch = previousFiles;
    origin = '既有源码';
    const merged = new Map(validateProjectFiles(previousFiles).map(file => [file.path, file]));
    for (const file of proposed) merged.set(file.path, file);
    batch = [...merged.values()];
    origin = '合并候选源码';
    snapshot = validateWebDeliverySources(batch);
  } catch (error) {
    return fail(invalidCandidateFiles(error, batch, origin));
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
    if (base && (!sha1.test(base.candidateCommit ?? '') || path.dirname(base.workspace ?? '') !== root
      || !/^candidate-[A-Za-z0-9]{6}$/u.test(path.basename(base.workspace)) || await checkedRoot(base.workspace) !== base.workspace
      || lightweightSourceHash(await readProjectFiles(base.workspace)) !== lightweightSourceHash(previousFiles))) {
      throw new Error('父 Git 候选的身份或源码已变化。');
    }
    result.workspace = await mkdtemp(path.join(root, 'candidate-'));
    const shell = await installWebShell({ workspace: result.workspace });
    await applyProjectFiles({ workspace: result.workspace, files: snapshot });
    const fixed = await readProjectFiles(result.workspace);
    const sourceHash = lightweightSourceHash(fixed);
    if (sourceHash !== lightweightSourceHash(snapshot)) throw new Error('候选快照写入后字节不一致。');
    const commit = await commitCandidate(result.workspace, fixed, shell.files, stopSignal, remaining, base);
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
export async function createLightweightArchive({ files, candidateCommit, sourceHash, shellHash, workflow } = {}) {
  const source = validateWebDeliverySources(files);
  const shell = await getWebShellFiles();
  if (!sha1.test(candidateCommit ?? '') || lightweightSourceHash(source) !== sourceHash || digest(JSON.stringify(shell)) !== shellHash) {
    throw new Error('交付源码或保护启动文件与已验收候选不一致。');
  }
  const binding = { format: 'taskflow-lightweight-delivery-v1', candidateCommit, sourceHash, shellHash };
  if (workflow) {
    const { designRevision, requirementHash, planHash } = workflow;
    if (![designRevision, requirementHash, planHash].every(value => /^[a-f0-9]{64}$/u.test(value ?? ''))) {
      throw new Error('交付包的设计、需求和验收版本无效。');
    }
    binding.workflow = { designRevision, requirementHash, planHash };
  }
  return createZip([...shell, ...source, { path: 'delivery/manifest.json', content: JSON.stringify(binding, null, 2) + '\n' }]
    .map(file => ({ name: file.path, content: file.content })));
}
