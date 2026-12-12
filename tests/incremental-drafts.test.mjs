import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareSliceDesign } from '../lib/agentic/slices/design.mjs';
import { readDraft } from '../lib/agentic/slices/draft.mjs';
import { runOutlineStage } from '../lib/agentic/slices/outline.mjs';
import { prepareJourney } from '../lib/agentic/acceptance/browser-steps.mjs';
import { prepareSliceApi } from '../lib/agentic/acceptance/slice-cases.mjs';
import { extractJsonObject } from '../lib/agentic/llm.mjs';

const task = { id: 'TASK-001', title: 'Items', sliceId: 'items', requirementIds: ['REQ-001'],
  acceptance: ['Display items'], writePaths: ['src/app.mjs'] };
const routes = ['/items', '/totals'].map((path, i) => ({ id: 'EP-00' + (i + 1), owner: 'REQ-001', method: 'GET', path }));
const requirements = [{ id: 'REQ-001', title: 'Items', description: 'Display items' }];
const tracer = { log() {}, recordPrompt() {}, registerArtifact() {} };
const item = { id: 'TC-001', reqIds: ['REQ-001'], title: 'Items', layer: 'api',
  operations: ['GET /items'], steps: ['Read items'], expectedResult: 'Items visible' };
const goodReview = { verdict: 'pass', summary: 'checked', routeIds: ['EP-001', 'EP-002'], caseIds: [item.id], blockers: [] };
const header = 'RULE|Report {"code":"EMPTY"} or "No items" | do not change quantities';
const first = 'INPUT|EP-001|query by name\nRESPONSE|EP-001|200|json_array|id,name|matching rows';
const second = 'INPUT|EP-002|no body\nRESPONSE|EP-002|200|json_object|total,?note|total available';
const full = [header, first, second].join('\n');
const reply = data => ({ content: typeof data === 'string' ? data : JSON.stringify(data), finishReason: 'stop' });

function trial(answers, strict = false) {
  const calls = [];
  const spec = { requirements, sliceOutline: { routes, acceptanceScope: 'basic' } };
  const ctx = {
    specResult: { spec, specHash: 'outline' }, effectiveRequirements: 'Display items',
    stopOnFirstFailure: strict, testCases: [item], runApiTest: true, onProgress() {}, tracer,
    guardedLlm: provider => ({ async chat(req) {
      calls.push({ provider, ...req });
      assert.ok(calls.length <= answers.length, 'unexpected call ' + req.purpose);
      return reply(answers[calls.length - 1]);
    } }),
  };
  return { ctx, calls, start: () => prepareSliceDesign(ctx, { task, tasks: [task], units: [] }) };
}

test('detail records compile quoted prose and typed responses without model JSON', async () => {
  const { calls, start } = trial([full, goodReview], true);
  const { design } = await start();
  assert.equal(calls[0].jsonMode, false);
  assert.equal(calls[1].jsonMode, true);
  assert.equal(design.rules[0], header.slice(5));
  assert.deepEqual(design.caseIds, [item.id]);
  assert.deepEqual(design.endpoints.map(e => [e.method, e.path, e.requirementIds]), routes.map(r => [r.method, r.path, [r.owner]]));
  assert.deepEqual(design.endpoints[0].responses[0].body, { kind: 'json_array', itemRequiredKeys: ['id', 'name'] });
  assert.deepEqual(design.endpoints[1].responses[0].body, {
    kind: 'json_object', requiredKeys: ['total'], optionalKeys: ['note'], additionalKeys: false,
  });
  assert.equal(design.endpoints[1].responses[0].mediaType, 'application/json');
});

test('detail correction has access to just the invalid route and is followed by full independent review', async () => {
  const { calls, start } = trial([full.replace('200|json_object', '204|json_object'), second, goodReview]);
  const { design } = await start();
  assert.deepEqual(calls.map(req => req.provider), ['spec', 'repair', 'review']);
  assert.match(calls[1].messages[0].content, /TARGETED CORRECTION/u);
  assert.equal(calls[1].jsonMode, false);
  const patch = JSON.parse(calls[1].messages.at(-1).content);
  assert.deepEqual(Object.keys(patch.fields), ['EP-002']);
  assert.ok(patch.retained.includes('EP-001'));
  assert.equal(patch.draft, undefined);
  assert.equal(design.endpoints[0].input, 'query by name');
  assert.equal(design.endpoints[1].responses[0].status, 200);
  const reviewed = JSON.parse(calls[2].messages[1].content).proposed;
  assert.deepEqual(reviewed.endpoints, design.endpoints);
});

test('a detail repair cannot overwrite accepted records, invent ownership, or silently drop missing data', async () => {
  for (const bad of [full, '', 'BLOCKED|no access', second.replaceAll('EP-002', 'EP-900'), 'INPUT|EP-002|no response']) {
    const { calls, start } = trial([[header, first].join('\n'), bad]);
    await assert.rejects(start(), /unassigned|missing requested|no access|missing success/iu);
    assert.equal(calls.length, 2);
  }
});

test('disjoint corruption of two JSON drafts preserves original operations and replaces only invalid rules', async () => {
  const operations = routes.map(({ id }) => ({ id, input: 'original', responses: [
    { status: 200, condition: 'present', body: { kind: 'text' } },
  ] }));
  const draft = '{"rules":["Show {"code":"EMPTY"} if absent"],"consumes":[],"operations":' + JSON.stringify(operations) + '}';
  const fixed = '{"rules":["No items"],"consumes":["EP-999"],"operations":[{"input":"changed"} unexpected]}';
  const { calls, start } = trial([draft, fixed, goodReview]);
  const { design } = await start();
  assert.deepEqual(design.endpoints.map(row => row.input), ['original', 'original']);
  assert.deepEqual(design.rules, ['No items']);
  assert.equal(calls[1].jsonMode, true);
  assert.deepEqual(design.consumes, []);
  assert.deepEqual(Object.keys(JSON.parse(calls[1].messages.at(-1).content).fields), ['rules']);
});

test('outline salvage preserves API ownership, verifies every requirement and keeps source binding', async () => {
  const base = { title: 'Stock', summary: 'Inventory', persistenceRequired: true, requirements,
    apiIndex: [{ ...routes[0], intent: 'Read items' }], dataModel: ['Item'], sharedRules: ['invalid'],
    uiFlows: ['Read items'], journeys: [{ title: 'Read', steps: ['View', 'Read'], reqIds: ['REQ-001'], expectedResult: 'Done' }] };
  const broken = JSON.stringify(base).replace('["invalid"]', '["The word "item" is reserved"]');
  const { calls, ctx } = trial([broken, { sharedRules: ['Separate users'], apiIndex: [] }]);
  const { spec } = await runOutlineStage(ctx);
  assert.deepEqual(spec.sliceOutline.sharedRules, ['Separate users']);
  assert.equal(spec.sliceOutline.routes[0].path, '/items');
  assert.deepEqual(Object.keys(JSON.parse(calls[1].messages.at(-1).content).fields), ['sharedRules']);
  const incomplete = trial([broken, { sharedRules: ['Separate users'] }]);
  incomplete.ctx.effectiveRequirements = 'REQ-001 Display items\nREQ-002 Delete item';
  await assert.rejects(runOutlineStage(incomplete.ctx), /omitted original REQ-002/u);
});

test('API rows keep prior assertions and case order when another case is malformed', async () => {
  const { ctx } = trial([]);
  ctx.basicAcceptance = true;
  ctx.specResult.spec.sliceRules = ['Read items'];
  ctx.specResult.spec.apiContract = { version: 1, endpoints: routes.map(r => ({ ...r, responses: [{ status: 200 }] })) };
  const valid = { id: item.id, checks: [{ path: '/items', status: 200, equals: { label: 'a, "b" },[' } }] };
  const cases = [item, { ...item, id: 'TC-002', operations: ['GET /totals'] }];
  const broken = '{"fixtures":{},"cases":[' + JSON.stringify(valid) + ',{"id":"TC-002","checks":oops}]}';
  const repair = { id: 'TC-002', checks: [{ path: '/totals', status: 200, equals: { total: 1 } }] };
  const { api } = await prepareSliceApi({ ctx, task, files: [], saved: {}, cases, async chat(req) {
    if (req.role !== 'repair') return reply(broken);
    const prompt = JSON.parse(req.messages.at(-1).content);
    assert.deepEqual(prompt.replaceIndexes, [1]);
    return reply({ cases: [repair] });
  } });
  assert.deepEqual(api.map(testCase => testCase.id), ['TC-001', 'TC-002']);
  assert.deepEqual(api[0].checks[0].equals, valid.checks[0].equals);
});

test('browser correction can replace one broken action but cannot remove an assertion', async () => {
  const { ctx } = trial([]);
  const broken = '{"steps":[{"action":"click","testId":"open"},{"action":oops},{"action":"expect","testId":"total","exact":"2 items"}]}';
  const page = { ...item, layer: 'e2e', journeyId: 'FLOW-1' };
  const generate = steps => prepareJourney(ctx, { files: [], probeStates: [] }, page,
    async req => req.role === 'repair' ? reply({ steps }) : reply(broken), 'sample');
  const script = await generate([{ action: 'click', testId: 'next' }]);
  assert.match(script, /open[\s\S]+next/u);
  assert.match(script, /2 items/u);
  await assert.rejects(generate([]), /Missing or extra/u);
});

test('strict errors and explicit blockers stop, reviewers never delegate a decision to repair', async () => {
  for (const [draft, strict] of [[header, true], ['BLOCKED|conflicting requirements', false]]) {
    const { calls, start } = trial([draft], strict);
    await assert.rejects(start(), /EP-001|conflicting requirements/u);
    assert.equal(calls.length, 1);
  }
  const { calls, start } = trial([full, '{"verdict":"pass","summary":bad}', goodReview]);
  await start();
  assert.deepEqual(calls.map(c => c.provider), ['spec', 'review', 'review']);
  assert.equal(JSON.parse(calls[2].messages.at(-1).content).fields, undefined);
});

test('ambiguous draft boundaries cannot produce partial approvals or change a locked field', async () => {
  const invalid = '{"items":[1],"title":oops}';
  const repair = (content, finishReason = 'stop') => readDraft({
    purpose: 'unit', messages: [], fields: ['items', 'title'], decode: res => extractJsonObject(res.content),
    request: async req => req.role === 'repair' ? { content, finishReason } : reply(invalid),
  });
  await assert.rejects(repair('{"blocked":"missing data","title":"ok"}'), /blocked/u);
  await assert.rejects(repair('{"title":"ok","title":"bad"}'), /Ambiguous/u);
  await assert.rejects(repair('{"title":"ok"}', 'length'), /Truncated/u);
  assert.deepEqual(await repair('{"title":"ok","items":[]}'), { title: 'ok', items: [1] });
});
