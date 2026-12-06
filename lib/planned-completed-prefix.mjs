import { createHash } from 'node:crypto';
import { canonicalJSON } from './verification-contract.mjs';

const id = /^[A-Za-z0-9_-]{1,128}$/u;
const hash = /^[a-f0-9]{64}$/u;
const commit = /^[a-f0-9]{40}$/u;
const digest = value => createHash('sha256').update(canonicalJSON(value)).digest('hex');
const integrationEvidenceReviewPolicies = new Set([
  '84dcd8d9b22e04f288a2f4297b36665da8fc430e2903f7af6a68e8c533e595b7',
  '8837eefbde3a573a5377a29a005de73b368666030454063d620206354cd41020',
  '9f0086c1d93541df3b5a6ee1fbe3b188feeb5437aeda5f90f92bf4066fe680f3',
]);

export function isCompatibleCompletedDependencyReview(reviewPolicy, currentReviewPolicy, workerPolicy, executorPolicy) {
  if (hash.test(currentReviewPolicy) && reviewPolicy === currentReviewPolicy) return true;
  // The retiring version used the same scoped review. Only the whole-project
  // review gained the bound independent runtime evidence.
  return integrationEvidenceReviewPolicies.has(currentReviewPolicy)
    && reviewPolicy === '3e680e0199cb3463c94fdf5dc35d0075e61bb1b17d332617a830ae90f35d0e10'
    && workerPolicy === '87f749694d9255c50a62cb4da0cff7ce194e79dff7fa336eadd7e6f0613904e7'
    && executorPolicy === '837ae9e87f81a2e30016e359a524e76ba070b4133146d7101656f60d46afdf75';
}

export function failedBeforeAnyDependencyTask(graph) {
  return graph?.status === 'failed' && graph.terminationConfirmed === true && graph.totalModelCalls === 0
    && graph.modelCalls?.length === 0 && graph.attempts?.length === 0 && graph.batches?.length === 0
    && !graph.candidateCommit && graph.tasks?.length > 1 && graph.tasks.every(task => task.status === 'pending'
      && !task.record && !task.candidateCommit && !task.attemptId && task.history?.length === 0);
}

function exact(value, keys) {
  return value && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length && keys.every(name => {
      const property = Object.getOwnPropertyDescriptor(value, name);
      return property?.enumerable && Object.hasOwn(property, 'value');
    });
}

export function orderedSerialTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length < 2 || tasks.some(task => !Array.isArray(task.dependsOn) || task.dependsOn.length > 1)) return [];
  const result = [], used = new Set();
  let previous;
  while (result.length < tasks.length) {
    const next = tasks.filter(task => !used.has(task.id) && (previous === undefined ? task.dependsOn.length === 0 : task.dependsOn[0] === previous));
    if (next.length !== 1) return [];
    result.push(next[0]); used.add(next[0].id); previous = next[0].id;
  }
  return result;
}

export function inspectCompletedPrefixDescriptor(value, tasks) {
  const order = orderedSerialTasks(tasks);
  if (!exact(value, ['executionId', 'outcomeHash', 'tasks']) || typeof value.executionId !== 'string' || !id.test(value.executionId) || !hash.test(value.outcomeHash)
    || !Array.isArray(value.tasks) || !value.tasks.length || value.tasks.length >= order.length) throw new Error('完成的任务前缀未绑定唯一原执行。');
  for (const [index, item] of value.tasks.entries()) {
    if (!exact(item, ['taskId', 'attemptId', 'baseCommit', 'candidateCommit', 'sourceHash', 'recordHash', 'manifestHash', 'reviewPolicyHash'])
      || item.taskId !== order[index].id || typeof item.attemptId !== 'string' || !id.test(item.attemptId) || ![item.baseCommit, item.candidateCommit].every(value => commit.test(value))
      || ![item.sourceHash, item.recordHash, item.manifestHash, item.reviewPolicyHash].every(value => hash.test(value))
      || index > 0 && item.baseCommit !== value.tasks[index - 1].candidateCommit) throw new Error('完成的任务前缀与当前任务或原提交链不符。');
  }
  return structuredClone(value);
}

export function completedPrefixTask(task) {
  const record = task.record;
  return { taskId: task.id, attemptId: task.attemptId, baseCommit: task.baseCommit, candidateCommit: task.candidateCommit,
    sourceHash: record.versions.at(-1).sourceHash, recordHash: digest(record), manifestHash: record.manifestHash,
    reviewPolicyHash: record.reviewPolicyHash };
}

export function originalCompletedTask(graph, item) {
  if (graph.reusedPrefix?.tasks?.some(past => past.taskId === item.taskId && past.recordHash === item.recordHash)) {
    return graph.transactionEvents?.some(event => event.type === 'historical_dependency_reused' && event.taskId === item.taskId
      && event.payload?.recordHash === item.recordHash && event.payload?.candidateCommit === item.candidateCommit
      && event.payload?.sourceAttemptId === item.attemptId && event.payload?.sourceExecutionId === graph.reusedPrefix.executionId);
  }
  const attempt = graph.attempts?.find(value => value.attemptId === item.attemptId && value.taskId === item.taskId);
  return attempt?.status === 'completed' && attempt.terminationState === 'confirmed' && attempt.candidateCommit === item.candidateCommit
    && attempt.baseCommit === item.baseCommit && attempt.sourceHash === item.sourceHash && attempt.manifestHash === item.manifestHash
    && attempt.reviewPolicyHash === item.reviewPolicyHash && typeof attempt.validationId === 'string' && graph.transactionEvents?.some(event => event.type === 'task_completed'
      && event.taskId === item.taskId && event.attemptId === item.attemptId && event.payload?.candidateCommit === item.candidateCommit
      && event.payload?.validationId === attempt.validationId);
}

// Validate only an unchanged linear prefix from one settled failure. Never
// combine accepted attempts from distinct versions or mark integration passed.
export function completedSerialPrefix(graph, tasks) {
  const order = orderedSerialTasks(tasks);
  if (graph?.status !== 'failed' || graph.terminationConfirmed !== true || graph.reworks?.length !== 0
    || graph.merges?.length !== 0 || !order.length || graph.integrationTaskId !== order.at(-1).id) return [];
  const prefix = [];
  for (const [index, item] of order.entries()) {
    const task = graph.tasks.find(value => value.id === item.id);
    if (task?.status !== 'completed') break;
    const batch = graph.batches[index], prior = prefix.at(-1)?.record;
    if (index === order.length - 1 || !task.record || !batch || batch.status !== 'completed' || batch.taskIds.length !== 1
      || batch.taskIds[0] !== item.id || batch.baseCommit !== task.baseCommit || batch.candidateCommit !== task.candidateCommit
      || task.record.baseCommit !== task.baseCommit || index === 0 && graph.seed?.sourceCommit !== task.baseCommit
      || prior && (task.baseCommit !== prior.candidateCommit || task.record.initialSource?.sourceHash !== prior.versions.at(-1).sourceHash)
      || !originalCompletedTask(graph, completedPrefixTask(task))) return [];
    prefix.push(task);
  }
  const rest = order.slice(prefix.length).map(item => graph.tasks.find(task => task.id === item.id));
  return rest[0]?.status === 'failed' && rest.slice(1).every(task => task?.status === 'pending') ? prefix : [];
}

// Callers authenticate both settled outcomes and the latest Worker grant first.
export function priorScopeAfterRedundantRetry(latest, original, authorization) {
  const descriptor = authorization?.completedPrefix;
  if (!descriptor || !latest?.reusedPrefix || digest(descriptor) !== digest(latest.reusedPrefix)
    || !Array.isArray(authorization.retrySources)) return null;
  const tasks = authorization.task.tasks;
  const expected = completedSerialPrefix(original, tasks);
  const actual = completedSerialPrefix(latest, tasks);
  if (!actual.length || descriptor.tasks.length > actual.length || actual.length >= expected.length
    || !descriptor.tasks.every((task, index) => digest(task) === digest(completedPrefixTask(expected[index])))) return null;
  const originalTarget = orderedSerialTasks(tasks)[expected.length];
  const previous = original.tasks.find(task => task.id === originalTarget?.id);
  const reference = authorization.retrySources.find(item => item.taskId === originalTarget?.id && item.reviewContinuation
    && item.sourceExecutionId === descriptor.executionId && item.candidateCommit === previous?.candidateCommit);
  const redundant = latest.tasks.find(task => task.status === 'failed');
  if (!reference || !expected.slice(descriptor.tasks.length).some(task => task.id === redundant?.id)) return null;
  return { executionId: descriptor.executionId, taskId: originalTarget.id, completedTaskIds: expected.map(task => task.id) };
}
