import { asArray, escapeCell, round1, toNonNegNumber } from './shared.mjs';
import { formatMatrixItemBrief } from './matrix-verification.mjs';
import {
  classifyInterruptionReason,
  extractActiveReviewSource,
  formatChronologicalHeadline,
  isPriorRoundBeforeInterruption,
} from './failure-timeline.mjs';
import {
  APPENDIX_CATALOG,
  buildInterruptionSnapshot,
  extractPriorNodePassDetail,
  resolveAvailableAppendices,
  resolveVerificationGapRetryNode,
} from './summary-evidence.mjs';

const STAGE_DOWNSTREAM = Object.freeze({
  meeting: ['spec', 'planning', 'design_review', 'coding', 'api_test', 'e2e_test', 'review', 'release'],
  spec: ['planning', 'design_review', 'coding', 'api_test', 'e2e_test', 'review', 'release'],
  planning: ['design_review', 'coding', 'api_test', 'e2e_test', 'review', 'release'],
  design_review: ['coding', 'api_test', 'e2e_test', 'review', 'release'],
  coding: ['api_test', 'e2e_test', 'review', 'release'],
  api_test: ['e2e_test', 'review', 'release'],
  e2e_test: ['review', 'release'],
  review: ['release'],
  release: [],
});

const APPENDIX_DESCRIPTION_BY_NAME = new Map(APPENDIX_CATALOG.map(item => [item.name, item.summaryLine]));

function formatDurationReadable(ms) {
  const totalSec = Math.max(0, Math.round(toNonNegNumber(ms) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function makeDiagnostic(idx, item) {
  const retryNode = item.recommendedRetryNode || 'coding';
  return {
    id: `DIAG-${String(idx).padStart(2, '0')}`,
    severity: item.severity || 'blocking',
    stageId: item.stageId || 'release',
    attribution: item.attribution || 'implementation',
    ...(item.isPriorRound ? { isPriorRound: true } : {}),
    title: String(item.title || '交付受阻').trim(),
    expected: String(item.expected || '满足阶段准出条件').trim(),
    actual: String(item.actual || '未通过检查').trim(),
    evidenceSnippet: String(item.evidenceSnippet || '').trim().slice(0, 400),
    recommendedRetryNode: retryNode,
    blastRadius: STAGE_DOWNSTREAM[retryNode] ? [...STAGE_DOWNSTREAM[retryNode]] : [],
  };
}

function firstLine(text, fallback) {
  return String(text || fallback).split('\n', 1)[0];
}

function buildHttpFailureDiagnostic(f, isPriorRound, priorRetry) {
  const baseActual = firstLine(f.message, '断言失败');
  const caseName = f.name || 'HTTP case';
  return {
    stageId: 'api_test',
    attribution: isPriorRound ? 'prior_round_unresolved' : 'api_verification',
    isPriorRound,
    title: isPriorRound ? `上一轮接口验收未解决：${caseName}` : `接口验收失败：${caseName}`,
    expected: '接口响应状态码、数据结构与重启持久化均满足需求契约',
    actual: isPriorRound ? `上一轮接口验收记录（后续阶段已中断，非本轮新代码失败）：${baseActual}` : baseActual,
    evidenceSnippet: String(f.message || '').slice(0, 320),
    recommendedRetryNode: isPriorRound ? priorRetry : 'coding',
  };
}

function buildBrowserFailureDiagnostic(f, isPriorRound) {
  const baseActual = firstLine(f.message, '浏览器断言失败');
  const caseName = f.name || 'Browser case';
  return {
    stageId: 'e2e_test',
    attribution: isPriorRound ? 'prior_round_unresolved' : 'e2e_verification',
    isPriorRound,
    title: isPriorRound ? `上一轮桌面端 E2E 未解决：${caseName}` : `桌面端 E2E 验收失败：${caseName}`,
    expected: '桌面端（1280×800）交互流程、页面状态与刷新持久化正常',
    actual: isPriorRound ? `上一轮 E2E 记录（后续阶段已中断，非本轮新代码失败）：${baseActual}` : baseActual,
    evidenceSnippet: String(f.message || '').slice(0, 320),
    recommendedRetryNode: 'e2e_test',
  };
}

function pushHttpAndBrowserDiagnostics(lastAttempt, items, isPriorRound, interruption) {
  const stage = interruption?.currentStage;
  const priorRetry = stage && STAGE_DOWNSTREAM[stage] ? stage : 'coding';
  for (const f of asArray(lastAttempt.http?.failures).slice(0, 4)) {
    items.push(makeDiagnostic(items.length + 1, buildHttpFailureDiagnostic(f, isPriorRound, priorRetry)));
  }
  for (const f of asArray(lastAttempt.browser?.failures).slice(0, 4)) {
    items.push(makeDiagnostic(items.length + 1, buildBrowserFailureDiagnostic(f, isPriorRound)));
  }
}

function resolveReviewExpected(issue, isGap, retryNode) {
  const rootCause = String(issue?.rootCause || '').trim();
  if (rootCause && rootCause !== '未提供') return rootCause;
  if (isGap && retryNode === 'e2e_test') return '在原候选提交上补充桌面端 E2E 验收用例并通过同提交复验';
  if (isGap) return '在原候选提交上补充接口验收用例并通过同提交复验';
  return '消除阻塞缺陷并通过同提交复验';
}

function resolveReviewRetryNode(issue, isGap, isPriorRound, interruption) {
  if (isGap) return resolveVerificationGapRetryNode(issue);
  const stage = interruption?.currentStage;
  return isPriorRound && stage && STAGE_DOWNSTREAM[stage] ? stage : 'coding';
}

function buildPriorRoundReviewDiagnostic(issue, { isGap, retryNode, label, targetSuffix, baseActual }) {
  return {
    stageId: 'review',
    attribution: isGap ? 'test_gap' : 'prior_round_unresolved',
    isPriorRound: true,
    title: isGap
      ? `上一轮审查验证缺口：${label}${targetSuffix}`
      : `上一轮审查遗留项：${label}${targetSuffix}`,
    expected: resolveReviewExpected(issue, isGap, retryNode),
    actual: isGap
      ? `上一轮审查发现验证缺口（指向同候选补测，非本轮代码失败）：${baseActual}`
      : `上一轮审查遗留未解决项（后续已触发中断，非本轮新代码失败）：${baseActual}`,
    evidenceSnippet: issue.detail || '',
    recommendedRetryNode: retryNode,
  };
}

function buildReviewIssueDiagnostic(issue, { isPriorRound, interruption }) {
  const isGap = issue.category === 'verification_gap';
  const retryNode = resolveReviewRetryNode(issue, isGap, isPriorRound, interruption);
  const label = issue.title || issue.key || '审查阻塞缺陷';
  const targetSuffix = issue.target ? ` (${issue.target})` : '';
  const baseActual = issue.symptom || issue.detail || '代码审查拦截';
  if (isPriorRound) {
    return buildPriorRoundReviewDiagnostic(issue, { isGap, retryNode, label, targetSuffix, baseActual });
  }
  return {
    stageId: 'review',
    attribution: isGap ? 'test_gap' : 'code_defect',
    title: `${label}${targetSuffix}`,
    expected: resolveReviewExpected(issue, isGap, retryNode),
    actual: baseActual,
    evidenceSnippet: issue.detail || '',
    recommendedRetryNode: retryNode,
  };
}

function pushReviewBlockingDiagnostics(activeReviewSource, items, isPriorRound, interruption) {
  const blocking = asArray(activeReviewSource?.blocking?.all);
  for (const issue of blocking.slice(0, 5)) {
    items.push(makeDiagnostic(items.length + 1, buildReviewIssueDiagnostic(issue, { isPriorRound, interruption })));
  }
}

function hasMandatoryMatrixGap(row) {
  if (asArray(row?.missingMatrixIds).length > 0 || asArray(row?.failedMatrixIds).length > 0) return true;
  return Boolean(row?.isNfr && asArray(row?.testMatrixIds).length > 0 && row.status !== 'verified');
}

function selectTargetIncompleteRtmRows(rtm) {
  const rows = asArray(rtm?.rows);
  const p0Rows = rows.filter(r => r.priority === 'P0');
  const primaryRows = p0Rows.length > 0 ? p0Rows : rows.filter(r => !r.isNfr && r.status !== 'unmapped_in_spec');
  const primarySet = new Set(primaryRows);
  return rows.filter(r => {
    if (r.status === 'unmapped_in_spec') return false;
    if (hasMandatoryMatrixGap(r)) return true;
    return primarySet.has(r) && ['untested', 'uncovered', 'failed'].includes(r.status);
  });
}

function collectRowMissingMatrixItems(rows) {
  const items = [];
  for (const row of rows) {
    const explicit = asArray(row.missingMatrixItems);
    if (explicit.length) {
      items.push(...explicit);
      continue;
    }
    if (row.isNfr && row.status !== 'verified' && row.status !== 'failed') {
      for (const id of asArray(row.testMatrixIds)) {
        items.push({ id, reqId: row.reqId, reason: row.executionSummary || 'NFR 必测矩阵项未验证' });
      }
    }
  }
  return items;
}

function collectRowFailedMatrixItems(rows) {
  const items = [];
  for (const row of rows) {
    const failed = asArray(row.matrixResults).filter(m => m.status === 'failed');
    if (failed.length) {
      items.push(...failed);
      continue;
    }
    if (row.isNfr && row.status === 'failed') {
      for (const id of asArray(row.testMatrixIds)) {
        items.push({ id, reqId: row.reqId, reason: row.executionSummary || 'NFR 必测矩阵项失败' });
      }
    }
  }
  return items;
}

function resolveRtmRetryTarget(incompleteRows, missingItems, failedItems) {
  if (incompleteRows.every(r => r.status === 'uncovered')) {
    return { stageId: 'coding', retryNode: 'coding' };
  }
  if (missingItems.length > 0 && failedItems.length === 0 && missingItems.every(m => m.expectedChannel === 'browser')) {
    return { stageId: 'e2e_test', retryNode: 'e2e_test' };
  }
  return { stageId: 'api_test', retryNode: 'api_test' };
}

function pushRtmDiagnostics(rtm, items) {
  const unmapped = asArray(rtm?.summary?.unmappedPrdIds);
  if (unmapped.length) {
    items.push(makeDiagnostic(items.length + 1, {
      stageId: 'spec',
      attribution: 'scope_gap',
      title: `设计规格漏掉了已确认 PRD 条目（${unmapped.join('、')}）`,
      expected: '所有已确认 PRD 条目完整映射到设计规格与测试矩阵',
      actual: `${unmapped.length} 条 PRD 未进入设计规格（unmapped_in_spec）`,
      recommendedRetryNode: 'spec',
    }));
  }
  const incompleteRows = selectTargetIncompleteRtmRows(rtm);
  if (!incompleteRows.length) return;
  const missingItems = collectRowMissingMatrixItems(incompleteRows);
  const failedItems = collectRowFailedMatrixItems(incompleteRows);
  const { stageId, retryNode } = resolveRtmRetryTarget(incompleteRows, missingItems, failedItems);
  const missingSummary = missingItems.length
    ? `缺失必测矩阵项：${missingItems.map(formatMatrixItemBrief).join('、')}`
    : '';
  const failedSummary = failedItems.length
    ? `失败矩阵项：${failedItems.map(formatMatrixItemBrief).join('、')}`
    : '';
  const detailParts = [
    `${incompleteRows.length} 条核心需求状态为 ${[...new Set(incompleteRows.map(r => r.status))].join('/')}`,
    missingSummary,
    failedSummary,
  ].filter(Boolean);
  items.push(makeDiagnostic(items.length + 1, {
    stageId,
    attribution: 'verification_coverage',
    title: `存在未通过验证的核心 P0 需求（${incompleteRows.map(r => r.reqId).join('、')}）`,
    expected: '100% 核心 P0 需求及其必测矩阵项具备对应通道实测证据并全部 verified',
    actual: detailParts.join('；'),
    evidenceSnippet: missingItems.map(item => `${item.id} (${item.reqId}): ${item.reason}`).join('\n'),
    recommendedRetryNode: retryNode,
  }));
}

function pushDesignReviewDiagnostic(designReview, items) {
  if (!designReview?.verdict || designReview.verdict === 'pass') return;
  const first = asArray(designReview.blockingFindings)[0];
  items.push(makeDiagnostic(items.length + 1, {
    stageId: 'design_review',
    attribution: 'design_contract',
    title: first?.title || `前置设计评审未通过（${designReview.verdict}）`,
    expected: '设计评审检查清单无失败项且所有需求覆盖测试矩阵',
    actual: first?.detail || designReview.summary || '存在未解决设计阻塞项',
    recommendedRetryNode: 'planning',
  }));
}

function pushBrownfieldTestDiagnostic(brownfieldState, items) {
  const bfTest = brownfieldState?.brownfield?.testResult;
  if (bfTest?.ok !== false) return;
  items.push(makeDiagnostic(items.length + 1, {
    stageId: 'api_test',
    attribution: 'repo_test',
    title: `目标仓库自有测试命令失败（${bfTest.command || 'npm test'}）`,
    expected: '仓库测试命令返回退出码 0',
    actual: `exitCode=${bfTest.exitCode ?? 1}`,
    evidenceSnippet: String(bfTest.stderr || bfTest.stdout || '').slice(0, 320),
    recommendedRetryNode: 'coding',
  }));
}

function pushStageGateDiagnostics({ releaseVerification, designReview, brownfieldState }, items) {
  if (releaseVerification?.status === 'checks_failed') {
    items.push(makeDiagnostic(items.length + 1, {
      stageId: 'release',
      attribution: 'archive_verification',
      title: '干净目录 ZIP 冷启动复验未通过',
      expected: '独立解包后 npm start 返回 HTTP 200 且复验双套件通过',
      actual: releaseVerification.error || '复验检查失败',
      recommendedRetryNode: 'release',
    }));
  }
  pushDesignReviewDiagnostic(designReview, items);
  pushBrownfieldTestDiagnostic(brownfieldState, items);
}

function formatPriorPassSuffix(interruption) {
  const parts = [];
  if (interruption.lastPassedStage) parts.push(`上次通过阶段：${interruption.lastPassedStage}`);
  if (interruption.priorStagePassDetail) parts.push(interruption.priorStagePassDetail);
  else if (interruption.lastPassedAttempt?.attemptId) {
    parts.push(`上次通过轮次：${interruption.lastPassedAttempt.attemptId}`);
  }
  return parts.length ? `（已保留${parts.join('，')}）` : '';
}

function shouldPushInterruptionDiagnostic(options, items, interruption) {
  if (!interruption) return false;
  if (!items.length) return true;
  if (
    ['stopped', 'interrupted', 'interrupted_recoverable'].includes(options.status)
    || interruption.isBudgetInterruption
    || interruption.reasonKind === 'timeout'
  ) {
    return true;
  }
  const traceStatusNow = options.nodeTraces?.[interruption.currentStage]?.status;
  const hasStageInterrupt = ['failed', 'interrupted', 'stopped', 'running'].includes(traceStatusNow);
  if (!hasStageInterrupt || !options.error) return false;
  const alreadyCovered = items.some(item => (
    item.stageId === interruption.currentStage
    || (options.error && item.actual.includes(String(options.error).slice(0, 60)))
  ));
  return !alreadyCovered;
}

function buildInterruptionDiagnosticTitle(stage, isStopped, reasonInfo, hasPriorGap) {
  if (isStopped) return '自动交付已由人工停止';
  if (reasonInfo.isBudgetInterruption || reasonInfo.kind === 'timeout') {
    return hasPriorGap
      ? `阶段 ${stage} 后续因${reasonInfo.shortLabel}`
      : `阶段 ${stage} 因${reasonInfo.shortLabel}`;
  }
  return `阶段 ${stage} 执行中断`;
}

function buildInterruptionDiagnosticActual(stage, interruption, reasonInfo, priorNote) {
  const prior = interruption.priorReview;
  if (prior?.isPriorRound && (reasonInfo.isBudgetInterruption || reasonInfo.kind === 'timeout')) {
    const priorPrefix = prior.isVerificationGapOnly
      ? '先在上一轮审查发现验证缺口（指向同候选补测）'
      : '先在上一轮留有未解决审查项';
    return `${priorPrefix}，随后在阶段 ${stage} 触发${reasonInfo.shortLabel}：${interruption.reason}${priorNote}`;
  }
  return `${interruption.reason}${priorNote}`;
}

function pushInterruptionDiagnostic(options, items, interruption) {
  if (!shouldPushInterruptionDiagnostic(options, items, interruption)) return;
  const isStopped = options.status === 'stopped';
  const stage = interruption.currentStage || 'coding';
  const currentTrace = options.nodeTraces?.[stage] ?? null;
  const reasonInfo = classifyInterruptionReason(options, currentTrace);
  const priorNote = formatPriorPassSuffix(interruption);
  const hasPriorGap = Boolean(interruption.priorReview?.isPriorRound);
  items.push(makeDiagnostic(items.length + 1, {
    severity: isStopped ? 'warning' : 'blocking',
    stageId: stage,
    attribution: reasonInfo.attribution,
    title: buildInterruptionDiagnosticTitle(stage, isStopped, reasonInfo, hasPriorGap),
    expected: '流水线完成全部验收门禁并封存交付产物',
    actual: buildInterruptionDiagnosticActual(stage, interruption, reasonInfo, priorNote),
    recommendedRetryNode: STAGE_DOWNSTREAM[stage] ? stage : 'coding',
  }));
}

export function buildDiagnosticItems(options = {}) {
  const items = [];
  const lastAttempt = asArray(options.attempts).at(-1) ?? null;
  const interruption = buildInterruptionSnapshot(options);
  const activeReviewSource = extractActiveReviewSource(options);
  const isPriorRound = isPriorRoundBeforeInterruption({ options, interruption, activeReviewSource });
  if (lastAttempt) {
    pushHttpAndBrowserDiagnostics(lastAttempt, items, isPriorRound, interruption);
  }
  if (activeReviewSource.blocking.all.length > 0) {
    pushReviewBlockingDiagnostics(activeReviewSource, items, isPriorRound, interruption);
  }
  pushRtmDiagnostics(options.rtm, items);
  pushStageGateDiagnostics(options, items);
  pushInterruptionDiagnostic(options, items, interruption);
  return items;
}

function traceStatus(traces, id, fallback = 'pending') {
  return traces?.[id]?.status || fallback;
}

function traceSummary(traces, id) {
  return traces?.[id]?.summary || '—';
}

function buildBrownfieldGateRows(nodeTraces, brownfieldState) {
  const bfTest = brownfieldState?.brownfield?.testResult;
  const apiTraceSt = traceStatus(nodeTraces, 'api_test');
  const apiFailed = apiTraceSt === 'failed';
  const apiStatus = apiFailed ? 'failed' : (bfTest?.ok ? 'passed' : apiTraceSt);
  const apiDetail = apiFailed && bfTest?.ok
    ? `${bfTest.command} (exit ${bfTest.exitCode}) · 外部验收失败：${traceSummary(nodeTraces, 'api_test')}`
    : (bfTest ? `${bfTest.command} (exit ${bfTest.exitCode})` : traceSummary(nodeTraces, 'api_test'));
  return [
    { id: 'design_review', label: '前置设计评审', status: traceStatus(nodeTraces, 'design_review', 'skipped'), detail: traceSummary(nodeTraces, 'design_review') },
    { id: 'coding', label: '隔离 Worktree 编码', status: traceStatus(nodeTraces, 'coding'), detail: traceSummary(nodeTraces, 'coding') },
    { id: 'api_test', label: '仓库自有测试', status: apiStatus, detail: apiDetail },
    { id: 'review', label: '独立代码审查', status: traceStatus(nodeTraces, 'review'), detail: traceSummary(nodeTraces, 'review') },
    { id: 'release', label: '候选分支放行', status: traceStatus(nodeTraces, 'release'), detail: traceSummary(nodeTraces, 'release') },
  ];
}

function buildZipGateRow(releaseVerification) {
  if (!releaseVerification) {
    return { id: 'zip_verified', label: 'L4 空目录 ZIP 冷启复验', status: 'pending', detail: '封包后在空目录执行复验' };
  }
  const ok = releaseVerification.status === 'checks_passed';
  return {
    id: 'zip_verified',
    label: 'L4 空目录 ZIP 冷启复验',
    status: ok ? 'passed' : 'failed',
    detail: ok ? '冷启动 HTTP 200 + 双套件复验通过' : (releaseVerification.error || '复验未通过'),
  };
}

function layerGateRow(id, label, layer, nodeTraces, nodeId) {
  const trace = nodeTraces?.[nodeId] ?? null;
  const traceSt = traceStatus(nodeTraces, nodeId);
  const traceSum = traceSummary(nodeTraces, nodeId);
  const isTraceInterrupted = ['failed', 'interrupted', 'stopped'].includes(traceSt);

  if (layer) {
    if (isTraceInterrupted && layer.status === 'passed') {
      return {
        id,
        label,
        status: traceSt,
        detail: `当前中断：${traceSum}（上次通过：${layer.detail || '已通过'}）`,
      };
    }
    return {
      id,
      label,
      status: layer.status || traceSt,
      detail: layer.detail || traceSum,
    };
  }

  const priorPass = isTraceInterrupted ? extractPriorNodePassDetail(trace) : null;
  return {
    id,
    label,
    status: traceSt,
    detail: priorPass ? `当前中断：${traceSum}（${priorPass}）` : traceSum,
  };
}

function resolveP0GateDetail(rtm, layers) {
  const missing = asArray(rtm?.summary?.missingMatrixItems);
  if (missing.length) {
    return `缺失必测矩阵项：${missing.map(formatMatrixItemBrief).join('、')}`;
  }
  if (rtm?.summary && toNonNegNumber(rtm.summary.totalReqs) > 0) {
    const matrixPart = rtm.summary.totalMatrixItems > 0
      ? ` · 矩阵 ${rtm.summary.verifiedMatrixCount}/${rtm.summary.totalMatrixItems}`
      : '';
    return `已验证 ${rtm.summary.verifiedCount}/${rtm.summary.totalReqs}${matrixPart}`;
  }
  return layers[1]?.detail || '—';
}

const INTERRUPTED_TRACE_STATUSES = new Set(['failed', 'interrupted', 'stopped']);

function resolveReviewGateDetail(nodeTraces, reviewTraceStatus) {
  const baseSummary = traceSummary(nodeTraces, 'review');
  if (INTERRUPTED_TRACE_STATUSES.has(reviewTraceStatus)) {
    const priorPass = extractPriorNodePassDetail(nodeTraces?.review);
    if (priorPass) return `当前中断：${baseSummary}（${priorPass}）`;
  }
  const hasReverifyRouting = reviewTraceStatus === 'failed'
    && nodeTraces?.review?.reviewSeats?.routing === 'reverify_same_candidate';
  const testInterrupted = INTERRUPTED_TRACE_STATUSES.has(traceStatus(nodeTraces, 'e2e_test'))
    || INTERRUPTED_TRACE_STATUSES.has(traceStatus(nodeTraces, 'api_test'));
  if (hasReverifyRouting && testInterrupted) {
    return `上一轮审查（指向同候选补测，非本轮代码失败）：${baseSummary}`;
  }
  return baseSummary;
}

function buildGreenfieldGateRows(nodeTraces, integrationReport, releaseVerification, rtm) {
  const criteria = integrationReport?.exitCriteria ?? {};
  const layers = asArray(integrationReport?.layers);
  const scopeFail = criteria.scope_complete === false;
  const scopeStatus = scopeFail ? 'failed' : (integrationReport ? 'passed' : 'pending');
  const p0Status = criteria.p0_verified ? 'passed' : (integrationReport ? 'failed' : 'pending');
  const reviewTraceStatus = traceStatus(nodeTraces, 'review');
  const reviewStatus = INTERRUPTED_TRACE_STATUSES.has(reviewTraceStatus)
    ? reviewTraceStatus
    : (criteria.no_blocking_review ? 'passed' : reviewTraceStatus);
  const scopeDetail = !integrationReport
    ? '待集成复盘核算'
    : scopeFail
      ? '存在未入规格的 PRD 条目'
      : '无 PRD 漏项';
  const reviewDetail = resolveReviewGateDetail(nodeTraces, reviewTraceStatus);
  return [
    { id: 'scope_complete', label: 'PRD 需求范围完整', status: scopeStatus, detail: scopeDetail },
    { id: 'p0_verified', label: '核心 P0 需求实测通过', status: p0Status, detail: resolveP0GateDetail(rtm, layers) },
    layerGateRow('unit_passed', 'L1 单元测试与自检', layers[0], nodeTraces, 'coding'),
    layerGateRow('api_passed', 'L2 接口与持久化测试', layers[1], nodeTraces, 'api_test'),
    layerGateRow('e2e_not_skipped', 'L3 桌面 Edge E2E', layers[2], nodeTraces, 'e2e_test'),
    { id: 'no_blocking_review', label: '独立代码审查', status: reviewStatus, detail: reviewDetail },
    buildZipGateRow(releaseVerification),
  ];
}

function buildGateSummaryRows({ executionMode, nodeTraces, integrationReport, releaseVerification, brownfieldState, rtm }) {
  if (executionMode === 'brownfield') return buildBrownfieldGateRows(nodeTraces, brownfieldState);
  return buildGreenfieldGateRows(nodeTraces, integrationReport, releaseVerification, rtm);
}

function resolveCacheHitRatio(tel, inputTokens, cachedInputTokens) {
  if (tel.cacheHitRatio != null) return tel.cacheHitRatio;
  if (cachedInputTokens == null || inputTokens == null || inputTokens <= 0) return null;
  return Number(Math.min(1, cachedInputTokens / inputTokens).toFixed(3));
}

function buildGovernanceMetrics({ usage, durationMs, contextTelemetry }) {
  const tel = contextTelemetry || {};
  const u = usage || {};
  const inputTokens = u.inputTokens ?? tel.totalActualInputTokens ?? null;
  const cachedInputTokens = u.cachedInputTokens ?? tel.totalCachedInputTokens ?? null;
  return {
    durationMs: toNonNegNumber(durationMs),
    durationLabel: formatDurationReadable(durationMs),
    llmCalls: toNonNegNumber(u.calls),
    unknownUsageCalls: toNonNegNumber(u.unknownUsageCalls),
    inputTokens,
    cachedInputTokens,
    cacheHitRatio: resolveCacheHitRatio(tel, inputTokens, cachedInputTokens),
    outputTokens: u.outputTokens ?? null,
    peakCallTokens: tel.peakCallTokens ?? null,
    compactedCalls: tel.compactedCount ?? 0,
    shardedCalls: tel.shardedCalls ?? 0,
    duplicatePrefixRatio: tel.duplicatePrefixRatio ?? null,
  };
}

function buildArchiveMetadata(options) {
  if (options.delivery?.sha256) {
    const rv = options.releaseVerification;
    const coldStartStatus = rv ? (rv.coldStart?.passed ? 'passed' : 'failed') : 'pending';
    return {
      sha256: options.delivery.sha256,
      bytes: options.delivery.bytes ?? 0,
      verified: rv?.status === 'checks_passed',
      coldStartStatus,
    };
  }
  const bf = options.brownfieldState?.brownfield;
  if (!bf) return null;
  return {
    gitBranch: options.gitBranch || bf.branchName || null,
    headCommitSha: bf.headCommitSha || null,
    changedFilesCount: asArray(bf.diff?.changedFiles).length,
    merged: Boolean(options.mergedBranchInfo?.mergeCommitSha),
  };
}

function formatArchiveHeaderLine(archive) {
  if (archive?.sha256) {
    const statusLabel = archive.verified ? '已通过' : archive.coldStartStatus;
    return `- **交付包 SHA-256**：\`${archive.sha256}\`（${archive.bytes ?? 0} B · 复验：\`${statusLabel}\`）`;
  }
  if (archive?.gitBranch) {
    return `- **候选分支**：\`${archive.gitBranch}\`（提交 \`${String(archive.headCommitSha || '—').slice(0, 10)}\` · 修改 ${archive.changedFilesCount ?? 0} 文件）`;
  }
  return '- **交付产物**：尚未封存最终交付包';
}

function formatInterruptionHeaderLine(interruption) {
  if (!interruption) return null;
  const parts = [`当前中断阶段 \`${interruption.currentStage}\``];
  if (interruption.lastPassedStage) parts.push(`上次通过阶段 \`${interruption.lastPassedStage}\``);
  if (interruption.priorStagePassDetail) parts.push(interruption.priorStagePassDetail);
  else if (interruption.lastPassedAttempt?.attemptId) {
    parts.push(`上次通过轮次 \`${interruption.lastPassedAttempt.attemptId}\``);
  }
  return `- **中断与断点保留**：${parts.join(' · ')}`;
}

function formatTimelineHeaderLine(interruption) {
  const timeline = asArray(interruption?.timeline);
  if (timeline.length <= 1) return null;
  return `- **事件时间顺序**：${timeline.map(event => `${event.order}. ${event.summary}`).join(' → ')}`;
}

function renderDiagnosticsLines(diagnostics) {
  if (!diagnostics.length) return [];
  const lines = ['## 三、失败诊断与建议动作', ''];
  for (const d of diagnostics) {
    lines.push(`- **[${d.id} · ${d.stageId}] ${d.title}**`);
    lines.push(`  - 预期：${d.expected} ｜ 实际：${d.actual}`);
    lines.push(`  - 建议动作：从 \`${d.recommendedRetryNode}\` 节点重试（影响下游：${d.blastRadius.join(' → ') || '无'}）`);
  }
  lines.push('');
  return lines;
}

function renderAppendicesSection(appendices, evidenceArtifacts) {
  if (appendices.length > 0) {
    const heading = appendices.length === APPENDIX_CATALOG.length
      ? '## 五、三份专题附录与原始证据'
      : '## 五、已生成专题附录与原始证据';
    return [
      heading,
      '',
      ...appendices.map((item, idx) => `${idx + 1}. \`${item.name}\` — ${APPENDIX_DESCRIPTION_BY_NAME.get(item.name) || item.title}`),
      '',
    ];
  }
  const evidenceLine = evidenceArtifacts.length
    ? `- **已落盘原始过程证据**：${evidenceArtifacts.slice(0, 8).map(name => `\`${name}\``).join('、')}${evidenceArtifacts.length > 8 ? ` 等 ${evidenceArtifacts.length} 份文件` : ''}`
    : '- **已落盘原始过程证据**：暂无额外过程文件，请结合节点日志与诊断信息定位原因。';
  return [
    '## 五、过程证据与附录状态',
    '',
    '- **专题附录状态**：本次运行尚未生成三份专题附录（未进入或未完成归档阶段），不虚构附录入口。',
    evidenceLine,
    '',
  ];
}

const VERDICT_BADGES = Object.freeze({
  passed: '`PASS` · 交付验收通过',
  pending: '`PENDING` · 封包完成，待空目录冷启动复验',
  failed: '`FAIL` · 存在未达标门禁，已拦截交付',
  stopped: '`STOPPED` · 交付已停止',
  interrupted: '`INTERRUPTED` · 运行已中断，已保留断点与历史通过状态',
});

function formatRawClauseCoverageLine(req) {
  if (!req?.rawClausesTotal) return '';
  return `- **原始业务条款映射覆盖**：\`${req.rawClausesCovered}/${req.rawClausesTotal}\`（综合覆盖 **${req.rawCoveragePct}%**，未覆盖 \`${req.rawClausesUncovered}\` 条）`;
}

function renderRequirementRollupLines(req) {
  const rawLine = formatRawClauseCoverageLine(req);
  if (req.total <= 0) {
    return rawLine ? ['## 二、核心需求达成概览（RTM）', '', rawLine, ''] : [];
  }
  return [
    '## 二、核心需求达成概览（RTM）',
    '',
    `- **总需求**：${req.total} 条 · **已验证**：${req.verified} 条（**${req.passPct}%**） · **未入规格（漏项）**：${req.unmapped} 条 · **未测/失败**：${req.untested + req.failed} 条`,
    ...(rawLine ? [rawLine] : []),
    ...(req.missingMatrixIds?.length ? [`- **缺失必测矩阵项**：\`${req.missingMatrixIds.join(', ')}\``] : []),
    `- **整套测试执行总览**：${req.suiteSummary || '—'}`,
    '',
  ];
}

function renderDeliverySummaryMarkdown(summary, evidenceArtifacts = []) {
  const gov = summary.governance;
  const req = summary.requirements;
  const interruptionLine = formatInterruptionHeaderLine(summary.interruption);
  const timelineLine = formatTimelineHeaderLine(summary.interruption);
  const reqLines = renderRequirementRollupLines(req);
  return [
    `# 交付总览报告（DELIVERY SUMMARY）：${summary.title}`,
    '',
    `- **交付结论**：${VERDICT_BADGES[summary.verdict] || summary.verdict}`,
    `- **结论摘要**：${summary.headline}`,
    `- **执行模式**：\`${summary.executionMode}\` · **运行耗时**：\`${gov.durationLabel}\` · **模型调用**：\`${gov.llmCalls}\` 次（未知用量 \`${gov.unknownUsageCalls}\` 次）`,
    formatArchiveHeaderLine(summary.archive),
    ...(interruptionLine ? [interruptionLine] : []),
    ...(timelineLine ? [timelineLine] : []),
    '',
    '## 一、统一验收门禁状态',
    '',
    '| 门禁维度 | 状态 | 实测摘要 |',
    '| --- | --- | --- |',
    ...summary.gates.map(g => `| ${escapeCell(g.label)} | \`${String(g.status).toUpperCase()}\` | ${escapeCell(g.detail)} |`),
    '',
    ...reqLines,
    ...renderDiagnosticsLines(summary.diagnostics),
    '## 四、成本与上下文治理',
    '',
    `- **Token 消耗**：Input \`${gov.inputTokens ?? '未知'}\`（缓存命中 \`${gov.cachedInputTokens ?? '未提供'}\`${gov.cacheHitRatio != null ? ` / ${Math.round(gov.cacheHitRatio * 100)}%` : ''}） / Output \`${gov.outputTokens ?? '未知'}\` · **单次峰值**：\`${gov.peakCallTokens ?? '未知'}\` tokens`,
    `- **上下文治理**：压缩触发 \`${gov.compactedCalls}\` 次 · 审查分片 \`${gov.shardedCalls}\` 次 · 前缀复用比 \`${gov.duplicatePrefixRatio ?? '—'}\``,
    '',
    ...renderAppendicesSection(summary.appendices, evidenceArtifacts),
  ].join('\n');
}

function resolvePreSealVerdict({ error, integrationReport }, diagnostics) {
  const blocked = integrationReport?.overallStatus === 'failed'
    || diagnostics.some(d => d.severity === 'blocking');
  if (!blocked) {
    return { verdict: 'pending', headline: '封包前摘要：编码、独立测试与审查已完成，封包后将执行空目录冷启动复验。' };
  }
  const headline = diagnostics.length
    ? `${diagnostics[0].title}（共 ${diagnostics.length} 项待处理阻塞）。`
    : (error || '封包前核验存在未达标门禁，已拦截交付。');
  return { verdict: 'failed', headline };
}

function resolveFailedHeadline({ error, releaseVerification, integrationReport }, diagnostics, interruption) {
  const chronological = formatChronologicalHeadline(interruption, diagnostics.length);
  if (chronological) return chronological;
  if (diagnostics.length) return `${diagnostics[0].title}（共 ${diagnostics.length} 项待处理阻塞）。`;
  if (releaseVerification?.status === 'checks_failed') return releaseVerification.error || '空目录 ZIP 复验未通过。';
  if (integrationReport && !integrationReport.overallPassed) return error || '未满足全部测试准出条件，已拦截放行。';
  return error || '自动交付未通过，请查看诊断信息并从受影响节点重试。';
}

function resolveVerdictAndHeadline(options, diagnostics, interruption) {
  const { status, error, preSeal } = options;
  if (preSeal) return resolvePreSealVerdict(options, diagnostics);
  if (status === 'completed') return { verdict: 'passed', headline: '全部验收门禁与独立复验已通过，交付产物可直接下载或合并。' };
  if (status === 'stopped') return { verdict: 'stopped', headline: error || '运行已由人工停止，当前进度已保存检查点。' };
  if (status === 'interrupted' || status === 'interrupted_recoverable') {
    return { verdict: 'interrupted', headline: error || '运行已中断，已保留上次通过状态与当前中断断点。' };
  }
  return { verdict: 'failed', headline: resolveFailedHeadline(options, diagnostics, interruption) };
}

function buildRawClauseCoverageFields(requirementCoverage) {
  const covTotal = toNonNegNumber(requirementCoverage?.totalTrackableClauses);
  if (covTotal <= 0) return {};
  return {
    rawClausesTotal: covTotal,
    rawClausesCovered: toNonNegNumber(requirementCoverage?.coveredCount),
    rawClausesUncovered: toNonNegNumber(requirementCoverage?.uncoveredCount),
    rawCoveragePct: round1((Number(requirementCoverage?.coverageRatio) || 0) * 100),
  };
}

function buildRequirementRollup(rtm, requirementCoverage = null) {
  const s = rtm?.summary;
  const total = toNonNegNumber(s?.totalReqs);
  const verified = toNonNegNumber(s?.verifiedCount);
  return {
    total,
    verified,
    passPct: total > 0 ? round1((verified / total) * 100) : 0,
    unmapped: asArray(s?.unmappedPrdIds).length,
    uncovered: asArray(s?.uncoveredReqIds).length,
    untested: asArray(s?.untestedReqIds).length,
    failed: asArray(s?.failedReqIds).length,
    totalMatrixItems: toNonNegNumber(s?.totalMatrixItems),
    verifiedMatrixCount: toNonNegNumber(s?.verifiedMatrixCount),
    missingMatrixIds: asArray(s?.missingMatrixIds),
    suiteSummary: rtm?.suiteSummary || '',
    ...buildRawClauseCoverageFields(requirementCoverage),
  };
}

export function buildDeliverySummary(options = {}) {
  const executionMode = options.executionMode || 'greenfield';
  const diagnostics = buildDiagnosticItems(options);
  const interruption = buildInterruptionSnapshot(options);
  const { verdict, headline } = resolveVerdictAndHeadline(options, diagnostics, interruption);
  const { appendices, appendicesGenerated, evidenceArtifacts } = resolveAvailableAppendices(options);
  const summary = {
    version: 1,
    title: options.spec?.title || options.projectName || 'Web 应用',
    executionMode,
    verdict,
    headline,
    generatedAt: new Date().toISOString(),
    gates: buildGateSummaryRows(options),
    requirements: buildRequirementRollup(options.rtm, options.requirementCoverage ?? null),
    diagnostics,
    interruption,
    governance: buildGovernanceMetrics(options),
    archive: buildArchiveMetadata(options),
    appendices,
    appendicesGenerated,
  };
  return { ...summary, markdown: renderDeliverySummaryMarkdown(summary, evidenceArtifacts) };
}

export function stripSummaryMarkdown(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const copy = { ...summary };
  delete copy.markdown;
  return copy;
}

function renderContextTelemetryLines(tel) {
  if (!tel) return [];
  return [
    '', '---', '',
    '## 上下文预算与 Token 治理遥测',
    '',
    `- 模型调用总数：\`${tel.callCount}\` 次`,
    `- 估算总输入：\`${tel.totalEstimatedInputTokens}\` tokens · 实测总输入：\`${tel.totalActualInputTokens ?? '未提供'}\` tokens · 缓存命中：\`${tel.totalCachedInputTokens ?? '未提供'}\` tokens${tel.cacheHitRatio != null ? `（${Math.round(tel.cacheHitRatio * 100)}%）` : ''}`,
    `- 单次调用峰值：\`${tel.peakCallTokens}\` tokens · 触发上下文压缩：\`${tel.compactedCount}\` 次 · 审查分片调用：\`${tel.shardedCalls}\` 次`,
    `- 系统前缀复用比：\`${tel.duplicatePrefixRatio}\``,
    '',
  ];
}

export function buildConsolidatedAppendices(input = {}) {
  const title = input.spec?.title || 'Web 应用';
  const requirementsDesign = [
    `# 附录 A · 需求基线、架构与前置设计评审：${title}`,
    '',
    input.prdMarkdown || '_（未生成多角色 PRD 文档）_',
    '', '---', '',
    input.specMarkdown || '_（未生成设计规格文档）_',
    '', '---', '',
    input.architectureMarkdown || '',
    input.tasksMarkdown || '',
    input.designReviewMarkdown || '',
    input.riskRegisterMarkdown || '',
  ].filter(Boolean).join('\n');

  const verificationRtm = [
    `# 附录 B · 需求追踪矩阵（RTM）与四层自动化验收：${title}`,
    '',
    input.rtmMarkdown || '_（未生成需求追踪矩阵）_',
    '', '---', '',
    input.integrationMarkdown || '_（未生成四层集成测试报告）_',
  ].join('\n');

  const reviewMetrics = [
    `# 附录 C · 独立代码审查与 PSP 过程度量复盘：${title}`,
    '',
    input.reviewMarkdown || '_（未生成独立代码审查报告）_',
    '', '---', '',
    input.pspMarkdown || '_（未生成 PSP 过程复盘报告）_',
    ...renderContextTelemetryLines(input.contextTelemetry),
  ].join('\n');

  return { requirementsDesign, verificationRtm, reviewMetrics };
}
