import { planChangeImpact } from '../../core/stage-impact.mjs';
import { STAGE_LIMITS } from '../../core/stage-policy.mjs';

// Keep the approved plan immutable. Each additional card is a narrower,
// ordered handoff which inherits its parent's requirements and write grant.
export function expandedTasks(plan, controls) {
  const tasks = plan.tasks.slice();
  for (const cmd of controls) {
    if (cmd.error || cmd.kind !== 'insert') continue;
    const index = tasks.findIndex(t => t.id === cmd.taskId);
    const parent = tasks[index];
    if (!parent || parent.parentId || !parent.writePaths.includes(cmd.path) || tasks.length >= STAGE_LIMITS.tasks
      || !cmd.addedId || tasks.some(t => t.id === cmd.addedId || t.title === cmd.title))
      throw new Error('追加任务超出原卡权限、标题重复或任务数量超限。');
    const child = {
      ...parent, id: cmd.addedId, parentId: parent.id, title: cmd.title, description: cmd.note,
      owner: cmd.owner || parent.owner, priority: cmd.priority ?? parent.priority,
      writePaths: [cmd.path], suggestedFiles: [cmd.path], outputs: [cmd.path],
      reads: (parent.reads ?? []).filter(path => !parent.writePaths.includes(path) || path === cmd.path),
      acceptance: [cmd.note, ...parent.acceptance], dependsOn: [...parent.dependsOn],
    };
    tasks.splice(index, 1, child, { ...parent, dependsOn: [...parent.dependsOn, child.id] });
  }
  return tasks;
}

export function stageTaskRow(t) {
  return {
    id: t.id, title: t.title, owner: t.owner, priority: t.priority, startWhen: t.startWhen, dependsOn: t.dependsOn,
    requirementIds: t.requirementIds, writePaths: t.writePaths, reads: t.reads ?? [], sharedEntities: t.sharedEntities ?? [],
    consumes: t.consumes ?? [], acceptance: t.acceptance, status: 'pending', attempts: 0, parentId: t.parentId,
    reason: '等待阶段开启', lease: null, draft: null, branch: null, touchedPaths: [], note: '',
  };
}

export function insertCard(session, stage, row, cmd) {
  const { state, plan } = session;
  if (!row || row.status !== 'pending' || row.attempts || row.blocker || row.parentId
    || !['pending', 'developing', 'preparing'].includes(stage.status)) throw new Error('只能在尚未派发的原任务之前追加工作。');
  cmd.addedId = 'EXTRA-' + (state.controls.length + 1);
  const tasks = expandedTasks(plan, [...state.controls, cmd]);
  const addition = tasks.find(t => t.id === cmd.addedId);
  const parent = tasks.find(t => t.id === row.id);
  const card = stageTaskRow(addition);
  card.reason = '在 ' + row.id + ' 前交接 ' + cmd.path;
  row.dependsOn = parent.dependsOn;
  row.reason = '等待新增前置任务 ' + card.id;
  stage.tasks.splice(stage.tasks.indexOf(row), 0, card);
  state.scheduleRevision++;
}

export function splitInterruptedCard(session, stage, row, { splitPath, title, owner, note }) {
  const { state, plan } = session;
  if (!row || row.parentId || row.blocker || !row.writePaths.includes(splitPath) || row.writePaths.length < 2) {
    return null;
  }
  const cmd = {
    id: 'SUP-SPLIT-' + (state.controls.length + 1),
    planRevision: state.planRevision,
    kind: 'insert',
    taskId: row.id,
    path: splitPath,
    title,
    owner: owner || row.owner,
    priority: 1,
    note: note || ('主管动态拆卡：先完成 ' + splitPath),
    addedId: 'SPLIT-' + (state.controls.length + 1),
    at: new Date().toISOString(),
  };
  let tasks;
  try {
    tasks = expandedTasks(plan, [...state.controls, cmd]);
  } catch {
    return null;
  }
  const addition = tasks.find(t => t.id === cmd.addedId);
  const parent = tasks.find(t => t.id === row.id);
  if (!addition || !parent) return null;
  state.controls.push(cmd);
  const card = stageTaskRow(addition);
  card.reason = '主管动态拆卡，先完成 ' + splitPath;
  card.note = cmd.note;
  row.dependsOn = parent.dependsOn;
  row.reason = '等待主管拆出的前置子卡 ' + card.id;
  stage.tasks.splice(stage.tasks.indexOf(row), 0, card);
  state.scheduleRevision++;
  return card;
}

export function requestScopeChange(session, cmd) {
  const { state } = session;
  if (state.scopeChange) throw new Error('已有待处理的范围变更。');
  const impact = planChangeImpact(state.stages, cmd.taskId);
  const change = { ...impact, id: cmd.id, note: cmd.note, at: new Date().toISOString() };
  state.scopeChange = change;
  state.scheduleRevision++;
  // Do not let a new instruction rewrite historical verification or bill
  // another request on the original approval. Unrelated work may finish.
  for (const stage of state.stages) {
    if (stage.index >= change.stageIndex) stage.requiresRecheck = true;
    for (const row of stage.tasks) if (change.affected.includes(row.id)) row.requiresRecheck = true;
  }
  for (const flight of session.active.values()) {
    if (flight.row && !flight.task?.id?.startsWith('FIX-') && !change.affected.includes(flight.row.id)) continue;
    if (flight.row) session.revoke(flight.row, 'revision', '范围变更，先保存草稿');
    else {
      flight.revoked = 'revision';
      flight.lease.status = 'revoking';
      flight.lease.revokedFor = 'revision';
      flight.controller.abort(new Error('范围变更，验收结果仅留历史'));
    }
  }
}

export function withdrawScopeChange(state, cmd) {
  if (!state.scopeChange || state.scopeChange.id !== cmd.changeId) throw new Error('变更请求已过期。');
  delete state.scopeChange;
  state.scheduleRevision++;
  for (const stage of state.stages) {
    delete stage.requiresRecheck;
    for (const row of stage.tasks) delete row.requiresRecheck;
  }
}
