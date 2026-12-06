import assert from 'node:assert/strict';
import test from 'node:test';
import { contentRevision } from '../lib/planning-review.mjs';
import { advanceSpecificationMeeting, assertSpecificationMeeting, OfflineSpecificationRoles, startSpecificationMeeting } from '../lib/specification-meeting.mjs';

test('consolidated model specification review skips the stage-checklist definition review gate', async () => {
  const requirements = [
    { id: 'R-011', kind: 'functional', title: '仪器记录字段', description: '仪器业务记录只保存名称和可用状态。',
      sourceQuote: '每条仪器业务记录只保存名称和可用状态。', acceptance: ['仪器列表显示名称和可用状态。'] },
    { id: 'R-012', kind: 'functional', title: '清单初始状态', description: '初次打开清单没有记录。',
      sourceQuote: '清单初次打开没有记录。', acceptance: ['初次打开时显示空清单。'] },
  ];
  const source = { filename: 'inventory.md', content: requirements.map(requirement => requirement.sourceQuote).join('\n') };
  const spec = { title: '仪器清单', requirements };
  const run = { id: 'versioned-inventory', projectId: 'inventory', status: 'awaiting_spec', workflowVersion: 2,
    sourceSnapshot: source, sourceRevision: contentRevision(source), spec, specRevision: contentRevision(spec), approvals: {} };
  const round = startSpecificationMeeting(run, { revision: run.specRevision, scenario: 'model_review' });
  const input = { revision: run.specRevision, roundId: round.id };
  const roles = new OfflineSpecificationRoles();
  const reviewedNodes = [];
  const executor = {
    propose: request => roles.propose(request),
    async review(request) {
      reviewedNodes.push(`${request.nodeId}:${request.role}`);
      const { role, nodeId, binding, artifactRevision, proposalSeat } = request;
      return { role, nodeId, binding, artifactRevision, ...(proposalSeat ? { proposalSeat } : {}),
        kind: 'model_review', evidence: '核对同版规格条款与可观察结果。', findings: [], resolutions: [], passed: true };
    },
  };
  for (let index = 0; index < 6; index++) await advanceSpecificationMeeting(run, input, { executor });
  const node = round.nodes.find(item => item.id === 'checklist');
  assert.equal(node.status, 'passed');
  assert.deepEqual(reviewedNodes, ['specification:independent']);
  assert.equal(round.status, 'awaiting_confirmation');
  assertSpecificationMeeting(run, round.bundleRevision);
});
