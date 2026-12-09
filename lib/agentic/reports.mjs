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
  const browserExecuted = lastAttempt
    ? (lastAttempt.browser?.passed ?? 0) + (lastAttempt.browser?.failed ?? 0) > 0 && !lastAttempt.browser?.skipped
    : false;
  const e2ePassed = lastAttempt
    ? browserExecuted && (lastAttempt.browser?.failed ?? 0) === 0 && (lastAttempt.browser?.passed ?? 0) > 0
    : false;
  const blockingIssues = review?.blockingCodeDefects ?? [];
  const hasOpenBlocking = (review?.openBlockingIssues ?? 0) > 0;

  const rows = reqs.map(req => {
    const matchedPrd = prdItems.find(p =>
      (req.prdId && p.id === req.prdId)
      || (p.title && req.title && (req.title.includes(p.title) || p.title.includes(req.title))),
    ) ?? null;

    const linkedTasks = taskList.filter(t => Array.isArray(t.requirementIds) && t.requirementIds.includes(req.id));
    const taskIds = linkedTasks.map(t => t.id);

    const plannedFiles = [...new Set(linkedTasks.flatMap(t => t.writePaths ?? t.suggestedFiles ?? []))];
    const implementedFiles = plannedFiles.filter(p => actualFileSet.has(p));
    const sourceLinkStatus = implementedFiles.length > 0 ? 'linked' : 'unlinked';

    const tmRows = testMatrix.filter(tm => tm.reqId === req.id);
    const tmIds = tmRows.map(tm => tm.id);

    const mentionedInBlocking = blockingIssues.some(b =>
      `${b.title || ''} ${b.detail || ''}`.includes(req.id),
    );

    let status = 'uncovered';
    if (taskIds.length === 0 || implementedFiles.length === 0) {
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
      ? (browserExecuted
        ? `Edge ${lastAttempt.browser.passed}/${lastAttempt.browser.passed + lastAttempt.browser.failed}`
        : 'Edge skipped')
      : '未执行';

    return {
      prdId: matchedPrd?.id || '—',
      reqId: req.id,
      reqTitle: req.title,
      priority: matchedPrd?.priority || req.priority || 'P0',
      taskIds,
      sourceFiles: implementedFiles,
      sourceLinkStatus,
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
      `| \`${escapeCell(r.prdId)}\` | \`${escapeCell(r.reqId)}\` | **${escapeCell(r.priority)}** | ${escapeCell(r.reqTitle)} | ${escapeCell(r.taskIds.join(', ') || '—')} | ${escapeCell(r.sourceFiles.join(', ') || 'unlinked')} | ${escapeCell(r.testMatrixIds.join(', ') || '—')} | ${escapeCell(r.executionSummary)} | **${statusLabel(r.status)}** |`,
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
  rtm = null,
} = {}) {
  const lastAttempt = Array.isArray(attempts) ? attempts.at(-1) : null;
  const latency = apiLatencyStats ?? computeLatencyStats(lastAttempt?.http?.cases ?? []);

  const hasSelfCheck = Boolean(lastAttempt?.selfCheck && typeof lastAttempt.selfCheck === 'object');
  const unitLayer = {
    name: 'L1 · 单元测试与自检（Coding Self-Check）',
    passed: hasSelfCheck ? (lastAttempt.selfCheck.testsPassed ?? 0) : 0,
    failed: hasSelfCheck ? (lastAttempt.selfCheck.testsFailed ?? 0) : 0,
    status: hasSelfCheck ? (lastAttempt.selfCheck.ok ? 'passed' : 'failed') : 'no_data',
    ok: hasSelfCheck ? Boolean(lastAttempt.selfCheck.ok) : false,
    detail: hasSelfCheck
      ? `单测 ${lastAttempt.selfCheck.testsPassed} 通过 / ${lastAttempt.selfCheck.testsFailed} 失败，冒烟=${lastAttempt.selfCheck.smokeOk ? 'OK' : 'FAIL'}`
      : '无数据',
  };

  const apiTotal = (lastAttempt?.http?.passed ?? 0) + (lastAttempt?.http?.failed ?? 0);
  const apiOk = Boolean(lastAttempt && (lastAttempt.http?.failed ?? 0) === 0 && (lastAttempt.http?.passed ?? 0) > 0);
  const apiLayer = {
    name: 'L2 · 自动化接口与 SQLite 重启持久化测试（HTTP）',
    passed: lastAttempt?.http?.passed ?? 0,
    failed: lastAttempt?.http?.failed ?? 0,
    status: apiTotal === 0 ? 'skipped' : (apiOk ? 'passed' : 'failed'),
    ok: apiOk,
    detail: apiTotal > 0
      ? `HTTP ${lastAttempt?.http?.passed ?? 0} 通过 / ${lastAttempt?.http?.failed ?? 0} 失败；平均耗时 ${latency.avgMs}ms，P95 ${latency.p95Ms}ms`
      : '无数据',
  };

  const e2eTotal = (lastAttempt?.browser?.passed ?? 0) + (lastAttempt?.browser?.failed ?? 0);
  const e2eSkipped = !lastAttempt?.browser || Boolean(lastAttempt.browser.skipped) || e2eTotal === 0;
  const e2eOk = !e2eSkipped && (lastAttempt.browser.failed ?? 0) === 0 && (lastAttempt.browser.passed ?? 0) > 0;
  const e2eLayer = {
    name: 'L3 · 真实 Edge 桌面/窄屏端到端集成测试（E2E）',
    passed: e2eSkipped ? 0 : (lastAttempt.browser.passed ?? 0),
    failed: e2eSkipped ? 0 : (lastAttempt.browser.failed ?? 0),
    status: e2eSkipped ? 'skipped' : (e2eOk ? 'passed' : 'failed'),
    ok: e2eOk,
    detail: !e2eSkipped
      ? `桌面 1280×800 + 窄屏 390×844 共 ${lastAttempt.browser.passed} 通过 / ${lastAttempt.browser.failed} 失败`
      : '浏览器测试已跳过（不计入通过）',
  };

  const zipStatus = !releaseVerification
    ? 'pending'
    : (releaseVerification.status === 'checks_passed' ? 'passed' : 'failed');
  const zipLayer = {
    name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
    passed: zipStatus === 'passed' ? 1 : 0,
    failed: zipStatus === 'failed' ? 1 : 0,
    status: zipStatus,
    ok: zipStatus === 'passed',
    detail: !releaseVerification
      ? '待执行干净目录 ZIP 冷启动复验'
      : zipStatus === 'passed'
        ? `冷启动 ${releaseVerification.coldStart?.skipped ? '跳过' : `HTTP ${releaseVerification.coldStart?.httpStatus} / STOP_CONFIRMED`}，复验 HTTP ${releaseVerification.http?.passed ?? 0}、Edge ${releaseVerification.browserSuite?.passed ?? 0} 通过`
        : (releaseVerification.error || '复验未通过'),
  };

  const layers = [unitLayer, apiLayer, e2eLayer, zipLayer];
  const noBlockingReview = (lastAttempt?.review?.openBlockingIssues ?? 0) === 0 && lastAttempt?.review?.verdict === 'pass';

  const rtmRows = Array.isArray(rtm?.rows) ? rtm.rows : [];
  const p0Rows = rtmRows.filter(r => r.priority === 'P0');
  const allP0Verified = p0Rows.length > 0
    ? p0Rows.every(r => r.status === 'verified')
    : apiLayer.ok;

  const gateChecks = {
    p0_verified: allP0Verified,
    unit_passed: unitLayer.status === 'passed' && unitLayer.ok,
    api_passed: apiLayer.status === 'passed' && apiLayer.ok,
    e2e_not_skipped: e2eLayer.status === 'passed' && e2eLayer.ok,
    no_blocking_review: noBlockingReview,
    zip_verified: zipLayer.status === 'passed' && zipLayer.ok,
  };

  const defaultStructuredCriteria = [
    { id: 'p0_verified', key: 'p0_verified', criterion: '所有 P0 核心需求为 verified（通过验证）' },
    { id: 'no_blocking_review', key: 'no_blocking_review', criterion: '代码审查开放阻塞问题为 0 且结论为 pass' },
    { id: 'e2e_not_skipped', key: 'e2e_not_skipped', criterion: 'E2E 浏览器测试不允许跳过且全部通过' },
    { id: 'api_passed', key: 'api_passed', criterion: '自动化接口与持久化测试全部通过' },
    { id: 'zip_verified', key: 'zip_verified', criterion: '干净目录 ZIP 冷启动复验通过' },
  ];

  const customCriteria = Array.isArray(testPlan?.exitCriteria) ? testPlan.exitCriteria : [];
  const hasStructuredCustom = customCriteria.length > 0 && customCriteria.every(item => item && typeof item === 'object' && typeof item.key === 'string');
  const activeCriteria = hasStructuredCustom ? customCriteria : defaultStructuredCriteria;

  const exitEvaluations = activeCriteria.map(item => {
    const key = String(item.key);
    const hasGate = Object.prototype.hasOwnProperty.call(gateChecks, key);
    return {
      id: item.id || key,
      key,
      criterion: String(item.criterion || item.label || key),
      passed: hasGate ? Boolean(gateChecks[key]) : false,
    };
  });

  const overallPassed = Boolean(
    unitLayer.ok
    && apiLayer.ok
    && e2eLayer.ok
    && zipLayer.ok
    && noBlockingReview
    && exitEvaluations.every(e => e.passed),
  );

  const layerStatusTag = layer => {
    if (layer.status === 'skipped') return 'SKIPPED';
    if (layer.status === 'no_data') return 'NO_DATA';
    if (layer.status === 'pending') return 'PENDING';
    return layer.ok ? 'PASS' : 'FAIL';
  };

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
    ...layers.map(l => `| ${escapeCell(l.name)} | ${l.passed} | ${l.failed} | \`${layerStatusTag(l)}\` | ${escapeCell(l.detail)} |`),
    '',
    '## 二、测试计划准出标准核对（Exit Criteria）',
    '',
    '| 序号 | 准出项 ID | 准出标准 | 判定 |',
    '| --- | --- | --- | --- |',
    ...exitEvaluations.map((e, idx) => `| ${idx + 1} | \`${escapeCell(e.id)}\` | ${escapeCell(e.criterion)} | \`${e.passed ? 'PASS' : 'FAIL'}\` |`),
    '',
  ];

  return {
    layers,
    latencyStats: latency,
    exitCriteria: gateChecks,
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

  // Data-backed PIP facts & action items (no hardcoded causal template claims)
  const rootCauseCounts = new Map();
  for (const bug of bugs) {
    const cause = String(bug?.rootCause || '').trim();
    if (!cause) continue;
    rootCauseCounts.set(cause, (rootCauseCounts.get(cause) ?? 0) + 1);
  }
  const rankedRootCauses = [...rootCauseCounts.entries()].sort((a, b) => b[1] - a[1]);
  const topRootCause = rankedRootCauses[0] ?? null;

  const pipRecommendations = [];
  if (reworkRounds > 0) {
    pipRecommendations.push(
      `【返工根因改进】实际返工轮次：${reworkRounds} 轮（记录缺陷 ${totalDefects} 项，已关闭 ${closedDefects} 项，开放 ${openDefects} 项）${topRootCause ? `；最高频根因：「${topRootCause[0]}」（${topRootCause[1]} 次），建议将该类检查加入编码自检单测` : ''}。`,
    );
  } else {
    pipRecommendations.push(
      `【返工统计】实际返工轮次：0 轮（记录缺陷 ${totalDefects} 项，已关闭 ${closedDefects} 项，开放 ${openDefects} 项）。`,
    );
  }
  if (topRootCause && reworkRounds === 0) {
    pipRecommendations.push(
      `【高频根因】记录缺陷最高频根因：「${topRootCause[0]}」（${topRootCause[1]} 次），建议纳入后续检查清单。`,
    );
  }
  if ((staticAudit?.warnCount ?? 0) > 0) {
    pipRecommendations.push(
      `【静态检查指标】静态扫描记录 ${staticAudit.warnCount} 项警告，建议按扫描明细逐项清理。`,
    );
  }
  if (size.totalSloc > 0) {
    pipRecommendations.push(
      `【测试规模指标】单元测试 ${size.testSloc} SLOC / 业务源码 ${size.totalSloc} SLOC（测试代码比 ${size.testToCodeRatio}）${size.testToCodeRatio < 0.2 ? '，低于 0.2 阈值，建议补充边界与异常单测' : ''}。`,
    );
  }

  const governance = {
    workflowVersionTag: workflowVersionTag || 'default',
    humanGates: Number(controlMetrics?.humanGates ?? 0),
    pauses: Number(controlMetrics?.pauses ?? 0),
    retries: Number(controlMetrics?.retries ?? 0),
    rollbacks: Number(controlMetrics?.rollbacks ?? 0),
  };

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
    '## 五、Postmortem 复盘与 PIP 过程改进建议',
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
    markdown: lines.join('\n'),
  };
}
