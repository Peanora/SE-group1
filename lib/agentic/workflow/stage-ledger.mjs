import { createHash, randomUUID } from 'node:crypto';
import { validateProjectFiles } from '../../runtime/project-files.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { expandedTasks, stageTaskRow } from './stage-amendments.mjs';
import { observedActivity } from './stage-capacity.mjs';

const hash = str => createHash('sha256').update(str).digest('hex');
export const stageSourceHash = files => computeSourceHash(files);
export const stageSuiteHash = suite => hash(JSON.stringify(suite ?? null));

export function storeTree(state, files) {
  const sorted = validateProjectFiles(files);
  const digest = stageSourceHash(sorted);
  if (!state.trees[digest]) {
    state.trees[digest] = sorted.map(({ path, content }) => {
      const id = hash(content);
      state.blobs[id] = content;
      return { path, id };
    });
  }
  return digest;
}

export function openTree(state, digest) {
  const entries = state.trees[digest];
  if (!Array.isArray(entries)) throw new Error('阶段检查点缺少源码树。');
  if (entries.some(({ id }) => typeof state.blobs[id] !== 'string' || hash(state.blobs[id]) !== id))
    throw new Error('阶段文件内容与保存的摘要不匹配。');
  const files = entries.map(({ path, id }) => ({ path, content: state.blobs[id] }));
  if (stageSourceHash(files) !== digest) throw new Error('阶段检查点源码摘要不匹配，拒绝恢复。');
  return files;
}

export function stageJobBase(state, ref) {
  return { ...ref, files: openTree(state, ref.digest) };
}

export function initialStageState(plan, initialFiles) {
  const state = {
    version: 1, sessionId: randomUUID(), planRevision: plan.planRevision, scheduleRevision: 0, status: 'running', events: [], sequence: 0, generation: 0,
    stable: null, candidate: null, firstError: null, leases: [], issues: [], questions: [], controls: [],
    blobs: {}, trees: {}, commits: [], intent: null, origin: plan.origin, initialDigest: '',
    stages: plan.stages.map(stage => ({
      id: stage.id, goal: stage.goal, index: stage.index, startWhen: stage.startWhen,
      contract: stage.contract, contractHash: stage.contractHash, status: 'pending', revision: 0,
      base: null, work: null, candidate: null, quick: null, qa: null, suite: null, history: [],
      problem: null, repair: null,
      tasks: plan.tasks.filter(t => t.stageIndex === stage.index).map(stageTaskRow),
    })),
  };
  state.initialDigest = storeTree(state, initialFiles);
  return state;
}

function sameVersion(a, b) {
  if (!a || !b) return !a && !b;
  return ['commit', 'digest', 'branch', 'index', 'version'].every(key => a[key] === b[key]);
}

function checkCommits(state) {
  const seen = new Set();
  for (const item of state.commits) {
    openTree(state, item.digest);
    if (!item.parents.every(id => seen.has(id))) throw new Error('候选版本的父提交不完整。');
    seen.add(item.commit);
  }
  const known = ref => !ref || state.commits.some(c => sameVersion(c, ref));
  if (!known(state.stable) || !known(state.candidate) || !known(state.initial)
    || state.initial && (state.initial.index !== -1 || state.initial.digest !== state.initialDigest))
    throw new Error('阶段初始版、稳定版或候选指针不可信。');
  return known;
}

function checkMilestone(plan, planned, stage, index, known) {
  const expected = planned.filter(t => t.stageIndex === index);
  if (stage.index !== index || stage.contractHash !== plan.stages[index].contractHash
    || stage.contract !== plan.stages[index].contract || stage.id !== plan.stages[index].id
    || stage.goal !== plan.stages[index].goal || stage.startWhen !== plan.stages[index].startWhen
    || expected.length !== stage.tasks.length || expected.some((task, pos) => {
      const row = stage.tasks[pos];
      const original = stageTaskRow(task);
      return task.id !== row.id || ['writePaths', 'requirementIds', 'dependsOn', 'startWhen', 'reads',
        'sharedEntities', 'consumes', 'title', 'acceptance', 'parentId']
        .some(key => JSON.stringify(original[key]) !== JSON.stringify(row[key]));
    }) || ![stage.work, stage.base, stage.candidate].every(known))
    throw new Error('阶段任务或提交与已确认记录不一致。');
}

function checkBranches(state, stage, known) {
  for (const row of [...stage.tasks, stage.repair].filter(Boolean)) {
    if (row.recovery) checkRecovery(state, stage, row);
    if (![row.branch, row.integrated, row.branch?.base, row.draft?.base, row.preparation?.base].every(known))
      throw new Error('工作分支或草稿引用了未知提交。');
    if (row.draft) openTree(state, row.draft.digest);
  }
  if (stage.suite && stage.suiteHash !== stageSuiteHash(stage.suite)) throw new Error('阶段独立用例已变化。');
}

function checkRecovery(state, stage, row) {
  const { leaseId, turnsSpent, previous } = row.recovery;
  const failed = state.leases.find(l => l.id === leaseId);
  if (!failed || failed.kind !== 'develop' || failed.status !== 'failed' || failed.taskId !== row.id
      || failed.stageIndex !== stage.index || failed.owner !== previous || failed.turns !== turnsSpent
      || !Number.isSafeInteger(turnsSpent) || turnsSpent < 0)
    throw new Error('纠错交接与原派单或已用轮次不一致。');
}

function acceptedVersion(stage) {
  const { candidate, suite, quick, qa } = stage;
  if (!candidate || !suite || !qa || !quick || qa.suiteHash !== stageSuiteHash(suite)) return false;
  return [qa, quick].every(r => r.status === 'passed' && r.commit === candidate.commit && r.digest === candidate.digest)
    && stage.tasks.every(row => row.status === 'integrated' && row.integrated && !row.lease);
}

function checkPromotion(state, stage, index, passed) {
  if (!acceptedVersion(stage) || stage.candidate.index !== index || index !== (passed?.index ?? -1) + 1
    || !sameVersion(stage.base, passed ?? state.initial) || !sameVersion(stage.work, stage.candidate))
    throw new Error('阶段缺少同版快检和验收凭据，或稳定版本链不连续。');
  return stage.candidate;
}

function checkPlanSource(state, plan, initialFiles) {
  if (state.version !== 1 || state.planRevision !== plan.planRevision || JSON.stringify(state.origin) !== JSON.stringify(plan.origin)
    || (plan.origin && plan.origin.digest !== state.initialDigest)
    || state.initialDigest !== stageSourceHash(initialFiles) || state.stages.length !== plan.stages.length)
    throw new Error('计划、规格或输入基线已变化，不能把旧的派单结果用于新计划。');
}

export function checkStageState(state, plan, initialFiles) {
  checkPlanSource(state, plan, initialFiles);
  const known = checkCommits(state);
  let passed = null;
  const planned = expandedTasks(plan, state.controls);
  for (const [index, stage] of state.stages.entries()) {
    checkMilestone(plan, planned, stage, index, known);
    checkBranches(state, stage, known);
    if (stage.status === 'passed') passed = checkPromotion(state, stage, index, passed);
  }
  if (!sameVersion(passed, state.stable)
    || state.candidate && !sameVersion(state.candidate, state.stages[(passed?.index ?? -1) + 1]?.candidate))
    throw new Error('阶段晋级指针与验收记录不一致。');
}

function publicRow(row) {
  const { draft, ...info } = row;
  delete info.pendingCommit;
  return { ...info, controlRevision: row.controlRevision ?? 0,
    draft: draft ? { digest: draft.digest, base: draft.base, summary: draft.summary, at: draft.at } : null };
}

export function stageProjection(state) {
  const { status, planRevision, sequence, generation, stable, candidate, firstError, questions, issues } = state;
  const stages = state.stages.map(stage => {
    const { tasks, repair, ...info } = stage;
    delete info.suite;
    return { ...info, tasks: tasks.map(publicRow), repair: repair ? publicRow(repair) : null };
  });
  const publicLeases = state.leases.map(({ id, kind, taskId, owner, stageIndex, branch, base, status, startedAt, endedAt, error }) =>
    ({ id, kind, taskId, owner, stageIndex, branch, base, status, startedAt, endedAt, error }));
  // Never put a code tree, private fixture, or a raw model response in a run
  // status/SSE payload. The checkpoint is authoritative even if SSE is lost.
  return structuredClone({ version: 1, status, planRevision, sequence, generation, stable, candidate, firstError, pauseReason: state.pauseReason,
    sessionId: state.sessionId, scopeChange: state.scopeChange, scheduleRevision: state.scheduleRevision, origin: state.origin,
    appliedCommands: state.controls.filter(c => !c.error).length, activity: observedActivity(state.events),
    stages, questions, issues, leases: publicLeases, events: state.events.slice(-100), lastCommand: state.controls.at(-1) ?? null });
}

export function summarizeStageCheck(result, candidate, suiteHash = null) {
  const status = result.ok ? 'passed' : 'failed';
  return {
    status, digest: candidate.digest, commit: candidate.commit, version: candidate.version, suiteHash,
    finishedAt: new Date().toISOString(), error: result.error ? String(result.error).slice(0, 1600) : null,
    checks: result.checks ?? [], deferred: result.deferred ?? [], evidence: result.evidence ?? null,
    ...(result.diffReview ? { diffReview: result.diffReview } : {}),
    ...(result.reproduction ? { reproduction: result.reproduction } : {}),
  };
}

export function ensureStageCompletion(state) {
  const last = state.stages.at(-1);
  if (state.scopeChange || !last || state.stable?.index !== last.index || state.stable.commit !== last.candidate?.commit
    || state.stable.digest !== last.candidate?.digest || state.candidate || state.intent
    || state.issues.some(i => i.status !== 'resolved' || i.after?.status !== 'passed')
    || state.questions.some(q => !q.answer) || state.leases.some(l => ['active', 'revoking'].includes(l.status))
    || !state.stages.every(acceptedVersion))
    throw new Error('存在未解决的问题，或候选缺少同版独立验收，禁止晋级。');
  return stageJobBase(state, state.stable);
}
