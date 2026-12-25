import { deriveUnityWriteScope, isUnityProfile } from './workflow/unity-write-scope.mjs';
import { runDeterministicDesignGuards } from './design-guards.mjs';
import { nfrChannelFields } from './spec/nfr-channel.mjs';
import { createHash } from 'node:crypto';
import { detectSharedEntitiesFromCorpus, freezeCrossModuleSnapshot } from './shared-state.mjs';
import { freezeBusinessContract, normalizeBusinessCases, validateBusinessContract } from './acceptance/http-business-contract.mjs';
import { collectLatestCandidateCases, normalizeExpectedChannel } from './reports/matrix-verification.mjs';
import {
  NARROW_UI_RE,
  buildSingleNfrRtmRow,
  mergeNfrMatrixSummary,
  projectNfrCandidateEvidence,
  requiresBrowserChannel,
} from './nfr-matrix-verification.mjs';
import { extractJsonObject, summarizeReceipts } from './llm.mjs';
import { sanitizePlannedFilePath, sanitizeRepositoryPath } from './planning.mjs';
import { RISK_CATEGORIES, UNCLASSIFIED_CATEGORY, normalizeRiskCategory } from './risk.mjs';
import { buildDesignReviewMessages, buildTestPlanReviewMessages } from './prompts/design-review.mjs';
import { coverageBlockers, onlyCoverageIssues, repairCoverage, requireQaVote, stagedMatrix } from './review/coverage-repair.mjs';

const hash = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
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

const PERSISTENCE_MENTION_RE = /\bsqlite\b|持久化|重启.{0,6}(保留|恢复|不丢失)|数据库/iu;
const DB_PLAN_RE = /\b(?:db\.mjs|sqlite|database|storage|migration|schema)\b|表|持久化|数据/iu;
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
        category: String(item.category || 'usability').trim().toLowerCase(),
        requirement,
        metric: String(item.metric || testableClause).trim(),
        ...nfrChannelFields(item),
        testableClause,
      };
    })
    .filter(item => item.requirement || item.testableClause);
}

function evaluateDr01Coverage(spec, taskPlan) {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const tasks = taskPlan?.tasks ?? [];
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
  if (!tasks.length) return { checked: false, aligned: false, matchedCount: 0, tokenCount: 0 };
  const planCorpus = [
    taskPlan?.architecture?.persistence || '',
    ...(taskPlan?.architecture?.layers ?? []).flatMap(l => [l?.name || '', l?.responsibility || '', ...(l?.files ?? [])]),
    ...tasks.flatMap(t => [t?.title || '', t?.description || '', ...(t?.writePaths ?? []), ...(t?.outputs ?? [])]),
  ].join(' ');
  const tokens = dataModel
    .flatMap(entry => String(entry).match(/[a-zA-Z_][a-zA-Z0-9_]{2,}|[\u4e00-\u9fa5]{2,}/gu) || [])
    .filter(token => !/^(?:sqlite|table|text|integer|primary|key|not|null|default|string|number|boolean)$/iu.test(token))
    .slice(0, 12);
  const matched = tokens.filter(token => planCorpus.toLowerCase().includes(token.toLowerCase()));
  const aligned = tokens.length > 0 ? matched.length > 0 : DB_PLAN_RE.test(planCorpus);
  return { checked: true, aligned, matchedCount: matched.length, tokenCount: tokens.length };
}

function formatDr02PersistentEvidence(dataModelCount, alignment) {
  if (!alignment.checked) {
    return `已声明 ${dataModelCount} 项数据模型条目，任务计划尚未生成，待规划后复核表字段映射。`;
  }
  return alignment.aligned
    ? `已核对 ${dataModelCount} 项数据模型条目，并与任务计划中的持久化/数据层定义匹配（命中 ${alignment.matchedCount}/${alignment.tokenCount || alignment.matchedCount} 个实体/字段词元）。`
    : `规格包含 ${dataModelCount} 项数据模型条目，但任务计划中命中 0 个实体/字段词元，未确认对应表与字段映射。`;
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

const HEALTH_ONLY_ROUTE_RE = /^\s*(?:GET\s+)?\/(?:api\/)?(?:healthz?|readyz?|livez?)\/?\s*$/iu;
const AUTH_SIGNAL_RE = /登录|注册|鉴权|权限|角色|身份验证|\b(?:401|403|cookies?|sessions?|auth|authenticate|authentication|authorization|login|logout|rbac)\b/iu;

export function requiresAuthBoundary(corpus) {
  // A product persona such as 管理员 alone says nothing about access control.
  const positive = String(corpus)
    .replace(/(?:无须|无需|不用|不需要|不要求|不提供|不实现|不涉及|免|无|不做|不设)(?:用户|账号|任何|管理员)?(?:登录|注册|身份验证|鉴权|权限(?:控制|管理)?|角色(?:区分|管理)?)(?:[、和或与/](?:登录|注册|权限|鉴权|角色))*/gu, '')
    .replace(/\b(?:no|without|does not require)\s+(?:user\s+)?(?:auth(?:entication)?|log[ -]?in|sessions?|cookies?|rbac)\b/giu, '');
  return AUTH_SIGNAL_RE.test(positive) || /(?:仅|只有|限)管理员|管理员专属/u.test(positive);
}

function evaluateDr03ApiRoutes(spec) {
  const routes = (spec?.apiRoutes ?? []).map(r => String(r || '').trim()).filter(Boolean);
  const item = 'REST API 契约与 401/403 权限边界清晰度';
  if (!routes.length) {
    return { id: 'DR-03', item, status: CHECK_STATUS.warn, evidence: '规格未显式列举 HTTP 路由契约（apiRoutes 为空），需补充接口定义。' };
  }
  const businessRoutes = routes.filter(r => !HEALTH_ONLY_ROUTE_RE.test(r));
  const corpus = [
    ...(spec?.requirements ?? []).map(r => `${r.title || ''} ${r.description || ''}`),
    ...routes,
  ].join(' ');
  const needsAuth = requiresAuthBoundary(corpus);
  if (!businessRoutes.length) {
    return {
      id: 'DR-03',
      item,
      status: CHECK_STATUS.warn,
      evidence: `仅声明健康检查路由（${routes.join(', ')}），缺少业务 API 路由与错误/权限契约定义。`,
    };
  }
  if (needsAuth) {
    const hasAuthRoute = businessRoutes.some(r => /auth|login|session|logout|register/iu.test(r));
    return {
      id: 'DR-03',
      item,
      status: hasAuthRoute ? CHECK_STATUS.pass : CHECK_STATUS.warn,
      evidence: hasAuthRoute
        ? `已声明 ${businessRoutes.length} 条业务路由（含认证入口），需在接口测试中验证 401/403 权限边界。`
        : `需求提及认证/权限，但已声明的 ${businessRoutes.length} 条路由未包含登录/会话认证入口，需补充 401/403 边界契约。`,
    };
  }
  return {
    id: 'DR-03',
    item,
    status: CHECK_STATUS.pass,
    evidence: `已声明 ${businessRoutes.length} 条业务 HTTP 路由契约；当前规格未要求多角色鉴权（401/403 权限边界不适用）。`,
  };
}

function evaluateDr04DesktopUi(spec, { executionMode = 'greenfield', stackProfile } = {}) {
  if (stackProfile?.runtimeAdapter === 'http-process' && !stackProfile.verificationEngines?.includes('browser')) {
    return { id: 'DR-04', item: '前端桌面交互可行性', status: CHECK_STATUS.deferred, evidence: '该服务只通过 HTTP 验收，没有桌面页面。' };
  }
  const flows = Array.isArray(spec?.uiFlows) ? spec.uiFlows.filter(f => String(f || '').trim()) : [];
  if (!flows.length && executionMode === 'brownfield') {
    return {
      id: 'DR-04',
      item: '前端桌面（1280px）交互可行性',
      status: CHECK_STATUS.deferred,
      evidence: '存量仓库增量规格未声明前端页面交互，跳过桌面 UI 检查。',
    };
  }
  return {
    id: 'DR-04',
    item: '前端桌面（1280px）交互可行性',
    status: flows.length ? CHECK_STATUS.pass : CHECK_STATUS.fail,
    evidence: flows.length ? `已声明 ${flows.length} 项 UI 交互流，按桌面环境验收。` : '规格未定义任何 UI 交互流程（uiFlows 为空）。',
  };
}


function collectWritePathChecks(tasks, isAllowed) {
  const rejected = [];
  let checkedCount = 0;
  for (const task of tasks) {
    for (const rawPath of Array.isArray(task?.writePaths) ? task.writePaths : []) {
      checkedCount += 1;
      if (!isAllowed(String(rawPath))) rejected.push(`${task.id}:${rawPath}`);
    }
  }
  return { rejected, checkedCount };
}

function evaluateDr05WritePaths(taskPlan, { executionMode = 'greenfield', stackProfile } = {}) {
  const item = '任务写边界（writePaths）隔离与无受保护文件冲突';
  const tasks = taskPlan?.tasks ?? [];
  if (!tasks.length) {
    return { id: 'DR-05', item, status: CHECK_STATUS.warn, evidence: '当前尚无任务计划，待 PM 拆解任务后核验写路径净化结果。' };
  }
  const isAllowed = executionMode === 'brownfield' ? sanitizeRepositoryPath : p => Boolean(sanitizePlannedFilePath(p, stackProfile?.filePolicy));
  const { rejected, checkedCount } = collectWritePathChecks(tasks, isAllowed);
  const ok = rejected.length === 0 && checkedCount > 0;
  const evidence = rejected.length > 0
    ? `写路径净化器拦截了 ${rejected.length} 条非法或受保护路径：${rejected.join(', ')}。`
    : (checkedCount > 0 ? `已核验全部 ${checkedCount} 条任务写路径，0 条越权或受保护路径冲突。` : '所有任务均未声明 writePaths，无法确认写边界隔离。');
  return { id: 'DR-05', item, status: ok ? CHECK_STATUS.pass : CHECK_STATUS.fail, evidence };
}

function evaluateDr06DeferredSecurity() {
  return {
    id: 'DR-06',
    item: '安全合规（严格 CSP / 禁止外部依赖与危险调用）',
    status: CHECK_STATUS.deferred,
    evidence: '设计阶段尚未产出可执行源码，无法核验代码级 CSP/XSS 与危险调用，已转交代码审查与静态审计阶段核验。',
  };
}

function unityChecklist(spec,taskPlan,existingPaths) {
  const tasks = taskPlan?.tasks || [];
  const paths = tasks.flatMap(task=>task.writePaths || []);
  const scope = deriveUnityWriteScope({writePaths:paths,existingPaths,isUnity:true});
  const rejected = paths.filter(file=>!sanitizeRepositoryPath(file) || !scope.isAllowed(file));
  const corpus = JSON.stringify([taskPlan?.architecture,tasks]);
  const check = (id,item,pattern) => {
    const match = corpus.match(pattern);
    return {id,item,status:match?'pass':'warn',evidence:match?'计划已提及 '+match[0]:'待确认 '+item};
  };
  return [
    evaluateDr01Coverage(spec,taskPlan),
    check('DR-02','游戏状态与配置一致性',/状态|配置|state|config|ScriptableObject/iu),
    check('DR-03','程序集、输入与验证入口',/asmdef|input|输入|playmode|editmode|run-unity-tests/iu),
    check('DR-04','场景、相机和 HUD 交互',/相机|场景|HUD|camera|scene/iu),
    {id:'DR-05',item:'Unity 写入范围与新建资源 .meta',status:rejected.length || !paths.length?'fail':'pass',
      evidence:rejected.length?rejected.join(', '):'授权规则数 '+scope.rules.length+'，新资源及新目录可创建配套 .meta'},
    {id:'DR-06',item:'外部资产与构建安全',status:'deferred',evidence:'编码后复核外部资产只读边界及构建回执'},
  ];
}

export function buildRealDesignChecklist({ spec, taskPlan, repositoryProfile, existingPaths, executionMode = 'greenfield', stackProfile }) {
  if (isUnityProfile(repositoryProfile)) return unityChecklist(spec,taskPlan,existingPaths);
  return [
    evaluateDr01Coverage(spec, taskPlan),
    evaluateDr02DataModel(spec, taskPlan),
    evaluateDr03ApiRoutes(spec),
    evaluateDr04DesktopUi(spec, { executionMode, stackProfile }),
    evaluateDr05WritePaths(taskPlan, { executionMode, stackProfile }),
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
  if (nfr.requiredChannel || nfr.category === 'compatibility') return requiresBrowserChannel(nfr) ? 'desktop' : 'api';
  const text = `${nfr.requirement || ''} ${nfr.testableClause || ''}`;
  if (NARROW_UI_RE.test(text) || nfr.category === 'usability') return 'desktop';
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

function normalizeTestMatrix(rawMatrix, spec, nfrs, staged,unity) {
  const validReqIds = new Set([
    ...(spec?.requirements ?? []).map(r => r.id),
    ...nfrs.map(n => n.id),
  ]);
  if (staged || unity) return stagedMatrix(rawMatrix, validReqIds,unity);
  const parsedMatrix = (Array.isArray(rawMatrix) ? rawMatrix : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const rawReq = typeof item.reqId === 'string'
        ? item.reqId.trim()
        : (typeof item.requirementId === 'string' ? item.requirementId.trim() : '');
      const reqId = validReqIds.has(rawReq) || /^(?:REQ|NFR)-\d+$/u.test(rawReq) ? rawReq : 'UNLINKED';
      const inputType = String(item.inputType || '').trim().toLowerCase();
      const viewport = String(item.viewport || '').trim().toLowerCase();
      return {
        id: typeof item.id === 'string' && /^TM-[A-Z0-9-]+$/u.test(item.id.trim())
          ? item.id.trim()
          : `TM-${String(idx + 1).padStart(3, '0')}`,
        reqId,
        dimension: String(item.dimension || '功能验证').trim(),
        scenario: String(item.scenario || '').trim(),
        inputType: VALID_INPUT_TYPES.has(inputType) ? inputType : 'positive',
        viewport: VALID_VIEWPORTS.has(viewport) && viewport !== 'api' ? 'desktop' : 'api',
        expectedResult: String(item.expectedResult || MISSING_LABEL).trim(),
      };
    })
    .filter(row => row.scenario);

  return ensureNfrsInTestMatrix(parsedMatrix, nfrs);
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

export function requiredCoverage(req,fast) {
  const full=['positive','negative','boundary'];
  if (!fast) return full;
  const kind=[req.category,req.kind].join(' ').trim();
  const text=[kind,req.title,req.statement,req.acceptance].flat().join(' ');
  if (/状态机|状态切换|状态转|状态变|切换状态|权限|安全|认证|账本|台账|持久化|存档|不变量|state[ _-]?(?:machine|transition)|permission|auth|security|safety|ledger|persist|invariant/iu.test(text)) return full;
  if (req.requiresBoundary || /上限|下限|越界|边界|容量|范围|限制|最多|至少|最大|最小|不超过|[<>≤≥]|\d+\s*[-~至]\s*\d+|capacity|limit|range|boundar|maximum|minimum/iu.test(text)) return ['positive','boundary'];
  // Legacy title-only input contracts lack enough detail to rule out bounds.
  if (!kind && !req.statement && !req.acceptance && /^(?:按键|键盘|鼠标|控制器)?输入$/u.test(req.title)) return full;
  const behavior=/输入|互动|交互|玩法|input|interaction|gameplay/iu;
  if (!behavior.test(kind) && /展示|显示|呈现|视觉|静态|提示|HUD|visual|presentation|display|static/iu.test(text)) return ['positive'];
  if (behavior.test(text) || /按键|点击|移动|操控|控制|非法|禁止|WASD|跳跃|鼠标|键盘|按下|松开|碰撞|拒绝|keyboard|mouse|move|control|interact|invalid|click|press/iu.test(text))
    return ['positive','negative'];
  return ['positive'];
}

function observableCase(row) {
  return [row.scenario,row.expectedResult].every(v=>typeof v==='string' && !!v.trim() &&
    !/^(?:未提供|待定|TBD|N\/A|—|正常|符合预期|pass|ok)$/iu.test(v.trim()));
}

function inspectSingleReqCoverage(req, testMatrix, fast) {
  const required = requiredCoverage(req,fast);
  const full = required.length===3;
  const rows = testMatrix.filter(tm => tm.reqId === req.id && (!fast || observableCase(tm)));
  const hasPositive = rows.some(tm => tm.inputType === 'positive');
  const hasNegative = rows.some(tm => tm.inputType === 'negative' || tm.inputType === 'security');
  const hasBoundary = rows.some(tm => tm.inputType === 'boundary' || tm.inputType === 'persistence');
  const missingTypes = [
    ...(!hasPositive ? ['positive'] : []),
    ...(required.includes('negative') && !hasNegative ? ['negative'] : []),
    ...(required.includes('boundary') && !hasBoundary ? ['boundary'] : []),
  ];
  return { full, reqId: req.id, title: req.title || req.id, hasPositive, hasNegative, hasBoundary, missingTypes, complete: missingTypes.length === 0 };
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

function acceptsVote(review,notes,coverage) {
  return review?.verdict!=='revise' || (notes.length && notes.every(note=>isAdvisory(note,coverage)));
}

function isAdvisory(note,coverage) {
  return note.missingTypes.length && note.missingTypes.every(type=>['negative','boundary'].includes(type)) &&
    coverage.some(r=>r.reqId===note.reqId && !r.full && r.complete);
}

export function reviewTestPlanCoverage(options = {}) {
  const spec = options.spec ?? {};
  const prd = options.prd ?? null;
  const testMatrix = options.testMatrix ?? [];
  const qaReview = options.qaReview ?? null;
  const reqs = Array.isArray(spec?.requirements) ? spec.requirements : [];
  const nfrs = collectSpecNfrs(spec, prd);
  const requirementCoverage = reqs.map(req => inspectSingleReqCoverage(req, testMatrix,options.workflowTemplate==='fast'));
  const nfrCoverage = nfrs.map(nfr => {
    const rows = testMatrix.filter(tm => tm.reqId === nfr.id);
    return { nfrId: nfr.id, category: nfr.category, testableClause: nfr.testableClause, covered: rows.length > 0, caseIds: rows.map(r => r.id) };
  });
  const gaps = [
    ...requirementCoverage.filter(r => !r.complete).map(r => `${r.reqId}（${r.title}）缺少测试类型：${r.missingTypes.join(' / ')}`),
    ...nfrCoverage.filter(n => !n.covered).map(n => `${n.nfrId} 未进入测试矩阵`),
  ];
  const qaNotes = normalizeQaReviewNotes(qaReview);
  const verdict = gaps.length === 0 && acceptsVote(qaReview,qaNotes,requirementCoverage) ? CHECK_STATUS.pass : 'revise';
  const summary = qaReview?.summary && gaps.length === 0
    ? String(qaReview.summary).trim()
    : (gaps.length === 0
      ? `测试席位核验通过：全部 ${reqs.length} 条功能需求均满足所需测试类型，${nfrs.length} 条 NFR 均已进入测试矩阵。`
      : `测试席位检出 ${gaps.length} 处测试计划覆盖缺口，需补充正向/负向/边界或 NFR 用例。`);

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
      code: item.code, path: item.path || item.file,
    }))
    .filter(f => f.detail || f.code==='snapshot_required');
}

const VALID_DESIGN_VERDICTS = new Set(['pass', 'revise', 'fail']);

function resolveDesignVerdict({ rawVerdict, blockingFindings, checklist, parseFailed, testPlanReview, spec }) {
  if (parseFailed) return 'incomplete';
  const normalizedVerdict = typeof rawVerdict === 'string' ? rawVerdict.trim().toLowerCase() : '';
  if (!VALID_DESIGN_VERDICTS.has(normalizedVerdict)) return 'revise';
  const hasChecklistFail = checklist.some(c => c.status === CHECK_STATUS.fail);
  const reqCount = Array.isArray(spec?.requirements) ? spec.requirements.length : 0;
  const missingReqMatrix = reqCount > 0 && (testPlanReview?.requirementCoverage ?? [])
    .some(r => !r.hasPositive && !r.hasNegative && !r.hasBoundary);
  if (blockingFindings.length || normalizedVerdict === 'revise' || missingReqMatrix) return 'revise';
  return hasChecklistFail || normalizedVerdict === 'fail' ? CHECK_STATUS.fail : CHECK_STATUS.pass;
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

function resolveNormalizedTestPlan(raw, spec, nfrs, taskPlan,options) {
  const rawTp = raw.testPlan && typeof raw.testPlan === 'object' ? raw.testPlan : {};
  const rawStrategy = rawTp.testStrategy && typeof rawTp.testStrategy === 'object' ? rawTp.testStrategy : {};
  const businessCases = normalizeBusinessCases(rawTp.businessCases);
  return {
    testStrategy: {
      unit: String(rawStrategy.unit || MISSING_LABEL).trim(),
      api: String(rawStrategy.api || MISSING_LABEL).trim(),
      e2e: String(rawStrategy.e2e || MISSING_LABEL).trim(),
    },
    testMatrix: normalizeTestMatrix(rawTp.testMatrix, spec, nfrs, taskPlan?.source === 'supervised-stages', isUnityProfile(options?.repositoryProfile)),
    ...(Array.isArray(rawTp.businessCases) ? { businessCases } : {}),
    ...(rawTp.invalidBusinessCases || businessCases.length !== (rawTp.businessCases?.length ?? 0) ? { invalidBusinessCases: true } : {}),
    exitCriteria: normalizeExitCriteria(rawTp.exitCriteria),
  };
}

function formatDesignReviewSummary({ rawSummary, parseFailed, verdict, checklist, testMatrix, risks }) {
  if (parseFailed) return '设计评审模型输出解析失败，本次设计评审判为不完整（incomplete）。';
  if (typeof rawSummary === 'string' && rawSummary.trim()) return rawSummary.trim();
  const passCount = checklist.filter(c => c.status === CHECK_STATUS.pass).length;
  return `前置设计评审结果：${verdict}（检查项 ${passCount}/${checklist.length} 通过，测试矩阵 ${testMatrix.length} 条，识别风险 ${risks.length} 项）。`;
}

function httpPlanProblem(spec, testPlan, stackProfile) {
  if (!stackProfile.verificationEngines?.includes('browser') && testPlan.testMatrix.some(r => r.viewport === 'desktop')) {
    return '当前服务没有可用的浏览器验收通道，需核对应用形态及测试计划。';
  }
  const contract = freezeBusinessContract({ spec, testPlan, businessCases: testPlan.businessCases, healthPath: stackProfile.commands?.healthcheckPath });
  return validateBusinessContract(contract);
}

export function freezeHttpPlanForSpec({ parsed, spec, prd, stackProfile, requirements }) {
  const testPlan = resolveNormalizedTestPlan(parsed, spec, collectSpecNfrs(spec, prd));
  const feasibility = evaluateDesignEvidenceFeasibility({ spec, prd, testPlan, requirements });
  const problem = httpPlanProblem(spec, testPlan, stackProfile) || feasibility.findings[0]?.message;
  if (problem) throw new Error('规格中的 HTTP 业务验收计划不完整。' + problem);
  return {
    httpTestPlan: testPlan, testPlanHash: hash(JSON.stringify(testPlan)),
    testPlanMarkdown: renderTestPlanMarkdown(testPlan, spec), frozenContract: feasibility.frozenContract,
  };
}

function reconcileUnityMeta(parsed,options) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  if (!isUnityProfile(options.repositoryProfile) || !Array.isArray(raw.blockingFindings)) return raw;
  const scopes = (options.taskPlan?.tasks || []).map(task=>deriveUnityWriteScope({
    writePaths:task.writePaths,existingPaths:options.existingPaths,isUnity:true,exact:task.exactWrites,
  }));
  const blockingFindings = raw.blockingFindings.filter(f=>!companionOnly(f,scopes));
  if (blockingFindings.length===raw.blockingFindings.length) return raw;
  const checklist = Array.isArray(raw.checklist) ? raw.checklist.filter(c=>c?.id!=='DR-05' || blockingFindings.length) : [];
  return {...raw,checklist,blockingFindings,verdict:blockingFindings.length?raw.verdict:'pass'};
}

function companionOnly(f,scopes) {
  if (!f || f.code==='snapshot_required' || f.target==='spec') return false;
  const text = [f.title,f.detail,f.path,f.target].join(' ').replaceAll('\\','/');
  if (!/DR-05|writePaths|写入范围|未授权|越权|写边界/iu.test(text) || /删除|修改已有|delete|edit existing/iu.test(text)) return false;
  const paths = text.match(/Assets\/[\w./-]+/gu) || [];
  return paths.length && paths.every(p=>p.endsWith('.meta') &&
    scopes.some(scope=>!scope.rules.includes(p) && scope.isAllowed(p)));
}

export function normalizeDesignReviewOutput(parsed, options = {}) {
  const spec = options.spec ?? {};
  const prd = options.prd ?? null;
  const taskPlan = options.taskPlan ?? null;
  const parseFailed = Boolean(options.parseFailed);
  const qaReview = options.qaReview ?? null;
  const executionMode = options.executionMode ?? 'greenfield';

  const raw = reconcileUnityMeta(parsed,options);
  const nfrs = collectSpecNfrs(spec, prd);
  const stackProfile = options.stackProfile;
  const checklist = mergeChecklistWithRealChecks(normalizeParsedChecklist(raw.checklist), buildRealDesignChecklist({ ...options, spec, taskPlan, executionMode, stackProfile }));
  const blockingFindings = normalizeBlockingFindings(raw.blockingFindings);
  const testPlan = resolveNormalizedTestPlan(raw, spec, nfrs, taskPlan,options);
  const feasibility = evaluateDesignEvidenceFeasibility({ repositoryProfile:options.repositoryProfile,spec, prd, testPlan, requirements: options.requirements });
  for (const finding of feasibility.findings) {
    blockingFindings.push({ ...finding, title: '测试计划缺少可执行证据', detail: finding.message });
  }
  if (stackProfile?.runtimeAdapter === 'http-process' && !isUnityProfile(options.repositoryProfile)) {
    const problem = httpPlanProblem(spec, testPlan, stackProfile);
    if (problem) blockingFindings.push({ id: 'FEAS-HTTP', title: 'HTTP 业务用例不完整', detail: problem, target: 'testPlan.businessCases' });
  }
  const risks = normalizeParsedRisks(raw.risks);
  const testPlanReview = reviewTestPlanCoverage({ workflowTemplate:options.workflowTemplate,spec, prd, testMatrix: testPlan.testMatrix,
    qaReview: qaReview && requireQaVote(taskPlan, qaReview) });
  const coverage = coverageBlockers(taskPlan, testPlanReview,options.workflowTemplate);
  blockingFindings.push(...coverage);
  const verdict = resolveDesignVerdict({ rawVerdict: raw.verdict, blockingFindings, checklist, parseFailed, testPlanReview, spec });
  const summary = formatDesignReviewSummary({ rawSummary: coverage.length ? testPlanReview.summary : raw.summary,
    parseFailed, verdict, checklist, testMatrix: testPlan.testMatrix, risks });

  return { verdict, incomplete: parseFailed, summary, checklist, blockingFindings, testPlan, testPlanReview, frozenContract: feasibility.frozenContract, risks };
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
  const testMatrix = Array.isArray(options.testPlan?.testMatrix) ? options.testPlan.testMatrix : [];
  const candidateEvidence = collectLatestCandidateCases(options.attempts, {
    candidateCommit: options.candidateCommit ?? null,
    sourceHash: options.sourceHash ?? null,
  });
  const projectedEvidence = projectNfrCandidateEvidence(candidateEvidence);
  const nfrRows = nfrs.map(nfr => buildSingleNfrRtmRow(nfr, testMatrix, projectedEvidence, options.browserTestCode));
  const baseRows = Array.isArray(rtm.rows) ? rtm.rows : [];
  const summary = mergeNfrMatrixSummary(rtm.summary, nfrRows);
  return {
    ...rtm,
    ...(summary !== undefined ? { summary } : {}),
    rows: [...baseRows, ...nfrRows],
    nfrRows,
    markdown: `${String(rtm.markdown || '').trimEnd()}\n${renderNfrRtmSection(nfrRows)}`,
  };
}


/**
 * Freeze cross-module auth, error-code, shared mutable entity, and channel
 * contracts before coding begins so parallel workers never invent conflicting rules.
 */
function crossModuleCorpus(spec, requirements) {
  return [
    String(requirements || ''),
    ...(spec?.requirements ?? []).map(r => [r.title, r.description].join(' ')),
    ...(spec?.dataModel ?? []).map(String),
  ].join('\n');
}

function matchLinkedRows(testMatrix, targetId) {
  return testMatrix.filter(row => String(row?.reqId || row?.requirementId || '').trim().toUpperCase() === targetId);
}

function declaredAccessRoutes(routes) {
  return (Array.isArray(routes) ? routes : []).map(String).map(r => r.trim()).filter(r => r && !HEALTH_ONLY_ROUTE_RE.test(r));
}

export function buildFrozenCrossModuleContract({ unity=false,spec, prd = null, requirements = '', testPlan = null } = {}) {
  const routes = (spec?.apiRoutes ?? []).map(r => String(r || '').trim()).filter(Boolean);
  const authRoutes = routes.filter(r => /auth|login|logout|register|session/iu.test(r));
  const publicRoutes = declaredAccessRoutes(spec?.publicRoutes);
  const protectedRoutes = declaredAccessRoutes(spec?.protectedRoutes).filter(r => !publicRoutes.includes(r) && !authRoutes.includes(r));
  const corpus = crossModuleCorpus(spec, requirements);
  const testMatrix = Array.isArray(testPlan?.testMatrix) ? testPlan.testMatrix : [];
  const channelRequirements = collectSpecNfrs(spec, prd).map(nfr => {
    const linked = matchLinkedRows(testMatrix, nfr.id);
    return { id: nfr.id, requiredChannel: unity ? linked[0]?.viewport || 'playmode' : requiresBrowserChannel(nfr, linked) ? 'browser' : 'http', linkedMatrixIds: linked.map(r => r.id) };
  });
  const payload = {
    frozen: true,
    authRoutes,
    publicRoutes,
    protectedRoutes,
    errorCodeMap: { missingField: 400, invalidCredentials: 401, unauthenticated: 401, forbidden: 403, conflict: 409 },
    sharedEntities: detectSharedEntitiesFromCorpus(corpus),
    channelRequirements,
  };
  return freezeCrossModuleSnapshot(payload);
}

const defaultChannel = unity => unity ? 'playmode' : 'http';

function checkNfrFeasibility(nfr, testMatrix,unity) {
  const linked = matchLinkedRows(testMatrix, nfr.id);
  if (!linked.length) {
    return {
      id: `FEAS-${nfr.id}-MISSING`, code: 'nfr_matrix_missing', target: nfr.id, severity: 'blocking',
      requiredChannel: unity ? 'playmode' : requiresBrowserChannel(nfr, []) ? 'browser' : 'http',
      message: `${nfr.id} 在测试矩阵中没有任何可执行的验收行，交付前必定被拦截。`,
    };
  }
  if (unity) return null;
  const hasDesktop = linked.some(row => normalizeExpectedChannel(row?.viewport) === 'browser');
  if (requiresBrowserChannel(nfr, linked) && !hasDesktop) {
    return {
      id: `FEAS-${nfr.id}-CHANNEL`, code: 'channel_unsatisfiable', target: nfr.id, severity: 'blocking',
      requiredChannel: 'browser',
      message: `${nfr.id} 要求桌面浏览器取证，但测试矩阵仅安排了 API 行（${linked.map(r => r.id).join(', ')}），需在开工前补充桌面浏览器用例或冻结其通道约定。`,
    };
  }
  return null;
}

export function evaluateDesignEvidenceFeasibility({ repositoryProfile=null,spec, prd = null, testPlan = null, requirements = '' } = {}) {
  const unity = isUnityProfile(repositoryProfile);
  const testMatrix = Array.isArray(testPlan?.testMatrix) ? testPlan.testMatrix : [];
  const requiredChannel = defaultChannel(unity);
  const findings = collectSpecNfrs(spec, prd).map(nfr => checkNfrFeasibility(nfr, testMatrix,unity)).filter(Boolean);
  for (const req of spec?.requirements ?? []) {
    const reqId = String(req?.id || '').trim().toUpperCase();
    if (!reqId || matchLinkedRows(testMatrix, reqId).length) continue;
    findings.push({
      id: `FEAS-${reqId}-MISSING`, code: 'req_matrix_missing', target: reqId, severity: 'blocking',
      requiredChannel, message: `${reqId} 缺少对应的测试矩阵行，开工前需补齐可执行验收路径。`,
    });
  }
  return { ok: findings.length === 0, findings, frozenContract: buildFrozenCrossModuleContract({ unity,spec, prd, testPlan, requirements }) };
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
  if (dr.coverageRepair) {
    const { status, gaps, added } = dr.coverageRepair;
    lines.push('### 测试计划补充与复审', '', '原有 ' + gaps.length + ' 项缺口，新增用例 ' +
      (added.join('、') || '无') + '。' + (status === 'passed' ? '复审通过。' : '未通过复审。'), '');
  }
  return lines.join('\n');
}

function describeBusinessRequest(item) {
  const path = String(item.path).split('?')[0];
  return escapeCell([item.method, path, '→', [item.expectedStatus].flat().join('/')].join(' '));
}

function businessPlanRows(cases) {
  if (!cases?.length) return [];
  return [
    '### HTTP 业务验收顺序',
    '',
    '下表省略请求体、请求头和查询参数。服务探活只判断能否开始验收。',
    '',
    '| 业务用例 | 矩阵行 | 业务请求与预期状态 | 独立回读 | 判定依据 |',
    '| --- | --- | --- | --- | --- |',
    ...cases.map(item => {
      const read = item.readback;
      const verify = read ?? item;
      const proof = verify.expectNotContains ? '确认目标已移除或不存在' : verify.expectContains ? '核对目标字段' : '核对拒绝状态';
      const cells = [escapeCell(item.id), escapeCell(item.matrixIds.join('、')), describeBusinessRequest(item),
        read ? describeBusinessRequest(read) : '—', proof];
      return '| ' + cells.join(' | ') + ' |';
    }),
    '',
  ];
}

function strategyRows(plan) {
  const strategy = plan.testStrategy;
  if (plan.businessCases?.length) return [
    '- **单元测试** ' + strategy.unit,
    '- **HTTP 业务测试** ' + strategy.api,
    ...(plan.testMatrix.some(r => r.viewport === 'desktop') ? ['- **界面测试** ' + strategy.e2e] : []),
  ];
  return [
    '- **单元测试（Unit）**：' + strategy.unit,
    '- **接口与持久化测试（API / SQLite）**：' + strategy.api,
    '- **端到端浏览器测试（Desktop Edge E2E）**：' + strategy.e2e,
  ];
}

export function renderTestPlanMarkdown(testPlan, spec = {}) {
  const lines = [
    `# 前置测试计划与测试矩阵（Test Plan · 测试左移）：${spec?.title || 'Web 应用'}`,
    '',
    '## 一、分层测试策略（Test Strategy）',
    '',
    ...strategyRows(testPlan),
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
  lines.push(...businessPlanRows(testPlan.businessCases));
  lines.push('## 三、测试准出标准（Exit Criteria）', '');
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

async function runQaTestPlanAudit({ workflowTemplate,repositoryProfile,llm, spec, prd, testPlan, coverageAudit, tracer, signal, receipts }) {
  if (!llm) return null;
  const messages = buildTestPlanReviewMessages({ workflowTemplate,repositoryProfile,spec, prd, testPlan, coverageAudit });
  const res = await llm.chat({ signal, role: 'review', purpose: 'design_review_test_plan_audit', jsonMode: true, maxOutputTokens: 4096, messages });
  if (res.receipt) receipts.push(res.receipt);
  tracer?.recordPrompt('design_review', {
    role: 'review',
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

async function requestPrimaryDesignReview({ taskDifficulty,delta,priorTestPlan,planChanged,evidenceChanged,matrixChanged,sourceSnapshot,workflowTemplate,repositoryProfile, preparationMode, llm, executionMode, stackProfile, requirements, spec, prd, taskPlan, schedule, priorBlockingFindings = [], tracer, signal, receipts }) {
  if (!llm) return { parsed: {}, parseFailed: false };
  const messages = buildDesignReviewMessages({ taskDifficulty,delta,priorTestPlan,planChanged,evidenceChanged,matrixChanged,sourceSnapshot,workflowTemplate,repositoryProfile, preparationMode, executionMode, stackProfile, requirements, spec, prd, taskPlan, schedule, priorBlockingFindings });
  const promptChars=messages.reduce((n,m)=>n+m.content.length,0);
  tracer?.log?.('design_review','info','prompt_size',JSON.stringify({promptChars,retry:Boolean(priorTestPlan)}));
  const res = await llm.chat({ signal, role: 'review', purpose: 'design_review_gate', jsonMode: true, maxOutputTokens: 12288, messages });
  if (res.receipt) receipts.push(res.receipt);
  tracer?.recordPrompt('design_review', {
    role: 'review',
    purpose: 'design_review_gate', promptChars,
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

function skipAdaptiveQaReason(cfg, initial) {
  if (!cfg.adaptive) return null;
  if (initial.verdict === 'pass' && !initial.blockingFindings.length && initial.testPlanReview?.verdict === 'pass') {
    return { code: 'skip_redundant_qa_audit', message: '自适应模式：测试矩阵已满足全部确定性覆盖条件，跳过重复 QA 二次互审调用。' };
  }
  if (onlyCoverageIssues(initial)) {
    return { code: 'skip_pre_repair_qa_audit', message: '自适应模式：确定性覆盖审查已定位全部测试矩阵缺口，直接进入精准补齐，跳过冗余 QA 互审。' };
  }
  return null;
}

async function auditDesign(parsed, cfg, receipts, parseFailed = false) {
  const initial = normalizeDesignReviewOutput(parsed, { ...cfg, parseFailed });
  if (parseFailed || !cfg.llm || initial.blockingFindings.some(f=>f.code==='snapshot_required')) return initial;
  const skip = skipAdaptiveQaReason(cfg, initial);
  if (skip) {
    cfg.tracer?.log?.('design_review', 'info', skip.code, skip.message);
    return initial;
  }
  const reply = await runQaTestPlanAudit({ ...cfg,llm: cfg.llm, spec: cfg.spec, prd: cfg.prd, testPlan: initial.testPlan,
    coverageAudit: initial.testPlanReview, tracer: cfg.tracer, signal: cfg.signal, receipts });
  const qaReview = requireQaVote(cfg.taskPlan, reply);
  return qaReview ? normalizeDesignReviewOutput(parsed, { ...cfg, qaReview }) : initial;
}

function repairedPlan(parsed,testMatrix) {
  const findings=Array.isArray(parsed.blockingFindings) ? parsed.blockingFindings : [];
  const remaining=findings.filter(f=>f?.code!=='qa_coverage');
  const verdict=findings.length && !remaining.length && parsed.verdict==='revise' ? 'pass' : parsed.verdict;
  return {...parsed,verdict,blockingFindings:remaining,testPlan:{...parsed.testPlan,testMatrix}};
}

export async function runDesignReviewGate(options = {}) {
  const cfg = {
    llm: options.llm,
    delta:options.delta,priorTestPlan:options.priorTestPlan,planChanged:options.planChanged,evidenceChanged:options.evidenceChanged,matrixChanged:options.matrixChanged,
    taskDifficulty:options.taskDifficulty, sourceSnapshot:options.sourceSnapshot, workflowTemplate:options.workflowTemplate,
    existingPaths:options.existingPaths, repositoryProfile: options.repositoryProfile,
    preparationMode: options.preparationMode ?? null,
    adaptive: options.adaptive === true,
    stackProfile: options.stackProfile,
    requirements: options.requirements,
    spec: options.spec,
    prd: options.prd ?? null,
    taskPlan: options.taskPlan,
    failFast: options.failFast === true,
    schedule: options.schedule ?? null,
    executionMode: options.executionMode ?? 'greenfield',
    priorBlockingFindings: Array.isArray(options.priorBlockingFindings) ? options.priorBlockingFindings : [],
    parentBaselineId: options.parentBaselineId ?? null,
    tracer: options.tracer ?? null,
    signal: options.signal,
  };
  const receipts = [];
  const guards = runDeterministicDesignGuards(options);
  if (guards.blockingFindings.length) {
    const empty = normalizeDesignReviewOutput({},cfg);
    return finishDesignReview({...empty,...guards,verdict:'revise',summary:'编码前确定性预检未通过'},cfg,receipts);
  }
  const { parsed, parseFailed } = await requestPrimaryDesignReview({ ...cfg, receipts });
  if (cfg.priorTestPlan && !parseFailed) {
    const next=parsed.testPlan || {};
    const baseline=cfg.priorTestPlan.testMatrix || [];
    const ids=new Set(baseline.map(row=>row.id));
    const additions=Array.isArray(next.testMatrix) ? next.testMatrix.filter(row=>!ids.has(row?.id)) : [];
    parsed.testPlan={...cfg.priorTestPlan,...next,testMatrix:[...baseline,...additions]};
  }
  const initial = await auditDesign(parsed, cfg, receipts, parseFailed);
  const normalized = await repairCoverage(cfg, initial, receipts, testMatrix => auditDesign(
    repairedPlan(parsed,testMatrix), cfg, receipts));

  return finishDesignReview(normalized,cfg,receipts);
}

function finishDesignReview(normalized,cfg,receipts) {
  const designReviewHash = hash(JSON.stringify(normalized));
  return {
    ...normalized,
    designReviewHash,
    baseline: {
      baselineId: `dr-base-${designReviewHash.slice(0, 12)}`,
      parentBaselineId: cfg.parentBaselineId,
      sha256: designReviewHash,
      createdAt: new Date().toISOString(),
    },
    designReviewMarkdown: renderDesignReviewMarkdown(normalized, cfg.spec),
    testPlanMarkdown: renderTestPlanMarkdown(normalized.testPlan, cfg.spec),
    riskRegisterMarkdown: renderRiskRegisterMarkdown(normalized.risks, cfg.spec),
    receipts,
    usage: summarizeReceipts(receipts),
  };
}
