import { isVersionMismatched } from '../reports/matrix-verification.mjs';

/** A ZIP is useful for diagnosis even when it has not earned a release. */
export function hasVerifiedArchive(delivery, verification) {
  return Boolean(delivery?.sha256
    && verification?.status === 'checks_passed'
    && verification.archiveHash === delivery.sha256
    && !isVersionMismatched(verification, delivery.candidateCommit, delivery.sourceHash)
    && !isVersionMismatched(delivery.manifest, delivery.candidateCommit, delivery.sourceHash)
    && verification.sourceUnchanged === true && verification.terminationConfirmed === true
    && verification.coldStart?.passed === true && !verification.coldStart.skipped
    && verification.coldStart.terminationConfirmed === true
    && verification.coldStart.httpStatus === 200
    && [verification.http, verification.browserSuite].every(suite => suite?.ok === true
      && suite.passed > 0 && !suite.failed && !suite.skipped && !suite.notRun));
}

export function canDownloadDelivery(run) {
  const ad = run?.automaticDelivery;
  return Boolean(ad?.status === 'completed'
    && run.integrationReport?.overallPassed === true
    && hasVerifiedArchive(ad.delivery, ad.releaseVerification));
}

const gateNames = {
  p0_verified: '核心需求验证',
  unit_passed: '单元测试',
  api_passed: '接口测试',
  e2e_not_skipped: '浏览器用例',
  no_blocking_review: '独立审查',
  zip_verified: '解包复验',
};

export function releaseBlocker(report) {
  const failed = Object.entries(report.exitCriteria).filter(([, ok]) => !ok).map(([key]) => gateNames[key] ?? key);
  for (const item of report.exitEvaluations) {
    if (!item.passed && !gateNames[item.key]) failed.push(item.criterion);
  }
  return '交付已拦截，未通过' + (failed.length ? '「' + failed.join('、') + '」' : '归档证据核对') + '。';
}
