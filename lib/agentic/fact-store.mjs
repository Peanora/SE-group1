// @ts-check
import { createHash } from 'node:crypto';
import { buildRepoMap, implementedReturnIndex } from './coder/interface-index.mjs';

const MANDATORY_ZH_RE = /(?:只有|仅限|仅允许|只能|必须|不得|禁止|严禁|不能|不允许|不可|确保|保证|唯一|不可重复|上限|下限|最多|至少|不超过|不少于|权限|角色|鉴权|审批|撤回|回滚|并发|冲突|锁定|持久化|重启后|保留|删除前|二次确认|状态流转|校验|拦截|拒绝|401|403|409)/u;
const MANDATORY_EN_RE = /\b(?:must|shall|only|never|forbid|forbidden|prohibit|cannot|must not|require|required|unique|at most|at least|no more than|permission|role|auth|unauthorized|401|403|409|withdraw|approve|approval|rollback|concurrent|conflict|persist|persistence|restart|validate|reject)\b/iu;
const CONDITION_ZH_RE = /(?:如果|若[^干]|当[^，。；\n]{1,24}(?:时|后)|超过|低于|高于|大于|小于|满\s*\d|未[^，。；\n]{1,12}(?:时|前|后)|默认|自动|同步|联动|触发|定时|过期|失效|退回|释放|恢复|重发|重新发送|批量|导出|导入|筛选|过滤|排序|分页|搜索|仅显示|显示为|提示|跳转|归档|置顶|草稿|提交后|完成后|取消后|修改[^，。；\n]{0,12}后|删除[^，。；\n]{0,12}后|登录后|注册后|创建后|更新后|结算|扣减|退款|通知|提醒|统计|汇总|计算)/u;
const CONDITION_EN_RE = /\b(?:if|when|whenever|unless|once|after|before|exceeds?|above|below|under|over|defaults?\s+to|automatically|triggers?|expires?|restores?|reverts?|refunds?|releases?|syncs?|exports?|imports?|filters?|sorts?|paginates?|searches?|redirects?|displays?|shows?|calculates?|counts?|notifies?|archives?)\b/iu;
const BACKGROUND_FLUFF_RE = /^\s*(?:背景说明|项目背景|产品背景|视觉风格|示例说明|备注说明)\s*[：:]/u;
const LIST_LEAD_IN_RE = /(?:以下|下列|如下|具体(?:规则|要求|约束|内容|功能|如下)|the\s+following)[^。！？;\n]{0,64}[:：]\s*$/iu;
const ILLUSTRATIVE_EXAMPLE_RE = /^\s*(?:比如|又比如|例如|譬如|举例来说|for example\b|e\.g\.)/iu;
const RHETORICAL_QUESTION_RE = /[？?]\s*$/u;
const isMandatoryText = text => MANDATORY_ZH_RE.test(text) || MANDATORY_EN_RE.test(text);
const isConditionText = text => CONDITION_ZH_RE.test(text) || CONDITION_EN_RE.test(text);
const BULLET_LINE_RE = /^\s*(?:[-*•·]|\d+[.)、])\s+/u;
const NUMBERED_CLAUSE_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:(?:REQ|NFR|PRD|RULE|AC|FR|US|SRC)-\d+|\d+[.)、])\s*/u;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+)$/u;

function hashJson(value) {
  return createHash('sha256').update(JSON.stringify(value ?? null), 'utf8').digest('hex').slice(0, 16);
}

const FUNCTION_RE = /(?:用户|管理员|访客|系统|程序|工具|命令行)(?:可|能|将|负责)|^(?:支持|允许|提供|新增|添加|记录|展示|生成|读取|解析|转换|保存|仅接受)|(?:输入|输出|格式化|退出码|--help)|\b(?:users? can|supports?|prints?|returns?)\b/iu;

// Only exempt a complete sequence of delivery instructions. A mixed sentence
// must still be checked if any part describes product behaviour.
function isHandoff(text) {
  const body = text.replace(BULLET_LINE_RE, '').replace(/^(?:(?:实现|开发|项目|任务)?完成后|交付后|发布后)[，,]?/u, '');
  if (/^在原会话(?:中)?(?:向我)?(?:提交交接说明|汇报|回报)(?:测试结果|检查结果|交付路径)?[。.]?$/u.test(body)) return true;
  const parts = body.replace(/[。；;！!]$/u, '').split(/[，,]/u);
  return parts.every(part => /^(?:请|再|并|然后|实际|继续|向我|先|最后)*(?:更新进度|汇报进度|运行(?:全部|自动化)?测试|(?:汇报|报告|反馈)(?:测试结果|测试数|测试情况|失败项|交付路径)(?:[、和及](?:测试数|测试结果|失败项|交付路径|通过数))*|(?:提供|交付|打包)(?:可下载的?)?(?:项目)?(?:源码|源代码)?\s*ZIP(?:包)?)$/iu.test(part.trim()));
}

function splitParagraphSentences(paragraph) {
  const parts = paragraph
    .split(/(?<=[。！？；;!?\n])\s*/u)
    .map(s => s.trim())
    .filter(Boolean);
  if (parts.length <= 1) return [paragraph];
  const merged = [];
  for (const part of parts) {
    if (merged.length && part.length < 8 && !FUNCTION_RE.test(part) && !isHandoff(part)) merged[merged.length - 1] += part;
    else merged.push(part);
  }
  return merged;
}

function resolveClauseType(text, { mandatory, condition, numbered, explicitId }) {
  if (mandatory) return 'mandatory';
  if (condition) return 'condition';
  const bullet = BULLET_LINE_RE.test(text);
  const bodyLen = text.replace(BULLET_LINE_RE, '').trim().length;
  if (FUNCTION_RE.test(text) || explicitId || numbered || (bullet && bodyLen >= 10)) return 'behavioral';
  return 'context';
}

function isListLeadIn(text) {
  return !NUMBERED_CLAUSE_RE.test(text) && !BULLET_LINE_RE.test(text) && !/\b(?:REQ|NFR|PRD|RULE|AC)-\d+\b/u.test(text) && LIST_LEAD_IN_RE.test(text);
}

function classifyClauseImportance(text) {
  if (isHandoff(text)) {
    return { mandatory: false, condition: false, clauseType: 'handoff', trackable: false, numbered: false, explicitId: null, score: 1 };
  }
  if (isListLeadIn(text) || ILLUSTRATIVE_EXAMPLE_RE.test(text) || RHETORICAL_QUESTION_RE.test(text)) {
    return { mandatory: false, condition: false, clauseType: 'context', trackable: false, numbered: false, explicitId: null, score: 1 };
  }
  return businessImportance(text);
}

function businessImportance(text) {
  const isFluff = BACKGROUND_FLUFF_RE.test(text);
  const mandatory = isMandatoryText(text);
  const condition = !mandatory && !isFluff && isConditionText(text);
  const numbered = NUMBERED_CLAUSE_RE.test(text);
  const explicitId = text.match(/\b((?:REQ|NFR|PRD|RULE|AC)-\d+)\b/u)?.[1] ?? null;
  const clauseType = isFluff && !mandatory ? 'context' : resolveClauseType(text, { mandatory, condition, numbered, explicitId });
  const trackable = clauseType !== 'context';
  let score = 1;
  if (mandatory) score += 6;
  else if (condition) score += 5;
  else if (clauseType === 'behavioral') score += 2;
  if (numbered) score += 3;
  if (explicitId) score += 3;
  if (/\d+(?:\s*(?:ms|s|秒|分钟|小时|天|条|个|次|%|KB|MB))/iu.test(text)) score += 2;
  return { mandatory, condition, clauseType, trackable, numbered, explicitId, score };
}

function splitLongTextLines(rawText) {
  const lines = String(rawText ?? '').replace(/\r\n/gu, '\n').split('\n');
  const blocks = [];
  let heading = '';
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const h = HEADING_RE.exec(trimmed);
    if (h) {
      heading = h[2].trim();
      continue;
    }
    for (const sentence of splitParagraphSentences(trimmed)) {
      blocks.push({ line: i + 1, heading, text: sentence });
    }
  }
  return blocks;
}

/**
 * Deterministically segment raw requirements into numbered source clauses and
 * identify mandatory business/constraint rules regardless of document position
 * (head, middle, or tail).
 * @param {string} rawText
 */
export function extractRequirementClauses(rawText) {
  const blocks = splitLongTextLines(rawText);
  const total = Math.max(1, blocks.length);
  return blocks.map((block, idx) => {
    const info = classifyClauseImportance(block.text);
    const id = `SRC-${String(idx + 1).padStart(2, '0')}`;
    const ruleId = info.mandatory ? `RULE-${String(idx + 1).padStart(2, '0')}` : null;
    const position = idx < total * 0.25 ? 'head' : idx > total * 0.75 ? 'tail' : 'middle';
    return {
      id,
      ruleId,
      explicitId: info.explicitId,
      heading: block.heading,
      line: block.line,
      position,
      mandatory: info.mandatory,
      condition: info.condition,
      clauseType: info.clauseType,
      trackable: info.trackable,
      numbered: info.numbered,
      score: info.score,
      text: block.text,
    };
  });
}

function makeFact(kind, factId, payload, links = {}) {
  return {
    kind,
    factId: String(factId),
    versionHash: hashJson(payload),
    links,
    payload,
  };
}

const asList = value => (Array.isArray(value) ? value : []);
const pickOrNull = value => (value === undefined ? null : value);

function indexCoverageByClauseId(requirementCoverage) {
  const map = new Map();
  for (const item of [...asList(requirementCoverage?.clauses), ...asList(requirementCoverage?.handoffClauses)]) {
    map.set(item.id, item);
  }
  return map;
}

function pushClauseFacts(facts, requirements, requirementCoverage = null) {
  const clauses = extractRequirementClauses(requirements);
  const covMap = indexCoverageByClauseId(requirementCoverage);
  for (const clause of clauses) {
    if (!clause.trackable && clause.clauseType !== 'handoff' && clauses.length > 60) continue;
    const cov = covMap.get(clause.id) || null;
    const specReqIds = asList(cov?.matchedIds).filter(id => !/^(?:summary|edge-|decision-)/u.test(id));
    facts.push(makeFact('source_clause', clause.ruleId || clause.id, {
      id: clause.id, ruleId: clause.ruleId, explicitId: clause.explicitId,
      heading: clause.heading, line: clause.line, position: clause.position,
      mandatory: clause.mandatory, clauseType: clause.clauseType, trackable: clause.trackable,
      coverageStatus: cov?.status ?? null,
      missingNumbers: asList(cov?.missingNumbers),
      text: clause.text,
    }, specReqIds.length ? { reqIds: specReqIds } : {}));
  }
}

function pushPrdAndSpecFacts(facts, meeting, spec) {
  for (const item of asList(meeting?.prd?.inScope)) {
    const sourceIds = asList(item.sourceIds);
    facts.push(makeFact('prd_item', item.id, {
      id: item.id, title: item.title, priority: item.priority, requirement: item.requirement,
      sourceIds, evidenceStatus: pickOrNull(item.evidenceStatus),
    }, { sourceIds }));
  }
  for (const req of asList(spec?.requirements)) {
    const prdId = pickOrNull(req.prdId);
    facts.push(makeFact('requirement', req.id, {
      id: req.id, prdId, title: req.title, description: req.description, priority: pickOrNull(req.priority),
    }, { prdIds: prdId ? [prdId] : [] }));
  }
}

function pushNfrFacts(facts, meeting, spec) {
  const nfrs = asList(spec?.nonFunctionalRequirements).length
    ? spec.nonFunctionalRequirements
    : asList(meeting?.prd?.nonFunctionalRequirements);
  for (const nfr of nfrs) {
    facts.push(makeFact('requirement', nfr.id, {
      id: nfr.id, isNfr: true, category: pickOrNull(nfr.category),
      requirement: pickOrNull(nfr.requirement), metric: pickOrNull(nfr.metric),
      testableClause: pickOrNull(nfr.testableClause),
    }));
  }
}

function collectRequirementFacts(facts, { requirements, meeting, spec, requirementCoverage }) {
  pushClauseFacts(facts, requirements, requirementCoverage ?? spec?.sourceCoverage ?? null);
  pushPrdAndSpecFacts(facts, meeting, spec);
  pushNfrFacts(facts, meeting, spec);
}

function pushCodeContracts(facts, candidateFiles) {
  if (!Array.isArray(candidateFiles) || !candidateFiles.length) return;
  const repoMap = buildRepoMap(candidateFiles, { maxChars: 4800 });
  const returnIndex = implementedReturnIndex(candidateFiles);
  if (repoMap) facts.push(makeFact('contract', 'REPO-MAP', { kind: 'repo_map', summary: repoMap }));
  if (returnIndex) facts.push(makeFact('contract', 'RETURN-INDEX', { kind: 'return_index', summary: returnIndex }));
}

function collectContractAndTaskFacts(facts, { spec, taskPlan, candidateFiles }) {
  for (const [idx, route] of asList(spec?.apiRoutes).entries()) {
    facts.push(makeFact('contract', `API-${String(idx + 1).padStart(3, '0')}`, { kind: 'api_route', definition: route }));
  }
  for (const [idx, model] of asList(spec?.dataModel).entries()) {
    facts.push(makeFact('contract', `DATA-${String(idx + 1).padStart(3, '0')}`, { kind: 'data_model', definition: model }));
  }
  pushCodeContracts(facts, candidateFiles);
  for (const task of asList(taskPlan?.tasks)) {
    const reqIds = asList(task.requirementIds);
    facts.push(makeFact('task', task.id, {
      id: task.id, title: task.title, phase: pickOrNull(task.phase),
      dependsOn: asList(task.dependsOn), requirementIds: reqIds,
      writePaths: asList(task.writePaths), acceptance: asList(task.acceptance),
    }, { reqIds }));
  }
}

function pushTestAndDefectFacts(facts, testPlan, bugTracker) {
  for (const row of asList(testPlan?.testMatrix)) {
    const reqId = pickOrNull(row.reqId);
    facts.push(makeFact('test_case', row.id, {
      id: row.id, reqId, dimension: pickOrNull(row.dimension),
      viewport: row.viewport || 'api', scenario: row.scenario, expectedResult: row.expectedResult,
    }, { reqIds: reqId ? [reqId] : [] }));
  }
  for (const bug of asList(bugTracker)) {
    facts.push(makeFact('defect', bug.bugId || bug.key, {
      bugId: pickOrNull(bug.bugId), key: bug.key, status: bug.status,
      sev: pickOrNull(bug.sev), category: pickOrNull(bug.category), target: pickOrNull(bug.target),
      title: pickOrNull(bug.title), symptom: pickOrNull(bug.symptom),
      fault: pickOrNull(bug.fault), rootCause: pickOrNull(bug.rootCause),
    }));
  }
}

function pushDeliveryStateFact(facts, { rtm, integrationReport, releaseVerification, delivery }) {
  if (!rtm?.summary && !integrationReport && !delivery && !releaseVerification) return;
  const del = delivery || {};
  const rep = integrationReport || {};
  const rv = releaseVerification || {};
  facts.push(makeFact('version', 'delivery_state', {
    candidateCommit: del.candidateCommit || rep.candidateCommit || null,
    sourceHash: del.sourceHash || rep.sourceHash || null,
    archiveSha256: pickOrNull(del.sha256),
    archiveBytes: pickOrNull(del.bytes),
    overallPassed: pickOrNull(rep.overallPassed),
    overallStatus: pickOrNull(rep.overallStatus),
    releaseVerificationStatus: pickOrNull(rv.status),
    coldStartPassed: pickOrNull(rv.coldStart?.passed),
    rtmSummary: pickOrNull(rtm?.summary),
  }));
}

function collectVerificationAndVersionFacts(facts, input) {
  pushTestAndDefectFacts(facts, input.testPlan, input.bugTracker);
  pushDeliveryStateFact(facts, input);
}

/**
 * Build the canonical versioned Project Fact Ledger for a run.
 * Serves as the single source of truth shared by task-scoped context retrieval
 * and 1+3 report projections.
 * @param {any} input
 */
export function buildRunFactLedger(input = {}) {
  const facts = [];
  collectRequirementFacts(facts, input);
  collectContractAndTaskFacts(facts, input);
  collectVerificationAndVersionFacts(facts, input);
  const byKind = {};
  for (const fact of facts) {
    byKind[fact.kind] = (byKind[fact.kind] || 0) + 1;
  }
  return {
    version: 1,
    projectId: input.projectId ?? null,
    runId: input.runId ?? null,
    generatedAt: new Date().toISOString(),
    factCount: facts.length,
    countsByKind: byKind,
    facts,
  };
}

function matchesQuery(fact, { kindSet, idSet, reqSet, keyword }) {
  if (kindSet && !kindSet.has(fact.kind)) return false;
  if (idSet && !idSet.has(fact.factId)) return false;
  if (reqSet) {
    const linked = Array.isArray(fact.links?.reqIds) ? fact.links.reqIds : [];
    const selfHit = reqSet.has(fact.factId) || reqSet.has(fact.payload?.explicitId);
    if (!selfHit && !linked.some(id => reqSet.has(id))) return false;
  }
  if (keyword) {
    const hay = `${fact.factId} ${JSON.stringify(fact.payload)}`.toLowerCase();
    if (!hay.includes(keyword)) return false;
  }
  return true;
}

function toFilterSet(arr) {
  return Array.isArray(arr) && arr.length ? new Set(arr) : null;
}

/**
 * Query the unified Project Fact Ledger by kind, IDs, requirement IDs, or text keyword.
 * @param {{ facts?: Array<any> }|Array<any>} ledger
 * @param {{ kinds?: string[], ids?: string[], reqIds?: string[], search?: string, limit?: number }} [query]
 */
export function queryRunFacts(ledger, query = {}) {
  const list = Array.isArray(ledger) ? ledger : asList(ledger?.facts);
  const filters = {
    kindSet: toFilterSet(query.kinds),
    idSet: toFilterSet(query.ids),
    reqSet: toFilterSet(query.reqIds),
    keyword: typeof query.search === 'string' ? query.search.trim().toLowerCase() : '',
  };
  const limit = Number.isInteger(query.limit) && query.limit > 0 ? Math.min(100, query.limit) : 40;
  return list.filter(fact => matchesQuery(fact, filters)).slice(0, limit);
}
