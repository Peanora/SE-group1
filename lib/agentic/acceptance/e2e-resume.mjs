import { createHash } from 'node:crypto';
import { computeLatencyStats } from '../reports.mjs';
import { validateAcceptanceScript } from './validation.mjs';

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
  requireEvidence(cases.filter(c => c.passed).length === passed && cases.length === passed + failed + notRun);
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
    browser,
  };
}

export function scenarioTitle(item) {
  return item.title || item.name.replace(/\s+\((desktop|mobile)\)/iu, '');
}

export function checkHealedCases(previous, result) {
  if (!result.ok) return; // Keep the genuine failure, including syntax/timeout diagnostics.
  if (result.cases.some(c => c.skipped)) throw new Error('Healed tests must not skip cases.');
  const names = result.cases.map(c => c.name);
  for (const previousItem of previous) {
    const { name } = previousItem;
    const screen = name.match(/\s+\((desktop|mobile)\)/iu);
    const title = scenarioTitle(previousItem);
    const index = result.cases.findIndex((item, i) => names[i] && (item.name === name ||
      item.title === title && (!screen || item.project === screen[1].toLowerCase())));
    if (index === -1) throw new Error('Healed tests dropped or renamed a case: ' + name);
    names[index] = '';
  }
}
