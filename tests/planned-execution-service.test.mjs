import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { browserDeleteFailureMatches, createPlannedExecutionService, graphFailureDiagnosis, homepageStaticRouteHint, missingApprovedUpstreamArtifact, retryableInitialNavigation, serialRetryAncestors } from '../lib/planned-execution-service.mjs';
import { plannedFailureHelp } from '../lib/planned-failure-help.mjs';
import { browserScenarioChecks } from '../lib/browser-scenario-contract.mjs';
import { createVerificationPlanningService } from '../lib/verification-planning-service.mjs';
import { verificationModelPolicy } from '../lib/verification-model.mjs';
import { contentRevision, planningRevision } from '../lib/planning-review.mjs';
import { validateEngineeringPlan } from '../lib/engineering-plan.mjs';
import { engineeringTasks } from '../lib/engineering-planner.mjs';
import { openPlannedWorkerStore } from '../lib/planned-worker-store.mjs';
import { writeInterruptedWorkerFixture } from './fixtures/planned-worker-interruption.mjs';

// The core below is an inert accounting fixture. It starts no process or model,
// cannot obtain a real execution-result brand and never proves software accepted.
const ids = { projectId: 'project', runId: 'run' };
const config = { baseUrl: 'https://planned-service.synthetic.invalid/v1', model: 'synthetic-planned', apiKey: 'synthetic-private-planned-key' };

test('a retry can select a continuous single-run serial ancestor chain', () => {
  const tasks = [
    { id: 'first', status: 'completed', dependsOn: [], candidateCommit: 'a', record: { baseCommit: 'seed', versions: [{ sourceHash: 'first-source' }] } },
    { id: 'second', status: 'completed', dependsOn: ['first'], candidateCommit: 'b', record: { baseCommit: 'a', initialSource: { sourceHash: 'first-source' }, versions: [{ sourceHash: 'second-source' }] } },
    { id: 'integration', status: 'failed', dependsOn: ['second'], record: { baseCommit: 'b', initialSource: { sourceHash: 'second-source' } } },
  ];
  const batches = tasks.map(task => ({ taskIds: [task.id], baseCommit: task.record.baseCommit, candidateCommit: task.candidateCommit, status: task.status }));
  const graph = { tasks, batches, merges: [], integrationTaskId: 'integration' };
  assert.deepEqual(serialRetryAncestors(graph).map(task => task.id), ['first', 'second']);
  const mixed = structuredClone(graph);
  mixed.tasks[1].record.initialSource.sourceHash = 'other-source';
  assert.deepEqual(serialRetryAncestors(mixed), []);
  assert.deepEqual(serialRetryAncestors({ ...graph, merges: [{}] }), []);
  assert.deepEqual(serialRetryAncestors({ ...graph, batches: batches.slice(0, -1) }), []);
});

test('a missing final artifact is routed only to its unique approved upstream owner', () => {
  const filename = 'public/js/board.js', id = 'ARTIFACT_source-layout', candidateCommit = 'a'.repeat(40);
  const manifest = { manifestHash: 'b'.repeat(64), policyHash: 'c'.repeat(64), taskSetHash: 'd'.repeat(64),
    checks: [{ id }], steps: [{ id: 'source-layout', type: 'artifact', artifact: { kind: 'layout', paths: [filename] } }] };
  const task = { tasks: [{ id: 'board', writePaths: [filename], dependsOn: [] },
    { id: 'final', writePaths: ['README.md'], dependsOn: ['board'] }] };
  const binding = { ...ids, specRevision: 'spec', planRevision: 'plan', taskId: 'final', attemptId: 'attempt', candidateCommit,
    manifestHash: manifest.manifestHash, sourceHash: 'e'.repeat(64) };
  const observation = { id, stepId: 'source-layout', executed: true, passed: false, actual: JSON.stringify({ missingPaths: [filename] }) };
  const report = { status: 'failed', terminationConfirmed: true, sourceHash: binding.sourceHash, manifestHash: manifest.manifestHash,
    policyHash: manifest.policyHash, binding, checks: [observation] };
  const record = { ...binding, status: 'failed', terminationConfirmed: true,
    taskExecution: { integration: true, taskSetHash: manifest.taskSetHash, attemptId: 'attempt' },
    versions: [{ commit: candidateCommit, sourceHash: binding.sourceHash, selfCheck: report }] };
  const graph = { status: 'failed', terminationConfirmed: true, manifestHash: manifest.manifestHash, integrationTaskId: 'final',
    tasks: [{ id: 'board', status: 'completed' }, { id: 'final', status: 'failed', attemptId: 'attempt', candidateCommit, record }] };
  const detect = () => missingApprovedUpstreamArtifact(graph, { manifest, task });
  assert.deepEqual(detect(), { path: filename, taskId: 'board', integrationCandidateCommit: candidateCommit });
  task.tasks[1].writePaths.push(filename);
  assert.equal(detect(), null);
  task.tasks[1].writePaths.pop();
  task.tasks.push({ id: 'other', writePaths: [filename], dependsOn: [] });
  assert.equal(detect(), null);
  task.tasks.pop();
  observation.actual = JSON.stringify({ missingPaths: ['public/js/undeclared.js'] });
  assert.equal(detect(), null);
  observation.actual = JSON.stringify({ missingPaths: [filename] });
  observation.executed = false;
  assert.equal(detect(), null);
});

test('only a bound, unobserved first browser navigation with clean HTTP supports verbatim integration references', () => {
  const browser = definition().browser;
  const manifest = { manifestHash: 'f'.repeat(64), browser };
  const binding = { ...ids, specRevision: 'spec', planRevision: 'plan', taskId: 'integration', attemptId: 'attempt',
    candidateCommit: 'a'.repeat(40), sourceHash: 'e'.repeat(64), manifestHash: manifest.manifestHash,
    browserPolicyHash: 'b'.repeat(64), reviewPolicyHash: 'c'.repeat(64) };
  const cleanProcess = { status: 'stopped', stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true, exitCode: 0, signal: null };
  const { taskId, attemptId, candidateCommit, sourceHash, manifestHash, browserPolicyHash } = binding;
  const checks = browserScenarioChecks(browser).map(check => ({ ...check, passed: true }));
  const navigation = checks.find(check => check.id === 'BROWSER-DESKTOP-home');
  Object.assign(navigation, { passed: false, actual: JSON.stringify({ operation: 'goto', observed: null, currentGuardSatisfied: true, guardFailures: {} }) });
  Object.assign(checks.find(check => check.id === 'BROWSER-DESKTOP-list'), { passed: false, actual: '未执行，未获得通过结论' });
  const http = { status: 'passed', binding, sourceHash, terminationConfirmed: true, checks: [{ passed: true }] };
  const acceptance = { phase: 'testing', test: http, review: null, browser: { status: 'failed', binding, sourceHash, manifestHash,
    browserPolicyHash, terminationConfirmed: true, checks, browser: { closed: true, version: 'Edge' },
    processes: [cleanProcess, cleanProcess, { ...cleanProcess, kind: 'browser' }] } };
  const record = { ...binding, taskId, attemptId, candidateCommit, taskExecution: { integration: true },
    terminationConfirmed: true, versions: [{ commit: candidateCommit, sourceHash, selfCheck: http, acceptance }] };
  assert.equal(retryableInitialNavigation(record, manifest), true);
  assert.equal(retryableInitialNavigation({ ...record, candidateCommit: 'd'.repeat(40) }, manifest), false);
  http.checks[0].passed = false;
  assert.equal(retryableInitialNavigation(record, manifest), false);
  http.checks[0].passed = true;
  acceptance.review = { status: 'completed', openBlockingIssues: 1 };
  assert.equal(retryableInitialNavigation(record, manifest), false);
  acceptance.review = null;
  navigation.actual = JSON.stringify({ operation: 'goto', observed: null, currentGuardSatisfied: false, guardFailures: { page_error: 1 } });
  assert.equal(retryableInitialNavigation(record, manifest), false);
});

test('a failed isolated Node test surfaces its verified direct browser-only import', async () => {
  const testFile = { path: 'tests/app.test.mjs', content: "async function check() {\n  const board = await import('../public/scripts/board.js');\n}\n" };
  const sourceFile = { path: 'public/scripts/board.js', content: "document.addEventListener('DOMContentLoaded', () => {});" };
  const failure = { versions: [{ nodeTestDiagnostics: [{ diagnostics: [{ file: testFile.path, line: 2, reason: 'test_failed' }] }] }] };
  const diagnose = (testSource, moduleSource) => graphFailureDiagnosis(failure, null, async () => [testSource, moduleSource]);
  assert.match(await diagnose(testFile, sourceFile), /Node 中直接加载 public\/scripts\/board\.js，模块顶层访问 document/u);
  assert.doesNotMatch(await diagnose(testFile, { ...sourceFile, content: 'export function start() { document.body.click(); }' }), /模块顶层访问/u);
  assert.doesNotMatch(await diagnose({ ...testFile, content: testFile.content.replace('const board', '// const board') }, sourceFile), /模块顶层访问/u);
});

test('settled deletion routing needs a passed click and the unchanged count from the same viewport', () => {
  const contract = { beforeStepId: 'before', deleteStepId: 'click-delete', resultStepId: 'after',
    beforeCount: 3, afterCount: 2, itemTestId: 'task-card' };
  const state = { operation: 'count', testId: 'task-card', expected: 2, observed: { count: 3 },
    currentGuardSatisfied: true, guardFailures: {} };
  const checks = ['DESKTOP', 'MOBILE'].flatMap(view => [
    { id: `BROWSER-${view}-before`, passed: true },
    { id: `BROWSER-${view}-click-delete`, passed: true },
    { id: `BROWSER-${view}-after`, passed: false, expected: 2, actual: JSON.stringify(state) },
    { id: `BROWSER-${view}-GUARD`, passed: false, actual: '未执行，未获得通过结论' },
  ]);
  const check = rows => browserDeleteFailureMatches({ checks: rows }, contract);
  assert.equal(check(checks), true);
  const replace = (id, fields) => checks.map(row => row.id === id ? { ...row, ...fields } : row);
  assert.equal(check(replace('BROWSER-DESKTOP-click-delete', { passed: false })), false);
  assert.equal(check(replace('BROWSER-MOBILE-before', { passed: false })), false);
  assert.equal(check(replace('BROWSER-MOBILE-after', { expected: 1 })), false);
  assert.equal(check(replace('BROWSER-MOBILE-after', { actual: JSON.stringify({ ...state, observed: { count: 4 } }) })), false);
  assert.equal(check(replace('BROWSER-MOBILE-after', { actual: JSON.stringify({ ...state, guardFailures: { console: 1 } }) })), false);
  assert.equal(check(replace('BROWSER-MOBILE-GUARD', { actual: '有未预期的弹窗' })), false);
});

test('coding failure help preserves checked causes and missing receipts without provider content', () => {
  const call = { role: 'coding', dispatched: true, requestState: 'completed', receiptConfirmed: false };
  const record = { status: 'failed', errorCode: 'execution_failed', versions: [], modelCalls: [call] };
  assert.equal(plannedFailureHelp({ record }).detail, '编码请求已结束，未保存可用回执。');
  call.transportFailure = { code: 'model_http_error', httpStatus: 504, privateBody: 'provider raw response' };
  assert.equal(plannedFailureHelp({ record }).detail, '编码模型服务返回 HTTP 504。本次请求没有可用的编码回执。');
  call.transportFailure = { code: 'model_connection_error' };
  call.requestState = 'unknown';
  record.status = 'reconciliation_required';
  assert.match(plannedFailureHelp({ record }).detail, /连接或响应读取中断.*回执和用量仍待核对/u);
});

test('a rejected Review continuation reports the task and unsent model call', () => {
  const record = { status: 'failed', taskId: 'TASK-002', errorCode: 'review_continuation_conflict', versions: [], modelCalls: [] };
  const help = plannedFailureHelp({ record });
  assert.equal(help.title, '原审查候选无法直接续接');
  assert.match(help.detail, /TASK-002.*尚未发起模型调用/u);
  assert.equal(help.action, 'inspect');
});

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function until(read, label = '服务状态') { const end = Date.now() + 5000; for (;;) { const value = await read(); if (value) return value; assert.ok(Date.now() < end, `${label}超时`); await new Promise(done => setTimeout(done, 5)); } }
function definition() { return { version: 1, id: 'resources', name: '资源定义', sessions: [], steps: [{ id: 'read', type: 'request', requirementIds: ['R1'], dependsOn: [], request: { id: 'get', method: 'GET', path: '/resources', assertions: [{ id: 'ok', op: 'status', value: 200 }] } }], browser: { version: 1, sessions: ['visitor'], steps: [{ id: 'home', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' }, { id: 'list', session: 'visitor', requirementIds: ['R1'], op: 'visible', testId: 'resources', value: true }] } }; }
function planning(dependencyExecution = false, taskCount = 2) {
  const source = { filename: 'requirements.md', content: '用户读取资源列表。' };
  const spec = { title: '资源系统', summary: source.content, goals: ['读取资源'], roles: [], constraints: [], assumptions: [], questions: [], acceptanceScenarios: ['返回资源'], stack: { frontend: 'HTML/CSS/JavaScript', backend: 'Node.js', storage: 'SQLite' }, requirements: [{ id: 'R1', title: '读取', description: source.content, sourceQuote: source.content, acceptance: ['返回列表'] }] };
  const base = { id: 'implement', title: '实现资源', description: '实现读取', requirementIds: ['R1'], dependsOn: [], writePaths: ['src/app.mjs'], inputs: ['规格'], outputs: ['读取接口'], acceptance: ['可读'] };
  const tasks = [base];
  if (dependencyExecution) {
    for (let index = 1; index < taskCount - 1; index++) tasks.push({ ...base, id: `module-${index}`, title: `实现模块 ${index}`,
      dependsOn: [tasks.at(-1).id], writePaths: [`src/module-${index}.mjs`] });
    tasks.push({ ...base, id: 'integrate', title: '集成资源', dependsOn: [tasks.at(-1).id], writePaths: ['docs/README.md'] });
  }
  const specRevision = contentRevision(spec), engineeringPlan = validateEngineeringPlan({ spec, binding: { ...ids, specRevision }, proposal: { version: 1, title: '资源工程', summary: '读取接口', entities: [], routes: [{ id: 'resources', method: 'GET', path: '/resources', roles: [], request: '无正文', response: '资源列表', errors: [], requirementIds: ['R1'] }], views: [{ id: 'home', path: '/', title: '资源', requirementIds: ['R1'], selectors: [{ testId: 'resources', role: 'list' }] }], tasks } });
  const run = { id: ids.runId, projectId: ids.projectId, workflowVersion: 2, sourceSnapshot: source, sourceRevision: contentRevision(source), sourceGeneration: 0, status: 'succeeded', stages: [], spec, specRevision, specQuestions: [], engineeringPlan, tasks: engineeringTasks(engineeringPlan), artifacts: [{ name: 'architecture.md', content: '读取资源' }], review: { passed: true, issues: [] }, approvals: { spec: { revision: specRevision } } };
  if (dependencyExecution) run.dependencyExecution = true;
  run.planRevision = planningRevision(run); run.approvals.plan = { revision: run.planRevision, specRevision };
  return { project: { id: ids.projectId, source, currentSourceRevision: run.sourceRevision, sourceGeneration: 0 }, run };
}
async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'planned-service-test-')), data = planning(options.dependencyExecution, options.taskCount);
  const ledger = [], contexts = [], coreBudgets = [], coreDiagnostics = [], providerSettings = [], services = [], releases = [], checkpoint = deferred(); let service, verification, row, mode = options.mode ?? 'known', coreCalls = 0, modeCancelled = false;
  const query = sql => { const db = new DatabaseSync(path.join(directory, 'planned', 'planned.sqlite'), { readOnly: true }); try { return db.prepare(sql).all(); } finally { db.close(); } };
  const seedLegacyBudget = () => {
    const db = new DatabaseSync(path.join(directory, 'planned', 'planned.sqlite'));
    try {
      const row = db.prepare('SELECT budget FROM budgets').get();
      const legacy = JSON.stringify({ ...JSON.parse(row.budget), maxAttempts: 3, totalModelCalls: 18 });
      db.prepare('UPDATE budgets SET budget=? WHERE project_id=? AND run_id=?').run(legacy, ids.projectId, ids.runId);
      return legacy;
    } finally { db.close(); }
  };
  const verifyReservation = () => { const [budget] = query('SELECT * FROM budgets'); assert.equal(budget.reserved_calls, data.run.dependencyExecution ? options.expectedGraphReservation ?? 12 : 6); assert.equal(budget.attempts, coreCalls + 1); ledger.push('reserved-before-core'); };
  async function openVerification() {
    verification = await createVerificationPlanningService({ rootDir: path.join(directory, 'verification'), getPlanning: () => data, getPlanningSync: () => data, config, timeoutMs: 2000, cleanupMs: 30,
      dependencies: { createModel: () => async input => { const proposal = definition(), usage = { inputTokens: 1, outputTokens: 1 }; await input.onReceipt({ model: config.model, finishReason: 'stop', usage, content: JSON.stringify(proposal) }); return { proposal, usage, model: config.model, policyHash: verificationModelPolicy.hash, coverage: 'structural_only' }; } } });
    services.push(verification);
  }
  async function open(extra = {}) {
    service = await createPlannedExecutionService({ rootDir: path.join(directory, 'planned'), verificationService: verification, getPlanningSync: () => data,
      withCheckpoint: async (_id, work) => { if (options.holdCheckpoint) await checkpoint.promise; return work(); }, config, executable: process.execPath,
      dependencies: { ...(options.loadBrowserDriver ? { loadBrowserDriver: options.loadBrowserDriver } : {}), createProvider: value => { providerSettings.push(structuredClone(value.config)); verifyReservation(); return async () => assert.fail('inert core must not call a real provider'); }, createReviewer: () => async () => assert.fail('inert core must not call a real reviewer'),
        startExecution: input => {
          contexts.push(structuredClone(input.task));
          coreDiagnostics.push(structuredClone(input.retryDiagnostics));
          coreBudgets.push({ maxCalls: input.maxCalls, maxReviewCalls: input.maxReviewCalls, maxConcurrency: input.maxConcurrency });
          verifyReservation(); coreCalls++;
          const callEntries = [{ role: 'coding', kind: 'model', dispatched: true }, { role: 'review', kind: 'model', dispatched: true,
            candidateCommit: options.versions?.at(0)?.commit, reviewRejection: options.reviewRejection }];
          const owned = { id: randomUUID(), ...input.binding, status: mode === 'fake-accepted' ? 'accepted' : 'failed', terminationConfirmed: true, totalModelCalls: 2,
            modelCalls: callEntries.map((item, index) => ({ ...item, ...options.receipts?.[index], receiptPath: path.join(directory, 'private-receipt.json') })),
            versions: structuredClone(options.versions ?? []), usage: options.usage ?? { inputTokens: null, outputTokens: null }, workspace: path.join(directory, 'private-workspace'), reportPath: path.join(directory, 'private-report.json'), error: 'synthetic inert failure',
            ...(options.graphResults ? { profileId: 'planned-task-run-v1', manifestHash: input.manifest.manifestHash,
              tasks: structuredClone(options.graphResults[coreCalls - 1] ?? []) } : {}) };
          const gate = deferred(); releases.push(() => gate.resolve({ ...owned, status: modeCancelled ? 'stopped' : owned.status }));
          const result = mode === 'foreign' ? { ...owned, id: 'foreign-core', terminationConfirmed: false }
            : mode === 'malformed' ? null
            : mode === 'bad-role' ? { ...owned, modelCalls: [{ role: 'free', kind: 'model' }, { role: 'review', kind: 'model' }] }
            : mode === 'negative-calls' ? { ...owned, totalModelCalls: -1 }
            : mode === 'missing-calls' ? { ...owned, totalModelCalls: undefined, modelCalls: undefined }
            : mode === 'mismatch-calls' ? { ...owned, totalModelCalls: 0 }
            : mode === 'unknown' ? { ...owned, status: 'reconciliation_required', terminationConfirmed: false } : owned;
          return { id: owned.id, snapshot: () => structuredClone(owned), cancel: () => { modeCancelled = true; if (mode === 'held') gate.resolve({ ...owned, status: 'stopped' }); }, done: ['held', 'uncooperative'].includes(mode) ? gate.promise : Promise.resolve(result) };
        } }, ...extra });
    services.push(service); return service;
  }
  t.after(async () => {
    checkpoint.resolve(); for (const release of releases) release();
    for (const item of services.reverse()) await item.shutdown();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('planned-service-test-')); await rm(directory, { recursive: true, force: true });
  });
  await openVerification();
  const candidate = (await verification.propose({ ...ids, contractRevision: (await verification.list(ids)).capabilities.contractRevision })).proposal;
  row = await until(async () => (await verification.list(ids)).proposals.find(item => item.id === candidate.id && item.status === 'draft'));
  if (options.approved !== false) row = (await verification.approve({ ...ids, proposalId: row.id, revision: row.revision, feedback: '认可结构定义，不代表执行验收' })).proposal;
  await open(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs });
  return { directory, data, ledger, contexts, coreBudgets, coreDiagnostics, providerSettings, query, seedLegacyBudget, checkpoint, get service() { return service; }, get verification() { return verification; }, get row() { return row; }, coreCalls: () => coreCalls,
    release: () => { for (const release of releases) release(); }, mode: value => { mode = value; }, open,
    async reopen(extra = {}, both = false) { await service.shutdown(); if (both) { await verification.shutdown(); await openVerification(); } return open(extra); },
    async input(extra = {}) { return { ...ids, proposalId: row.id, revision: row.revision, contractRevision: (await service.list(ids)).capabilities.contractRevision, ...extra }; },
    async finished() { return until(async () => { const state = await service.list(ids); return state.executions.findLast(item => ['failed', 'accepted', 'stopped', 'reconciliation_required'].includes(item.status)) && state; }); },
  };
}

test('restart reconciles an exited registered worker across the approval, dispatch and budget stores once', async t => {
  const f = await fixture(t, { dependencyExecution: true, taskCount: 2 });
  const { revision } = f.row;
  const gate = deferred(), holdDispatch = { dependencies: {}, withCheckpoint: async (_id, work) => { await gate.promise; return work(); } };
  await f.reopen(holdDispatch);
  const { execution: { id } } = await f.service.start(await f.input({ revision }));
  const grant = f.verification.workerExecution({ ...ids, proposalId: f.row.id, revision, executionId: id, jobId: id });
  await f.service.shutdown();
  const store = openPlannedWorkerStore({ rootDir: path.join(f.directory, 'planned', 'workers') });
  try {
    const { snapshot, grantHash } = await writeInterruptedWorkerFixture({ store, manifest: grant.manifest, task: grant.task, binding: grant.manifest.binding,
      jobId: id, executionId: id, proposalId: grant.proposalId, revision, ...Object.fromEntries(['contextHash', 'engineeringHash', 'sourceRevision', 'sourceGeneration'].map(k => [k,grant.binding[k]])) });
    const db = new DatabaseSync(path.join(f.directory, 'planned', 'planned.sqlite'));
    try {
      db.prepare("UPDATE worker_outbox SET phase='dispatched', grant_hash=? WHERE execution_id=?").run(grantHash,id);
      db.prepare("UPDATE executions SET status='reconciliation_required',binding=?,record=? WHERE id=?").run(JSON.stringify(grant.binding),JSON.stringify(snapshot),id);
    } finally { db.close(); }
    for (let restart = 0; restart < 2; restart++) {
      await f.reopen(holdDispatch, true);
      const row = await until(async () => (await f.service.list(ids)).executions.find(e => e.id === id && !e.active && e.recovery));
      assert.equal(row.status,'failed'); assert.equal(row.accepted,false); assert.equal(row.totalModelCalls,2);
      assert.deepEqual(row.usage,{inputTokens:null,outputTokens:null});
      assert.deepEqual(row.recovery,{kind:'verified_local_interruption',unknownCallIds:['unconfirmed']});
      assert.deepEqual(f.query('SELECT used_calls,reserved_calls,attempts FROM budgets').map(v=>({...v})),[{used_calls:2,reserved_calls:0,attempts:1}]);
      assert.deepEqual(f.query('SELECT phase,settled FROM worker_outbox').map(v=>({...v})),[{phase:'interruption_settled',settled:1}]);
      const verificationDb = new DatabaseSync(path.join(f.directory, 'verification', 'verification.sqlite'), { readOnly: true });
      try {
        assert.equal(verificationDb.prepare('SELECT active FROM proposals WHERE id=?').get(grant.proposalId).active, 0);
        assert.equal(verificationDb.prepare('SELECT phase FROM worker_executions WHERE job_id=?').get(id).phase, 'completed');
      } finally { verificationDb.close(); }
      assert.equal(f.coreCalls(),0);
    }
  } finally { store.close(); }
});

test('combined status reads one approval per definition, compares every stored binding and rechecks on the next read', async t => {
  const f = await fixture(t);
  const { execution: first } = await f.service.start(await f.input());
  await f.finished();
  const { execution: second } = await f.service.start(await f.input());
  await until(async () => (await f.service.list(ids)).executions.every(row => !row.active));
  const original = f.verification;
  let lists = 0, frozenChecks = 0, revoked = false;
  await f.reopen({ verificationService: { ...original,
    list(value) { lists++; return original.list(value); },
    assertFrozenExecution(value) {
      frozenChecks++;
      if (revoked) throw new Error('simulated approval revocation');
      return original.assertFrozenExecution(value);
    },
  } });
  const db = new DatabaseSync(path.join(f.directory, 'planned', 'planned.sqlite'));
  try { db.prepare("UPDATE executions SET binding=json_set(binding,'$.specRevision',?) WHERE id=?").run('0'.repeat(64), first.id); }
  finally { db.close(); }
  lists = 0; frozenChecks = 0;
  const [verification, development] = await f.service.readAutomaticStatus(ids);
  assert.equal(verification.status, 'fulfilled');
  assert.equal(development.status, 'fulfilled');
  assert.deepEqual(development.value.executions.map(row => [row.id, row.current]), [[first.id, false], [second.id, true]]);
  assert.equal(lists, 1);
  assert.equal(frozenChecks, 1);
  revoked = true;
  const fresh = await f.service.list(ids);
  assert.ok(fresh.executions.every(row => !row.current));
  assert.equal(lists, 2);
  assert.equal(frozenChecks, 2);
});

test('missing Playwright dependency is rejected before coding, reservation or execution', async t => {
  const f = await fixture(t, { loadBrowserDriver: async () => { throw new Error('loader diagnostic must stay private'); } });
  await assert.rejects(f.service.start(await f.input()), error => error.code === 'browser_dependency_unavailable'
    && error.status === 409 && error.message.includes('npm ci') && !error.message.includes('loader diagnostic'));
  assert.equal(f.coreCalls(), 0);
  assert.deepEqual(f.query('SELECT * FROM budgets'), []);
  assert.deepEqual(f.query('SELECT * FROM executions'), []);
  assert.deepEqual(f.providerSettings, []);
});

test('missing, relative and stale MXC configurations stay blocked before coding or reservation', async t => {
  const f = await fixture(t, { loadBrowserDriver: async () => assert.fail('invalid setup must be checked before loading the browser driver') });
  for (const [executable, expected] of [
    ['', /请配置 EXECUTION_SANDBOX_EXE/u],
    ['stale-mxc.exe', /EXECUTION_SANDBOX_EXE 必须.*绝对路径/u],
    [path.join(f.directory, 'private-machine-path.exe'), /EXECUTION_SANDBOX_EXE 指向.*不可用/u],
    [f.directory, /EXECUTION_SANDBOX_EXE 指向.*不可用/u],
  ]) {
    await f.reopen({ executable });
    const { capabilities, executions } = await f.service.list(ids);
    assert.equal(capabilities.canStart, false);
    assert.match(capabilities.reason, expected);
    assert.equal(f.service.preparationIssue(), capabilities.reason);
    assert.doesNotMatch(capabilities.reason, /private-machine-path|planned-service-test-/u);
    await assert.rejects(f.service.start(await f.input()), { status: 409, code: 'not_ready', message: capabilities.reason });
    assert.deepEqual(executions, []);
    assert.deepEqual(f.query('SELECT * FROM budgets'), []);
    assert.deepEqual(f.query('SELECT * FROM executions'), []);
  }
  assert.equal(f.coreCalls(), 0);
  assert.deepEqual(f.providerSettings, []);
});

test('native admission receives each confirmed requirement body and acceptance, beyond the plan summary', async t => {
  const f = await fixture(t); await f.service.start(await f.input()); await f.finished();
  assert.equal(f.contexts.length, 1);
  assert.deepEqual(f.contexts[0].requirements, f.data.run.spec.requirements.map(r => ({ id: r.id, text: `${r.title}\n${r.description}\n${r.acceptance.join('\n')}` })));
  assert.ok(f.contexts[0].requirements[0].text.includes('返回列表'));
  assert.deepEqual(f.contexts[0].engineeringContract.routes, f.data.run.engineeringPlan.proposal.routes);
});

test('explicit graph execution receives the trusted plan only after approval of both classes of checks for every task', async t => {
  const f = await fixture(t, { dependencyExecution: true, approved: false });
  const { id: proposalId, revision, proposal, actions, notice } = f.row;
  assert.equal(f.row.approved, false);
  assert.equal(actions.canApprove, true);
  assert.equal(actions.canRevise, true);
  assert.match(notice, /尚未执行测试/u);
  assert.deepEqual(proposal.taskScopes, f.data.run.tasks.map(task => ({ taskId: task.id, httpStepIds: ['read'], browserStepIds: ['list'] })));
  const before = (await f.service.list(ids)).capabilities;
  assert.equal(before.canStart, false);
  assert.deepEqual(before.supportedProposalIds, []);
  const approval = { ...ids, proposalId, revision, feedback: '核对联合验收定义' };
  for (const modality of ['httpStepIds', 'browserStepIds']) {
    const incomplete = structuredClone(proposal);
    incomplete.taskScopes[0][modality] = [];
    await assert.rejects(f.verification.revise({ ...approval, proposal: incomplete }), { code: 'invalid_proposal' });
  }
  await assert.rejects(f.service.start(await f.input()), { code: 'dependency_execution_definition_required' });
  assert.deepEqual(f.query('SELECT * FROM budgets'), []);
  assert.deepEqual(f.query('SELECT * FROM executions'), []);
  assert.deepEqual(f.providerSettings, []);

  const approved = (await f.verification.approve(approval)).proposal;
  assert.equal(approved.revision, revision);
  const after = (await f.service.list(ids)).capabilities;
  assert.equal(after.canStart, true);
  assert.deepEqual(after.supportedProposalIds, [proposalId]);
  assert.equal(after.budget.attemptModelCalls, 12);
  await f.service.start(await f.input({ revision: approved.revision }));
  await f.finished();
  assert.equal(f.contexts[0].dependencyExecution, true);
  assert.deepEqual(f.contexts[0].tasks.map(task => [task.id, task.dependsOn]), [['implement', []], ['integrate', ['implement']]]);
  assert.equal(f.coreCalls(), 1);
});

test('task graph quotes preserve the 48-call ceiling and dispatch a twenty-task plan', async t => {
  for (const [taskCount, perRole, total] of [[8, 3, 48], [9, 2, 36], [12, 2, 48], [13, 1, 26], [20, 1, 40], [21, 0, 0]]) {
    await t.test(taskCount + ' tasks', async child => {
      const f = await fixture(child, { dependencyExecution: true, taskCount, expectedGraphReservation: total });
      assert.equal(f.row.proposal.taskScopes.length, taskCount);
      const capabilities = (await f.service.list(ids)).capabilities, input = await f.input();
      if (!perRole) {
        assert.equal(capabilities.canStart, false);
        assert.match(capabilities.reason, /2 至 20 项任务/u);
        await assert.rejects(f.service.start(input), { code: 'unsupported_task_graph' });
        assert.equal(f.coreCalls(), 0);
        assert.deepEqual(f.query('SELECT * FROM budgets'), []);
        assert.deepEqual(f.query('SELECT * FROM executions'), []);
        return;
      }
      assert.equal(capabilities.canStart, true);
      assert.equal(capabilities.budget.taskLimit, taskCount);
      assert.equal(capabilities.budget.attemptModelCalls, total);
      assert.equal(capabilities.budget.maxCalls, perRole);
      assert.equal(capabilities.budget.maxReviewCalls, perRole);
      assert.equal(capabilities.budget.maxConcurrency, 2);
      assert.deepEqual(f.query('SELECT * FROM budgets'), []);
      if (taskCount === 20) {
        await f.service.start(input); await f.finished();
        assert.equal(f.contexts[0].tasks.length, 20);
        assert.deepEqual(f.coreBudgets, [{ maxCalls: 1, maxReviewCalls: 1, maxConcurrency: 2 }]);
        const [ledger] = f.query('SELECT * FROM budgets');
        assert.equal(ledger.attempts, 1);
        assert.equal(ledger.reserved_calls, 0);
        assert.equal(ledger.used_calls, 2);
        assert.equal(JSON.parse(ledger.budget).attemptModelCalls, 40);
      }
    });
  }
});

test('homepage exit diagnosis matches a literal root dispatch with its imported static table', () => {
  const app = { path: 'src/app.mjs', content: "import { page } from './static.mjs';\nif (path === '/' && method === 'GET') {\n return await page('landing.html');\n}" };
  const helper = { path: 'src/static.mjs', content: "const pages = {\n '/landing.html': 'internal page text'\n};\nexport function page(key) { return pages[key] ?? null; }" };
  const file = { path: 'public/landing.html', content: 'private user data' };
  const hint = homepageStaticRouteHint([app, helper, file]);
  assert.match(hint, /page\('landing\.html'\).*src\/static\.mjs.*'\/landing\.html'/u);
  assert.doesNotMatch(hint, /internal page text|private user data/u);
  assert.equal(homepageStaticRouteHint([{ ...app, content: app.content.replace("'GET'", "'POST'") }, helper, file]), '');
  assert.equal(homepageStaticRouteHint([app, { ...helper, content: helper.content.replace('const pages = {', "const pages = {\n'landing.html': 'also available',") }, file]), '');
  assert.equal(homepageStaticRouteHint([{ ...app, content: app.content.replace('page(\'landing.html\')', "page('/landing.html')") }, helper, file]), '');
  assert.equal(homepageStaticRouteHint([app, { ...helper, path: 'src/other.mjs' }, file]), '');
  assert.equal(homepageStaticRouteHint([app, helper]), '');
});

test('same-plan retries take per-task failure diagnostics from settled attempts and discard a task’s superseded failures', async t => {
  const complete = id => ({ id, status: 'completed' });
  const failed = (id, version) => ({ id, status: 'failed', record: { taskId: id, candidateCommit: '9'.repeat(40), versions: [version] } });
  const browser = failed('implement', { acceptance: { browser: { checks: [{
    id: 'BROWSER-DESKTOP-read', passed: false,
    actual: JSON.stringify({ operation: 'containsItem', testId: 'resources', expected: 'Known item', observed: { itemCount: 0, targetCount: 1, text: 'PRIVATE DOM TEXT' } }),
  }, {
    id: 'BROWSER-MOBILE-edit', passed: false,
    actual: JSON.stringify({ operation: 'click', testId: 'edit-resource', observed: { itemCount: 1, itemVisible: true, controlCount: 1, text: 'PRIVATE DOM TEXT' } }),
  }] } } });
  const commit = '1'.repeat(40);
  const review = failed('module-1', { commit, acceptance: { review: { status: 'completed', openBlockingIssues: 1, binding: { candidateCommit: commit } },
    issues: [{ severity: 'blocking', status: 'open', message: 'Deleting the item must request confirmation first.' }] } });
  const integration = failed('integrate', { selfCheck: { checks: [{ id: 'SYS_START', passed: false, actual: 'The app did not start.' }] } });
  const f = await fixture(t, { dependencyExecution: true, taskCount: 3, expectedGraphReservation: 18,
    graphResults: [[complete('implement'), review], [browser], [complete('implement'), complete('module-1'), integration]] });

  const start = async (retryOf, count, repairAdvice) => {
    const input = await f.input();
    const { execution } = await f.service.start(input, retryOf ? { retryOf, repairAdvice } : {});
    await until(() => f.query("SELECT id FROM executions WHERE status='failed'").length === count);
    return execution.id;
  };
  const first = await start(null, 1);
  const before = f.query('SELECT attempts,reserved_calls FROM budgets');
  const preview = await f.service.inspectRetryEvidence({ ...ids, executionId: first });
  assert.equal(preview.executionId, first);
  assert.deepEqual(preview.integrationReviewBlockers, []);
  assert.ok(preview.tasks.every(item => item.fileCount === 0 && !Object.hasOwn(item, 'files') && !Object.hasOwn(item, 'message')));
  assert.deepEqual(f.query('SELECT attempts,reserved_calls FROM budgets'), before);
  assert.equal(f.coreCalls(), 1);
  const updatedAt = new Date().toISOString();
  f.data.run.automaticDelivery = { status: 'failed', executionId: first, updatedAt };
  const repairAdvice = { taskId: 'module-1', candidateCommit: '9'.repeat(40), message: '核对取消操作后是否仍保留原条目。' };
  const scope = { ...ids, executionId: first, proposalId: f.row.id, revision: f.row.revision,
    manifestHash: preview.manifestHash, planRevision: f.data.run.planRevision, updatedAt, repairAdvice };
  for (const invalid of [{ ...repairAdvice, command: 'run' }, { ...repairAdvice, message: 'x'.repeat(361) },
    { ...repairAdvice, message: 'line\nbreak' }]) assert.throws(() => f.service.prepareTaskRepairAdvice({ ...scope, repairAdvice: invalid }), { code: 'invalid_task_advice' });
  for (const invalid of [{ ...repairAdvice, candidateCommit: '2'.repeat(40) }, { ...repairAdvice, taskId: 'implement' },
    { ...repairAdvice, reviewIssueId: 'ISSUE-' + 'a'.repeat(20), reviewCandidateCommit: commit }]) {
    assert.throws(() => f.service.prepareTaskRepairAdvice({ ...scope, repairAdvice: invalid }), { code: 'stale_task_advice' });
  }
  assert.throws(() => f.service.prepareTaskRepairAdvice({ ...scope, repairAdvice: { ...repairAdvice, message: config.apiKey } }), { code: 'credential_input' });
  assert.throws(() => f.service.prepareTaskRepairAdvice({ ...scope, updatedAt: '2020-01-01T00:00:00.000Z' }), { code: 'stale_task_advice' });
  assert.throws(() => f.service.prepareTaskRepairAdvice({ ...scope, manifestHash: '0'.repeat(64) }), { code: 'stale_task_advice' });
  assert.deepEqual(f.query('SELECT attempts,reserved_calls FROM budgets'), before);
  const bound = f.service.prepareTaskRepairAdvice(scope);
  const second = await start(first, 2, bound);
  await assert.rejects(f.service.inspectRetryEvidence({ ...ids, executionId: first }), { code: 'stale_development_retry' });
  assert.deepEqual(f.coreDiagnostics[1].map(item => item.taskId), ['module-1']);
  assert.match(f.coreDiagnostics[1][0].message, /Deleting the item must request confirmation first/u);
  assert.deepEqual(f.coreDiagnostics[1][0].repairAdvice, bound);
  await assert.rejects(f.service.start(await f.input(), { retryOf: first }), { code: 'stale_development_retry' });
  const third = await start(second, 3);
  const current = f.coreDiagnostics[2];
  assert.deepEqual(current.map(item => item.taskId), ['implement', 'module-1']);
  assert.match(current[0].message, /BROWSER-DESKTOP-read.*"itemCount":0.*"targetCount":1/u);
  assert.match(current[0].message, /BROWSER-MOBILE-edit.*"controlCount":1/u);
  assert.doesNotMatch(current[0].message, /PRIVATE DOM TEXT/u);
  await start(third, 4);
  assert.deepEqual(f.coreDiagnostics[3].map(item => item.taskId), ['integrate']);
  assert.match(f.coreDiagnostics[3][0].message, /SYS_START.*The app did not start/u);
  assert.deepEqual(f.coreBudgets, Array.from({ length: 4 }, () => ({ maxCalls: 3, maxReviewCalls: 3, maxConcurrency: 2 })));
});

test('a retry awaiting browser preflight cannot reserve after another same-plan attempt has settled', async t => {
  const preflightEntered = deferred(), releasePreflight = deferred();
  let holdPreflight = false;
  const f = await fixture(t, { dependencyExecution: true, expectedGraphReservation: 12, graphResults: [],
    loadBrowserDriver: async () => {
      if (holdPreflight) { holdPreflight = false; preflightEntered.resolve(); await releasePreflight.promise; }
      return { chromium: { launchServer() {}, connect() {} } };
    } });
  const waitForFailure = id => until(async () => (await f.service.list(ids)).executions.find(row => row.id === id && row.status === 'failed'));
  const first = (await f.service.start(await f.input())).execution;
  await waitForFailure(first.id);
  const payload = await f.input();
  holdPreflight = true;
  const delayed = f.service.start(payload, { retryOf: first.id });
  await Promise.race([preflightEntered.promise, delayed.then(() => assert.fail('the delayed retry must await browser preflight'))]);
  try {
    const intervening = (await f.service.start(payload, { retryOf: first.id })).execution;
    await waitForFailure(intervening.id);
  } finally { releasePreflight.resolve(); }

  await assert.rejects(delayed, { code: 'stale_development_retry' });
  assert.equal(f.coreCalls(), 2);
  assert.equal(f.query('SELECT id FROM executions').length, 2);
  assert.deepEqual(f.query('SELECT reserved_calls,used_calls FROM budgets').map(row => ({ ...row })), [{ reserved_calls: 0, used_calls: 4 }]);
});

test('a newly approved explicit graph can replace an older run budget scope without rewriting history or dropping costs', async t => {
  const f = await fixture(t, { expectedGraphReservation: 40 });
  const previousInput = await f.input();
  await f.service.start(previousInput);
  await f.finished();
  const [before] = f.query('SELECT * FROM budgets');
  const [priorExecution] = f.query('SELECT id,budget FROM executions');
  assert.equal(before.attempts, 1);
  assert.equal(before.used_calls, 2);
  assert.equal(before.reserved_calls, 0);
  assert.equal(JSON.parse(before.budget).taskLimit, undefined);
  Object.assign(f.data, planning(true, 20));
  const fresh = await f.verification.list(ids);
  assert.equal(fresh.proposals[0].current, false);
  const proposal = { ...definition(), taskScopes: f.data.run.tasks.map(task => ({ taskId: task.id, httpStepIds: ['read'], browserStepIds: ['list'] })) };
  const imported = (await f.verification.importDefinition({ ...ids, contractRevision: fresh.capabilities.contractRevision, proposal, feedback: '人工核对每任务定义' })).proposal;
  const { id: proposalId, revision } = imported;
  const pending = await f.input({ proposalId, revision });
  await assert.rejects(f.service.start(pending), { code: 'dependency_execution_definition_required' });
  await f.verification.approve({ ...ids, proposalId, revision, feedback: '批准当前分组定义' });
  const current = await f.input({ proposalId, revision });
  assert.notEqual(current.contractRevision, previousInput.contractRevision);
  assert.deepEqual(f.query('SELECT * FROM budgets'), [before]);
  await assert.rejects(f.service.start({ ...current, contractRevision: previousInput.contractRevision }), { code: 'contract_changed' });
  assert.deepEqual(f.query('SELECT * FROM budgets'), [before]);
  await f.service.start(current);
  await until(async () => f.query('SELECT * FROM executions').filter(row => row.status === 'failed').length === 2);
  const [after] = f.query('SELECT * FROM budgets');
  assert.equal(after.attempts, 2);
  assert.equal(after.used_calls, 4);
  assert.equal(after.reserved_calls, 0);
  const graphBudget = JSON.parse(after.budget);
  assert.equal(graphBudget.taskLimit, 20);
  assert.equal(graphBudget.maxCalls, 1);
  assert.equal(graphBudget.maxReviewCalls, 1);
  assert.equal(graphBudget.attemptModelCalls, 40);
  assert.equal(JSON.parse(after.budget).dependencyPlanRevision, f.data.run.planRevision);
  assert.deepEqual(f.query(`SELECT id,budget FROM executions WHERE id='${priorExecution.id}'`), [priorExecution]);
});

test('service freezes absent model controls, binds explicit changes in contract and keeps prior budget charges', async t => {
  const saved = { LLM_THINKING: process.env.LLM_THINKING, LLM_JSON_MODE: process.env.LLM_JSON_MODE };
  try {
    delete process.env.LLM_THINKING; delete process.env.LLM_JSON_MODE;
    const f = await fixture(t), original = (await f.service.list(ids)).capabilities.contractRevision;
    process.env.LLM_THINKING = 'enabled'; process.env.LLM_JSON_MODE = '0';
    await f.service.start(await f.input()); await f.finished();
    assert.equal(Object.hasOwn(f.providerSettings[0], 'thinking'), true); assert.equal(f.providerSettings[0].thinking, undefined);
    assert.equal(Object.hasOwn(f.providerSettings[0], 'jsonMode'), true); assert.equal(f.providerSettings[0].jsonMode, undefined);
    const before = f.query('SELECT * FROM budgets'); assert.equal(before[0].attempts, 1); assert.equal(before[0].used_calls, 2); assert.equal(before[0].reserved_calls, 0);
    await f.reopen({ config: { ...config, thinking: 'disabled', jsonMode: false } });
    const changed = (await f.service.list(ids)).capabilities.contractRevision; assert.notEqual(changed, original);
    assert.deepEqual(f.query('SELECT * FROM budgets'), before);
    await assert.rejects(f.service.start(await f.input({ contractRevision: original })), error => error.code === 'contract_changed');
    assert.deepEqual(f.query('SELECT * FROM budgets'), before);
    await f.reopen({ config: { ...config, thinking: 'disabled', jsonMode: true } });
    assert.notEqual((await f.service.list(ids)).capabilities.contractRevision, changed); assert.deepEqual(f.query('SELECT * FROM budgets'), before);
    await f.reopen({ config: { ...config, jsonMode: 'invalid' } });
    assert.equal((await f.service.list(ids)).capabilities.canStart, false); assert.deepEqual(f.query('SELECT * FROM budgets'), before);
  } finally { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
});

test('before any native core admission the run budget and six-call reservation are durable', async t => {
  const f = await fixture(t); const before = await f.service.list(ids);
  assert.deepEqual(before.capabilities.budget, { maxCalls: 3, maxReviewCalls: 3, timeoutMs: 3_600_000, unlimited: true,
    maxAttempts: null, remainingAttempts: null, totalModelCalls: null, remainingModelCalls: null });
  await f.service.start(await f.input()); const state = await f.finished();
  assert.equal(f.coreCalls(), 1); assert.equal(f.ledger.length, 2);
  assert.equal(state.executions[0].status, 'failed'); assert.equal(state.capabilities.budget.remainingModelCalls, null);
  const [budget] = f.query('SELECT * FROM budgets'); assert.equal(budget.used_calls, 2); assert.equal(budget.reserved_calls, 0);
  const json = JSON.stringify(state); for (const privateValue of [f.directory, config.apiKey, 'receiptPath', 'private-workspace', 'private-receipt']) assert.equal(json.includes(privateValue), false);
});

for (const fault of ['before-authorization', 'dispatch-intent', 'existing-worker-job', 'active-verification', 'missing-worker-store', 'ledger-disagrees',
  'bound-before-grant', 'bound-after-approval-release']) {
  test(`default Worker restart reconciles a reserved attempt without redispatch: ${fault}`, async t => {
    const f = await fixture(t), gate = deferred();
    t.after(() => gate.resolve());
    await f.service.start(await f.input());
    await f.finished();
    const previous = f.query('SELECT id,status,record FROM executions');
    assert.equal(f.coreCalls(), 1);
    const holdDispatch = { dependencies: {}, withCheckpoint: async (_id, work) => { await gate.promise; return work(); } };
    await f.reopen(holdDispatch);
    const { execution } = await f.service.start(await f.input());
    const { id } = execution, workerDatabase = path.join(f.directory, 'planned', 'workers', 'workers.sqlite');
    assert.equal(execution.executionEngine, 'persistent_worker');
    assert.equal(execution.status, 'reserved');
    assert.deepEqual(f.query('SELECT job_id,phase,grant_hash,settled FROM worker_outbox').map(row => ({ ...row })), [{ job_id: id, phase: 'reserved', grant_hash: null, settled: 0 }]);
    const ledger = () => f.query('SELECT attempts,used_calls,reserved_calls FROM budgets').map(row => ({ ...row }));
    assert.deepEqual(ledger(), [{ attempts: 2, used_calls: 2, reserved_calls: 6 }]);
    const bound = fault.startsWith('bound-');
    const workerInput = { ...ids, proposalId: f.row.id, revision: f.row.revision, executionId: id, jobId: id };
    let binding;
    if (fault === 'active-verification' || bound) {
      const grant = f.verification.workerExecution(workerInput);
      assert.equal(grant.assertCurrent(), true);
      binding = grant.binding;
    }
    await f.service.shutdown();
    if (fault === 'missing-worker-store') await rename(workerDatabase, `${workerDatabase}.saved`);
    if (['dispatch-intent', 'ledger-disagrees'].includes(fault)) {
      const db = new DatabaseSync(path.join(f.directory, 'planned', 'planned.sqlite'));
      try {
        if (fault === 'dispatch-intent') db.prepare("UPDATE worker_outbox SET phase='dispatch_intent',grant_hash=? WHERE execution_id=?").run('a'.repeat(64), id);
        else db.prepare('UPDATE budgets SET reserved_calls=7').run();
      } finally { db.close(); }
    }
    if (fault === 'existing-worker-job') {
      const db = new DatabaseSync(workerDatabase);
      try {
        db.prepare("INSERT INTO jobs(id,execution_id,project_id,grant_hash,authorization,issuer,status,active,dispatch_hash,event_hash,deadline,max_calls,created_at) VALUES(?,?,?,?,?,?,'authorized',1,?,?,?,?,?)")
          .run(id, id, ids.projectId, 'a'.repeat(64), '{}', 'fixture', 'b'.repeat(64), '0'.repeat(64), Date.now() + 2000, 6, new Date().toISOString());
      } finally { db.close(); }
    }
    if (bound) {
      const db = new DatabaseSync(path.join(f.directory, 'planned', 'planned.sqlite'));
      try {
        db.prepare("UPDATE executions SET status='preparing',binding=? WHERE id=?").run(JSON.stringify(binding), id);
        if (fault === 'bound-after-approval-release') {
          db.prepare("UPDATE worker_outbox SET phase='settling_before_dispatch' WHERE execution_id=?").run(id);
          const store = openPlannedWorkerStore({ rootDir: path.dirname(workerDatabase), create: false });
          try {
            assert.equal(await f.verification.cancelReservedWorkerExecution(workerInput, { store, assertReserved() {
              assert.equal(db.prepare('SELECT phase FROM worker_outbox WHERE execution_id=?').get(id).phase, 'settling_before_dispatch');
              return true;
            } }), true);
          } finally { store.close(); }
        }
      } finally { db.close(); }
    }
    await f.reopen(holdDispatch, true);
    const expected = bound ? 'failed' : fault === 'before-authorization' ? 'stopped' : 'reconciliation_required';
    const read = () => f.service.list(ids);
    const checked = await until(async () => (await read()).executions.find(item => item.id === id && ['failed', 'stopped', 'reconciliation_required'].includes(item.status)), '复开后的派发状态');
    const settled = bound || fault === 'before-authorization';
    assert.equal(checked.status, expected);
    assert.equal(checked.active, !settled);
    assert.equal(checked.accepted, false);
    assert.equal(checked.actions.canDownload, false);
    assert.deepEqual(checked.usage, settled ? { inputTokens: 0, outputTokens: 0 } : { inputTokens: null, outputTokens: null });
    assert.equal(checked.totalModelCalls, settled ? 0 : null);
    if (bound) {
      assert.equal(checked.current, true);
      assert.deepEqual(checked.recovery, { kind: 'verified_preparation_failure', unknownCallIds: [] });
      assert.equal(checked.workflow.errorCode, 'worker_preparation_failed');
      const db = new DatabaseSync(path.join(f.directory, 'verification', 'verification.sqlite'), { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT phase FROM worker_executions WHERE job_id=?').get(id).phase, 'cancelled');
        assert.equal(db.prepare('SELECT active FROM proposals WHERE id=?').get(f.row.id).active, 0);
      } finally { db.close(); }
    }
    assert.equal((await read()).capabilities.canStart, settled);
    assert.deepEqual(f.query('SELECT id,status,record FROM executions WHERE id NOT IN (SELECT execution_id FROM worker_outbox)'), previous);
    const budget = [{ attempts: 2, used_calls: 2, reserved_calls: settled ? 0 : fault === 'ledger-disagrees' ? 7 : 6 }];
    assert.deepEqual(ledger(), budget);
    const [outbox] = f.query('SELECT * FROM worker_outbox');
    assert.equal(outbox.phase, settled ? 'stopped_before_dispatch' : fault === 'dispatch-intent' ? 'dispatch_intent' : 'reserved');
    assert.equal(outbox.settled, settled ? 1 : 0);

    await f.reopen(holdDispatch, true);
    assert.equal((await read()).executions.length, 2);
    assert.deepEqual(ledger(), budget);
    if (fault === 'missing-worker-store') await assert.rejects(stat(workerDatabase), { code: 'ENOENT' });
    else {
      const db = new DatabaseSync(workerDatabase, { readOnly: true });
      try { assert.equal(db.prepare('SELECT count(*) count FROM jobs').get().count, fault === 'existing-worker-job' ? 1 : 0); }
      finally { db.close(); }
    }
    assert.equal(f.coreCalls(), 1);
  });
}

test('单价变更使旧确认失效，已执行报价及历史未知金额在重开后保持', async t => {
  const usage = { inputTokens: 1_000_000, outputTokens: 100_000 };
  const f = await fixture(t, { usage: { inputTokens: 2_000_000, outputTokens: 200_000 }, receipts: [
    { model: config.model, usage, receiptConfirmed: true }, { model: 'review-price-fixture', usage, receiptConfirmed: true },
  ] });
  await f.service.start(await f.input());
  const first = (await f.finished()).executions[0];
  assert.equal(first.costEstimate.known, false);
  let codingRate = 2;
  const getConfig = () => ({ ...config, pricing: { currency: 'USD', inputPerMillion: codingRate, outputPerMillion: 3 } });
  const getReviewConfig = () => ({ ...config, model: 'review-price-fixture', pricing: { currency: 'USD', inputPerMillion: 4, outputPerMillion: 7 } });
  await f.reopen({ getConfig, getReviewConfig });
  const oldInput = await f.input();
  codingRate = 5;
  await assert.rejects(f.service.start(oldInput), error => error.code === 'contract_changed');
  const { execution: second } = await f.service.start(await f.input());
  assert.equal(second.modelPrices.coding.inputPerMillion, 5);
  codingRate = 8;
  await until(async () => (await f.service.list(ids)).executions.every(row => !row.active));
  await f.reopen({ getConfig, getReviewConfig });
  const state = await f.service.list(ids), priced = state.executions.find(row => row.id === second.id);
  assert.equal(state.capabilities.modelPrices.coding.inputPerMillion, 8);
  assert.deepEqual(state.executions.find(row => row.id === first.id).costEstimate, first.costEstimate);
  assert.equal(priced.costEstimate.known, true);
  assert.equal(priced.costEstimate.amount, 10);
  assert.equal(priced.totalModelCalls, 2);
  assert.deepEqual(priced.usage, { inputTokens: 2_000_000, outputTokens: 200_000 });
  assert.equal(Object.hasOwn(f.providerSettings.at(-1), 'pricing'), false);
});

test('a new attempt on an existing approved plan gets one hour without changing previous deadlines or usage', async t => {
  const f = await fixture(t, { timeoutMs: 600_000 });
  const before = await f.input();
  const { execution: old } = await f.service.start(before);
  await f.finished();
  assert.equal(old.budget.timeoutMs, 600_000);

  await f.reopen();
  await assert.rejects(f.service.start(before), error => error.code === 'contract_changed');
  const { execution: next } = await f.service.start(await f.input());
  assert.equal(next.budget.timeoutMs, 3_600_000);
  const result = await until(async () => {
    const state = await f.service.list(ids);
    return state.executions.every(row => !row.active) && state;
  });
  assert.equal(result.executions.find(row => row.id === old.id).budget.timeoutMs, 600_000);
  assert.equal(result.executions.find(row => row.id === next.id).budget.timeoutMs, 3_600_000);
  const [ledger] = f.query('SELECT budget, attempts, used_calls, reserved_calls FROM budgets');
  assert.equal(JSON.parse(ledger.budget).timeoutMs, 600_000);
  assert.equal(ledger.attempts, 2);
  assert.equal(ledger.used_calls, 4);
  assert.equal(ledger.reserved_calls, 0);
});

test('unapproved, obsolete, foreign or malformed definition requests do not consume attempts', async t => {
  const f = await fixture(t, { approved: false }); await assert.rejects(f.service.start(await f.input()), error => error.status === 409);
  assert.deepEqual(f.query('SELECT * FROM budgets'), []); assert.equal(f.coreCalls(), 0);
  await f.verification.approve({ ...ids, proposalId: f.row.id, revision: f.row.revision, feedback: '现在认可当前定义' });
  for (const change of [{ proposalId: 'foreign' }, { revision: '0'.repeat(64) }, { projectId: 'foreign' }, { runId: 'foreign' }, { contractRevision: '0'.repeat(64) }, { budget: 999 }, { workspace: 'private' }]) await assert.rejects(f.service.start(await f.input(change)));
  assert.deepEqual(f.query('SELECT * FROM budgets'), []); assert.equal(f.coreCalls(), 0);
  f.data.run.sourceSuperseded = true; await assert.rejects(f.service.start(await f.input()), error => error.status === 409);
  assert.deepEqual(f.query('SELECT * FROM budgets'), []);
});

for (const mode of ['foreign', 'malformed', 'bad-role', 'negative-calls', 'missing-calls', 'mismatch-calls', 'unknown']) test(`unattributable or unknown core result keeps the original reservation: ${mode}`, async t => {
  const f = await fixture(t, { mode }); await f.service.start(await f.input()); const state = await f.finished();
  assert.equal(state.executions[0].status, 'reconciliation_required'); assert.equal(state.executions[0].active, true); assert.equal(state.capabilities.canStart, false);
  const [budget] = f.query('SELECT * FROM budgets'); assert.equal(budget.reserved_calls, 6); assert.equal(budget.used_calls, 0); assert.equal(state.capabilities.budget.remainingModelCalls, null);
  await assert.rejects(f.service.cancel({ ...ids, executionId: state.executions[0].id }), error => error.status === 409);
  await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => assert.fail('unknown cannot release project checkpoint')), error => error.status === 409);
  await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => assert.fail('unknown core cannot release source/delete checkpoint')));
  await f.reopen({}, true); const reopened = await f.service.list(ids);
  assert.equal(reopened.executions[0].active, true); assert.equal(reopened.executions[0].status, 'reconciliation_required'); assert.equal(reopened.capabilities.canStart, false);
  assert.deepEqual(f.query('SELECT * FROM budgets'), [budget]);
});

test('duplicate starts and current project checkpoint cannot pass an in-flight core', async t => {
  const f = await fixture(t, { mode: 'held' }); const started = await f.service.start(await f.input()); await until(() => f.coreCalls() === 1);
  await assert.rejects(f.service.start(await f.input()));
  await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => assert.fail('source/delete cannot pass the active core')));
  const cancelled = await f.service.cancel({ ...ids, executionId: started.execution.id }); assert.equal(cancelled.execution.status, 'cancel_requested');
  const state = await f.finished(); assert.equal(state.executions[0].status, 'stopped'); assert.equal(state.executions[0].active, false);
  assert.equal(await f.service.withProjectCheckpoint(ids.projectId, () => 'known stopped'), 'known stopped');
});

test('a restarted legacy plan can exceed both old caps while attempt reservations and usage remain exact', async t => {
  const f = await fixture(t); let legacy;
  for (let attempt = 1; attempt <= 11; attempt++) {
    await f.service.start(await f.input()); await until(() => f.query('SELECT * FROM executions WHERE active=1').length === 0);
    if (attempt === 1) legacy = f.seedLegacyBudget();
    if (attempt === 3 || attempt === 9) await f.reopen();
  }
  const state = await f.service.list(ids);
  assert.equal(state.capabilities.canStart, true); assert.equal(state.capabilities.budget.unlimited, true);
  assert.equal(state.capabilities.budget.remainingAttempts, null); assert.equal(state.capabilities.budget.remainingModelCalls, null);
  assert.equal(f.coreCalls(), 11); assert.equal(state.executions.length, 11);
  const [ledger] = f.query('SELECT * FROM budgets');
  assert.equal(ledger.attempts, 11); assert.equal(ledger.used_calls, 22); assert.equal(ledger.reserved_calls, 0);
  assert.equal(ledger.budget, legacy);
});

test('endpoint changes invalidate the paid admission contract without publishing endpoint or credential text', async t => {
  const f = await fixture(t); const old = await f.input();
  await f.reopen({ config: { ...config, baseUrl: 'https://different.synthetic.invalid/v1' } });
  const current = await f.service.list(ids); assert.notEqual(current.capabilities.contractRevision, old.contractRevision);
  assert.equal(JSON.stringify(current).includes('different.synthetic.invalid'), false);
  await assert.rejects(f.service.start(old), error => error.code === 'contract_changed'); assert.deepEqual(f.query('SELECT * FROM budgets'), []);
});

test('fake accepted inert result cannot authorize source download or regain the native core brand', async t => {
  const f = await fixture(t, { mode: 'fake-accepted' }); const started = await f.service.start(await f.input()), state = await f.finished();
  assert.equal(state.executions[0].status, 'failed'); assert.equal(state.executions[0].actions.canDownload, false);
  await assert.rejects(f.service.download({ ...ids, executionId: started.execution.id }), error => error.code === 'not_accepted');
});

test('review history preserves original findings and same-ID resolutions across service restart', async t => {
  const original = { id: 'ISSUE-fifo', file: 'src/app.mjs', line: 3, severity: 'blocking', status: 'open',
    message: '跳过队首使后到候补先占位', evidence: 'return requested;', originCommit: '1'.repeat(40) };
  const versions = [
    { attempt: 1, commit: '1'.repeat(40), sourceHash: 'a'.repeat(64), acceptance: { issues: [original], errors: [],
      review: { status: 'completed', summary: '队首规则缺失', resolutions: [], receiptPath: '/private/receipt' } } },
    { attempt: 2, commit: '2'.repeat(40), sourceHash: 'b'.repeat(64), acceptance: { errors: [],
      issues: [{ ...original, status: 'resolved', checkedCommit: '2'.repeat(40), resolution: '先选择 sequence 最小的候补' }],
      review: { status: 'completed', summary: '复核关闭', resolutions: [{ id: original.id, status: 'resolved', reason: '队首先行' }] } } },
    { attempt: 3, commit: '3'.repeat(40), sourceHash: 'c'.repeat(64), acceptance: { issues: [], errors: [{ role: 'review', code: 'invalid_model_response' }],
      review: { status: 'error', error: '审查意见重复', diagnostic: { version: 1, reason: 'duplicate_issue', field: 'issues[1]' } } } },
  ];
  const rejection = { version: 1, reason: 'duplicate_issue', field: 'issues[1]' };
  const f = await fixture(t, { versions, reviewRejection: { ...rejection, receiptPath: '/private/rejected-receipt' } });
  await f.service.start(await f.input());
  const state = await f.finished(), row = state.executions[0], history = row.reviewHistory;
  assert.equal(history.length, 3);
  assert.equal(history[0].issues[0].status, 'open');
  assert.equal(history[1].issues[0].id, history[0].issues[0].id);
  assert.equal(history[1].issues[0].status, 'resolved');
  assert.equal(history[0].candidateCommit, versions[0].commit);
  assert.equal(history[1].sourceHash, versions[1].sourceHash);
  assert.equal(history[2].diagnostic.reason, 'duplicate_issue');
  assert.deepEqual(row.modelCalls[1].reviewRejection, rejection);
  assert.equal(row.modelCalls[1].candidateCommit, versions[0].commit);
  assert.equal(JSON.stringify(row.modelCalls).includes('/private/rejected-receipt'), false);
  assert.equal(JSON.stringify(history).includes('/private/receipt'), false);
  assert.equal(row.accepted, false);
  assert.equal(row.actions.canDownload, false);
  await f.reopen();
  assert.deepEqual((await f.service.list(ids)).executions[0].reviewHistory, history);
});

test('shutdown during uncooperative core preserves unknown ownership and reservation; late completion cannot unlock it', async t => {
  const f = await fixture(t, { mode: 'uncooperative' }); await f.service.start(await f.input()); await until(() => f.coreCalls() === 1);
  await f.service.shutdown(); const before = f.query('SELECT * FROM executions'); assert.equal(before[0].status, 'reconciliation_required'); assert.equal(before[0].active, 1);
  f.release(); await new Promise(resolve => setTimeout(resolve, 20)); assert.deepEqual(f.query('SELECT * FROM executions'), before);
  await f.reopen({}, true); const state = await f.service.list(ids); assert.equal(state.executions[0].status, 'reconciliation_required'); assert.equal(state.capabilities.canStart, false);
  assert.equal(f.query('SELECT * FROM budgets')[0].reserved_calls, 6);
});

test('cancellation while waiting for the common checkpoint performs no coding and releases only its reservation', async t => {
  const f = await fixture(t, { holdCheckpoint: true }); const started = await f.service.start(await f.input());
  assert.equal(f.coreCalls(), 0); assert.equal(f.query('SELECT * FROM budgets')[0].reserved_calls, 6);
  assert.equal((await f.service.cancel({ ...ids, executionId: started.execution.id })).execution.status, 'cancel_requested');
  f.checkpoint.resolve(); const done = await f.finished(); assert.equal(done.executions[0].status, 'stopped'); assert.equal(f.coreCalls(), 0);
  const [budget] = f.query('SELECT * FROM budgets'); assert.equal(budget.used_calls, 0); assert.equal(budget.reserved_calls, 0);
  assert.equal(await f.service.withProjectCheckpoint(ids.projectId, () => 'idle'), 'idle');
});

test('duplicate execution/owner and foreign execution identity cannot reuse the same activity slot', async t => {
  const f = await fixture(t, { mode: 'held' }); const started = await f.service.start(await f.input());
  await until(() => f.coreCalls() === 1);
  await assert.rejects(f.service.start(await f.input()), error => error.status === 409);
  await assert.rejects(f.open(), error => error.code === 'service_owned');
  for (const action of ['cancel', 'download']) await assert.rejects(f.service[action]({ ...ids, projectId: 'foreign', executionId: started.execution.id }), error => error.status === 404);
  assert.equal(f.query('SELECT * FROM budgets')[0].attempts, 1);
  await f.service.cancel({ ...ids, executionId: started.execution.id }); await f.finished();
});
