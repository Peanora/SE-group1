import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { collectVisualQaEvidence } from '../agentic/workflow/visual-qa-loop.mjs';
import { respond } from './http-utils.mjs';

const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, info: 3 };

function pushInboxItem(list, item) {
  list.push({
    id: item.id,
    kind: item.kind,
    priority: item.priority || 'normal',
    projectId: item.projectId,
    projectName: item.projectName,
    runId: item.runId || null,
    stageId: item.stageId || null,
    ticketId: item.ticketId || null,
    title: item.title,
    summary: item.summary,
    status: item.status || 'pending',
    actionLabel: item.actionLabel || '前往处理',
    updatedAt: item.updatedAt || new Date().toISOString(),
  });
}

function buildPrdInboxItem(project, run, updatedAt) {
  const ad = run.automaticDelivery || {};
  return {
    id: `prd:${project.id}:${run.id}`, kind: 'approval', priority: 'urgent',
    projectId: project.id, projectName: project.name, runId: run.id, stageId: 'meeting',
    title: '需求规格（PRD）等待确认',
    summary: ad.message || '三方需求会议已完成，请核对范围并批准或提出修订意见。',
    status: 'pending', actionLabel: '查看并确认 PRD', updatedAt,
  };
}

function buildFailedOrPausedInboxItem(project, run, status, updatedAt) {
  const ad = run.automaticDelivery || {};
  const isPaused = status === 'paused' || status === 'interrupted_recoverable';
  return {
    id: `run:${project.id}:${run.id}`, kind: isPaused ? 'paused' : 'failed', priority: isPaused ? 'normal' : 'high',
    projectId: project.id, projectName: project.name, runId: run.id,
    stageId: run.currentNodeId || ad.phase || 'coding',
    title: isPaused ? '运行暂停 / 可恢复断点' : '运行受阻或验收未通过',
    summary: ad.error || ad.message || '点击查看诊断证据、安排定向返工或从断点恢复。',
    status: 'pending', actionLabel: isPaused ? '恢复执行' : '查看诊断与返工', updatedAt,
  };
}

function buildRunInboxRecord(project, run) {
  const status = run.automaticDelivery?.status || run.status;
  const updatedAt = run.updatedAt || run.createdAt;
  if (status === 'awaiting_prd_approval') return buildPrdInboxItem(project, run, updatedAt);
  if (status === 'awaiting_human') {
    const q=run.coordination?.questions?.find(x=>x.id===run.pendingGateChallenge?.challengeId && x.owner==='supervisor' && !x.answer);
    if(q) return {id:'supervisor:'+q.id,kind:'approval',priority:'urgent',projectId:project.id,projectName:project.name,
      runId:run.id,stageId:q.nodeId,title:'主管等待决策',summary:q.text,status:'pending',actionLabel:'前往答复',updatedAt};
    const nodeId = run.pendingHumanNodeId || run.currentNodeId || 'coding';
    return {
      id: `gate:${project.id}:${run.id}:${nodeId}`, kind: 'approval', priority: 'urgent',
      projectId: project.id, projectName: project.name, runId: run.id, stageId: nodeId,
      title: `人工审批门禁：${nodeId}`,
      summary: '工作流已暂停在人工检查点，等待批准、修订或驳回。',
      status: 'pending', actionLabel: '前往审批', updatedAt,
    };
  }
  if (['failed', 'interrupted', 'interrupted_recoverable', 'paused'].includes(status)) {
    return buildFailedOrPausedInboxItem(project, run, status, updatedAt);
  }
  return null;
}

function collectRunInboxItems(items, project, run) {
  const record = buildRunInboxRecord(project, run);
  if (record) pushInboxItem(items, record);
  collectStageInboxItems(items, project, run);
}

function collectStageInboxItems(items, project, run) {
  const coord = run.coordination;
  if (!coord) return;
  for (const q of coord.questions || []) {
    if (q.answer || (q.owner==='supervisor' && q.id===run.pendingGateChallenge?.challengeId)) continue;
    pushInboxItem(items, {
      id: `stage-q:${project.id}:${run.id}:${q.id}`,
      kind: 'ticket',
      priority: 'urgent',
      projectId: project.id,
      projectName: project.name,
      runId: run.id,
      stageId: 'coding',
      title: `阶段执行提问（${q.owner} · ${q.taskId}）`,
      summary: q.text,
      status: 'pending',
      actionLabel: '答复执行人',
      updatedAt: run.updatedAt || run.createdAt,
    });
  }
  for (const issue of coord.issues || []) {
    if (issue.status === 'resolved' || issue.after) continue;
    pushInboxItem(items, {
      id: `stage-issue:${project.id}:${run.id}:${issue.id}`,
      kind: 'failed',
      priority: 'high',
      projectId: project.id,
      projectName: project.name,
      runId: run.id,
      stageId: 'coding',
      title: `阶段缺陷待处理（${issue.version} · ${issue.id}）`,
      summary: String(issue.error || '').slice(0, 220),
      status: 'pending',
      actionLabel: '查看阶段看板',
      updatedAt: run.updatedAt || run.createdAt,
    });
  }
}

function collectProjectExtraInbox(items, project, memoryStore, mergeQueue) {
  if (memoryStore) {
    const tickets = memoryStore.listCollaboration({ projectId: project.id, status: 'open' });
    for (const t of tickets) {
      pushInboxItem(items, {
        id: `ticket:${project.id}:${t.id}`,
        kind: 'ticket',
        priority: 'urgent',
        projectId: project.id,
        projectName: project.name,
        runId: t.runId === 'project' ? null : t.runId,
        ticketId: t.id,
        title: `常驻班底待裁决（${t.fromRole} → 主管）`,
        summary: t.body,
        status: 'pending',
        actionLabel: '前往裁决',
        updatedAt: t.updatedAt || t.createdAt,
      });
    }
  }
  if (mergeQueue) {
    const qItems = mergeQueue.list({ projectId: project.id });
    for (const m of qItems) {
      if (!['queued', 'failed', 'conflict', 'blocked'].includes(m.status)) continue;
      pushInboxItem(items, {
        id: `merge:${project.id}:${m.id}`,
        kind: 'merge',
        priority: m.status === 'queued' ? 'normal' : 'high',
        projectId: project.id,
        projectName: project.name,
        runId: m.runId,
        title: `合并队列：${m.branchName || m.runId} → ${m.targetBranch || 'main'}`,
        summary: m.lastError || `状态：${m.status} · 候选提交 ${(m.candidateCommitSha || '').slice(0, 7)}`,
        status: 'pending',
        actionLabel: '查看合并队列',
        updatedAt: m.updatedAt || m.createdAt,
      });
    }
  }
}

function handleGetInbox({ response, store, memoryStore, mergeQueue }) {
  const summaries = store.list();
  const items = [];
  for (const summary of summaries) {
    let project = null;
    try {
      project = store.get(summary.id);
    } catch {
      continue;
    }
    const runs = [...(project.runs || [])].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    if (runs[0]) collectRunInboxItems(items, project, runs[0]);
    collectProjectExtraInbox(items, project, memoryStore, mergeQueue);
  }
  items.sort((a, b) => (
    (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9)
    || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  ));
  const counts = {
    total: items.length,
    urgent: items.filter(i => i.priority === 'urgent').length,
    approval: items.filter(i => i.kind === 'approval').length,
    failed: items.filter(i => i.kind === 'failed').length,
    ticket: items.filter(i => i.kind === 'ticket').length,
    merge: items.filter(i => i.kind === 'merge').length,
  };
  respond(response, 200, { generatedAt: new Date().toISOString(), counts, items });
  return true;
}

function accumulateRunUsage(acc, ad, run) {
  const dur = Number(ad.durationMs || run.psp?.effort?.totalDurationMs || 0);
  if (dur > 0) { acc.durationSumMs += dur; acc.durationCount += 1; }
  const usage = ad.usage || {};
  if (Number.isFinite(usage.inputTokens)) acc.knownInputTokens += Number(usage.inputTokens);
  if (Number.isFinite(usage.outputTokens)) acc.knownOutputTokens += Number(usage.outputTokens);
  if (Number.isFinite(usage.cachedInputTokens)) acc.cachedInputTokens += Number(usage.cachedInputTokens);
  if (Number.isFinite(usage.calls)) acc.totalCalls += Number(usage.calls);
  if (Number.isFinite(usage.unknownUsageCalls)) acc.unknownUsageCalls += Number(usage.unknownUsageCalls);
  return { dur, calls: Number.isFinite(usage.calls) ? Number(usage.calls) : null };
}

function countHumanInterventions(cm) {
  if (!cm) return 0;
  return Number(cm.humanGates || 0) + Number(cm.retries || 0) + Number(cm.rollbacks || 0);
}

function classifyRunOutcome(run, ad) {
  const status = ad.status || run.status;
  const completed = status === 'completed' || status === 'succeeded';
  const merged = Boolean(run.mergedBranchInfo && run.mergedBranchInfo.merged);
  const delivered = completed && Boolean(ad.downloadReady || ad.downloadAvailable || merged);
  const humanInterventions = countHumanInterventions(run.controlMetrics);
  const attempts = Array.isArray(ad.attempts) ? ad.attempts.length : 1;
  const reworkCount = Math.max(0, Number(run.autoReworkCount || 0) + attempts - 1);
  return {
    status,
    completed,
    delivered,
    failed: ['failed', 'stopped', 'interrupted'].includes(status),
    active: ['running', 'queued'].includes(status),
    humanInterventions,
    unattended: delivered && humanInterventions === 0,
    reworkCount,
  };
}

function accumulateRunMetrics(acc, project, run) {
  const ad = run.automaticDelivery || {};
  const out = classifyRunOutcome(run, ad);
  acc.totalRuns += 1;
  if (out.completed) acc.completedRuns += 1;
  if (out.delivered) acc.deliveredRuns += 1;
  if (out.failed) acc.failedRuns += 1;
  if (out.active) acc.activeRuns += 1;
  acc.humanInterventions += out.humanInterventions;
  if (out.unattended) acc.unattendedDeliveredRuns += 1;
  if (out.reworkCount > 0) {
    acc.reworkedRuns += 1;
    if (out.delivered) acc.autoReworkRecovered += 1;
  }
  const { dur, calls } = accumulateRunUsage(acc, ad, run);
  acc.recentRuns.push({
    projectId: project.id,
    projectName: project.name,
    runId: run.id,
    status: out.status,
    delivered: out.delivered,
    unattended: out.unattended,
    reworkRounds: out.reworkCount,
    durationMs: dur || null,
    calls,
    createdAt: run.createdAt,
  });
}

function computeOpsRates(acc) {
  const finished = acc.completedRuns + acc.failedRuns;
  const pct = (num, den) => (den > 0 ? Math.round((num / den) * 100) : null);
  const deliveryRatePct = pct(acc.deliveredRuns, finished);
  const latestHalf = acc.recentRuns.slice(0, 5);
  const prevHalf = acc.recentRuns.slice(5, 10);
  const latestRate = pct(latestHalf.filter(r => r.delivered).length, latestHalf.length);
  const prevRate = pct(prevHalf.filter(r => r.delivered).length, prevHalf.length);
  const regressionDeltaPct = latestRate != null && prevRate != null ? latestRate - prevRate : null;
  const absoluteStatus = deliveryRatePct == null ? 'no_data' : deliveryRatePct >= 80 ? 'healthy' : deliveryRatePct >= 50 ? 'warning' : 'below_bar';
  const regressionStatus = regressionDeltaPct == null ? 'no_baseline' : regressionDeltaPct < -10 ? 'regressed' : 'stable';
  return {
    deliveryRatePct,
    unattendedRatePct: pct(acc.unattendedDeliveredRuns, finished),
    autoReworkSuccessPct: pct(acc.autoReworkRecovered, acc.reworkedRuns),
    cacheHitPct: pct(acc.cachedInputTokens, acc.knownInputTokens),
    avgDurationMs: acc.durationCount > 0 ? Math.round(acc.durationSumMs / acc.durationCount) : null,
    gates: {
      absolute: { status: absoluteStatus, targetPct: 80, actualPct: deliveryRatePct },
      regression: { status: regressionStatus, deltaPct: regressionDeltaPct, recentPct: latestRate, baselinePct: prevRate },
    },
  };
}

function handleGetOps({ response, store }) {
  const summaries = store.list();
  const acc = {
    totalProjects: summaries.length,
    totalRuns: 0, completedRuns: 0, deliveredRuns: 0, failedRuns: 0, activeRuns: 0,
    unattendedDeliveredRuns: 0, reworkedRuns: 0, autoReworkRecovered: 0,
    humanInterventions: 0, durationSumMs: 0, durationCount: 0,
    knownInputTokens: 0, knownOutputTokens: 0, cachedInputTokens: 0,
    totalCalls: 0, unknownUsageCalls: 0, recentRuns: [],
  };
  for (const s of summaries) {
    try {
      const project = store.get(s.id);
      for (const run of project.runs || []) accumulateRunMetrics(acc, project, run);
    } catch {
      continue;
    }
  }
  acc.recentRuns.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const rates = computeOpsRates(acc);
  respond(response, 200, {
    generatedAt: new Date().toISOString(),
    summary: {
      totalProjects: acc.totalProjects,
      totalRuns: acc.totalRuns,
      activeRuns: acc.activeRuns,
      completedRuns: acc.completedRuns,
      deliveredRuns: acc.deliveredRuns,
      failedRuns: acc.failedRuns,
      deliveryRatePct: rates.deliveryRatePct,
      unattendedDeliveredRuns: acc.unattendedDeliveredRuns,
      unattendedRatePct: rates.unattendedRatePct,
      reworkedRuns: acc.reworkedRuns,
      autoReworkRecovered: acc.autoReworkRecovered,
      autoReworkSuccessPct: rates.autoReworkSuccessPct,
      humanInterventions: acc.humanInterventions,
      avgDurationMs: rates.avgDurationMs,
      totalCalls: acc.totalCalls,
      knownInputTokens: acc.knownInputTokens,
      knownOutputTokens: acc.knownOutputTokens,
      cachedInputTokens: acc.cachedInputTokens,
      cacheHitPct: rates.cacheHitPct,
      unknownUsageCalls: acc.unknownUsageCalls,
    },
    gates: rates.gates,
    recentRuns: acc.recentRuns.slice(0, 20),
  });
  return true;
}

async function handleGetVisualQa({ response, store, projectId, runId }) {
  const { run } = store.getRun(projectId, runId);
  const worktreePath = run.worktreePath || run.targetRepoPath || null;
  if (!worktreePath || !existsSync(worktreePath)) {
    respond(response, 200, { available: false, reason: 'no_worktree', screenshots: [], blankCount: 0, blockingIssues: [] });
    return true;
  }
  const evidence = await collectVisualQaEvidence(worktreePath, { maxImages: 12 });
  const screenshots = [];
  for (const shot of evidence.screenshots) {
    const abs = path.resolve(worktreePath, shot.path);
    const inside = abs === path.resolve(worktreePath) || abs.startsWith(path.resolve(worktreePath) + path.sep);
    let dataUrl = null;
    if (inside && shot.valid && shot.bytes <= 2 * 1024 * 1024) {
      try {
        const buf = await readFile(abs);
        dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
      } catch {
        dataUrl = null;
      }
    }
    screenshots.push({ ...shot, dataUrl });
  }
  respond(response, 200, {
    available: screenshots.length > 0,
    ok: evidence.ok,
    blankCount: evidence.blankCount,
    blockingIssues: evidence.blockingIssues,
    screenshots,
  });
  return true;
}

export function createWorkbenchRouter(services) {
  return {
    async handle(input) {
      const { segments, method } = input;
      if (segments[1] === 'workbench' && method === 'GET') {
        if (segments.length === 3 && segments[2] === 'inbox') return handleGetInbox({ ...services, ...input });
        if (segments.length === 3 && segments[2] === 'ops') return handleGetOps({ ...services, ...input });
        return false;
      }
      if (segments[1] === 'projects' && segments[2] && segments[3] === 'runs' && segments[4] && segments[5] === 'visual-qa' && segments.length === 6 && method === 'GET') {
        return handleGetVisualQa({ ...services, ...input, projectId: segments[2], runId: segments[4] });
      }
      return false;
    },
  };
}
