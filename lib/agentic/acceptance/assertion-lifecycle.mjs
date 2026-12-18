import { createHash } from 'node:crypto';
import { ASSERTION_SCOPES } from '../../core/contracts.mjs';

const STAGE_SCOPED_RE = /\[STAGE[-_ ]?SCOPED\]|placeholder|not\s+implemented|\b501\b|暂未实现|尚未开放|占位接口/iu;
const sha256 = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');

export function classifyAssertionScope(testCase) {
  if (!testCase || typeof testCase !== 'object') return ASSERTION_SCOPES[0];
  if (testCase.scope === 'stage_scoped' || testCase.assertionScope === 'stage_scoped') return 'stage_scoped';
  if (testCase.scope === 'invariant' || testCase.assertionScope === 'invariant') return 'invariant';
  const haystack = `${testCase.name || ''} ${testCase.title || ''} ${testCase.detail || ''} ${testCase.assertionText || ''}`;
  return STAGE_SCOPED_RE.test(haystack) ? 'stage_scoped' : 'invariant';
}

export function annotateSuiteAssertionScopes(suite) {
  if (!suite || typeof suite !== 'object') return suite;
  const cases = Array.isArray(suite.cases)
    ? suite.cases.map(item => ({ ...item, assertionScope: classifyAssertionScope(item) }))
    : [];
  return { ...suite, cases };
}

function findMatchingPriorCase(failure, priorCases) {
  const key = String(failure?.caseId || failure?.name || failure?.title || '').trim();
  if (!key) return null;
  return priorCases.find(c => c.caseId === key || c.name === key || c.title === key) || null;
}

/**
 * Partition cross-stage regression failures into hard invariant regressions
 * vs stage-scoped assertions that may have been superseded by a newer stage.
 * @param {any} input
 */
export function evaluateStageRegressionConflicts({ previousSuite, failures = [] } = {}) {
  const annotated = annotateSuiteAssertionScopes(previousSuite);
  const priorCases = annotated?.cases ?? [];
  const invariantRegressions = [];
  const stageScopedConflicts = [];

  for (const failure of failures) {
    const prior = findMatchingPriorCase(failure, priorCases);
    const scope = prior ? prior.assertionScope : classifyAssertionScope(failure);
    const entry = { failure, priorCase: prior, scope };
    if (scope === 'stage_scoped') stageScopedConflicts.push(entry);
    else invariantRegressions.push(entry);
  }
  return {
    invariantRegressions,
    stageScopedConflicts,
    requiresDeveloperRecall: invariantRegressions.length > 0,
    requiresAssertionAdjudication: stageScopedConflicts.length > 0 && invariantRegressions.length === 0,
  };
}

function validateAdjudicationInputs(input, scope) {
  const reasons = [];
  if (!input.priorScriptHash || !input.revisedScriptHash) reasons.push('缺少原测试与修订测试的脚本哈希');
  if (!String(input.supersedingRequirement || '').trim()) reasons.push('缺少新阶段有效需求依据');
  if (!String(input.rationale || '').trim()) reasons.push('缺少独立裁决理由');
  if (scope === 'invariant' && input.humanApproved !== true) {
    reasons.push('长期业务不变量（invariant）禁止由 Agent 自行放宽，必须经人工显式批准');
  }
  if (input.rerunPassed !== true) reasons.push('修订后的测试尚未完成独立重跑通过');
  return reasons;
}

/**
 * Auditable, fail-closed adjudication for superseding a stale stage-scoped assertion.
 * Never allows silent test weakening of invariants.
 * @param {any} input
 */
export function adjudicateStaleAssertion(input = {}) {
  const scope = classifyAssertionScope(input.priorCase);
  const blockers = validateAdjudicationInputs(input, scope);
  const decision = blockers.length === 0 ? 'supersede' : 'rejected';
  const timestamp = input.timestamp || new Date().toISOString();
  const payload = {
    decision,
    scope,
    priorCaseName: input.priorCase?.name || null,
    priorScriptHash: input.priorScriptHash || null,
    revisedCaseName: input.revisedCase?.name || null,
    revisedScriptHash: input.revisedScriptHash || null,
    supersedingRequirement: input.supersedingRequirement || null,
    rationale: input.rationale || null,
    rerunPassed: Boolean(input.rerunPassed),
    humanApproved: Boolean(input.humanApproved),
    blockers,
    timestamp,
  };
  return {
    rulingId: `ruling-${sha256(payload).slice(0, 12)}`,
    ...payload,
    digest: sha256(payload),
  };
}
