import { stageConflict } from '../review/impact.mjs';

// Use the same ownership, file/state conflicts, priorities and seat limit as
// the live dispatcher. A shared entry point alone does not exclude a branch.
export function dispatchOrder(a, b) {
  return a.priority - b.priority || Number(b.cpm?.isCritical ?? false) - Number(a.cpm?.isCritical ?? false);
}

function batches(members, slots) {
  const pending = new Map(members.map(t => [t.id, t]));
  const waves = [];
  while (pending.size) {
    const ready = [...pending.values()].filter(t => !t.dependsOn.some(id => pending.has(id))).sort(dispatchOrder);
    const batch = [];
    for (const task of ready) {
      if (batch.length >= slots) break;
      if (!batch.some(other => stageConflict(task, other))) batch.push(task);
    }
    if (!batch.length) throw new Error('阶段依赖无法形成可派发批次。');
    waves.push(batch);
    for (const task of batch) pending.delete(task.id);
  }
  return waves;
}

export function blocksOverlap(stage, policy) {
  return stage.index === 0 || stage.startWhen === 'verified' || (stage.index === 1 && !policy.allowMvpOverlap);
}

function previewTasks(stage, members, policy) {
  if (blocksOverlap(stage, policy)) return [];
  // A quick card that consumes a strict one must also wait, transitively.
  const waiting = new Set(members.filter(t => t.startWhen === 'verified').map(t => t.id));
  for (let size = -1; size !== waiting.size;) {
    size = waiting.size;
    for (const task of members) if (task.dependsOn.some(id => waiting.has(id))) waiting.add(task.id);
  }
  return members.filter(t => !waiting.has(t.id)).map(t => t.id);
}

export function stageCapacity(stages, tasks, policy) {
  const parallelEligibleGroups = [], layerBreakdown = [], overlapTaskIds = [];
  for (const stage of stages) {
    const members = tasks.filter(t => t.stageIndex === stage.index);
    if (stage.reuseBase) continue;
    overlapTaskIds.push(...previewTasks(stage, members, policy));
    for (const wave of batches(members, policy.maxDevelopers)) {
      const taskIds = wave.map(t => t.id);
      const layer = layerBreakdown.length;
      const concurrent = wave.length > 1;
      layerBreakdown.push({ layer, stage: stage.id, taskIds, parallelTaskIds: concurrent ? taskIds : [],
        serialTaskIds: concurrent ? [] : taskIds });
      if (concurrent) parallelEligibleGroups.push({ layer, stage: stage.id, taskIds, serialRemainderIds: [],
        writePathSets: Object.fromEntries(wave.map(t => [t.id, t.writePaths])) });
    }
  }
  const parallelTaskCount = parallelEligibleGroups.reduce((sum, g) => sum + g.taskIds.length, 0);
  const maxSuggestedConcurrency = Math.max(1, ...parallelEligibleGroups.map(g => g.taskIds.length));
  const preview = overlapTaskIds.length
    ? '可与上期独立验收重叠的任务 ' + overlapTaskIds.join('、')
    : '未安排跨期交叠，阶段启动条件或依赖要求等待验收';
  return {
    eligible: parallelTaskCount > 0, executionMode: 'layered', totalTasks: tasks.length, parallelTaskCount,
    maxSuggestedConcurrency, parallelRatio: Number((parallelTaskCount / tasks.length).toFixed(2)),
    taskRolesById: Object.fromEntries(tasks.map(t => [t.id, t.taskRole])),
    parallelEligibleGroups, layerBreakdown, overlapTaskIds, warnings: [],
    summary: '主管预计同阶段可并行 ' + parallelTaskCount + '/' + tasks.length + ' 项，最多 ' +
      maxSuggestedConcurrency + ' 人。' + preview + '。实际以派单记录为准。',
  };
}

export function needsOverlapReview(plan, options) {
  const { policy, spec, previousTaskPlan, seed, preparationMode } = options;
  if (preparationMode === 'efficient' && policy.allowOverlapReview !== true) return false;
  if (policy.failFast || policy.stages?.length || policy.startWhen === 'verified' || seed || previousTaskPlan) return false;
  return !plan.parallelPlan.overlapTaskIds.length &&
    spec.requirements.length >= 3 && plan.tasks.length >= 3;
}

// Count simultaneous dispatches, not hypothetical workers or model tokens.
export function dispatchActivity(active) {
  const leases = [...active.values()].map(f => f.lease).filter(l => l.status === 'active');
  const coding = leases.filter(l => l.kind === 'develop');
  const qa = leases.find(l => l.kind === 'verify');
  const overlapping = qa && coding.some(l => l.stageIndex === qa.stageIndex + 1);
  return { developerLeases: coding.length, ...(overlapping ? { concurrentQa: qa.base.version } : {}) };
}

export function observedActivity(events) {
  let peak = 0, corrections = 0, reassignments = 0, recorded = false;
  const concurrentQa = new Set();
  for (const e of events) {
    if (e.type === 'dispatched' && Number.isInteger(e.developerLeases)) {
      recorded = true;
      peak = Math.max(peak, e.developerLeases);
      if (e.concurrentQa) concurrentQa.add(e.concurrentQa);
    }
    if (e.type === 'reply_correction') corrections++;
    if (e.type === 'supervisor_reassign') reassignments++;
  }
  return recorded ? { peak, concurrentQa: [...concurrentQa], corrections, reassignments } : null;
}
