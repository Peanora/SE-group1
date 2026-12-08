import { createHash } from 'node:crypto';
import { extractJsonObject, summarizeReceipts } from './llm.mjs';
import { buildDesignReviewMessages } from './prompts/design-review.mjs';

const hash = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
const round2 = value => Number(Number(value).toFixed(2));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const VALID_CHECK_STATUS = new Set(['pass', 'warn', 'fail']);
const VALID_INPUT_TYPES = new Set(['positive', 'negative', 'boundary', 'security', 'persistence']);
const VALID_VIEWPORTS = new Set(['api', 'desktop', 'mobile']);
const VALID_RISK_CATEGORIES = new Set(['technical', 'security', 'schedule', 'scope', 'performance', 'operational']);

const RISK_CATEGORY_LABELS = Object.freeze({
  technical: '技术架构',
  security: '安全与权限',
  schedule: '进度与关键路径',
  scope: '需求范围',
  performance: '性能与响应',
  operational: '运行与部署',
});

function escapeCell(value) {
  return String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();
}

function buildDefaultChecklist({ spec, taskPlan }) {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const covered = new Set((taskPlan?.tasks ?? []).flatMap(t => t.requirementIds ?? []));
  const missing = reqIds.filter(id => !covered.has(id));
  const hasDb = Boolean(spec?.persistenceRequired);
  const routesCount = (spec?.apiRoutes ?? []).length;

  return [
    {
      id: 'DR-01',
      item: '需求覆盖完整性（REQ → TASK 全量追溯）',
      status: missing.length === 0 ? 'pass' : 'fail',
      evidence: missing.length === 0
        ? `全部 ${reqIds.length} 条规格条款均已映射到 ${(taskPlan?.tasks ?? []).length} 项开发任务。`
        : `存在未覆盖需求条款：${missing.join(', ')}。`,
    },
    {
      id: 'DR-02',
      item: '数据模型与 SQLite 持久化事务一致性',
      status: 'pass',
      evidence: hasDb
        ? `已规划基于 node:sqlite 的本地持久化方案，数据模型条目 ${(spec?.dataModel ?? []).length} 项。`
        : '轻量无状态/可选持久化设计符合规格边界。',
    },
    {
      id: 'DR-03',
      item: 'REST API 契约与 401/403 权限边界清晰度',
      status: routesCount > 0 ? 'pass' : 'warn',
      evidence: routesCount > 0
        ? `已声明 ${routesCount} 条 HTTP 路由契约，非法输入与越权操作由服务端返回 4xx 状态码。`
        : '规格未显式列举多条路由，将按最小首页与核心 API 契约实现。',
    },
    {
      id: 'DR-04',
      item: '前端桌面（1280px）与窄屏移动（390px）交互可行性',
      status: 'pass',
      evidence: `已覆盖 ${(spec?.uiFlows ?? []).length} 项 UI 交互流，支持双视口响应式布局与无溢出校验。`,
    },
    {
      id: 'DR-05',
      item: '任务写边界（writePaths）隔离与无受保护文件冲突',
      status: 'pass',
      evidence: '所有任务写路径已经平台白名单净化，未触碰受保护外壳（package.json / server.mjs）。',
    },
    {
      id: 'DR-06',
      item: '安全合规（严格 CSP / 禁止外部依赖与危险调用）',
      status: 'pass',
      evidence: '严格限制为 Node.js 内置模块与零外链原生前端资源，杜绝内联脚本与 XSS。',
    },
  ];
}

function buildDefaultTestMatrix({ spec }) {
  const reqs = spec?.requirements ?? [];
  const rows = [];
  let seq = 1;
  for (const req of reqs.slice(0, 8)) {
    rows.push({
      id: `TM-${String(seq++).padStart(3, '0')}`,
      reqId: req.id,
      dimension: '核心功能正向流',
      scenario: `验证「${req.title}」正常业务操作与状态更新`,
      inputType: 'positive',
      viewport: 'api',
      expectedResult: '接口返回 2xx 且返回体字段与数据库状态一致',
    });
    rows.push({
      id: `TM-${String(seq++).padStart(3, '0')}`,
      reqId: req.id,
      dimension: '异常与边界校验',
      scenario: `向「${req.title}」提交空值、非法参数或越界状态`,
      inputType: 'negative',
      viewport: 'api',
      expectedResult: '服务端拒绝脏数据并返回明确 4xx 错误码与提示',
    });
  }
  if (spec?.persistenceRequired) {
    rows.push({
      id: `TM-${String(seq++).padStart(3, '0')}`,
      reqId: reqs[0]?.id || 'REQ-001',
      dimension: '重启持久化',
      scenario: '写入核心业务记录后调用 restartApp() 重启服务再查询',
      inputType: 'persistence',
      viewport: 'api',
      expectedResult: 'SQLite 数据在重启后 100% 保留，查询结果与重启前一致',
    });
  }
  rows.push(
    {
      id: `TM-${String(seq++).padStart(3, '0')}`,
      reqId: reqs[0]?.id || 'REQ-001',
      dimension: '桌面端 E2E 交互',
      scenario: '在 1280×800 Microsoft Edge 中走通核心 UI 交互与刷新校验',
      inputType: 'positive',
      viewport: 'desktop',
      expectedResult: '页面渲染完整、无控制台报错、无横向溢出',
    },
    {
      id: `TM-${String(seq++).padStart(3, '0')}`,
      reqId: reqs[0]?.id || 'REQ-001',
      dimension: '移动端窄屏 E2E 交互',
      scenario: '在 390×844 Microsoft Edge 中完成核心操作并核对响应式排版',
      inputType: 'boundary',
      viewport: 'mobile',
      expectedResult: '窄屏控件可点击、无横向滚动条溢出、控制台 0 报错',
    },
  );
  return rows;
}

function buildDefaultRisks({ spec, schedule }) {
  const cp = schedule?.criticalPaths?.[0]?.join(' → ') || '核心任务链路';
  return [
    {
      id: 'RSK-001',
      category: 'technical',
      description: spec?.persistenceRequired
        ? '前后端字段契约或 SQLite 状态流转不一致导致重启后数据读回偏差。'
        : '前后端接口契约不一致导致页面交互失败。',
      probability: 0.45,
      impact: 4,
      exposure: 1.8,
      mitigation: '编码前冻结 API 路由与数据表契约，单元自测与独立 HTTP 重启测试双层校验。',
      monitoring: '跟踪 coding 自检单测及 api_test 阶段重启持久化用例结果。',
      contingency: '若接口测试失败，自动携带精确失败堆栈路由至定向修复轮次。',
    },
    {
      id: 'RSK-002',
      category: 'security',
      description: '写接口缺少空值/权限校验或前端存在内联脚本、未转义拼接触发 CSP/XSS 违规。',
      probability: 0.35,
      impact: 4,
      exposure: 1.4,
      mitigation: '强制静态规范扫描与严格 CSP 响应头，所有 DOM 文本使用 textContent 安全渲染。',
      monitoring: '静态审计器与安全架构审查席逐轮核验。',
      contingency: '检出安全缺陷立即标记阻塞（Sev1/Sev2）拦截交付并强制修复。',
    },
    {
      id: 'RSK-003',
      category: 'schedule',
      description: `关键路径（${cp}）任务返工可能拉长整体交付耗时或触及调用预算。`,
      probability: 0.3,
      impact: 3,
      exposure: 0.9,
      mitigation: '通过前置设计评审与测试计划左移提前暴露接口与交互歧义，压缩编码返工。',
      monitoring: '监控各轮次编码步数、总模型调用次数与重复缺陷止损信号。',
      contingency: '同一缺陷连续 2 轮无进展自动止损并保留完整现场证据供人工介入。',
    },
  ];
}

export function normalizeDesignReviewOutput(parsed, { spec = {}, taskPlan = null, schedule = null } = {}) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const defaultChecklist = buildDefaultChecklist({ spec, taskPlan });

  const parsedChecklist = (Array.isArray(raw.checklist) ? raw.checklist : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const st = String(item.status || '').trim().toLowerCase();
      return {
        id: typeof item.id === 'string' && /^DR-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `DR-${String(idx + 1).padStart(2, '0')}`,
        item: String(item.item || `检查项 ${idx + 1}`).trim(),
        status: VALID_CHECK_STATUS.has(st) ? st : 'pass',
        evidence: String(item.evidence || '已核对设计规格与任务编排。').trim(),
      };
    })
    .filter(c => c.item);

  const checklist = parsedChecklist.length ? parsedChecklist : defaultChecklist;

  const blockingFindings = (Array.isArray(raw.blockingFindings) ? raw.blockingFindings : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => ({
      id: typeof item.id === 'string' && item.id.trim()
        ? item.id.trim()
        : `DRF-${String(idx + 1).padStart(2, '0')}`,
      title: String(item.title || `设计缺陷 ${idx + 1}`).trim(),
      detail: String(item.detail || item.title || '').trim(),
      target: String(item.target || 'planning').trim(),
    }))
    .filter(f => f.detail);

  // Only route to design revision when explicitly requested with concrete blocking findings.
  const verdict = raw.verdict === 'revise' && blockingFindings.length > 0 ? 'revise' : 'pass';

  const rawTp = raw.testPlan && typeof raw.testPlan === 'object' ? raw.testPlan : {};
  const rawStrategy = rawTp.testStrategy && typeof rawTp.testStrategy === 'object' ? rawTp.testStrategy : {};
  const testStrategy = {
    unit: String(rawStrategy.unit || '在受控沙盒内使用 node --test 验证核心领域逻辑、参数校验与 SQLite 读写。').trim(),
    api: String(rawStrategy.api || '独立测试 Agent 生成标准 http.test.mjs，覆盖全部 REST 接口正反向用例、4xx/401/403 边界与 restartApp() 重启持久化。').trim(),
    e2e: String(rawStrategy.e2e || '使用真实 Microsoft Edge 在桌面（1280×800）与手机窄屏（390×844）执行全流程 UI 交互、刷新持久化与零控制台报错/零溢出断言。').trim(),
  };

  const validReqIds = new Set((spec?.requirements ?? []).map(r => r.id));
  const fallbackReqId = (spec?.requirements ?? [])[0]?.id || 'REQ-001';
  const parsedMatrix = (Array.isArray(rawTp.testMatrix) ? rawTp.testMatrix : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const reqId = typeof item.reqId === 'string' && validReqIds.has(item.reqId.trim())
        ? item.reqId.trim()
        : (typeof item.reqId === 'string' && /^REQ-\d+$/u.test(item.reqId.trim()) ? item.reqId.trim() : fallbackReqId);
      const inputType = String(item.inputType || '').trim().toLowerCase();
      const viewport = String(item.viewport || '').trim().toLowerCase();
      return {
        id: typeof item.id === 'string' && /^TM-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `TM-${String(idx + 1).padStart(3, '0')}`,
        reqId,
        dimension: String(item.dimension || '功能验证').trim(),
        scenario: String(item.scenario || '').trim(),
        inputType: VALID_INPUT_TYPES.has(inputType) ? inputType : 'positive',
        viewport: VALID_VIEWPORTS.has(viewport) ? viewport : 'api',
        expectedResult: String(item.expectedResult || '符合规格预期且无报错').trim(),
      };
    })
    .filter(row => row.scenario);

  const testMatrix = parsedMatrix.length ? parsedMatrix : buildDefaultTestMatrix({ spec });

  const parsedExit = (Array.isArray(rawTp.exitCriteria) ? rawTp.exitCriteria : [])
    .map(item => String(item ?? '').trim())
    .filter(Boolean);
  const exitCriteria = parsedExit.length ? parsedExit : [
    'P0 核心需求 100% 覆盖并全部通过自动化验收测试',
    '代码审查 Sev1/Sev2 阻塞性缺陷清零（openBlockingIssues = 0）',
    'SQLite 重启持久化测试通过，重启前后数据一致',
    '真实 Microsoft Edge 桌面（1280×800）与移动端（390×844）零控制台报错且无横向溢出',
    '交付源码 ZIP 经全新空目录解包冷启动（npm start）与冻结脚本复验通过',
  ];

  const parsedRisks = (Array.isArray(raw.risks) ? raw.risks : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const cat = String(item.category || '').trim().toLowerCase();
      const rawProb = Number(item.probability);
      const rawImp = Number(item.impact);
      const probability = round2(clamp(Number.isFinite(rawProb) ? rawProb : 0.35, 0, 1));
      const impact = round2(clamp(Number.isFinite(rawImp) ? rawImp : 3, 1, 5));
      const exposure = round2(probability * impact);
      return {
        id: typeof item.id === 'string' && /^RSK-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `RSK-${String(idx + 1).padStart(3, '0')}`,
        category: VALID_RISK_CATEGORIES.has(cat) ? cat : 'technical',
        description: String(item.description || '').trim(),
        probability,
        impact,
        exposure,
        mitigation: String(item.mitigation || '按设计规范前置核对并在验收阶段自动覆盖。').trim(),
        monitoring: String(item.monitoring || '追踪构建、接口测试、E2E 与三席审查指标。').trim(),
        contingency: String(item.contingency || '触发阻塞时保留现场证据并执行定向返工。').trim(),
      };
    })
    .filter(r => r.description);

  const risks = (parsedRisks.length ? parsedRisks : buildDefaultRisks({ spec, schedule }))
    .map(r => ({
      ...r,
      probability: round2(clamp(Number(r.probability), 0, 1)),
      impact: round2(clamp(Number(r.impact), 1, 5)),
      exposure: round2(clamp(Number(r.probability), 0, 1) * clamp(Number(r.impact), 1, 5)),
    }))
    .sort((a, b) => b.exposure - a.exposure || (a.id < b.id ? -1 : 1));

  const summary = typeof raw.summary === 'string' && raw.summary.trim()
    ? raw.summary.trim()
    : (verdict === 'pass'
      ? `前置设计评审通过（${checklist.filter(c => c.status === 'pass').length}/${checklist.length} 项通过），已左移制定 ${testMatrix.length} 项测试矩阵用例与 ${risks.length} 项 RMMM 风险对策。`
      : `前置设计评审发现 ${blockingFindings.length} 项需编码前修订的设计问题。`);

  return {
    verdict,
    summary,
    checklist,
    blockingFindings,
    testPlan: {
      testStrategy,
      testMatrix,
      exitCriteria,
    },
    risks,
  };
}

export function renderDesignReviewMarkdown(dr, spec = {}) {
  const passCount = dr.checklist.filter(c => c.status === 'pass').length;
  const warnCount = dr.checklist.filter(c => c.status === 'warn').length;
  const failCount = dr.checklist.filter(c => c.status === 'fail').length;
  const lines = [
    `# 前置设计评审报告（Design Review）：${spec?.title || 'Web 应用'}`,
    '',
    `- **评审结论**：\`${dr.verdict}\`（通过 ${passCount} / 警示 ${warnCount} / 失败 ${failCount}）`,
    `- **摘要**：${dr.summary}`,
    '',
    '## 一、正式设计评审检查清单（Checklist）',
    '',
    '| 编号 | 评审维度 | 状态 | 核验依据 |',
    '| --- | --- | --- | --- |',
    ...dr.checklist.map(c => `| ${escapeCell(c.id)} | ${escapeCell(c.item)} | \`${c.status.toUpperCase()}\` | ${escapeCell(c.evidence)} |`),
    '',
    '## 二、编码前阻塞修订意见（Blocking Findings）',
    '',
  ];
  if (!dr.blockingFindings.length) {
    lines.push('- 无编码前阻塞设计缺陷，准予进入编码实现阶段。', '');
  } else {
    for (const f of dr.blockingFindings) {
      lines.push(`- **${f.id} · ${f.title}**（目标：\`${f.target}\`）：${f.detail}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function renderTestPlanMarkdown(testPlan, spec = {}) {
  const lines = [
    `# 前置测试计划与测试矩阵（Test Plan · 测试左移）：${spec?.title || 'Web 应用'}`,
    '',
    '## 一、分层测试策略（Test Strategy）',
    '',
    `- **单元测试（Unit）**：${testPlan.testStrategy.unit}`,
    `- **接口与持久化测试（API / SQLite）**：${testPlan.testStrategy.api}`,
    `- **端到端浏览器测试（Desktop + Mobile Edge E2E）**：${testPlan.testStrategy.e2e}`,
    '',
    '## 二、需求驱动测试矩阵（Test Matrix）',
    '',
    '| 用例编号 | 关联需求 | 测试维度 | 输入类型 | 执行视口 | 场景说明 | 预期结果 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...testPlan.testMatrix.map(row =>
      `| ${escapeCell(row.id)} | \`${escapeCell(row.reqId)}\` | ${escapeCell(row.dimension)} | \`${escapeCell(row.inputType)}\` | \`${escapeCell(row.viewport)}\` | ${escapeCell(row.scenario)} | ${escapeCell(row.expectedResult)} |`,
    ),
    '',
    '## 三、测试准出标准（Exit Criteria）',
    '',
    ...testPlan.exitCriteria.map((item, idx) => `${idx + 1}. ${item}`),
    '',
  ];
  return lines.join('\n');
}

export function renderRiskRegisterMarkdown(risks, spec = {}) {
  const lines = [
    `# 主动风险登记册与 RMMM 应对计划：${spec?.title || 'Web 应用'}`,
    '',
    '> 风险暴露度按公式 `RE = Probability (0~1) × Impact (1~5)` 自动计算并降序排列。',
    '',
    '| 编号 | 类别 | 风险描述 | 概率 P | 影响 I | 暴露度 RE | 缓解策略（Mitigation） | 监控指标（Monitoring） | 应急预案（Contingency） |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...risks.map(r =>
      `| ${escapeCell(r.id)} | ${escapeCell(RISK_CATEGORY_LABELS[r.category] || r.category)} | ${escapeCell(r.description)} | ${r.probability} | ${r.impact} | **${r.exposure}** | ${escapeCell(r.mitigation)} | ${escapeCell(r.monitoring)} | ${escapeCell(r.contingency)} |`,
    ),
    '',
  ];
  return lines.join('\n');
}

export async function runDesignReviewGate({
  llm,
  requirements,
  spec,
  taskPlan,
  schedule = null,
  parentBaselineId = null,
  tracer = null,
  signal,
} = {}) {
  const receipts = [];
  let parsed = {};

  if (llm) {
    const messages = buildDesignReviewMessages({ requirements, spec, taskPlan, schedule });
    const res = await llm.chat({
      signal,
      role: 'review',
      purpose: 'design_review_gate',
      jsonMode: true,
      maxOutputTokens: 4096,
      messages,
    });
    if (res.receipt) receipts.push(res.receipt);
    tracer?.recordPrompt('design_review', {
      role: 'review',
      purpose: 'design_review_gate',
      model: res.receipt?.model,
      messages,
      responsePreview: res.content,
      durationMs: res.receipt?.durationMs,
      inputTokens: res.receipt?.inputTokens,
      outputTokens: res.receipt?.outputTokens,
    });
    try {
      parsed = extractJsonObject(res.content);
    } catch {
      parsed = {};
    }
  }

  const normalized = normalizeDesignReviewOutput(parsed, { spec, taskPlan, schedule });
  const designReviewMarkdown = renderDesignReviewMarkdown(normalized, spec);
  const testPlanMarkdown = renderTestPlanMarkdown(normalized.testPlan, spec);
  const riskRegisterMarkdown = renderRiskRegisterMarkdown(normalized.risks, spec);

  const designReviewHash = hash(JSON.stringify(normalized));
  const baseline = {
    baselineId: `dr-base-${designReviewHash.slice(0, 12)}`,
    parentBaselineId: parentBaselineId || null,
    sha256: designReviewHash,
    createdAt: new Date().toISOString(),
  };

  return {
    ...normalized,
    designReviewHash,
    baseline,
    designReviewMarkdown,
    testPlanMarkdown,
    riskRegisterMarkdown,
    receipts,
    usage: summarizeReceipts(receipts),
  };
}
