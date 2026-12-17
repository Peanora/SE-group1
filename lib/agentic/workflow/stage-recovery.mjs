import { analyzeStageImpact, sameStageOwner } from '../review/impact.mjs';
import { stageOwner, stagePriority, stageText } from '../../core/stage-policy.mjs';
import { computeWorkerDelta } from '../coder/parallel-layer.mjs';
import { openTree, storeTree } from './stage-ledger.mjs';
import { insertCard, requestScopeChange, withdrawScopeChange } from './stage-amendments.mjs';

export function preserveStageDraft(state, row, task, base, result) {
  if (!result?.files) return;
  const delta = computeWorkerDelta(openTree(state, base.digest), result.files);
  if (!delta.touchedPaths.length || delta.touchedPaths.some(p => !task.writePaths.includes(p))) return;
  row.draft = {
    digest: storeTree(state, result.files), base, summary: String(result.summary || result.error || row.reason).slice(0, 1000),
    changed: delta.touchedPaths, at: new Date().toISOString(),
  };
}

export function stageRepairTask(issue, stage) {
  const { impact } = issue;
  return {
    id: 'FIX-' + issue.id, stageIndex: stage.index, title: '修复 ' + issue.version + ' 的失败项',
    description: '仅修复记录的缺陷，保持已约定接口和所有已通过行为。不得删除测试、削弱检查或添加下一阶段功能。',
    owner: impact.owner, priority: 1, requirementIds: impact.requirementIds, taskRole: 'integration',
    dependsOn: [], startWhen: 'verified', writePaths: impact.writePaths, reads: [], sharedEntities: [],
    acceptance: ['同一反例不再发生，相关回归和原始检查均通过'], inputs: [stage.contract], outputs: impact.writePaths,
  };
}

function rowForFix(task, issue) {
  return {
    id: task.id, title: task.title, owner: task.owner, priority: 1, startWhen: 'verified', attempts: 0, dependsOn: [],
    status: 'pending', writePaths: task.writePaths, requirementIds: task.requirementIds, lease: null,
    reason: '等待相关执行人保存草稿并退出', note: issue.error, touchedPaths: [], draft: null, branch: null,
  };
}

export async function handleStageDefect(session, stage, result, kind) {
  const { state, record, policy } = session;
  const candidate = stage.candidate;
  const rows = state.stages.flatMap(s => s.tasks);
  const issueData = { ...result.issue, error: result.error || '阶段检查未通过' };
  const impact = analyzeStageImpact({ tasks: session.taskList(), index: stage.index, issue: issueData, rows });
  const before = kind === 'quick' ? stage.quick : stage.qa;
  const issue = {
    id: 'D' + (state.issues.length + 1), stageIndex: stage.index, version: candidate.version,
    commit: candidate.commit, digest: candidate.digest, kind, error: String(issueData.error).slice(0, 2000),
    status: 'open', impact, before, after: null, createdAt: new Date().toISOString(), comments: [],
  };
  stage.history.push({ candidate, quick: stage.quick, qa: stage.qa, issueId: issue.id });
  stage.problem = issue.id;
  stage.status = 'rejected';
  state.issues.push(issue);
  state.candidate = null;
  if (!policy.failFast && session.io.triage && ['business', 'integration'].includes(impact.kind) && impact.producers.length > 1) {
    stage.status = 'assessing';
    issue.status = 'assessing';
    await record('diagnosis', '冻结失败版本，主管核对多个可能的责任模块', { issueId: issue.id, version: issue.version });
    await session.start(stage, 'triage');
    return;
  }
  await assignStageDefect(session, stage, issue, null);
}

// Check the actual lease after diagnosis. The repairer might have finished
// an independent task, or the task might already have changed hands.
function yieldRepairSeat(session, stage, impact) {
  const busy = [...session.active.values()].find(({ lease }) => lease.kind === 'develop'
    && lease.status === 'active' && lease.stageIndex === stage.index + 1 && sameStageOwner(lease.owner, impact.owner));
  if (!busy || impact.recalled.includes(busy.lease.taskId)) return;
  impact.recalled.push(busy.lease.taskId);
  impact.continues = impact.continues.filter(id => id !== busy.lease.taskId);
}

export function holdStageConsumers(session, stage, issue) {
  const next = session.state.stages[stage.index + 1];
  if (!next?.base && next?.status !== 'preparing') return;
  for (const row of next.tasks) {
    if (!issue.impact.recalled.includes(row.id)) continue;
    if (!row.blocker && ['question', 'held', 'integrated', 'ready'].includes(row.status)) row.resumeStatus = row.status;
    row.blocker = issue.id;
    row.reason = '等待 ' + issue.id + ' 修复和独立复验';
    if (row.lease) session.revoke(row, 'recall', row.reason);
    else {
      if (row.branch && ['integrated', 'ready'].includes(row.status))
        row.draft = { digest: row.branch.digest, base: row.branch.base, summary: row.summary, at: issue.createdAt };
      row.status = 'held';
    }
  }
}

export async function assignStageDefect(session, stage, issue, advice) {
  const { state, record, policy } = session;
  if (advice) {
    const plan = { tasks: session.taskList() };
    const original = issue.impact;
    const selected = new Set([...advice.taskIds, ...(original.proven ?? [])]);
    if (![...selected].every(id => original.producers.includes(id))) throw new Error('主管建议超出缺陷影响范围。');
    const rows = state.stages.flatMap(s => s.tasks);
    const focused = analyzeStageImpact({ tasks: plan.tasks.filter(t => selected.has(t.id) || t.stageIndex > stage.index),
      index: stage.index, rows, issue: { kind: advice.kind, taskIds: [...selected], error: issue.error } });
    const primary = rows.find(r => r.id === advice.taskIds[0]);
    const writePaths = plan.tasks.filter(t => selected.has(t.id)).flatMap(t => t.writePaths);
    issue.impact = { ...focused, kind: advice.kind, owner: primary.owner, producers: [...selected],
      reasons: [advice.reason, ...focused.reasons], writePaths: [...new Set(writePaths)] };
    issue.recommendation = advice;
  }
  const impact = issue.impact;
  const requiresReview = ['environment', 'fixture', 'contract'].includes(impact.kind);
  const repeated = state.issues.filter(i => i.stageIndex === stage.index && i.error === issue.error).length > 1;
  const stalled = repeated || stage.revision >= 2;
  // The defect checkpoint must already contain the decision. A crash before
  // the recall notice must not discard an unambiguous repair assignment.
  if (!policy.failFast && !requiresReview && !stalled) {
    yieldRepairSeat(session, stage, impact);
    stage.repair = { ...rowForFix(stageRepairTask(issue, stage), issue), recallPending: true };
    stage.status = 'repairing';
    issue.status = 'assigned';
  }
  holdStageConsumers(session, stage, issue);
  await record('defect', issue.error, { issueId: issue.id, version: issue.version, owner: impact.owner, ...impact });
  if (policy.failFast) throw new Error(issue.error);
  if (requiresReview) {
    // Never "repair" business rules in order to satisfy a broken fixture.
    stage.status = 'blocked';
    issue.status = 'needs_review';
    stage.reviewReason = '需独立核查 ' + issue.id + ' 的' + ({ environment: '运行环境', fixture: '测试夹具', contract: '接口约定' })[impact.kind];
    await record('review_needed', stage.reviewReason, { issueId: issue.id });
    return;
  }
  if (stalled) {
    issue.status = 'needs_review';
    stage.status = 'blocked';
    stage.reviewReason = '同类故障反复出现，已保留反例和上次修复，等待新的处理意见。';
    await record('repair_stalled', stage.reviewReason, { issueId: issue.id });
    return;
  }
  await announceRecall(session, stage, issue);
}

async function announceRecall(session, stage, issue) {
  const { impact } = issue;
  delete stage.repair.recallPending;
  session.io.onDecision?.({
    id: 'D-RECALL-' + (session.state.sequence + 1),
    topic: `${issue.version} 缺陷精准召回（${issue.id}）`,
    ruling: `召回 ${impact.owner} 修复（影响 ${impact.recalled.join('、') || '无下游暂停'}；继续并行 ${impact.continues.join('、') || '无'}）`,
    rationale: impact.reasons?.[0] || issue.error,
    owner: '项目主管',
    relatedReqIds: impact.requirementIds ?? [],
  });
  await session.record('recall', '召回 ' + impact.owner + '，仅修复 ' + issue.version + '，其他无关工作继续', {
    owner: impact.owner, paused: impact.recalled, continued: impact.continues, issueId: issue.id, reasons: impact.reasons,
  });
}

function matchesFailure(stage, issue) {
  const check = issue.kind === 'quick' ? stage.quick : stage.qa;
  return ['quick', 'verify'].includes(issue.kind) && check?.status === 'failed' && issue.before?.status === 'failed'
    && ['commit', 'digest', 'version'].every(k => stage.candidate?.[k] === issue[k]
      && check[k] === issue[k] && issue.before[k] === issue[k])
    && (issue.kind === 'quick' || check.suiteHash === stage.suiteHash && check.suiteHash === issue.before.suiteHash);
}

function matchesAssignment(state, stage, issue) {
  const { impact } = issue;
  const event = state.events.at(-1);
  const row = stage.repair;
  const sources = state.stages.slice(0, stage.index + 1).flatMap(s => s.tasks).filter(t => impact.producers.includes(t.id));
  const allowed = new Set(sources.flatMap(t => t.writePaths));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return event?.type === 'defect' && event.issueId === issue.id && event.kind === impact.kind
    && row.id === 'FIX-' + issue.id && row.owner === impact.owner && row.owner === event.owner
    && row.status === 'pending' && !row.lease && row.attempts === 0
    && ['writePaths', 'requirementIds'].every(k => same(row[k], impact[k]) && same(row[k], event[k]))
    && allowed.size > 0 && row.writePaths.length === allowed.size && row.writePaths.every(p => allowed.has(p));
}

// Only replay the missing notice. Unknown in-flight calls still require
// reconciliation before the scheduler may launch a worker.
export async function restoreRecallNotice(session) {
  const { state, policy } = session;
  for (const stage of state.stages) {
    if (!stage.repair?.recallPending) continue;
    const issue = state.issues.find(i => i.id === stage.problem);
    if (policy.failFast || stage.status !== 'repairing' || issue?.status !== 'assigned' || issue.stageIndex !== stage.index
        || !['business', 'integration'].includes(issue.impact.kind) || !matchesFailure(stage, issue)
        || !matchesAssignment(state, stage, issue))
      throw new Error('修复派单与已保存的缺陷或写入范围不一致，停止恢复。');
    await announceRecall(session, stage, issue);
  }
}

function releaseConsumers(next, stage, issue) {
  if (next) for (const row of next.tasks) {
    if (row.blocker !== issue.id) continue;
    if (row.lease) throw new Error('旧派单尚未交回，不能接回修复基线。');
    row.blocker = null;
    const keptBranch = ['ready', 'integrated'].includes(row.resumeStatus);
    row.status = keptBranch && next.base?.commit !== stage.candidate.commit ? 'pending' : row.resumeStatus ?? 'pending';
    if (row.status === 'pending') {
      delete row.integrated;
      delete row.mergeOrder;
    }
    delete row.resumeStatus;
    row.reason = row.status === 'pending' ? '缺陷复验通过，接回原工作' : '已复验，仍需处理原先的暂停或提问';
    row.note = '已修复 ' + issue.id + '。从新基线继续，复查旧稿对该约定的依赖。' + (row.note ?? '');
  }
}

export async function closeStageDefects(session, stage) {
  const { state, record } = session;
  const next = state.stages[stage.index + 1];
  const issues = state.issues.filter(i => i.stageIndex === stage.index);
  for (const issue of issues) {
    if (issue.status === 'resolved') continue;
    const after = issue.kind === 'quick' ? stage.quick : stage.qa;
    if (after.status !== 'passed' || (issue.before.suiteHash && issue.before.suiteHash !== after.suiteHash))
      throw new Error('原反例缺少同一套用例的复验记录。');
    issue.after = after;
    issue.status = 'resolved';
    issue.resolvedAt = new Date().toISOString();
    await record('reverified', '原失败项已在 ' + stage.candidate.version + ' 复验通过', {
      issueId: issue.id, from: issue.commit, to: stage.candidate.commit,
    });
  }
  // Keep the hold in every reverified snapshot. The next durable event,
  // stage_passed, publishes the new parent and the releases together. On
  // replay this also releases issues whose reverified event already exists.
  for (const issue of issues) releaseConsumers(next, stage, issue);
  stage.problem = null;
  delete stage.reviewReason;
}

export function validateStageCommand(command) {
  const id = stageText(command?.id, '指令编号', 80);
  const revision = stageText(command.planRevision, '计划版本', 96);
  const kind = command.kind;
  if (!['assign', 'hold', 'resume', 'answer', 'feedback', 'retry_check', 'insert', 'scope', 'withdraw_change'].includes(kind))
    throw new Error('未识别的主管指令。');
  const taskRevision = command.expectedTaskRevision ?? 0;
  if (!Number.isSafeInteger(taskRevision) || taskRevision < 0) throw new Error('任务调整版本无效。');
  return {
    id, planRevision: revision, kind,
    sessionId: stageText(command.sessionId, '调度轮次', 80, true),
    taskId: stageText(command.taskId, '任务编号', 64, true),
    issueId: stageText(command.issueId, '失败项', 64, true),
    questionId: stageText(command.questionId, '问题编号', 64, true),
    owner: stageOwner(command.owner, true),
    priority: command.priority == null ? null : stagePriority(command.priority),
    note: stageText(command.note, '交接说明', 1200, !['answer', 'feedback', 'retry_check', 'insert', 'scope'].includes(kind)),
    changeId: stageText(command.changeId, '变更编号', 80, kind !== 'withdraw_change'),
    title: stageText(command.title, '追加任务', 180, kind !== 'insert'),
    path: stageText(command.path, '追加任务可写文件', 220, kind !== 'insert'),
    expectedRevision: Number.isSafeInteger(command.expectedRevision) ? command.expectedRevision : null,
    expectedTaskRevision: taskRevision,
    expectedLease: stageText(command.expectedLease, '执行编号', 96, true),
    expectedAttempt: Number.isSafeInteger(command.expectedAttempt) ? command.expectedAttempt : null,
  };
}

function checkCommandPlan(state, cmd) {
  if (cmd.planRevision !== state.planRevision) throw new Error('指令引用了旧计划。');
  if (cmd.sessionId && state.sessionId !== cmd.sessionId) throw new Error('指令属于另一轮调度。');
  if ((cmd.expectedRevision != null || ['scope', 'insert', 'withdraw_change'].includes(cmd.kind))
    && cmd.expectedRevision !== state.scheduleRevision) throw new Error('任务编排已变化，请刷新。');
  if (state.scopeChange && cmd.kind !== 'withdraw_change') throw new Error('请先处理待确认的需求变更。');
}

function commandTarget(state, cmd) {
  const issue = state.issues.find(i => i.id === cmd.issueId && i.status !== 'resolved');
  const question = state.questions.find(q => q.id === cmd.questionId && !q.answer);
  const taskId = cmd.kind === 'answer' ? question?.taskId : cmd.taskId;
  const stage = state.stages.find(s => s.tasks.some(t => t.id === taskId) || s.repair?.id === taskId && taskId)
    ?? (issue ? state.stages[issue.stageIndex] : null);
  if (!stage || ['passed', 'checking', 'testing'].includes(stage.status)) throw new Error('操作目标已变更或已冻结。');
  const row = stage.tasks.find(t => t.id === taskId) || (stage.repair?.id === taskId ? stage.repair : null);
  const before = row ? { owner: row.owner, priority: row.priority, status: row.status } : null;
  return { taskId, stage, row, before, question, issue };
}

function respondToIssue(session, cmd, stage, issue) {
  const { state } = session;
  if (!issue || stage.problem !== issue.id || stage.index !== issue.stageIndex) throw new Error('该缺陷已过期。');
  if (stage.status === 'blocked') {
    if (cmd.kind === 'retry_check') {
      stage.status = issue.kind === 'quick' ? 'frozen' : 'checked';
      state.candidate = stage.candidate;
      issue.status = 'rechecking';
      stage.repair = null;
    } else {
      if (['fixture', 'environment', 'contract'].includes(issue.impact.kind)) throw new Error('请先核查独立检查环境，不能将此问题改派为业务修复。');
      stage.repair = rowForFix(stageRepairTask(issue, stage), issue);
      stage.status = 'repairing';
      issue.status = 'assigned';
    }
  } else if (cmd.kind === 'retry_check') throw new Error('检查尚未暂停。');
  issue.comments.push({ note: cmd.note, time: new Date().toISOString() });
  if (stage.repair) {
    stage.repair.note += '\n' + cmd.note;
    if (stage.repair.lease) session.revoke(stage.repair, 'reassign', '收到补充意见，保存草稿后继续');
  }
}

export function staleTaskEdit(cmd, row) {
  return ['assign', 'hold', 'resume', 'insert'].includes(cmd.kind)
    && cmd.expectedTaskRevision !== (row.controlRevision ?? 0);
}

function checkAssignment(cmd, row) {
  if (!row || row.blocker || ['ready', 'integrated'].includes(row.status)) throw new Error('任务已提交或被上游阻塞。');
  if (staleTaskEdit(cmd, row)) throw new Error('该任务已收到新的调度指令，请刷新。');
  if (row.status === 'question' && !['answer', 'assign'].includes(cmd.kind)) throw new Error('请先答复该任务的提问。');
  if (((cmd.expectedLease || cmd.expectedAttempt != null) && row.lease !== (cmd.expectedLease || null))
    || (cmd.expectedAttempt != null && cmd.expectedAttempt !== row.attempts)) throw new Error('执行人或尝试已变化，请刷新。');
}

function assignUserTask(session, cmd, row) {
  if (row.lease && (cmd.owner && cmd.owner !== row.owner || cmd.note)) session.revoke(row, 'reassign', '主管重新派单');
  row.owner = cmd.owner || row.owner;
  row.priority = cmd.priority ?? row.priority;
  row.note = [row.note, cmd.note].filter(Boolean).join('\n');
}

function applyTaskCommand(session, cmd, { stage, row, question }) {
  checkAssignment(cmd, row);
  if (cmd.kind === 'insert') {
    insertCard(session, stage, row, cmd);
  } else if (cmd.kind === 'answer') {
    if (!question) throw new Error('该问题已经关闭。');
    question.answer = cmd.note;
    question.answeredBy = '用户';
    question.answeredAt = new Date().toISOString();
    row.note = [row.note, question.text, '答复 ' + cmd.note].filter(Boolean).join('\n');
    row.status = 'pending';
  } else if (cmd.kind === 'hold') {
    if (row.lease) session.revoke(row, 'hold', cmd.note || '主管暂停');
    else row.status = 'held';
    row.reason = cmd.note || '主管暂停';
  } else if (cmd.kind === 'resume') {
    if (row.status !== 'held' || row.lease) throw new Error('任务尚未完成暂停交接。');
    row.status = 'pending';
  } else assignUserTask(session, cmd, row);
  row.controlRevision = (row.controlRevision ?? 0) + 1;
}

export async function applyStageCommand(session, input) {
  const { state, record } = session;
  const cmd = validateStageCommand(input);
  if (state.controls.some(c => c.id === cmd.id)) return;
  checkCommandPlan(state, cmd);
  if (cmd.kind === 'scope' || cmd.kind === 'withdraw_change') {
    if (cmd.kind === 'scope') requestScopeChange(session, cmd);
    else withdrawScopeChange(state, cmd);
    state.controls.push({ ...cmd, at: new Date().toISOString() });
    await record(cmd.kind, cmd.kind === 'scope' ? '暂停旧计划，等待新范围确认' : '已撤回变更，保留原计划',
      { commandId: cmd.id, taskId: cmd.taskId, impact: state.scopeChange });
    return;
  }
  const target = commandTarget(state, cmd);
  const { issue, taskId, before, row, stage } = target;
  if (cmd.kind === 'feedback' || cmd.kind === 'retry_check') respondToIssue(session, cmd, stage, issue);
  else applyTaskCommand(session, cmd, target);
  state.controls.push({ ...cmd, before, at: new Date().toISOString() });
  await record('instruction', '主管指令已生效 ' + (taskId || cmd.issueId), { commandId: cmd.id, action: cmd.kind, before, owner: row?.owner });
}
