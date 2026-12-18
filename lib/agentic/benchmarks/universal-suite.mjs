export const UNIVERSAL_BENCHMARK_SUITE = Object.freeze([
  Object.freeze({
    id: 'bench-0-borrowing-desk',
    tier: 'regression',
    name: '社团器材借用台（原有能力回归基线）',
    archetype: 'web-fullstack',
    stackHint: 'node-zero-dep-web',
    targetLevel: 'L3_DOMAIN_ACCEPTANCE',
    focus: ['回归防退化', '分阶段并行', 'SQLite 持久化', 'Playwright E2E'],
  }),
  Object.freeze({
    id: 'bench-a0-python-stdlib-web',
    tier: 'baseline',
    name: 'Python 标准库 HTTP + SQLite + 原生前端库存看板（轻量全栈基线）',
    archetype: 'web-fullstack',
    stackHint: 'python-stdlib-web',
    targetLevel: 'L3_DOMAIN_ACCEPTANCE',
    focus: ['公共契约冻结', '原生进程启动', '真实浏览器业务交互验收', 'SQLite 重启持久化'],
  }),
  Object.freeze({
    id: 'bench-a-react-fastapi',
    tier: 'core',
    name: 'React + FastAPI 前后端分离库存看板（真实跨栈全流程）',
    archetype: 'web-fullstack',
    stackHint: 'react-fastapi-split',
    targetLevel: 'L3_DOMAIN_ACCEPTANCE',
    focus: ['公共契约冻结', '双进程本地多源', '真实交互 Playwright E2E', '完整工作流跨语言并行开发'],
  }),
  Object.freeze({
    id: 'bench-b-brownfield-repo',
    tier: 'core',
    name: '中型存量 Node/TS Git 仓库增量功能与修 Bug',
    archetype: 'generic-repo',
    stackHint: 'brownfield-node-ts',
    targetLevel: 'L2_ENGINEERING',
    focus: ['项目自动摸底', '干跑验证清单', '隔离 worktree 交付', '原仓防回归'],
  }),
  Object.freeze({
    id: 'bench-c-python-cli',
    tier: 'core',
    name: 'Python CSV 批量清洗与统计 CLI',
    archetype: 'cli-tool',
    stackHint: 'python-cli',
    targetLevel: 'L3_DOMAIN_ACCEPTANCE',
    focus: ['非 Web 去耦合', 'CLI 参数与退出码契约', '文件副作用验真'],
  }),
  Object.freeze({
    id: 'bench-d-go-api',
    tier: 'extended',
    name: 'Go 高并发工单 REST API 服务',
    archetype: 'api-service',
    stackHint: 'go-gin-api',
    targetLevel: 'L3_DOMAIN_ACCEPTANCE',
    focus: ['编译型语言构建', '并发一致性', 'HTTP 业务契约'],
  }),
  Object.freeze({
    id: 'bench-e-electron-app',
    tier: 'extended',
    name: 'Electron 本地离线笔记桌面应用',
    archetype: 'desktop-app',
    stackHint: 'electron-react-sqlite',
    targetLevel: 'L2_ENGINEERING',
    focus: ['L1/L2 诚实分级', '未验证桌面范围透明披露'],
  }),
]);

function roundPct(count, total) {
  if (!total) return 0;
  return Math.round((count / total) * 1000) / 10;
}

function reachedLevelAtLeast(actual, minLevel) {
  const rank = { L1_EXECUTION: 1, L2_ENGINEERING: 2, L3_DOMAIN_ACCEPTANCE: 3 };
  return (rank[actual] || 0) >= (rank[minLevel] || 0);
}

function summarizeArchetypeBuckets(runs) {
  const buckets = new Map();
  for (const run of runs) {
    const key = String(run.archetype || 'unknown');
    const cur = buckets.get(key) || { total: 0, passed: 0, falsePasses: 0 };
    cur.total += 1;
    if (run.hiddenAcceptancePassed) cur.passed += 1;
    if (run.platformReportedPass && !run.hiddenAcceptancePassed) cur.falsePasses += 1;
    buckets.set(key, cur);
  }
  return Object.fromEntries(buckets.entries());
}

/**
 * Aggregate objective cross-project generalization metrics over benchmark runs.
 * Explicitly tracks false-pass rate (platform claimed pass while hidden acceptance failed).
 * @param {any[]} runs
 */
export function scoreUniversalBenchmarkRuns(runs = []) {
  const list = Array.isArray(runs) ? runs : [];
  const total = list.length;
  const l1Count = list.filter(r => reachedLevelAtLeast(r.verificationLevel, 'L1_EXECUTION')).length;
  const l2Count = list.filter(r => reachedLevelAtLeast(r.verificationLevel, 'L2_ENGINEERING')).length;
  const l3Count = list.filter(r => reachedLevelAtLeast(r.verificationLevel, 'L3_DOMAIN_ACCEPTANCE')).length;
  const firstPassCount = list.filter(r => r.hiddenAcceptancePassed && Number(r.attempts || 1) === 1).length;
  const zeroHumanCount = list.filter(r => r.hiddenAcceptancePassed && Number(r.humanInterventions || 0) === 0).length;
  const falsePassCount = list.filter(r => r.platformReportedPass && !r.hiddenAcceptancePassed).length;
  const totalDurationMs = list.reduce((sum, r) => sum + Number(r.durationMs || 0), 0);
  const totalCalls = list.reduce((sum, r) => sum + Number(r.modelCalls || 0), 0);

  return {
    totalRuns: total,
    l1RatePct: roundPct(l1Count, total),
    l2RatePct: roundPct(l2Count, total),
    l3RatePct: roundPct(l3Count, total),
    firstPassSuccessRatePct: roundPct(firstPassCount, total),
    zeroHumanInterventionRatePct: roundPct(zeroHumanCount, total),
    falsePassCount,
    falsePassRatePct: roundPct(falsePassCount, total),
    averageDurationMs: total ? Math.round(totalDurationMs / total) : 0,
    totalModelCalls: totalCalls,
    perArchetype: summarizeArchetypeBuckets(list),
  };
}

export function renderBenchmarkScorecardMarkdown(scorecard) {
  return [
    '# Taskflow 跨项目通用性评测汇总',
    '',
    `- **评测题数**：${scorecard.totalRuns}`,
    `- **验收等级达成率**：L1 \`${scorecard.l1RatePct}%\` / L2 \`${scorecard.l2RatePct}%\` / L3 \`${scorecard.l3RatePct}%\``,
    `- **一次性通过率**：\`${scorecard.firstPassSuccessRatePct}%\``,
    `- **零人工干预通过率**：\`${scorecard.zeroHumanInterventionRatePct}%\``,
    `- **错误放行（假通过）率**：\`${scorecard.falsePassRatePct}%\`（${scorecard.falsePassCount} 次）`,
    `- **平均耗时 / 累计模型调用**：${scorecard.averageDurationMs} ms / ${scorecard.totalModelCalls} 次`,
  ].join('\n');
}
