// @ts-check
import { extractRequirementClauses } from './fact-store.mjs';

const ZH_SYNONYMS = [
  [/未支付/gu, '未付款'],
  [/已支付/gu, '已付款'],
  [/自动取消/gu, '自动关闭'],
  [/关单/gu, '关闭订单'],
  [/恢复(?:商品)?库存/gu, '退回库存'],
  [/释放(?:商品)?库存/gu, '退回库存'],
  [/返还库存/gu, '退回库存'],
  [/仅允许/gu, '只有'],
  [/仅限/gu, '只有'],
  [/严禁/gu, '禁止'],
  [/不得/gu, '禁止'],
  [/不可/gu, '不能'],
  [/重发/gu, '重新发送'],
  [/过滤/gu, '筛选'],
  [/撤回/gu, '撤销'],
];

const EN_STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was',
  'were', 'will', 'shall', 'should', 'can', 'could', 'may', 'has', 'have',
  'had', 'not', 'but', 'all', 'any', 'each', 'only', 'user', 'users', 'system',
  'page', 'data', 'item', 'items', 'list', 'view', 'when', 'after', 'before',
]);

const ZH_STOP_BIGRAMS = new Set([
  '用户', '系统', '功能', '页面', '支持', '可以', '能够', '进行', '需要', '应当',
  '应该', '一个', '这个', '那个', '以及', '或者', '同时', '相关', '默认', '自动',
  '如果', '时候', '之后', '之前', '其中', '包括', '实现', '提供', '通过', '按照',
]);

function normalizeText(raw) {
  let text = String(raw ?? '').toLowerCase();
  for (const [pattern, replacement] of ZH_SYNONYMS) {
    text = text.replace(pattern, replacement);
  }
  return text.replace(/[`*_#>\[\]()（）【】「」『』"'“”‘’]/gu, ' ');
}

function extractNumericAnchors(text) {
  const matches = normalizeText(text).match(/\d+(?:\.\d+)?(?:\s*(?:天|小时|分钟|秒|ms|s|次|条|个|%|元|kb|mb|px))?/giu) || [];
  return [...new Set(matches.map(m => m.replace(/\s+/gu, '').toLowerCase()))];
}

function extractSemanticTokens(raw) {
  const norm = normalizeText(raw);
  const tokens = new Set();
  for (const word of norm.match(/[a-z][a-z0-9_-]{1,}/gu) || []) {
    if (!EN_STOP.has(word)) tokens.add(word);
  }
  for (const seg of norm.match(/[\u4e00-\u9fff]{2,}/gu) || []) {
    for (let i = 0; i < seg.length - 1; i += 1) {
      const bg = seg.slice(i, i + 2);
      if (!ZH_STOP_BIGRAMS.has(bg)) tokens.add(bg);
    }
  }
  for (const num of extractNumericAnchors(norm)) {
    tokens.add(`#num:${num}`);
  }
  return tokens;
}

function makeTargetEntry(id, source, body) {
  return {
    id: String(id),
    source,
    tokens: extractSemanticTokens(body),
    numbers: new Set(extractNumericAnchors(body)),
    rawLower: normalizeText(body),
  };
}

function asArray(val) {
  return Array.isArray(val) ? val : [];
}

// The design spec uses English category enums even for Chinese sources.
const NFR_CATEGORIES = new Map([
  ['security', '安全性'], ['performance', '性能'], ['usability', '易用性'],
  ['reliability', '可靠性'], ['compatibility', '兼容性'],
]);

function formatNfrBody(nfr) {
  if (typeof nfr === 'string') return nfr;
  const detail = [nfr?.requirement, nfr?.testableClause, nfr?.target, nfr?.metric, nfr?.description]
    .filter(value => typeof value === 'string' && value.trim()).join(' ');
  if (!detail) return '';
  return [nfr.category, NFR_CATEGORIES.get(nfr.category), detail].filter(Boolean).join(' ');
}

function mapSpecTargetEntries(spec) {
  return asArray(spec?.requirements).map(req => {
    const body = [req.id, req.title, req.description, ...asArray(req.acceptanceCriteria), ...asArray(req.targetRoutes)].filter(Boolean).join(' ');
    return makeTargetEntry(req.id || req.title || 'REQ', 'spec', body);
  });
}

function mapPrdTargetEntries(prd, spec) {
  // A PRD can quote the entire source verbatim. Once a design exists, only
  // linked PRD rows may supplement its requirements.
  const requirements = asArray(spec?.requirements);
  const linked = new Set(requirements.map(r => r.prdId).filter(Boolean));
  // Legacy specs can link by identical title, as in findUnmappedPrdItems.
  const titleKey = value => String(value ?? '').trim().toLowerCase();
  const titles = new Set(requirements.filter(r => !r.prdId).map(r => titleKey(r.title)).filter(Boolean));
  return asArray(prd?.inScope).filter(item => !spec || linked.has(item.id) || titles.has(titleKey(item.title))).map(item => {
    const body = [item.id, item.title, item.requirement ?? item.detail, ...asArray(item.acceptanceCriteria)].filter(Boolean).join(' ');
    return makeTargetEntry(item.id || item.title || 'PRD', 'prd', body);
  });
}

function mapNfrEntries(source) {
  return asArray(source?.nonFunctionalRequirements)
    .map(nfr => ({ nfr, body: formatNfrBody(nfr) }))
    .filter(item => item.body)
    .map(({ nfr, body }) => makeTargetEntry(nfr?.id || 'NFR', 'nfr', body));
}

function supplementalEntries(items, prefix) {
  return asArray(items).map((item, i) => makeTargetEntry(
    prefix + '-' + (i + 1), prefix, typeof item === 'string' ? item : JSON.stringify(item ?? {}),
  ));
}

function buildTargetEntries({ spec = null, prd = null } = {}) {
  return [...mapSpecTargetEntries(spec), ...mapPrdTargetEntries(prd, spec), ...mapNfrEntries(prd)];
}

function buildGlobalSpecText(spec, prd) {
  const parts = [];
  for (const r of Array.isArray(spec?.apiRoutes) ? spec.apiRoutes : []) parts.push(String(r));
  for (const f of Array.isArray(spec?.userFlows) ? spec.userFlows : []) parts.push(typeof f === 'string' ? f : JSON.stringify(f));
  if (spec?.summary) parts.push(String(spec.summary));
  if (spec?.dataModel) parts.push(typeof spec.dataModel === 'string' ? spec.dataModel : JSON.stringify(spec.dataModel));
  if (prd?.summary) parts.push(String(prd.summary));
  return normalizeText(parts.join(' '));
}

function scoreEntryAgainstClause(clause, clauseTokens, entry) {
  // Do not treat a positive dependency as evidence for an explicit exclusion.
  if (entry.source === 'nfr' && /不需要|无需|无须/u.test(clause.text)
    && !/不需要|无需|无须|不依赖|不使用|不要求|不包含|禁止/u.test(entry.rawLower)) {
    return { score: 0, matchedTokens: new Set() };
  }
  if (clause.explicitId && entry.id.toUpperCase() === clause.explicitId.toUpperCase()) {
    return { score: 1, matchedTokens: new Set(clauseTokens) };
  }
  if (!clauseTokens.size) return { score: 0, matchedTokens: new Set() };
  const matched = new Set();
  for (const tok of clauseTokens) {
    if (entry.tokens.has(tok)) matched.add(tok);
  }
  return { score: matched.size / clauseTokens.size, matchedTokens: matched };
}

function findMissingNumbers(clauseNums, matchedEntries, globalSpecText) {
  if (!clauseNums.length) return [];
  const missing = [];
  for (const num of clauseNums) {
    const digits = num.match(/^\d+(?:\.\d+)?/u)?.[0] || num;
    const hitInMatched = matchedEntries.some(e => e.numbers.has(num) || e.rawLower.includes(digits));
    if (!hitInMatched && !globalSpecText.includes(digits)) {
      missing.push(num);
    }
  }
  return missing;
}

function classifyCoverageStatus(bestScore, combinedScore, missingNumbers) {
  if ((bestScore >= 0.42 || combinedScore >= 0.5) && missingNumbers.length === 0) return 'covered';
  if (Math.max(bestScore, combinedScore) >= 0.22) return 'partial';
  return 'uncovered';
}

function combineTopMatchedCount(top) {
  const combined = new Set();
  for (const item of top) {
    for (const tok of item.matchedTokens) combined.add(tok);
  }
  return combined.size;
}

function evaluateSingleClause(clause, entries, globalSpecText) {
  // The list position isn't an amount or a time limit. Keep numbers in the rule.
  const body = clause.text.replace(/^\s*\d+[.)、]\s+/u, '');
  const clauseTokens = extractSemanticTokens(body);
  const scored = entries
    .map(entry => ({ entry, ...scoreEntryAgainstClause(clause, clauseTokens, entry) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score);

  const top = scored.slice(0, 4);
  const bestScore = top[0]?.score ?? 0;
  const combinedScore = clauseTokens.size ? combineTopMatchedCount(top) / clauseTokens.size : 0;
  const relevantEntries = top.filter(item => item.score >= 0.12).map(item => item.entry);
  const missingNumbers = findMissingNumbers(extractNumericAnchors(body), relevantEntries, globalSpecText);
  const status = classifyCoverageStatus(bestScore, combinedScore, missingNumbers);

  return {
    id: clause.id,
    ruleId: clause.ruleId || null,
    explicitId: clause.explicitId || null,
    clauseType: clause.clauseType || (clause.mandatory ? 'mandatory' : 'behavioral'),
    position: clause.position,
    heading: clause.heading || '',
    line: clause.line,
    text: clause.text,
    status,
    score: Number(Math.max(bestScore, combinedScore).toFixed(3)),
    matchedIds: [...new Set(relevantEntries.map(e => e.id))],
    missingNumbers,
  };
}

/**
 * Evaluate deterministic semantic coverage between raw natural-language requirement
 * clauses (including plain-language business conditions without rigid keywords)
 * and structured spec / PRD items.
 * @param {string} rawRequirements
 * @param {{ spec?: Object|null, prd?: Object|null }} [structured]
 */
export function evaluateRequirementCoverage(rawRequirements, { spec = null, prd = null } = {}) {
  const allClauses = extractRequirementClauses(rawRequirements);
  const trackable = allClauses.filter(c => c.trackable);
  const entries = buildTargetEntries({ spec, prd });
  const globalSpecText = buildGlobalSpecText(spec, prd);
  const nfrs = mapNfrEntries(spec);
  const enriched = [...entries, ...nfrs, ...supplementalEntries(spec?.edgeCases, 'edge')];
  const handoffEntries = [
    makeTargetEntry('summary', 'handoff', spec?.summary || ''),
    ...supplementalEntries(prd?.decisions, 'decision'),
  ];
  const handoffClauses = allClauses.filter(c => c.clauseType === 'handoff')
    .map(c => evaluateSingleClause(c, handoffEntries, ''));
  const evaluated = trackable.map(c => {
    const original = evaluateSingleClause(c, entries, globalSpecText);
    // Extra NFRs can displace valid evidence from the four highest-ranked matches.
    if (entries.length === enriched.length || original.status === 'covered') return original;
    const extended = evaluateSingleClause(c, enriched, globalSpecText);
    return extended.status === 'covered' || extended.score > original.score ? extended : original;
  });

  const coveredCount = evaluated.filter(c => c.status === 'covered').length;
  const partialCount = evaluated.filter(c => c.status === 'partial').length;
  const uncoveredClauses = evaluated.filter(c => c.status === 'uncovered');
  const partialClauses = evaluated.filter(c => c.status === 'partial');
  const total = evaluated.length;
  const coverageRatio = total > 0 ? Number(((coveredCount + partialCount * 0.5) / total).toFixed(3)) : 1;
  const strictCoverageRatio = total > 0 ? Number((coveredCount / total).toFixed(3)) : 1;

  return {
    totalClauses: allClauses.length,
    totalTrackableClauses: total,
    coveredCount,
    partialCount,
    uncoveredCount: uncoveredClauses.length,
    coverageRatio,
    strictCoverageRatio,
    clauses: evaluated,
    handoffClauses,
    uncoveredClauses,
    partialClauses,
  };
}

function clauseTag(item) {
  return item.ruleId || item.explicitId || item.id;
}

function appendUncoveredLines(lines, uncovered) {
  if (!uncovered?.length) return;
  lines.push('', '### 未覆盖原始条款（需在研发与验收阶段补齐）');
  for (const item of uncovered.slice(0, 15)) {
    lines.push(`- **[${clauseTag(item)} · ${item.clauseType}]** ${item.text}`);
  }
}

function appendPartialLines(lines, partial) {
  if (!partial?.length) return;
  lines.push('', '### 部分覆盖 / 数值待核对条款');
  for (const item of partial.slice(0, 10)) {
    const numNote = item.missingNumbers?.length ? `（缺数值：${item.missingNumbers.join(', ')}）` : '';
    lines.push(`- **[${clauseTag(item)}]** → ${item.matchedIds.join(', ') || '—'}${numNote}：${item.text}`);
  }
}

/**
 * Render a concise Markdown section summarizing raw-to-spec semantic coverage.
 * @param {ReturnType<typeof evaluateRequirementCoverage>|null|undefined} coverage
 */
export function renderRequirementCoverageMarkdown(coverage) {
  if (!coverage || (!coverage.totalTrackableClauses && !coverage.handoffClauses?.length)) return '';
  const pct = Math.round((coverage.coverageRatio ?? 1) * 100);
  const lines = [
    '',
    '## 原始需求条款覆盖核对',
    '',
    `- **可追踪业务条款**：${coverage.totalTrackableClauses} 条（完整覆盖 ${coverage.coveredCount} / 部分覆盖 ${coverage.partialCount} / 未覆盖 ${coverage.uncoveredCount}，综合覆盖率 **${pct}%**）`,
  ];
  if (coverage.handoffClauses?.length) {
    lines.push('', '### 交付指令（单独核对，不计入业务覆盖率）');
    for (const item of coverage.handoffClauses) lines.push(`- [${item.id}] ${item.status} · ${item.text}`);
  }
  appendUncoveredLines(lines, coverage.uncoveredClauses);
  appendPartialLines(lines, coverage.partialClauses);
  return `${lines.join('\n')}\n`;
}
