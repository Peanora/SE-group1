import { attachIssueEvidence } from './evidence.mjs';
const VALID_SEVS = new Set(['Sev1', 'Sev2', 'Sev3']);
const CATEGORY_OWNER = new Map([
  ['code_defect', 'application'], ['verification_gap', 'verification'], ['documentation_evidence', null],
  ['environment_fault', 'environment'], ['contract_conflict', 'contract_conflict'], ['needs_triage', 'needs_triage'],
]);
const VALID_CATEGORIES = new Set(CATEGORY_OWNER.keys());
const VALID_LEVELS = new Set(['blocking', 'major', 'minor', 'detail']);
const VALID_SOURCE_STAGES = new Set(['meeting', 'design_review', 'coding', 'api_test', 'e2e_test', 'review']);

function inferBugSev(item, severity) {
  if (VALID_SEVS.has(item?.sev)) return item.sev;
  if (severity === 'advisory') return 'Sev3';
  const text = `${item?.key || ''} ${item?.title || ''} ${item?.detail || ''}`.toLowerCase();
  if (/sql|csp|xss|401|403|auth|security|crash|persist|重启|权限|安全|注入|崩溃/u.test(text)) {
    return 'Sev1';
  }
  return 'Sev2';
}

function normalizeIssueClassification(item) {
  const category = VALID_CATEGORIES.has(item?.category) ? item.category : 'code_defect';
  // Deterministic platform rule: documentation_evidence is ALWAYS non-blocking advisory.
  const severity = category === 'documentation_evidence' || item?.level === 'detail'
    ? 'advisory'
    : (item?.severity === 'advisory' ? 'advisory' : 'blocking');
  const level = VALID_LEVELS.has(item?.level) ? item.level : (severity === 'blocking' ? 'blocking' : 'minor');
  const sourceStage = VALID_SOURCE_STAGES.has(item?.sourceStage) ? item.sourceStage : 'not_provided';
  const sev = inferBugSev(item, severity);
  return { category, severity, level, sourceStage, sev };
}

function normalizeIssueIdentity(item, { seatId, category, attempt, idx }) {
  const key = typeof item?.key === 'string' && item.key.trim()
    ? item.key.trim().slice(0, 80)
    : `${seatId}_${category}_${idx + 1}`;
  const bugId = typeof item?.bugId === 'string' && /^BUG-/u.test(item.bugId.trim())
    ? item.bugId.trim()
    : `BUG-R${attempt}-${String(idx + 1).padStart(2, '0')}`;
  const checklistId = typeof item?.checklistId === 'string' ? item.checklistId : null;
  const regressionTests = Array.isArray(item?.regressionTests) ? item.regressionTests : [];
  return { key, bugId, checklistId, regressionTests };
}

function normalizeIssueDetails(item, key) {
  const title = String(item?.title ?? key).slice(0, 200);
  const detail = String(item?.detail ?? '').slice(0, 1200);
  const target = String(item?.target ?? '').slice(0, 200);
  const defaultFault = target ? `${target} 中的逻辑或校验缺陷` : '目标模块实现与规格不一致';
  return {
    title,
    detail,
    target,
    symptom: String(item?.symptom || detail || title).slice(0, 400),
    fault: String(item?.fault || defaultFault).slice(0, 400),
    rootCause: String(item?.rootCause || '未提供').slice(0, 400),
  };
}

function normalizeSingleIssue(item, idx, seatId, attempt) {
  const classification = normalizeIssueClassification(item);
  const identity = normalizeIssueIdentity(item, { seatId, category: classification.category, attempt, idx });
  const details = normalizeIssueDetails(item, identity.key);
  return {
    level: classification.level,
    sourceStage: classification.sourceStage,
    checklistId: identity.checklistId,
    evidence: item?.evidence,
    regressionTests: identity.regressionTests,
    bugId: identity.bugId,
    seatId,
    category: classification.category,
    ...(CATEGORY_OWNER.get(classification.category) ? { ownership: CATEGORY_OWNER.get(classification.category) } : {}),
    ...(typeof item?.caseName === 'string' ? { caseName: item.caseName.slice(0, 300) } : {}),
    ...(Number.isInteger(item?.stepIndex) && item.stepIndex >= 0 ? { stepIndex: item.stepIndex } : {}),
    severity: classification.severity,
    sev: classification.sev,
    key: identity.key,
    ...details,
  };
}

export function isIndependentFinding(item) {
  return VALID_CATEGORIES.has(item?.category)
    && [item.title, item.detail].some(text => typeof text === 'string' && text.trim());
}

export function normalizeSeatIssues(rawIssues, seatId = 'panel', attempt = 1) {
  return (Array.isArray(rawIssues) ? rawIssues : []).map((item, idx) => normalizeSingleIssue(item, idx, seatId, attempt));
}


export function appendLintFindings({seatResults, resolvedStaticAudit, candidateFiles, evidenceFiles, candidateCommit, sourceHash}) {
  const styleSeat = seatResults.find(seat => seat.seatId === 'code_maintainability') ?? seatResults[0];
  for (const finding of resolvedStaticAudit.lint.findings) {
    const file = candidateFiles.find(item => item.path === finding.path);
    if (!file) continue;
    const lines = file.content.split(/\r?\n/u);
    const first = finding.startLine, last = Math.min(lines.length, first + 2);
    const issue = attachIssueEvidence({ key: 'eslint:' + finding.path + ':' + finding.ruleId + ':' + first,
      category: 'code_defect', severity: finding.severity === 'blocking' ? 'blocking' : 'advisory', level: finding.severity,
      sev: finding.severity === 'blocking' ? 'Sev2' : 'Sev3', title: finding.ruleId, detail: finding.message,
      target: finding.path, seatId: styleSeat.seatId, rootCause: finding.ruleId, sourceStage: 'coding',
      evidence: {path:finding.path,startLine:first,endLine:last,quote:lines.slice(first - 1,last).join('\n')},
    }, evidenceFiles, {candidateCommit,sourceHash});
    styleSeat.issues.push(issue);
  }
  for (const seat of seatResults) {
    seat.issueCount = seat.issues.length;
    seat.blockingCount = seat.issues.filter(issue => issue.severity === 'blocking').length;
    if (seat.complete && seat.blockingCount > 0) seat.verdict = 'fail';
  }
}
