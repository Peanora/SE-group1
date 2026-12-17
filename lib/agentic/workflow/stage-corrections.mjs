import { computeWorkerDelta } from '../coder/parallel-layer.mjs';
import { splitInterruptedCard } from './stage-amendments.mjs';

// Only the managed transport can report a rejected pre-dispatch batch.
// Neither an error message nor a generic failed worker implies zero effects.
function diagnostic(data) {
  if (data?.executed !== 0 || !['cli_tool_json', 'cli_tool_schema'].includes(data.code))
    throw new Error('不能确认工具请求未执行，拒绝自动重发。');
  const positive = n => Number.isSafeInteger(n) && n > 0 ? n : null;
  return { code: data.code, line: positive(data.line), column: positive(data.column), callIndex: positive(data.callIndex), executed: 0 };
}

export async function recordCorrection(session, flight, data) {
  const { row, lease } = flight;
  if (!row || session.policy.failFast || lease.correcting || row.lease !== lease.id)
    throw new Error('当前派单不允许自动纠正工具请求。');
  const reason = diagnostic(data);
  lease.correcting = reason;
  row.corrections = (row.corrections || 0) + 1;
  row.reason = '本批工具请求未执行，原执行人按文件重发';
  const where = reason.line ? '第 ' + reason.line + ' 行第 ' + reason.column + ' 列'
    : reason.callIndex ? '第 ' + reason.callIndex + ' 项工具参数' : '参数结构';
  await session.record('reply_correction', row.owner + ' 纠正工具请求（' + where + '）。本批未执行。', {
    taskId: row.id, leaseId: lease.id, stageIndex: lease.stageIndex, ...reason,
  });
}

const key = s => String(s).normalize('NFC').toLowerCase();
function affinity(task, other) {
  const shares = field => task[field]?.some(s => other[field]?.includes(s));
  return Number(shares('writePaths') || false) * 8 + Number(shares('requirementIds') || false) * 4
    + Number(shares('sharedEntities') || false) * 2 + Number(task.stageIndex === other.stageIndex);
}

function chooseOwner(session, stage, row) {
  // Explicit assignments and the author brought back for a real defect take
  // precedence over automatically redistributing work between logical seats.
  const fixed = session.policy.stages?.[stage.index];
  if (stage.repair === row || row.controlRevision || row.parentId || fixed?.owner ||
      fixed?.tasks?.some(card => card.title === row.title && card.owner)) return row.owner;
  const busy = new Set([...session.active.values()].map(f => key(f.lease.owner)));
  busy.add(key(row.owner));
  const task = session.taskFor(row);
  const eligible = session.taskList().filter(t => !busy.has(key(t.owner)));
  eligible.sort((a, b) => affinity(task, b) - affinity(task, a));
  return eligible[0]?.owner ?? row.owner;
}

// A retry gets a clean workspace. Re-apply only a scoped draft on the same
// parent. A changed parent still gets the old delta as handoff context.
export function correctionSeed(row, base, draft) {
  if (!draft || row?.recovery?.draft !== draft.digest || draft.base.digest !== base.digest) return null;
  const delta = computeWorkerDelta(draft.original, draft.files);
  if (!delta.touchedPaths.length || delta.touchedPaths.some(p => !row.writePaths.includes(p)))
    throw new Error('纠错草稿超出该任务的写入范围。');
  return draft.files;
}

const stalls = new Map([
  ['no_tool_progress', '连续两轮未调用工具且未完成任务'],
  ['read_only_loop', '连续多轮只读，未产生修改或检查结果'],
  ['repeated_check_failure', '重复自检仍未解决同一错误'],
  ['unverified_churn', '连续多轮反复改写文档或文件但未运行自检'],
  ['native_out_of_scope', '原生编码多次修改了本卡写边界之外的文件'],
  ['native_no_changes', '原生编码连续未产生可导入的源码改动'],
  ['native_timeout', '原生编码单轮执行超时未返回'],
  ['native_command_loop', '原生编码单轮执行命令过多触发熔断'],
]);

function handoffReason(result) {
  if (result.rejectedReply) return { ...diagnostic(result.rejectedReply), cause: '工具请求格式无效，整批未执行' };
  if (!result.thrown && stalls.has(result.stall))
    return { code: result.stall, cause: stalls.get(result.stall) };
  throw new Error('未确认可恢复的执行原因。');
}

function canReassignRow(session, stage, row) {
  const fixed = session.policy.stages?.[stage.index];
  return !(stage.repair === row || row.controlRevision || row.parentId || fixed?.owner
    || fixed?.tasks?.some(card => card.title === row.title && card.owner));
}

function ownerPool(session, row) {
  const busy = new Set([...session.active.values()].map(f => key(f.lease.owner)));
  busy.add(key(row.owner));
  const all = [...new Set(session.taskList().map(t => t.owner).filter(Boolean))];
  const idle = all.filter(owner => !busy.has(key(owner)));
  return { all, idle };
}

function buildHandoffNote(row, info, result, pending, extraNote) {
  return [
    row.note,
    '主管交接。上次' + info.cause + '。以当前文件为准，先核对已保留的工作。',
    extraNote ? '主管指令：' + extraNote : '',
    '每轮最多改一个文件，依次完成原卡并检查。不得扩大写入范围或改动验收标准。',
    result.rejectedReply ? '用合法 JSON，反斜杠需要再次转义。'
      : result.stall === 'native_out_of_scope' ? '严格限制只修改本卡写边界内的文件，禁止顺手改动其他模块。'
      : result.stall === 'unverified_churn' ? '不要反复修改说明或测试文件，先补齐缺失的业务/入口接线并立刻运行自检。'
      : '直接定位最小改动，检查结果后再结束。必要时通过 ASK_SUPERVISOR 明确缺失条件。',
    ['repeated_check_failure', 'native_out_of_scope', 'unverified_churn'].includes(result.stall)
      ? '上次检查或中断原因 ' + String(result.error).slice(0, 400) : '',
    pending.length ? '尚未写入的任务路径 ' + pending.join('、') : '请核对改动并完成原有检查。',
  ].filter(Boolean).join('\n');
}

async function consultSupervisionAdvice(session, stage, row, info, result, pending) {
  if (!session.io.supervise || session.policy.failFast || !canReassignRow(session, stage, row)) return null;
  const { all, idle } = ownerPool(session, row);
  if (!all.length) return null;
  const canSplit = !row.parentId && pending.length >= 2 && row.writePaths.length >= 2;
  try {
    return await session.io.supervise({
      stage: session.plan.stages[stage.index],
      row,
      task: session.taskFor(row),
      cause: info.cause,
      error: result.error,
      allowedOwners: all,
      idleOwners: idle,
      pendingPaths: pending,
      canSplit,
      signal: session.signal,
    });
  } catch {
    return null;
  }
}

function resolveNextOwner(session, stage, row, previous, splitCard, advice) {
  if (splitCard) return row.owner;
  if (advice?.action === 'reassign') return advice.owner;
  if (advice?.action === 'retry_same') return previous;
  return chooseOwner(session, stage, row);
}

function supervisionEventText(info, previous, row, splitCard, advice) {
  if (splitCard) {
    return `${info.cause}。主管将 ${row.id} 动态拆出前置子卡 ${splitCard.id}（${advice.splitPath}）交由 ${splitCard.owner} 处理。`;
  }
  return info.cause + '。主管收回 ' + previous + ' 的派单，交由 ' + row.owner + ' 逐文件继续 ' + row.title;
}

function emitSupervisionDecision(session, row, splitCard, advice, info) {
  session.io.onDecision?.({
    id: 'D-SUP-' + (session.state.sequence + 1),
    topic: `${row.id} 异常动态调度`,
    ruling: splitCard ? `动态拆卡 ${splitCard.id} 交由 ${splitCard.owner}` : `改派/恢复交由 ${row.owner}`,
    rationale: advice?.reason || info.cause,
    owner: '项目主管',
    relatedReqIds: row.requirementIds ?? [],
  });
}

function applySupervisionRecovery(row, detail, previous, lease, splitCard, advice) {
  row.recovery = {
    ...detail, previous, owner: row.owner, status: 'pending', turnsSpent: lease.turns,
    ...(splitCard ? { splitTaskId: splitCard.id } : {}),
    ...(advice?.reason ? { supervisorReason: advice.reason } : {}),
  };
  row.status = 'pending';
  row.controlRevision = (row.controlRevision ?? 0) + 1;
  row.reason = splitCard
    ? '主管已动态拆出子卡 ' + splitCard.id + '（' + splitCard.owner + '），原卡等待其完成后继续'
    : '主管已收回原派单，等待独立工作目录继续';
}

export async function superviseInterruptedTask(session, stage, row, lease, result) {
  const info = handoffReason(result);
  const previous = row.owner;
  const detail = { taskId: row.id, stageIndex: stage.index, leaseId: lease.id, draft: row.draft?.digest, ...info };
  if (row.recovery) {
    row.status = 'held';
    row.reason = '主管重新派单后仍未完成。' + info.cause + '，等待核查。';
    row.recovery.status = 'held';
    await session.record('correction_exhausted', row.title + ' ' + row.reason, detail);
    return;
  }
  const pending = row.writePaths.filter(file => !row.draft?.changed?.includes(file));
  const advice = await consultSupervisionAdvice(session, stage, row, info, result, pending);
  const splitCard = advice?.action === 'split' ? splitInterruptedCard(session, stage, row, advice) : null;
  row.owner = resolveNextOwner(session, stage, row, previous, splitCard, advice);
  applySupervisionRecovery(row, detail, previous, lease, splitCard, advice);
  row.note = buildHandoffNote(row, info, result, pending, advice?.note);
  emitSupervisionDecision(session, row, splitCard, advice, info);
  const splitMeta = splitCard ? { splitTaskId: splitCard.id, splitPath: advice.splitPath } : {};
  await session.record(
    splitCard ? 'supervisor_split' : 'supervisor_reassign',
    supervisionEventText(info, previous, row, splitCard, advice),
    { ...detail, previous, owner: row.owner, ...splitMeta },
  );
}
