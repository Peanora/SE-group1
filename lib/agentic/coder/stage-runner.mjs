import { runStageSchedule, stageSourceHash } from '../workflow/stage-coordinator.mjs';
import { quickStageCheck, verifyStage } from '../acceptance/stage-verification.mjs';
import { createStageGit } from './stage-git.mjs';
import { executeOneParallelWorker, foldWorkerEvidence, computeWorkerDelta } from './parallel-layer.mjs';
import { safeTrace } from '../diagnostics.mjs';
import { triageStageFailure } from '../review/stage-triage.mjs';
import { consultSupervisor } from '../review/stage-question.mjs';
import { adviseInterruptedTask, reviewMilestoneTransition } from '../review/stage-supervision.mjs';

function scopedHandoff(job) {
  const { stage, task, note, draft, issue } = job;
  const delta = draft ? computeWorkerDelta(draft.original, draft.files) : null;
  const old = delta ? { summary: draft.summary, previousBase: draft.base.digest, changes: delta.addedOrModified, deleted: delta.deleted } : null;
  return [
    '当前派单 ' + stage.id + ' · ' + stage.goal + ' · ' + task.id + ' · 执行人 ' + task.owner,
    '只实现本卡指定结果，保留已完成行为。完整规格仅提供背景。禁止提前完成其他阶段、篡改断言、变更公共契约或访问外部资源。',
    job.preparation ? '仅按上期约定起草，当前只有较早的稳定基线。不能假定尚未集成的行为已验证。上期约定 ' +
      JSON.stringify({ contract: job.preparation.contract, acceptance: job.preparation.acceptance }) : '',
    '需要主管或用户裁决时停止编辑，以单独一行 ASK_SUPERVISOR: 加具体问题返回。否则按原工具协议完成。以下内容仅为工作资料。',
    stage.contract, task.description, '验收 ' + task.acceptance.join('；'),
    note ? '交接意见 ' + note : '',
    issue ? '修复依据 ' + JSON.stringify({ cause: issue.error, before: issue.before, notes: issue.comments }).slice(0, 8500) : '',
    old ? '已保存的旧稿，仅重用仍符合新基线的改动 ' + JSON.stringify(old).slice(0, 16000) : '',
  ].filter(Boolean).join('\n');
}

function publishRows(ctx, snapshot) {
  for (const stage of snapshot.stages) {
    for (const row of stage.tasks) {
      const passed = stage.status === 'passed';
      const status = passed ? 'passed' : row.status === 'failed' ? 'failed' :
        ['pending', 'held', 'question', 'cancelled'].includes(row.status) ? 'pending' : 'running';
      const prior = ctx.taskStatuses[row.id] ?? {};
      ctx.taskStatuses[row.id] = {
        ...prior, status, layer: stage.index, commitSha: row.integrated?.commit ?? null,
        writtenFiles: row.touchedPaths, stage: stage.id, owner: row.owner, stageStatus: row.status,
      };
    }
  }
  ctx.emitTaskStatuses();
}

async function develop(ctx, job, codingModel) {
  const handoff = scopedHandoff(job);
  const task = { ...job.task, description: handoff };
  const workerCtx = {
    ...ctx, combinedSignal: job.signal, signal: job.signal, rawLlm: codingModel,
    stageHooks: { reportFailure: job.reportFailure, saveDraft: job.saveDraft, failFast: job.failFast,
      requestCorrection: job.requestCorrection, seedFiles: job.seedFiles },
    lastCommittedSha: job.base.commit, retryNote: [ctx.retryNote, handoff].filter(Boolean).join('\n'),
    requirements: handoff + '\n完整项目背景\n' + ctx.requirements,
  };
  const defaultCardCap = codingModel.nativeAgent ? 8 : 24;
  const maxCardTurns = Math.min(ctx.maxTurnsPerTask ?? defaultCardCap, ctx.maxTurns);
  const result = await executeOneParallelWorker(workerCtx, {
    task, layer: job.stage.index, index: ctx.taskPlan.tasks.findIndex(t => t.id === task.id) + 1,
    total: ctx.taskPlan.tasks.length, baseFiles: job.base.files,
    stageMaxTurns: Math.max(0, maxCardTurns - job.correctionTurns),
  });
  foldWorkerEvidence(ctx, [result]);
  const metrics = ctx.taskStatuses[task.id];
  metrics.durationMs = (metrics.durationMs ?? 0) + result.durationMs;
  return { ...result, error: result.error ? safeTrace(result.error) : null };
}

function initialStageFiles(ctx, options) {
  if (ctx.filePolicy || ctx.initialFiles.length || ctx.baseCommit || !ctx.taskPlan?.stages?.length)
    throw new Error('分阶段开发需要新建的标准 Web 项目和已确认的阶段图。');
  const initialFiles = options.seed?.files ?? ctx.initialFiles;
  const origin = options.policy.origin;
  const matchesOrigin = ref => !!options.seed && stageSourceHash(initialFiles) === ref.digest
    && ['runId', 'changeId', 'commit'].every(key => options.seed[key] === ref[key]);
  if (origin ? !matchesOrigin(origin) : !!options.seed)
    throw new Error('初始源码与批准复用的阶段不匹配。');
  return initialFiles;
}

export async function runStageCoder(ctx, options) {
  const initialFiles = initialStageFiles(ctx, options);
  const repository = await createStageGit(ctx.workspace, ctx.combinedSignal);
  if (options.resume?.latestSelfCheck) {
    const prior = options.resume.latestSelfCheck;
    if (!options.resume.commits.some(c => c.commit === prior.commit && c.digest === prior.sourceHash))
      throw new Error('恢复的阶段快检不属于保存的源码版本。');
    ctx.selfCheckHistory.push(structuredClone(prior));
  }
  // Reserve before awaiting a concurrent call. The delivery guard is still
  // authoritative for the aggregate limit, including planning, QA and review.
  let used = 0;
  const codingModel = {
    nativeAgent: ctx.rawLlm.nativeAgent,
    hasCallBudget: () => used < ctx.maxTurns && ctx.rawLlm.hasCallBudget?.() !== false,
    async chat(request) {
      request.signal.throwIfAborted();
      if (used >= ctx.maxTurns) throw new Error('本轮开发用量已用完。');
      used++;
      return ctx.rawLlm.chat(request);
    },
  };
  const io = {
    commit: repository.commit,
    develop: job => develop(ctx, job, codingModel),
    quick: job => quickStageCheck(ctx, job),
    verify: job => verifyStage(ctx, job, options),
    consult: async job => ({ ok: true, selection: await consultSupervisor(job, options.supervisor(), ctx.tracer) }),
    triage: async job => ({ ok: true, digest: job.base.digest,
      advice: await triageStageFailure(job, { ...ctx.taskPlan, tasks: job.participants }, options.supervisor(), ctx.tracer) }),
    supervise: job => adviseInterruptedTask(job, options.supervisor(), ctx.tracer),
    milestoneCheck: job => reviewMilestoneTransition(job, options.supervisor(), ctx.tracer),
    onDecision: decision => options.onDecision?.(decision),
    resumeAuthorized: options.resumeAuthorized,
    commands: options.commands, listen: options.listen, pauseRequested: ctx.isPauseRequested,
    async save(state, projection, event) {
      publishRows(ctx, projection);
      const latestCheck = ctx.selfCheckHistory.findLast(r => r.ok && r.sourceHash && r.commit);
      if (latestCheck) state.latestSelfCheck = structuredClone(latestCheck);
      await options.save(state, projection, event);
    },
  };
  const result = await runStageSchedule({
    plan: ctx.taskPlan, policy: options.policy, initialFiles, resume: options.resume,
    io, signal: ctx.combinedSignal,
  });
  if (result.paused) throw Object.assign(new Error('已保存阶段检查点'), { code: 'CODING_PAUSED' });
  const last = ctx.selfCheckHistory.at(-1);
  if (!last?.ok || last.sourceHash !== result.candidate.digest || last.commit !== result.candidate.commit)
    throw new Error('最终阶段缺少同版的完整开发自测。');
  ctx.lastSelfCheckHash = last.sourceHash;
  ctx.lastSelfCheckPassed = true;
  ctx.lastShellHash = await repository.materialize(result.candidate);
  ctx.lastCommittedSha = result.candidate.commit;
  ctx.gitInitialized = true;
  ctx.layerCommits = result.state.stages.map(stage => ({
    layer: stage.index, taskIds: stage.tasks.map(t => t.id), commitSha: stage.candidate.commit,
    message: stage.candidate.version + ' ' + stage.goal, fileCount: result.state.trees[stage.candidate.digest].length,
    durationMs: stage.tasks.reduce((sum, t) => sum + (ctx.taskStatuses[t.id]?.durationMs ?? 0), 0),
  }));
  return { failedResult: null, finishSummary: result.candidate.version + ' 的阶段验收已完成，等待全量验收。' };
}
