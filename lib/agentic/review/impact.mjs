// Score the creating change and the consumers separately. A read-only list
// need not be recalled just because another task on the same page is blocked.
const unique = items => [...new Set(items)];
const key = item => String(item).normalize('NFC').toLowerCase();
export const sameStageOwner = (a, b) => key(a) === key(b);
const overlap = (left = [], right = []) => {
  const keys = new Set(right.map(key));
  return left.filter(item => keys.has(key(item)));
};

export function stageFailureType(issue) {
  if (['environment', 'fixture', 'contract', 'business', 'integration'].includes(issue?.kind)) return issue.kind;
  const detail = [issue?.error, issue?.detail].join(' ');
  if (/\b(?:EBUSY|EACCES|EPERM|ENOSPC|EADDRINUSE|ECONNREFUSED|ENOENT)\b|sandbox|启动环境|浏览器进程/iu.test(detail)) return 'environment';
  if (/afterEach|beforeEach|after hook|fixture|清理夹具|断言脚本|缺少凭据/iu.test(detail)) return 'fixture';
  return 'business';
}

function affectedConsumers(candidates, producers, changedPaths, affectedEntities) {
  const affected = new Set(producers);
  for (let size = -1; size !== affected.size;) {
    size = affected.size;
    for (const t of candidates) {
      if (affected.has(t.id)) continue;
      if (t.dependsOn.some(dep => affected.has(dep))
        || overlap([...t.writePaths, ...(t.reads ?? [])], changedPaths).length
        || overlap([...(t.sharedEntities ?? []), ...(t.consumes ?? [])], affectedEntities).length) {
        affected.add(t.id);
        changedPaths.push(...t.writePaths);
        affectedEntities.push(...(t.sharedEntities ?? []));
      }
    }
  }
  return affected;
}

export function analyzeStageImpact({ tasks, index, issue, rows = [] }) {
  const paths = unique([...(issue.paths ?? []), ...(issue.files ?? [])]);
  const entities = issue.entities ?? [];
  const reqs = issue.requirementIds ?? [];
  const evidence = String(issue.error ?? '') + ' ' + String(issue.detail ?? '');
  const scores = tasks.filter(t => t.stageIndex <= index).map(t => {
    const changed = rows.find(row => row.id === t.id)?.touchedPaths ?? [];
    const hits = overlap(t.writePaths, paths);
    const stack = t.writePaths.filter(p => evidence.includes(p));
    const state = overlap(t.sharedEntities, entities);
    const requirements = overlap(t.requirementIds, reqs);
    const direct = (issue.taskIds ?? []).includes(t.id);
    const score = (direct ? 20 : 0) + hits.length * 8 + overlap(changed, paths).length * 4
      + stack.length * 10 + state.length * 6 + requirements.length * 4;
    return { task: t, score, reasons: unique([...hits, ...stack, ...state, ...requirements, ...(direct ? [t.id] : [])]) };
  }).sort((a, b) => b.score - a.score || b.task.stageIndex - a.task.stageIndex || a.task.id.localeCompare(b.task.id));
  const root = scores.find(s => s.task.id === issue.taskIds?.[0]) ?? scores[0];
  if (!root) throw new Error('未找到可追溯的任务。');
  const implicated = scores.filter(s => s.score > 0).map(s => s.task);
  if (!implicated.length) implicated.push(...scores.filter(s => s.task.stageIndex === index).map(s => s.task));
  const producers = unique(implicated.map(t => t.id));
  const affectedEntities = unique([...entities, ...implicated.flatMap(t => t.sharedEntities ?? [])]);
  const changedPaths = unique([...paths, ...implicated.flatMap(t => t.writePaths)]);
  const candidates = tasks.filter(t => t.stageIndex > index);
  const affected = affectedConsumers(candidates, producers, changedPaths, affectedEntities);
  const owner = rows.find(r => r.id === root.task.id)?.owner || root.task.owner;
  // An author's other changes are not necessarily consumers of the defect.
  // Seat preemption is decided against live leases after triage has finished.
  const recalled = candidates.filter(t => affected.has(t.id)).map(t => t.id);
  const kind = stageFailureType(issue);
  return {
    kind, owner, producers, recalled, related: [...affected], causeTask: root.task.id,
    proven: implicated.filter(task => overlap(task.writePaths, paths).length || issue.taskIds?.includes(task.id)
      || task.writePaths.some(p => evidence.includes(p))).map(task => task.id),
    continues: candidates.map(t => t.id).filter(id => !recalled.includes(id)),
    reasons: root.reasons.length ? root.reasons : ['没有精确命中，交由本期责任人核查'],
    writePaths: unique(implicated.flatMap(t => t.writePaths)),
    requirementIds: unique(implicated.flatMap(t => t.requirementIds)),
  };
}

const isFrozenApiContract = name => /^(?:api|http|route|endpoint|contract):/iu.test(String(name || ''));

export function stageConflict(task, other) {
  if (sameStageOwner(task.owner, other.owner)) return '执行人正在处理 ' + other.id;
  const path = [...overlap(task.writePaths, [...other.writePaths, ...(other.reads ?? [])]), ...overlap(task.reads, other.writePaths)][0];
  if (path) return '等待 ' + other.id + ' 交接 ' + path;
  const sameStage = Number.isInteger(task.stageIndex) && task.stageIndex === other.stageIndex;
  const consumeHits = [
    ...overlap(task.consumes, other.sharedEntities),
    ...overlap(task.sharedEntities, other.consumes),
  ].filter(name => !(sameStage && isFrozenApiContract(name)));
  const entity = [...overlap(task.sharedEntities, other.sharedEntities), ...consumeHits][0];
  return entity ? '共享状态 ' + entity + ' 正由 ' + other.id + ' 更新' : null;
}
