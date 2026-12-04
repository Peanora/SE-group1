import { createHash } from 'node:crypto';
import { canonicalJSON } from './verification-contract.mjs';

const id = /^[A-Za-z0-9_-]{1,128}$/u;
const hash = /^[a-f0-9]{64}$/u;
const commit = /^[a-f0-9]{40}$/u;
const digest = value => createHash('sha256').update(canonicalJSON(value)).digest('hex');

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
