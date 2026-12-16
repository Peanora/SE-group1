import { issueSuite } from '../review/decision.mjs';

// Only explicit IDs in the target are actionable. Prose can mention adjacent
// scenarios as counterexamples. Keep support for older bracketed references.
function references(issue) {
  const target = String(issue.target ?? '');
  const explicit = [...target.matchAll(/(?<![\w-])(?:TM|REQ|NFR)-\d+(?![\w-])/giu)].map(m => m[0]);
  if (explicit.length) return explicit;
  const detail = [issue.title, issue.detail].join(' ');
  return [...detail.matchAll(/\[((?:TM|REQ|NFR)-\d+)\]/giu)].map(m => m[1]);
}

function targets(cases, issue) {
  if (issue.caseId) return cases.filter(c => c.caseId === issue.caseId);
  const tags = references(issue);
  if (tags.length) {
    const selected = new Set();
    for (const tag of tags) {
      const hits = cases.filter(c => String(c.title || c.name).toUpperCase().includes('[' + tag.toUpperCase() + ']'));
      if (!hits.length) return [];
      for (const item of hits) selected.add(item);
    }
    return [...selected];
  }
  const text = [issue.target, issue.title, issue.detail].join(' ');
  return cases.filter(c => (c.title || c.name) && text.includes(c.title || c.name));
}

export function buildTargetedGapRepair(browser, scripts, issues = []) {
  const desktop = browser?.cases?.filter(c => c.project !== 'mobile');
  const gaps = issues.filter(i => issueSuite(i) === 'browser');
  if (!desktop?.length || !gaps.length || gaps.some(g => g.matrixGap)) return null;
  const selected = new Set(), assigned = [];
  for (const issue of gaps) {
    const matched = targets(desktop, issue);
    if (!matched.length) return null;
    for (const item of matched) {
      selected.add(item);
      assigned.push({ ...issue, caseId: item.caseId, caseTitle: item.title ?? item.name });
    }
  }
  const cases = browser.cases.map(c => selected.has(c) ? { ...c, passed: false, gapRepair: true } : c);
  return { browser: { cases, browserTitles: scripts.browserTitles, failures: [], issues: assigned } };
}

function reviewsOnly(feedback) {
  return feedback?.issues?.length && !feedback.httpFailures?.length && !feedback.browserFailures?.length
    && feedback.issues.every(i => issueSuite(i) === 'browser' && i.category === 'verification_gap'
      && i.severity === 'blocking' && i.evidenceStatus !== 'unverified');
}

// The last completed, source-bound browser run survives interruption even
// if an older controller started an unnecessary HTTP draft. No result is
// transferred to a different source or treated as a pass after editing.
export function interruptedGapDraft(stage, feedback) {
  const { scripts, execution } = stage;
  if (!execution?.allPassed || !execution.browserSuite?.ok || !scripts?.browserTestCode || !reviewsOnly(feedback)) return;
  const plan = buildTargetedGapRepair(execution.browserSuite, scripts, feedback.issues);
  if (!plan) return;
  return { mode: 'repair', cases: plan.browser.cases, titles: scripts.browserTitles, failures: [],
    issues: plan.browser.issues, resumeCode: scripts.browserTestCode, sourceHash: execution.sourceHash };
}

export function assignedGaps(issues = [], scenario) {
  return issues.filter(i => {
    if (i.caseId) return i.caseId === scenario.caseId;
    if (i.caseTitle) return i.caseTitle === scenario.name;
    return !i.caseName;
  });
}
