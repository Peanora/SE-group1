import { createHash } from 'node:crypto';
import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { validateProjectFiles } from './project-files.mjs';
import { canonicalJSON } from './verification-contract.mjs';
import { PLANNED_TASK_LIMIT } from '../public/planned-task-limits.js';

const hashPattern = /^[a-f0-9]{64}$/u;
const requireSource = value => { if (!value) throw Object.assign(new Error('逐任务重试的参考源码、哈希或写入范围无法核对。'), { code: 'worker_retry_sources_invalid' }); };
const exact = (object, keys) => object && !Array.isArray(object) && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
export const sourceContentHash = content => createHash('sha256').update(content, 'utf8').digest('hex');
export const retryReviewEvidenceHash = ({ provenance, previousIssues }) => sourceContentHash(canonicalJSON({ receipts: provenance.sourceModelReceiptHashes, previousIssues }));

export function validTaskRepairAdvice(value, bound = false) {
  const fields = ['taskId', 'candidateCommit', 'message'];
  const review = Object.hasOwn(value ?? {}, 'reviewIssueId') || Object.hasOwn(value ?? {}, 'reviewCandidateCommit');
  const browser = Object.hasOwn(value ?? {}, 'browserCheckId') || Object.hasOwn(value ?? {}, 'browserCandidateCommit');
  if (review) fields.push('reviewIssueId', 'reviewCandidateCommit');
  if (browser) fields.push('browserCheckId', 'browserCandidateCommit');
  if (bound) fields.push('executionId', 'planRevision', 'manifestHash', 'updatedAt');
  return !(review && browser) && exact(value, fields) && typeof value.taskId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value.taskId)
    && typeof value.candidateCommit === 'string' && /^[a-f0-9]{40}$/u.test(value.candidateCommit)
    && (!review || typeof value.reviewIssueId === 'string' && /^ISSUE-[a-f0-9]{20}$/u.test(value.reviewIssueId)
      && typeof value.reviewCandidateCommit === 'string' && /^[a-f0-9]{40}$/u.test(value.reviewCandidateCommit))
    && (!browser || typeof value.browserCheckId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value.browserCheckId)
      && typeof value.browserCandidateCommit === 'string' && /^[a-f0-9]{40}$/u.test(value.browserCandidateCommit))
    && typeof value.message === 'string' && value.message.length > 0 && value.message.length <= 360 && value.message.trim() === value.message
    && value.message.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.message)
    && (!bound || typeof value.executionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value.executionId)
      && typeof value.planRevision === 'string' && hashPattern.test(value.planRevision)
      && typeof value.manifestHash === 'string' && hashPattern.test(value.manifestHash)
      && typeof value.updatedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value.updatedAt) && Number.isFinite(Date.parse(value.updatedAt)));
}

// A signed grant records what the controller intended to send. A settled graph with
// no task attempt, batch or call is required to show that the instruction was never used.
export function unconsumedReviewAdvice(graph, authorization, executionId) {
  if (graph?.status !== 'failed' || graph.terminationConfirmed !== true || graph.profileId !== 'planned-task-run-v1'
    || authorization?.mode !== 'graph' || authorization.executionId !== executionId || graph.manifestHash !== authorization.definition?.manifestHash
    || !['projectId', 'runId', 'specRevision', 'planRevision'].every(key => graph[key] === authorization.binding?.[key])
    || ![graph.tasks, graph.attempts, graph.modelCalls, graph.events, graph.transactionEvents, graph.batches].every(Array.isArray)) return [];
  function neverStarted(taskId) {
    const task = graph.tasks.find(item => item.id === taskId);
    return task?.status === 'pending' && task.record === null && task.history?.length === 0
      && !task.attemptId && !task.candidateCommit && !task.baseCommit
      && ![graph.attempts, graph.modelCalls, graph.events, graph.transactionEvents].some(rows => rows.some(row => row.taskId === taskId))
      && !graph.batches.some(batch => batch.taskIds.includes(taskId));
  }
  if (!neverStarted(graph.integrationTaskId)) return [];
  return (authorization.retryDiagnostics ?? []).flatMap(({ taskId, repairAdvice }) =>
    validTaskRepairAdvice(repairAdvice, true) && repairAdvice.reviewIssueId && repairAdvice.taskId === taskId && neverStarted(taskId)
      && repairAdvice.executionId !== executionId && repairAdvice.planRevision === graph.planRevision && repairAdvice.manifestHash === graph.manifestHash
      ? [repairAdvice] : []);
}

// Rows arrive newest first. A previously completed implementation is the preferred
// reference even when the most recent regenerated candidate for that task failed.
export function retryTaskHistory(rows, taskId) {
  const history = rows.filter(row => row.task_id === taskId && ['failed', 'completed'].includes(row.task_status));
  const candidates = history.filter(row => row.candidate_commit || row.has_earlier_candidate);
  return { history, sources: [...candidates.filter(row => row.task_status === 'completed'), ...candidates.filter(row => row.task_status === 'failed')] };
}

/** Never bypass a later task candidate or request to resurrect a previous review. */
export function retryReviewOrigin(history, previousId, inspect) {
  if (history[0]?.id !== previousId) return null;
  for (const row of history) {
    const proof = inspect(row);
    if (!proof) return null;
    if (proof.reviewed) return row;
    const record = proof.record;
    if (row.task_status !== 'failed' || row.candidate_commit || row.has_earlier_candidate || record?.status !== 'failed'
      || record.terminationConfirmed !== true || record.candidateCommit !== null || record.versions?.length !== 0
      || !Array.isArray(record.modelCalls) || !record.modelCalls.every(call => call.dispatched === false && call.requestState === 'not_dispatched'
        && call.terminationConfirmed === true && call.receiptConfirmed === false)) return null;
  }
  return null;
}

// Serialized references and replay descriptors convey no authority by themselves.
export function inspectWorkerRetrySources(raw, tasks) {
  try {
    const rows = copyBrowserScenarioData(raw, 512 * 1024);
    requireSource(Array.isArray(rows) && rows.length > 0 && rows.length <= PLANNED_TASK_LIMIT && Array.isArray(tasks));
    const seen = new Set();
    for (const row of rows) {
      const hasReplay = Object.hasOwn(row ?? {}, 'replay');
      const continuation = Object.hasOwn(row ?? {}, 'reviewContinuation');
      requireSource(!(hasReplay && continuation) && exact(row, ['taskId', 'sourceExecutionId', 'candidateCommit', 'files', ...(hasReplay ? ['replay'] : []),
        ...(continuation ? ['reviewContinuation'] : [])]) && !seen.has(row.taskId));
      seen.add(row.taskId);
      const task = tasks.find(task => task.id === row.taskId);
      requireSource(task && typeof row.sourceExecutionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(row.sourceExecutionId)
        && typeof row.candidateCommit === 'string' && /^[a-f0-9]{40}$/u.test(row.candidateCommit)
        && Array.isArray(row.files) && row.files.length > 0);
      const writable = new Set(task.writePaths ?? task.suggestedFiles);
      if (hasReplay || continuation) {
        const hashes = ['baseSourceHash', 'sourceHash', 'shellHash', 'sourceReportHash', 'sourceTaskManifestHash', ...(continuation ? ['sourceEvidenceHash'] : [])];
        const evidence = row.replay ?? row.reviewContinuation;
        requireSource(exact(evidence, [...hashes, 'sourceReportPath']) && hashes.every(key => typeof evidence[key] === 'string' && hashPattern.test(evidence[key]))
          && evidence.baseSourceHash !== evidence.sourceHash && typeof evidence.sourceReportPath === 'string');
        const parts = evidence.sourceReportPath.split('/');
        requireSource(parts.length === 6 && parts[0] === 'workers' && parts[1] === 'jobs' && parts[2] === row.sourceExecutionId
          && /^task-run-[A-Za-z0-9_-]{1,64}$/u.test(parts[3]) && /^planned-web-[A-Za-z0-9_-]{1,64}$/u.test(parts[4]) && parts[5] === 'execution.json');
        Object.freeze(evidence);
      }
      validateProjectFiles(row.files);
      for (const file of row.files) {
        requireSource(exact(file, ['path', 'baseHash', 'contentHash', 'content']) && writable.has(file.path)
          && (file.baseHash === null || typeof file.baseHash === 'string' && hashPattern.test(file.baseHash))
          && sourceContentHash(file.content) === file.contentHash && file.baseHash !== file.contentHash);
        Object.freeze(file);
      }
      Object.freeze(row.files);
      Object.freeze(row);
    }
    return Object.freeze(rows);
  } catch { requireSource(false); }
}
