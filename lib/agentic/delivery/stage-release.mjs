import path from 'node:path';
import { currentTestPlan } from '../nodes/verification-plan.mjs';
import { ensureStageCompletion, checkStageState, stageSourceHash, openTree } from '../workflow/stage-ledger.mjs';
import { verifyStage } from '../acceptance/stage-verification.mjs';
import { ACCEPTANCE_POLICY_HASH, validateAcceptanceScript } from '../acceptance/validation.mjs';
import { createHash } from 'node:crypto';

function validateMilestoneSuite(suite, expected) {
  if (suite.id !== expected.id || suite.policyHash !== ACCEPTANCE_POLICY_HASH || !suite.httpTestCode
    || !validateAcceptanceScript(suite.httpTestCode, 'http').ok
    || createHash('sha256').update(suite.httpTestCode).digest('hex') !== suite.httpHash
    || !expected.requirementIds?.length || JSON.stringify(suite.requirementIds) !== JSON.stringify(expected.requirementIds))
    throw new Error('里程碑脚本、验收策略或主责需求已变化。');
}

export function stageReleaseInput(state, plan, candidate) {
  if (state?.status !== 'completed' || !plan?.stages?.length) throw new Error('阶段交付记录缺失或未完成。');
  checkStageState(state, plan, plan.origin ? openTree(state, plan.origin.digest) : []);
  const stable = ensureStageCompletion(state);
  if (candidate.sourceHash !== stageSourceHash(candidate.files) || !candidate.candidateCommit)
    throw new Error('最终候选源码与验收摘要不一致。');
  const suites = state.stages.map(s => s.suite);
  suites.forEach((suite, index) => validateMilestoneSuite(suite, plan.stages[index]));
  const latest = state.stages.at(-1);
  const receipts = latest.qa.evidence;
  const covers = suite => receipts.some(receipt => {
    if (receipt.stage !== suite.id || receipt.script !== suite.httpHash || receipt.source !== stable.digest
      || !(receipt.passed > 0) || receipt.failed !== 0 || !receipt.terminationConfirmed || !receipt.sourceUnchanged) return false;
    return suite.requirementIds.every(id => receipt.requirements?.includes(id)
      && receipt.names?.some(name => name.includes('[' + id + ']')));
  });
  if (!Array.isArray(receipts) || !suites.every(covers))
    throw new Error('最终阶段缺少对先前里程碑的完整复验。');
  return { stable, suites, changed: stable.digest !== candidate.sourceHash || stable.commit !== candidate.candidateCommit };
}

export async function verifyStageRelease(ctx, candidate) {
  if (!ctx.stagePolicy) return;
  if (!ctx.verifyArchive) throw new Error('分阶段交付必须启用正式包复验。');
  const { stable, suites, changed } = stageReleaseInput(ctx.stageState, ctx.taskPlan, candidate);
  let evidence = ctx.stageState.stages.at(-1).qa.evidence;
  if (changed) {
    const base = { files: candidate.files, digest: candidate.sourceHash, commit: candidate.candidateCommit };
    const run = await verifyStage({
      workspace: path.join(ctx.rootDir, 'release-check'), taskPlan: ctx.taskPlan, spec: ctx.specResult.spec,
      testPlan: currentTestPlan(ctx), executable: ctx.executable, startRuntime: ctx.startRuntime,
    }, {
      base, finalReplay: true, stage: ctx.taskPlan.stages.at(-1), suite: suites.at(-1), previousSuites: suites.slice(0, -1), signal: ctx.combinedSignal,
      reportFailure: error => { throw error; },
    }, { policy: ctx.stagePolicy });
    if (!run.ok || run.digest !== candidate.sourceHash) throw new Error('最终修订未通过里程碑反例复验 ' + run.error);
    evidence = run.evidence;
  }
  ctx.tracer.registerArtifact({
    nodeId: 'release', stageId: 'export', kind: 'json', tier: 'evidence',
    name: 'milestone-release.json', title: '里程碑与最终版本复验对照',
    content: JSON.stringify({ planRevision: ctx.taskPlan.planRevision, milestone: stable.commit, replayed: changed,
      candidateCommit: candidate.candidateCommit, sourceHash: candidate.sourceHash, evidence }, null, 2),
  });
}
