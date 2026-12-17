import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SSE_EVENT_TYPES } from '../../core/contracts.mjs';
import { staleTaskEdit, validateStageCommand } from '../workflow/stage-recovery.mjs';
import { openTree, checkStageState } from '../workflow/stage-ledger.mjs';

const conflict = text => Object.assign(new Error(text), { status: 409 });

export function stageRequirements(requirements, seed) {
  // The clause extractor treats Markdown headings as context, preserving
  // the user's original text and each amendment as independent clauses.
  return seed ? requirements + '\n\n## 本次已选范围变更（冲突处以本条为准）\n' + seed.note : requirements;
}

export async function preserveStageHistory(state, run, saved) {
  const record = saved.greenfieldSnapshot?.stageState;
  if (!record || run.coordination?.sessionId !== record.sessionId || saved.runId !== run.id || saved.projectId !== run.projectId)
    throw conflict('原阶段快照与运行不一致，暂不重置任务。');
  const text = JSON.stringify({ sessionId: record.sessionId, trees: record.trees, blobs: record.blobs });
  const key = createHash('sha256').update(text).digest('hex');
  const file = path.join(state.archivePaths(run.id).dir, 'stage-' + key + '.json');
  await writeFile(file, text, { encoding: 'utf8', mode: 0o600, flush: true });
  return { ...run.coordination, archiveKey: key };
}

function verifiedChange(cp, run, projectId, origin) {
  const snapshot = cp.greenfieldSnapshot;
  const saved = snapshot?.stageState;
  const change = saved?.scopeChange;
  const base = change?.base;
  if (!saved || !base || cp.runId !== run.id || cp.projectId !== projectId || saved.status !== 'paused'
    || saved.sequence !== run.coordination.sequence || change.id !== origin.changeId
    || base.index >= change.stageIndex || base.commit !== origin.commit || base.digest !== origin.digest)
    throw conflict('所选基线与已确认的范围和执行记录不一致。');
  checkStageState(saved, snapshot.taskPlan, openTree(saved, saved.initialDigest));
  return { base, change, saved };
}

// A revised goal receives a new execution, approval and accounting ledger.
// The only reusable input is the last unaffected, independently passed tree.
export async function approvedStageSeed(state, projectId, origin) {
  if (!origin) return null;
  const { run } = state.store.getRun(projectId, origin.runId);
  if (run.projectId !== projectId || run.status !== 'paused' || state.activeRuns.has(run.id)
    || run.coordination?.scopeChange?.id !== origin.changeId || run.stageCommands?.some(c => !c.receivedAt))
    throw conflict('原计划尚未完成交接或范围已变化，请重新选择阶段基线。');
  const cp = JSON.parse(await readFile(state.archivePaths(run.id).gateCheckpoint, 'utf8'));
  const { saved, change, base } = verifiedChange(cp, run, projectId, origin);
  const milestone = saved.stages[base.index];
  if (milestone?.status !== 'passed' || milestone.candidate.commit !== base.commit || milestone.candidate.digest !== base.digest)
    throw conflict('仅能沿用已独立验收的源码快照。');
  return { ...origin, version: base.version, goal: milestone.goal, note: change.note, files: openTree(saved, base.digest) };
}

export function stageControlBridge(state, taskCtx) {
  const { projectId, runId } = taskCtx;
  let wake = null;
  return {
    wake: () => wake?.(),
    hooks: {
      resumeAuthorized: taskCtx.stageResumeAuthorized === true,
      listen(listener) {
        wake = listener;
        return () => { wake = null; };
      },
      commands() {
        const { run } = state.store.getRun(projectId, runId);
        return structuredClone((run.stageCommands ?? []).filter(c => !c.receivedAt));
      },
      async publish(coordination, event, controls) {
        await state.applyRunMutation(projectId, runId, (run, ts) => {
          const prior = run.coordination;
          if (prior?.planRevision === coordination.planRevision && prior.sequence > coordination.sequence)
            throw conflict('检测到较新的调度记录，请核对检查点。');
          run.coordination = coordination;
          for (const pending of run.stageCommands ?? []) {
            const applied = controls.find(c => c.id === pending.id);
            if (!applied || pending.receivedAt) continue;
            pending.receivedAt = ts;
            if (applied.error) pending.error = applied.error;
          }
        });
        state.store.appendAuditEvent?.({ projectId, runId, nodeId: 'coding', eventType: 'stage.' + event.type,
          actor: 'supervisor', payload: { ...event, planRevision: coordination.planRevision } });
        state.emitSse(projectId, runId, SSE_EVENT_TYPES.NODE_LOG, 'coding', {
          kind: 'stage_event', sequence: coordination.sequence, message: event.text, stageEventType: event.type,
        });
      },
    },
  };
}

function checkControlTarget(view, command) {
  const task = view.stages.flatMap(s => [...s.tasks, s.repair]).find(t => t && t.id === command.taskId);
  if ((command.expectedRevision != null || ['scope', 'insert', 'withdraw_change'].includes(command.kind))
    && command.expectedRevision !== view.scheduleRevision) throw conflict('任务编排已变化，请刷新。');
  if (command.kind === 'scope' && (!task || task.id.startsWith('FIX-') || view.scopeChange)) throw conflict('请选择需要变更的原任务。');
  if (command.kind === 'withdraw_change' && command.changeId !== view.scopeChange?.id) throw conflict('变更请求已过期。');
  checkTaskSelection(view, command, task);
}

function checkTaskSelection(view, command, task) {
  if (task && staleTaskEdit(command, task)) throw conflict('该任务已收到新的调度指令，请刷新。');
  if (['assign', 'hold', 'resume', 'insert'].includes(command.kind) && (!task
    || command.expectedAttempt !== task.attempts || (command.expectedLease || null) !== task.lease))
    throw conflict('任务已换人或开始新的尝试，请确认最新状态。');
  if (['feedback', 'retry_check'].includes(command.kind) && !view.issues.some(i => i.id === command.issueId && i.status !== 'resolved'))
    throw conflict('请选中尚未解决的失败项。');
  if (command.kind === 'answer' && !view.questions.some(q => q.id === command.questionId && !q.answer))
    throw conflict('该问题已处理。');
}

async function archivedEvidence(state, run, digest) {
  const runId = run.id;
  for (const history of run.stageHistory ?? []) {
    if (!/^[a-f0-9]{64}$/u.test(history.archiveKey)) continue;
    const text = await readFile(path.join(state.archivePaths(runId).dir, 'stage-' + history.archiveKey + '.json'), 'utf8');
    if (createHash('sha256').update(text).digest('hex') !== history.archiveKey) throw conflict('历史源码摘要不匹配。');
    const snapshot = JSON.parse(text);
    if (snapshot.sessionId === history.sessionId && snapshot.trees[digest]) return { digest, files: openTree(snapshot, digest) };
  }
  throw conflict('未找到对应的版本。');
}

export function stageControlHandlers(state) {
  return {
    async stageCommand(projectId, runId, input) {
      let command;
      try { command = validateStageCommand(input); }
      catch (cause) { throw Object.assign(cause, { status: 422 }); }
      let reply;
      await state.applyRunMutation(projectId, runId, (run, ts) => {
        const view = run.coordination;
        if (!run.stagePolicy || !view || command.planRevision !== view.planRevision || command.sessionId !== view.sessionId)
          throw conflict('指令与当前阶段计划不一致，请刷新。');
        const list = run.stageCommands ??= [];
        const existing = list.find(c => c.id === command.id);
        if (existing) {
          if (!Object.keys(command).every(key => command[key] === existing[key])) throw conflict('该指令编号已被其他操作使用。');
          reply = existing;
          return;
        }
        if (!['running', 'paused', 'interrupted_recoverable'].includes(run.status) || !['running', 'paused'].includes(view.status))
          throw conflict('调度已经结束或正在停止。');
        checkControlTarget(view, command);
        reply = { ...command, submittedAt: ts };
        list.push(reply);
      });
      if (!reply) throw conflict('运行不存在。');
      state.activeRuns.get(runId)?.wakeStages?.();
      return { command: reply, requiresResume: state.store.getRun(projectId, runId).run.status !== 'running' };
    },

    async stageEvidence(projectId, runId, digest) {
      const { run } = state.store.getRun(projectId, runId);
      if (!run.stagePolicy || !/^[a-f0-9]{64}$/u.test(digest)) throw conflict('缺少有效的版本摘要。');
      if (run.coordination) {
        const cp = JSON.parse(await readFile(state.archivePaths(runId).gateCheckpoint, 'utf8'));
        const snapshot = cp.greenfieldSnapshot?.stageState;
        if (!snapshot || cp.projectId !== projectId || cp.runId !== runId || snapshot.sessionId !== run.coordination.sessionId
          || snapshot.planRevision !== run.coordination.planRevision) throw conflict('运行与阶段快照不一致。');
        if (snapshot.trees[digest]) return { digest, files: openTree(snapshot, digest) };
      }
      return archivedEvidence(state, run, digest);
    },
  };
}
