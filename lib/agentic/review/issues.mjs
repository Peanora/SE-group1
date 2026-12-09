import { attachIssueEvidence } from './evidence.mjs';
const VALID_SEVS = new Set(['Sev1', 'Sev2', 'Sev3']);
function inferBugSev(item, severity) {
  if (VALID_SEVS.has(item?.sev)) return item.sev;
  if (severity === 'advisory') return 'Sev3';
  const text = `${item?.key || ''} ${item?.title || ''} ${item?.detail || ''}`.toLowerCase();
  if (/sql|csp|xss|401|403|auth|security|crash|persist|重启|权限|安全|注入|崩溃/u.test(text)) {
    return 'Sev1';
  }
  return 'Sev2';
}

export function normalizeSeatIssues(rawIssues, seatId = 'panel', attempt = 1) {
  return (Array.isArray(rawIssues) ? rawIssues : []).map((item, idx) => {
    const rawCat = item?.category;
    const category = ['code_defect', 'verification_gap', 'documentation_evidence'].includes(rawCat)
      ? rawCat
      : 'code_defect';
    // Deterministic platform rule: documentation_evidence is ALWAYS non-blocking advisory.
    const severity = category === 'documentation_evidence' || item?.level === 'detail'
      ? 'advisory'
      : (item?.severity === 'advisory' ? 'advisory' : 'blocking');
    const key = typeof item?.key === 'string' && item.key.trim()
      ? item.key.trim().slice(0, 80)
      : `${seatId}_${category}_${idx + 1}`;
    const title = String(item?.title ?? key).slice(0, 200);
    const detail = String(item?.detail ?? '').slice(0, 1200);
    const target = String(item?.target ?? '').slice(0, 200);
    const sev = inferBugSev(item, severity);
    return {
      level: ['blocking', 'major', 'minor', 'detail'].includes(item?.level) ? item.level : (severity === 'blocking' ? 'blocking' : 'minor'),
      sourceStage: ['meeting','design_review','coding','api_test','e2e_test','review'].includes(item?.sourceStage) ? item.sourceStage : 'not_provided',
      checklistId: typeof item?.checklistId === 'string' ? item.checklistId : null,
      evidence: item?.evidence,
      regressionTests: Array.isArray(item?.regressionTests) ? item.regressionTests : [],
      bugId: typeof item?.bugId === 'string' && /^BUG-/u.test(item.bugId.trim())
        ? item.bugId.trim()
        : `BUG-R${attempt}-${String(idx + 1).padStart(2, '0')}`,
      seatId,
      category,
      severity,
      sev,
      key,
      title,
      detail,
      target,
      symptom: String(item?.symptom || detail || title).slice(0, 400),
      fault: String(item?.fault || (target ? `${target} 中的逻辑或校验缺陷` : '目标模块实现与规格不一致')).slice(0, 400),
      rootCause: String(
        item?.rootCause
        || '未提供',
      ).slice(0, 400),
    };
  });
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
