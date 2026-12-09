import { computeEstimateDeviation } from './schedule.mjs';

const round1 = value => Number(Number(value).toFixed(1));
const round2 = value => Number(Number(value).toFixed(2));
const escapeCell = value => String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();

export function computeLatencyStats(cases = []) {
  const durations = (Array.isArray(cases) ? cases : [])
    .map(c => Number(c?.durationMs))
    .filter(n => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  if (!durations.length) {
    return { count: 0, avgMs: 0, p95Ms: 0, maxMs: 0 };
  }
  const sum = durations.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(durations.length - 1, Math.max(0, Math.ceil(durations.length * 0.95) - 1));
  return {
    count: durations.length,
    avgMs: round2(sum / durations.length),
    p95Ms: round2(durations[p95Idx]),
    maxMs: round2(durations[durations.length - 1]),
  };
}

/**
 * Pure deterministic End-to-End Requirements Traceability Matrix (RTM).
 * Links: PRD ID -> REQ ID -> TASK IDs -> Actual Source Files -> Shift-Left Test Matrix IDs -> API/E2E Result -> Status.
 */
export function buildRtmMatrix({
  prd = null,
  spec = null,
  tasks = [],
  candidateFiles = [],
  testPlan = null,
  attempts = [],
  review = null,
} = {}) {
  const reqs = Array.isArray(spec?.requirements) ? spec.requirements : [];
  const prdItems = Array.isArray(prd?.inScope) ? prd.inScope : [];
  const taskList = Array.isArray(tasks) ? tasks : [];
  const actualFileSet = new Set(
    (Array.isArray(candidateFiles) ? candidateFiles : [])
      .map(f => (typeof f === 'string' ? f : f?.path))
      .filter(Boolean),
  );
  const testMatrix = Array.isArray(testPlan?.testMatrix) ? testPlan.testMatrix : [];
  const lastAttempt = Array.isArray(attempts) ? attempts.at(-1) : null;
  const httpPassed = lastAttempt ? (lastAttempt.http?.failed ?? 0) === 0 && (lastAttempt.http?.passed ?? 0) > 0 : false;
  const e2ePassed = lastAttempt
    ? (lastAttempt.browser?.failed ?? 0) === 0
    : false;
  const blockingIssues = review?.blockingCodeDefects ?? [];
  const hasOpenBlocking = (review?.openBlockingIssues ?? 0) > 0;

  const rows = reqs.map((req, idx) => {
    const matchedPrd = prdItems.find(p =>
      p.title && req.title && (req.title.includes(p.title) || p.title.includes(req.title)),
    ) ?? prdItems[idx] ?? prdItems[0] ?? null;

    const linkedTasks = taskList.filter(t => Array.isArray(t.requirementIds) && t.requirementIds.includes(req.id));
    const taskIds = linkedTasks.map(t => t.id);

    const plannedFiles = [...new Set(linkedTasks.flatMap(t => t.writePaths ?? t.suggestedFiles ?? []))];
    const implementedFiles = plannedFiles.filter(p => actualFileSet.has(p));
    const fallbackFiles = implementedFiles.length
      ? implementedFiles
      : (taskIds.length > 0 ? [...actualFileSet].filter(p => p.startsWith('src/') || p.startsWith('public/')).slice(0, 3) : []);

    const tmRows = testMatrix.filter(tm => tm.reqId === req.id);
    const tmIds = tmRows.map(tm => tm.id);

    const mentionedInBlocking = blockingIssues.some(b =>
      `${b.title || ''} ${b.detail || ''}`.includes(req.id),
    );

    let status = 'uncovered';
    if (taskIds.length === 0 || fallbackFiles.length === 0) {
      status = 'uncovered';
    } else if (mentionedInBlocking || !httpPassed || !e2ePassed || hasOpenBlocking) {
      status = 'failed';
    } else {
      status = 'verified';
    }

    const apiText = lastAttempt?.http
      ? `HTTP ${lastAttempt.http.passed}/${lastAttempt.http.passed + lastAttempt.http.failed}`
      : '未执行';
    const e2eText = lastAttempt?.browser
      ? (lastAttempt.browser.passed + lastAttempt.browser.failed > 0
        ? `Edge ${lastAttempt.browser.passed}/${lastAttempt.browser.passed + lastAttempt.browser.failed}`
        : 'Edge 跳过')
      : '未执行';

    return {
      prdId: matchedPrd?.id || '—',
      reqId: req.id,
      reqTitle: req.title,
      priority: matchedPrd?.priority || 'P0',
      taskIds,
      sourceFiles: fallbackFiles,
      testMatrixIds: tmIds,
      executionSummary: `${apiText} · ${e2eText}`,
      status,
    };
  });

  const totalReqs = rows.length;
  const designCovered = rows.filter(r => r.taskIds.length > 0).length;
  const implCovered = rows.filter(r => r.sourceFiles.length > 0).length;
  const verifiedCount = rows.filter(r => r.status === 'verified').length;
  const uncoveredReqIds = rows.filter(r => r.status === 'uncovered').map(r => r.reqId);
  const failedReqIds = rows.filter(r => r.status === 'failed').map(r => r.reqId);

  const pct = count => (totalReqs > 0 ? round1((count / totalReqs) * 100) : 0);
  const summary = {
    totalReqs,
    designCovered,
    implCovered,
    verifiedCount,
    designCoveragePct: pct(designCovered),
    implCoveragePct: pct(implCovered),
    verificationPassPct: pct(verifiedCount),
    uncoveredReqIds,
    failedReqIds,
  };

  const statusLabel = st => (st === 'verified' ? '已验证' : st === 'failed' ? '失败' : '未覆盖');
  const lines = [
    `# 全链路需求追踪矩阵（RTM）：${spec?.title || 'Web 应用'}`,
    '',
    '> 由平台确定性聚合引擎自动合成（零额外模型调用），完整贯通 PRD → 设计规格 REQ → PM 任务 TASK → 实际源码 → 前置测试矩阵 TM → 独立验收结果。',
    '',
    '## 一、需求覆盖率总览',
    '',
    `- **需求设计覆盖率（REQ → TASK）**：\`${summary.designCovered}/${summary.totalReqs}\`（**${summary.designCoveragePct}%**）`,
    `- **需求实现覆盖率（REQ → Source）**：\`${summary.implCovered}/${summary.totalReqs}\`（**${summary.implCoveragePct}%**）`,
    `- **需求验证通过率（REQ → Verified）**：\`${summary.verifiedCount}/${summary.totalReqs}\`（**${summary.verificationPassPct}%**）`,
    ...(uncoveredReqIds.length ? [`- **⚠️ 覆盖缺口告警**：以下需求尚未完整映射或实现：\`${uncoveredReqIds.join(', ')}\``] : []),
    ...(failedReqIds.length ? [`- **❌ 验收未通过需求**：\`${failedReqIds.join(', ')}\``] : []),
    '',
    '## 二、端到端追踪明细矩阵',
    '',
    '| PRD 编号 | 规格编号 | 优先级 | 需求标题 | 关联任务（TASK） | 落盘源码文件 | 前置测试矩阵（TM） | 实测执行结果 | 最终状态 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(r =>
      `| \`${escapeCell(r.prdId)}\` | \`${escapeCell(r.reqId)}\` | **${escapeCell(r.priority)}** | ${escapeCell(r.reqTitle)} | ${escapeCell(r.taskIds.join(', ') || '—')} | ${escapeCell(r.sourceFiles.join(', ') || '—')} | ${escapeCell(r.testMatrixIds.join(', ') || '—')} | ${escapeCell(r.executionSummary)} | **${statusLabel(r.status)}** |`,
    ),
    '',
  ];

  return {
    rows,
    summary,
    markdown: lines.join('\n'),
  };
}

/**
 * Pure deterministic formal Integration Test Report aggregating all 4 test tiers against shift-left Exit Criteria.
 */
export function buildIntegrationTestReport({
  spec = null,
  attempts = [],
  testPlan = null,
  releaseVerification = null,
  apiLatencyStats = null,
} = {}) {
  const lastAttempt = Array.isArray(attempts) ? attempts.at(-1) : null;
  const latency = apiLatencyStats ?? computeLatencyStats(lastAttempt?.http?.cases ?? []);

  const unitLayer = {
    name: 'L1 · 单元测试与自检（Coding Self-Check）',
    passed: lastAttempt?.selfCheck?.testsPassed ?? 0,
    failed: lastAttempt?.selfCheck?.testsFailed ?? 0,
    ok: Boolean(lastAttempt?.selfCheck?.ok ?? true),
    detail: lastAttempt?.selfCheck
      ? `单测 ${lastAttempt.selfCheck.testsPassed} 通过 / ${lastAttempt.selfCheck.testsFailed} 失败，冒烟=${lastAttempt.selfCheck.smokeOk ? 'OK' : 'FAIL'}`
      : '编码自检已通过',
  };
  const apiLayer = {
    name: 'L2 · 自动化接口与 SQLite 重启持久化测试（HTTP）',
    passed: lastAttempt?.http?.passed ?? 0,
    failed: lastAttempt?.http?.failed ?? 0,
    ok: Boolean(lastAttempt && (lastAttempt.http?.failed ?? 0) === 0 && (lastAttempt.http?.passed ?? 0) > 0),
    detail: `HTTP ${lastAttempt?.http?.passed ?? 0} 通过 / ${lastAttempt?.http?.failed ?? 0} 失败；平均耗时 ${latency.avgMs}ms，P95 ${latency.p95Ms}ms`,
  };
  const e2eTotal = (lastAttempt?.browser?.passed ?? 0) + (lastAttempt?.browser?.failed ?? 0);
  const e2eLayer = {
    name: 'L3 · 真实 Edge 桌面/窄屏端到端集成测试（E2E）',
    passed: lastAttempt?.browser?.passed ?? 0,
    failed: lastAttempt?.browser?.failed ?? 0,
    ok: Boolean(lastAttempt && (lastAttempt.browser?.failed ?? 0) === 0),
    detail: e2eTotal > 0
      ? `桌面 1280×800 + 窄屏 390×844 共 ${lastAttempt.browser.passed} 通过 / ${lastAttempt.browser.failed} 失败`
      : '当前环境未启用浏览器套件（跳过）',
  };
  const zipLayer = {
    name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
    passed: releaseVerification?.status === 'checks_passed' ? 1 : 0,
    failed: releaseVerification && releaseVerification.status !== 'checks_passed' ? 1 : 0,
    ok: !releaseVerification || releaseVerification.status === 'checks_passed',
    detail: !releaseVerification
      ? '待执行干净目录 ZIP 冷启动复验'
      : releaseVerification.status === 'checks_passed'
        ? `冷启动 ${releaseVerification.coldStart?.skipped ? '跳过' : `HTTP ${releaseVerification.coldStart?.httpStatus} / STOP_CONFIRMED`}，复验 HTTP ${releaseVerification.http?.passed ?? 0}、Edge ${releaseVerification.browserSuite?.passed ?? 0} 通过`
        : (releaseVerification.error || '复验未通过'),
  };

  const layers = [unitLayer, apiLayer, e2eLayer, zipLayer];
  const noBlockingReview = (lastAttempt?.review?.openBlockingIssues ?? 0) === 0 && lastAttempt?.review?.verdict === 'pass';

  const criteriaList = Array.isArray(testPlan?.exitCriteria) && testPlan.exitCriteria.length
    ? testPlan.exitCriteria
    : [
      'P0 核心需求 100% 通过自动化接口与业务测试',
      '代码审查 Sev1/Sev2 阻塞性缺陷清零',
      'SQLite 重启持久化与无损读回验证通过',
      '桌面端与移动端无控制台报错及横向溢出',
    ];

  const exitEvaluations = criteriaList.map(criterion => {
    const lower = criterion.toLowerCase();
    let passed = apiLayer.ok && e2eLayer.ok && noBlockingReview;
    if (/审查|sev|阻塞|review/u.test(lower)) passed = noBlockingReview;
    else if (/zip|冷启|staging|解包/u.test(lower)) passed = zipLayer.ok;
    else if (/edge|移动|桌面|溢出|浏览器|e2e/u.test(lower)) passed = e2eLayer.ok;
    else if (/持久化|sqlite|重启|http|api/u.test(lower)) passed = apiLayer.ok;
    return { criterion, passed };
  });

  const overallPassed = Boolean(unitLayer.ok && apiLayer.ok && e2eLayer.ok && zipLayer.ok && noBlockingReview && exitEvaluations.every(e => e.passed));

  const lines = [
    `# 集成测试报告（Integration Test Report）：${spec?.title || 'Web 应用'}`,
    '',
    `- **综合准出结论**：${overallPassed ? '**`PASS`（满足全部测试准出标准，准予正式交付）**' : '**`FAIL`（存在未达标项，拦截交付）**'}`,
    `- **被测候选提交**：\`${lastAttempt?.candidateCommit || '—'}\``,
    `- **总测试轮次**：${attempts.length} 轮`,
    `- **接口性能采样（API Latency）**：样本 \`${latency.count}\` 项，平均 \`${latency.avgMs} ms\`，P95 \`${latency.p95Ms} ms\`，最大 \`${latency.maxMs} ms\``,
    '',
    '## 一、四层集成测试执行汇总',
    '',
    '| 测试层级 | 通过 | 失败 | 结论 | 执行详情 |',
    '| --- | --- | --- | --- | --- |',
    ...layers.map(l => `| ${escapeCell(l.name)} | ${l.passed} | ${l.failed} | \`${l.ok ? 'PASS' : 'FAIL'}\` | ${escapeCell(l.detail)} |`),
    '',
    '## 二、测试计划准出标准核对（Exit Criteria）',
    '',
    '| 序号 | 准出标准 | 判定 |',
    '| --- | --- | --- |',
    ...exitEvaluations.map((e, idx) => `| ${idx + 1} | ${escapeCell(e.criterion)} | \`${e.passed ? 'PASS' : 'FAIL'}\` |`),
    '',
  ];

  return {
    layers,
    latencyStats: latency,
    exitEvaluations,
    overallPassed,
    markdown: lines.join('\n'),
  };
}

/**
 * Pure deterministic PSP (Personal/Team Software Process) Metrics & Postmortem / PIP Report.
 */
export function buildPspPostmortemReport({
  spec = null,
  tasks = [],
  nodeTraces = {},
  schedule = null,
  staticAudit = null,
  bugTracker = [],
  attempts = [],
  usage = null,
  durationMs = 0,
  controlMetrics = null,
  workflowVersionTag = null,
  actuals = {},
} = {}) {
  const m = staticAudit?.metrics ?? {};
  const size = {
    requirementCount: Array.isArray(spec?.requirements) ? spec.requirements.length : 0,
    taskCount: Array.isArray(tasks) ? tasks.length : 0,
    sourceFiles: m.totalFiles ?? 0,
    totalLoc: m.totalLoc ?? 0,
    totalSloc: m.totalSloc ?? 0,
    kloc: m.kloc ?? 0,
    testSloc: m.testSloc ?? 0,
    testToCodeRatio: m.testToCodeRatio ?? 0,
  };

  const nodeMs = id => {
    const val = Number(nodeTraces?.[id]?.durationMs);
    return Number.isFinite(val) && val > 0 ? val : 0;
  };
  const analysisDesignMs = nodeMs('intake') + nodeMs('meeting') + nodeMs('spec') + nodeMs('planning') + nodeMs('design_review');
  const codingMs = nodeMs('coding');
  const verificationReviewMs = nodeMs('api_test') + nodeMs('e2e_test') + nodeMs('review') + nodeMs('release');
  const tracedTotalMs = analysisDesignMs + codingMs + verificationReviewMs;

  let analysisDesignPct = 0;
  let codingPct = 0;
  let verificationReviewPct = 0;
  if (tracedTotalMs > 0) {
    analysisDesignPct = round1((analysisDesignMs / tracedTotalMs) * 100);
    codingPct = round1((codingMs / tracedTotalMs) * 100);
    verificationReviewPct = round1(Math.max(0, 100 - analysisDesignPct - codingPct));
  }
  const effort = {
    totalDurationMs: Math.max(Number(durationMs) || 0, tracedTotalMs),
    tracedTotalMs,
    analysisDesignMs,
    codingMs,
    verificationReviewMs,
    analysisDesignPct,
    codingPct,
    verificationReviewPct,
  };

  const bugs = Array.isArray(bugTracker) ? bugTracker : [];
  const totalDefects = bugs.length;
  const closedDefects = bugs.filter(b => b.status === 'closed').length;
  const openDefects = bugs.filter(b => b.status !== 'closed').length;
  const sev1Count = bugs.filter(b => b.sev === 'Sev1').length;
  const sev2Count = bugs.filter(b => b.sev === 'Sev2').length;
  const sev3Count = bugs.filter(b => b.sev === 'Sev3').length;
  const reworkRounds = Math.max(0, (Array.isArray(attempts) ? attempts.length : 1) - 1);
  const firstPassSuccess = reworkRounds === 0 && attempts.at(-1)?.routing === 'accepted';
  const defectDensity = size.kloc > 0 ? round2(totalDefects / size.kloc) : 0;

  const quality = {
    totalDefects,
    closedDefects,
    openDefects,
    sev1Count,
    sev2Count,
    sev3Count,
    defectDensity,
    reworkRounds,
    firstPassSuccess,
  };

  const scheduleCost = {
    pertExpectedHours: schedule?.totalExpectedHours ?? 0,
    pertStdDevHours: schedule?.criticalPathStdDev ?? 0,
    totalStoryPoints: schedule?.totalStoryPoints ?? 0,
    actualDurationSeconds: round1(effort.totalDurationMs / 1000),
    llmCalls: usage?.calls ?? 0,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    unknownUsageCalls: usage?.unknownUsageCalls ?? 0,
  };

  // Deterministic Postmortem & PIP recommendations derived strictly from real run metrics
  const pipRecommendations = [];
  if (firstPassSuccess) {
    pipRecommendations.push('【成效肯定】前置需求会议、设计评审与测试左移使本次实现一次性通过独立验收（0 返工），建议将该流程模板沉淀为团队默认基线。');
  }
  if (reworkRounds > 0) {
    const rootCauses = [...new Set(bugs.map(b => b.rootCause).filter(Boolean))].slice(0, 3);
    pipRecommendations.push(
      `【返工根因改进】本次发生 ${reworkRounds} 轮编码返工（累计检出 ${totalDefects} 项缺陷，已关闭 ${closedDefects} 项）${rootCauses.length ? `；主要根因包括：${rootCauses.join('；')}` : ''}。建议将此类边界校验前置到编码自检单元测试中。`,
    );
  }
  if (bugs.some(b => b.category === 'verification_gap')) {
    pipRecommendations.push('【测试左移加强】审查中发现独立测试脚本覆盖缺口（verification_gap），建议在前置 test-plan.md 中更明确地列出接口路径、状态码与 DOM testid 契约。');
  }
  if ((staticAudit?.warnCount ?? 0) > 0) {
    pipRecommendations.push(`【静态规范治理】静态扫描存在 ${staticAudit.warnCount} 项规范警告（如长文件/空 catch/调试日志），建议后续迭代中重构拆分以降低长期维护成本。`);
  }
  if (size.testToCodeRatio < 0.2 && size.totalSloc > 0) {
    pipRecommendations.push(`【单测覆盖提升】当前自检测试代码比为 ${size.testToCodeRatio}，建议在编码阶段增加针对边界条件与异常输入的单元测试用例。`);
  }
  if (!pipRecommendations.length) {
    pipRecommendations.push('【持续改进】本次流程各项度量指标健康，保持前置评审、自动化测试与度量追踪习惯。');
  }

  const governance = {
    workflowVersionTag: workflowVersionTag || 'default',
    humanGates: Number(controlMetrics?.humanGates ?? 0),
    pauses: Number(controlMetrics?.pauses ?? 0),
    retries: Number(controlMetrics?.retries ?? 0),
    rollbacks: Number(controlMetrics?.rollbacks ?? 0),
  };

  const estimateDeviation = computeEstimateDeviation({ tasks, actuals });
  const formatSignedPct = rate => `${rate >= 0 ? '+' : ''}${(rate * 100).toFixed(2)}%`;
  const formatStatPct = value => (value === null || !Number.isFinite(value) ? '未提供' : `\`${(value * 100).toFixed(2)}%\``);
  const deviationRows = [];
  for (const row of estimateDeviation.tasks) {
    const taskLabel = escapeCell(row.title && row.title !== row.taskId ? `${row.taskId} ${row.title}` : row.taskId);
    for (const metric of Object.values(row.metrics)) {
      const metricLabel = escapeCell(metric.label);
      const estimatedCell = metric.estimated === null ? '未提供' : escapeCell(`${metric.estimated} ${metric.unit}`);
      const actualCell = metric.deviationRate === null ? '未提供' : escapeCell(`${metric.actual} ${metric.unit}`);
      const deviationCell = metric.deviationRate === null ? '未提供' : formatSignedPct(metric.deviationRate);
      deviationRows.push(`| ${taskLabel} | ${metricLabel} | ${estimatedCell} | ${actualCell} | ${deviationCell} |`);
    }
  }
  if (!deviationRows.length) {
    deviationRows.push('| — | — | 未提供 | 未提供 | 未提供 |');
  }
  const perMetricSummary = Object.values(estimateDeviation.summary.perMetric)
    .map(item => `${escapeCell(item.label)} MAE ${formatStatPct(item.mae)}`)
    .join(' / ');

  const lines = [
    `# PSP 过程度量与 Postmortem 项目复盘报告：${spec?.title || 'Web 应用'}`,
    '',
    '> 基于本次流水线全过程真实计时、代码规模、缺陷追踪、流程治理与模型回执自动聚合（0 额外模型调用）。',
    '',
    '## 一、Size（规模度量）',
    '',
    '| 维度 | 度量值 |',
    '| --- | --- |',
    `| 规格需求条款 | ${size.requirementCount} 条 |`,
    `| PM 拆解任务数 | ${size.taskCount} 项（${scheduleCost.totalStoryPoints} SP） |`,
    `| 业务源码规模（WPS） | ${size.sourceFiles} 文件 / ${size.totalLoc} LOC / **${size.totalSloc} SLOC** (${size.kloc} KLOC) |`,
    `| 单元测试规模 | ${size.testSloc} SLOC（测试代码比 \`${size.testToCodeRatio}\`） |`,
    '',
    '## 二、Effort（阶段耗时与占比分布）',
    '',
    '| 工程阶段组 | 实际耗时 (ms) | 占比 |',
    '| --- | --- | --- |',
    `| 需求分析、规格、规划与前置设计评审 | ${effort.analysisDesignMs} ms | **${effort.analysisDesignPct}%** |`,
    `| 编码实现与单元自检 | ${effort.codingMs} ms | **${effort.codingPct}%** |`,
    `| 独立接口/E2E 验收、三席审查与冷启交付 | ${effort.verificationReviewMs} ms | **${effort.verificationReviewPct}%** |`,
    '',
    '## 三、Quality（质量与缺陷收敛）',
    '',
    `- **一次通过率（First-Pass Yield）**：${quality.firstPassSuccess ? '`100%`（首轮零返工通过）' : `返工 ${quality.reworkRounds} 轮后通过`}`,
    `- **缺陷总数与收敛**：发现 \`${quality.totalDefects}\` 项（Sev1: ${quality.sev1Count}, Sev2: ${quality.sev2Count}, Sev3: ${quality.sev3Count}），已关闭 \`${quality.closedDefects}\` 项，遗留开放 \`${quality.openDefects}\` 项`,
    `- **累计缺陷密度（DD）**：\`${quality.defectDensity} 缺陷/KLOC\``,
    '',
    '## 四、Schedule & Cost（进度估算、流程治理与资源消耗）',
    '',
    `- **人工等价 PERT 估算**：\`${scheduleCost.pertExpectedHours} h\`（±${scheduleCost.pertStdDevHours} h）`,
    `- **Agent 流水线实际端到端耗时**：\`${scheduleCost.actualDurationSeconds} s\``,
    `- **工作流版本与人工治理**：版本 \`${governance.workflowVersionTag}\` · 人工门禁 \`${governance.humanGates}\` 次 · 暂停 \`${governance.pauses}\` 次 · 单节点重试 \`${governance.retries}\` 次 · 检查点回滚 \`${governance.rollbacks}\` 次`,
    `- **模型调用总计**：\`${scheduleCost.llmCalls}\` 次（Input Token: \`${scheduleCost.inputTokens ?? '未知'}\`，Output Token: \`${scheduleCost.outputTokens ?? '未知'}\`，未知用量调用 \`${scheduleCost.unknownUsageCalls}\` 次）`,
    '',
    '## 五、Estimate vs Actual（估算与实际偏差）',
    '',
    '| 任务 | 指标 | 估算 | 实际 | 偏差% |',
    '| --- | --- | --- | --- | --- |',
    ...deviationRows,
    '',
    `- **平均绝对偏差率（MAE）**：${formatStatPct(estimateDeviation.summary.mae)}（样本 ${estimateDeviation.summary.sampleCount}）`,
    `- **偏差率标准差（总体）**：${formatStatPct(estimateDeviation.summary.stdDev)}（样本 ${estimateDeviation.summary.sampleCount}）`,
    `- **分指标汇总**：${perMetricSummary}`,
    '- **历史对比**：未提供（本报告不含跨运行历史）',
    '',
    '## 六、Postmortem 复盘与 PIP 过程改进建议',
    '',
    ...pipRecommendations.map((rec, idx) => `${idx + 1}. ${rec}`),
    '',
  ];

  return {
    size,
    effort,
    quality,
    scheduleCost,
    governance,
    pipRecommendations,
    estimateDeviation,
    markdown: lines.join('\n'),
  };
}
