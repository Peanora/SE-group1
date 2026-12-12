import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const goals = ['Open', 'Closed'];
const label = index => 'REQ-00' + (index + 1);
const requirements = goals.map((title, i) => label(i) + ' Show ' + title).join('\n');
const outline = {
  title: 'Board', summary: 'Two workflow states', persistenceRequired: false,
  sharedRules: ['State text is case-sensitive.'],
  requirements: goals.map((title, i) => ({ id: label(i), title, description: 'Read ' + title + ' state.' })),
  apiIndex: goals.map((title, i) => ({ method: 'GET', path: '/api/' + i, owner: label(i), intent: 'Read ' + title })),
  uiFlows: ['Show both states on desktop and 390px mobile devices.'],
  journeys: [
    { title: 'Lifecycle', reqIds: goals.map((_, i) => label(i)), steps: ['View Open', 'View Closed'], expectedResult: 'Closed visible' },
    { title: 'Reload', reqIds: goals.map((_, i) => label(i)), steps: ['View Closed', 'Refresh'], expectedResult: 'Both states visible' },
  ],
};
const tasks = goals.map((title, i) => ({
  id: 'TASK-00' + (i + 1), title, sliceId: title, dependsOn: i ? ['TASK-001'] : [], requirementIds: [label(i)],
  acceptance: ['Expect ' + title + ' for GET /api/' + i], ownedTestPath: 'tests/' + i + '.test.mjs',
  writePaths: ['src/app.mjs', 'tests/' + i + '.test.mjs', ...(i ? ['public/index.html'] : [])],
}));
const matrix = goals.flatMap((title, i) => ['positive', 'negative', 'boundary'].map((inputType, n) => ({
  reqId: label(i), inputType, scenario: 'Read ' + title + ' with query ' + n, viewport: 'api',
  expectedResult: n === 1 ? 'Returns 400' : 'State ' + title,
})));
const approval = { verdict: 'pass', summary: 'Scope checked', checklist: buildValidReviewChecklist(), issues: [] };
const json = data => ({ content: JSON.stringify(data), finishReason: 'stop', toolCalls: [] });
const detail = ({ ownedRoutes, cases }) => ({
  rules: ['Only the approved states are allowed.'], consumes: [],
  examples: cases.map(row => ({ id: row.id, given: row.title, expect: row.expectedResult })),
  operations: ownedRoutes.map(({ id }) => ({
    id, input: 'GET with optional query', responses: [200, 400].map(status => ({
      name: 's' + status, condition: status === 200 ? 'readable' : 'invalid query',
      status, mediaType: 'text/plain', body: { kind: 'text' },
    })),
  })),
});
const audit = input => ({ verdict: 'pass', summary: 'All approved.', blockers: [],
  routeIds: input.ownedRoutes.map(op => op.id), caseIds: input.cases.map(tc => tc.id) });

function codingReply(actions, purpose) {
  return { content: '', finishReason: 'tool_calls', toolCalls: actions.map(([name, args], i) => ({
    id: purpose + i, name, arguments: args, argumentsText: JSON.stringify(args),
  })) };
}

function fixtureCoding(task, purpose) {
  if (task === 'TASK-002') {
    const html = '<title>Board</title><main><span id="initial">Open</span></main>';
    return codingReply([
      ['write_file', { path: 'public/index.html', content: html }],
      ['write_file', { path: 'public/app.js', content: 'document.title = "Board";' }],
      ['write_file', { path: 'public/styles.css', content: 'main { display: block; }' }],
      ['probe_browser', { viewport: 'mobile', steps: [{ action: 'text', selector: 'main' }, { action: 'assertNoOverflow' }] }],
      ['finish', { summary: 'Complete.', checklistSelfCheck: buildValidCodingChecklist('public/index.html', html) }],
    ], purpose);
  }
  const index = task === 'TASK-001' ? 0 : 1;
  const states = goals.slice(0, index + 1);
  const source = [
    'export const states = ' + JSON.stringify(states) + ';',
    'export function createApp() {',
    '  return { handle({path}) {',
    '    if (path === "/") return { status:200, body:"<title>Board</title><span id=initial>" + states[0] + "</span>" + (states[1] ? "<details><summary id=expand>Show states</summary><main>" + states.join(" ") + "</main></details>" : "<main>Open</main>") };',
    '    if (path.includes("?1")) return { status:400, body:"bad" };',
    '    return { status:200, body:states[Number(path.split("?")[0].at(-1))] ?? "unknown" };',
    '  } };',
    '}',
  ].join('\n');
  const script = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import {createApp} from "../src/app.mjs";',
    'test("Read ' + goals[index] + '", () => assert.equal(createApp().handle({path:"/api/' + index + '"}).body,"' + goals[index] + '"));',
  ].join('\n');
  const actions = [
    ['write_file', { path: 'src/app.mjs', content: source }],
    ['write_file', { path: 'tests/slice-' + task.slice(-3) + '.test.mjs', content: script }],
    ['write_file', index ? { path: 'public/app.js', content: 'document.title = "Open Closed";' }
      : { path: 'src/store.mjs', content: 'export const initialState = "Open";' }],
    ['finish', { summary: 'Complete.', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', source) }],
  ];
  return codingReply(actions, purpose);
}

async function startRuntime({ workspace }) {
  const url = pathToFileURL(path.join(workspace, 'src/app.mjs')).href;
  const app = (await import(url + '?' + performance.now())).createApp();
  const server = createServer((req, res) => {
    const { status, body } = app.handle({ path: req.url });
    res.writeHead(status, { 'Content-Type': req.url === '/' ? 'text/html' : 'text/plain' });
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port, async stop() {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    return { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true };
  } };
}

const browserTestCode = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { openPage } from "./harness.mjs";',
  'test("[TC-007] [REQ-001] [REQ-002] Lifecycle",async () => {',
  '  for (const viewport of ["desktop","mobile"]) {',
  '    const s = await openPage({viewport});',
  '    assert.equal(await s.page.locator("main").innerText(),"Open Closed");',
  '    await s.close();',
  '  }',
  '});',
].join('\n');

function fixtureReply(req, fault) {
  const purpose = req.purpose;
  const task = purpose.match(/TASK-\d+/u)?.[0];
  const input = () => JSON.parse(req.messages.at(-1).content);
  if (purpose === 'design_outline') return json(outline);
  if (purpose === 'design_review_gate') {
    assert.equal(input().testMatrix.length, 7);
    const page = input().testMatrix[6];
    assert.equal(page.reqId, label(0));
    assert.equal(page.viewport, 'desktop');
    assert.match(page.expectedResult, /State Open/u);
    return json({ verdict: 'pass', summary: 'Complete coverage.', blockingFindings: [] });
  }
  if (purpose.startsWith('design_review_matrix_')) {
    const { requirements: assigned } = input();
    assert.equal(assigned.length, 1);
    const rows = matrix.filter(row => row.reqId === assigned[0].id);
    return json({ testMatrix: purpose === fault ? rows.slice(1) : rows });
  }
  if (purpose.startsWith('slice_design_review_')) return json(fault === purpose
    ? { ...audit(input()), blockers: ['wrong transition'] } : audit(input()));
  if (purpose.startsWith('slice_design_')) return json(detail(input()));
  if (purpose.startsWith('coding_slice_')) return fixtureCoding(task, purpose);
  return fixtureVerification(purpose, input, task, fault);
}

function fixtureVerification(purpose, input, task, fault) {
  if (purpose.startsWith('slice_api_')) {
    const index = task === 'TASK-001' ? 0 : 1;
    return json({ cases: input().cases.map((tc, n) => ({
      id: tc.id, checks: [{ path: '/api/' + index + '?' + n, status: n === 1 ? 400 : 200, text: n === 1 ? 'bad' : goals[index] }],
    })) });
  }
  if (purpose.startsWith('slice_browser_')) {
    const item = input().item;
    assert.ok(item.id);
    const initial = task === 'TASK-002';
    const steps = [];
    if (item.journeyId) {
      steps.push({ action: 'expect', selector: '#initial', exact: 'Open' });
      if (item.journeyId === 'FLOW-2') steps.push({ action: 'reload' });
      steps.push({ action: 'click', selector: '#expand' });
    }
    steps.push({ action: 'expect', selector: initial ? '#initial' : 'main', exact: initial ? 'Open' : 'Open Closed' });
    return json({ steps });
  }
  if (/^(review_seat_|independent_review_)/u.test(purpose)) return json(fault === purpose ? { verdict: 'pass' } : approval);
  assert.fail('Unexpected model call ' + purpose);
}

const wrong = '    if (path.includes("?0")) return { status:200, body:"wrong" };';
function repairFixture(req, mode) {
  const { purpose } = req;
  if (purpose.startsWith('triage_suite_failure')) return json({
    classification: 'code_defect', summary: 'API returns the wrong state.', rationale: 'The request branches to a literal wrong value.',
    faultTarget: 'src/app.mjs', repairGuidance: 'Use the approved state instead of the constant.',
    evidence: { path: 'src/app.mjs', startLine: 4, endLine: 4, quote: wrong },
  });
  const fixing = purpose.startsWith('repair_slice_TASK-001');
  if (!fixing && !purpose.startsWith('coding_slice_TASK-001')) return null;
  const actions = fixtureCoding('TASK-001', purpose).toolCalls;
  let source = actions[0].arguments.content;
  if (!fixing || mode === 'repeat') {
    const lines = source.split('\n');
    lines.splice(3, 0, fixing ? wrong.replace('wrong', 'still wrong') : wrong);
    source = lines.join('\n');
  }
  if (fixing) {
    assert.equal(req.role, 'repair');
    assert.match(req.messages[0].content, /repair agent/u);
    assert.match(req.messages[1].content, /Verified failure/u);
  }
  return codingReply([
    ['write_file', { path: 'src/app.mjs', content: source }],
    ...(fixing ? [] : actions.slice(1, -1).map(action => [action.name, action.arguments])),
    ['finish', { summary: 'Checked', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', source) }],
  ], purpose);
}

async function fixture(t, options = {}) {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'tf-lifecycle-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10 }));
  const calls = [], progress = [], snapshots = [];
  const result = await runAgenticDelivery({
    rootDir, requirements, enableRequirementsMeeting: false, complexityTrack: 'complex',
    ...(options.basic ? {} : { acceptanceScope: 'full' }),
    ...(options.resume && { resumeFrom: { ...options.resume, mode: 'resume_greenfield_gate' } }),
    useSandbox: false, executable: null, verifyArchive: true, coldStartCheck: false,
    runBrowser: options.browser ?? false, startRuntime, stopOnFirstFailure: options.strict ?? true,
    onStageSnapshot: (stage, state) => { snapshots.push([stage, structuredClone(state)]); },
    onProgress: ev => { if (ev.phase === 'slice_acceptance') progress.push(ev); },
    llmForRole: () => ({ async chat(req) {
      calls.push(req.purpose);
      if (options.basic && req.purpose.startsWith('slice_design_TASK-')) {
        assert.equal(req.jsonMode, false);
        const { ownedRoutes } = JSON.parse(req.messages[1].content);
        const content = ['RULE|Only the approved states are allowed.', ...ownedRoutes.flatMap(({ id }) => [
          'INPUT|' + id + '|GET with optional query',
          'RESPONSE|' + id + '|200|text|-|readable',
          'RESPONSE|' + id + '|400|text|-|invalid query',
        ])].join('\n');
        if (options.draftFault && req.purpose.startsWith('slice_design_TASK-003')) {
          const correcting = req.purpose.endsWith('_correct');
          const valid = correcting && options.draftFault === 'echo';
          const reply = valid ? content.replace('Only the approved states are allowed.', 'Do not keep this edit.')
            : content.replace('|200|text|', '|204|text|');
          return { content: reply, finishReason: 'stop' };
        }
        return { content, finishReason: 'stop' };
      }
      if (options.basic && req.purpose === 'design_review_gate') {
        const input = JSON.parse(req.messages[1].content);
        assert.equal(input.journeys.length, 1);
        assert.deepEqual(input.testMatrix.map(item => item.operations), [['GET /api/0'], ['GET /api/1']]);
        return json({ verdict: 'pass', summary: 'Basic actions approved', blockingFindings: [] });
      }
      if (options.basic && req.purpose === 'independent_review') {
        assert.match(req.messages[0].content, /selected test scope is a normal API operation/u);
        return json(approval);
      }
      if (req.purpose === 'repair_design_TASK-002') {
        const input = JSON.parse(req.messages[1].content);
        assert.equal(req.role, 'repair');
        assert.deepEqual(input.findings, ['wrong transition']);
        return json({ ...detail(input), rules: [...input.rejected.rules, 'Show Open after login'] });
      }
      if (options.repair) return repairFixture(req, options.repair) ?? fixtureReply(req, options.fault);
      return fixtureReply(req, options.fault);
    } }),
  });
  return { result, calls, snapshots, progress };
}

test('basic checkpoint survives a bad detail correction and resumes with only the unfinished slice and real final gates', async t => {
  const config = { basic: true, strict: false, browser: true };
  const first = await fixture(t, { ...config, draftFault: 'invalid' });
  assert.equal(first.result.status, 'failed');
  assert.equal(first.calls.at(-1), 'slice_design_TASK-003_correct');
  const checkpoint = first.snapshots.find(([stage, data]) => stage === 'coding'
    && data.greenfieldSnapshot.codingRecoveryState?.sliceTests.length === 2);
  assert.ok(checkpoint, first.result.error);
  const { result, calls } = await fixture(t, { ...config, resume: checkpoint[1], draftFault: 'echo' });
  assert.deepEqual(calls.slice(0, 3), ['slice_design_TASK-003', 'slice_design_TASK-003_correct', 'slice_design_review_TASK-003']);
  assert.ok(!calls.some(purpose => /TASK-00[12]/u.test(purpose)));
  assert.ok(['completed', 'conditional_passed'].includes(result.status), result.error);
  assert.deepEqual(result.spec.sliceDesigns.at(-1).rules, ['Only the approved states are allowed.']);
  assert.equal(result.releaseVerification.http.passed, 2);
  assert.equal(result.releaseVerification.browserSuite.passed, 1);
  assert.equal(calls.filter(purpose => purpose === 'independent_review').length, 1);
});

test('basic delivery checks only new actions, one browser flow and one final review, then verifies the ZIP', async t => {
  const { result, calls, progress } = await fixture(t, { basic: true, browser: true });
  assert.ok(['completed', 'conditional_passed'].includes(result.status), JSON.stringify({ error: result.error, calls }));
  assert.equal(result.spec.sliceOutline.acceptanceScope, 'basic');
  assert.equal(result.spec.requirements.length, 2);
  assert.equal(result.spec.sliceDesigns.length, 3);
  assert.deepEqual(calls.slice(0, 2), ['design_outline', 'design_review_gate']);
  assert.deepEqual(calls.filter(p => p.startsWith('slice_api_')), ['slice_api_TASK-001', 'slice_api_TASK-003']);
  assert.deepEqual(calls.filter(p => p.startsWith('slice_browser_')), ['slice_browser_TASK-003']);
  assert.deepEqual(calls.filter(p => /^(review_seat|independent_review)/u.test(p)), ['independent_review']);
  assert.deepEqual(progress.map(e => [e.ok, e.added.length, e.regressed.length]), [[true, 1, 0], [null, 0, 0], [true, 1, 0]]);
  assert.equal(progress[1].skipped, true);
  const reports = result.artifacts.filter(a => a.name.startsWith('independent-TASK-')).map(a => JSON.parse(a.content));
  assert.equal(reports.length, 3);
  assert.deepEqual(reports[2].pendingBrowser, ['TC-003']);
  assert.equal(reports[2].browser, 0);
  assert.ok(reports.every(row => row.staticCheck.lint === 'completed' && row.staticCheck.errors === 0));
  assert.equal(result.releaseVerification.http.passed, 2);
  assert.equal(result.releaseVerification.browserSuite.passed, 1);
  assert.deepEqual(result.releaseVerification.browserSuite.viewports, ['desktop', 'mobile']);
  assert.match(result.delivery.manifest.batchHash, /^[a-f0-9]{64}$/u);
});

test('basic delivery stops at the first broken business assertion without repair or the next increment', async t => {
  const { result, calls, progress } = await fixture(t, { basic: true, repair: 'repeat', strict: true });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /independent test failed.*Response text differs/u);
  assert.deepEqual(progress.map(row => row.ok), [false]);
  assert.equal(calls.at(-1), 'slice_api_TASK-001');
  assert.equal(calls.some(p => p.startsWith('repair_')), false);
  assert.ok(!result.zipBytes);
});

test('scoped repair replays the same independent tests and commits only after fresh checks and review', async t => {
  const { result, calls, progress } = await fixture(t, { repair: 'fix', strict: false, browser: true });
  assert.ok(['completed', 'conditional_passed'].includes(result.status), JSON.stringify({ error: result.error, calls, failures: result.artifacts?.filter(a => a.name.startsWith('independent-')).map(a => JSON.parse(a.content).diagnosis) }));
  assert.deepEqual(progress.map(ev => ev.ok), [false, true, true, true]);
  assert.equal(calls.filter(p => p.startsWith('repair_slice_')).length, 1);
  assert.equal(calls.filter(p => p.startsWith('slice_api_TASK-001')).length, 1);
  assert.equal(calls.filter(p => p === 'slice_design_TASK-001').length, 1);
  assert.ok(calls.indexOf('review_seat_slice_TASK-001') > calls.indexOf('repair_slice_TASK-001_turn_1'));
  const checks = result.artifacts.filter(a => a.name.startsWith('independent-TASK-001-')).map(a => JSON.parse(a.content));
  assert.equal(checks.length, 2);
  assert.notEqual(checks[0].sourceHash, checks[1].sourceHash);
  assert.equal(checks[0].httpHash, checks[1].httpHash);
  assert.equal(checks[1].repair.path, 'src/app.mjs');
  assert.equal(result.releaseVerification.http.passed, 6);
});

test('a failed repair or strict first failure never repeats or advances to the next slice', async t => {
  for (const strict of [true, false]) {
    const { result, calls, progress } = await fixture(t, { repair: 'repeat', strict });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /independent test failed/u);
    assert.equal(calls.filter(p => p.startsWith('repair_slice_')).length, strict ? 0 : 1, JSON.stringify(calls));
    assert.equal(calls.filter(p => p.startsWith('slice_api_TASK-001')).length, 1);
    assert.ok(!calls.includes('slice_design_TASK-002'));
    assert.deepEqual(progress.map(ev => ev.ok), strict ? [false] : [false, false]);
  }
});

test('a missing positive case blocks the next planning batch before any code or QA audit', async t => {
  const { result, calls } = await fixture(t, { fault: 'design_review_matrix_TASK-001' });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /TASK-001 acceptance matrix.*positive/u);
  assert.equal(calls.at(-1), 'design_review_matrix_TASK-001');
});

test('strict meeting starts no further seats after an invalid response', async () => {
  const { runRequirementsMeeting } = await import('../lib/agentic/meeting.mjs');
  const calls = [];
  const llm = { stopOnFirstFailure: true, async chat({ purpose }) {
    calls.push(purpose);
    return { content: 'invalid JSON', finishReason: 'stop' };
  } };
  await assert.rejects(runRequirementsMeeting({ llm, requirements }), /JSON/iu);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^meeting_seat_/u);
});

test('normal mode amends a rejected detail once and cannot bypass a second independent rejection', async t => {
  const { result, calls, progress } = await fixture(t, { fault: 'slice_design_review_TASK-002', strict: false });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /wrong transition/u);
  assert.deepEqual(calls.slice(-4), ['slice_design_TASK-002', 'slice_design_review_TASK-002',
    'repair_design_TASK-002', 'slice_design_review_TASK-002']);
  assert.equal(calls.filter(p => p === 'repair_design_TASK-002').length, 1);
  assert.deepEqual(progress.map(row => row.taskId), ['TASK-001']);
});

test('a rejected second detail preserves the first checkpoint and never starts second Dev or API', async t => {
  const { result, calls, progress, snapshots } = await fixture(t, { fault: 'slice_design_review_TASK-002' });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /wrong transition/u);
  assert.equal(calls.at(-1), 'slice_design_review_TASK-002');
  assert.deepEqual(progress.map(row => row.taskId), ['TASK-001']);
  const checkpoint = snapshots.find(([stage, data]) => stage === 'coding' && data.greenfieldSnapshot.codingRecoveryState);
  assert.equal(checkpoint[1].greenfieldSnapshot.codingRecoveryState.sliceTests[0].review.verdict, 'pass');
});

test('an incomplete precommit code review cannot freeze the slice or advance to the next detail', async t => {
  const { result, calls, progress } = await fixture(t, { fault: 'review_seat_slice_TASK-001' });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /independent code review incomplete/u);
  assert.equal(calls.at(-1), 'review_seat_slice_TASK-001');
  assert.equal(progress.length, 0);
});

test('a prefix checkpoint resumes directly at the next design, but a changed specification cannot be reused', async t => {
  const first = await fixture(t, { fault: 'slice_design_review_TASK-002' });
  const checkpoint = first.snapshots.find(([stage, data]) => stage === 'coding' && data.greenfieldSnapshot.codingRecoveryState);
  assert.ok(checkpoint, first.result.error);
  const resume = checkpoint[1];
  const stale = structuredClone(resume);
  stale.greenfieldSnapshot.codingRecoveryState.sliceTests[0].design.rules[0] = 'Different behavior.';
  const rejected = await fixture(t, { resume: stale });
  assert.equal(rejected.result.status, 'failed');
  assert.match(rejected.result.error, /changed slice design/u);
  assert.deepEqual(rejected.calls, []);
  const continued = await fixture(t, { resume });
  assert.ok(['completed', 'conditional_passed'].includes(continued.result.status), continued.result.error);
  assert.equal(continued.calls[0], 'slice_design_TASK-002');
  assert.ok(!continued.calls.some(p => p.startsWith('coding_slice_TASK-001') || p.startsWith('slice_api_TASK-001')));
  assert.deepEqual(continued.progress.map(row => row.regressed.length), [3, 3]);
});

test('two business outcomes across three work items design just in time, re-review stale code and replay independently through ZIP verification', async t => {
  const { result, calls, progress } = await fixture(t, { browser: true });
  assert.ok(['completed', 'conditional_passed'].includes(result.status), JSON.stringify({ error: result.error, calls }));
  assert.deepEqual(calls.slice(0, 4), ['design_outline', 'design_review_matrix_TASK-001', 'design_review_matrix_TASK-003', 'design_review_gate']);
  assert.equal(result.taskPlan.source, 'compiled');
  assert.ok(!calls.some(call => call.startsWith('pm_task_plan') || call === 'design_review_test_plan_audit'));
  assert.ok(calls.indexOf('review_seat_slice_TASK-001') < calls.indexOf('slice_design_TASK-002'));
  assert.equal(calls.filter(purpose => purpose.startsWith('slice_browser_')).length, 3);
  assert.deepEqual(calls.slice(-4), ['independent_review_recheck-TASK-001', 'independent_review_recheck-TASK-002',
    'independent_review_FLOW-1', 'independent_review_FLOW-2']);
  assert.deepEqual(progress.map(row => [row.added.length, row.regressed.length]), [[3, 0], [1, 3], [5, 4]]);
  assert.equal(result.spec.apiContract.endpoints.length, 2);
  assert.equal(result.spec.sliceDesigns.length, 3);
  assert.equal(result.spec.sliceDesigns[1].parentHash, result.spec.sliceDesigns[0].digest);
  assert.equal(result.spec.sliceDesigns[2].parentHash, result.spec.sliceDesigns[1].digest);
  assert.equal(result.spec.outlineHash, result.outlineHash);
  assert.equal(result.releaseVerification.http.passed, 6);
  assert.equal(result.releaseVerification.browserSuite.passed, 3);
  assert.deepEqual(result.releaseVerification.browserSuite.batches.map(row => row.ids), [['TC-008'], ['TC-009'], ['TC-007']]);
  assert.deepEqual(result.releaseVerification.http.batches.map(row => row.ids.length), [3, 3]);
  assert.deepEqual(result.releaseVerification.browserSuite.viewports, ['desktop', 'mobile']);
  assert.match(result.delivery.manifest.batchHash, /^[a-f0-9]{64}$/u);
});

test('global ownership, frozen detail and separate audit must agree before Dev starts', async () => {
  const { normalizeOutline } = await import('../lib/agentic/slices/outline.mjs');
  const { detailInput, freezeDetail, composeSpec } = await import('../lib/agentic/slices/design.mjs');
  const specResult = normalizeOutline(outline, requirements);
  const ctx = { specResult, effectiveRequirements: requirements, testCases: [], runApiTest: true };
  const input = detailInput(ctx, { task: tasks[0], tasks, units: [] });
  const raw = detail(input), checked = audit(input);
  assert.deepEqual(input.ownedRoutes.map(op => op.path), ['/api/0']);
  assert.throws(() => normalizeOutline({ ...outline, apiIndex: [...outline.apiIndex, outline.apiIndex[0]] }, requirements), /duplicate route/u);
  assert.throws(() => normalizeOutline(outline, requirements + '\nREQ-003 Other'), /omitted original REQ-003/u);
  assert.throws(() => freezeDetail(input, { ...raw, operations: [] }, checked), /owned operations/u);
  const changed = structuredClone(raw);
  changed.operations[0].path = '/api/1';
  assert.throws(() => freezeDetail(input, changed, checked), /changes a route/u);
  const invalid = structuredClone(raw);
  invalid.operations[0].responses[0].mediaType = 'application/json';
  assert.throws(() => freezeDetail(input, invalid, checked), /mediaType/u);
  assert.throws(() => freezeDetail(input, raw, { ...checked, caseIds: [] }), /reviewed acceptance/u);
  assert.throws(() => freezeDetail(input, { ...raw, consumes: ['EP-002'] }, checked), /unfrozen/u);
  const design = freezeDetail(input, raw, checked);
  assert.throws(() => composeSpec(ctx, [{ design }]), /assembled API/u);
});

test('a journey waits for the final integration even if the UI landed earlier', async () => {
  const { sliceCases } = await import('../lib/agentic/acceptance/slice-cases.mjs');
  const [api, ui] = tasks;
  const later = { ...api, id: 'TASK-003' };
  const list = [api, ui, later];
  const journey = { layer: 'e2e', id: 'TC-011', journeyId: 'FLOW-1', reqIds: ['REQ-001', 'REQ-002'] };
  assert.ok(!sliceCases(list, [journey], ui, 'e2e').includes(journey));
  assert.deepEqual(sliceCases(list, [journey], later, 'e2e'), [journey]);
});

test('one reviewer per flow by default, existing whole-project and explicit panel reviews remain available', async () => {
  const { useReviewPanel } = await import('../lib/agentic/nodes/acceptance.mjs');
  const ctx = { specResult: { spec: { sliceOutline: {} } } };
  assert.equal(useReviewPanel(ctx), false);
  assert.equal(useReviewPanel({ ...ctx, parallelReviewSeats: true }), true);
  assert.equal(useReviewPanel({ specResult: { spec: {} } }), true);
  assert.equal(useReviewPanel({ parallelReviewSeats: false }), false);
});

test('a saved setup may use a prior approved operation but cannot invent a route or response', async () => {
  const { prepareSliceApi } = await import('../lib/agentic/acceptance/slice-cases.mjs');
  const endpoints = goals.map((title, index) => ({
    method: 'GET', path: '/api/' + index, requirementIds: [label(index)], responses: [{ status: 200, mediaType: 'text/plain' }],
  }));
  const ctx = {
    specResult: { spec: { sliceRules: ['Check text'], apiContract: { version: 1, endpoints: endpoints.slice(1) } } },
    frozenApiContract: { version: 1, endpoints },
  };
  const prepare = (route, status) => prepareSliceApi({
    ctx, task: tasks[1], files: [], cases: [{ id: 'TC-004', layer: 'api', reqIds: [label(1)] }],
    saved: { setup: [{ path: route, status, text: 'Open' }] },
    chat: async () => json({ cases: [{ id: 'TC-004', checks: [{ use: 'setup' }, { path: '/api/1', status: 200, text: 'Closed' }] }] }),
  });
  const frozen = await prepare('/api/0', 200);
  assert.equal(frozen.api[0].checks.length, 2);
  assert.equal(frozen.api[0].checks[0].mediaType, 'text/plain');
  await assert.rejects(prepare('/api/0', 400), /contradicts frozen status/u);
  await assert.rejects(prepare('/api/new', 200), /unapproved operation/u);
});

test('batch evidence refuses altered scripts, duplicated IDs and missing browser cases', async () => {
  const { canonicalScripts, checkedBatches } = await import('../lib/agentic/acceptance/batches.mjs');
  const plan = [{ taskId: 'one', api: [], browser: [{ ids: ['TC-007'], code: browserTestCode }] }];
  const scripts = canonicalScripts(plan);
  assert.equal(checkedBatches(plan, scripts).length, 1);
  assert.throws(() => checkedBatches(plan, { ...scripts, browserTestCode: '' }), /differs/u);
  assert.throws(() => checkedBatches([...plan, ...plan], canonicalScripts([...plan, ...plan])), /duplicate case/u);
  plan[0].browser[0].ids[0] = 'TC-008';
  assert.throws(() => checkedBatches(plan, scripts), /coverage differs/u);
});

test('strict run stops on a truncated receipt even when the returned JSON looks valid', async t => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'tf-truncated-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const calls = [];
  const result = await runAgenticDelivery({
    rootDir, requirements, enableRequirementsMeeting: false, complexityTrack: 'complex', stopOnFirstFailure: true,
    llmForRole: () => ({ async chat({ purpose }) {
      calls.push(purpose);
      return { ...json(outline), finishReason: 'length', receipt: { purpose, finishReason: 'length' } };
    } }),
  });
  assert.deepEqual(calls, ['design_outline']);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /finishReason=length/u);
  assert.equal(result.usage.calls, 1);
});

test('scoped repair keeps the original proof and rejects changed tests or a stale candidate', async () => {
  const { rememberSliceBaseline, bindSliceRepair, revisionEvidence } = await import('../lib/agentic/slices/rework.mjs');
  const files = [{ path: 'src/app.mjs', content: 'old code' }, { path: 'tests/1.test.mjs', content: 'original test' }];
  const entries = [{ taskId: 'TASK-001', sourceHash: 'v1', checkEvidence: { independent: { ok: true, unitHash: 'first' } } }];
  const ctx = {
    previousFiles: files, previousCommit: 'first', sliceTests: [{ sourceHash: 'v1' }],
    reworkFeedback: { affectedTaskIds: ['TASK-001'], affectedFiles: ['src/app.mjs'] },
  };
  rememberSliceBaseline(ctx, { sourceHash: 'v1', candidateCommit: 'first', files }, entries);
  const coding = { files: [{ ...files[0], content: 'fixed code' }, files[1]], sourceHash: 'v2', candidateCommit: 'second' };
  const altered = [coding.files[0], { ...files[1], content: 'new test' }];
  assert.throws(() => bindSliceRepair(ctx, { ...coding, files: altered }), /outside verified/u);
  bindSliceRepair(ctx, coding);
  assert.deepEqual(revisionEvidence(coding), entries);
  assert.equal(coding.sliceRevision.origin.sourceHash, 'v1');
  assert.equal(coding.sliceRevision.sourceHash, 'v2');
  assert.throws(() => revisionEvidence({ ...coding, files: altered }), /changed test/u);
  assert.throws(() => revisionEvidence({ ...coding, candidateCommit: 'first' }), /stale/u);
});
