import { orderedSerialTasks } from './planned-completed-prefix.mjs';

const hash = /^[a-f0-9]{64}$/u, commit = /^[a-f0-9]{40}$/u, id = /^[A-Za-z0-9_-]{1,128}$/u;
const need = value => { if (!value) throw Object.assign(new Error('同候选复验的原失败、候选、清单或已结算授权无法核对。'), { code: 'candidate_revalidation_invalid' }); };
export function inspectCandidateRevalidation(value, tasks) {
  const keys = ['sourceExecutionId', 'outcomeHash', 'taskId', 'candidateCommit', 'recordHash', 'remainingCalls'];
  need(value && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
    && id.test(value.sourceExecutionId) && id.test(value.taskId) && commit.test(value.candidateCommit)
    && hash.test(value.outcomeHash) && hash.test(value.recordHash) && Number.isSafeInteger(value.remainingCalls) && value.remainingCalls > 0
    && orderedSerialTasks(tasks).some(task => task.id === value.taskId));
  return structuredClone(value);
}
// Structural selection only. Callers must authenticate the settled Worker outcome,
// private receipts, current original grant and Git before using this descriptor.
export function candidateRevalidationTarget(graph, tasks) {
  const order = orderedSerialTasks(tasks);
  need(order.length && graph?.status === 'failed' && graph.terminationConfirmed === true && graph.reworks?.length === 0 && graph.merges?.length === 0);
  const index = order.findIndex(item => graph.tasks.find(task => task.id === item.id)?.status !== 'completed');
  need(index >= 0 && order.slice(index + 1).every(item => graph.tasks.find(task => task.id === item.id)?.status === 'pending'));
  const target = graph.tasks.find(task => task.id === order[index].id), record = target?.record;
  need(target.status === 'failed' && record?.status === 'failed' && record.terminationConfirmed === true
    && commit.test(record.candidateCommit) && record.candidateCommit === target.candidateCommit && record.versions.at(-1)?.commit === record.candidateCommit
    && record.attemptId === target.attemptId && record.taskId === target.id && record.baseCommit === target.baseCommit
    && record.taskExecution?.taskId === target.id && record.taskExecution.integration === (target.id === graph.integrationTaskId));
  return target;
}
