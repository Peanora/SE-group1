import assert from 'node:assert/strict';
import test from 'node:test';
import { projectAutomaticDeliveryRecovery } from '../lib/automatic-delivery-recovery.mjs';

const run = { projectId: 'project', id: 'run', sourceRevision: 'source-v1', sourceGeneration: 1,
  specRevision: 'spec-v2', planRevision: 'plan-v3' };
const failed = { enabled: true, status: 'failed', updatedAt: '2026-12-04T00:00:00.000Z' };
const specification = ['source', 'spec', 'spec-approval'];
const plan = [...specification, 'plan', 'plan-approval'];

test('existing stage routes preserve only evidence safe for their continuation', () => {
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...failed, stage: 'spec',
    retryStageChecklist: { specRevision: run.specRevision, roundId: 'round' } }), null);
  const cases = [
    [{ stage: 'verification', retryVerification: { mode: 'generate', agentRole: 'verification_repair' } },
      'verification', 'verification', plan],
    [{ stage: 'verification', retryVerification: { mode: 'plan' } },
      'verification', 'plan', specification],
    [{ stage: 'verification', status: 'stopped', retryVerification: { mode: 'saved' } },
      'verification', 'verification', plan],
    [{ stage: 'verification', retryVerification: { mode: 'compile' } },
      'verification', 'verification', plan],
    [{ stage: 'testing', retryDevelopment: { executionId: 'execution' } },
      'development', 'testing', [...plan, 'verification']],
  ];
  for (const [status, action, stage, preserves] of cases) {
    const recovery = projectAutomaticDeliveryRecovery(run, { ...failed, ...status });
    assert.deepEqual({ action: recovery.action, stage: recovery.stage, preserves: recovery.preserves,
      requiresModelApproval: recovery.requiresModelApproval }, { action, stage, preserves, requiresModelApproval: true });
    assert.match(recovery.revision, /^[a-f0-9]{64}$/u);
  }
});

test('planning and delivery require a supplied trusted recovery descriptor', () => {
  const planning = { stage: 'plan', action: 'revalidate_engineering', attemptId: 'attempt' };
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...failed, stage: 'plan' }), null);
  const revalidate = projectAutomaticDeliveryRecovery(run, { ...failed, stage: 'plan' }, { planning });
  assert.equal(revalidate.action, 'planning');
  assert.deepEqual(revalidate.preserves, specification);
  assert.equal(revalidate.requiresModelApproval, false);
  assert.deepEqual(revalidate.input, planning);
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...failed, stage: 'plan' },
    { planning: { ...planning, requiresModelApproval: true } }).requiresModelApproval, true);

  const delivery = { executionId: 'execution', candidateCommit: 'commit' };
  const verify = projectAutomaticDeliveryRecovery(run, { ...failed, stage: 'delivery' }, { delivery });
  assert.equal(verify.action, 'delivery');
  assert.deepEqual(verify.preserves, [...plan, 'verification', 'coding', 'testing']);
  assert.equal(verify.requiresModelApproval, false);
  assert.deepEqual(verify.input, delivery);
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...failed, stage: 'delivery', downloadAvailable: true }, { delivery }), null);
  const completed = { ...failed, status: 'completed', stage: 'delivery', downloadAvailable: false };
  assert.equal(projectAutomaticDeliveryRecovery(run, completed), null);
  const archive = projectAutomaticDeliveryRecovery(run, completed, { delivery });
  assert.equal(archive.action, 'delivery');
  assert.equal(archive.requiresModelApproval, false);
  assert.deepEqual(archive.preserves, verify.preserves);
  assert.notEqual(archive.revision, verify.revision);
  assert.notEqual(projectAutomaticDeliveryRecovery(run, completed, {
    delivery: { ...delivery, candidateCommit: 'a-new-candidate' },
  }).revision, archive.revision);
});

test('active, historical, incomplete and unrecoverable states do not expose a route', () => {
  const status = { ...failed, stage: 'verification', retryVerification: { mode: 'saved' } };
  for (const state of ['queued', 'running', 'needs_clarification', 'stop_requested', 'completed']) {
    assert.equal(projectAutomaticDeliveryRecovery(run, { ...status, status: state }), null);
  }
  assert.equal(projectAutomaticDeliveryRecovery({ ...run, sourceSuperseded: true }, status), null);
  assert.equal(projectAutomaticDeliveryRecovery({ ...run, sourceRevision: null }, status), null);
  assert.equal(projectAutomaticDeliveryRecovery({ ...run, sourceGeneration: -1 }, status), null);
  assert.equal(projectAutomaticDeliveryRecovery({ ...run, planRevision: null }, status), null);
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...status, updatedAt: undefined }), null);
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...status, enabled: false }), null);
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...status, retryVerification: { mode: 'unrecognized' } }), null);
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...failed, stage: 'spec', retryStageChecklist: { specRevision: 'stale', roundId: 'round' } }), null);
});

test('interrupted states expose only recovery routes admitted by their services', () => {
  const interrupted = { ...failed, status: 'interrupted', stage: 'verification' };
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...interrupted, retryVerification: { mode: 'saved' } }), null);
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...interrupted, retryVerification: { mode: 'replace_interrupted' } }).action, 'verification');
  assert.equal(projectAutomaticDeliveryRecovery(run, { ...interrupted, stage: 'coding', retryDevelopment: { executionId: 'stopped-execution' } }).action, 'development');
  const interruptedPlanning = { ...interrupted, stage: 'spec' };
  assert.equal(projectAutomaticDeliveryRecovery(run, interruptedPlanning), null);
  const planning = { stage: 'spec', key: 'verified-paused-checkpoint', requiresModelApproval: true, operation: { action: 'revalidate_spec', attemptId: 'attempt' } };
  const recoverPlanning = projectAutomaticDeliveryRecovery(run, interruptedPlanning, { planning });
  assert.equal(recoverPlanning.action, 'planning');
  assert.deepEqual(recoverPlanning.preserves, ['source']);
  assert.equal(recoverPlanning.requiresModelApproval, true);
  assert.deepEqual(recoverPlanning.input, planning);
});

test('route revision is canonical and changes with stage, source, plan, or dispatch inputs', () => {
  const stage = { ...failed, stage: 'verification', proposalId: 'proposal',
    retryVerification: { mode: 'saved', evidence: { revision: 'manifest', id: 'proposal' } } };
  const recovery = projectAutomaticDeliveryRecovery(run, stage);
  const canonical = projectAutomaticDeliveryRecovery({ ...run }, { ...stage,
    retryVerification: { evidence: { id: 'proposal', revision: 'manifest' }, mode: 'saved' } });
  assert.equal(recovery.revision, canonical.revision);
  const savedDefinition = projectAutomaticDeliveryRecovery(run, stage, { verificationKey: 'saved-definition-1' });
  assert.notEqual(savedDefinition.revision, recovery.revision);
  assert.notEqual(projectAutomaticDeliveryRecovery(run, stage, { verificationKey: 'saved-definition-2' }).revision, savedDefinition.revision);
  assert.notEqual(recovery.input, stage.retryVerification);
  assert.notEqual(recovery.input.evidence, stage.retryVerification.evidence);
  for (const key of ['projectId', 'id', 'sourceRevision', 'specRevision', 'planRevision']) {
    assert.notEqual(projectAutomaticDeliveryRecovery({ ...run, [key]: 'changed' }, stage).revision, recovery.revision);
  }
  assert.notEqual(projectAutomaticDeliveryRecovery({ ...run, sourceGeneration: 2 }, stage).revision, recovery.revision);
  for (const update of [{ updatedAt: 'later' }, { stage: 'plan' }, { proposalId: 'another-proposal' },
    { retryVerification: { mode: 'saved', evidence: { id: 'other', revision: 'manifest' } } }]) {
    assert.notEqual(projectAutomaticDeliveryRecovery(run, { ...stage, ...update }).revision, recovery.revision);
  }
});
