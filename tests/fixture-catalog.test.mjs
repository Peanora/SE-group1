import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSliceApi } from '../lib/agentic/acceptance/slice-cases.mjs';
import { compileChecks, runFrozenChecks } from '../lib/agentic/acceptance/scenarios.mjs';

const endpoints = [['POST', '/login', 200], ['POST', '/items', 201], ['GET', '/items/:id', 200], ['POST', '/reserve', 201]]
  .map(([method, path, status]) => ({ method, path, responses: [{ status, mediaType: 'application/json' }] }));
const task = { id: 'TASK-003', title: 'Read', requirementIds: ['REQ-003'], acceptance: ['Item visible'] };
const login = { method: 'POST', path: '/login', status: 200, login: 'admin',
  body: { password: 'synthetic-demo' }, cookie: { name: 'sid', httpOnly: true, path: '/' } };
const create = { method: 'POST', path: '/items', status: 201, as: 'admin',
  body: { label: 'Base', count: 2 }, saveId: 'item', idField: 'id' };
const read = label => ({ path: '/items/{item}', as: 'admin', status: 200, equals: { label, id: '{item}' } });
const original = { signIn: [login], add: [{ use: 'signIn' }, create] };

async function prepare(saved, fixtures, checks, inspect = () => {}) {
  const cases = checks.map((_, i) => ({ id: 'TC-00' + (i + 1), layer: 'api', reqIds: task.requirementIds,
    operations: ['GET /items/:id'] }));
  const spec = { sliceRules: ['Keep current state'], apiContract: { version: 1, endpoints } };
  const ctx = { specResult: { spec }, stopOnFirstFailure: true, basicAcceptance: true };
  return prepareSliceApi({ ctx, saved, cases, files: [], task, chat: async req => {
    inspect(JSON.parse(req.messages.at(-1).content).savedFixtures);
    const data = { fixtures, cases: cases.map((row, i) => ({ id: row.id, checks: checks[i] })) };
    return { content: JSON.stringify(data), finishReason: 'stop' };
  } });
}

test('only controller IDs survive each slice, and callers see capabilities without login bodies', async () => {
  const first = await prepare({}, original, [[{ use: 'add' }, read('Base')]]);
  assert.deepEqual(Object.keys(first.fixtures), ['FX-001', 'FX-002']);
  const previous = compileChecks(first.api);
  const second = await prepare(first.fixtures, {}, [[{ use: 'FX-002', params: { label: 'New' } }, read('New')]], catalog => {
    assert.equal(JSON.stringify(catalog).includes('synthetic-demo'), false);
    assert.equal(catalog['FX-001'].actions[0].login, 'admin');
    assert.deepEqual(catalog['FX-001'].params, {});
    assert.deepEqual(catalog['FX-002'].params, create.body);
    assert.equal(catalog['FX-002'].actions[1].saveId, 'item');
  });
  assert.deepEqual(second.fixtures, {});
  assert.equal(second.api[0].checks[1].body.label, 'New');
  assert.equal(compileChecks(first.api), previous);
  assert.equal(first.fixtures['FX-002'][1].body.label, 'Base');
});

test('different local names for the same setup execute once in a case and receive one catalog entry', async () => {
  const aliases = { ...original, loginAgain: [login], another: [{ use: 'loginAgain' }, create] };
  const { api, fixtures } = await prepare({}, aliases, [[{ use: 'add' }, { use: 'another' }, read('Base')]]);
  assert.deepEqual(Object.keys(fixtures), ['FX-001', 'FX-002']);
  assert.deepEqual(api[0].checks.map(row => row.path), ['/login', '/items', '/items/{item}']);
});

test('earlier names, equivalent login echoes and parameterized writes can coexist without overriding frozen helpers', async () => {
  const snapshot = structuredClone(original);
  const reserve = { path: '/reserve', method: 'POST', as: 'admin', status: 201, body: { id: '{item}', quantity: 1 } };
  const variant = { ...create, body: { label: 'Updated', count: 5 } };
  const draft = { signIn: [login], add: [{ use: 'signIn' }, variant], request: [{ use: 'add' }, reserve] };
  const result = await prepare(original, draft, [[{ use: 'signIn' }, { use: 'request' }, read('Updated')]]);
  assert.deepEqual(original, snapshot);
  const [id] = Object.keys(result.fixtures);
  assert.match(id, /^FX-\d+$/u);
  assert.equal(Object.keys(result.fixtures).length, 1);
  assert.deepEqual(result.fixtures[id][0], { use: 'add', params: variant.body });
  assert.deepEqual(result.api[0].checks.map(step => step.path), ['/login', '/items', '/reserve', '/items/{item}']);
  const again = await prepare({ ...original, ...result.fixtures }, {}, [[{ use: id }, read('Updated')]], catalog => {
    assert.deepEqual(catalog[id].actions[0].params, variant.body);
  });
  assert.equal(compileChecks(again.api), compileChecks(result.api));
});

test('calls cannot replace an account, role, response expectation or identifier through parameters', async () => {
  const tryUse = ref => prepare(original, {}, [[ref, read('Base')]]);
  for (const params of [{ password: 'bad' }, { status: 203 }, { label: '{item}' }, { count: 'two' },
    { idField: 'other' }, { as: 'guest' }, { equals: {} }, { label: null }]) {
    await assert.rejects(tryUse({ use: 'add', params }), /invalid fixture parameter/u);
  }
  await assert.rejects(tryUse({ use: 'signIn', params: { password: 'other' } }), /invalid fixture parameter/u);
  await assert.rejects(tryUse({ use: 'add', as: 'guest' }), /expected a fixture reference/u);
  for (const delta of [{ cookie: { name: 'sid' } }, { body: { password: 'other' } }, { login: 'student' }]) {
    await assert.rejects(prepare(original, { signIn: [{ ...login, ...delta }] }, [[{ use: 'signIn' }, read('Base')]]), /cannot redefine/u);
  }
  await assert.rejects(prepare(original, { add: [{ use: 'signIn' }, { ...create, status: 200 }] },
    [[{ use: 'add' }, read('Base')]]), /cannot redefine/u);
});

test('parameter bindings are explicit, consistent within each case, and still pass through independent assertions', async () => {
  const ref = { use: 'add', params: { label: 'A' } };
  const { api } = await prepare(original, {}, [[ref, ref, read('A')], [{ use: 'add' }, read('Base')]]);
  assert.deepEqual(api.map(row => row.checks.length), [3, 3]);
  assert.deepEqual(api.map(row => row.checks[1].body.label), ['A', 'Base']);
  await assert.rejects(prepare(original, {}, [[ref, { use: 'add' }, read('A')]]), /conflicting fixture data/u);
  await assert.rejects(prepare(original, {}, [[ref, { ...read('A'), equals: undefined }]]), /observable outcome/u);
  await assert.rejects(prepare(original, { x: [{ use: 'y' }], y: [{ use: 'x' }] }, [[{ use: 'x' }, read('A')]]), /recursive/u);
  await assert.rejects(prepare(original, {}, [[{ use: 'missing' }, read('A')]]), /unknown fixture/u);
  await assert.rejects(prepare(original, { x: [{ use: 'add' }, { method: 'GET', path: '/other', as: 'admin', status: 200 }] },
    [[{ use: 'x' }, read('Base')]]), /unapproved operation/u);
});

function runtime(observed, wrong) {
  return async () => {
    let label;
    const server = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/login') {
        res.setHeader('Set-Cookie', 'sid=admin; HttpOnly; Path=/');
        return res.end('{}');
      }
      if (req.headers.cookie !== 'sid=admin') { res.statusCode = 401; return res.end('{}'); }
      if (req.url === '/items' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        label = JSON.parse(body).label;
        observed.push(label);
        res.statusCode = 201;
        return res.end('{"id":42}');
      }
      if (req.url !== '/items/42') res.statusCode = 404;
      res.end(JSON.stringify({ id: 42, label: wrong ? 'wrong' : label }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { url: 'http://127.0.0.1:' + server.address().port, async stop() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      return { terminationConfirmed: true, sourceUnchanged: true };
    } };
  };
}

test('isolated execution sends the intended fixture data per case and rejects a wrong readback', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'tf-setup-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  const files = [{ path: 'src/app.mjs', content: 'export function createApp(){return {}}' },
    { path: 'public/index.html', content: '<main>OK</main>' }];
  const { api } = await prepare(original, {}, ['Red', 'Blue'].map(label => [{ use: 'add', params: { label } }, read(label)]));
  const observed = [];
  const run = wrong => runFrozenChecks({ rootDir, startRuntime: runtime(observed, wrong), executable: null }, api, files, 'final');
  const report = await run(false);
  assert.equal(report.ok, true);
  assert.deepEqual(observed, ['Red', 'Blue']);
  assert.ok(report.sourceUnchanged && report.terminationConfirmed);
  await assert.rejects(run(true), /label/u);
});
