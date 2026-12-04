import assert from 'node:assert/strict';
import test from 'node:test';
import { contentRevision } from '../lib/planning-review.mjs';
import { advanceSpecificationMeeting, applyStageChecklistAmendments, assertSpecificationMeeting, canRecheckStageChecklist,
  CHECKLIST_REPAIR_PROTOCOL, getStageChecklistRepair, OfflineSpecificationRoles, startSpecificationMeeting } from '../lib/specification-meeting.mjs';

test('a saved source-backed acceptance amendment repairs the canonical behavior on the same round', async () => {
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
  const replacement = '从实际记录读取业务字段集合，存在第三项业务字段即判定失败。';
  const checkId = 'R-011-B1';
  const behavior = artifact => artifact.featureReviews.find(feature => feature.requirementId === 'R-011').checks.find(check => check.id === checkId);
  const stageRule = artifact => artifact.checklist.find(stage => stage.id === 'acceptance').rules.find(rule => rule.requirementId === 'R-011');
  const roles = new OfflineSpecificationRoles();
  const executor = { propose: request => roles.propose(request), async review(request) {
    const { role, nodeId, artifact, binding, artifactRevision, proposalSeat, obligations, attempt } = request;
    const receipt = { role, nodeId, binding, artifactRevision, ...(proposalSeat ? { proposalSeat } : {}),
      kind: 'model_review', evidence: '核对同版检查及原意见。', findings: [], resolutions: [], passed: true };
    if (nodeId !== 'checklist' || role !== 'independent') return receipt;
    if (attempt === 1) return { ...receipt, passed: false, findings: [{ stageId: 'acceptance', definitionField: 'rules',
      checkDefinitionIds: [checkId], location: '验收规则逐项检查', impact: '额外业务字段会漏验。',
      condition: '同版行为及阶段规则均须要求读取实际记录的字段集合。', blocking: true }] };
    const resolved = behavior(artifact).expected.includes(replacement) && stageRule(artifact).reviewFocus.includes(replacement);
    return { ...receipt, passed: resolved, resolutions: obligations.map(({ id }) => ({ id, resolved,
      evidence: resolved ? '两个同版入口均覆盖实际字段集合。' : '阶段规则已变化，逐需求行为仍然遗漏字段集合。' })) };
  } };
  const advance = () => advanceSpecificationMeeting(run, input, { executor });
  for (let index = 0; index < 5; index++) await advance();
  const node = round.nodes.find(item => item.id === 'checklist');
  assert.equal(node.status, 'rejected');
  const target = getStageChecklistRepair(run);
  const findingIds = target.findings.map(({ id }) => id);
  round.checklistRepairAttempts = [{ roundId: round.id, status: 'running', revision: run.specRevision,
    artifactRevision: target.artifactRevision, findingIds, repairProtocol: CHECKLIST_REPAIR_PROTOCOL }];
  const amendment = { findingIds, requirementId: 'R-011', checkDefinitionId: checkId, sourceQuote: requirements[0].sourceQuote, replacement };
  assert.equal(applyStageChecklistAmendments(run, { amendments: [{ ...amendment, sourceQuote: '缺少原文支持。' }], unresolvedFindings: [] }), false);
  assert.equal(applyStageChecklistAmendments(run, { amendments: [amendment], unresolvedFindings: [] }), true);
  round.checklistRepairAttempts[0].status = 'revised';

  // Reproduce the persisted old-runtime failure before enabling canonical projection.
  await advance();
  assert.equal(node.status, 'rejected');
  assert.ok(stageRule(node.artifact).reviewFocus.includes(replacement));
  assert.equal(behavior(node.artifact).expected, requirements[0].acceptance[0]);
  assert.equal(canRecheckStageChecklist(run), false);
  const archivedAttempts = structuredClone(node.attempts);
  const unaffectedFeature = structuredClone(round.featureReviews[1]);
  const unchangedSpec = structuredClone(run.spec);

  run.verificationBehaviorVersion = 1;
  assert.equal(canRecheckStageChecklist(run), true);
  assert.equal(getStageChecklistRepair(run), null);
  await advance();
  assert.equal(node.status, 'passed');
  assert.deepEqual(node.attempts.slice(0, 2), archivedAttempts);
  assert.equal(node.attempts[2].definitionRecheck, true);
  assert.notEqual(node.attempts[2].selfTest.artifactRevision, archivedAttempts[1].selfTest.artifactRevision);
  assert.deepEqual(node.attempts[2].definitionChanges.map(change => [change.stageId, change.definitionField]), [['acceptance', 'rules']]);
  const amended = behavior(node.artifact);
  assert.equal(amended.baseExpected, requirements[0].acceptance[0]);
  assert.equal(amended.expected, `${amended.baseExpected}\n${replacement}`);
  assert.deepEqual(amended.definitionAmendment, { sourceQuote: requirements[0].sourceQuote, artifactRevision: target.artifactRevision, findingIds });
  assert.deepEqual(stageRule(node.artifact).observable, [amended.expected]);
  assert.equal(stageRule(node.artifact).checkCriteria[0].criterion, amended.expected);
  assert.deepEqual(round.featureReviews[1], unaffectedFeature);
  assert.deepEqual(run.spec, unchangedSpec);
  assert.equal(run.specRevision, input.revision);
  assert.equal(run.specReview.rounds.length, 1);
  assert.equal(canRecheckStageChecklist(run), false);
  await advance();
  assertSpecificationMeeting(run, round.bundleRevision);
});
