import { asArray, escapeCell, round1, toNonNegNumber } from './shared.mjs';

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

function pushHttpAndBrowserDiagnostics(lastAttempt, items) {
  for (const f of asArray(lastAttempt.http?.failures).slice(0, 4)) {
    items.push(makeDiagnostic(items.length + 1, {
      stageId: 'api_test',
      attribution: 'api_verification',
      title: `接口验收失败：${f.name || 'HTTP case'}`,
      expected: '接口响应状态码、数据结构与重启持久化均满足需求契约',
      actual: firstLine(f.message, '断言失败'),
      evidenceSnippet: String(f.message || '').slice(0, 320),
      recommendedRetryNode: 'coding',
    }));
  }
  for (const f of asArray(lastAttempt.browser?.failures).slice(0, 4)) {
    items.push(makeDiagnostic(items.length + 1, {
      stageId: 'e2e_test',
      attribution: 'e2e_verification',
      title: `桌面端 E2E 验收失败：${f.name || 'Browser case'}`,
      expected: '桌面端（1280×800）交互流程、页面状态与刷新持久化正常',
      actual: firstLine(f.message, '浏览器断言失败'),
      evidenceSnippet: String(f.message || '').slice(0, 320),
      recommendedRetryNode: 'e2e_test',
    }));
  }
}

function pushReviewBlockingDiagnostics(lastAttempt, items) {
  const blocking = [
    ...asArray(lastAttempt.review?.blockingCodeDefects),
    ...asArray(lastAttempt.review?.blockingVerificationGaps),
  ];
  for (const issue of blocking.slice(0, 5)) {
    const isGap = issue.category === 'verification_gap';
    const label = issue.title || issue.key || '审查阻塞缺陷';
    const targetSuffix = issue.target ? ` (${issue.target})` : '';
    items.push(makeDiagnostic(items.length + 1, {
      stageId: 'review',
      attribution: isGap ? 'test_gap' : 'code_defect',
      title: `${label}${targetSuffix}`,
      expected: issue.rootCause || '消除阻塞缺陷并通过同提交复验',
      actual: issue.symptom || issue.detail || '代码审查拦截',
      evidenceSnippet: issue.detail || '',
      recommendedRetryNode: isGap ? 'api_test' : 'coding',
    }));
  }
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
  const untestedP0 = asArray(rtm?.rows).filter(r => r.priority === 'P0' && ['untested', 'uncovered', 'failed'].includes(r.status));
  if (untestedP0.length) {
    items.push(makeDiagnostic(items.length + 1, {
      stageId: 'api_test',
      attribution: 'verification_coverage',
      title: `存在未通过验证的核心 P0 需求（${untestedP0.map(r => r.reqId).join('、')}）`,
      expected: '100% 核心 P0 需求具备真实请求/交互用例并全部 verified',
      actual: `${untestedP0.length} 条核心需求状态为 ${[...new Set(untestedP0.map(r => r.status))].join('/')}`,
      recommendedRetryNode: 'api_test',
    }));
  }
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

export function buildDiagnosticItems(options = {}) {
  const items = [];
  const lastAttempt = asArray(options.attempts).at(-1) ?? null;
  if (lastAttempt) {
    pushHttpAndBrowserDiagnostics(lastAttempt, items);
    pushReviewBlockingDiagnostics(lastAttempt, items);
  }
  pushRtmDiagnostics(options.rtm, items);
  pushStageGateDiagnostics(options, items);
  if (!items.length && options.status && !['completed', 'running'].includes(options.status)) {
    const phase = options.phase || 'coding';
    const isStopped = options.status === 'stopped';
    items.push(makeDiagnostic(1, {
      stageId: phase,
      attribution: isStopped ? 'operator_cancelled' : 'runtime_error',
      title: isStopped ? '自动交付已由人工停止' : `阶段 ${phase} 执行中断`,
      expected: '流水线完成全部验收门禁并封存交付产物',
      actual: options.error || `运行结束状态为 ${options.status}`,
      recommendedRetryNode: STAGE_DOWNSTREAM[phase] ? phase : 'coding',
    }));
  }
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
  const apiStatus = bfTest?.ok ? 'passed' : traceStatus(nodeTraces, 'api_test');
  const apiDetail = bfTest ? `${bfTest.command} (exit ${bfTest.exitCode})` : '—';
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
  return {
    id,
    label,
    status: layer?.status || traceStatus(nodeTraces, nodeId),
    detail: layer?.detail || '—',
  };
}

function buildGreenfieldGateRows(nodeTraces, integrationReport, releaseVerification) {
  const criteria = integrationReport?.exitCriteria ?? {};
  const layers = asArray(integrationReport?.layers);
  const scopeFail = criteria.scope_complete === false;
  const scopeStatus = scopeFail ? 'failed' : (integrationReport ? 'passed' : 'pending');
  const p0Status = criteria.p0_verified ? 'passed' : (integrationReport ? 'failed' : 'pending');
  const reviewStatus = criteria.no_blocking_review ? 'passed' : traceStatus(nodeTraces, 'review');
  const scopeDetail = !integrationReport
    ? '待集成复盘核算'
    : scopeFail
      ? '存在未入规格的 PRD 条目'
      : '无 PRD 漏项';
  return [
    { id: 'scope_complete', label: 'PRD 需求范围完整', status: scopeStatus, detail: scopeDetail },
    { id: 'p0_verified', label: '核心 P0 需求实测通过', status: p0Status, detail: layers[1]?.detail || '—' },
    layerGateRow('unit_passed', 'L1 单元测试与自检', layers[0], nodeTraces, 'coding'),
    layerGateRow('api_passed', 'L2 接口与持久化测试', layers[1], nodeTraces, 'api_test'),
    layerGateRow('e2e_not_skipped', 'L3 桌面 Edge E2E', layers[2], nodeTraces, 'e2e_test'),
    { id: 'no_blocking_review', label: '独立代码审查', status: reviewStatus, detail: traceSummary(nodeTraces, 'review') },
    buildZipGateRow(releaseVerification),
  ];
}

function buildGateSummaryRows({ executionMode, nodeTraces, integrationReport, releaseVerification, brownfieldState }) {
  if (executionMode === 'brownfield') return buildBrownfieldGateRows(nodeTraces, brownfieldState);
  return buildGreenfieldGateRows(nodeTraces, integrationReport, releaseVerification);
}

function buildGovernanceMetrics({ usage, durationMs, contextTelemetry }) {
  const tel = contextTelemetry || {};
  return {
    durationMs: toNonNegNumber(durationMs),
    durationLabel: formatDurationReadable(durationMs),
    llmCalls: toNonNegNumber(usage?.calls),
    unknownUsageCalls: toNonNegNumber(usage?.unknownUsageCalls),
    inputTokens: usage?.inputTokens ?? tel.totalActualInputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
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

const VERDICT_BADGES = Object.freeze({
  passed: '`PASS` · 交付验收通过',
  pending: '`PENDING` · 封包完成，待空目录冷启动复验',
  failed: '`FAIL` · 存在未达标门禁，已拦截交付',
  stopped: '`STOPPED` · 交付已停止',
});

function renderDeliverySummaryMarkdown(summary) {
  const gov = summary.governance;
  const req = summary.requirements;
  const reqLines = req.total > 0
    ? [
      '## 二、核心需求达成概览（RTM）',
      '',
      `- **总需求**：${req.total} 条 · **已验证**：${req.verified} 条（**${req.passPct}%**） · **未入规格（漏项）**：${req.unmapped} 条 · **未测/失败**：${req.untested + req.failed} 条`,
      `- **整套测试执行总览**：${req.suiteSummary || '—'}`,
      '',
    ]
    : [];
  return [
    `# 交付总览报告（DELIVERY SUMMARY）：${summary.title}`,
    '',
    `- **交付结论**：${VERDICT_BADGES[summary.verdict] || summary.verdict}`,
    `- **结论摘要**：${summary.headline}`,
    `- **执行模式**：\`${summary.executionMode}\` · **运行耗时**：\`${gov.durationLabel}\` · **模型调用**：\`${gov.llmCalls}\` 次（未知用量 \`${gov.unknownUsageCalls}\` 次）`,
    formatArchiveHeaderLine(summary.archive),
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
    `- **Token 消耗**：Input \`${gov.inputTokens ?? '未知'}\` / Output \`${gov.outputTokens ?? '未知'}\` · **单次峰值**：\`${gov.peakCallTokens ?? '未知'}\` tokens`,
    `- **上下文治理**：压缩触发 \`${gov.compactedCalls}\` 次 · 审查分片 \`${gov.shardedCalls}\` 次 · 前缀复用比 \`${gov.duplicatePrefixRatio ?? '—'}\``,
    '',
    '## 五、三份专题附录与原始证据',
    '',
    '1. `appendix-requirements-design.md` — 需求基线、架构任务与前置设计评审',
    '2. `appendix-verification-rtm.md` — 需求追踪矩阵（RTM）与四层自动化验证明细',
    '3. `appendix-review-metrics.md` — 独立代码审查、缺陷生命周期与 PSP 过程复盘',
    '',
  ].join('\n');
}

function resolveVerdictAndHeadline(options, diagnostics) {
  const { status, error, releaseVerification, integrationReport, preSeal } = options;
  if (preSeal) return { verdict: 'pending', headline: '封包前摘要：编码、独立测试与审查已完成，封包后将执行空目录冷启动复验。' };
  if (status === 'completed') return { verdict: 'passed', headline: '全部验收门禁与独立复验已通过，交付产物可直接下载或合并。' };
  if (status === 'stopped') return { verdict: 'stopped', headline: error || '运行已由人工停止，当前进度已保存检查点。' };
  if (diagnostics.length) return { verdict: 'failed', headline: `${diagnostics[0].title}（共 ${diagnostics.length} 项待处理阻塞）。` };
  if (releaseVerification?.status === 'checks_failed') return { verdict: 'failed', headline: releaseVerification.error || '空目录 ZIP 复验未通过。' };
  if (integrationReport && !integrationReport.overallPassed) return { verdict: 'failed', headline: error || '未满足全部测试准出条件，已拦截放行。' };
  return { verdict: 'failed', headline: error || '自动交付未通过，请查看诊断信息并从受影响节点重试。' };
}

function buildRequirementRollup(rtm) {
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
    suiteSummary: rtm?.suiteSummary || '',
  };
}

const APPENDIX_INDEX = Object.freeze([
  { name: 'appendix-requirements-design.md', title: '附录 A · 需求基线、架构与前置设计评审' },
  { name: 'appendix-verification-rtm.md', title: '附录 B · 需求追踪矩阵（RTM）与四层验收明细' },
  { name: 'appendix-review-metrics.md', title: '附录 C · 独立代码审查与 PSP 过程度量' },
]);

export function buildDeliverySummary(options = {}) {
  const executionMode = options.executionMode || 'greenfield';
  const diagnostics = buildDiagnosticItems(options);
  const { verdict, headline } = resolveVerdictAndHeadline(options, diagnostics);
  const summary = {
    version: 1,
    title: options.spec?.title || options.projectName || 'Web 应用',
    executionMode,
    verdict,
    headline,
    generatedAt: new Date().toISOString(),
    gates: buildGateSummaryRows(options),
    requirements: buildRequirementRollup(options.rtm),
    diagnostics,
    governance: buildGovernanceMetrics(options),
    archive: buildArchiveMetadata(options),
    appendices: [...APPENDIX_INDEX],
  };
  return { ...summary, markdown: renderDeliverySummaryMarkdown(summary) };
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
    `- 估算总输入：\`${tel.totalEstimatedInputTokens}\` tokens · 实测总输入：\`${tel.totalActualInputTokens ?? '未提供'}\` tokens`,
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
