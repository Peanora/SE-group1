// @ts-check
import { buildConsolidatedAppendices } from './summary.mjs';

/**
 * Render Appendix B (RTM + 4-layer integration verification) from a single
 * authoritative formatter shared across initial release, archive re-verification,
 * and brownfield completion so conclusions can never diverge.
 * @param {{ title?: string, rtmMarkdown?: string, integrationMarkdown?: string }} input
 */
export function projectVerificationAppendix({ title = 'Web 应用', rtmMarkdown = '', integrationMarkdown = '' } = {}) {
  return [
    `# 附录 B · 需求追踪矩阵（RTM）与四层自动化验收：${title}`,
    '',
    rtmMarkdown || '_（未生成需求追踪矩阵）_',
    '',
    '---',
    '',
    integrationMarkdown || '_（未生成四层集成测试报告）_',
  ].join('\n');
}

const RECEIPT_DEFAULTS = Object.freeze({
  runId: null,
  projectId: null,
  executionMode: 'greenfield',
  status: 'failed',
  phase: 'release',
  passed: false,
  candidateCommit: null,
  sourceHash: null,
  delivery: null,
  releaseVerification: null,
  integrationReport: null,
  error: null,
  reverified: false,
});

const firstNonEmpty = (...values) => values.find(v => v !== undefined && v !== null && v !== '') ?? null;

/**
 * Build a structured post-seal release & re-verification receipt bound to the
 * immutable ZIP SHA-256 and candidate commit. Distinguishes the final verdict
 * from the pre-seal summary embedded before hashing the archive.
 * @param {any} input
 */
export function buildReleaseReceipt(input = {}) {
  const opts = { ...RECEIPT_DEFAULTS, ...input };
  const del = opts.delivery || {};
  const rv = opts.releaseVerification || {};
  const rep = opts.integrationReport || {};
  const passed = Boolean(opts.passed);
  const coldStartPassed = rv.coldStart ? (rv.coldStart.passed ?? null) : null;
  return {
    version: 1,
    recordedAt: new Date().toISOString(),
    reverified: Boolean(opts.reverified),
    projectId: opts.projectId,
    runId: opts.runId,
    executionMode: opts.executionMode,
    verdict: passed ? 'passed' : 'failed',
    status: opts.status,
    phase: opts.phase,
    candidateCommit: firstNonEmpty(opts.candidateCommit, del.candidateCommit),
    sourceHash: firstNonEmpty(opts.sourceHash, del.sourceHash),
    archiveSha256: firstNonEmpty(del.sha256),
    archiveBytes: del.bytes ?? null,
    overallPassed: Boolean(rep.overallPassed ?? passed),
    releaseVerificationStatus: firstNonEmpty(rv.status),
    coldStartPassed,
    error: passed ? null : firstNonEmpty(opts.error, rv.error),
  };
}

/**
 * Project all three consolidated 1+3 appendices cleanly from structured/source inputs.
 * @param {any} input
 */
export function projectConsolidatedAppendices(input = {}) {
  const built = buildConsolidatedAppendices(input);
  return {
    ...built,
    verificationRtm: projectVerificationAppendix({
      title: input.spec?.title || input.projectName || 'Web 应用',
      rtmMarkdown: input.rtmMarkdown || '',
      integrationMarkdown: input.integrationMarkdown || '',
    }),
  };
}
