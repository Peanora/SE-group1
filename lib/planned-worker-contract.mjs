import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assertCompiledManifest, compiledManifestDefinition, compileTaskManifest, isTaskCompiledManifest, canonicalJSON } from './verification-contract.mjs';
import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { inspectPlannedTaskGraph } from './planned-task-executor.mjs';
import { plannedExecutionPolicyHash, PLANNED_EXECUTION_TIMEOUT_MS } from './planned-web-executor.mjs';
import { validateTaskWriteConflicts } from './task-write-validation.mjs';
import { describeExecutionSubject, createLocalExecutionSubject } from './team-access.mjs';
import { snapshotModelControls } from './planner.mjs';
import { CODEX_MODEL_ENDPOINT, isCodexModel } from './codex-provider.mjs';
import { inspectWorkerEvolution } from './planned-worker-evolution-binding.mjs';
import { inspectWorkerRetrySources, validTaskRepairAdvice } from './planned-retry-sources.mjs';
import { inspectCompletedPrefixDescriptor } from './planned-completed-prefix.mjs';
import { inspectCandidateRevalidation } from './planned-candidate-revalidation.mjs';
import { PLANNED_TASK_LIMIT, PLANNED_TASK_MODEL_CALL_LIMIT } from '../public/planned-task-limits.js';

const jobs = new WeakMap();
export const WORKER_AUTH_PURPOSE = 'taskflow.worker.authorization.v1';
export const WORKER_RESULT_PURPOSE = 'taskflow.worker.completed.v1';
export const WORKER_OUTCOME_PURPOSE = 'taskflow.worker.stopped.v1';
export const WORKER_CHECKPOINT_PURPOSE = 'taskflow.worker.paused-dependencies.v1';
export const WORKER_RETIREMENT_PURPOSE = 'taskflow.worker.paused-retirement.v1';
export const WORKER_RESUME_PURPOSE = 'taskflow.worker.resume-authorization.v1';
export const WORKER_ID = /^[A-Za-z0-9_-]{1,128}$/u;
export const WORKER_HASH = /^[a-f0-9]{64}$/u;
export const workerNeed = (value, code = 'invalid_worker_state') => { if (!value) throw Object.assign(new Error('Worker身份、授权、状态或证据无法完整核对。'), { code, status: 409 }); };
export const workerCopy = value => copyBrowserScenarioData(value, 32 * 1024 * 1024, { maxNodes: 250000 });
export const workerHash = value => createHash('sha256').update(canonicalJSON(workerCopy(value))).digest('hex');
export const workerFreeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(workerFreeze); Object.freeze(value); } return value; };
export function workerExact(raw, keys) {
  workerNeed(raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype && !Object.getOwnPropertySymbols(raw).length);
  const fields = Object.getOwnPropertyDescriptors(raw); workerNeed(Object.keys(fields).length === keys.length && keys.every(key => fields[key]?.enumerable && Object.hasOwn(fields[key], 'value')));
  return Object.fromEntries(keys.map(key => [key, fields[key].value]));
}
/** Only whitelisted model settings travel over anonymous stdin, never an env. */
export function normalizeWorkerModelConfig(raw) {
  workerNeed(raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype && !Object.getOwnPropertySymbols(raw).length, 'worker_model_config_revision');
  const fields = Object.getOwnPropertyDescriptors(raw), keys = Object.keys(fields);
  workerNeed(['baseUrl', 'model', 'apiKey'].every(name => Object.hasOwn(fields, name))
    && keys.every(name => ['baseUrl', 'model', 'apiKey', 'thinking', 'jsonMode', 'codexExecutable', 'reviewConfig'].includes(name) && fields[name].enumerable && Object.hasOwn(fields[name], 'value')), 'worker_model_config_revision');
  // Own undefined controls freeze absence for in-process factories, while the
  // anonymous JSON bootstrap retains the legacy three-field wire format.
  const selected = Object.fromEntries(keys.filter(name => name !== 'reviewConfig' && (!['thinking', 'jsonMode'].includes(name) || fields[name].value !== undefined)).map(name => [name, fields[name].value]));
  let value; try { value = workerCopy(selected); } catch { workerNeed(false, 'worker_model_config_revision'); }
  workerNeed(typeof value.baseUrl === 'string' && value.baseUrl.length <= 2000 && typeof value.model === 'string' && value.model.length <= 200
    && typeof value.apiKey === 'string' && value.apiKey.length <= 8192, 'worker_model_config_revision');
  workerNeed(value.codexExecutable !== undefined || value.baseUrl === CODEX_MODEL_ENDPOINT ? isCodexModel(value) : true, 'worker_model_config_revision');
  let controls; try { controls = snapshotModelControls(value, {}); } catch { workerNeed(false, 'worker_model_config_revision'); }
  let reviewConfig;
  if (fields.reviewConfig) {
    workerNeed(fields.reviewConfig.value && !Object.hasOwn(fields.reviewConfig.value, 'reviewConfig'), 'worker_model_config_revision');
    reviewConfig = normalizeWorkerModelConfig(fields.reviewConfig.value);
  }
  return workerFreeze({ baseUrl: value.baseUrl, model: value.model, apiKey: value.apiKey, ...controls,
    ...(value.codexExecutable ? { codexExecutable: value.codexExecutable } : {}), ...(reviewConfig ? { reviewConfig } : {}) });
}
export function workerModelConfigRevision(config) {
  const { apiKey, reviewConfig, ...publicSettings } = normalizeWorkerModelConfig(config);
  if (reviewConfig) { const { apiKey: reviewKey, ...publicReview } = reviewConfig; publicSettings.reviewConfig = publicReview; }
  return workerHash(publicSettings);
}

export function inspectWorkerRepair(raw) {
  const repair = workerCopy(workerExact(raw, ['sourceServiceExecutionId', 'sourceExecutionId', 'sourceReportPath', 'sourceReportHash',
    'sourceRecordHash', 'sourceCommit', 'sourceHash', 'sourceEvidenceHash', 'repairNote']));
  const parts = typeof repair.sourceReportPath === 'string' ? repair.sourceReportPath.split('/') : [];
  workerNeed(WORKER_ID.test(repair.sourceServiceExecutionId ?? '') && WORKER_ID.test(repair.sourceExecutionId ?? '')
    && parts.length >= 2 && parts.length <= 16 && parts.at(-1) === 'execution.json'
    && parts.every(part => /^[A-Za-z0-9_.-]{1,128}$/u.test(part) && part !== '.' && part !== '..' && !part.endsWith('.')),
  'worker_repair_source_invalid');
  workerNeed([repair.sourceReportHash, repair.sourceRecordHash, repair.sourceHash, repair.sourceEvidenceHash].every(value => WORKER_HASH.test(value ?? ''))
    && /^[a-f0-9]{40}$/u.test(repair.sourceCommit ?? '') && (repair.repairNote === null || typeof repair.repairNote === 'string'
      && repair.repairNote.length > 0 && repair.repairNote.length <= 2000 && repair.repairNote.trim() === repair.repairNote
      && repair.repairNote.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(repair.repairNote)), 'worker_repair_source_invalid');
  return workerFreeze(repair);
}

export function workerRepairEvidenceHash({ provenance, previousIssues, previousFailures }) {
  return workerHash({ receipts: provenance.sourceModelReceiptHashes, previousIssues, previousFailures });
}

export function inspectWorkerRetryDiagnostics(raw, tasks) {
  const rows = workerCopy(raw);
  workerNeed(Array.isArray(rows) && rows.length >= 1 && rows.length <= PLANNED_TASK_LIMIT && Array.isArray(tasks), 'worker_retry_diagnostics_invalid');
  const taskIds = new Set(tasks.map(task => task.id));
  const seen = new Set();
  const diagnostics = rows.map(row => {
    const hasAdvice = Object.hasOwn(row ?? {}, 'repairAdvice');
    const { taskId, message, repairAdvice } = workerExact(row, hasAdvice ? ['taskId', 'message', 'repairAdvice'] : ['taskId', 'message']);
    workerNeed(typeof taskId === 'string' && taskIds.has(taskId) && !seen.has(taskId) && typeof message === 'string'
      && message.length > 0 && message.length <= 500 && message.trim() === message && message.isWellFormed()
      && !/[\p{Cc}\p{Cf}]/u.test(message), 'worker_retry_diagnostics_invalid');
    seen.add(taskId);
    workerNeed(!hasAdvice || validTaskRepairAdvice(repairAdvice, true) && repairAdvice.taskId === taskId, 'worker_retry_diagnostics_invalid');
    return { taskId, message, ...(hasAdvice ? { repairAdvice } : {}) };
  });
  return workerFreeze(diagnostics);
}

function finalReviewContinuationAllowed(source, manifestHash) {
  // The Worker checks the original settled graph and its actual review receipts
  // before using this authority. It never permits attempt-zero source replay.
  return !source.replay && source.reviewContinuation?.sourceTaskManifestHash === manifestHash;
}

export function workerPolicyHash() {
  const names = ['planned-candidate-revalidation.mjs', 'planned-worker-contract.mjs', 'planned-worker-store.mjs', 'planned-worker-client.mjs', 'planned-worker-seals.mjs', 'planned-worker-interruption.mjs', 'planned-retry-sources.mjs', '../scripts/planned-worker.mjs',
    'planned-web-executor.mjs', 'planned-node-test-diagnostic.mjs', 'planned-http-owner.mjs', 'planned-task-executor.mjs', 'planned-completed-prefix.mjs', '../public/planned-task-limits.js', 'planned-task-base.mjs', 'planned-task-merge.mjs', 'planned-source.mjs', 'planned-checkpoint.mjs', 'planned-delivery.mjs', 'planned-execution-service.mjs', 'task-store.mjs', 'task-write-validation.mjs', 'verification-contract.mjs',
    'verification-task-scopes.mjs', 'verification-planning-service.mjs', 'planner.mjs', 'project-code-model.mjs', 'project-review-model.mjs', 'project-review-module-entries.mjs', 'model-request-evidence.mjs', 'model-content-guard.mjs', 'codex-provider.mjs', 'windows-sandbox.mjs', 'managed-process.mjs',
    'http-scenarios.mjs', 'browser-scenarios.mjs', 'browser-scenario-contract.mjs', 'browser-network-diagnostics.mjs', 'verification-behavior-witnesses.mjs', 'web-delivery.mjs', 'web-runtime.mjs', 'web-worker.cjs', 'web-protocol.mjs', 'project-files.mjs', 'team-access.mjs',
    'planned-worker-evolution.mjs', 'planned-worker-evolution-binding.mjs', 'planned-readonly-ledger.mjs', 'planned-local-releases.mjs', 'planned-evolution.mjs'];
  return workerHash({ executionPolicyHash: plannedExecutionPolicyHash, files: names.map(name => ({ name, hash: createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex') })) });
}

function workerExecutionMode(definition, tasks) {
  const scopes = definition.taskScopes;
  if (scopes === undefined) return 'whole';
  workerNeed(Array.isArray(scopes) && scopes.length > 0 && Array.isArray(tasks) && scopes.length === tasks.length);
  workerNeed(createHash('sha256').update(canonicalJSON(tasks)).digest('hex') === definition.taskSetHash, 'worker_task_set_changed');
  return scopes.length > 1 ? 'graph' : 'whole';
}

/** Only a begun real parent manifest can authorize an independent process. JSON is descriptive data. */
export function createApprovedWorkerJob({ manifest, task, binding, jobId = randomUUID(), executionId, proposalId, revision, contextHash, engineeringHash,
  sourceRevision, sourceGeneration, budget = { maxCalls: 3, maxReviewCalls: 3, maxConcurrency: 2 }, deadlineAt, rootIdentity, configRevision, assertCurrent, subject, repair, evolution, retryDiagnostics, retrySources, completedPrefix, candidateRevalidation, callLimit } = {}) {
  workerNeed(typeof assertCurrent === 'function'); const current = () => { const result = assertCurrent(); workerNeed(result !== false && !result?.then); assertCompiledManifest(manifest, binding); };
  current(); workerNeed(!isTaskCompiledManifest(manifest)); const definition = compiledManifestDefinition(manifest), confirmed = workerCopy(task), limits = workerExact(budget, ['maxCalls', 'maxReviewCalls', 'maxConcurrency']);
  workerNeed(WORKER_ID.test(jobId) && WORKER_ID.test(executionId ?? '') && WORKER_ID.test(proposalId ?? ''));
  for (const value of [revision, contextHash, engineeringHash, sourceRevision, rootIdentity, configRevision]) workerNeed(typeof value === 'string' && WORKER_HASH.test(value));
  const now = Date.now();
  workerNeed(Number.isSafeInteger(sourceGeneration) && sourceGeneration >= 0 && Number.isSafeInteger(deadlineAt) && deadlineAt > now && deadlineAt <= now + PLANNED_EXECUTION_TIMEOUT_MS);
  workerNeed([limits.maxCalls, limits.maxReviewCalls].every(value => Number.isInteger(value) && value >= 1 && value <= 3) && [1, 2].includes(limits.maxConcurrency));
  workerNeed(confirmed && Array.isArray(confirmed.tasks) && confirmed.tasks.length > 0 && Buffer.byteLength(JSON.stringify(confirmed)) <= 96000); validateTaskWriteConflicts(confirmed.tasks);
  // One task can have explicit approved observations without a dependency graph.
  const mode = workerExecutionMode(definition, confirmed.tasks);
  const graph = mode === 'graph' ? inspectPlannedTaskGraph(confirmed) : null;
  workerNeed(confirmed.dependencyExecution !== true || mode === 'graph', 'worker_dependency_plan_requires_task_scopes');
  const maxModelCalls = (mode === 'graph' ? confirmed.tasks.length : 1) * (limits.maxCalls + limits.maxReviewCalls);
  workerNeed(maxModelCalls <= PLANNED_TASK_MODEL_CALL_LIMIT, 'worker_model_budget_exceeded');
  workerNeed(callLimit === undefined || Number.isSafeInteger(callLimit) && callLimit > 0 && callLimit <= maxModelCalls, 'worker_model_budget_exceeded');
  const repairSource = repair === undefined ? undefined : inspectWorkerRepair(repair);
  workerNeed(!repairSource || !definition.taskScopes && repairSource.sourceServiceExecutionId !== executionId, 'worker_repair_source_invalid');
  const evolutionScope = evolution === undefined ? undefined : inspectWorkerEvolution(evolution);
  workerNeed(!evolutionScope || !definition.taskScopes && !repairSource, 'worker_evolution_scope_invalid');
  workerNeed(retryDiagnostics === undefined || mode === 'graph' && !repairSource && !evolutionScope, 'worker_retry_diagnostics_invalid');
  const diagnostics = retryDiagnostics === undefined ? undefined : inspectWorkerRetryDiagnostics(retryDiagnostics, confirmed.tasks);
  workerNeed(!diagnostics?.some(({ repairAdvice: advice }) => advice && (advice.planRevision !== binding.planRevision
    || advice.manifestHash !== manifest.manifestHash || advice.executionId === executionId)), 'worker_retry_diagnostics_invalid');
  workerNeed(retrySources === undefined || mode === 'graph' && !repairSource && !evolutionScope, 'worker_retry_sources_invalid');
  const sources = retrySources === undefined ? undefined : inspectWorkerRetrySources(retrySources, confirmed.tasks);
  workerNeed(!sources?.some(source => source.sourceExecutionId === executionId), 'worker_retry_sources_invalid');
  for (const source of sources ?? []) if (source.replay || source.reviewContinuation) {
    if (source.taskId === graph.integrationTaskId) {
      workerNeed(finalReviewContinuationAllowed(source, manifest.manifestHash), 'worker_retry_sources_invalid');
    } else {
      workerNeed((!source.replay || !diagnostics?.some(item => item.taskId === source.taskId))
        && (source.replay ?? source.reviewContinuation).sourceTaskManifestHash === compileTaskManifest({ manifest, tasks: confirmed.tasks, taskId: source.taskId }).manifestHash, 'worker_retry_sources_invalid');
    }
  }
  const prefix = completedPrefix === undefined ? undefined : inspectCompletedPrefixDescriptor(completedPrefix, confirmed.tasks);
  const revalidation = candidateRevalidation === undefined ? undefined : inspectCandidateRevalidation(candidateRevalidation, confirmed.tasks);
  workerNeed(!revalidation || mode === 'graph' && !repairSource && !evolutionScope && !sources && !diagnostics
    && revalidation.sourceExecutionId !== executionId && (!prefix || prefix.executionId === revalidation.sourceExecutionId), 'candidate_revalidation_invalid');
  if (prefix) {
    workerNeed(mode === 'graph' && !repairSource && !evolutionScope && prefix.executionId !== executionId
      && prefix.tasks.every(item => !diagnostics?.some(diagnostic => diagnostic.taskId === item.taskId)
        && item.manifestHash === compileTaskManifest({ manifest, tasks: confirmed.tasks, taskId: item.taskId }).manifestHash), 'worker_completed_prefix_invalid');
  }
  const executionSubject = workerCopy(describeExecutionSubject(subject ?? createLocalExecutionSubject()));
  const nonce = randomBytes(32).toString('hex'), normalizedBinding = workerCopy({ ...definition.binding, sourceRevision, sourceGeneration });
  const body = workerFreeze(workerCopy({ version: 1, purpose: WORKER_AUTH_PURPOSE, jobId, executionId, binding: normalizedBinding, proposalId, revision, contextHash, engineeringHash,
    task: confirmed, definition, mode, subject: executionSubject, ...(repairSource ? { repair: repairSource } : {}), ...(evolutionScope ? { evolution: evolutionScope } : {}),
    ...(diagnostics ? { retryDiagnostics: diagnostics } : {}), ...(sources ? { retrySources: sources } : {}), ...(prefix ? { completedPrefix: prefix } : {}),
    ...(revalidation ? { candidateRevalidation: revalidation } : {}),
    budget: { ...limits, maxModelCalls: Math.min(callLimit ?? maxModelCalls, revalidation?.remainingCalls ?? maxModelCalls) },
    deadlineAt, rootIdentity, configRevision, policyHash: workerPolicyHash(), dispatchNonceHash: createHash('sha256').update(nonce).digest('hex') }));
  const handle = Object.freeze({ kind: 'approved_worker_job', id: jobId }); jobs.set(handle, { body, manifest, current, nonce }); return handle;
}
export function assertApprovedWorkerJob(handle) { const proof = jobs.get(handle); workerNeed(proof, 'worker_job_capability_required'); proof.current(); workerNeed(proof.body.deadlineAt > Date.now() && proof.body.policyHash === workerPolicyHash()); return proof.body; }
export function describeApprovedWorkerJob(handle) { return workerCopy(assertApprovedWorkerJob(handle)); }
/** Trusted launcher only; never expose this material through an API or log. */
export function workerBootstrapNonce(handle) { assertApprovedWorkerJob(handle); return jobs.get(handle).nonce; }

export function inspectWorkerAuthorization(raw) {
  const value = workerCopy(raw); workerNeed(value?.version === 1 && value.purpose === WORKER_AUTH_PURPOSE && WORKER_ID.test(value.jobId ?? '') && WORKER_ID.test(value.executionId ?? '')
    && ['whole', 'graph'].includes(value.mode) && WORKER_HASH.test(value.policyHash ?? '') && value.policyHash === workerPolicyHash() && WORKER_HASH.test(value.rootIdentity ?? '')
    && WORKER_HASH.test(value.dispatchNonceHash ?? '') && Number.isSafeInteger(value.deadlineAt) && value.deadlineAt > Date.now(), 'invalid_worker_authorization');
  workerNeed(value.definition?.binding && value.definition.manifestHash && value.budget?.maxModelCalls > 0 && value.budget.maxModelCalls <= PLANNED_TASK_MODEL_CALL_LIMIT);
  workerNeed(value.mode === workerExecutionMode(value.definition, value.task?.tasks), 'invalid_worker_authorization');
  workerNeed(value.task?.dependencyExecution !== true || value.mode === 'graph',
    'worker_dependency_plan_requires_task_scopes');
  if (value.repair !== undefined) {
    const repair = inspectWorkerRepair(value.repair);
    workerNeed(!value.definition.taskScopes && repair.sourceServiceExecutionId !== value.executionId, 'worker_repair_source_invalid');
  }
  if (value.evolution !== undefined) {
    inspectWorkerEvolution(value.evolution);
    workerNeed(!value.definition.taskScopes && value.repair === undefined, 'worker_evolution_scope_invalid');
  }
  if (value.retryDiagnostics !== undefined) {
    workerNeed(value.mode === 'graph' && value.repair === undefined && value.evolution === undefined, 'worker_retry_diagnostics_invalid');
    const diagnostics = inspectWorkerRetryDiagnostics(value.retryDiagnostics, value.task?.tasks);
    workerNeed(!diagnostics.some(({ repairAdvice: advice }) => advice && (advice.planRevision !== value.binding.planRevision
      || advice.manifestHash !== value.definition.manifestHash || advice.executionId === value.executionId)), 'worker_retry_diagnostics_invalid');
  }
  if (value.retrySources !== undefined) {
    workerNeed(value.mode === 'graph' && value.repair === undefined && value.evolution === undefined, 'worker_retry_sources_invalid');
    const sources = inspectWorkerRetrySources(value.retrySources, value.task?.tasks);
    workerNeed(!sources.some(source => source.sourceExecutionId === value.executionId), 'worker_retry_sources_invalid');
    if (sources.some(source => source.replay || source.reviewContinuation)) {
      const { integrationTaskId } = inspectPlannedTaskGraph(value.task);
      workerNeed(sources.every(source => (!source.replay && !source.reviewContinuation) || (source.taskId === integrationTaskId
        ? finalReviewContinuationAllowed(source, value.definition.manifestHash)
        : !source.replay || !value.retryDiagnostics?.some(item => item.taskId === source.taskId))), 'worker_retry_sources_invalid');
    }
  }
  if (value.completedPrefix !== undefined) {
    const prefix = inspectCompletedPrefixDescriptor(value.completedPrefix, value.task.tasks);
    workerNeed(value.mode === 'graph' && value.repair === undefined && value.evolution === undefined && prefix.executionId !== value.executionId
      && prefix.tasks.every(item => !value.retryDiagnostics?.some(diagnostic => diagnostic.taskId === item.taskId)), 'worker_completed_prefix_invalid');
  }
  if (value.candidateRevalidation !== undefined) {
    const scope = inspectCandidateRevalidation(value.candidateRevalidation, value.task.tasks);
    workerNeed(value.mode === 'graph' && !value.repair && !value.evolution && !value.retrySources && !value.retryDiagnostics
      && scope.sourceExecutionId !== value.executionId && value.budget.maxModelCalls <= scope.remainingCalls
      && (!value.completedPrefix || value.completedPrefix.executionId === scope.sourceExecutionId), 'candidate_revalidation_invalid');
  }
  return workerFreeze(value);
}
