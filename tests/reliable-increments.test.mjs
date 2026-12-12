import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { digestText } from '../lib/agentic/context.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { normalizeOutline } from '../lib/agentic/slices/outline.mjs';

const source = '- **REQ-001 设备状态**：展示设备是否可用。';
const first = { id: 'REQ-001', title: '设备状态', description: '读取设备状态' };
const outline = {
  title: '设备', summary: '查看设备', persistenceRequired: false, requirements: [first],
  sharedRules: ['设备名称唯一。'], uiFlows: ['在单页展示状态。'],
  apiIndex: [{ method: 'get', path: '/api/items', owner: first.id, intent: '设备状态' }],
  journeys: [{ title: '刷新后展示状态', steps: ['查看状态', '刷新'], reqIds: [first.id], expectedResult: '显示可用' }],
};
const matrix = ['positive', 'negative', 'boundary'].map((inputType, i) => ({
  reqId: first.id, inputType, scenario: ['设备可用', '无效编号', '没有设备'][i], viewport: 'api',
  expectedResult: ['显示可用', '返回 400', '空列表'][i],
}));

async function planningTrial(t, strict) {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'tf-draft-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  const calls = [];
  const replies = {
    design_outline: outline,
    'design_review_matrix_TASK-001': { testMatrix: matrix.slice(1) },
    'design_review_matrix_TASK-001_correct': { testMatrix: matrix },
    design_review_gate: { verdict: 'revise' },
  };
  const result = await runAgenticDelivery({
    rootDir, requirements: source, complexityTrack: 'complex', stopOnFirstFailure: strict, acceptanceScope: 'full',
    useSandbox: false, runBrowser: false, executable: null,
    llmForRole: provider => ({ async chat({ purpose, messages, role }) {
      if (purpose.endsWith('_correct')) {
        assert.equal(provider, 'repair');
        assert.equal(role, 'repair');
      }
      calls.push({ purpose, messages });
      assert.ok(Object.hasOwn(replies, purpose), 'Unexpected call ' + purpose);
      return { content: JSON.stringify(replies[purpose]), finishReason: 'stop', receipt: { purpose } };
    } }),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.phase, 'design_review');
  assert.equal(result.meeting?.mode, 'source', result.error);
  assert.equal(result.meeting.sourceHash, digestText(source));
  assert.equal(result.meeting.prdHash, digestText(JSON.stringify(result.meeting.prd)));
  assert.deepEqual(result.meeting.seats, []);
  assert.equal(result.meeting.prd.inScope.length, 1);
  assert.match(result.meeting.prdMarkdown, /展示设备是否可用/u);
  assert.deepEqual(result.receipts.map(row => row.phase), calls.map((_, i) => i ? 'design_review' : 'spec'));
  assert.equal(result.usage.calls, calls.length);
  assert.equal(result.codingMode, 'vertical_slices');
  assert.equal(result.actualCodingMode, undefined);
  return { calls, result };
}

test('automatic increments use original input and strict mode stops at the first bad matrix', async t => {
  const { result, calls } = await planningTrial(t, true);
  assert.match(result.error, /TASK-001 acceptance matrix.*positive/u);
  assert.deepEqual(calls.map(row => row.purpose), ['design_outline', 'design_review_matrix_TASK-001']);
});

test('normal mode corrects the one malformed draft and cannot turn an explicit rejection into approval', async t => {
  const { result, calls } = await planningTrial(t, false);
  assert.deepEqual(calls.map(row => row.purpose), [
    'design_outline', 'design_review_matrix_TASK-001', 'design_review_matrix_TASK-001_correct', 'design_review_gate',
  ]);
  assert.deepEqual(calls[2].messages.slice(0, -1), calls[1].messages);
  assert.match(JSON.parse(calls[2].messages.at(-1).content).diagnostic, /positive/u);
  assert.match(result.error, /设计评审阻塞.*revise/u);
});

test('numbered source drives bounded sequential work and retains every requirement and dedicated test file', async () => {
  const { sourceRequirements } = await import('../lib/agentic/slices/intake.mjs');
  const { compileIncrementalPlan } = await import('../lib/agentic/planning.mjs');
  const text = await readFile(new URL('../examples/eval-benchmarks/02-stateful-workflow.md', import.meta.url), 'utf8');
  const rows = [...sourceRequirements(text).values()];
  assert.equal(rows.length, 9);
  assert.equal(sourceRequirements('See REQ-001 in a sentence').size, 0);
  assert.throws(() => sourceRequirements(source + '\n' + source), /Duplicate/u);
  const ids = rows.map(row => row.id);
  const raw = {
    ...outline,
    requirements: rows.map(row => ({ id: row.id, outcome: 'same' })),
    journeys: [{ ...outline.journeys[0], reqIds: ids }],
  };
  const { spec } = normalizeOutline(raw, text);
  const plan = compileIncrementalPlan(spec);
  assert.equal(plan.structure.ok, true);
  assert.deepEqual(spec.sliceOutline.outcomes.flat(), ids);
  assert.deepEqual(spec.sliceOutline.outcomes.map(group => group.length), [2, 2, 2, 2, 1]);
  assert.equal(plan.tasks.length, 6);
  assert.equal(spec.sliceOutline.routes[0].method, 'GET');
  assert.match(spec.sliceOutline.sourceNotes, /重复审批同一申请.*409/u);
  assert.doesNotMatch(spec.sliceOutline.sourceNotes, /REQ-001/u);
  assert.match(plan.tasks[0].acceptance.join(' '), /HTTP 403/u);
  const files = new Set();
  for (const [i, task] of plan.tasks.entries()) {
    assert.deepEqual(task.dependsOn, i ? [plan.tasks[i - 1].id] : []);
    assert.ok(task.writePaths.length <= 3);
    assert.ok(task.writePaths.every(file => !files.has(file)));
    if (task.ownedTestPath) files.add(task.ownedTestPath);
  }
  assert.equal(files.size, 5);
  assert.throws(() => normalizeOutline({ ...raw, requirements: raw.requirements.slice(0, -1) }, text), /omitted original REQ-009/u);
  spec.sliceOutline.outcomes[0].pop();
  assert.throws(() => compileIncrementalPlan(spec), /unbound business outcome/u);
});

test('a transport failure, cancellation or repeated malformed response cannot restart a stage', async () => {
  const { readDraft } = await import('../lib/agentic/slices/draft.mjs');
  for (const fault of ['transport', 'cancelled', 'malformed']) {
    const controller = new AbortController();
    const purposes = [];
    await assert.rejects(readDraft({
      messages: [], purpose: 'current', signal: controller.signal,
      async request({ purpose, role }) {
        if (purpose.endsWith('_correct')) assert.equal(role, 'repair');
        purposes.push(purpose);
        if (fault === 'transport') throw new Error(fault);
        if (fault === 'cancelled') controller.abort(new Error(fault));
        return { content: '{}' };
      },
      decode() { throw new Error('malformed'); },
    }), new RegExp(fault, 'u'));
    assert.deepEqual(purposes, fault === 'malformed' ? ['current', 'current_correct'] : ['current']);
  }
});

test('the repair role can use the configured coding provider without a settings migration', async () => {
  const { createServiceState } = await import('../lib/agentic/delivery/service-state.mjs');
  const resolved = [];
  const state = createServiceState({ dataDir: tmpdir(), executable: null, agentSettings: {
    resolve(role) {
      resolved.push(role);
      return { baseUrl: 'https://example.invalid/v1', model: 'offline', apiKey: '' };
    },
  } });
  assert.equal(typeof state.resolveLlm('repair').chat, 'function');
  assert.deepEqual(resolved, ['coding']);
});

test('repair admission rejects stale or unverified blame and replay protects all other files and scripts', async () => {
  const { repairTicket, replayUnit, checkReplay, reviewRepair } = await import('../lib/agentic/slices/repair.mjs');
  const task = { id: 'TASK-001', writePaths: ['src/app.mjs', 'tests/app.test.mjs'] };
  const files = [{ path: 'src/app.mjs', content: 'bad' }, { path: 'tests/app.test.mjs', content: 'locked' }];
  const slice = { task, files, sourceHash: 'old' };
  const unit = { sourceHash: 'old', design: { digest: 'design' }, planKey: 'plan', api: [] };
  const scripts = { httpHash: 'http', browserHash: 'browser' };
  const evidence = { path: 'src/app.mjs', startLine: 1, endLine: 1, quote: 'bad',
    status: 'verified', sourceHash: 'old', scriptHash: scripts.httpHash };
  const ticket = (patch, classification = 'code_defect') =>
    repairTicket(slice, unit, scripts, { classification, evidence: { ...evidence, ...patch } });
  assert.equal(ticket({ sourceHash: 'stale' }), null);
  assert.equal(ticket({ scriptHash: 'stale' }), null);
  const review = { complete: true, verdict: 'fail', sourceHash: 'old', designHash: 'design',
    issues: [{ severity: 'blocking', evidence }] };
  const fromReview = (changes, strict = false) =>
    reviewRepair({ stopOnFirstFailure: strict }, slice, unit, scripts, { ...review, ...changes });
  assert.equal(fromReview({}).proof.path, evidence.path);
  assert.equal(fromReview({}, true), null);
  assert.equal(fromReview({ complete: false }), null);
  assert.equal(fromReview({ issues: [...review.issues, ...review.issues] }), null);
  assert.equal(ticket({ status: 'unverified' }), null);
  assert.equal(ticket({ path: 'tests/app.test.mjs', quote: 'locked' }), null);
  assert.equal(ticket({ quote: 'confabulation' }), null);
  for (const kind of ['contract_conflict', 'environment_fault', 'test_defect']) assert.equal(ticket({}, kind), null);
  const repair = ticket({});
  const next = { ...slice, repair, draft: { design: unit.design }, sourceHash: 'new',
    files: [{ ...files[0], content: 'fixed' }, files[1]] };
  assert.equal(replayUnit(next, 'plan').sourceHash, 'new');
  assert.throws(() => replayUnit(next, 'stale'), /stale/u);
  assert.throws(() => replayUnit({ ...next, files: next.files.slice(0, 1) }, 'plan'), /locked/u);
  assert.throws(() => checkReplay(repair.proof, { ...scripts, httpHash: 'tampered' }), /scripts changed/u);
  repair.unit.api.push({ id: 'TC-001' });
  assert.throws(() => replayUnit(next, 'plan'), /locked/u);
});

test('a previously checked login does not prove a later successful business request', async () => {
  const { compileSliceCases } = await import('../lib/agentic/acceptance/slice-cases.mjs');
  const cases = [{ id: 'TC-001', layer: 'api', reqIds: ['REQ-001'] }];
  const login = { method: 'POST', path: '/login', login: 'student', status: 200, cookie: { name: 'app_session' } };
  const read = { path: '/items', as: 'student', status: 200 };
  const compile = checks => compileSliceCases(cases, { cases: [{ id: 'TC-001', checks }] }, { login: [login] });
  assert.equal(compile([{ use: 'login' }]).api.length, 1);
  assert.throws(() => compile([{ use: 'login' }, read]), /observable outcome/u);
  assert.throws(() => compile([login, read]), /observable outcome/u);
  assert.equal(compile([{ use: 'login' }, { ...read, equals: { stock: 2 } }]).api[0].checks.length, 2);
});

test('browser steps compile to isolated sessions and real assertions and reject incomplete or ambiguous checks', async () => {
  const { compileJourney } = await import('../lib/agentic/acceptance/browser-steps.mjs');
  const item = { id: 'TC-001', reqIds: [first.id], title: '借用设备' };
  const click = { action: 'click', testId: 'apply', as: 'student' };
  const check = { action: 'expect', selector: 'main', as: 'admin', includes: ['待审批'], excludes: ['已归还'] };
  const code = compileJourney(item, { steps: [click, check] });
  assert.equal((code.match(/await openPage/gu) || []).length, 2);
  assert.match(code, /"desktop", "mobile"/u);
  assert.match(code, /await resetApp\(\)/u);
  assert.match(code, /assert.ok\(!observed1.includes\("已归还"\)\)/u);
  assert.match(code, /captureEvidence\(session1/u);
  for (const steps of [[click], [{ ...check, includes: [] }], [{ ...check, exact: '已归还' }],
    [{ ...check, testId: 'x' }], [{ ...click, action: 'evaluate', value: 'run' }, check],
    [{ ...check, assertion: 'ignore' }], [{ ...click, as: '' }, check]]) {
    assert.throws(() => compileJourney(item, { steps }), /Independent browser scenario/u);
  }
  assert.throws(() => compileJourney({ ...item, journeyId: 'FLOW-1' }, { steps: [check] }), /requires a UI action/u);
  assert.throws(() => compileJourney(item, { blocked: 'missing login' }), { code: 'business_blocked' });
});
