import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBehaviorReferencePatch } from '../lib/verification-behavior-patch.mjs';
import { verificationBehaviorScenarios } from '../lib/verification-behavior-witnesses.mjs';
import { inspectVerificationBehaviorCoverage } from '../lib/verification-behavior-coverage.mjs';
import { createVerificationModel } from '../lib/verification-model.mjs';

function fixture() {
  const baseline = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'fill', session: 'visitor', requirementIds: ['R1'], op: 'fill', testId: 'input', value: 'known input' },
    { id: 'result', session: 'visitor', requirementIds: ['R1'], op: 'text', testId: 'result', value: 'Exact expected' },
  ], behaviorMappings: [
    { behaviorId: 'R1-B1', scenarioId: 'browser', operationStepIds: ['open'], assertionStepIds: ['result'] },
    { behaviorId: 'R2-B1', scenarioId: 'browser', operationStepIds: ['fill'], assertionStepIds: ['result'] },
  ] };
  const context = { baseline, targets: ['R2-B1'], requirementIds: ['R1', 'R2'] };
  const patch = { tagAdditions: ['fill', 'result'].map(stepId => ({ stepId, requirementIds: ['R2'], reason: 'The approved second behavior uses this input and observable result.' })),
    assertionCopies: [{ sourceStepId: 'result', id: 'second-result' }], replacements: [{ behaviorId: 'R2-B1',
      mappings: [{ scenarioId: 'browser', operationStepIds: ['fill'], assertionStepIds: ['second-result'] }] }] };
  return { context, patch };
}
test('reference patch preserves controls, order, expectations and successful mappings', () => {
  const { context, patch } = fixture(), before = structuredClone(context);
  const result = decodeBehaviorReferencePatch(JSON.stringify(patch), context);
  assert.deepEqual(context, before);
  assert.deepEqual(result.steps.slice(0, 3).map(({ requirementIds, ...step }) => step), context.baseline.steps.map(({ requirementIds, ...step }) => step));
  assert.equal(result.steps[3].value, 'Exact expected');
  assert.deepEqual(result.behaviorMappings[0], context.baseline.behaviorMappings[0]);
  const requirements = ['R1', 'R2'].map(id => ({ id, behaviors: [{ id: `${id}-B1`, kind: 'browser', description: 'Approved result' }] }));
  assert.equal(inspectVerificationBehaviorCoverage({ requirements, mappings: result.behaviorMappings,
    scenarios: verificationBehaviorScenarios({ browser: result, steps: [] }) }).passed, true);
});
test('remaining shared observations get real target-owned copies without changing protected mappings', () => {
  const { context, patch } = fixture();
  patch.assertionCopies = [];
  patch.replacements[0].mappings[0].assertionStepIds = ['result'];
  const result = decodeBehaviorReferencePatch(JSON.stringify(patch), context);
  assert.deepEqual(result.behaviorMappings[0], context.baseline.behaviorMappings[0]);
  assert.notEqual(result.behaviorMappings[1].assertionStepIds[0], 'result');
  assert.equal(result.steps[3].value, context.baseline.steps[2].value);
});
test('target mapping ownership is compiled from approved IDs without a redundant tag list', () => {
  const { context, patch } = fixture(); context.behaviorOwners = { 'R1-B1': 'R1', 'R2-B1': 'R2' };
  patch.tagAdditions = [];
  const result = decodeBehaviorReferencePatch(JSON.stringify(patch), context);
  assert.ok(result.steps[1].requirementIds.includes('R2'));
  assert.ok(result.steps[3].requirementIds.includes('R2'));
  assert.deepEqual(result.behaviorMappings[0], context.baseline.behaviorMappings[0]);
  assert.deepEqual(result.steps[0], context.baseline.steps[0]);
});
test('missing observations may add pure checks without replacing original tests or actions', () => {
  const { context, patch } = fixture();
  patch.assertionAdditions = [{ afterStepId: 'open', step: { id: 'unique-input', session: 'visitor', requirementIds: ['R2'],
    op: 'count', testId: 'input', value: 1 } }];
  const result = decodeBehaviorReferencePatch(JSON.stringify(patch), context);
  assert.deepEqual(result.steps.filter(step => step.id === 'open' || step.id === 'fill').map(({requirementIds, ...step}) => step),
    context.baseline.steps.slice(0, 2).map(({requirementIds, ...step}) => step));
  assert.equal(result.steps[1].id, 'unique-input'); assert.equal(result.steps[1].value, 1);
  for (const change of [step => step.op = 'fill', step => step.session = 'another', step => step.id = 'result']) {
    const bad = structuredClone(patch); change(bad.assertionAdditions[0].step);
    assert.throws(() => decodeBehaviorReferencePatch(JSON.stringify(bad), context));
  }
});
for (const [name, mutate] of [
  ['protected behavior', p => p.replacements[0].behaviorId = 'R1-B1'],
  ['unknown requirement', p => p.tagAdditions[0].requirementIds = ['UNKNOWN']],
  ['expectation override', p => p.assertionCopies[0].value = 'Always pass'],
  ['action copy', p => p.assertionCopies[0].sourceStepId = 'fill'],
  ['duplicate id', p => p.assertionCopies[0].id = 'result'],
  ['arbitrary steps', p => p.steps = []],
  ['missing reason', p => p.tagAdditions[0].reason = ''],
]) test(`reference patch rejects ${name}`, () => {
  const { context, patch } = fixture(); mutate(patch);
  assert.throws(() => decodeBehaviorReferencePatch(JSON.stringify(patch), context));
});
test('model keeps raw patch receipt and returns independently reconstructed browser definition', async () => {
  const { context, patch } = fixture(); let body, receipt;
  const model = createVerificationModel({ config: { baseUrl: 'https://fixture.invalid/v1', model: 'fixture', apiKey: 'fake-credential' },
    fetchImpl: async (_url, options) => { body = JSON.parse(options.body); return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop',
      message: { content: JSON.stringify(patch) } }], usage: { prompt_tokens: 1, completion_tokens: 2 } })); } });
  const result = await model({ task: { title: 'Generic interaction' }, requirements: ['R1', 'R2'].map(id => ({ id, text: 'Approved behavior' })),
    binding: { projectId: 'p', runId: 'r', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) },
    engineeringContract: { routes: [], views: [{ path: '/', requirementIds: ['R1', 'R2'], selectors: [{ testId: 'input', role: 'textbox' }, { testId: 'result', role: 'status' }] }] },
    generationStage: 'browser', behaviorRepair: context, repair: { fromProposalId: 'prior', proposal: context.baseline },
    behaviorRequirements: ['R1', 'R2'].map(id => ({ id, behaviors: [{ id: `${id}-B1`, description: 'Approved behavior', kind: 'browser' }] })),
    retryFeedback: 'Fix only the failed references.', onReceipt: value => { receipt = value; } });
  assert.deepEqual(JSON.parse(receipt.content), patch);
  assert.deepEqual(result.proposal, decodeBehaviorReferencePatch(receipt.content, context));
  assert.ok(body.messages[0].content.includes('前三个数组都必须提供'));
  assert.ok(!body.messages[0].content.includes('根对象新增 behaviorMappings'));
});
