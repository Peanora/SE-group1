import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSpec, renderSpecMarkdown } from '../lib/agentic/planning.mjs';
import { runSharedSpecStage } from '../lib/agentic/workflow/shared-stages.mjs';
import { generateAcceptanceScripts } from '../lib/agentic/acceptance.mjs';
import * as context from '../lib/agentic/acceptance/generation-context.mjs';
import { triageSuiteFailure } from '../lib/agentic/acceptance/triage.mjs';
import { buildAcceptanceTestUserPrompt, buildFragmentRepairPrompt } from '../lib/agentic/prompts/acceptance.mjs';
import { buildPmPlanMessages } from '../lib/agentic/prompts/planning.mjs';
import { buildCoderUserPrompt } from '../lib/agentic/prompts/coder.mjs';

const rawLegacy = {
  requirements: [{ id: 'REQ-001', title: 'Read', description: 'Read records' }],
  apiRoutes: ['GET /api/users'],
};
const requirements = 'Read records.';
const json = (name, status, requiredKeys, condition = name) =>
  ({ name, condition, status, mediaType: 'application/json', body: { kind: 'json_object', requiredKeys } });
const endpoint = (id, method, path, responses, requirementIds = ['REQ-001']) =>
  ({ id, method, path, requirementIds, responses });
const users = endpoint('users', 'GET', '/api/users', [json('success', 200, ['user'])]);
const rawContractSpec = (...endpoints) => ({ ...rawLegacy, apiContract: { version: 1, endpoints } });
const app = content => ({ path: 'src/app.mjs', content });

test('the legacy normalized object and hash are byte-identical to the Item 1 baseline', () => {
  const baseline = '{"spec":{"title":"Web Application","summary":"","persistenceRequired":false,"features":[],"dataModel":[],"apiRoutes":["GET /api/users"],"uiFlows":[],"edgeCases":[],"requirements":[{"id":"REQ-001","title":"Read","description":"Read records","sourceQuote":"Read records"}]},"specHash":"01e0e0fb44057c0baeecebcca555adb59a4a144099218c352b5b1fedfc9424d9"}';
  assert.equal(JSON.stringify(normalizeSpec(rawLegacy)), baseline);
});

test('frozen response rows are canonical, rendered and included in the design hash', () => {
  const original = normalizeSpec(rawContractSpec(users));
  assert.deepEqual(original.spec.apiRoutes, rawLegacy.apiRoutes);
  assert.deepEqual(original.spec.apiContract, { version: 1, endpoints: [users] });
  assert.ok(renderSpecMarkdown(original.spec).includes('| users | GET /api/users | REQ-001 | success — success | 200 | application/json | {"kind":"json_object","requiredKeys":["user"]} |'));
  for (const response of [json('success', 201, ['user']), json('success', 200, ['account'])]) {
    assert.notEqual(normalizeSpec(rawContractSpec({ ...users, responses: [response] })).specHash, original.specHash);
  }
  const one = { ...users, responses: [json('ok', 200, ['user', 'role']), json('missing', 404, ['error'])] };
  const two = { ...one, method: ' get ', responses: [one.responses[1], json('ok', 200, ['role', 'user'])] };
  assert.deepEqual(normalizeSpec(rawContractSpec(one)), normalizeSpec(rawContractSpec(two)));
});

test('malformed explicit contracts expose status, body, identity and REQ diagnostics', () => {
  const invalid = { ...users, method: 'GET POST', path: 'api/users',
    responses: [json('same', 600, ['user']), json('same', 204, ['user'])], requirementIds: ['REQ-999'] };
  assert.throws(() => normalizeSpec(rawContractSpec(invalid, users)), error => {
    assert.equal(error.name, 'ApiContractValidationError');
    for (const fragment of ['100 to 599', '204 requires body.kind none', 'duplicate endpoint ID', 'duplicate scenario ID', 'existing REQ IDs', '.method', '.path']) {
      assert.ok(error.diagnostics.some(item => item.includes(fragment)), fragment);
    }
    return true;
  });
  assert.throws(() => normalizeSpec(rawContractSpec({ ...users, responses: [{ ...users.responses[0], body: { kind: 'text' } }] })), /inconsistent JSON/u);
  assert.throws(() => normalizeSpec({ ...rawLegacy, apiContract: null }), /apiContract/u);
});

function specStageFixture(...replies) {
  const calls = [];
  const artifacts = [];
  const receipts = [];
  const llm = { specApiContractVersion: 1, async chat(input) {
    calls.push(input);
    assert.ok(replies.length, 'the stage may retry only once');
    return { content: JSON.stringify(replies.shift()), receipt: { purpose: input.purpose } };
  } };
  const tracer = { recordPrompt() {}, log() {}, registerArtifact(artifact) { artifacts.push(artifact); } };
  return { calls, artifacts, receipts, run: () => runSharedSpecStage({
    llm, requirements, tracer, onReceipt: receipt => receipts.push(receipt),
  }) };
}

test('spec stage retries missing or malformed contracts before registering any artifact', async () => {
  const valid = rawContractSpec(users);
  for (const incomplete of [rawLegacy, rawContractSpec({ ...users, path: '/api/accounts' }), { ...rawLegacy, apiContract: null }]) {
    const fixture = specStageFixture(incomplete, valid);
    const result = await fixture.run();
    assert.deepEqual(fixture.calls.map(call => call.purpose), ['design_spec', 'design_spec_retry']);
    assert.deepEqual(fixture.receipts.map(receipt => receipt.purpose), ['design_spec', 'design_spec_retry']);
    assert.match(fixture.calls[1].messages.at(-1).content, /apiContract/u);
    assert.deepEqual(result.spec.apiContract, valid.apiContract);
    assert.deepEqual(fixture.artifacts.map(row => row.name), ['spec.md', 'spec.json']);
  }
  const absent = specStageFixture(rawLegacy, rawLegacy);
  await assert.rejects(absent.run(), /apiContract is missing after/u);
  assert.deepEqual(absent.artifacts, []);
  assert.equal(absent.receipts.length, 2);
});

function indexedFiles() {
  const fillers = Array.from({ length: 6 }, (_, index) => ({ path: 'src/extra-' + index + '.mjs', content: '// ' + 'x'.repeat(3200) }));
  return [...fillers, app(`
import { create, list, opaque } from './routes/records.mjs';
import * as replies from './http.mjs';
const table = { 'GET /api/table': list };
const routes = [{ method: 'GET', path: '/api/route-array', handler: list }];
${'// padding\n'.repeat(500)}
export function createApp() {
  return { handle(request) {
    const url = new URL(request.url);
    const method = request.method;
    if (method === 'GET' && url.pathname === '/api/flat') return replies.json({ id: 1, name: 'Ada' });
    if (method === 'POST' && url.pathname === '/api/users') return create(request);
    if (url.pathname === '/api/list') {
      if (method === 'GET') return list();
    }
    if (method === 'DELETE' && url.pathname === '/api/users') return new Response(null, { status: 204 });
    if (method === 'GET' && url.pathname === '/api/dynamic') return opaque(request);
    if (method === 'GET' && url.pathname.match(/^\\/api\\/users\\/([^/]+)$/)) return list();
    if (method === 'GET' && url.pathname.startsWith('/api/prefix/')) return list();
    return table[method + ' ' + url.pathname]?.(request) ?? routes[0].handler(request);
  } };
}
`), { path: 'src/routes/records.mjs', content: `
import { json } from '../http.mjs';
export function create(request) {
  if (!request.name) return json({ error: 'name required' }, 400);
  if (request.conflict) return json({ error: 'duplicate' }, 409);
  return json({ user: { name: request.name } }, 201);
}
export const list = () => new Response(JSON.stringify([{ id: 1 }]), { status: 200 });
export const opaque = request => json({ ...request, [request.name]: 1 });
` }, { path: 'src/http.mjs', content: `
export function json(data, status = 200) {
  return { status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
}
` }, { path: 'src/z-invalid.mjs', content: 'export const = ;' }];
}

function assertShapes(index, method, path, expected) {
  const observed = index.filter(row => row.method === method && row.path === path);
  assert.deepEqual(observed.map(row => [row.status, row.bodyKind, row.topLevelKeys, row.uncertain]), expected);
}

test('Acorn indexes large source sets, route branches, imports, and uncertainty', () => {
  const files = indexedFiles();
  assert.ok(files.length > 6 && files.reduce((sum, file) => sum + file.content.length, 0) > 18 * 1024);
  const index = context.buildCandidateRouteIndex(files);
  assert.deepEqual(context.buildCandidateRouteIndex([...files].reverse()), index);
  assertShapes(index, 'GET', '/api/flat', [[200, 'json_object', ['id', 'name'], false]]);
  assertShapes(index, 'POST', '/api/users', [
    [400, 'json_object', ['error'], false], [409, 'json_object', ['error'], false], [201, 'json_object', ['user'], false],
  ]);
  for (const path of ['/api/list', '/api/table', '/api/route-array']) {
    assertShapes(index, 'GET', path, [[200, 'json_array', [], false]]);
  }
  assertShapes(index, 'DELETE', '/api/users', [[204, 'none', [], false]]);
  assertShapes(index, 'GET', '/api/dynamic', [[200, 'unknown', [], true]]);
  assert.ok(index.some(row => row.path.includes('[^/]+') && row.bodyKind === 'json_array' && row.uncertain));
  assert.ok(index.some(row => row.path === '/api/prefix/*' && row.bodyKind === 'json_array'));
  assert.ok(index.some(row => row.file === 'src/z-invalid.mjs' && row.line === 1 && row.uncertain));
  const candidate = context.buildCandidateContext(files, { layer: 'api', relevantRoutes: [{ method: 'POST', path: '/api/users' }] });
  assert.match(candidate.text, /^### Acorn HTTP route and response index/u);
  assert.match(candidate.text, /export function create\(request\) \{[^]*?\n\}/u);
  assert.match(candidate.text, /export function json\(data, status = 200\) \{[^]*?\n\}/u);
  assert.match(candidate.text, /Excerpt budget omitted complete files or spans/u);
});

function batchFixture() {
  const rows = Array.from({ length: 8 }, (_, index) => ({ id: 'REQ-00' + (index + 1), title: 'Business ' + index, description: 'Verify business ' + index }));
  const auth = endpoint('auth', 'POST', '/api/auth/login', [json('ok', 200, ['account'], 'valid login ' + 'details '.repeat(1250) + 'here')], ['REQ-008']);
  const setup = endpoint('setup', 'POST', '/api/setup', [json('ready', 201, ['ready'])], ['REQ-008']);
  const health = endpoint('health', 'GET', '/api/health', [json('healthy', 200, ['status'])], ['REQ-008']);
  const secondary = endpoint('last-business', 'PUT', '/api/business', [json('ready', 200, ['data'])], ['REQ-007']);
  const testCases = [
    { id: 'TC-001', reqIds: ['REQ-001'], layer: 'api', scenario: 'GET /api/users' },
    { id: 'TC-002', reqIds: ['REQ-007'], layer: 'api', scenario: 'PUT /api/business' },
  ];
  const opts = { ...rawContractSpec(users, auth, setup, health, secondary), requirements: rows };
  const { spec } = normalizeSpec(opts);
  return { spec, auth, setup, health, secondary, testCases, testSwitches: { runApiTest: true, runE2eTest: false } };
}

test('every HTTP batch carries whole selected endpoints and shared prerequisites', () => {
  const fixture = batchFixture();
  const batches = context.httpGenerationBatches({ ...fixture, maxCasesPerBatch: 1 });
  assert.equal(batches.length, 2);
  assert.deepEqual(batches.map(batch => batch.testCases.map(item => item.id)), [['TC-001'], ['TC-002']]);
  for (const batch of batches) {
    for (const row of [fixture.auth, fixture.health, fixture.setup]) assert.ok(batch.spec.apiContract.endpoints.some(endpoint => JSON.stringify(endpoint) === JSON.stringify(row)));
  }
  assert.ok(batches[0].spec.apiContract.endpoints.some(row => row.id === users.id));
  assert.ok(!batches[0].spec.apiContract.endpoints.some(row => row.id === fixture.secondary.id));
  assert.ok(batches[1].spec.apiContract.endpoints.some(row => row.id === fixture.secondary.id));
});

const conflictingSource = (status = 200) => [app(`
export function createApp() { return { handle({ method, pathname }) {
  if (method === 'GET' && pathname === '/api/users') return new Response(JSON.stringify({ id: 1 }), { status: ${status} });
} }; }
`)];

test('PM, coder, chunk and fragment prompts carry complete frozen rows separately from observations', () => {
  const fixture = batchFixture();
  const [batch] = context.httpGenerationBatches(fixture);
  const candidateFiles = conflictingSource();
  const generation = buildAcceptanceTestUserPrompt({ ...batch, candidateFiles, requirements });
  const repair = buildFragmentRepairPrompt({ kind: 'http', spec: batch.spec, candidateFiles, preamble: '', pending: [], locked: [] });
  for (const prompt of [generation, repair]) {
    const observedIndex = prompt.indexOf('## Observed Candidate Source');
    assert.ok(prompt.indexOf('## Expected Frozen API Contract') < observedIndex);
    assert.ok(prompt.slice(0, observedIndex).includes(JSON.stringify(users)));
    assert.ok(prompt.slice(0, observedIndex).includes(JSON.stringify(fixture.auth)));
    assert.match(prompt.slice(observedIndex), /"topLevelKeys":\["id"\]/u);
  }
  const pm = buildPmPlanMessages({ requirements, spec: fixture.spec })[1].content;
  const coder = buildCoderUserPrompt({ requirements, spec: fixture.spec });
  for (const prompt of [pm, coder]) {
    assert.ok(prompt.includes('## Frozen HTTP API Contract'));
    assert.ok(prompt.includes(JSON.stringify(fixture.auth)));
  }
});

test('runtime fragment repair receives the frozen endpoint and cached observations for the same candidate', async () => {
  const fixture = batchFixture();
  const testCases = [{ ...fixture.testCases[0], expectedResult: 'Success is 200 and contains user.' }];
  const name = '[REQ-001][TC-001] reads user';
  const preamble = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
  ].join('\n');
  const block = key => [
    'test(' + JSON.stringify(name) + ', async () => {',
    '  const response = await requestJson("/api/users");',
    '  assert.equal(response.status, 200);',
    '  assert.ok(response.json.' + key + ');',
    '});',
  ].join('\n');
  const previous = preamble + '\n\n' + block('wrong');
  const failure = { name, message: 'wrong is undefined', stack: 'at http.test.mjs:8:3' };
  const feedback = { triage: { classification: 'test_defect', failure, failingTestExcerpt: { line: 8 } }, httpFailures: [failure] };
  const spec = context.projectSpec(fixture.spec, ['REQ-001']);
  const calls = [];
  const generated = await generateAcceptanceScripts({
    spec, requirements, testCases, feedback, candidateFiles: conflictingSource(),
    previousScripts: { httpTestCode: previous },
    testSwitches: fixture.testSwitches,
    llm: { async chat(call) {
      calls.push(call);
      return { content: JSON.stringify({ fragmentCode: block('user') }) };
    } },
  });
  assert.deepEqual(calls.map(call => call.purpose), ['generate_http_fragment_repair']);
  const prompt = calls[0].messages.at(-1).content;
  assert.ok(prompt.includes(JSON.stringify(users)));
  assert.ok(prompt.includes(JSON.stringify(fixture.auth)));
  assert.match(prompt, /## Observed Candidate Source[^]*"topLevelKeys":\["id"\]/u);
  assert.match(generated.httpTestCode, /assert\.ok\(response\.json\.user\)/u);
});

async function triage({ spec, files, assertion, message, onModel }) {
  const httpTestCode = [
    "test('[REQ-001] GET /api/users', async () => {",
    "  const response = await requestJson('/api/users');",
    assertion,
    '});',
  ].join('\n');
  return triageSuiteFailure({ lastCoding: { files }, attemptVerification: { files, receipts: [] } }, {
    requirements, spec, candidateCommit: 'revision', sourceHash: 'hash',
    llm: { async chat({ messages }) {
      onModel?.(messages);
      return { content: JSON.stringify({ classification: 'test_defect', summary: 'Shape assumed by the test',
        rationale: 'The wrapper was not required.', faultTarget: 'http.test.mjs', repairGuidance: 'Assert business data from the flat object.', evidence: null }) };
    } },
  }, {
    id: 'api_test', scripts: { httpTestCode, browserTestCode: '' },
    suite: { failures: [{ name: 'GET /api/users', message, stack: 'at http.test.mjs:3:2' }] },
  });
}

test('triage preserves legacy envelope repair and routes a proven frozen mismatch to code', async () => {
  const envelope = { files: conflictingSource(), assertion: '  assert.ok(response.json.user);', message: 'The expression evaluated to a falsy value' };
  const legacy = await triage({ ...envelope, spec: normalizeSpec(rawLegacy).spec });
  assert.equal(legacy.classification, 'test_defect');
  const { spec } = normalizeSpec(rawContractSpec(users));
  const frozen = await triage({ ...envelope, spec });
  const status = await triage({ spec, files: conflictingSource(201), assertion: '  assert.equal(response.status, 200);', message: '201 !== 200' });
  for (const fault of [frozen, status]) {
    assert.equal(fault.classification, 'code_defect');
    assert.equal(fault.method, 'deterministic');
    assert.equal(fault.evidence.status, 'verified');
    assert.equal(fault.evidence.candidateCommit, 'revision');
  }
});

test('model triage receives complete frozen rows outside the bounded spec preview', async () => {
  const fixture = batchFixture();
  let seen;
  await triage({
    spec: { ...fixture.spec, summary: 'long spec '.repeat(900) }, files: conflictingSource(),
    assertion: '  assert.equal(response.json.id, 9);', message: '1 !== 9',
    onModel: messages => { seen = JSON.parse(messages[1].content); },
  });
  assert.ok(seen.spec.truncatedPreview);
  assert.deepEqual(seen.expectedFrozenApiContract.endpoints.find(row => row.id === fixture.auth.id), fixture.auth);
  assert.ok(seen.observedCandidateRoutes.some(row => row.path === users.path && row.topLevelKeys.includes('id')));
});

test('api candidate context retains src/db.mjs seed credentials even when candidate exceeds inline size budget', () => {
  const files = [
    { path: 'src/app.mjs', content: 'export async function createApp(){ return { async handle(req){ if (req.method === "GET" && req.path === "/api/health") return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) }; return { status: 404, headers: {}, body: "" }; } }; }\n' + '// pad\n'.repeat(1800) },
    { path: 'src/db.mjs', content: 'export function initDb(){ const seed = [{ username: "admin1", password: "seed-password-123", role: "admin" }]; return seed; }\n' },
    { path: 'public/index.html', content: '<!doctype html><html><body>' + '<p>pad</p>'.repeat(900) + '</body></html>' },
    { path: 'public/app.js', content: 'console.log("ready");\n' },
    { path: 'public/styles.css', content: 'body { margin: 0; }\n' },
    { path: 'src/helper1.mjs', content: 'export const a = 1;\n' },
    { path: 'src/helper2.mjs', content: 'export const b = 2;\n' },
  ];
  const candidate = context.buildCandidateContext(files, { layer: 'api' });
  assert.match(candidate.text, /--- EXCERPT: src\/db\.mjs:1 ---/u);
  assert.match(candidate.text, /seed-password-123/u);
});

test('triage defers to model and accepts test_defect when actual status is a valid conditional branch of the frozen endpoint', async () => {
  const login = endpoint('login', 'POST', '/api/auth/login', [
    json('ok', 200, ['user']),
    json('unauthorized', 401, ['error']),
  ]);
  const { spec } = normalizeSpec(rawContractSpec(login));
  const candidate = [app(`
export function createApp() { return { handle({ method, pathname, body }) {
  if (method === 'POST' && pathname === '/api/auth/login') {
    if (body.includes('good')) return new Response(JSON.stringify({ user: 'admin' }), { status: 200 });
    return new Response(JSON.stringify({ error: 'invalid credentials' }), { status: 401 });
  }
} }; }
`)];
  const httpTestCode = [
    "test('[REQ-001] POST /api/auth/login', async () => {",
    "  const response = await requestJson('/api/auth/login', { method: 'POST', body: { password: 'wrong' } });",
    '  assert.equal(response.status, 200);',
    '});',
  ].join('\n');
  let modelCalled = false;
  const result = await triageSuiteFailure({ lastCoding: { files: candidate }, attemptVerification: { files: candidate, receipts: [] } }, {
    requirements, spec, candidateCommit: 'revision', sourceHash: 'hash',
    llm: { async chat() {
      modelCalled = true;
      return { content: JSON.stringify({
        classification: 'test_defect',
        summary: 'Test sent wrong demo password so login legitimately returned 401.',
        rationale: 'src/app.mjs returns 401 on invalid password.',
        faultTarget: 'http.test.mjs',
        repairGuidance: 'Use the seeded credentials from src/db.mjs.',
        evidence: null,
      }) };
    } },
  }, {
    id: 'api_test', scripts: { httpTestCode, browserTestCode: '' },
    suite: { failures: [{ name: 'POST /api/auth/login', message: '401 !== 200', stack: 'at http.test.mjs:3:3' }] },
  });
  assert.equal(modelCalled, true);
  assert.equal(result.classification, 'test_defect');
  assert.equal(result.method, 'model');
});
