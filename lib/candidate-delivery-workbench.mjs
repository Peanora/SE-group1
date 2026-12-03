import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './documents.mjs';
import { contentRevision } from './planning-review.mjs';
import { assertExecutionSubjectCurrent, describeExecutionSubject } from './team-access.mjs';
import { LIGHTWEIGHT_BUDGET, readLightweightRun, startLightweightDelivery } from './lightweight-delivery.mjs';
import { acceptanceRepairFeedback, validateLightweightAcceptancePlan } from './lightweight-acceptance.mjs';
import { inspectLightweightArchive } from './lightweight-archive-verification.mjs';
import { readDeliveryJournal } from './delivery-run-journal.mjs';
import { lightweightSourceHash } from './lightweight-candidate.mjs';
import { minimalEnv, runProcess } from './managed-process.mjs';
import { readProjectFiles } from './project-files.mjs';
import { freezeProfileDesign, startDeliveryWorkflow, WORKFLOW_BUDGET } from './delivery-workflow.mjs';
import { isExplicitNonFinding } from './delivery-workflow-contract.mjs';

const HASH = /^[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const FAILURE_CODE = /^[a-z0-9_-]{1,80}$/u;
const ACTIVE = new Set(['queued', 'running', 'stop_requested']);
const ROLES = ['development', 'acceptance', 'review'];
const STAGES = [
  ['source', '冻结需求'], ['coding', '开发候选'], ['testing', '独立验收'], ['delivery', '交付源码'],
];
const WORKFLOW_STAGES = [STAGES[0], ['design', '冻结设计与任务'], STAGES[1], ['testing', '独立测试'], ['review', '独立审查'], STAGES[3]];
const PHASE = { planning: 'source', design: 'design', development: 'coding', acceptance: 'testing', review: 'review', delivery: 'delivery' };
const stageOf = phase => Object.hasOwn(PHASE, phase) ? PHASE[phase] : 'source';
const MESSAGES = {
  source: '已冻结原始需求，正在准备受控环境。',
  design: '正在从原始需求提取设计、验收条件和开发任务。',
  coding: '正在开发或修复可运行候选。',
  testing: '正在对固定候选执行独立测试和代码审查。',
  workflowTesting: '正在对固定候选执行独立业务测试。',
  review: '正在对已通过测试的候选执行独立代码审查。',
  delivery: '正在核对已验收候选并生成源码包。',
  completed: '当前候选已通过独立验收，可下载源码。',
  failed: '当前候选未通过交付，已保留失败证据。',
  budget_exhausted: '本次运行的时间或模型额度已用完。',
  model_output_limit: '模型输出被截断，平台未采用不完整的内容。',
  interrupted: '本次运行已中断，工作台未重新派发模型请求。',
  uncertain: '已有请求用量或子进程终止待核对，工作台未重新派发。',
  stopped: '本次候选开发已停止。',
  stopping: '已请求停止，正在确认模型请求和受控进程状态。',
};
const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const missing = error => error?.code === 'ENOENT';
const workflowRun = run => run?.workflowVersion === 4 && run.automaticDelivery?.protocol === 'workflow';
const marker = run => run?.automaticDelivery?.engine === 'candidate' && (run.workflowVersion === 3 || workflowRun(run));
const blocking = run => marker(run) && (ACTIVE.has(run.automaticDelivery.status) || run.automaticDelivery.usageUncertain === true);
const inFlight = record => ['running', 'sealing', 'reconciliation_required'].includes(record?.status);
const authorityFile = 'workbench-authorization.json';

async function ordinaryDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(await realpath(directory), directory)) {
    throw new Error('候选工作区必须是普通目录。');
  }
}

async function readOrdinaryFile(filename, limit) {
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > limit) throw new Error('候选文件格式无效。');
  const bytes = await readFile(filename);
  if (bytes.length > limit) throw new Error('候选文件大小超过允许范围。');
  return bytes;
}

async function profileFor(profilesDir, requirements, workflow) {
  if (!profilesDir) return {};
  const directory = path.join(profilesDir, hash(requirements));
  try { await ordinaryDirectory(directory); }
  catch (error) {
    if (missing(error)) return {};
    throw new HttpError(409, '本机验收配置目录无法核对，尚未请求模型。');
  }
  try {
    const [plan, contract, designFile] = await Promise.all([
      readOrdinaryFile(path.join(directory, 'acceptance-plan.json'), 512 * 1024),
      readOrdinaryFile(path.join(directory, 'implementation-contract.md'), 16 * 1024),
      workflow ? readOrdinaryFile(path.join(directory, 'design-plan.json'), 96 * 1024)
        .catch(error => { if (missing(error)) return null; throw error; }) : null,
    ]);
    const { plan: acceptancePlan, planHash } = validateLightweightAcceptancePlan(JSON.parse(plan.toString('utf8')));
    const implementationContract = new TextDecoder('utf-8', { fatal: true }).decode(contract);
    if (!implementationContract.trim()) throw new Error('Empty implementation contract');
    const designPlan = designFile && freezeProfileDesign(JSON.parse(designFile.toString('utf8')), requirements, acceptancePlan);
    return { acceptancePlan, implementationContract, planHash, implementationContractHash: hash(implementationContract),
      ...(designPlan ? { designPlan, designPlanHash: designPlan.revision } : {}) };
  } catch {
    throw new HttpError(409, '与原需求匹配的本机验收配置无法通过校验，尚未请求模型。');
  }
}

function sourceBinding(run) {
  return { kind: 'candidate_workbench', projectId: run.projectId, runId: run.id,
    sourceRevision: run.sourceRevision, sourceGeneration: run.sourceGeneration };
}

function sameBindings(expected, actual) {
  return Object.entries(expected).every(([key, value]) => actual?.[key] === value);
}

function equivalentChecksWithMoreGroupTime(prior, next) {
  if (!prior || !next) return false;
  for (const channel of ['http', 'browser']) {
    if (prior[channel].length !== next[channel].length
      || !prior[channel].every((group, index) => next[channel][index].limits.timeoutMs >= group.limits.timeoutMs)) return false;
  }
  const withoutGroupTime = plan => {
    const normalize = groups => groups.map(group => ({ ...group, limits: { ...group.limits, timeoutMs: 0 } }));
    return { ...plan, http: normalize(plan.http), browser: normalize(plan.browser) };
  };
  return contentRevision(withoutGroupTime(prior)) === contentRevision(withoutGroupTime(next));
}

function summarizeCalls(calls, roles, incomplete) {
  const selected = calls.filter(call => roles.includes(call.role));
  const confirmed = selected.filter(call => call.receipt?.dispatched === true);
  const unknown = selected.filter(call => !call.receipt || call.receipt.dispatched === true && call.receipt.responseComplete !== true);
  const estimate = key => {
    const tokens = confirmed.map(call => call.receipt[key]);
    return !incomplete && !unknown.length && tokens.every(value => Number.isSafeInteger(value) && value >= 0)
      ? tokens.reduce((total, value) => total + value, 0) : null;
  };
  return { totalModelCalls: incomplete || selected.some(call => !call.receipt) ? null : confirmed.length,
    confirmedCalls: confirmed.length, uncertainRequests: incomplete ? null : unknown.length,
    usage: { inputTokens: estimate('inputTokens'), outputTokens: estimate('outputTokens') },
    costEstimate: { known: false, amount: null, currency: null } };
}

function checksOf(record) {
  const attempt = record?.attempts?.at(-1);
  const groups = attempt?.acceptance?.groups ?? [];
  const summary = {};
  for (const channel of ['http', 'browser', 'artifact']) {
    const items = groups.filter(group => group.channel === channel).flatMap(group => group.report?.checks ?? []);
    summary[channel] = { passed: items.filter(check => check.passed === true).length, total: items.length };
  }
  return { ...summary, self: attempt?.development?.status ?? null,
    review: reviewStatus(attempt) };
}

function reviewStatus(attempt) {
  const review = attempt?.reviews?.at(-1);
  return review?.candidateCommit && review.candidateCommit === attempt?.candidateCommit
    ? review.status ?? (review.issues?.length === 0 ? 'passed' : 'failed') : null;
}

function workflowEvidence(record) {
  const design = record?.design;
  return {
    protocol: 'workflow',
    design: Array.isArray(design?.tasks) ? { revision: design.revision, summary: design.summary,
      tasks: design.tasks.map(({ id, title }) => ({ id, title })) } : null,
    diagnostics: (record?.failures ?? []).filter(item => FAILURE_CODE.test(item.code ?? '') && typeof item.message === 'string' && item.message.trim())
      .slice(-6).reverse().map(item => ({
        source: ['tests', 'review'].includes(item.owner) ? item.owner : 'workflow', code: item.code,
        message: item.code === 'workflow_failed' ? MESSAGES.failed : item.message.trim().slice(0, 900),
        ...(COMMIT.test(item.candidateCommit ?? '') ? { candidateCommit: item.candidateCommit } : {}),
      })),
    attempts: (record?.attempts ?? []).map(attempt => ({ candidateCommit: attempt.candidateCommit,
      self: attempt.development?.status ?? null, tests: attempt.acceptance?.status ?? null, review: reviewStatus(attempt) })),
  };
}

function stateOf(record) {
  const stage = stageOf(record?.phase);
  if (!record || record.status === 'running') return { status: 'interrupted', stage, message: MESSAGES.interrupted };
  if (record.status === 'delivered') return { status: 'completed', stage: 'delivery', message: MESSAGES.completed };
  if (inFlight(record)) {
    return { status: 'interrupted', stage, message: MESSAGES.uncertain, usageUncertain: true };
  }
  const status = ['stopped', 'interrupted'].includes(record.status) ? record.status : 'failed';
  const code = record.failures?.at(-1)?.code;
  const failureCode = typeof code === 'string' && FAILURE_CODE.test(code) ? code : undefined;
  const message = failureCode === 'model_output_limit' ? MESSAGES.model_output_limit
    : MESSAGES[status === 'failed' && record.status === 'budget_exhausted' ? 'budget_exhausted' : status];
  return { status, stage, message, ...(failureCode ? { failureCode } : {}) };
}

export function createCandidateDeliveryWorkbench({ store, rootDir, profilesDir, verificationRoot, enabled, modelForRole,
  executable = process.env.EXECUTION_SANDBOX_EXE, checkProject, runDelivery, protocol } = {}) {
  if (!path.isAbsolute(rootDir ?? '') || profilesDir && !path.isAbsolute(profilesDir)) throw new Error('候选工作区和验收配置须使用绝对路径。');
  const workflow = protocol === 'workflow';
  const executeDelivery = runDelivery ?? (workflow ? startDeliveryWorkflow : startLightweightDelivery);
  const root = path.resolve(rootDir);
  const profileRoot = profilesDir ? path.resolve(profilesDir) : null;
  const jobs = new Map();
  const admissions = new Set();
  let initialized = false;
  let closing = false;

  function roleModels() {
    const roles = workflow ? ['design', ...ROLES] : ROLES;
    const models = new Map(roles.map(role => [role, modelForRole?.(role)]));
    if ([...models.values()].some(value => typeof value !== 'function')) throw new Error('Model role unavailable');
    return models;
  }

  function readiness() {
    const { maxCalls, timeoutMs } = workflow ? WORKFLOW_BUDGET : LIGHTWEIGHT_BUDGET;
    const base = { available: enabled === true, engine: 'candidate', maxCalls, timeoutMs, ...(workflow ? { protocol } : {}) };
    if (!enabled || !initialized || closing) return { ...base, ready: false, reason: '当前工作台未开放候选交付。' };
    if (!path.isAbsolute(executable ?? '') || !existsSync(executable)) {
      return { ...base, ready: false, reason: '请配置本机 Windows MXC 执行程序。' };
    }
    try { roleModels(); return { ...base, ready: true }; }
    catch { return { ...base, ready: false, reason: workflow ? '请在 Agent 角色中配置设计、编码、独立验收和审查模型。'
      : '请在 Agent 角色中配置编码、独立验收和审查模型。' }; }
  }

  function outputFor(run) {
    if (!UUID.test(run.projectId ?? '') || !UUID.test(run.id ?? '')) throw new Error('候选运行身份无效。');
    return path.join(root, run.projectId, run.id);
  }

  function sourceIsCurrent(project, run) {
    try {
      const source = store.getSourceVersion(project.id);
      return !run.sourceSuperseded && contentRevision(run.sourceSnapshot) === run.sourceRevision
        && source.revision === run.sourceRevision && source.generation === run.sourceGeneration;
    } catch { return false; }
  }

  async function loadBound(run) {
    const output = outputFor(run);
    await ordinaryDirectory(output);
    const authorization = JSON.parse(await readOrdinaryFile(path.join(output, authorityFile), 8192));
    const expected = sourceBinding(run);
    if (!sameBindings(expected, authorization)) throw new Error('候选运行授权不匹配。');
    const directories = (await readdir(output)).filter(entry => /^run-[A-Za-z0-9]{6}$/u.test(entry));
    if (!directories.length) return null;
    if (directories.length !== 1) throw new Error('候选运行目录无法唯一定位。');
    const directory = path.join(output, directories[0]);
    await ordinaryDirectory(directory);
    let record;
    if (workflowRun(run)) {
      record = readDeliveryJournal(directory);
      if (record?.protocol !== 'workflow') throw new Error('阶段交付日志不存在或协议不匹配。');
    } else {
      const info = await lstat(path.join(directory, 'run.json'));
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 32 * 1024 * 1024) throw new Error('候选运行记录无效。');
      record = await readLightweightRun(directory);
    }
    if (!UUID.test(record.runId ?? '') || !sameBindings(expected, record.input) || record.requirements !== run.sourceSnapshot.content
      || record.specRevision !== hash(run.sourceSnapshot.content)
      || [record.calls, record.attempts, record.events, record.failures].some(value => !Array.isArray(value))
      || authorization.planHash && (authorization.planHash !== record.plan?.planHash
        || authorization.implementationContractHash !== record.planning?.implementationContractHash)
      || authorization.designPlanHash && (authorization.designPlanHash !== record.planning?.designPlanHash
        || record.design && authorization.designPlanHash !== record.design.revision
        || record.status === 'delivered' && !record.design)
      || authorization.seed && !sameBindings(authorization.seed, record.seed)) {
      throw new Error('候选与原需求或固定清单不一致。');
    }
    return { record, directory, authorization };
  }

  function reusableAttempt(bound) {
    const { record, authorization } = bound ?? {};
    if (!record || !authorization.designPlanHash || !authorization.planHash || record.version !== 2
      || !['failed', 'budget_exhausted'].includes(record.status) || record.activeOperation
      || record.calls.some(call => !call.receipt || call.receipt.dispatched && call.receipt.responseComplete !== true)) return null;
    return record.attempts.findLast(attempt => COMMIT.test(attempt.candidateCommit ?? '')
      && HASH.test(attempt.sourceHash ?? '') && attempt.terminationConfirmed === true) ?? null;
  }

  async function prepareSeed(project, previousId, profile) {
    const previous = project.runs.find(run => run.id === previousId);
    if (!workflowRun(previous) || !sourceIsCurrent(project, previous) || previous.automaticDelivery.usageUncertain) {
      throw new HttpError(409, '原候选不属于当前需求，或仍有步骤待核对。');
    }
    const bound = await loadBound(previous).catch(() => null);
    const attempt = reusableAttempt(bound);
    const previousPlanHash = bound?.authorization.planHash;
    const changedTiming = profile.planHash !== previousPlanHash;
    if (!attempt || profile.designPlanHash !== bound.authorization.designPlanHash
      || changedTiming && !equivalentChecksWithMoreGroupTime(bound.record.plan?.plan, profile.acceptancePlan)
      || profile.implementationContractHash !== bound.authorization.implementationContractHash) {
      throw new HttpError(409, '原候选的设计、验收及实现约定与本次配置不一致。');
    }
    try {
      const workspace = path.resolve(attempt.workspace);
      if (path.relative(bound.directory, path.dirname(workspace)) !== ''
        || !/^candidate-[A-Za-z0-9]{6}$/u.test(path.basename(workspace))) throw new Error('Candidate directory is outside its run');
      await ordinaryDirectory(workspace);
      const revision = await runProcess('git', ['-c', 'core.longpaths=true', 'rev-parse', 'HEAD'], {
        cwd: workspace, env: minimalEnv({ PATH: process.env.PATH || '' }), timeoutMs: 5000, maxOutputBytes: 1024,
      });
      const files = await readProjectFiles(workspace);
      if (revision.exitCode !== 0 || revision.terminationConfirmed !== true || revision.stdout.trim() !== attempt.candidateCommit
        || lightweightSourceHash(files) !== attempt.sourceHash) throw new Error('Candidate source digest changed');
      const sameAcceptance = attempt.acceptance?.binding?.candidateCommit === attempt.candidateCommit
        && attempt.acceptance?.sourceHash === attempt.sourceHash && attempt.acceptance?.planHash === previousPlanHash;
      const observed = sameAcceptance && acceptanceRepairFeedback(attempt.acceptance, bound.record.plan);
      const lastFailure = observed || bound.record.failures.findLast(item => item.candidateCommit === attempt.candidateCommit && item.owner !== 'workflow');
      const failedTests = attempt.development?.nodeTests?.filter(test => test.passed === false).flatMap(test => test.paths) ?? [];
      const passedTasks = sameAcceptance ? bound.record.design.tasks.map(task => task.id)
        : [...new Set(bound.record.attempts.filter(item => item.taskId && item.development?.status === 'passed').map(item => item.taskId))];
      const recheckFirst = sameAcceptance && !observed && attempt.development.status === 'passed'
        && (attempt.acceptance.status === 'passed' || attempt.acceptance.failure?.owner === 'environment'
          || attempt.acceptance.failure?.code === 'acceptance_group_timeout');
      const openIssues = bound.record.openIssues?.filter(issue => !isExplicitNonFinding(issue.message)) ?? [];
      return { sourceRunId: previous.id, candidateCommit: attempt.candidateCommit, sourceHash: attempt.sourceHash, files, failedTests, passedTasks,
        ...(changedTiming ? { previousPlanHash } : {}),
        ...(recheckFirst ? { recheckFirst: true } : {}),
        ...(openIssues.length ? { openIssues } : {}),
        feedback: lastFailure ?? { code: 'continue_candidate', message: '核对上次候选，补齐缺失功能之后运行全量独立验收。' } };
    } catch {
      throw new HttpError(409, '原 Git 候选或源码摘要已经变化，无法继续。');
    }
  }

  async function completedState(project, run, bound) {
    const { record, directory, authorization } = bound;
    const delivery = record.delivery;
    const attempt = record.attempts.find(item => item.attemptId === delivery?.attemptId);
    const lastReview = attempt?.reviews?.at(-1);
    const failed = { status: 'failed', stage: 'delivery', message: '候选交付包、验收证据或原需求版本无法核对。' };
    if (attempt?.acceptance?.status !== 'passed' || attempt.acceptance.terminationConfirmed !== true
      || attempt.acceptance.pendingGroups?.length !== 0 || !lastReview
      || lastReview.candidateCommit !== attempt.candidateCommit || lastReview.issues?.length !== 0
      || !sourceIsCurrent(project, run)) return failed;
    try {
      assertExecutionSubjectCurrent(authorization.subject);
      const bytes = await readOrdinaryFile(path.join(directory, 'delivery.zip'), 8 * 1024 * 1024);
      await inspectLightweightArchive(bytes, record);
      if (!sourceIsCurrent(project, run)) return failed;
      assertExecutionSubjectCurrent(authorization.subject);
      const { sha256, sourceHash, candidateCommit, planHash } = delivery;
      return { ...stateOf(record), delivery: { runId: record.runId, sha256, candidateCommit, sourceHash, planHash } };
    } catch { return failed; }
  }

  function updateRun(run, state) {
    const timestamp = now();
    run.automaticDelivery = { engine: 'candidate', ...(run.workflowVersion === 4 ? { protocol: 'workflow' } : {}), ...state, updatedAt: timestamp };
    run.updatedAt = timestamp;
    run.status = state.status === 'completed' ? 'succeeded' : ACTIVE.has(state.status) ? 'running' : 'failed';
    const index = run.stages.findIndex(stage => stage.id === state.stage);
    run.stages = run.stages.map((stage, position) => {
      const status = position < index || state.status === 'completed' ? 'succeeded'
        : position > index || state.status === 'queued' ? 'pending' : ACTIVE.has(state.status) ? 'running' : 'failed';
      return { ...stage, status, attempt: status === 'pending' ? 0 : 1,
        startedAt: status === 'pending' ? null : stage.startedAt ?? timestamp,
        finishedAt: ['succeeded', 'failed'].includes(status) ? stage.finishedAt ?? timestamp : null,
        error: status === 'failed' ? state.message : null };
    });
    run.events.push({ sequence: run.events.length + 1, time: timestamp, stageId: state.stage,
      level: run.status === 'failed' ? 'error' : 'info', message: state.message });
  }

  async function publish(project, run, state) {
    const { automaticDelivery, events, stages, status, updatedAt } = run;
    const count = events.length;
    updateRun(run, state);
    try { await store.save(project); }
    catch (error) {
      events.length = count;
      Object.assign(run, { automaticDelivery, events, stages, status, updatedAt });
      throw error;
    }
  }

  function queue(job, work) {
    const next = job.pending.catch(() => {}).then(work);
    job.pending = next;
    return next;
  }

  async function runCandidate(project, run, job, models, profile, seed) {
    let result;
    let failure;
    try {
      const assertCurrent = () => {
        job.controller.signal.throwIfAborted();
        describeExecutionSubject(job.subject);
        if (!sourceIsCurrent(project, run)) throw new HttpError(409, '候选原需求版本已变化。');
      };
      assertCurrent();
      result = await executeDelivery({
        requirements: run.sourceSnapshot.content, projectName: project.name, input: sourceBinding(run),
        outputDir: outputFor(run), executable, signal: job.controller.signal,
        ...(profile.acceptancePlan ? { acceptancePlan: profile.acceptancePlan, implementationContract: profile.implementationContract } : {}),
        ...(profile.designPlan ? { designPlan: profile.designPlan } : {}),
        ...(seed ? { seed } : {}),
        ...(workflow && verificationRoot ? { verificationRoot } : {}),
        model(params) {
          assertCurrent();
          const model = models.get(params.role);
          if (!model) throw new HttpError(409, '候选阶段的模型角色无法核对。');
          return model({ ...params, reserve: info => { assertCurrent(); return params.reserve(info); } });
        },
        onState(state) { job.stage = stageOf(state.phase); },
      });
    } catch (error) { failure = error; }
    try {
      await queue(job, async () => {
        const bound = await loadBound(run).catch(() => undefined);
        const record = bound?.record;
        const trustedFinal = record && record.status !== 'running' && (workflowRun(run) || record.runId === result?.record?.runId);
        let state = trustedFinal ? stateOf(record) : {
          status: job.controller.signal.aborted ? 'stopped' : 'failed', stage: job.stage,
          message: job.controller.signal.aborted ? MESSAGES.stopped : MESSAGES.failed,
        };
        if (!trustedFinal && (inFlight(record) || failure?.reconciliationRequired || workflowRun(run) && bound === undefined)) {
          state = { status: 'interrupted', stage: record ? stageOf(record.phase) : job.stage, message: MESSAGES.uncertain, usageUncertain: true };
        }
        if (state.status === 'completed') state = await completedState(project, run, bound);
        await publish(project, run, state);
      });
    } finally {
      jobs.delete(project.id);
    }
  }

  async function status(project, run, { mayStop = false } = {}) {
    if (!marker(run) || run.projectId !== project.id) throw new HttpError(404, '未找到该候选运行。');
    const saved = store.getPersistedRunSnapshot(project.id, run.id).automaticDelivery;
    const job = jobs.get(project.id);
    const active = job?.runId === run.id && ACTIVE.has(saved.status);
    const { status: savedStatus, stage: savedStage, message: savedMessage, failureCode, usageUncertain } = saved;
    const bound = await loadBound(run).catch(() => null);
    const record = bound?.record;
    const workflowHistory = workflowRun(run);
    const stage = active ? workflowHistory && record ? stageOf(record.phase) : job.stage : savedStage;
    const status = active && job.stopRequested ? 'stop_requested' : active && record ? 'running' : savedStatus;
    const calls = record?.calls ?? [];
    let downloadAvailable = savedStatus === 'completed' && record?.status === 'delivered' && Boolean(saved.delivery)
      && record.runId === saved.delivery.runId && sameBindings({
        sha256: saved.delivery.sha256, candidateCommit: saved.delivery.candidateCommit, sourceHash: saved.delivery.sourceHash,
        planHash: saved.delivery.planHash,
      }, record.delivery) && sourceIsCurrent(project, run);
    if (downloadAvailable && workflowHistory) {
      downloadAvailable = record.releaseVerification?.status === 'checks_passed' && record.releaseVerification.archiveHash === saved.delivery.sha256;
    }
    if (downloadAvailable) {
      try {
        assertExecutionSubjectCurrent(bound.authorization.subject);
        const info = await lstat(path.join(bound.directory, 'delivery.zip'));
        downloadAvailable = info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size <= 8 * 1024 * 1024;
      } catch { downloadAvailable = false; }
    }
    const testingMessage = workflowHistory && stage === 'testing' ? MESSAGES.workflowTesting : MESSAGES[stage];
    return { enabled: true, engine: 'candidate', status, stage,
      message: status === 'stop_requested' ? MESSAGES.stopping : active ? testingMessage : savedMessage,
      updatedAt: active && record?.events?.length ? record.events.at(-1).at : saved.updatedAt,
      canRequestStop: Boolean(mayStop && active && !job.stopRequested), downloadAvailable,
      ...(downloadAvailable ? { downloadUrl: `/api/projects/${project.id}/runs/${run.id}/automatic-delivery/download`, delivery: saved.delivery } : {}),
      ...(failureCode ? { failureCode } : {}), ...(usageUncertain ? { usageUncertain } : {}),
      usageByStage: { development: summarizeCalls(calls, ['development'], !record && usageUncertain),
        verification: summarizeCalls(calls, workflowHistory ? ['acceptance'] : ['acceptance', 'review'], !record && usageUncertain),
        ...(workflowHistory ? { design: summarizeCalls(calls, ['design'], !record && usageUncertain),
          review: summarizeCalls(calls, ['review'], !record && usageUncertain) } : {}) },
      checks: checksOf(record),
      ...(workflowHistory ? workflowEvidence(record) : {}),
      ...(!active && workflowHistory && sourceIsCurrent(project, run) && reusableAttempt(bound)
        ? { reusableCandidate: { runId: run.id, candidateCommit: reusableAttempt(bound).candidateCommit } } : {}),
    };
  }

  function ownsProject(projectId) {
    if (jobs.has(projectId)) return true;
    try { return store.get(projectId).runs.some(blocking); }
    catch { return false; }
  }

  return {
    readiness, ownsProject, status,
    async init() {
      if (enabled) {
        await mkdir(root, { recursive: true, mode: 0o700 });
        await ordinaryDirectory(root);
      }
      for (const { id } of store.list()) {
        const project = store.get(id);
        for (const run of project.runs.filter(item => marker(item) && ACTIVE.has(item.automaticDelivery.status))) {
          const evidence = await loadBound(run).catch(() => undefined);
          const observed = evidence?.record;
          const uncertain = evidence === undefined || inFlight(observed);
          const state = uncertain
            ? { status: 'interrupted', stage: observed ? stageOf(observed.phase) : run.automaticDelivery.stage,
                message: MESSAGES.uncertain, usageUncertain: true }
            : observed?.status === 'delivered' ? await completedState(project, run, evidence) : stateOf(observed);
          await publish(project, run, state);
        }
      }
      initialized = true;
    },
    async start(projectId, input, subject) {
      const consent = input?.automaticDelivery;
      const revision = input?.expectedSourceRevision;
      const generation = input?.expectedSourceGeneration;
      const reuseId = consent?.reuseCandidateRunId;
      const validConsent = consent && consent.modelUsageConfirmed === true
        && Object.keys(consent).every(key => key === 'modelUsageConfirmed' || key === 'reuseCandidateRunId')
        && (reuseId === undefined || workflow && typeof reuseId === 'string' && UUID.test(reuseId));
      if (input?.mode !== 'model' || (input.specificationReview !== undefined && input.specificationReview !== 'required')
        || !HASH.test(revision ?? '') || !Number.isSafeInteger(generation) || generation < 0
        || !validConsent
        || Object.keys(input).some(key => !['mode', 'expectedSourceRevision', 'expectedSourceGeneration', 'specificationReview', 'automaticDelivery'].includes(key))) {
        throw new HttpError(400, '启动候选交付需提交有效需求版本、模型模式及本次用量确认。');
      }
      const available = readiness();
      if (!available.ready) throw new HttpError(409, available.reason);
      const authority = describeExecutionSubject(subject);
      if (admissions.has(projectId) || ownsProject(projectId)) throw new HttpError(409, '项目已有候选交付或待核对记录。');
      admissions.add(projectId);
      let models;
      let profile;
      let seed;
      let project;
      let run;
      try {
        await checkProject(projectId, async () => {
          if (closing) throw new HttpError(409, '工作台正在关闭。');
          describeExecutionSubject(subject);
          project = store.get(projectId);
          if (project.runs.some(item => item.status === 'running' || ['queued', 'running', 'stop_requested', 'needs_clarification'].includes(item.automaticDelivery?.status))) {
            throw new HttpError(409, '项目已有活动运行。');
          }
          const source = store.getSourceVersion(projectId);
          if (source.revision !== revision || source.generation !== generation) throw new HttpError(409, '需求版本已变化，请刷新后重试。');
          models = roleModels();
          profile = await profileFor(profileRoot, source.source.content, workflow);
          if (reuseId) seed = await prepareSeed(project, reuseId, profile);
          if (!source.source.content?.trim()) throw new HttpError(400, '原始需求正文为空。');
          const at = now();
          const stages = workflow ? WORKFLOW_STAGES : STAGES;
          run = { id: randomUUID(), projectId, mode: 'model', workflowVersion: workflow ? 4 : 3, createdAt: at, updatedAt: at,
            sourceSnapshot: source.source, sourceRevision: revision, sourceGeneration: generation,
            specRevision: null, planRevision: null, specQuestions: [], spec: null, tasks: [], artifacts: [], events: [],
            review: null, stages: stages.map(([id, title], index) => ({ id, title, dependsOn: index ? [stages[index - 1][0]] : [], history: [] })) };
          const output = outputFor(run);
          await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
          await ordinaryDirectory(path.dirname(output));
          await mkdir(output, { mode: 0o700 });
          await ordinaryDirectory(output);
          await writeFile(path.join(output, authorityFile), JSON.stringify({ ...sourceBinding(run), subject: authority,
            ...(profile.planHash ? { planHash: profile.planHash, implementationContractHash: profile.implementationContractHash } : {}),
            ...(profile.designPlanHash ? { designPlanHash: profile.designPlanHash } : {}),
            ...(seed ? { seed: { sourceRunId: seed.sourceRunId, candidateCommit: seed.candidateCommit, sourceHash: seed.sourceHash,
              ...(seed.previousPlanHash ? { previousPlanHash: seed.previousPlanHash } : {}) } } : {}),
          }), { flag: 'wx', mode: 0o600, flush: true });
          if (closing || !sourceIsCurrent(project, run)) throw new HttpError(409, '启动请求的需求版本或工作台状态已变化。');
          describeExecutionSubject(subject);
          updateRun(run, { status: 'queued', stage: 'source', message: MESSAGES.source });
          project.runs.push(run);
          try { await store.save(project); }
          catch (error) { project.runs.splice(project.runs.indexOf(run), 1); throw error; }
        });
        const job = { runId: run.id, subject, authority, stage: 'source', controller: new AbortController(), pending: Promise.resolve() };
        jobs.set(projectId, job);
        if (closing) job.controller.abort();
        job.done = runCandidate(project, run, job, models, profile, seed);
        void job.done.catch(() => { /* The last persisted state stays available for restart reconciliation. */ });
        return run;
      } finally { admissions.delete(projectId); }
    },
    async stop(projectId, runId, subject) {
      const authority = describeExecutionSubject(subject);
      const { project, run } = store.getRun(projectId, runId);
      const job = jobs.get(projectId);
      if (!marker(run) || job?.runId !== runId || !ACTIVE.has(run.automaticDelivery.status)) {
        throw new HttpError(409, '该候选运行当前不可停止。');
      }
      if (contentRevision(authority) !== contentRevision(job.authority)) throw new HttpError(403, '仅原授权负责人可停止此候选运行。');
      job.stopRequested = true;
      await queue(job, async () => {
        if (!ACTIVE.has(run.automaticDelivery.status)) return;
        try { await publish(project, run, { status: 'stop_requested', stage: job.stage, message: MESSAGES.stopping }); }
        finally { job.controller.abort(); }
      });
      return status(project, run);
    },
    async download(project, run) {
      if (!marker(run) || run.projectId !== project.id || !sourceIsCurrent(project, run)) {
        throw new HttpError(409, '当前需求或候选来源已变化，源码交付不可用。');
      }
      const publicStatus = await status(project, run);
      if (!publicStatus.downloadAvailable) throw new HttpError(409, '此候选尚无可核验的源码包。');
      try {
        const bound = await loadBound(run);
        const bytes = await readOrdinaryFile(path.join(bound.directory, 'delivery.zip'), 8 * 1024 * 1024);
        const verified = await inspectLightweightArchive(bytes, bound.record);
        const { delivery } = publicStatus;
        if (verified.archiveHash !== delivery.sha256 || bound.record.runId !== delivery.runId
          || verified.sourceHash !== delivery.sourceHash || verified.planHash !== delivery.planHash
          || verified.binding.candidateCommit !== delivery.candidateCommit || !sourceIsCurrent(project, run)) throw new Error('Stale candidate archive');
        assertExecutionSubjectCurrent(bound.authorization.subject);
        return { bytes, filename: `source-${run.id}.zip` };
      } catch {
        throw new HttpError(409, '源码包与已验收候选无法核对。');
      }
    },
    async shutdown() {
      closing = true;
      const active = [...jobs.values()];
      for (const job of active) job.controller.abort();
      await Promise.allSettled(active.map(job => job.done));
    },
  };
}
