import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareSliceDesign } from '../lib/agentic/slices/design.mjs';
import { prepareSliceApi } from '../lib/agentic/acceptance/slice-cases.mjs';
import { prepareJourney } from '../lib/agentic/acceptance/browser-steps.mjs';
import { readDraft } from '../lib/agentic/slices/draft.mjs';
import { extractJsonObject } from '../lib/agentic/llm.mjs';

const task = { id: 'TASK-002', requirementIds: ['REQ-002'], writePaths: ['src/list.mjs'], acceptance: ['Filter rows'] };
const routes = ['/rows', '/count'].map((path, index) => ({ id: 'EP-00' + (index + 2),
  owner: 'REQ-002', method: 'GET', path, responses: [{ status: 200, mediaType: 'application/json' }] }));
const cases = routes.map((route, index) => ({ id: 'TC-00' + (index + 1), layer: 'api', title: 'Filter rows',
  reqIds: task.requirementIds, operations: ['GET ' + route.path], steps: ['Read'], expectedResult: 'Matches filter' }));
const spec = { requirements: [{ id: 'REQ-002', title: 'Rows', description: 'Filter rows' }], sliceRules: ['Scope to user'],
  apiContract: { version: 1, endpoints: routes }, sliceOutline: { routes, acceptanceScope: 'basic' } };
const earlier = ['EP-001', 'EP-004'].map(id => ({ id, method: 'GET', path: '/' + id, requirementIds: ['REQ-001'] }));
const review = { verdict: 'pass', summary: 'Verified', blockers: [], routeIds: routes.map(r => r.id), caseIds: cases.map(c => c.id) };
const rules = 'RULE|Only own rows\nUSE|EP-001\nUSE|EP-004';
const list = 'INPUT|EP-002|filter by state\nRESPONSE|EP-002|200|json_array|id,state|matching rows';
const count = 'INPUT|EP-003|no input\nRESPONSE|EP-003|200|json_object|count|visible total';
const damaged = [rules, list.replace('id,state', 'id,state,?note'), count].join('\n');
const repeated = ['RULE|Overwritten', 'USE|EP-001', list, count.replace('visible total', 'wrong')].join('\n');

function session(...answers) {
  const calls = [], logs = [];
  const chat = async req => {
    calls.push(req);
    assert.ok(calls.length <= answers.length, 'unexpected request ' + req.purpose);
    const answer = answers[calls.length - 1];
    return { content: typeof answer === 'string' ? answer : JSON.stringify(answer), finishReason: 'stop' };
  };
  const ctx = { basicAcceptance: true, specResult: { spec, specHash: 'outline' }, testCases: cases, runApiTest: true,
    effectiveRequirements: 'Filter rows', guardedLlm: () => ({ chat }), onProgress() {},
    tracer: { log: (...args) => logs.push(args), recordPrompt() {}, registerArtifact() {} } };
  return { ctx, calls, logs,
    design: () => prepareSliceDesign(ctx, { task, tasks: [task], units: [{ design: { endpoints: earlier } }] }),
    api: () => prepareSliceApi({ ctx, task, cases, saved: {}, files: [], chat }),
    browser: () => prepareJourney(ctx, { files: [], probeStates: [] }, { ...cases[0], journeyId: 'J-1' }, chat, 'journey'),
  };
}

test('record repair projects onto the damaged route, preserves all dependencies and reviews the assembled design', async () => {
  const s = session(damaged, '```text' + '\n' + repeated + '\n```', review);
  const { design } = await s.design();
  assert.deepEqual(s.calls.map(row => row.role), ['spec', 'repair', 'review']);
  assert.deepEqual(design.rules, ['Only own rows']);
  assert.deepEqual(design.consumes, ['EP-001', 'EP-004']);
  assert.equal(design.endpoints[1].responses[0].condition, 'visible total');
  assert.deepEqual(design.endpoints[0].responses[0].body.itemRequiredKeys, ['id', 'state']);
  assert.deepEqual(JSON.parse(s.calls.at(-1).messages[1].content).proposed.endpoints, design.endpoints);
  const event = s.logs.find(row => row[2] === 'draft_projection');
  assert.match(JSON.stringify(event), /EP-003/u);
  assert.doesNotMatch(JSON.stringify(event), /Overwritten|wrong/u);
});

test('an echo cannot replace a missing requested route, introduce an endpoint, conceal a blocker or overwrite an input', async () => {
  for (const correction of [rules, list + '\n' + list, list + '\nINPUT|EP-666|invented',
    repeated + '\nBLOCKED|incompatible', list.replace('200|json_array', '204|json_array')]) {
    const s = session(damaged, correction);
    await assert.rejects(s.design(), /missing requested|one INPUT|unassigned|incompatible|requires body/iu);
    assert.equal(s.calls.length, 2);
  }
});

test('correction still requires a real independent review and strict mode never starts a correction', async () => {
  const rejected = session(damaged, repeated, { ...review, verdict: 'revise', summary: 'bad scope' });
  await assert.rejects(rejected.design(), /bad scope/u);
  assert.equal(rejected.calls.length, 3);
  const strict = session(damaged);
  strict.ctx.stopOnFirstFailure = true;
  await assert.rejects(strict.design(), /Optional keys/u);
  assert.equal(strict.calls.length, 1);
});

const read = (i, value) => ({ id: cases[i].id, checks: [{ path: routes[i].path, status: 200, equals: { count: value } }] });
test('a bad API case cannot replace its valid sibling even when the reply reorders the complete plan', async () => {
  const first = { fixtures: {}, cases: [read(0, 7), { id: cases[1].id, checks: [{ path: '/count', status: 200 }] }] };
  const s = session(first, { fixtures: { bad: [] }, cases: [read(1, 8), read(0, 0)] });
  const { api } = await s.api();
  assert.deepEqual(api.map(row => row.checks[0].equals.count), [7, 8]);
  assert.deepEqual(JSON.parse(s.calls[1].messages.at(-1).content).replaceIndexes, [1]);
  for (const rows of [[read(0, 6)], [read(1, 8), read(1, 9)], [first.cases[1]], [{ ...read(1, 8), id: 'TC-999' }]]) {
    await assert.rejects(session(first, { cases: rows }).api());
  }
});

const click = { action: 'click', testId: 'filter' };
const expect = { action: 'expect', testId: 'result', exact: '7 rows' };
const valid = [click, { action: 'click', testId: 'apply' }, expect];
test('E2E correction accepts one replacement or a complete aligned list, keeping the actual assertion', async () => {
  const first = { steps: [click, { action: 'broken' }, expect] };
  const s = session(first, { steps: [valid[1]] });
  assert.match(await s.browser(), /7 rows/u);
  assert.deepEqual(JSON.parse(s.calls[1].messages.at(-1).content).replaceIndexes, [1]);
  const malformed = JSON.stringify(first).replace('"broken"', 'oops');
  assert.match(await session(malformed, { steps: valid }).browser(), /7 rows/u);
  await assert.rejects(session(first, { steps: [click, valid[1], { ...expect, exact: '0 rows' }] }).browser());
  await assert.rejects(session(first, { steps: [valid[1], expect] }).browser());
});

test('matrix syntax repair accepts unchanged context, preserving ordering and refusing conflicting unkeyed rows', async () => {
  const first = '{"testMatrix":[{"scenario":"A"},bad,{"scenario":"C"}]}';
  const correct = rows => readDraft({ messages: [], fields: ['testMatrix'], purpose: 'matrix',
    request: async req => ({ content: req.role === 'repair' ? JSON.stringify({ testMatrix: rows }) : first }),
    decode: response => extractJsonObject(response.content) });
  const rows = ['A', 'B', 'C'].map(scenario => ({ scenario }));
  assert.deepEqual((await correct(rows)).testMatrix, rows);
  await assert.rejects(correct(rows.reverse()));
});

test('a harmless explanation needs no second model call, and a blocker in the same envelope is never hidden', async () => {
  const s = session({ steps: valid, notes: 'checked manually' });
  assert.match(await s.browser(), /7 rows/u);
  assert.equal(s.calls.length, 1);
  assert.ok(s.logs.some(row => row[2] === 'draft_projection'));
  const blocked = session({ notes: 'details', steps: valid, blocked: 'No matching state' });
  await assert.rejects(blocked.browser(), /No matching state/u);
  assert.equal(blocked.calls.length, 1);
});

test('a duplicate or malformed negative verdict cannot turn into approval on a formatting retry', async () => {
  for (const answer of ['{"verdict":"fail","verdict":"pass","blockers":[],"summary":"ok","routeIds":["EP-002","EP-003"],"caseIds":["TC-001","TC-002"]}',
    '{"verdict":"revise","blockers":["wrong user"],"summary":oops}', '{"verdict":"fail","blockers":[']) {
    const s = session([rules, list, count].join('\n'), answer, review);
    await assert.rejects(s.design(), /ambiguous|blocked|revise|wrong user|incomplete rejection/iu);
    assert.equal(s.calls.length, 2);
  }
});
