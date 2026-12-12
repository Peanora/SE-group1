import { createHash } from 'node:crypto';
import { computeLatencyStats } from '../reports.mjs';
import { validateAcceptanceScript } from './validation.mjs';
import { caseAtLine, plannedCases } from './playwright-source.mjs';

function requireEvidence(condition) {
  if (!condition) throw new Error('Invalid E2E checkpoint: candidate, scripts or prior test results do not match.');
}

function checkNode(node, opts, sourceHash, kind) {
  const { inputContext, testSuite, handoffToNext } = node ?? {};
  requireEvidence(inputContext?.candidateCommit === opts.candidateCommit && inputContext.sourceHash === sourceHash);
  const code = opts.previousScripts?.[kind + 'TestCode'];
  // Old browser suites are evidence only. Never load that code in the new runner.
  requireEvidence(typeof code === 'string' && code.trim() && testSuite?.scriptArtifact);
  if (kind === 'http') requireEvidence(validateAcceptanceScript(code, kind).ok);
  const digest = createHash('sha256').update(code).digest('hex');
  requireEvidence(opts.previousScripts[kind + 'Hash'] === digest && handoffToNext?.artifactHashes?.[testSuite.scriptArtifact] === digest);
  checkResults(testSuite, kind);
  return testSuite;
}

function checkResults(testSuite, kind) {
  const { cases, passed, failed, failures } = testSuite;
  requireEvidence(Array.isArray(cases) && cases.length > 0 && Array.isArray(failures));
  requireEvidence(cases.every(c => c.name && (kind === 'browser' || c.skipped === false) && typeof c.passed === 'boolean'));
  const notRun = cases.filter(c => c.skipped).length;
  requireEvidence(notRun === (testSuite.notRun ?? 0));
  requireEvidence(cases.filter(c => c.passed).length === passed);
  const failedCases = cases.filter(c => !c.passed && !c.skipped);
  // Native reports can include additional suite diagnostics (e.g. missing
  // projects). Only HTTP is reused as a pass. The browser always runs again.
  if (kind === 'browser' && testSuite.runner === 'playwright-test') {
    requireEvidence(failures.length === failed && failedCases.length <= failed
      && failedCases.every(c => failures.some(f => f.name === c.name)));
  } else requireEvidence(cases.length === passed + failed + notRun);
}

function bindCheckpoint(browser, scripts) {
  const titles = browser.browserTitles ?? scripts.browserTitles;
  if (!titles) return browser;
  if (browser.browserTitles && scripts.browserTitles) {
    requireEvidence(JSON.stringify(titles) === JSON.stringify(scripts.browserTitles));
  }
  const plan = plannedCases(scripts.browserTestCode, titles);
  if (!plan) return browser;
  const cases = browser.cases.map(item => {
    const assigned = caseAtLine(plan, item.line);
    requireEvidence(assigned && (!item.caseId || item.caseId === assigned.caseId));
    return { ...item, caseId: assigned.caseId, title: assigned.title };
  });
  return { ...browser, cases, browserTitles: titles };
}

// Only the host can supply archived node traces. No model output or user file
// participates in deciding whether the HTTP stage may be reused.
export function readE2ECheckpoint(opts, sourceHash) {
  const { api_test: api, e2e_test: e2e } = opts.resumeE2E;
  requireEvidence(opts.runBrowser && opts.candidateCommit && api?.status === 'passed' && e2e?.status === 'failed');
  const http = checkNode(api, opts, sourceHash, 'http');
  const browser = checkNode(e2e, opts, sourceHash, 'browser');
  requireEvidence(http.kind === 'api_http_sqlite' && http.failed === 0 && http.failures.length === 0);
  requireEvidence(browser.kind === 'e2e_browser_edge' && browser.failed > 0 && browser.failures.length > 0);
  requireEvidence(e2e.handoffToNext.artifactHashes[http.scriptArtifact] === opts.previousScripts.httpHash);
  return {
    // The previous runner only marks the API stage passed after a confirmed test process exit.
    http: { ok: true, reused: true, passed: http.passed, failed: 0, cases: http.cases, failures: [],
      latencyStats: computeLatencyStats(http.cases), terminationConfirmed: true },
    browser: bindCheckpoint(browser, opts.previousScripts),
  };
}

export function scenarioTitle(item) {
  return item.title || item.name.replace(/\s+\((desktop|mobile)\)/iu, '');
}

export function checkHealedCases(previous, result) {
  if (!result.ok) return; // Keep the genuine failure, including syntax/timeout diagnostics.
  if (result.cases.some(c => c.skipped)) throw new Error('Healed tests must not skip cases.');
  // Old checkpoints have two rows per journey. Require every journey once on PC.
  const actual = result.cases.filter(c => c.project === 'desktop' && c.passed);
  for (const prior of previous) {
    const found = actual.some(c => prior.caseId ? c.caseId === prior.caseId : scenarioTitle(c) === scenarioTitle(prior));
    if (!found) throw new Error('Healed tests dropped a desktop case: ' + scenarioTitle(prior));
  }
}

// A serial first-failure run may reveal a new broken locator only after its
// predecessor was fixed. Progress is bounded by the original frozen order:
// titles and IDs must be unchanged and the verified prefix can only grow.
export function advancedToNextCase(previous, current) {
  const before = previous?.cases ?? [], after = current?.cases ?? [];
  if (!before.length || before.length !== after.length || previous.failed !== 1 || current.failed !== 1) return false;
  if (before.some((old, i) => old.caseId !== after[i].caseId || old.name !== after[i].name)) return false;
  const index = before.findIndex(c => !c.passed);
  const next = after.findIndex(c => !c.passed);
  return index >= 0 && next > index && !before[index].skipped && !after[next].skipped
    && before.slice(index + 1).every(c => c.skipped)
    && after.slice(next + 1).every(c => c.skipped);
}

export function verificationWindow(options) {
  let lastKey = '';
  return {
    limit: options.maxTestRounds,
    stalled: false,
    evaluate(rounds) {
      const current = rounds.at(-1);
      const previous = rounds.at(-2);
      const key = current.review.blockingVerificationGaps.map(i => i.key).sort().join('|');
      const progress = current.execution.http.ok && advancedToNextCase(
        previous?.execution.browserSuite, current.execution.browserSuite);
      if (progress && options.followNewFailures && rounds.length === this.limit) {
        this.limit++;
        options.tracer?.log('e2e_test', 'info', 'new_failure', '上一条场景已通过。继续核对下一条失败场景，保留用例顺序和已通过的检查。');
      }
      this.stalled = Boolean(!progress && lastKey && lastKey === key);
      lastKey = key;
    },
  };
}
