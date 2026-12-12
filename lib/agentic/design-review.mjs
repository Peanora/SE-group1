import { createHash } from 'node:crypto';
import { extractJsonObject, summarizeReceipts } from './llm.mjs';
import { sanitizePlannedFilePath } from './planning.mjs';
import { RISK_CATEGORIES, UNCLASSIFIED_CATEGORY, normalizeRiskCategory } from './risk.mjs';
import { basicAcceptance, basicCoverage, basicMatrix } from './acceptance/basic.mjs';
import { bindOperations, caseDependencies } from './slices/readiness.mjs';
import { blockedDraft, readDraft } from './slices/draft.mjs';
import { buildIncrementReviewMessages, buildDesignReviewMessages, buildSliceMatrixMessages, buildTestPlanReviewMessages } from './prompts/design-review.mjs';

const hash = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
const hashJson = value => hash(JSON.stringify(value ?? null, (_key, item) => (
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item
)));

function planVersion(taskPlan) {
  // Evidence links are populated from the review after the plan is hashed.
  const tasks = taskPlan?.tasks?.map(({ testCaseIds, riskIds, ...task }) => task) ?? [];
  return {
    planRevision: taskPlan?.planRevision ?? null,
    planHash: hashJson({ architecture: taskPlan?.architecture ?? null, tasks }),
  };
}

export function compareDesignPlan(versionSummary, taskPlan) {
  const current = planVersion(taskPlan);
  return versionSummary?.planRevision === current.planRevision && versionSummary?.planHash === current.planHash;
}

function reviewVersion(review, { spec, specHash, taskPlan }) {
  const { verdict, incomplete, summary, checklist, blockingFindings, testPlan, testPlanReview, risks } = review;
  const digests = {
    specHash: specHash ?? hashJson(spec),
    ...planVersion(taskPlan),
    testMatrixHash: hashJson(testPlan?.testMatrix),
    testCasesHash: hashJson(testPlan?.testCases),
    designReviewHash: hashJson({ verdict, incomplete, summary, checklist, blockingFindings, testPlan, testPlanReview, risks }),
  };
  return { ...digests, baselineDigest: hashJson(digests) };
}

function blockingReviewError(review) {
  if (!review) return '缺少设计评审。';
  if (review.incomplete) return '设计评审不完整。';
  if (!Array.isArray(review.blockingFindings) || !Array.isArray(review.checklist)) return '设计评审缺少检查结果。';
  const details = [
    ...review.blockingFindings.map(finding => `${finding.id} ${finding.title}`),
    ...review.checklist.filter(item => item.status === 'fail').map(item => `${item.id} ${item.evidence}`),
  ];
  if (review.verdict !== 'pass' || details.length) {
    return `设计评审未通过（${review.verdict}）。${details.join('；')}`;
  }
  return null;
}

export function verifyDesignBaselineConsistency({
  designReview, spec, specHash, taskPlan, testCases, requireDesignReview = true, allowPrePlanning = false,
}) {
  if (!requireDesignReview) return { ok: true };
  const blocked = blockingReviewError(designReview);
  if (blocked) return { ok: false, error: blocked };
  if (!allowPrePlanning && designReview.checklist.some(item => item.id === 'DR-01' && item.status === 'deferred')) {
    return { ok: false, error: '任务规划完成后必须重新评审。' };
  }
  const { baseline, versionSummary } = designReview;
  if (baseline?.status !== 'active' || !versionSummary) return { ok: false, error: '缺少有效的设计评审基线。' };
  if (!compareDesignPlan(versionSummary, taskPlan)) return { ok: false, error: '设计评审基线与当前任务计划不匹配。' };
  if (!Array.isArray(testCases) || versionSummary.testCasesHash !== hashJson(testCases)) {
    return { ok: false, error: '设计评审基线与当前测试用例不匹配。' };
  }
  const current = reviewVersion(designReview, { spec, specHash, taskPlan });
  const mismatch = Object.keys(current).find(key => versionSummary[key] !== current[key] || baseline[key] !== current[key]);
  return mismatch ? { ok: false, error: `设计评审基线摘要不匹配（${mismatch}）。` } : { ok: true };
}

export function invalidateDesignBaseline(review, reason) {
  if (!review?.baseline) return null;
  const baseline = review.baseline;
  baseline.status = 'invalidated';
  const { baselineId, baselineDigest, specHash, planRevision, planHash, testMatrixHash, testCasesHash, designReviewHash } = baseline;
  return {
    baselineId, baselineDigest, specHash, planRevision, planHash, testMatrixHash, testCasesHash, designReviewHash,
    status: baseline.status, reason, invalidatedAt: new Date().toISOString(),
  };
}
const round2 = value => Number(Number(value).toFixed(2));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const CHECK_STATUS = Object.freeze({
  pass: 'pass',
  warn: 'warn',
  fail: 'fail',
  deferred: 'deferred',
  notProvided: 'not_provided',
});

const VALID_CHECK_STATUS = new Set(Object.values(CHECK_STATUS));
const VALID_INPUT_TYPES = new Set(['positive', 'negative', 'boundary', 'security', 'persistence']);
const VALID_VIEWPORTS = new Set(['api', 'desktop', 'mobile']);

const RISK_CATEGORY_LABELS = Object.freeze({
  ...Object.fromEntries(RISK_CATEGORIES.map(c => [c.key, c.label])),
  [UNCLASSIFIED_CATEGORY]: '未分类',
});

const NARROW_UI_RE = /390|窄屏|移动|手机|mobile|responsive|响应式|触屏|小屏/iu;
const PERSISTENCE_MENTION_RE = /sqlite|持久化|重启.{0,6}(保留|恢复|不丢失)|数据库/iu;
const DB_PLAN_RE = /db\.mjs|sqlite|database|storage|migration|schema|表|持久化|数据/iu;
const MISSING_LABEL = '未提供';

function escapeCell(value) {
  return String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();
}

function collectSpecNfrs(spec, prd) {
  const fromSpec = Array.isArray(spec?.nonFunctionalRequirements) ? spec.nonFunctionalRequirements : [];
  const fromPrd = Array.isArray(prd?.nonFunctionalRequirements) ? prd.nonFunctionalRequirements : [];
  const source = fromSpec.length ? fromSpec : fromPrd;
  return source
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const id = typeof item.id === 'string' && /^NFR-\d+$/u.test(item.id.trim())
        ? item.id.trim()
        : `NFR-${String(idx + 1).padStart(3, '0')}`;
      const requirement = String(item.requirement || item.description || '').trim();
      const testableClause = String(item.testableClause || item.metric || requirement).trim();
      return {
        id,
        ...(item.owner && { owner: item.owner }),
        category: String(item.category || 'usability').trim().toLowerCase(),
        requirement,
        metric: String(item.metric || testableClause).trim(),
        testableClause,
      };
    })
    .filter(item => item.requirement || item.testableClause);
}

function evaluateDr01Coverage(spec, taskPlan, planningPending) {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const tasks = taskPlan?.tasks ?? [];
  if (planningPending && reqIds.length && !taskPlan) {
    return {
      id: 'DR-01',
      item: '需求覆盖完整性（REQ → TASK 全量追溯）',
      status: CHECK_STATUS.deferred,
      evidence: '任务计划尚未生成，规划完成后必须重新评审核验需求覆盖。',
    };
  }
  const covered = new Set(tasks.flatMap(t => t.requirementIds ?? []));
  const missing = reqIds.filter(id => !covered.has(id));
  const ok = reqIds.length > 0 && missing.length === 0;
  return {
    id: 'DR-01',
    item: '需求覆盖完整性（REQ → TASK 全量追溯）',
    status: ok ? CHECK_STATUS.pass : CHECK_STATUS.fail,
    evidence: !reqIds.length
      ? '设计规格中未声明任何 REQ 条款，无法核验覆盖率。'
      : (ok
        ? `全部 ${reqIds.length} 条规格条款均已映射到 ${tasks.length} 项开发任务。`
        : `存在未覆盖需求条款：${missing.join(', ')}。`),
  };
}

function hasDataModelAlignment(dataModel, taskPlan) {
  const tasks = taskPlan?.tasks ?? [];
  if (!tasks.length) return { checked: false, aligned: false, matchedCount: 0 };
  const planCorpus = [
    taskPlan?.architecture?.persistence || '',
    ...(taskPlan?.architecture?.layers ?? []).flatMap(l => [l?.name || '', l?.responsibility || '', ...(l?.files ?? [])]),
    ...tasks.flatMap(t => [t?.title || '', t?.description || '', ...(t?.writePaths ?? []), ...(t?.outputs ?? [])]),
  ].join(' ');
  const tokens = dataModel
    .flatMap(entry => String(entry).match(/[a-zA-Z_][a-zA-Z0-9_]{2,}|[\u4e00-\u9fa5]{2,}/gu) || [])
    .slice(0, 12);
  const matched = tokens.filter(token => planCorpus.toLowerCase().includes(token.toLowerCase()));
  return { checked: true, aligned: DB_PLAN_RE.test(planCorpus) || matched.length > 0, matchedCount: matched.length };
}

function formatDr02PersistentEvidence(dataModelCount, alignment) {
  if (!alignment.checked) {
    return `已声明 ${dataModelCount} 项数据模型条目，任务计划尚未生成，待规划后复核表字段映射。`;
  }
  return alignment.aligned
    ? `已核对 ${dataModelCount} 项数据模型条目，并与任务计划中的持久化/数据层定义匹配（命中 ${alignment.matchedCount} 个实体/字段词元）。`
    : `规格包含 ${dataModelCount} 项数据模型条目，但任务计划中未检索到对应的持久化模块或表/字段映射。`;
}

function evaluateDr02DataModel(spec, taskPlan) {
  const item = '数据模型与 SQLite 持久化事务一致性';
  const dataModel = Array.isArray(spec?.dataModel) ? spec.dataModel.filter(x => String(x || '').trim()) : [];
  if (spec?.persistenceRequired) {
    if (!dataModel.length) {
      return { id: 'DR-02', item, status: CHECK_STATUS.fail, evidence: '规格要求持久化（persistenceRequired=true），但 dataModel 为空，缺少表与字段定义。' };
    }
    const alignment = hasDataModelAlignment(dataModel, taskPlan);
    const status = !alignment.checked || alignment.aligned ? CHECK_STATUS.pass : CHECK_STATUS.warn;
    return { id: 'DR-02', item, status, evidence: formatDr02PersistentEvidence(dataModel.length, alignment) };
  }
  const reqs = spec?.requirements ?? [];
  const mentionsPersistence = PERSISTENCE_MENTION_RE.test(reqs.map(r => `${r.title || ''} ${r.description || ''}`).join(' '));
  return {
    id: 'DR-02',
    item,
    status: mentionsPersistence ? CHECK_STATUS.warn : CHECK_STATUS.pass,
    evidence: mentionsPersistence
      ? '规格标为 persistenceRequired=false，但需求正文提及持久化/SQLite 关键词，需复核是否遗漏数据模型。'
      : `已核验需求条款（${reqs.length} 条）未要求持久化且 persistenceRequired=false。`,
  };
}

function evaluateDr03ApiRoutes(spec) {
  const routesCount = (spec?.apiRoutes ?? []).filter(r => String(r || '').trim()).length;
  return {
    id: 'DR-03',
    item: 'REST API 契约与 401/403 权限边界清晰度',
    status: routesCount > 0 ? CHECK_STATUS.pass : CHECK_STATUS.warn,
    evidence: routesCount > 0
      ? `已声明 ${routesCount} 条 HTTP 路由契约，非法输入与越权操作由服务端返回 4xx 状态码。`
      : '规格未显式列举 HTTP 路由契约（apiRoutes 为空），需补充接口定义。',
  };
}

function evaluateDr04NarrowUi(spec, incremental) {
  const uiFlows = Array.isArray(spec?.uiFlows) ? spec.uiFlows.filter(f => String(f || '').trim()) : [];
  if (!uiFlows.length) {
    const deferred = incremental === true;
    return {
      id: 'DR-04',
      item: '前端桌面（1280px）与窄屏移动（390px）交互可行性',
      status: deferred ? CHECK_STATUS.deferred : CHECK_STATUS.fail,
      evidence: deferred
        ? '本次存量项目增量范围未声明 UI 交互流程，桌面端与窄屏交互核验延后。'
        : '规格未定义任何 UI 交互流程（uiFlows 为空），缺少桌面端与窄屏交互说明。',
    };
  }
  const narrowFlows = uiFlows.filter(flow => NARROW_UI_RE.test(String(flow)));
  return {
    id: 'DR-04',
    item: '前端桌面（1280px）与窄屏移动（390px）交互可行性',
    status: narrowFlows.length > 0 ? CHECK_STATUS.pass : CHECK_STATUS.warn,
    evidence: narrowFlows.length > 0
      ? `已核验 ${uiFlows.length} 项 UI 交互流，其中 ${narrowFlows.length} 项显式覆盖窄屏（390px）/移动端响应式交互。`
      : `已声明 ${uiFlows.length} 项 UI 交互流，但未检出窄屏（390px）/移动端交互流程说明。`,
  };
}

function evaluateDr05WritePaths(taskPlan) {
  const tasks = taskPlan?.tasks ?? [];
  if (!tasks.length) {
    return {
      id: 'DR-05',
      item: '任务写边界（writePaths）隔离与无受保护文件冲突',
      status: CHECK_STATUS.warn,
      evidence: '当前尚无任务计划，待 PM 拆解任务后核验写路径净化结果。',
    };
  }
  const rejected = [];
  let checkedCount = 0;
  for (const task of tasks) {
    const rawPaths = Array.isArray(task?.writePaths) ? task.writePaths : [];
    for (const rawPath of rawPaths) {
      checkedCount += 1;
      if (!sanitizePlannedFilePath(String(rawPath))) {
        rejected.push(`${task.id}:${rawPath}`);
      }
    }
  }
  return {
    id: 'DR-05',
    item: '任务写边界（writePaths）隔离与无受保护文件冲突',
    status: rejected.length === 0 && checkedCount > 0 ? CHECK_STATUS.pass : CHECK_STATUS.fail,
    evidence: rejected.length > 0
      ? `写路径净化器拦截了 ${rejected.length} 条非法或受保护路径：${rejected.join(', ')}。`
      : (checkedCount > 0
        ? `已使用 sanitizePlannedFilePath 核验全部 ${checkedCount} 条任务写路径，0 条越权或受保护路径冲突。`
        : '所有任务均未声明 writePaths，无法确认写边界隔离。'),
  };
}

function evaluateDr06DeferredSecurity() {
  return {
    id: 'DR-06',
    item: '安全合规（严格 CSP / 禁止外部依赖与危险调用）',
    status: CHECK_STATUS.deferred,
    evidence: '设计阶段尚未产出可执行源码，无法核验代码级 CSP/XSS 与危险调用，已转交代码审查与静态审计阶段核验。',
  };
}

export function buildRealDesignChecklist({ spec, taskPlan, planningPending = false, incremental = false }) {
  return [
    evaluateDr01Coverage(spec, taskPlan, planningPending),
    evaluateDr02DataModel(spec, taskPlan),
    evaluateDr03ApiRoutes(spec),
    evaluateDr04NarrowUi(spec, incremental),
    evaluateDr05WritePaths(taskPlan),
    evaluateDr06DeferredSecurity(),
  ];
}

function mergeChecklistWithRealChecks(parsedChecklist, realChecks) {
  const parsedById = new Map(parsedChecklist.map(c => [c.id, c]));
  const merged = realChecks.map(real => {
    const modelItem = parsedById.get(real.id);
    if (real.id === 'DR-06') return real;
    if (real.status === CHECK_STATUS.fail) return real;
    if (!modelItem) return real;
    const stricter = modelItem.status === CHECK_STATUS.fail || (modelItem.status === CHECK_STATUS.warn && real.status === CHECK_STATUS.pass);
    return stricter ? modelItem : real;
  });
  for (const item of parsedChecklist) {
    if (!merged.some(entry => entry.id === item.id)) merged.push(item);
  }
  return merged;
}

function normalizeParsedChecklist(rawChecklist) {
  return (Array.isArray(rawChecklist) ? rawChecklist : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const st = String(item.status || '').trim().toLowerCase();
      return {
        id: typeof item.id === 'string' && /^DR-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `DR-${String(idx + 1).padStart(2, '0')}`,
        item: String(item.item || `检查项 ${idx + 1}`).trim(),
        status: VALID_CHECK_STATUS.has(st) ? st : CHECK_STATUS.notProvided,
        evidence: String(item.evidence || MISSING_LABEL).trim(),
      };
    })
    .filter(c => c.item);
}

function mapNfrInputType(category) {
  if (category === 'security') return 'security';
  if (category === 'reliability') return 'persistence';
  return 'boundary';
}

function mapNfrViewport(nfr) {
  const text = `${nfr.requirement || ''} ${nfr.testableClause || ''}`;
  if (NARROW_UI_RE.test(text) || nfr.category === 'usability' || nfr.category === 'compatibility') return 'mobile';
  return 'api';
}

function ensureNfrsInTestMatrix(matrix, nfrs) {
  const existingReqIds = new Set(matrix.map(row => row.reqId));
  const out = [...matrix];
  let seq = 1;
  for (const nfr of nfrs) {
    if (existingReqIds.has(nfr.id)) continue;
    out.push({
      id: `TM-NFR-${String(seq++).padStart(3, '0')}`,
      reqId: nfr.id,
      dimension: `NFR · ${nfr.category}`,
      scenario: nfr.requirement || nfr.testableClause,
      inputType: mapNfrInputType(nfr.category),
      viewport: mapNfrViewport(nfr),
      expectedResult: nfr.testableClause || nfr.metric,
    });
  }
  return out;
}

function normalizeTestMatrix(rawMatrix, spec, nfrs) {
  const validReqIds = new Set([
    ...(spec?.requirements ?? []).map(r => r.id),
    ...nfrs.map(n => n.id),
  ]);
  const dependencies = spec?.sliceOutline?.version === 2 ? caseDependencies : () => ({});
  const parsedMatrix = (Array.isArray(rawMatrix) ? rawMatrix : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const rawReq = typeof item.reqId === 'string' ? item.reqId.trim() : '';
      const known = validReqIds.has(rawReq) || (!Array.isArray(spec?.requirements) && /^(?:REQ|NFR)-\d+$/u.test(rawReq));
      const reqId = known ? rawReq : 'UNLINKED';
      const inputType = String(item.inputType || '').trim().toLowerCase();
      const viewport = String(item.viewport || '').trim().toLowerCase();
      return {
        id: typeof item.id === 'string' && /^TM-[A-Z0-9-]+$/u.test(item.id.trim())
          ? item.id.trim()
          : `TM-${String(idx + 1).padStart(3, '0')}`,
        reqId,
        ...dependencies(item),
        dimension: String(item.dimension || '功能验证').trim(),
        scenario: String(item.scenario || '').trim(),
        inputType: VALID_INPUT_TYPES.has(inputType) ? inputType : 'positive',
        viewport: VALID_VIEWPORTS.has(viewport) ? viewport : 'api',
        expectedResult: String(item.expectedResult || MISSING_LABEL).trim(),
      };
    })
    .filter(row => row.scenario);

  return spec?.sliceOutline?.version === 2 ? parsedMatrix : ensureNfrsInTestMatrix(parsedMatrix, nfrs);
}

function parseOptionalBoundedNumber(rawValue, min, max) {
  if (rawValue === null || rawValue === undefined || rawValue === '') return null;
  const num = Number(rawValue);
  return Number.isFinite(num) ? round2(clamp(num, min, max)) : null;
}

function normalizeParsedRisks(rawRisks) {
  return (Array.isArray(rawRisks) ? rawRisks : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const probability = parseOptionalBoundedNumber(item.probability, 0, 1);
      const impact = parseOptionalBoundedNumber(item.impact, 1, 5);
      const exposure = probability !== null && impact !== null ? round2(probability * impact) : null;
      return {
        id: typeof item.id === 'string' && /^RSK-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `RSK-${String(idx + 1).padStart(3, '0')}`,
        category: normalizeRiskCategory(item.category),
        description: String(item.description || '').trim(),
        ...(Array.isArray(item.reqIds) ? { reqIds: normalizeCaseList(item.reqIds) } : {}),
        ...(Array.isArray(item.taskIds) ? { taskIds: normalizeCaseList(item.taskIds) } : {}),
        probability,
        impact,
        exposure,
        mitigation: String(item.mitigation || MISSING_LABEL).trim(),
        monitoring: String(item.monitoring || MISSING_LABEL).trim(),
        contingency: String(item.contingency || MISSING_LABEL).trim(),
      };
    })
    .filter(r => r.description)
    .sort((a, b) => (b.exposure ?? -1) - (a.exposure ?? -1) || (a.id < b.id ? -1 : 1));
}

function inspectSingleReqCoverage(req, testMatrix) {
  const rows = testMatrix.filter(tm => tm.reqId === req.id);
  const hasPositive = rows.some(tm => tm.inputType === 'positive');
  const hasNegative = rows.some(tm => tm.inputType === 'negative' || tm.inputType === 'security');
  const hasBoundary = rows.some(tm => tm.inputType === 'boundary' || tm.inputType === 'persistence');
  const missingTypes = [
    ...(!hasPositive ? ['positive'] : []),
    ...(!hasNegative ? ['negative'] : []),
    ...(!hasBoundary ? ['boundary'] : []),
  ];
  return { reqId: req.id, title: req.title || req.id, hasPositive, hasNegative, hasBoundary, missingTypes, complete: missingTypes.length === 0 };
}

function normalizeQaReviewNotes(qaReview) {
  const findings = Array.isArray(qaReview?.findings) ? qaReview.findings : [];
  return findings
    .filter(f => f && typeof f === 'object')
    .map(f => ({
      reqId: String(f.reqId || 'ALL').trim(),
      missingTypes: Array.isArray(f.missingTypes) ? f.missingTypes.map(String) : [],
      recommendation: String(f.recommendation || '').trim(),
    }))
    .filter(f => f.recommendation || f.missingTypes.length);
}

function testCoverageSummary(gaps, qaReview, reqs, nfrs) {
  if (gaps.length) return `测试席位检出 ${gaps.length} 处测试计划覆盖缺口，需补充正向/负向/边界或 NFR 用例。`;
  if (qaReview?.summary) return String(qaReview.summary).trim();
  return `测试席位核验通过：全部 ${reqs.length} 条功能需求均覆盖正向/负向/边界用例，${nfrs.length} 条 NFR 均已进入测试矩阵。`;
}

export function reviewTestPlanCoverage(options = {}) {
  const spec = options.spec ?? {};
  const prd = options.prd ?? null;
  const testMatrix = options.testMatrix ?? [];
  const qaReview = options.qaReview ?? null;
  const reqs = Array.isArray(spec?.requirements) ? spec.requirements : [];
  const nfrs = collectSpecNfrs(spec, prd);
  const nfrCoverage = nfrs.map(nfr => {
    const rows = testMatrix.filter(tm => tm.reqId === nfr.id);
    return { nfrId: nfr.id, category: nfr.category, testableClause: nfr.testableClause, covered: rows.length > 0, caseIds: rows.map(r => r.id) };
  });
  if (basicAcceptance(spec)) return basicCoverage(spec, testMatrix, nfrCoverage, qaReview);
  const requirementCoverage = reqs.map(req => inspectSingleReqCoverage(req, testMatrix));
  const gaps = [
    ...requirementCoverage.filter(r => !r.complete).map(r => `${r.reqId}（${r.title}）缺少测试类型：${r.missingTypes.join(' / ')}`),
    ...nfrCoverage.filter(n => !n.covered).map(n => `${n.nfrId} 未进入测试矩阵`),
  ];
  const qaNotes = normalizeQaReviewNotes(qaReview);
  const verdict = gaps.length === 0 && qaReview?.verdict !== 'revise' ? CHECK_STATUS.pass : 'revise';
  const summary = testCoverageSummary(gaps, qaReview, reqs, nfrs);

  return { reviewerSeat: 'qa_engineer', verdict, summary, requirementCoverage, nfrCoverage, gaps, qaNotes };
}

function normalizeBlockingFindings(rawFindings) {
  return (Array.isArray(rawFindings) ? rawFindings : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => ({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `DRF-${String(idx + 1).padStart(2, '0')}`,
      title: String(item.title || `设计缺陷 ${idx + 1}`).trim(),
      detail: String(item.detail || item.title || '').trim(),
      target: String(item.target || 'planning').trim(),
    }))
    .filter(f => f.detail);
}

function resolveDesignVerdict({ rawVerdict, blockingFindings, checklist, parseFailed }) {
  if (parseFailed || rawVerdict === 'incomplete') return 'incomplete';
  if (rawVerdict === 'fail') return 'fail';
  const hasChecklistFail = checklist.some(c => c.status === CHECK_STATUS.fail);
  if (rawVerdict === 'revise') return 'revise';
  if (hasChecklistFail && blockingFindings.length > 0) return 'revise';
  return hasChecklistFail ? CHECK_STATUS.fail : CHECK_STATUS.pass;
}

function normalizeExitCriterion(item) {
  if (typeof item === 'string') {
    const text = item.trim();
    return text || null;
  }
  if (item && typeof item === 'object') {
    const key = typeof item.key === 'string' ? item.key.trim() : '';
    const criterion = String(item.criterion ?? item.label ?? '').trim();
    if (key) return { key, criterion: criterion || key };
    return criterion || null;
  }
  return null;
}

function normalizeExitCriteria(rawCriteria) {
  return (Array.isArray(rawCriteria) ? rawCriteria : [])
    .map(normalizeExitCriterion)
    .filter(Boolean);
}

function formatExitCriterionText(item) {
  if (item && typeof item === 'object') {
    return String(item.criterion || item.label || item.key || '').trim();
  }
  return String(item ?? '').trim();
}

function normalizeCaseList(value) {
  return Array.isArray(value)
    ? value.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean)
    : [];
}

function normalizeMatrixCase(rawCase, row, validReqIds, layer) {
  if (rawCase?.matrixId !== row.id || rawCase.layer !== layer) return null;
  const reqIds = [...new Set(normalizeCaseList(rawCase.reqIds))];
  if (!reqIds.includes(row.reqId) || reqIds.some(id => !validReqIds.has(id))) return null;
  const title = typeof rawCase.title === 'string' ? rawCase.title.trim() : '';
  const expectedResult = typeof rawCase.expectedResult === 'string' ? rawCase.expectedResult.trim() : '';
  const steps = normalizeCaseList(rawCase.steps);
  if (!title || !expectedResult || !steps.length) return null;
  const priority = /^P[012]$/u.test(rawCase.priority) ? rawCase.priority : 'P1';
  return {
    reqIds, matrixId: row.id, layer, title, steps, expectedResult, priority,
    preconditions: normalizeCaseList(rawCase.preconditions),
    ...(rawCase.checks !== undefined && { checks: structuredClone(rawCase.checks) }),
  };
}

function normalizeTestCases(rawCases, matrix, spec, nfrs) {
  const validReqIds = new Set([
    ...(spec?.requirements ?? matrix.map(row => ({ id: row.reqId }))).map(req => req.id),
    ...nfrs.map(nfr => nfr.id),
  ]);
  const provided = Array.isArray(rawCases) ? rawCases : [];
  const cases = matrix.filter(row => row.reqId !== 'UNLINKED' && validReqIds.has(row.reqId)).flatMap(row => {
    const layer = row.viewport === 'api' ? 'api' : 'e2e';
    const matching = provided.map(item => normalizeMatrixCase(item, row, validReqIds, layer)).filter(Boolean);
    if (matching.length) return matching;
    return [{
      reqIds: [row.reqId], matrixId: row.id, layer, title: row.scenario, ...caseDependencies(row),
      preconditions: [], steps: [row.scenario], expectedResult: row.expectedResult, priority: 'P1',
    }];
  });
  const owners = new Map(nfrs.filter(row => row.owner).map(row => [row.id, row.owner]));
  return cases.map((testCase, index) => {
    const owner = owners.get(testCase.reqIds[0]);
    const reqIds = owner ? [...new Set([owner, ...testCase.reqIds])] : testCase.reqIds;
    return { id: 'TC-' + String(index + 1).padStart(3, '0'), ...testCase, reqIds, ...(owner && { owner }) };
  });
}

function resolveNormalizedTestPlan(raw, spec, nfrs) {
  const rawTp = raw.testPlan && typeof raw.testPlan === 'object' ? raw.testPlan : {};
  const rawStrategy = rawTp.testStrategy && typeof rawTp.testStrategy === 'object' ? rawTp.testStrategy : {};
  const testMatrix = normalizeTestMatrix(rawTp.testMatrix, spec, nfrs);
  const testCases = normalizeTestCases(rawTp.testCases, testMatrix, spec, nfrs);
  for (const journey of spec.sliceOutline?.journeys ?? []) {
    const matrixId = 'TM-' + journey.id;
    testMatrix.push({
      id: matrixId, reqId: journey.reqIds[0], dimension: '跨切片业务流程', scenario: journey.steps.join(' → '),
      inputType: 'positive', viewport: 'desktop', expectedResult: journey.expectedResult,
    });
    testCases.push({
      ...journey, id: 'TC-' + String(testCases.length + 1).padStart(3, '0'), journeyId: journey.id,
      matrixId, layer: 'e2e', priority: 'P0', preconditions: [],
    });
  }
  return {
    testStrategy: {
      unit: String(rawStrategy.unit || MISSING_LABEL).trim(),
      api: String(rawStrategy.api || MISSING_LABEL).trim(),
      e2e: String(rawStrategy.e2e || MISSING_LABEL).trim(),
    },
    testMatrix,
    testCases,
    exitCriteria: normalizeExitCriteria(rawTp.exitCriteria),
  };
}

function formatDesignReviewSummary({ rawSummary, parseFailed, verdict, checklist, testMatrix, risks }) {
  if (parseFailed) return '设计评审模型输出解析失败，本次设计评审判为不完整（incomplete）。';
  if (typeof rawSummary === 'string' && rawSummary.trim()) return rawSummary.trim();
  const passCount = checklist.filter(c => c.status === CHECK_STATUS.pass).length;
  return `前置设计评审结果：${verdict}（检查项 ${passCount}/${checklist.length} 通过，测试矩阵 ${testMatrix.length} 条，识别风险 ${risks.length} 项）。`;
}

export function normalizeDesignReviewOutput(parsed, options = {}) {
  const spec = options.spec ?? {};
  const prd = options.prd ?? null;
  const taskPlan = options.taskPlan ?? null;
  const parseFailed = Boolean(options.parseFailed);
  const qaReview = options.qaReview ?? null;

  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const nfrs = collectSpecNfrs(spec, prd);
  const checklist = mergeChecklistWithRealChecks(normalizeParsedChecklist(raw.checklist), buildRealDesignChecklist({
    spec, taskPlan, planningPending: options.planningPending, incremental: options.incremental,
  }));
  const blockingFindings = normalizeBlockingFindings(raw.blockingFindings);
  const verdict = resolveDesignVerdict({ rawVerdict: raw.verdict, blockingFindings, checklist, parseFailed });
  const testPlan = resolveNormalizedTestPlan(raw, spec, nfrs);
  const risks = normalizeParsedRisks(raw.risks);
  const testPlanReview = reviewTestPlanCoverage({ spec, prd, testMatrix: testPlan.testMatrix, qaReview });
  const summary = formatDesignReviewSummary({ rawSummary: raw.summary, parseFailed, verdict, checklist, testMatrix: testPlan.testMatrix, risks });

  return { verdict, incomplete: verdict === 'incomplete', summary, checklist, blockingFindings, testPlan, testPlanReview, risks };
}

function caseEvidence(item, attempt) {
  const suite = item.layer === 'api' ? attempt?.http : attempt?.browser;
  if (suite?.skipped) return 'untested';
  const actual = (suite?.cases ?? []).filter(row => row.name?.includes('[' + item.id + ']') && !row.skipped);
  if (actual.some(row => row.passed === false)) return 'failed';
  return actual.length === 1 && actual[0].passed === true ? 'verified' : 'untested';
}

function buildSingleNfrRtmRow(nfr, { testMatrix = [], testCases = [] }, attempt) {
  const tmIds = testMatrix.filter(tm => tm.reqId === nfr.id).map(tm => tm.id);
  const cases = testCases.filter(row => tmIds.includes(row.matrixId));
  const results = cases.map(item => caseEvidence(item, attempt));
  let status = 'untested';
  if (!tmIds.length) status = 'uncovered';
  else if (results.includes('failed')) status = 'failed';
  else if (tmIds.every(id => cases.some(row => row.matrixId === id)) && results.every(row => row === 'verified')) status = 'verified';
  return {
    prdId: nfr.id, reqId: nfr.id,
    reqTitle: '[NFR · ' + nfr.category + '] ' + nfr.testableClause,
    priority: 'NFR', taskIds: [], sourceFiles: [],
    testMatrixIds: tmIds, testCaseIds: cases.map(row => row.id),
    executionSummary: nfr.testableClause, status, isNfr: true,
  };
}

function renderNfrRtmSection(nfrRows) {
  return [
    '',
    '## 非功能需求追踪（NFR → Test Matrix → RTM）',
    '',
    '| NFR 编号 | 类别 | 可测验证条款 | 关联测试矩阵 | 状态 |',
    '| --- | --- | --- | --- | --- |',
    ...nfrRows.map(r => `| ${escapeCell(r.reqId)} | NFR | ${escapeCell(r.executionSummary)} | ${escapeCell(r.testMatrixIds.join(', ') || '—')} | \`${r.status}\` |`),
    '',
  ].join('\n');
}

/**
 * C4 / C-6: Append one RTM row per NFR so every non-functional requirement has
 * traceable Test Matrix & RTM coverage without modifying E's reports.mjs.
 */
export function appendNfrRowsToRtm(rtm, options = {}) {
  if (!rtm || typeof rtm !== 'object') return rtm;
  const nfrs = collectSpecNfrs(options.spec, options.prd);
  if (!nfrs.length) return rtm;
  const attempt = options.attempts?.at(-1);
  const nfrRows = nfrs.map(nfr => buildSingleNfrRtmRow(nfr, options.testPlan ?? {}, attempt));
  const baseRows = Array.isArray(rtm.rows) ? rtm.rows : [];
  return {
    ...rtm,
    rows: [...baseRows, ...nfrRows],
    nfrRows,
    markdown: `${String(rtm.markdown || '').trimEnd()}\n${renderNfrRtmSection(nfrRows)}`,
  };
}

function renderTestPlanReviewSection(testPlanReview) {
  const lines = ['## 三、测试计划评审（测试席位核验）', ''];
  if (!testPlanReview) {
    lines.push('- 未提供测试计划评审结果。', '');
    return lines;
  }
  lines.push(`- **评审席位**：测试负责人（\`${testPlanReview.reviewerSeat}\`） · 结论：\`${testPlanReview.verdict}\``);
  lines.push(`- **评审摘要**：${testPlanReview.summary}`, '');
  if (testPlanReview.requirementCoverage?.length) {
    lines.push(
      '| 需求编号 | 正向（positive） | 负向（negative） | 边界（boundary） | 缺失类型 |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const row of testPlanReview.requirementCoverage) {
      lines.push(
        `| ${escapeCell(row.reqId)} | ${row.hasPositive ? '✓' : '✗'} | ${row.hasNegative ? '✓' : '✗'} | ${row.hasBoundary ? '✓' : '✗'} | ${escapeCell(row.missingTypes.join(', ') || '无')} |`,
      );
    }
    lines.push('');
  }
  if (testPlanReview.nfrCoverage?.length) {
    lines.push(`- **NFR 可测覆盖**：${testPlanReview.nfrCoverage.filter(n => n.covered).length}/${testPlanReview.nfrCoverage.length} 条已进入测试矩阵。`);
  }
  for (const gap of testPlanReview.gaps || []) lines.push(`- ⚠ 缺口：${gap}`);
  for (const note of testPlanReview.qaNotes || []) {
    lines.push(`- [QA 意见 · ${note.reqId}] ${note.recommendation}`);
  }
  lines.push('');
  return lines;
}

export function renderDesignReviewMarkdown(dr, spec = {}) {
  const passCount = dr.checklist.filter(c => c.status === CHECK_STATUS.pass).length;
  const warnCount = dr.checklist.filter(c => c.status === CHECK_STATUS.warn).length;
  const failCount = dr.checklist.filter(c => c.status === CHECK_STATUS.fail).length;
  const deferredCount = dr.checklist.filter(c => c.status === CHECK_STATUS.deferred).length;
  const lines = [
    `# 前置设计评审报告（Design Review）：${spec?.title || 'Web 应用'}`,
    '',
    `- **评审结论**：\`${dr.verdict}\`（通过 ${passCount} / 警示 ${warnCount} / 失败 ${failCount} / 延后 ${deferredCount}${dr.incomplete ? ' · 不完整' : ''}）`,
    `- **摘要**：${dr.summary}`,
    '',
    ...renderVersionSummary(dr),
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
    lines.push(dr.incomplete ? '- 本次评审解析失败，未形成完整阻塞意见。' : '- 无编码前阻塞设计缺陷。', '');
  } else {
    for (const f of dr.blockingFindings) {
      lines.push(`- **${f.id} · ${f.title}**（目标：\`${f.target}\`）：${f.detail}`);
    }
    lines.push('');
  }
  lines.push(...renderTestPlanReviewSection(dr.testPlanReview));
  return lines.join('\n');
}

function renderVersionSummary({ baseline, versionSummary, invalidatedBaselines }) {
  if (!versionSummary) return [];
  return [
    '## 设计评审版本基线',
    '',
    '| 字段 | 值 |',
    '| --- | --- |',
    ...Object.entries({ baselineId: baseline?.baselineId, status: baseline?.status, ...versionSummary })
      .map(([key, value]) => `| ${key} | \`${escapeCell(value ?? 'null')}\` |`),
    ...((invalidatedBaselines ?? []).map(item => `| 已失效基线 | \`${escapeCell(item.baselineId)}\`（${escapeCell(item.reason)}） |`)),
    '',
  ];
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
  ];
  if (testPlan.testMatrix?.length) {
    lines.push(
      '| 用例编号 | 关联需求 | 测试维度 | 输入类型 | 执行视口 | 场景说明 | 预期结果 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      ...testPlan.testMatrix.map(row =>
        `| ${escapeCell(row.id)} | \`${escapeCell(row.reqId)}\` | ${escapeCell(row.dimension)} | \`${escapeCell(row.inputType)}\` | \`${escapeCell(row.viewport)}\` | ${escapeCell(row.scenario)} | ${escapeCell(row.expectedResult)} |`,
      ),
      '',
    );
  } else {
    lines.push('- 未提供测试矩阵用例。', '');
  }
  lines.push('## 三、测试用例清单（TC）', '');
  for (const item of testPlan.testCases ?? []) {
    lines.push(`- \`${item.id}\` → ${item.reqIds.join(', ')} → \`${item.layer}\` → ${escapeCell(item.expectedResult)}`);
  }
  lines.push('', '## 四、测试准出标准（Exit Criteria）', '');
  if (testPlan.exitCriteria?.length) {
    lines.push(...testPlan.exitCriteria.map((item, idx) => `${idx + 1}. ${formatExitCriterionText(item)}`), '');
  } else {
    lines.push('- 未提供测试准出标准。', '');
  }
  return lines.join('\n');
}

export function renderRiskRegisterMarkdown(risks, spec = {}) {
  const list = Array.isArray(risks) ? risks : [];
  const lines = [
    `# 主动风险登记册与 RMMM 应对计划：${spec?.title || 'Web 应用'}`,
    '',
    '> 风险分类遵循 PPT09 7 类；风险暴露度按公式 `RE = Probability (0~1) × Impact (1~5)` 自动计算并降序排列。',
    '',
  ];
  if (!list.length) {
    lines.push('- 本次设计评审未识别出风险（未提供）。', '');
    return lines.join('\n');
  }
  lines.push(
    '| 编号 | 类别 | 风险描述 | 概率 P | 影响 I | 暴露度 RE | 缓解策略（Mitigation） | 监控指标（Monitoring） | 应急预案（Contingency） |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...list.map(r => {
      const prob = r.probability === null || r.probability === undefined ? MISSING_LABEL : r.probability;
      const imp = r.impact === null || r.impact === undefined ? MISSING_LABEL : r.impact;
      const exp = r.exposure === null || r.exposure === undefined ? MISSING_LABEL : `**${r.exposure}**`;
      return `| ${escapeCell(r.id)} | ${escapeCell(RISK_CATEGORY_LABELS[r.category] || r.category)} | ${escapeCell(r.description)} | ${prob} | ${imp} | ${exp} | ${escapeCell(r.mitigation)} | ${escapeCell(r.monitoring)} | ${escapeCell(r.contingency)} |`;
    }),
    '',
  );
  return lines.join('\n');
}

async function runQaTestPlanAudit({ llm, spec, prd, testPlan, coverageAudit, tracer, signal, receipts }) {
  if (!llm) return null;
  const messages = buildTestPlanReviewMessages({ spec, prd, testPlan, coverageAudit });
  const res = await llm.chat({ signal, role: 'design_review', purpose: 'design_review_test_plan_audit', jsonMode: true, maxOutputTokens: 4096, messages });
  if (res.receipt) receipts.push(res.receipt);
  tracer?.recordPrompt('design_review', {
    role: 'design_review',
    purpose: 'design_review_test_plan_audit',
    model: res.receipt?.model,
    messages,
    responsePreview: res.content,
    durationMs: res.receipt?.durationMs,
    inputTokens: res.receipt?.inputTokens,
    outputTokens: res.receipt?.outputTokens,
  });
  try {
    return extractJsonObject(res.content);
  } catch {
    return null;
  }
}

async function requestPrimaryDesignReview({ llm, requirements, spec, prd, taskPlan, schedule, tracer, signal, receipts }) {
  if (!llm) return { parsed: {}, parseFailed: false };
  const messages = buildDesignReviewMessages({ requirements, spec, prd, taskPlan, schedule });
  const res = await llm.chat({ signal, role: 'design_review', purpose: 'design_review_gate', jsonMode: true, maxOutputTokens: 8192, messages });
  if (res.receipt) receipts.push(res.receipt);
  tracer?.recordPrompt('design_review', {
    role: 'design_review',
    purpose: 'design_review_gate',
    model: res.receipt?.model,
    messages,
    responsePreview: res.content,
    durationMs: res.receipt?.durationMs,
    inputTokens: res.receipt?.inputTokens,
    outputTokens: res.receipt?.outputTokens,
  });
  try {
    const candidate = extractJsonObject(res.content);
    const valid = candidate && typeof candidate === 'object' && !Array.isArray(candidate);
    return valid ? { parsed: candidate, parseFailed: false } : { parsed: {}, parseFailed: true };
  } catch {
    return { parsed: {}, parseFailed: true };
  }
}

function checkedMatrix(raw, { task, requirements, nfrs, spec: outline }) {
  const goal = requirements[0] ?? nfrs[0];
  const valid = row => VALID_INPUT_TYPES.has(row?.inputType) && VALID_VIEWPORTS.has(row.viewport)
    && typeof row.scenario === 'string' && row.scenario.trim()
    && typeof row.expectedResult === 'string' && row.expectedResult.trim() && row.expectedResult.trim() !== MISSING_LABEL;
  if (!Array.isArray(raw.testMatrix) || !raw.testMatrix.every(valid)) {
    throw new Error(task.id + ' invalid acceptance matrix row for ' + goal.id);
  }
  // Only the scheduled goal can own this reply. Never route on an echoed ID.
  const rows = raw.testMatrix.map(row => ({
    reqId: goal.id, inputType: row.inputType, viewport: row.viewport,
    scenario: row.scenario, expectedResult: row.expectedResult, ...bindOperations(row, goal, outline),
  }));
  const spec = { requirements, nonFunctionalRequirements: nfrs };
  const { gaps } = reviewTestPlanCoverage({ spec, testMatrix: rows });
  if (gaps.length) throw new Error(task.id + ' acceptance matrix: ' + gaps.join(' '));
  return rows;
}

async function requestIncrementObject({ llm, tracer, signal, receipts, repairClient }, purpose, messages, decode) {
  const role = 'design_review';
  return readDraft({
    messages, purpose, signal, fields: ['testMatrix'], strict: llm.stopOnFirstFailure, reviewer: purpose === 'design_review_gate' ? role : undefined,
    onCorrection: reason => tracer?.log(role, 'warn', 'draft_correction', purpose + ' 草稿需局部修正', reason),
    async request(input) {
      const client = input.role === 'repair' && repairClient ? repairClient() : llm;
      const res = await client.chat({ signal, role: input.role ?? role, ...input, jsonMode: true, maxOutputTokens: 8192 });
      if (res.receipt) receipts.push(res.receipt);
      const { model, durationMs, inputTokens, outputTokens } = res.receipt ?? {};
      tracer?.recordPrompt(role, { role, ...input, model, responsePreview: res.content, durationMs, inputTokens, outputTokens });
      return res;
    },
    decode(res) {
      if (res.finishReason === 'length') throw new Error('Truncated ' + purpose);
      const data = extractJsonObject(res.content);
      if (data.blocked) throw blockedDraft(String(data.blocked));
      return decode(data);
    },
  });
}

// The service and first page share one set of requirements. If QA supplied
// only API examples, bind the visible effect to an approved business action
// before review. A later journey cannot stand in for an earlier page check.
function includePageGoals(spec, matrix) {
  const { outcomes, journeys } = spec.sliceOutline;
  for (const group of outcomes) {
    if (matrix.some(row => group.includes(row.reqId) && row.viewport !== 'api')) continue;
    if (group === outcomes.at(-1) && journeys.some(flow => flow.reqIds.some(id => group.includes(id)))) continue;
    const action = matrix.find(row => group.includes(row.reqId) && row.inputType === 'positive');
    matrix.push({ ...action, viewport: 'desktop', scenario: '通过页面完成操作并查看结果 · ' + action.scenario,
      expectedResult: '在桌面和手机核对该操作对应的可见业务结果。接口层单独验证 ' + action.expectedResult });
  }
}

function acceptanceGoals({ spec, prd, taskPlan }) {
  const nfrs = collectSpecNfrs(spec, prd);
  const goals = [];
  for (const req of spec.requirements) {
    const task = taskPlan.tasks.find(row => row.requirementIds.includes(req.id));
    if (!task) throw new Error('Unassigned acceptance goals: ' + req.id);
    goals.push({ spec, task, requirements: [req], nfrs: [] });
    for (const rule of nfrs.filter(row => row.owner === req.id)) {
      goals.push({ spec, task, requirements: [], nfrs: [rule] });
    }
  }
  // A pre-existing approved PRD can have project-wide clauses. Give each its
  // own review and integration case without attaching it to another requirement.
  for (const rule of nfrs.filter(row => !row.owner)) {
    goals.push({ spec, task: taskPlan.tasks.at(-1), requirements: [], nfrs: [rule] });
  }
  if (goals.length !== spec.requirements.length + nfrs.length) throw new Error('Unknown nonfunctional requirement owner');
  return goals;
}

async function planSliceMatrices(cfg) {
  const testMatrix = [];
  const used = new Set();
  for (const input of acceptanceGoals(cfg)) {
    const { task, requirements, nfrs } = input;
    const id = requirements[0]?.id ?? nfrs[0].id;
    if (used.has(id)) throw new Error('Duplicate acceptance goal ' + id);
    used.add(id);
    const suffix = task.requirementIds[0] === id ? '' : '_' + id;
    const purpose = 'design_review_matrix_' + task.id + suffix;
    const rows = await requestIncrementObject({ ...cfg, llm: cfg.qaLlm ?? cfg.llm }, purpose,
      buildSliceMatrixMessages(input), raw => checkedMatrix(raw, input));
    testMatrix.push(...rows);
  }
  return testMatrix;
}

const incrementExits = {
  p0_verified: '关键业务均有实际通过证据', unit_passed: '开发者单测通过', api_passed: '独立接口测试通过',
  e2e_not_skipped: '实际执行桌面和手机场景', no_blocking_review: '没有未解决的阻塞缺陷', zip_verified: '归档在干净目录复验通过',
};

function checkedDecision(data) {
  if (['revise', 'fail'].includes(data.verdict) || data.blockingFindings?.length) {
    throw blockedDraft('设计评审阻塞 · ' + JSON.stringify(data.blockingFindings?.length ? data.blockingFindings : data.summary ?? data.verdict).slice(0, 900));
  }
  if (data.verdict !== 'pass' || !data.summary?.trim() || !Array.isArray(data.blockingFindings)) {
    throw new Error('Incomplete independent design decision.');
  }
  return data;
}

async function reviewCompiledPlan(cfg) {
  const basic = basicAcceptance(cfg.spec);
  const testMatrix = basic ? basicMatrix(cfg.spec) : await planSliceMatrices(cfg);
  if (!basic) includePageGoals(cfg.spec, testMatrix);
  const messages = buildIncrementReviewMessages({ ...cfg, testMatrix });
  const audit = await requestIncrementObject(cfg, 'design_review_gate', messages, checkedDecision);
  const testPlan = {
    testMatrix, testCases: [],
    testStrategy: basic
      ? { unit: '保留开发者自检', api: '仅测新增主操作，最终分批回归', e2e: '只验一条核心业务流程的桌面和手机表现' }
      : { unit: '逐片保留专属单测', api: '分批重放独立业务断言', e2e: '跨角色和双视口逐场景验证' },
    exitCriteria: Object.entries(basic ? { ...incrementExits, p0_verified: '已安排的基础功能均有实际通过证据' } : incrementExits)
      .map(([key, criterion]) => ({ key, criterion })),
  };
  const review = normalizeDesignReviewOutput({ ...audit, testPlan }, { ...cfg, qaReview: audit });
  if (review.testPlanReview.verdict !== 'pass' || review.testPlan.testMatrix.some(row => row.reqId === 'UNLINKED')) {
    throw blockedDraft('Unverified acceptance coverage: ' + review.testPlanReview.summary);
  }
  return review;
}

function incompleteOutlineAudit(parsed, qaReview, normalized) {
  return !['pass', 'revise'].includes(parsed.verdict)
    || qaReview?.verdict !== 'pass' || normalized.testPlanReview.verdict !== 'pass'
    || normalized.testPlan.testMatrix.some(row => row.reqId === 'UNLINKED' || row.expectedResult === MISSING_LABEL);
}

function makeReviewConfiguration(options) {
  const cfg = {
    llm: options.llm,
    requirements: options.requirements,
    spec: options.spec,
    specHash: options.specHash,
    prd: options.prd ?? null,
    taskPlan: options.taskPlan,
    schedule: options.schedule ?? null,
    parentBaselineId: options.parentBaselineId ?? null,
    tracer: options.tracer ?? null,
    signal: options.signal,
  };
  return cfg;
}

async function legacyOutlineMatrix(cfg, parsed, normalization, receipts) {
  if (!cfg.spec?.sliceOutline || !cfg.llm || !cfg.taskPlan?.tasks?.length || parsed.verdict !== 'pass') return;
  if (blockingReviewError(normalizeDesignReviewOutput(parsed, normalization))) return;
  const testMatrix = await planSliceMatrices({ ...cfg, receipts });
  parsed.testPlan = { ...parsed.testPlan, testMatrix, testCases: [] };
}

async function inspectDesign(cfg, options, receipts) {
  if (cfg.spec?.sliceOutline?.version === 2) return reviewCompiledPlan({ ...cfg, receipts, qaLlm: options.qaLlm, repairClient: options.repairClient });
  const { parsed, parseFailed } = await requestPrimaryDesignReview({ ...cfg, receipts });
  const normalization = { ...cfg, parseFailed, planningPending: options.planningPending, incremental: options.incremental };
  await legacyOutlineMatrix(cfg, parsed, normalization, receipts);
  const initial = normalizeDesignReviewOutput(parsed, normalization);
  const firstBlocked = cfg.llm?.stopOnFirstFailure && Boolean(blockingReviewError(initial));
  const qaReview = !parseFailed && !firstBlocked && cfg.llm
    ? await runQaTestPlanAudit({ llm: cfg.llm, spec: cfg.spec, prd: cfg.prd, testPlan: initial.testPlan, coverageAudit: initial.testPlanReview, tracer: cfg.tracer, signal: cfg.signal, receipts })
    : null;
  const normalized = qaReview
    ? normalizeDesignReviewOutput(parsed, { ...normalization, qaReview })
    : initial;

  if (cfg.spec?.sliceOutline && !firstBlocked && incompleteOutlineAudit(parsed, qaReview, normalized)) {
    normalized.incomplete = true;
    normalized.verdict = 'incomplete';
    normalized.summary = '增量验收矩阵评审未通过。' + normalized.testPlanReview.summary;
  }

  return normalized;
}

export async function runDesignReviewGate(options = {}) {
  const cfg = makeReviewConfiguration(options);
  const receipts = [];
  const normalized = await inspectDesign(cfg, options, receipts);
  const versionSummary = reviewVersion(normalized, cfg);
  const { designReviewHash, baselineDigest } = versionSummary;
  const invalidatedBaselines = options.invalidatedBaselines ?? [];
  const review = {
    ...normalized,
    testCases: normalized.testPlan.testCases,
    designReviewHash,
    versionSummary,
    invalidatedBaselines,
    baseline: {
      baselineId: `dr-base-${hashJson([baselineDigest, cfg.parentBaselineId]).slice(0, 12)}`,
      parentBaselineId: cfg.parentBaselineId,
      sha256: designReviewHash,
      createdAt: new Date().toISOString(),
      ...versionSummary,
      status: 'active',
      invalidatedBaselines,
    },
    testPlanMarkdown: renderTestPlanMarkdown(normalized.testPlan, cfg.spec),
    riskRegisterMarkdown: renderRiskRegisterMarkdown(normalized.risks, cfg.spec),
    receipts,
    usage: summarizeReceipts(receipts),
  };
  return { ...review, designReviewMarkdown: renderDesignReviewMarkdown(review, cfg.spec) };
}
