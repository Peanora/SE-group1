// Pure and shared between the local controller and the confirmation UI.
// Follow declared consumers and shared state even when filenames differ.
const key = s => String(s).normalize('NFC').toLowerCase();

function impactReason(consumer, changed, paths, entities, requirements) {
const dep = consumer.dependsOn.find(p => changed.has(p));
const path = [...consumer.writePaths, ...(consumer.reads ?? [])].find(p => paths.has(key(p)));
const field = [...(consumer.sharedEntities ?? []), ...(consumer.consumes ?? [])].find(s => entities.has(key(s)));
const req = (consumer.requirementIds ?? []).find(r => requirements.has(r));
  if (dep) return '依赖 ' + dep;
  if (path) return '读写 ' + path;
  if (field) return '共享状态 ' + field;
  return req ? '同一需求 ' + req : null;
}

export function planChangeImpact(stages, taskId) {
  const work = stages.flatMap(stage => stage.tasks.map(row => ({ ...row, index: stage.index })));
  const primary = work.find(t => t.id === taskId);
  if (!primary) throw new Error('所选任务不存在。');
  const changed = new Set([taskId]);
  const paths = new Set();
  const entities = new Set();
  const requirements = new Set(primary.requirementIds ?? []);
  const reasons = [{ taskId, reason: '指定修改' }];
  for (const id of changed) {
    const root = work.find(t => t.id === id);
    for (const value of root.writePaths) paths.add(key(value));
    for (const value of root.sharedEntities ?? []) entities.add(key(value));
    for (const consumer of work) {
      if (consumer.index < primary.index || changed.has(consumer.id)) continue;
      const reason = impactReason(consumer, changed, paths, entities, requirements);
      if (!reason) continue;
      changed.add(consumer.id);
      reasons.push({ taskId: consumer.id, reason });
    }
  }
  const base = stages.filter(s => s.index < primary.index && s.status === 'passed').at(-1)?.candidate ?? null;
  return {
    taskId, stageIndex: primary.index, affected: [...changed], reasons, base,
    unaffected: work.filter(t => !changed.has(t.id)).map(t => t.id),
    recheck: stages.filter(s => s.index >= primary.index).map(s => s.id),
  };
}
