import { contentRevision } from './planning-review.mjs';

const idleStatuses = new Set(['failed', 'stopped', 'interrupted']);
const verificationModes = new Set(['generate', 'saved', 'compile', 'plan', 'replace_interrupted', 'repair_frozen_checklist']);
const sourceOnly = ['source'];
const approvedSpecification = [...sourceOnly, 'spec', 'spec-approval'];
const approvedPlan = [...approvedSpecification, 'plan', 'plan-approval'];
const approvedVerification = [...approvedPlan, 'verification'];
const acceptedCandidate = [...approvedVerification, 'coding', 'testing'];

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.length > 0;

function claim(run, status, { planning, delivery }) {
  const { stage } = status;
  const interrupted = status.status === 'interrupted';

  if (stage === 'delivery' && record(delivery) && !status.downloadAvailable) {
    return { action: 'delivery', stage, preserves: acceptedCandidate, requiresModelApproval: false, input: delivery };
  }
  if (!interrupted && stage === 'spec' && record(status.retryStageChecklist)
    && nonempty(run.specRevision) && run.specRevision === status.retryStageChecklist.specRevision
    && nonempty(status.retryStageChecklist.roundId)) {
    return { action: 'stage_checklist', stage, preserves: [...sourceOnly, 'spec'], requiresModelApproval: true, input: status.retryStageChecklist };
  }
  if (['coding', 'testing'].includes(stage) && record(status.retryDevelopment) && nonempty(run.planRevision)
    && nonempty(status.retryDevelopment.executionId)) {
    return { action: 'development', stage, preserves: approvedVerification, requiresModelApproval: true, input: status.retryDevelopment };
  }
  const verification = status.retryVerification;
  if (record(verification) && verificationModes.has(verification.mode) && nonempty(run.planRevision)
    && (!interrupted || verification.mode === 'replace_interrupted')) {
    const repairPlan = ['plan', 'repair_frozen_checklist'].includes(verification.mode);
    return { action: 'verification', stage: repairPlan ? 'plan' : 'verification',
      preserves: repairPlan ? approvedSpecification : approvedPlan, requiresModelApproval: true, input: verification };
  }
  const planningStage = planning?.stage ?? stage;
  if (record(planning) && ['spec', 'plan'].includes(planningStage)
    && (planningStage === 'spec' || nonempty(run.specRevision))) {
    return { action: 'planning', stage: planningStage, preserves: planningStage === 'spec' ? sourceOnly : approvedSpecification,
      requiresModelApproval: planning.requiresModelApproval === true, input: planning };
  }
  return null;
}

/**
 * Bind an existing service-admitted recovery route to the observed run. This
 * projection does not authorize recovery or replace the underlying stage gate.
 */
export function projectAutomaticDeliveryRecovery(run, status, { planning, delivery, verificationKey } = {}) {
  const archiveFailed = status?.status === 'completed' && status.stage === 'delivery' && record(delivery);
  if (!run || !status || status.enabled === false || run.sourceSuperseded === true || !idleStatuses.has(status.status) && !archiveFailed
    || ![run.projectId, run.id, run.sourceRevision, status.updatedAt].every(nonempty)) return null;
  const sourceGeneration = run.sourceGeneration ?? 0;
  if (!Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0) return null;

  const recovery = claim(run, status, { planning, delivery });
  if (!recovery) return null;
  const input = structuredClone(recovery.input);
  const revision = contentRevision({
    purpose: 'automatic-delivery-recovery-v1', projectId: run.projectId, runId: run.id,
    sourceRevision: run.sourceRevision, sourceGeneration, specRevision: run.specRevision ?? null, planRevision: run.planRevision ?? null,
    status: status.status, failedStage: status.stage, updatedAt: status.updatedAt,
    proposalId: status.proposalId ?? null, executionId: status.executionId ?? null, candidateCommit: status.candidateCommit ?? null,
    ...recovery, input, verificationKey: recovery.action === 'verification' ? verificationKey ?? null : null,
  });

  return { ...recovery, preserves: [...recovery.preserves], revision, input };
}
