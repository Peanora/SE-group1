import { declaredNfrChannel } from './spec/nfr-channel.mjs';
import { persistenceCompanion } from './reports/persistence-link.mjs';
import { parseLatencyTarget, requestedSampleSize } from './latency-targets.mjs';
import { computeLatencyStats } from './reports.mjs';
import {
  evaluateRequirementMatrixRows,
  formatMatrixItemBrief,
  hasZeroRecordedHttpRequests,
  isCasePassing,
  matchesExpectedChannel,
  normalizeExpectedChannel,
  summarizeMatrixResults,
} from './reports/matrix-verification.mjs';

export const NARROW_UI_RE = /\b390(?:\s*(?:px|x\d+))?\b|窄屏|移动|手机|\b(?:mobile|responsive)\b|响应式|触屏|小屏/iu;
const UI_CHANNEL_NFR_RE = /界面|页面|列表.*(?:显示|同步|更新|刷新|展示)|立即(?:显示|同步|更新)|渲染|视图|按钮|(?<!提)交互(?![相斥])|可见(?!性)|(?<!数据行|记录|服务端.*)可见性|\b(?:ui|dom|render(?:ed|ing|s)?|visible)\b/iu;
const SERVER_DATA_VISIBILITY_RE = /(?:服务端|后端|接口|权限|角色|访问控制).{0,24}(?:数据行?|记录|结果).{0,10}可见性/iu;
const EXPLICIT_UI_INTERACTION_RE = /页面|界面|按钮|点击|渲染|视图|弹窗|表单|桌面|浏览器|\b(?:ui|dom|click|button|render)\b/iu;
const UI_CHANNEL_MISSING_REASON = '该条属于界面/交互同步约束，仅接口测试无法替代桌面浏览器验证';
const NARROW_UI_REASON = '仅执行了桌面视口，其他尺寸尚未验证';
const NODE_RUNTIME_RE = /\bnode(?:\.js|:[\w-]+|\s+--test)\b/iu;
const SERVER_CONTRACT_RE = /服务端|后端|应用工厂|启动入口|接口|\b(?:https?|api|node:sqlite|sqlite|server)\b/iu;
const CLIENT_COMPATIBILITY_RE = /浏览器|客户端|桌面|布局|屏幕|视口|样式|前端|键盘|鼠标|滚动|点击|\b(?:browsers?|chrome|chromium|edge|safari|firefox|webkit|desktop|viewport|layout|screen|frontend|css|click|keyboard)\b/iu;

function normId(value) {
  return String(value || '').trim().toUpperCase();
}

function resourceServiceOnly(clause, metric, matrix) {
  // File layout and a CSS content type are server contracts. Rendering or
  // interacting with those assets still requires the desktop channel.
  if (!/\bcreateApp\b/u.test(clause) || !/\bhandle\b/u.test(clause) || !/\bclose\b/u.test(clause)
    || !/静态资源|static (?:files|assets)/iu.test(clause)) return false;
  const contract = [clause, metric].join(' ').replaceAll('文件布局', '');
  if (!matrix.length || NARROW_UI_RE.test(contract) || CLIENT_COMPATIBILITY_RE.test(contract) || UI_CHANNEL_NFR_RE.test(contract)) return false;
  return matrix.every(row => {
    const declared = [row.dimension, row.scenario, row.expectedResult].join(' ');
    if (!/内容类型|content-type|mime/iu.test(declared) || !/请求|获取|request|fetch/iu.test(declared)) return false;
    const intent = declared.replace(/页面|样式|CSS/giu, '');
    return !NARROW_UI_RE.test(intent) && !UI_CHANNEL_NFR_RE.test(intent) && !CLIENT_COMPATIBILITY_RE.test(intent) && !/显示|展示|美观/u.test(intent);
  });
}

function serverCompatibilityOnly(clause, metric, matrix) {
  if (matrix.some(row => normalizeExpectedChannel(row.viewport) !== 'http')) return false;
  if (resourceServiceOnly(clause, metric, matrix)) return true;
  const dependencyContract = /内置(?:功能|模块|库)|依赖|第三方包|\b(?:built-?ins?|dependencies|dependency)\b/iu.test(clause);
  const cliContract = /命令行|标准输出|标准错误|退出码|\b(?:cli|stdout|stderr|argv)\b/iu.test(clause);
  if (!cliContract && !(NODE_RUNTIME_RE.test(clause) && (SERVER_CONTRACT_RE.test(clause) || dependencyContract))) return false;
  const text = [clause, metric, ...matrix.flatMap(row => [row.dimension, row.scenario, row.expectedResult])].join(' ');
  return !NARROW_UI_RE.test(text) && !UI_CHANNEL_NFR_RE.test(text) && !CLIENT_COMPATIBILITY_RE.test(text);
}

export function requiresBrowserChannel(nfr, matrix = []) {
  const explicit = declaredNfrChannel(nfr);
  if (explicit !== null) return explicit === 'browser';
  const clause = `${nfr?.requirement || ''} ${nfr?.testableClause || ''}`;
  if (SERVER_DATA_VISIBILITY_RE.test(clause) && !EXPLICIT_UI_INTERACTION_RE.test(clause)) return false;
  if (/点击|单击|双击|拖拽|\b(?:click|double-click|drag and drop)\b/iu.test(clause)) return true;
  if (nfr?.category === 'usability' || UI_CHANNEL_NFR_RE.test(clause)) return true;
  if (nfr?.category !== 'compatibility') return false;
  return !serverCompatibilityOnly(clause, nfr.metric, matrix);
}

function projectCasesWithNfrIds(cases) {
  return (Array.isArray(cases) ? cases : []).map(item => ({
    ...item,
    _ids: {
      ...item._ids,
      reqIds: [...new Set([...(item._ids?.reqIds ?? []), ...(item._ids?.nfrIds ?? [])])],
    },
  }));
}

export function projectNfrCandidateEvidence(candidateEvidence) {
  return {
    ...candidateEvidence,
    cases: projectCasesWithNfrIds(candidateEvidence?.cases),
    staleCases: projectCasesWithNfrIds(candidateEvidence?.staleCases),
  };
}

function selectPassingObjectsForRow(row, nfrIdUpper, matrixRowCount, projectedCases) {
  const rowIdUpper = normId(row?.id);
  const expectedChannel = normalizeExpectedChannel(row?.viewport);
  const directAll = projectedCases.filter(c => c._ids.matrixIds.includes(rowIdUpper));
  const candidates = directAll.length > 0
    ? directAll
    : (matrixRowCount === 1
      ? projectedCases.filter(c => c._ids.matrixIds.length === 0 && c._ids.reqIds.includes(nfrIdUpper))
      : []);
  return candidates.filter(c => (
    matchesExpectedChannel(c, expectedChannel)
    && isCasePassing(c)
    && !(c._channel === 'http' && hasZeroRecordedHttpRequests(c))
  ));
}

function collectUniquePassedCases(matrix, nfrIdUpper, projectedCases, matchingRows) {
  return [...new Set(
    matrix.flatMap(row => selectPassingObjectsForRow(row, nfrIdUpper, matchingRows, projectedCases)),
  )];
}

// Old plans can link a single measured clause to the same HTTP channel more
// than once. This is one measurement, so count each timing only once. Any
// scenario, input, expected result or other detail denotes a distinct check.
function repeatedMeasurementLinks(nfr, matrix) {
  return nfr.category === 'performance' && matrix.length > 1 && matrix.every(row =>
    normalizeExpectedChannel(row.viewport) === 'http'
    && Object.keys(row).every(key => ['id', 'reqId', 'requirementId', 'viewport'].includes(key)));
}

function performanceEvidence(clause, passed) {
  const target = parseLatencyTarget(clause);
  const stats = computeLatencyStats(passed.filter(item => Array.isArray(item.requestDurationsMs)));
  if (/页面|渲染|首屏|并发|\b(?:concurrent|concurrency|render(?:ed|ing|s)?)\b/iu.test(clause)) {
    return { status: 'untested', detail: '接口耗时无法证明渲染或并发指标' };
  }
  if (!target) {
    const detail = /事务|\btransactions?\b/iu.test(clause)
      ? '事务一致性需独立的回滚或原子性证据' : '未提供可按接口请求验证的 P95 阈值';
    return { status: 'untested', detail };
  }
  const requested = requestedSampleSize(clause);
  if (stats.count < requested) return { status: 'untested', detail: `已采集 ${stats.count} 次，要求 ${requested} 次` };
  if (!stats.count) return { status: 'untested', detail: '关联用例没有请求耗时记录' };
  const ok = target.inclusive ? stats.p95Ms <= target.ms : stats.p95Ms < target.ms;
  return { status: ok ? 'verified' : 'failed', detail: `P95 ${stats.p95Ms}ms，共 ${stats.count} 次请求` };
}

function formatMatrixItemWithReason(item) {
  const brief = formatMatrixItemBrief(item);
  return item.reason ? `${brief}（${item.reason}）` : brief;
}

function formatNfrMatrixGapDetail(matrixEval) {
  const total = matrixEval.results.length;
  const verified = matrixEval.verifiedMatrixIds.length;
  const notes = [];
  if (matrixEval.failedMatrixItems.length) {
    notes.push(`失败：${matrixEval.failedMatrixItems.map(formatMatrixItemWithReason).join('、')}`);
  }
  if (matrixEval.missingMatrixItems.length) {
    notes.push(`缺项：${matrixEval.missingMatrixItems.map(formatMatrixItemWithReason).join('、')}`);
  }
  return `矩阵 ${verified}/${total} 通过（${notes.join('；')}）`;
}

function buildMatrixFieldsFromResults(results) {
  const verifiedMatrixIds = results.filter(r => r.status === 'verified').map(r => r.id);
  const missingMatrixItems = results.filter(r => r.status === 'untested');
  const failedMatrixItems = results.filter(r => r.status === 'failed');
  return {
    matrixResults: results,
    verifiedMatrixIds,
    missingMatrixIds: missingMatrixItems.map(r => r.id),
    failedMatrixIds: failedMatrixItems.map(r => r.id),
    missingMatrixItems,
  };
}

function buildBrowserRequiredResults(nfr, matrix) {
  return matrix.map(row => {
    const rawId = String(row?.id || '').trim();
    return {
      id: rawId || normId(rawId),
      reqId: nfr.id,
      dimension: String(row?.dimension || '').trim(),
      scenario: String(row?.scenario || '').trim(),
      inputType: String(row?.inputType || '').trim().toLowerCase(),
      viewport: String(row?.viewport || '').trim().toLowerCase() || 'desktop',
      expectedChannel: 'browser',
      status: 'untested',
      reason: UI_CHANNEL_MISSING_REASON,
      matchedCases: [],
      passedCount: 0,
      failedCount: 0,
      skippedCount: 0,
    };
  });
}

function buildNfrRowObject(nfr, matrix, { status, detail, matrixFields, caseNames }) {
  return {
    prdId: nfr.id,
    reqId: nfr.id,
    reqTitle: nfr.testableClause,
    priority: 'NFR',
    taskIds: [],
    sourceFiles: [],
    testMatrixIds: matrix.map(tm => tm.id),
    ...matrixFields,
    matchedTestCases: caseNames,
    executionSummary: `${nfr.testableClause} · ${detail}`,
    caseNames,
    status,
    isNfr: true,
  };
}

function evaluateClauseConstraints(nfr, matrixEval, uniquePassedCases) {
  const clause = nfr.testableClause;
  if (NARROW_UI_RE.test(clause) && ['usability', 'compatibility'].includes(nfr.category)) {
    const updated = matrixEval.results.map(r => ({ ...r, status: 'untested', reason: NARROW_UI_REASON }));
    return { status: 'untested', detail: NARROW_UI_REASON, matrixFields: buildMatrixFieldsFromResults(updated) };
  }
  if (nfr.category === 'performance' || /\bp95\b/iu.test(clause)) {
    const perf = performanceEvidence(clause, uniquePassedCases);
    if (perf.status === 'verified') {
      return { status: 'verified', detail: perf.detail, matrixFields: buildMatrixFieldsFromResults(matrixEval.results) };
    }
    const updated = matrixEval.results.map(r => ({ ...r, status: perf.status, reason: perf.detail }));
    return { status: perf.status, detail: perf.detail, matrixFields: buildMatrixFieldsFromResults(updated) };
  }
  const caseSummary = uniquePassedCases.map(item => item.name || item.title).filter(Boolean).join('、');
  const detail = caseSummary || `矩阵 ${matrixEval.verifiedMatrixIds.length}/${matrixEval.results.length} 通过`;
  return { status: 'verified', detail, matrixFields: buildMatrixFieldsFromResults(matrixEval.results) };
}

export function buildSingleNfrRtmRow(nfr, testMatrix, projectedEvidence, browserTestCode) {
  const nfrIdUpper = normId(nfr.id);
  const matrix = testMatrix.filter(tm => normId(tm.reqId || tm.requirementId) === nfrIdUpper);
  if (!matrix.length) {
    return buildNfrRowObject(nfr, matrix, {
      status: 'uncovered',
      detail: '测试矩阵中缺少此项',
      matrixFields: buildMatrixFieldsFromResults([]),
      caseNames: [],
    });
  }
  const uiRequired = requiresBrowserChannel(nfr, matrix);
  const hasDesktopRow = matrix.some(row => normalizeExpectedChannel(row?.viewport) === 'browser');
  const paired = uiRequired && !hasDesktopRow
    ? persistenceCompanion(nfr, matrix, testMatrix, projectedEvidence, browserTestCode) : null;
  if (uiRequired && !hasDesktopRow && !paired) {
    return buildNfrRowObject(nfr, matrix, {
      status: 'untested',
      detail: UI_CHANNEL_MISSING_REASON,
      matrixFields: buildMatrixFieldsFromResults(buildBrowserRequiredResults(nfr, matrix)),
      caseNames: [],
    });
  }

  const repeated = repeatedMeasurementLinks(nfr, matrix);
  const matrixEval = repeated
    ? summarizeMatrixResults(matrix.flatMap(row => evaluateRequirementMatrixRows(nfr.id, [row], projectedEvidence).results))
    : evaluateRequirementMatrixRows(nfr.id, matrix, projectedEvidence);
  const caseNames = [...new Set(matrixEval.results.flatMap(r => r.matchedCases).filter(Boolean))];
  if (matrixEval.failedMatrixItems.length > 0 || matrixEval.missingMatrixItems.length > 0) {
    const status = matrixEval.failedMatrixItems.length > 0 ? 'failed' : 'untested';
    return buildNfrRowObject(nfr, matrix, {
      status,
      detail: formatNfrMatrixGapDetail(matrixEval),
      matrixFields: buildMatrixFieldsFromResults(matrixEval.results),
      caseNames,
    });
  }

  const uniquePassedCases = collectUniquePassedCases(matrix, nfrIdUpper, projectedEvidence?.cases ?? [], repeated ? 1 : matrix.length);
  const clauseOutcome = evaluateClauseConstraints(nfr, matrixEval, uniquePassedCases);
  const row = buildNfrRowObject(nfr, matrix, { ...clauseOutcome, caseNames });
  if (paired) {
    row.browserCompanion = paired;
    row.executionSummary += ' · 同版桌面重载和重启检查 ' + paired.id + ' / ' + paired.reqId;
    row.matchedTestCases.push(paired.title);
  }
  return row;
}

function dedupeMatrixItemsById(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = normId(item?.id);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function mergeNfrMatrixSummary(baseSummary, nfrRows) {
  if (!baseSummary || typeof baseSummary !== 'object') return baseSummary;
  const nfrMatrixResults = nfrRows.flatMap(r => (Array.isArray(r.matrixResults) ? r.matrixResults : []));
  if (!nfrMatrixResults.length) return baseSummary;
  const nfrVerifiedCount = nfrMatrixResults.filter(item => item.status === 'verified').length;
  const nfrMissingItems = nfrRows
    .flatMap(r => (Array.isArray(r.missingMatrixItems) ? r.missingMatrixItems : []))
    .map(item => ({
      id: item.id,
      reqId: item.reqId,
      inputType: item.inputType,
      viewport: item.viewport,
      expectedChannel: item.expectedChannel,
      scenario: item.scenario,
      reason: item.reason,
    }));
  const missingMatrixItems = dedupeMatrixItemsById([
    ...(Array.isArray(baseSummary.missingMatrixItems) ? baseSummary.missingMatrixItems : []),
    ...nfrMissingItems,
  ]);
  const missingMatrixIds = [...new Set([
    ...(Array.isArray(baseSummary.missingMatrixIds) ? baseSummary.missingMatrixIds : []),
    ...missingMatrixItems.map(item => item.id),
  ])];
  const failedMatrixIds = [...new Set([
    ...(Array.isArray(baseSummary.failedMatrixIds) ? baseSummary.failedMatrixIds : []),
    ...nfrRows.flatMap(r => (Array.isArray(r.failedMatrixIds) ? r.failedMatrixIds : [])),
  ])];
  return {
    ...baseSummary,
    totalMatrixItems: (Number(baseSummary.totalMatrixItems) || 0) + nfrMatrixResults.length,
    verifiedMatrixCount: (Number(baseSummary.verifiedMatrixCount) || 0) + nfrVerifiedCount,
    missingMatrixIds,
    failedMatrixIds,
    missingMatrixItems,
  };
}
