import { isVersionMismatched } from '../reports/matrix-verification.mjs';
import { resolveProjectProfile } from '../../stacks/registry.mjs';
import { evaluateReleasePrerequisites } from '../workflow/node-registry.mjs';

function isSuitePassing(suite) {
  return Boolean(suite?.ok === true && suite.passed > 0 && !suite.failed && !suite.skipped && !suite.notRun);
}

function requiredSuitesForProfile(verification, profile) {
  if (!profile || profile.isLegacyNodeWeb) {
    return [verification.http, verification.browserSuite];
  }
  const engines = profile.verificationEngines || ['http', 'browser'];
  const suites = [];
  if (engines.includes('http')) suites.push(verification.http);
  if (engines.includes('browser')) suites.push(verification.browserSuite);
  if (engines.includes('cli') || engines.includes('package')) suites.push(verification.contractSuite);
  return suites;
}

export function passesRequiredSuites(verification, profile) {
  const suites = requiredSuitesForProfile(verification || {}, profile);
  return suites.length > 0 && suites.every(isSuitePassing);
}

function isColdStartPassing(verification, profile) {
  const cold = verification?.coldStart;
  if (!cold || cold.passed !== true || cold.skipped || cold.terminationConfirmed !== true) return false;
  const engines = profile?.verificationEngines || ['http', 'browser'];
  if (engines.includes('http') || (engines.includes('browser') && profile?.archetypeId !== 'browser-extension' && profile?.stackId !== 'godot4-3d-game')) {
    return cold.httpStatus === 200;
  }
  return true;
}

/** A ZIP is useful for diagnosis even when it has not earned a release. */
export function hasVerifiedArchive(delivery, verification, appProfile = null) {
  const profile = appProfile ? resolveProjectProfile(appProfile) : null;
  return Boolean(delivery?.sha256
    && verification?.status === 'checks_passed'
    && verification.archiveHash === delivery.sha256
    && !isVersionMismatched(verification, delivery.candidateCommit, delivery.sourceHash)
    && !isVersionMismatched(delivery.manifest, delivery.candidateCommit, delivery.sourceHash)
    && verification.sourceUnchanged === true && verification.terminationConfirmed === true
    && isColdStartPassing(verification, profile)
    && passesRequiredSuites(verification, profile));
}

export function canDownloadDelivery(run) {
  const ad = run?.automaticDelivery;
  return Boolean(ad?.status === 'completed'
    && run.integrationReport?.overallPassed === true
    && hasVerifiedArchive(ad.delivery, ad.releaseVerification, run?.appProfile ?? ad?.appProfile ?? null)
    && (!run.nodeEvidenceVersion && !run.nodeTraces?.intake?.evidence
      || evaluateReleasePrerequisites(run, { requireCompletedRelease: true }).ok));
}

const gateNames = {
  p0_verified: '核心需求验证',
  unit_passed: '单元测试',
  api_passed: '接口测试',
  e2e_not_skipped: '浏览器用例',
  contract_passed: '契约与装包验收',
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
