import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sealAgenticDeliveryArchive, verifyAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { runAgenticAcceptance } from '../lib/agentic/acceptance.mjs';
import { evaluateConcurrencyInvariant } from '../lib/agentic/acceptance/request-diagnostics.mjs';
import { verifyBehavior } from '../lib/agentic/reports/behavior-evidence.mjs';
import { buildR5ConcurrencyLastSeatFixture } from './fixtures/complex-delivery-fixtures.mjs';

const scenario = '两名会员同时提交最后一个名额的预约';
const expectedResult = '限一人成功，失败方余额不变，重启后仍只有一条预约';
const row = { id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario, expectedResult };
const httpTestCode = `import test from 'node:test';
import assert from 'node:assert/strict';
import { requestJson, resetApp, restartApp } from './harness.mjs';
test('[REQ-001][TM-001] 预约后检查', async () => {
  await resetApp();
  const start = await requestJson('/state');
  assert.equal(start.json.remaining, 1);
  const [a,b] = await Promise.all([
    requestJson('/reserve', { method: 'POST', body: { memberId: 'actor-a' } }),
    requestJson('/reserve', { method: 'POST', body: { memberId: 'actor-b' } }),
  ]);
  await restartApp();
  const end = await requestJson('/state');
  assert.equal(end.status, 200);
  assert.ok([201, 409].includes(a.status));
  assert.ok([201, 409].includes(b.status));
  assert.ok(end.json.count > 0);
});`;

function openDatabase(dir) {
  const db = new DatabaseSync(join(dir, 'app.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS balance(person TEXT PRIMARY KEY, amount INTEGER)');
  const add = db.prepare('INSERT OR IGNORE INTO balance VALUES (?, ?)');
  for (const id of ['actor-a', 'actor-b']) add.run(id, 3);
  add.run('count', 0);
  const get = id => db.prepare('SELECT amount FROM balance WHERE person=?').get(id).amount;
  function state() {
    return { count: get('count'), remaining: 1 - get('count'), balances: { 'actor-a': get('actor-a'), 'actor-b': get('actor-b') } };
  }
  function reserve(actor, mode) {
    const accepted = get('count') === 0 || mode === 'overbook';
    if (accepted) db.exec("UPDATE balance SET amount=amount+1 WHERE person='count'");
    if (accepted || mode === 'both') {
      const payer = mode === 'swap' ? actor === 'actor-a' ? 'actor-b' : 'actor-a' : actor;
      db.prepare('UPDATE balance SET amount=amount-1 WHERE person=?').run(payer);
    }
    return accepted ? 201 : 409;
  }
  return { state, reserve, close: () => db.close() };
}

function controlledRuntime(mode) {
  return async ({ workspace }) => {
    const dir = join(workspace, '.platform', 'tmp');
    await mkdir(dir, { recursive: true });
    const db = openDatabase(dir);
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (req.method === 'POST') {
        const { memberId } = JSON.parse(Buffer.concat(chunks));
        await new Promise(resolve => setTimeout(resolve, memberId === 'actor-a' ? 110 : 70));
        res.writeHead(db.reserve(memberId, mode));
        return res.end('{}');
      }
      const state = db.state();
      if (mode === 'alreadyBooked') state.count += 8;
      if (mode === 'wrongOwner' && state.count) state.bookedMemberId = state.balances['actor-a'] === 3 ? 'actor-a' : 'actor-b';
      if (mode === 'missing' && state.count) delete state.balances;
      if (mode === 'noBaseline' && !state.count) delete state.count;
      res.end(JSON.stringify(state));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      url: 'http://127.0.0.1:' + server.address().port,
      async stop() {
        await new Promise(resolve => server.close(resolve));
        db.close();
        return { status: 'stopped', terminationConfirmed: true, sourceUnchanged: true };
      },
    };
  };
}

for (const mode of ['valid', 'alreadyBooked', 'wrongOwner', 'overbook', 'both', 'swap', 'missing', 'noBaseline']) {
  test('normal HTTP acceptance checks last-seat state with weak assertions: ' + mode, async t => {
    const rootDir = await mkdtemp(join(tmpdir(), 'tf-last-seat-'));
    t.after(() => rm(rootDir, { recursive: true, force: true }));
    const out = await runAgenticAcceptance({
      rootDir, requirements: scenario + expectedResult, runBrowser: false, maxTestRounds: 1,
      candidateCommit: 'a'.repeat(40), candidateFiles: [{ path: 'src/app.mjs', content: 'export const example = true;\n' }],
      spec: { requirements: [{ id: 'REQ-001', title: scenario }] }, testPlan: { testMatrix: [row] },
      startRuntime: controlledRuntime(mode),
      llm: { async chat() { return { content: '{"verdict":"pass","summary":"ok","issues":[]}', receipt: { model: 'stub' } }; } },
      previousScripts: { httpTestCode, browserTestCode: '', httpHash: createHash('sha256').update(httpTestCode).digest('hex') },
    });
    const evidence = out.execution.http.cases[0];
    assert.equal(evidence.observations.concurrentWrites, true);
    assert.equal(evidence.observations.restartReads, 1);
    assert.doesNotMatch(JSON.stringify(evidence.observations), /actor-a|actor-b/);
    const valid = mode === 'valid' || mode === 'alreadyBooked';
    const gap = mode === 'missing' || mode === 'noBaseline';
    assert.equal(out.review.routing, valid ? 'accepted' : gap ? 'reverify_same_candidate' : 'rework_code');
    assert.equal(out.status === 'passed', valid);
  });
}

test('a sealed archive replays the original matrix capacity rule even when the test name omits it', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'tf-race-zip-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const spec = { title: scenario, requirements: [{ id: 'REQ-001', title: scenario }] };
  const candidateCommit = 'e'.repeat(40);
  const files = [{ path: 'src/app.mjs', content: 'export const example = true;\n' }];
  const requirements = scenario + expectedResult;
  const acceptance = await runAgenticAcceptance({
    rootDir, requirements, runBrowser: false, maxTestRounds: 1, candidateCommit, candidateFiles: files, spec,
    testPlan: { testMatrix: [row] }, startRuntime: controlledRuntime('valid'),
    llm: { async chat() { return { content: '{"verdict":"pass","summary":"ok","issues":[]}', receipt: { model: 'stub' } }; } },
    previousScripts: { httpTestCode, browserTestCode: '', browserHash: createHash('sha256').update('').digest('hex'), httpHash: createHash('sha256').update(httpTestCode).digest('hex') },
  });
  assert.equal(acceptance.status, 'passed');
  const sealed = await sealAgenticDeliveryArchive({
    requirements, candidateCommit, files, spec, acceptance, projectId: 'seat', runId: 'seat-control',
  });
  const verify = mode => verifyAgenticDeliveryArchive({
    zipBytes: sealed.zipBytes, expectedSha256: sealed.sha256, outputDir: rootDir, startRuntime: controlledRuntime(mode),
    runBrowser: false, coldStartCheck: false,
  });
  const valid = await verify('valid');
  assert.equal(valid.status, 'checks_passed');
  const wrong = await verify('swap');
  assert.equal(wrong.status, 'checks_failed');
  assert.equal(wrong.http.cases[0].capacityFailure.status, 'failed');
  assert.match(wrong.http.cases[0].capacityFailure.reason, /扣次/u);
});

test('a different person charged, invalid identity and lost state cannot prove contention', () => {
  const base = buildR5ConcurrencyLastSeatFixture().cases.validImplementation;
  assert.equal(evaluateConcurrencyInvariant({ ...base, balancesAfter: { memberA: 3, memberB: 2 } }).ok, false);
  assert.equal(evaluateConcurrencyInvariant({ ...base, statuses: [201, 401] }).ok, false);
  assert.equal(evaluateConcurrencyInvariant({ ...base, initialBookingCount: 8, activeBookings: 9 }).ok, true);
  assert.equal(evaluateConcurrencyInvariant({ ...base, winnerAlias: 'memberB', balancesAfter: { memberA: 3, memberB: 2 } }).ok, false);
  assert.equal(evaluateConcurrencyInvariant({ ...base, afterRestart: { activeBookings: 0, seatsAfter: 1 } }).ok, false);
  assert.equal(verifyBehavior({ status: 'verified' }, row, 'http', [{ observations: {
    concurrentWrites: true, restartReads: 1,
  } }]).status, 'untested');
});
