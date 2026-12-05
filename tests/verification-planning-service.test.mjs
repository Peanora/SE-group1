import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createVerificationPlanningService, DEPENDENCY_SCOPE_COVERAGE_ERROR, inspectVerificationPlanning, verificationPlanningPolicy } from '../lib/verification-planning-service.mjs';
import { strictHttpTool, strictHttpWire } from '../lib/strict-http-wire.mjs';
import { createVerificationModel, verificationModelPolicy } from '../lib/verification-model.mjs';
import { createVerificationRepairRoutingModel } from '../lib/verification-model-repair-routing.mjs';
import { canonicalJSON, compileManifest, compileTaskManifest, inspectVerificationProposal, verificationPolicyHash } from '../lib/verification-contract.mjs';
import { normalizeBrowserScenario } from '../lib/browser-scenario-contract.mjs';
import { decodeBehaviorReferencePatch } from '../lib/verification-behavior-patch.mjs';
import { contentRevision, planningRevision } from '../lib/planning-review.mjs';
import { validateEngineeringPlan } from '../lib/engineering-plan.mjs';
import { engineeringTasks } from '../lib/engineering-planner.mjs';
import { createVerificationRecovery, suggestVerificationDraft } from '../lib/verification-recovery.mjs';
import { createApprovedWorkerJob, workerHash, workerModelConfigRevision } from '../lib/planned-worker-contract.mjs';
import { openPlannedWorkerStore } from '../lib/planned-worker-store.mjs';

const config = { baseUrl: 'https://synthetic.invalid/v1', model: 'independent-tests', apiKey: 'only-a-fake-local-credential' };
const ids = { projectId: 'project', runId: 'run' };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function planning(projectId = ids.projectId, runId = ids.runId, requirementCount = 1) {
  const source = { filename: 'requirements.md', content: '读取资源' };
  const spec = { title: '资源服务', summary: '确认资源接口', goals: ['读取资源'], roles: [], constraints: ['只使用已确认API'], acceptanceScenarios: ['正常读取返回200'], assumptions: [], questions: [],
    stack: { frontend: '原生 HTML/CSS/JavaScript', backend: 'Node.js', storage: 'SQLite' },
    requirements: [{ id: 'R1', title: '读取', description: '读取资源', acceptance: ['返回资源集合'], sourceQuote: '读取资源' }] };
  for (let i = 2; i <= requirementCount; i++) spec.requirements.push({ ...spec.requirements[0], id: `R${i}`, title: `读取 ${i}` });
  const requirementIds = spec.requirements.map(item => item.id);
  const specRevision = contentRevision(spec);
  const engineeringPlan = validateEngineeringPlan({ spec, binding: { projectId, runId, specRevision }, proposal: { version: 1, title: '资源工程', summary: '已确认接口与任务', entities: [],
    routes: [{ id: 'READ', method: 'GET', path: '/resources', roles: [], request: '无请求正文', response: '200资源集合', errors: [], requirementIds }],
    views: [{ id: 'HOME', path: '/', title: '资源', requirementIds, selectors: [{ testId: 'resources', role: 'list' }] }],
    tasks: [{ id: 'DEV', title: '读取资源接口', description: '实现已确认资源API', requirementIds, dependsOn: [], writePaths: ['src/app.mjs'], inputs: ['规格与工程接口'], outputs: ['接口与页面'], acceptance: ['正确返回集合'] }] } });
  const run = { id: runId, projectId, workflowVersion: 2, sourceSnapshot: source, sourceRevision: contentRevision(source), sourceGeneration: 0, sourceSuperseded: false,
    spec, specRevision, specQuestions: [], engineeringPlan, tasks: engineeringTasks(engineeringPlan), artifacts: [{ name: 'architecture.md', content: '已确认资源架构' }],
    review: { passed: true, issues: [] }, stages: [], status: 'succeeded', approvals: { spec: { revision: specRevision } } };
  run.planRevision = planningRevision(run); run.approvals.plan = { revision: run.planRevision, specRevision };
  return { project: { id: projectId, source, currentSourceRevision: run.sourceRevision, sourceGeneration: 0 }, run };
}
function proposal(name = '资源HTTP测试') { return { version: 1, id: 'resource-http', name, sessions: [], steps: [
  { id: 'read', type: 'request', dependsOn: [], requirementIds: ['R1'], request: { id: 'get', method: 'GET', path: '/resources', assertions: [{ id: 'read_status', op: 'status', value: 200 }] } },
] }; }

test('verification admission retains the approved architecture binding with large meeting exports', () => {
  const data = planning();
  const baseline = inspectVerificationPlanning(data, ids.projectId, ids.runId);
  data.run.artifacts.unshift({ name: 'spec-meeting.json', content: '评审回执'.repeat(200000) });
  assert.deepEqual(inspectVerificationPlanning(data, ids.projectId, ids.runId), baseline);

  const architecture = data.run.artifacts.find(artifact => artifact.name === 'architecture.md');
  architecture.content += '未批准变更';
  assert.throws(() => inspectVerificationPlanning(data, ids.projectId, ids.runId), { code: 'approval_required' });
  let accessed = false;
  Object.defineProperty(architecture, 'content', { enumerable: true, get() { accessed = true; return '未授权读取'; } });
  assert.throws(() => inspectVerificationPlanning(data, ids.projectId, ids.runId), { code: 'invalid_input' });
  assert.equal(accessed, false);
});

function shortDependencyPlan() {
  const data = planning(), { run } = data;
  const draft = structuredClone(run.engineeringPlan.proposal);
  const [base] = draft.tasks;
  base.writePaths.push('public/index.html');
  draft.tasks.push({ ...base, id: 'FINAL', title: '集成确认与说明', dependsOn: [base.id], writePaths: ['README.md'] });
  run.engineeringPlan = validateEngineeringPlan({ proposal: draft, spec: run.spec, binding: { ...ids, specRevision: run.specRevision } });
  run.tasks = engineeringTasks(run.engineeringPlan);
  run.dependencyExecution = true;
  run.planRevision = planningRevision(run);
  run.approvals.plan.revision = run.planRevision;
  return data;
}

function dependencyJointDraft(propertyCount = 3) {
  const draft = proposal();
  draft.steps[0].request.assertions.push(
    { id: 'no_result', op: 'jsonEquals', path: '$.ok', value: false },
    { id: 'error', op: 'jsonEquals', path: '$.error', value: '当前不可读取' },
    { id: 'operation', op: 'jsonEquals', path: '$.operation', value: 'read' },
    { id: 'exact_keys', op: 'jsonLength', path: '$', value: propertyCount },
  );
  draft.browser = { version: 1, sessions: ['operator'], steps: [
    { id: 'open', op: 'goto', path: '/', session: 'operator', requirementIds: ['R1'] },
    { id: 'notice', op: 'text', testId: 'resources', value: '当前不可读取', session: 'operator', requirementIds: ['R1'] },
  ] };
  return draft;
}

test('short dependency joint model compiles task scopes and exact object evidence before approval', async t => {
  const data = shortDependencyPlan(), body = dependencyJointDraft();
  // Provider guesses the wrong scope. Only the platform compiles ownership.
  body.taskScopes = [{ taskId: 'NOT_APPROVED', httpStepIds: ['fabricated'], browserStepIds: ['fabricated'] }];
  let sent = 0;
  const f = await fixture(t, { getPlanning: () => data,
    dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async (_url, request) => {
      sent++;
      assert.match(JSON.parse(request.body).messages[0].content, /不提交 taskScopes/u);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(body) } }],
        usage: { prompt_tokens: 7, completion_tokens: 11 } });
    } }) } });
  const draft = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(draft.generationStage, undefined);
  assert.equal(draft.approved, false);
  assert.equal(draft.actions.canApprove, true);
  assert.deepEqual(draft.proposal.taskScopes.map(scope => scope.taskId), ['DEV', 'FINAL']);
  assert.deepEqual(draft.proposal.browser.steps, body.browser.steps);
  assert.deepEqual(draft.proposal.steps[0].request.assertions.at(-1),
    { id: 'exact_keys', op: 'jsonEquals', path: '$', value: { ok: false, error: '当前不可读取', operation: 'read' } });
  assert.deepEqual(draft.assertionCorrections, [{ stepId: 'read', requestId: 'get', assertionId: 'exact_keys' }]);
  assert.deepEqual(JSON.parse(JSON.parse(await readFile(path.join(f.rootDir, 'receipts', `${draft.id}.json`), 'utf8')).content), body);
  assert.equal((await f.service.approve(edit(draft))).proposal.approved, true);
  assert.equal(sent, 1);
});

test('joint model rejects an impossible object assertion when exact fields do not prove its expected count', async t => {
  const data = shortDependencyPlan(), body = dependencyJointDraft(4);
  const f = await fixture(t, { getPlanning: () => data, dependencies: { createModel: fakeModel(async input => {
    await input.onReceipt(receipt(body)); return result(body);
  }) } });
  const failed = await wait(f.service, (await propose(f.service)).id, row => ['draft', 'failed'].includes(row?.status));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'invalid_model_response');
  assert.equal(failed.receiptState, 'saved');
  assert.equal(failed.actions.canApprove, false);
  assert.equal(failed.compilationFailure.assertionId, 'exact_keys');
  assert.match(failed.compilationFailure.message, /未精确确定整个对象/u);
});

test('dependency joint receipts without direct browser proof are blocked with exact task and requirement IDs', async t => {
  const data = shortDependencyPlan(), body = proposal();
  body.steps[0].request.assertions.push({ id: 'array_count', op: 'jsonLength', path: '$', value: 1 },
    { id: 'first_value', op: 'jsonEquals', path: '$[0]', value: '资源' });
  const requests = [];
  const f = await fixture(t, { getPlanning: () => data, dependencies: { createModel: fakeModel(async input => {
    requests.push(input);
    const reply = requests.length === 1 ? body : { ...body, browser: dependencyJointDraft().browser };
    await input.onReceipt(receipt(reply)); return result(reply);
  }) } });
  const failed = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(failed.actions.canApprove, false);
  assert.equal(failed.compilationFailure.kind, 'task_scope');
  assert.deepEqual(failed.compilationFailure.missing, [
    { taskId: 'DEV', requirementId: 'R1', modality: 'browser' },
    { taskId: 'FINAL', requirementId: 'R1', modality: 'browser' },
  ]);
  const repaired = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.match(requests[1].retryFeedback, /DEV \/ R1 \/ browser/u);
  assert.equal(repaired.actions.canApprove, true);
  assert.equal(repaired.assertionCorrections, undefined);
  assert.deepEqual(repaired.proposal.steps, body.steps);
});

test('saved complete joint model draft is compiled in place from its original receipt and replays once', async t => {
  const data = shortDependencyPlan(), body = dependencyJointDraft();
  const f = await fixture(t, { getPlanning: () => data, dependencies: { createModel: fakeModel(async input => {
    await input.onReceipt(receipt(body)); return result(body);
  }) } });
  const generated = await wait(f.service, (await propose(f.service)).id, 'draft');
  // Seed the predecessor as persisted by the earlier joint model path.
  const db = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
  const row = db.prepare('SELECT snapshot FROM proposals WHERE id=?').get(generated.id);
  const snapshot = JSON.parse(row.snapshot);
  delete snapshot.assertionCorrections;
  const checked = inspectVerificationProposal({ proposal: body, requirements: ['R1'],
    binding: snapshot.context.binding, tasks: snapshot.context.task.tasks });
  const definition = Object.fromEntries(['version', 'id', 'name', 'sessions', 'steps', 'limits', 'browser'].map(key => [key, checked[key]]));
  const revision = contentRevision({ proposal: definition, binding: snapshot.binding, policyHash: snapshot.binding.policyHash });
  db.prepare('UPDATE proposals SET proposal=?,revision=?,manifest_hash=?,snapshot=? WHERE id=?')
    .run(JSON.stringify(definition), revision, checked.manifestHash, JSON.stringify(snapshot), generated.id);
  db.close();
  const [legacy] = (await f.service.list(ids)).proposals;
  assert.equal(legacy.actions.canCompileDependencyDefinition, true);
  assert.equal(legacy.actions.canApprove, false);
  const input = { ...ids, proposalId: legacy.id, revision };
  const receiptPath = path.join(f.rootDir, 'receipts', `${legacy.id}.json`);
  const bytes = await readFile(receiptPath);
  await writeFile(receiptPath, '{}');
  await assert.rejects(f.service.compileSavedDependencyDefinition(input), code('invalid_retry_receipt'));
  await writeFile(receiptPath, bytes);
  const { proposal: compiled } = await f.service.compileSavedDependencyDefinition(input);
  const { proposal: replayed } = await f.service.compileSavedDependencyDefinition(input);
  assert.deepEqual(replayed, compiled);
  assert.equal(compiled.id, legacy.id);
  assert.equal(compiled.compiledFromRevision, revision);
  assert.notEqual(compiled.revision, revision);
  assert.equal(compiled.history[0].revision, revision);
  assert.equal(compiled.history[0].status, 'compiled_dependency_scope');
  assert.equal(compiled.actions.canApprove, true);
  assert.equal(compiled.approved, false);
  assert.deepEqual(compiled.receipt, legacy.receipt);
  assert.deepEqual(compiled.usage, legacy.usage);
  assert.deepEqual(await readFile(receiptPath), bytes);
  assert.equal((await f.service.list(ids)).proposals.length, 1);
});

test('shared observations compile from authenticated receipt without another model call and remain unapproved after restart', async t => {
  const data = planning(), { run } = data;
  run.verificationBehaviorVersion = 1;
  run.spec.requirements[0].acceptance.push('列表可观察');
  run.specRevision = contentRevision(run.spec); run.approvals.spec.revision = run.specRevision;
  const engineering = structuredClone(run.engineeringPlan.proposal); engineering.routes = [];
  run.engineeringPlan = validateEngineeringPlan({ spec: run.spec, proposal: engineering, binding: { ...ids, specRevision: run.specRevision } });
  run.tasks = engineeringTasks(run.engineeringPlan); run.planRevision = planningRevision(run); run.approvals.plan = { revision: run.planRevision, specRevision: run.specRevision };
  const joint = proposal(); joint.steps[0].request.path = '/';
  joint.browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', op: 'goto', path: '/', session: 'visitor', requirementIds: ['R1'] },
    { id: 'items', op: 'count', testId: 'resources', session: 'visitor', requirementIds: ['R1'], value: 0 },
  ] };
  joint.behaviorMappings = ['R1-B1', 'R1-B2'].map(behaviorId => ({ behaviorId, scenarioId: 'browser', operationStepIds: ['open'], assertionStepIds: ['items'] }));
  let calls = 0;
  const f = await fixture(t, { getPlanning: () => data, dependencies: { createModel: fakeModel(async request => {
    calls++; await request.onReceipt(receipt(joint)); return result(joint);
  }) } });
  const failed = await wait(f.service, (await propose(f.service)).id, 'failed');
  const bytes = await readFile(path.join(f.rootDir, 'receipts', `${failed.id}.json`));
  const identity = { ...ids, proposalId: failed.id };
  const { proposal: compiled } = await f.service.compileSavedBehaviorReferences(identity);
  assert.equal(compiled.status, 'draft'); assert.equal(compiled.approved, false);
  assert.equal(compiled.proposal.browser.steps.length, 3);
  assert.ok(compiled.assertionCorrections.some(item => item.kind === 'independent_behavior_observation'));
  assert.ok(compiled.history.some(item => item.status === 'failed'));
  assert.deepEqual(await readFile(path.join(f.rootDir, 'receipts', `${failed.id}.json`)), bytes);
  assert.equal(await f.service.compileSavedBehaviorReferences(identity), null);
  await f.service.shutdown(); const restored = await f.open();
  const saved = (await restored.list(ids)).proposals.find(item => item.id === failed.id);
  assert.equal(saved.status, 'draft'); assert.equal(saved.approved, false); assert.equal(calls, 1);
});

test('behavior repair retains mappings and exact diagnostics across joint and native browser drafts', async t => {
  const data = planning(), { run } = data;
  run.verificationBehaviorVersion = 1;
  const engineering = structuredClone(run.engineeringPlan.proposal);
  engineering.routes = [];
  run.engineeringPlan = validateEngineeringPlan({ spec: run.spec, proposal: engineering,
    binding: { ...ids, specRevision: run.specRevision } });
  run.tasks = engineeringTasks(run.engineeringPlan);
  run.planRevision = planningRevision(run); run.approvals.plan.revision = run.planRevision;
  const browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', op: 'goto', path: '/', session: 'visitor', requirementIds: ['R1'] },
    { id: 'items', op: 'count', testId: 'resources', session: 'visitor', requirementIds: ['R1'], value: 0 },
  ] };
  const bad = { behaviorId: 'R1-B1', scenarioId: 'browser', operationStepIds: ['open'], assertionStepIds: ['absent'] };
  const joint = proposal(); joint.steps[0].request.path = '/';
  Object.assign(joint, { browser, behaviorMappings: [bad] });
  let calls = 0;
  const f = await fixture(t, { getPlanning: () => data, dependencies: { createModel: fakeModel(async request => {
    calls++;
    let body = joint;
    if (calls > 1) {
      assert.equal(request.generationStage, 'browser');
      assert.match(request.retryFeedback, /unknown_step/u);
      assert.match(request.retryFeedback, /"id":"items","position":1,"role":"assertion"/u);
      assert.deepEqual(request.repair.proposal.behaviorMappings, [bad]);
      assert.ok(request.behaviorRepair);
      body = { tagAdditions: [], assertionCopies: [], replacements: [{ behaviorId: 'R1-B1', mappings: [{
        scenarioId: 'browser', operationStepIds: ['open'], assertionStepIds: [calls === 2 ? 'absent' : 'items'],
      }] }] };
    }
    await request.onReceipt(receipt(body));
    try { return result(request.behaviorRepair ? decodeBehaviorReferencePatch(JSON.stringify(body), request.behaviorRepair) : body); }
    catch (error) { throw Object.assign(error, { code: 'invalid_model_response' }); }
  }) } });
  const first = await wait(f.service, (await propose(f.service)).id, 'failed');
  const second = await wait(f.service, (await propose(f.service)).id, 'failed');
  const third = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(second.repairOf, first.id); assert.equal(third.repairOf, second.id);
  assert.deepEqual(third.proposal.steps, joint.steps);
  assert.deepEqual(third.proposal.browser, normalizeBrowserScenario(browser, ['R1']));
  assert.equal(third.approved, false); assert.equal(calls, 3);
});

test('a malformed browser section keeps the same joint HTTP checks for a browser-only repair', async t => {
  const joint = proposal();
  joint.steps.push({ id: 'entry', type: 'request', dependsOn: [], requirementIds: ['R1'],
    request: { id: 'entry', method: 'GET', path: '/', assertions: [{ id: 'entry_status', op: 'status', value: 200 }] } });
  const browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', op: 'goto', path: '/', session: 'visitor', requirementIds: ['R1'] },
    { id: 'items', op: 'count', testId: 'resources', session: 'visitor', requirementIds: ['R1'], value: 0 },
  ] };
  joint.browser = structuredClone(browser);
  Object.assign(joint.browser.steps[1], { op: 'text', value: '   ' });
  const requests = [];
  const f = await fixture(t, { dependencies: { createModel: fakeModel(async request => {
    requests.push(request.generationStage ?? 'joint');
    const body = request.generationStage === 'browser' ? browser : joint;
    if (request.generationStage === 'browser') {
      assert.match(request.retryFeedback, /text 断言不能仅为空白/u);
      assert.deepEqual(request.repair.proposal, joint.browser);
    }
    await request.onReceipt(receipt(body));
    return result(body);
  }) } });
  const first = await wait(f.service, (await propose(f.service)).id, 'failed');
  const savedReceipt = await readFile(path.join(f.rootDir, 'receipts', `${first.id}.json`));
  const repaired = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.deepEqual(requests, ['joint', 'browser']);
  assert.deepEqual(repaired.proposal.steps, joint.steps);
  assert.equal(repaired.proposal.browser.steps[1].op, 'count');
  assert.equal(repaired.approved, false);
  assert.equal((await f.service.list(ids)).proposals[0].status, 'failed');
  assert.deepEqual(await readFile(path.join(f.rootDir, 'receipts', `${first.id}.json`)), savedReceipt);
});

function browserPrefixPlan(requirementCount) {
  const data = planning(ids.projectId, ids.runId, requirementCount), { run } = data;
  const requirementIds = run.spec.requirements.map(item => item.id);
  const laterId = requirementIds.at(-1), earlierIds = requirementIds.slice(0, -1);
  Object.assign(run.spec.requirements.at(-1), { title: '拖拽卡片切换状态', description: '拖拽卡片切换状态', acceptance: ['目标列显示已拖拽的卡片'] });
  run.specRevision = contentRevision(run.spec);
  run.approvals.spec.revision = run.specRevision;
  const draft = structuredClone(run.engineeringPlan.proposal);
  draft.routes[0].requirementIds = earlierIds;
  draft.routes.push({ ...draft.routes[0], id: 'READ_STATE', path: '/state', requirementIds: [laterId] });
  draft.views[0].selectors.push({ testId: 'resource-total', role: 'status' }, { testId: 'completion-rate', role: 'status' },
    { testId: 'resource-card', role: 'listitem' }, { testId: 'column-doing', role: 'list' }, { testId: 'column-done', role: 'list' });
  const [base] = draft.tasks;
  base.requirementIds = earlierIds;
  base.writePaths.push('public/index.html');
  draft.tasks.push({ ...base, id: 'LATER', title: '拖拽卡片切换状态', requirementIds: [laterId], dependsOn: [base.id], writePaths: ['public/board.js'] });
  run.engineeringPlan = validateEngineeringPlan({ proposal: draft, spec: run.spec, binding: { ...ids, specRevision: run.specRevision } });
  run.tasks = engineeringTasks(run.engineeringPlan);
  run.dependencyExecution = true;
  run.planRevision = planningRevision(run);
  run.approvals.plan = { revision: run.planRevision, specRevision: run.specRevision };

  const http = proposal();
  http.steps[0].requirementIds = earlierIds;
  http.steps[0].request.assertions.push({ id: 'resource_total', op: 'jsonEquals', path: '$.total', value: 3 });
  http.steps.push({ id: 'state', type: 'request', dependsOn: [], requirementIds: [laterId], request: { id: 'get_state', method: 'GET', path: '/state', assertions: [
    { id: 'state_status', op: 'status', value: 200 }, { id: 'state_total', op: 'jsonEquals', path: '$.total', value: 3 },
  ] } });
  const observe = (id, requirementIds, op, details) => ({ id, session: 'visitor', requirementIds, op, ...details });
  const early = observe('resources-early', ['R1'], 'text', { testId: 'resource-total', value: '资源：3' });
  const later = observe('later-action', [laterId], 'drag', { testId: 'resource-card', targetTestId: 'column-doing', sourceText: '固定资源' });
  const last = observe('resources-late', ['R1'], 'text', { testId: 'completion-rate', value: '完成率：33%' });
  const browser = { version: 1, sessions: ['visitor'], steps: [
    observe('open', earlierIds, 'goto', { path: '/' }),
    ...(earlierIds.length > 1 ? [observe('other-resources', earlierIds.slice(1), 'text', { testId: 'resources', value: '资源已就绪' })] : []),
    later,
    observe('later-result', [laterId], 'containsItem', { testId: 'column-doing', itemTestId: 'resource-card', value: later.sourceText }),
    last,
  ] };
  return { data, http, browser, early, laterId };
}

test('saved browser scope failure requests an observation at the exact blocking step and preserves all prior checks', async t => {
  for (const staged of [false, true]) await t.test(staged ? 'staged checkpoint' : 'joint checkpoint', async t => {
    const { data, http, browser, early } = browserPrefixPlan(staged ? 16 : 2);
    const patch = { insertions: [{ beforeStepId: 'later-action', steps: [early] }] };
    const requests = [], responses = staged ? [http, browser, browser, patch] : [{ ...http, browser }, browser, patch];
    const f = await fixture(t, { getPlanning: () => data, getPlanningSync: () => data,
      dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async (_url, request) => {
        const { messages } = JSON.parse(request.body);
        requests.push({ instructions: messages[0].content, data: JSON.parse(messages[1].content) });
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(responses[requests.length - 1]) } }],
          usage: { prompt_tokens: 7, completion_tokens: 11 } });
      } }) } });
    const next = async () => wait(f.service, (await propose(f.service)).id, row => ['draft', 'failed'].includes(row?.status));
    const readReceipt = id => readFile(path.join(f.rootDir, 'receipts', `${id}.json`));
    const sourceIds = [];
    if (staged) {
      const httpDraft = await next();
      assert.equal(httpDraft.nextGenerationStage, 'browser', JSON.stringify(httpDraft));
      sourceIds.push(httpDraft.id);
    }
    const blocked = await next();
    assert.equal(blocked.status, 'failed', JSON.stringify(blocked));
    assert.match(blocked.compilationFailure?.message ?? '', /DEV.*resources-late.*later-action/u, JSON.stringify(blocked));
    sourceIds.push(blocked.id);
    const rejectedPatch = await next();
    assert.equal(rejectedPatch.status, 'failed');
    assert.equal(rejectedPatch.repairOf, blocked.id);
    assert.equal(rejectedPatch.errorCode, 'invalid_model_response');
    sourceIds.push(rejectedPatch.id);
    const earlierReceipts = await Promise.all(sourceIds.map(readReceipt));
    const repaired = await next();
    assert.equal(requests.length, responses.length);
    const { instructions, data: repair } = requests.at(-1);
    assert.deepEqual(repair.browserRepairTargets, [{ beforeStepId: 'later-action', session: 'visitor', requirementIds: ['R1'] }]);
    assert.deepEqual(repair.browserRepairBaseline, normalizeBrowserScenario(browser, data.run.spec.requirements.map(item => item.id)));
    assert.deepEqual(requests.at(-2).data.browserRepairBaseline, repair.browserRepairBaseline);
    assert.deepEqual(requests.at(-2).data.browserRepairTargets, repair.browserRepairTargets);
    assert.match(instructions, /insertions/u);
    assert.equal(repaired.status, 'draft', JSON.stringify(repaired));
    assert.equal(repaired.actions.canApprove, true);
    assert.equal(repaired.repairOf, rejectedPatch.id);
    assert.deepEqual(repaired.proposal.steps, http.steps);
    assert.deepEqual(repaired.proposal.browser.steps, browser.steps.flatMap(step => step.id === 'later-action' ? [early, step] : [step]));
    assert.ok(repaired.proposal.taskScopes.find(scope => scope.taskId === 'DEV').browserStepIds.includes(early.id));
    assert.deepEqual(JSON.parse(JSON.parse(await readReceipt(repaired.id)).content), patch);
    assert.deepEqual(await Promise.all(sourceIds.map(readReceipt)), earlierReceipts);
    assert.equal((await f.service.approve(edit(repaired))).proposal.approved, true);
  });
});

test('scope compilation keeps the physical shared drag and independent results while correcting their requirement bindings', async t => {
  const { data, http, browser, early, laterId } = browserPrefixPlan(2);
  const nextDrag = { ...browser.steps[1], id: 'shared-drag', requirementIds: [laterId, 'R1'], targetTestId: 'column-done' };
  const nextResult = { ...browser.steps[2], id: 'shared-membership', requirementIds: [laterId, 'R1'], testId: 'column-done' };
  browser.steps.splice(1, 0, early);
  browser.steps.splice(-1, 0, nextDrag, nextResult);
  const raw = { ...http, browser };
  let requests = 0;
  const f = await fixture(t, { getPlanning: () => data, getPlanningSync: () => data,
    dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async () => {
      requests++;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(raw) } }],
        usage: { prompt_tokens: 7, completion_tokens: 11 } });
    } }) } });
  const compiled = await wait(f.service, (await propose(f.service)).id, row => ['draft', 'failed'].includes(row?.status));
  assert.equal(compiled.status, 'draft', JSON.stringify(compiled));
  assert.equal(requests, 1);
  assert.deepEqual(compiled.assertionCorrections, [{ kind: 'browser_drag_coverage', requirementId: 'R1', primaryRequirementId: laterId,
    ownerTaskId: 'LATER', dragStepId: nextDrag.id, membershipStepId: nextResult.id, observationStepId: 'resources-late' }]);
  assert.deepEqual(compiled.proposal.steps, http.steps);
  assert.deepEqual(compiled.proposal.browser.steps, browser.steps.map(step => [nextDrag.id, nextResult.id].includes(step.id)
    ? { ...step, requirementIds: [laterId] } : step));
  assert.deepEqual(compiled.proposal.taskScopes.find(scope => scope.taskId === 'DEV').browserStepIds, [early.id]);
  const { content } = JSON.parse(await readFile(path.join(f.rootDir, 'receipts', `${compiled.id}.json`), 'utf8'));
  assert.deepEqual(JSON.parse(content), raw);
  assert.equal((await f.service.approve(edit(compiled))).proposal.approved, true);
});

test('a settled browser-stage failure recompiles once from the authentic receipt without new model use', async t => {
  for (const laterRewrite of [false, true]) await t.test(laterRewrite ? 'after a newer settled failed repair' : 'from the latest failed reply', async t => {
    const { data, http, browser, early, laterId } = browserPrefixPlan(16);
    const dragIndex = browser.steps.findIndex(step => step.id === 'later-action');
    const nextDrag = { ...browser.steps[dragIndex], id: 'shared-drag', requirementIds: [laterId, 'R1'], targetTestId: 'column-done' };
    const nextResult = { ...browser.steps[dragIndex + 1], id: 'shared-membership', requirementIds: [laterId, 'R1'], testId: 'column-done' };
    browser.steps.splice(dragIndex, 0, early);
    browser.steps.splice(-1, 0, nextDrag, nextResult);
    let requests = 0;
    const f = await fixture(t, { getPlanning: () => data, getPlanningSync: () => data,
      dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async () => Response.json({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify([http, browser, { ...browser, steps: [] }][requests++]) } }],
        usage: { prompt_tokens: 7, completion_tokens: 11 },
      }) }) } });
    const staged = await wait(f.service, (await propose(f.service)).id, 'draft');
    const draft = await wait(f.service, (await propose(f.service)).id, 'draft');
    assert.equal(draft.generationStage, 'browser');
    const database = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
    try {
      const source = database.prepare('SELECT snapshot FROM proposals WHERE id=?').get(draft.id);
      const snapshot = JSON.parse(source.snapshot);
      delete snapshot.assertionCorrections;
      snapshot.compilationFailure = { kind: 'task_scope', missing: [{ taskId: 'DEV', requirementId: 'R1', modality: 'browser' }],
        message: '原逐任务范围未通过。' };
      database.prepare("UPDATE proposals SET status='failed',error='invalid_model_response',snapshot=?,proposal=NULL,revision=NULL,manifest_hash=NULL WHERE id=?")
        .run(JSON.stringify(snapshot), draft.id);
    } finally { database.close(); }
    const later = laterRewrite ? await wait(f.service, (await propose(f.service)).id, 'failed') : null;
    const input = { ...ids, proposalId: later?.id ?? draft.id };
    const newerFile = later && path.join(f.rootDir, 'receipts', `${later.id}.json`);
    const newerReceipt = newerFile && await readFile(newerFile);
    if (later) {
      assert.equal(later.repairOf, draft.id);
      assert.equal(await f.service.compileSavedBrowserFailure({ ...ids, proposalId: draft.id }), null);
    }
    const filename = path.join(f.rootDir, 'receipts', `${draft.id}.json`);
    const original = await readFile(filename);
    const altered = Buffer.from(original);
    altered[0] ^= 1;
    await writeFile(filename, altered);
    await assert.rejects(f.service.compileSavedBrowserFailure(input), code('invalid_retry_receipt'));
    await writeFile(filename, original);
    const { proposal: recovered } = await f.service.compileSavedBrowserFailure(input);
    assert.equal(recovered.id, draft.id);
    assert.equal(recovered.compiledBrowserCheckpointId, input.proposalId);
    assert.deepEqual(recovered.proposal, draft.proposal);
    assert.deepEqual(recovered.proposal.steps, staged.proposal.steps);
    assert.deepEqual(recovered.history.map(entry => entry.status), ['failed', 'compiled_failed_browser']);
    assert.deepEqual(await readFile(filename), original);
    assert.equal(await f.service.compileSavedBrowserFailure(input), null);
    if (later) {
      assert.deepEqual(await readFile(newerFile), newerReceipt);
      const { proposals } = await f.service.list(ids);
      assert.deepEqual(proposals.find(row => row.id === later.id), later);
    }
    assert.equal((await f.service.approve(edit(recovered))).proposal.approved, true);
    assert.equal(requests, later ? 3 : 2);
  });
});

test('a UI-only coverage gap adds an entry-page check and preserves all original assertions', () => {
  const { run } = planning();
  const input = proposal();
  input.browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', op: 'goto', path: '/', session: 'visitor', requirementIds: ['R2'] },
    { id: 'see', op: 'visible', testId: 'resources', value: true, session: 'visitor', requirementIds: ['R2'] },
  ] };
  const context = { binding: { ...ids, specRevision: run.specRevision, planRevision: run.planRevision }, task: { tasks: run.tasks },
    requirements: [{ id: 'R1' }, { id: 'R2' }], engineeringContract: {
      views: [{ path: '/', requirementIds: ['R2'], selectors: [{ testId: 'resources' }] }],
      routes: [{ path: '/resources', requirementIds: ['R1'] }],
    } };
  const saved = structuredClone(input);
  const repaired = suggestVerificationDraft(input, context);
  assert.equal(repaired?.draft.steps.length, 2);
  assert.deepEqual(repaired.draft.steps[0], saved.steps[0]);
  assert.deepEqual(repaired.draft.browser, saved.browser);
  assert.deepEqual(input, saved);
  assert.equal(repaired.draft.steps[1].request.path, '/');
  assert.equal(repaired.draft.steps[1].request.method, 'GET');
  assert.deepEqual(repaired.draft.steps[1].requirementIds, ['R2']);
  context.engineeringContract.routes[0].requirementIds.push('R2');
  assert.equal(suggestVerificationDraft(input, context), null, 'a missing API requirement cannot pass using a page check');
  context.engineeringContract.routes[0].requirementIds.pop();
  input.browser.steps[1].value = false;
  assert.equal(suggestVerificationDraft(input, context), null, 'an absence check cannot show the entry page is usable');
});

test('a repeated item counter cannot be repaired by inventing a selector or changing actions', () => {
  const { run } = planning(), input = proposal();
  input.browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', op: 'goto', path: '/', session: 'visitor', requirementIds: ['R1'] },
    { id: 'empty', op: 'count', testId: 'item', value: 0, session: 'visitor', requirementIds: ['R1'] },
    { id: 'create', op: 'createWithDelayedLoad', path: '/', loadPath: '/resources', session: 'visitor',
      requirementIds: ['R1'], inputTestId: 'input', submitTestId: 'submit', listTestId: 'list', countTestId: 'item', value: '新资源', expectedCount: 1 },
  ] };
  const saved = structuredClone(input);
  const context = { binding: { ...ids, specRevision: run.specRevision, planRevision: run.planRevision }, task: { tasks: run.tasks },
    requirements: [{ id: 'R1' }], engineeringContract: { views: [{ path: '/', selectors: [{ testId: 'item', role: 'listitem' }] }] } };
  assert.equal(suggestVerificationDraft(input, context), null);
  assert.deepEqual(input, saved);
});
const receipt = (body = proposal(), extra = {}) => ({ model: config.model, finishReason: 'stop', usage: { inputTokens: 7, outputTokens: 11 }, content: JSON.stringify(body), ...extra });
const result = (body = proposal(), extra = {}) => ({ proposal: body, model: config.model, usage: { inputTokens: 7, outputTokens: 11 }, policyHash: verificationModelPolicy.hash, coverage: 'structural_only', ...extra });
const fakeModel = behavior => () => async input => {
  if (behavior) return behavior(input);
  await input.onReceipt(receipt()); return result();
};
async function fixture(t, options = {}) {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'verification-planning-'));
  const data = planning(), services = [];
  const getPlanning = options.getPlanning ?? (() => data);
  const base = { rootDir, getPlanning, config, timeoutMs: 2000, cleanupMs: 30, ...options,
    dependencies: { createModel: fakeModel(), ...options.dependencies } };
  const service = await createVerificationPlanningService(base); services.push(service);
  t.after(async () => { for (const value of services.reverse()) await value.shutdown(); await rm(rootDir, { recursive: true, force: true }); });
  return { rootDir, data, service, services, base, async open(extra = {}) { const next = await createVerificationPlanningService({ ...base, ...extra }); services.push(next); return next; } };
}
async function propose(service, project = ids) {
  const state = await service.list(project);
  return (await service.propose({ ...project, contractRevision: state.capabilities.contractRevision })).proposal;
}
async function importManual(service, body = proposal(), feedback = '人工导入公开固定定义，仅供结构审阅') {
  const { capabilities } = await service.list(ids);
  return (await service.importDefinition({ ...ids, contractRevision: capabilities.contractRevision, proposal: body, feedback })).proposal;
}
async function wait(service, id, expected, project = ids) {
  const until = Date.now() + 4000;
  for (;;) {
    const value = (await service.list(project)).proposals.find(row => row.id === id);
    if (typeof expected === 'function' ? expected(value) : value?.status === expected) return value;
    assert.ok(Date.now() < until, `waiting for ${expected}: ${JSON.stringify(value)}`); await pause(5);
  }
}
const edit = (row, extra = {}) => ({ projectId: row.projectId, runId: row.runId, proposalId: row.id, revision: row.revision, feedback: '人工核对当前结构', ...extra });
const code = wanted => error => error.code === wanted && !error.message.includes(config.apiKey) && !error.message.includes('synthetic.invalid') && error.cause === undefined;

test('overall execution keeps full model assertions and disallows manual per-task routing', async t => {
  const body = proposal();
  body.browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', op: 'goto', path: '/', session: 'visitor', requirementIds: ['R1'] },
    { id: 'see', op: 'visible', testId: 'resources', value: true, session: 'visitor', requirementIds: ['R1'] },
  ] };
  body.taskScopes = [{ taskId: 'DEV', httpStepIds: ['read'], browserStepIds: ['see'] }];
  const f = await fixture(t, { dependencies: { createModel: fakeModel(async input => {
    assert.equal(input.task.executionMode, 'overall');
    await input.onReceipt(receipt(body)); return result(body);
  }) } });
  f.data.run.executionPreference = { mode: 'overall', version: 2 };
  f.data.run.planRevision = planningRevision(f.data.run);
  f.data.run.approvals.plan.revision = f.data.run.planRevision;
  await assert.rejects(importManual(f.service, body), code('overall_execution_definition_required'));
  const draft = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(draft.proposal.taskScopes, undefined);
  assert.deepEqual(draft.proposal.steps, body.steps);
  assert.deepEqual(draft.proposal.browser.steps, body.browser.steps);
  const saved = JSON.parse(await readFile(path.join(f.rootDir, 'receipts', `${draft.id}.json`), 'utf8'));
  assert.deepEqual(JSON.parse(saved.content).taskScopes, body.taskScopes);
  assert.equal((await f.service.approve(edit(draft))).proposal.approved, true);
});

test('ordinary retry only carries a confirmed format failure diagnosis to the next model request', async t => {
  const inputs = [];
  const invalid = proposal('private invalid reply');
  invalid.browser = { version: 1, limits: { timeoutMs: 30000 } };
  const f = await fixture(t, { dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async (_url, request) => {
    inputs.push(JSON.parse(JSON.parse(request.body).messages[1].content));
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(inputs.length === 1 ? invalid : proposal()) } }] }));
  } }) } });
  const failed = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(failed.errorCode, 'invalid_model_response');
  assert.equal(failed.receiptState, 'saved');
  await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(inputs.length, 2);
  assert.match(inputs[1].retryFeedback, /浏览器/u);
  assert.doesNotMatch(inputs[1].retryFeedback, /private invalid reply/u);
});

test('checklist repair omits a failed draft containing an escaped prior provider credential', async t => {
  const encodedKey = [...config.apiKey].map(character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const invalid = proposal(encodedKey);
  invalid.browser = { version: 1, limits: { timeoutMs: 30000 } };
  let selected = config;
  const calls = [];
  const f = await fixture(t, { getConfig: () => selected,
    dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async (_url, { headers, body }) => {
      calls.push({ authorization: headers.Authorization, context: JSON.parse(JSON.parse(body).messages[1].content) });
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(calls.length === 1 ? invalid : proposal()) } }] });
    } }) },
  });
  const failed = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(failed.errorCode, 'invalid_model_response');
  assert.equal(failed.receiptState, 'saved');
  assert.equal(failed.proposal, null);
  const receiptFile = path.join(f.rootDir, 'receipts', `${failed.id}.json`);
  const original = await readFile(receiptFile, 'utf8');
  assert.equal(JSON.parse(JSON.parse(original).content).name, encodedKey);

  selected = { ...config, apiKey: 'rotated-synthetic-provider-key' };
  const repaired = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(repaired.agentRole, 'verification_repair');
  assert.equal(repaired.repairOf, failed.id);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].authorization, `Bearer ${config.apiKey}`);
  assert.equal(calls[1].authorization, `Bearer ${selected.apiKey}`);
  assert.deepEqual(calls[1].context.repair, { fromProposalId: failed.id, proposal: null });
  assert.match(calls[1].context.retryFeedback, /不可转发的凭据信息/u);
  const visible = JSON.stringify([calls[1].context, ...(await f.service.list(ids)).proposals]);
  for (const value of [config.apiKey, selected.apiKey, JSON.stringify(encodedKey).slice(1, -1)]) assert.equal(visible.includes(value), false);
  assert.equal(await readFile(receiptFile, 'utf8'), original);
});

test('durable Worker grant carries the complete approved requirement text and remains revision-bound', async t => {
  let current;
  const body = { ...proposal(), browser: { version: 1, sessions: ['visitor'], steps: [
    { id: 'home', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'list', session: 'visitor', requirementIds: ['R1'], op: 'visible', testId: 'resources', value: true },
  ] } };
  const f = await fixture(t, { getPlanningSync: () => current, dependencies: { createModel: fakeModel(async input => { await input.onReceipt(receipt(body)); return result(body); }) } });
  current = f.data;
  const requested = await propose(f.service), draft = await wait(f.service, requested.id, 'draft');
  await f.service.approve(edit(draft));
  const input = { ...ids, proposalId: draft.id, revision: draft.revision, jobId: 'worker-requirements', executionId: 'execution-requirements' };
  assert.throws(() => f.service.workerExecution(input, { historical: true }), code('worker_authorization_changed'));
  const grant = f.service.workerExecution(input);
  assert.throws(() => f.service.workerExecution(input, { historical: true }), code('worker_authorization_changed'));
  assert.deepEqual(grant.task.requirements, current.run.spec.requirements.map(r => ({ id: r.id, text: `${r.title}\n${r.description}\n${r.acceptance.join('\n')}` })));
  assert.equal(grant.assertCurrent(), true);
  const db = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
  try {
    db.prepare("UPDATE worker_executions SET phase='completed' WHERE job_id=?").run(input.jobId);
    db.prepare('UPDATE proposals SET active=0 WHERE id=?').run(draft.id);
  } finally { db.close(); }
  const historical = f.service.workerExecution(input, { historical: true });
  assert.equal(historical.manifest.manifestHash, grant.manifest.manifestHash);
  assert.equal(historical.assertCurrent(), true);
  await assert.rejects(f.service.completeWorkerExecution(historical, {}), code('worker_authorization_required'));
  await assert.rejects(f.service.stopWorkerExecution(historical, {}), code('worker_authorization_required'));
  current.run.spec.requirements[0].description = '未经新版本批准的替换需求';
  assert.throws(() => grant.assertCurrent(), error => error.status === 409);
  assert.throws(() => historical.assertCurrent(), error => error.status === 409);
  assert.ok(!grant.task.requirements[0].text.includes('未经新版本'));
});

test('both archived Worker manifest versions restore the exact completed freeze without authorizing new dispatch', async t => {
  const deployments = [
    ['4c5e8150abdd4b22cc02eacd3d7178a8a06f297138a69326e85d016f0e4528dd', 'aff299cb481974148a7f606eec25308bad4cd530d411522af27bf8dee4359612'],
    ['a6b10aaa37e287f06560e69c52f60df17584ded2ac0a5f4461c5adee7365f276', '37f5b18d51fad5020a81d005048c1f85a879a809d0b0b4ce2cae6e8be18a023d'],
    ['8d49d2aea29168eb06ac908f261d741ff775d9b9c4132adaa61ec71a6283b6f3', 'c1eec9c22e5c5aff2e38a5fbc398b0ec80f33c89957dd56725440bc5872888e1'],
  ];
  for (const [planningPolicy, dslPolicy] of deployments) {
    let current;
    const f = await fixture(t, { getPlanningSync: () => current });
    current = f.data;
    const draft = await importManual(f.service, { ...proposal(), browser: { version: 1, sessions: ['visitor'], steps: [
      { id: 'home', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' },
      { id: 'list', session: 'visitor', requirementIds: ['R1'], op: 'visible', testId: 'resources', value: true },
    ] } });
    await f.service.approve(edit(draft));
    const input = { ...ids, proposalId: draft.id, revision: draft.revision, jobId: 'archived-worker', executionId: 'archived-execution' };
    const grant = f.service.workerExecution(input);
    const { policyHash: _policyHash, manifestHash: _manifestHash, checks, ...body } = grant.manifest;
    const manifestHash = createHash('sha256').update(canonicalJSON({ ...body, policyHash: dslPolicy })).digest('hex');
    let archivedInput;
    const db = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
    try {
      const row = db.prepare('SELECT snapshot,approval,proposal,history FROM proposals WHERE id=?').get(draft.id);
      const snapshot = JSON.parse(row.snapshot), approval = JSON.parse(row.approval), definition = JSON.parse(row.proposal), history = JSON.parse(row.history);
      snapshot.binding.policyHash = planningPolicy;
      snapshot.key = contentRevision(snapshot.binding);
      const revision = contentRevision({ proposal: definition, binding: snapshot.binding, policyHash: planningPolicy });
      approval.revision = revision;
      const approved = history.find(item => item.status === 'approve');
      Object.assign(approved, { revision, manifestHash });
      const approvalText = JSON.stringify(approval), approvalHash = createHash('sha256').update(approvalText).digest('hex');
      db.prepare('UPDATE proposals SET context_key=?,snapshot=?,revision=?,approval=?,manifest_hash=?,history=?,active=0 WHERE id=?')
        .run(snapshot.key, JSON.stringify(snapshot), revision, approvalText, manifestHash, JSON.stringify(history), draft.id);
      db.prepare('UPDATE execution_freezes SET context_key=?,revision=?,manifest_hash=? WHERE proposal_id=?')
        .run(snapshot.key, revision, manifestHash, draft.id);
      db.prepare("UPDATE worker_executions SET context_key=?,revision=?,manifest_hash=?,approval_hash=?,phase='completed' WHERE job_id=?")
        .run(snapshot.key, revision, manifestHash, approvalHash, input.jobId);
      const definitionInput = { ...ids, proposalId: draft.id, revision };
      archivedInput = { ...input, revision };

      const restored = f.service.workerExecution(archivedInput, { historical: true });
      assert.deepEqual(restored.manifest, { ...body, policyHash: dslPolicy, manifestHash, checks });
      assert.equal(restored.assertCurrent(), true);
      assert.equal(f.service.assertFrozenExecution(definitionInput).policyHash, planningPolicy);
      const listed = (await f.service.list(ids)).proposals[0];
      assert.equal(listed.archiveOnly, true);
      assert.equal(listed.current && listed.approved, true);
      assert.throws(() => f.service.assertApprovedDefinition(definitionInput), code('approval_required'));
      assert.throws(() => f.service.workerExecution(archivedInput), code('approval_required'));
      await assert.rejects(f.service.completeWorkerExecution(restored, {}), code('worker_authorization_required'));

      db.prepare('UPDATE proposals SET manifest_hash=? WHERE id=?').run('e'.repeat(64), draft.id);
      assert.throws(() => f.service.assertFrozenExecution(definitionInput), code('stale_revision'));
      assert.throws(() => f.service.workerExecution(archivedInput, { historical: true }), code('approval_required'));
      db.prepare('UPDATE proposals SET manifest_hash=? WHERE id=?').run(manifestHash, draft.id);
      current.project.sourceGeneration = current.run.sourceGeneration = 1;
      assert.throws(() => restored.assertCurrent(), code('worker_authorization_changed'));
    } finally { db.close(); }
  }
});

test('unclaimed Worker proof releases only its matching active verification slot and keeps the approved freeze', async t => {
  let current;
  const f = await fixture(t, { getPlanningSync: () => current });
  current = f.data;
  const source = await importManual(f.service, { ...proposal(), browser: { version: 1, sessions: ['visitor'], steps: [
    { id: 'home', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'list', session: 'visitor', requirementIds: ['R1'], op: 'visible', testId: 'resources', value: true },
  ] } });
  const approved = (await f.service.approve(edit(source))).proposal;
  const input = { ...ids, proposalId: approved.id, revision: approved.revision, jobId: 'worker-unclaimed', executionId: 'execution-unclaimed' };
  const grant = f.service.workerExecution(input);
  const store = openPlannedWorkerStore({ rootDir: path.join(f.rootDir, 'workers') });
  try {
    const authorization = createApprovedWorkerJob({ manifest: grant.manifest, task: grant.task, binding: grant.manifest.binding,
      jobId: input.jobId, executionId: input.executionId, proposalId: input.proposalId, revision: input.revision,
      contextHash: grant.binding.contextHash, engineeringHash: grant.binding.engineeringHash,
      sourceRevision: grant.binding.sourceRevision, sourceGeneration: grant.binding.sourceGeneration,
      rootIdentity: store.identity, configRevision: workerModelConfigRevision(config), deadlineAt: Date.now() + 60000, assertCurrent: grant.assertCurrent });
    const envelope = store.signAuthorization(authorization);
    store.reserve(authorization, envelope); store.markDispatch(input.jobId); store.markUnknown(input.jobId);
    await assert.rejects(f.service.cancelUnclaimedWorkerExecution(input, { store }), code('worker_authorization_changed'));
    await assert.rejects(f.service.cancelUnclaimedWorkerExecution(input, { store: { unclaimedRevocation: () => ({}) } }), { code: 'worker_private_store_required' });
    store.retireUnclaimed(input.jobId, { executionId: input.executionId, grantHash: workerHash(envelope.body) });
    await assert.rejects(f.service.cancelUnclaimedWorkerExecution({ ...input, executionId: 'wrong' }, { store }), code('worker_authorization_changed'));
    assert.equal((await f.service.list(ids)).proposals[0].current, false);
    assert.equal(await f.service.cancelUnclaimedWorkerExecution(input, { store }), true);
    assert.equal(await f.service.cancelUnclaimedWorkerExecution(input, { store }), false);
    const row = (await f.service.list(ids)).proposals[0];
    assert.equal(row.approved, true); assert.equal(row.frozenForCoding, true);
    assert.throws(() => grant.assertCurrent(), code('worker_authorization_changed'));
    const next = { ...input, jobId: 'worker-next', executionId: 'execution-next' };
    assert.equal(f.service.workerExecution(next).assertCurrent(), true);
    assert.equal(await f.service.cancelUnclaimedWorkerExecution(input, { store }), false);
    assert.equal((await f.service.list(ids)).proposals[0].current, false);
  } finally { store.close(); }
});

test('actual model adapter receives confirmed planning projections, persists private receipt and never runs DSL', async t => {
  let calls = 0;
  const f = await fixture(t, { dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async (_url, request) => {
    calls++; const body = JSON.parse(request.body), input = JSON.parse(body.messages[1].content);
    assert.deepEqual(Object.keys(input).sort(), ['binding', 'engineeringContract', 'requirements', 'task']);
    assert.equal(input.task.tasks[0].id, 'DEV'); assert.equal(input.engineeringContract.routes[0].path, '/resources'); assert.equal(input.requirements[0].id, 'R1');
    for (const privateText of [config.apiKey, 'requirements.md', 'PRIVATE_IMPLEMENTATION', 'PRIVATE_TEST_RESULT', 'PRIVATE_UPLOAD']) assert.equal(request.body.includes(privateText), false);
    assert.equal(Object.hasOwn(request, 'onReceipt'), false);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(proposal()) } }], usage: { prompt_tokens: 7, completion_tokens: 11 } }));
  } }) } });
  f.data.run.candidate = 'PRIVATE_IMPLEMENTATION'; f.data.run.testResults = 'PRIVATE_TEST_RESULT'; f.data.project.uploadBody = 'PRIVATE_UPLOAD';
  const reserved = await propose(f.service); assert.equal(reserved.status, 'generating'); assert.equal(reserved.dispatched, false);
  const draft = await wait(f.service, reserved.id, 'draft'); assert.equal(calls, 1); assert.equal(draft.coverage, 'structural_only'); assert.equal(draft.executed, false); assert.equal(draft.approved, false);
  assert.equal(draft.binding.engineeringHash, f.data.run.engineeringPlan.hash); assert.match(draft.revision, /^[a-f0-9]{64}$/u);
  assert.deepEqual(draft.usage, { inputTokens: 7, outputTokens: 11 }); assert.equal(draft.receiptState, 'saved');
  const names = await readdir(path.join(f.rootDir, 'receipts')); assert.equal(names.length, 1);
  const bytes = await readFile(path.join(f.rootDir, 'receipts', names[0])); assert.equal(draft.receipt.sha256, createHash('sha256').update(bytes).digest('hex')); assert.equal(draft.receipt.bytes, bytes.length);
  const json = JSON.stringify(await f.service.list(ids)); assert.equal(json.includes(f.rootDir), false); assert.equal(json.includes(names[0]), false); assert.equal(json.includes('"content"'), false);
  if (process.platform !== 'win32') assert.equal((await stat(path.join(f.rootDir, 'receipts', names[0]))).mode & 0o077, 0);
  assert.throws(() => compileManifest({ proposal: draft.proposal, requirements: ['R1'], binding: { projectId: ids.projectId, runId: ids.runId, specRevision: draft.binding.specRevision, planRevision: draft.binding.planRevision }, approval: draft.approval }));
});

test('human approval is idempotent metadata, survives reopen and exports no runnable controller brand', async t => {
  const f = await fixture(t); const row = await wait(f.service, (await propose(f.service)).id, 'draft');
  const approved = (await f.service.approve(edit(row))).proposal; assert.equal(approved.status, 'approved'); assert.equal(approved.approved, true); assert.equal(approved.approval.phase, 'definition_only'); assert.equal(approved.executed, false);
  assert.deepEqual((await f.service.approve(edit(approved))).proposal.approval, approved.approval);
  assert.throws(() => compileManifest({ proposal: approved.proposal, requirements: ['R1'], binding: { projectId: ids.projectId, runId: ids.runId, specRevision: approved.binding.specRevision, planRevision: approved.binding.planRevision }, approval: approved.approval }), /可信/u);
  await f.service.shutdown(); const reopened = await f.open();
  const stored = (await reopened.list(ids)).proposals[0]; assert.equal(stored.approved, true); assert.deepEqual(stored.approval, approved.approval); assert.equal(stored.history.length, 1);
});

test('default factory uses the existing verification adapter and bounded request rather than a separate model loop', async t => {
  const original = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (url, request) => { calls++; assert.equal(String(url), config.baseUrl + '/chat/completions'); assert.equal(JSON.parse(request.body).max_tokens, verificationModelPolicy.maxTokens);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(proposal()) } }] })); };
  try {
    const f = await fixture(t); await f.service.shutdown();
    const service = await f.open({ dependencies: {} }); const row = await wait(service, (await propose(service)).id, 'draft');
    assert.equal(calls, 1); assert.deepEqual(row.usage, { inputTokens: null, outputTokens: null }); assert.equal(row.receiptState, 'saved');
  } finally { globalThis.fetch = original; }
});

test('rejection history cannot be washed by a second rejection, a new attempt or restart; actual revision is required', async t => {
  const f = await fixture(t); let row = await wait(f.service, (await propose(f.service)).id, 'draft');
  row = (await f.service.reject(edit(row))).proposal;
  await assert.rejects(f.service.approve(edit(row)), code('revision_required'));
  await assert.rejects(f.service.revise(edit(row, { proposal: proposal() })), code('no_change'));
  row = (await f.service.revise(edit(row, { proposal: proposal('第二定义') }))).proposal;
  assert.equal(row.approval, null); row = (await f.service.reject(edit(row))).proposal;
  row = (await f.service.revise(edit(row, { proposal: proposal() }))).proposal;
  assert.equal(row.actions.canApprove, false); await assert.rejects(f.service.approve(edit(row)), code('revision_required'));
  await f.service.shutdown(); const reopened = await f.open();
  const repeated = await wait(reopened, (await propose(reopened)).id, 'draft'); assert.equal(repeated.actions.canApprove, false);
  await assert.rejects(reopened.approve(edit(repeated)), code('revision_required'));
  const changed = (await reopened.revise(edit(repeated, { proposal: proposal('第三定义') }))).proposal;
  const approved = (await reopened.approve(edit(changed))).proposal; assert.equal(approved.approved, true); assert.notEqual(changed.revision, repeated.revision);
  await assert.rejects(reopened.approve(edit(repeated)), code('stale_revision'));
  assert.ok(approved.history.every(history => !Object.hasOwn(history, 'proposal')));
});

test('matching contract and the atomic active slot prevent duplicate dispatch while settled attempts can continue after restart', async t => {
  const entered = deferred(), release = deferred(); let calls = 0;
  const f = await fixture(t, { dependencies: { createModel: fakeModel(async input => { calls++; entered.resolve(); await release.promise; await input.onReceipt(receipt()); return result(); }) } });
  await assert.rejects(f.service.propose({ ...ids, contractRevision: 'old' }), code('contract_changed'));
  assert.deepEqual((await f.service.list(ids)).capabilities.budget, { timeoutMs: 2000 });
  const list = await f.service.list(ids), requests = await Promise.allSettled([f.service.propose({ ...ids, contractRevision: list.capabilities.contractRevision }), f.service.propose({ ...ids, contractRevision: list.capabilities.contractRevision })]);
  assert.equal(requests.filter(r => r.status === 'fulfilled').length, 1); assert.equal(requests.find(r => r.status === 'rejected').reason.code, 'project_busy');
  await entered.promise; assert.equal(calls, 1); await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => assert.fail()), code('project_busy'));
  release.resolve(); const row = requests.find(r => r.status === 'fulfilled').value.proposal; await wait(f.service, row.id, 'draft');
  for (let n = 0; n < 5; n++) await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(calls, 6); assert.equal((await f.service.list(ids)).capabilities.canPropose, true);
  await f.service.shutdown();
  const reopened = await f.open(), resumed = await wait(reopened, (await propose(reopened)).id, 'draft');
  assert.equal(resumed.attempt, 7);
  assert.equal(calls, 7);
  const recorded = (await reopened.list(ids)).proposals;
  assert.deepEqual(recorded.map(row => row.attempt), [1, 2, 3, 4, 5, 6, 7]);
  assert.ok(recorded.every(row => row.dispatched && row.receiptState === 'saved' && row.usage.inputTokens === 7 && row.usage.outputTokens === 11));
});

test('activity and unknown receipts block every run of the project while other projects retain independent slots', async t => {
  const release = deferred(); let calls = 0;
  const f = await fixture(t, { getPlanning: (pid, rid) => planning(pid, rid), dependencies: { createModel: fakeModel(async input => { calls++; await release.promise; await input.onReceipt(receipt()); return result(); }) } });
  const first = await propose(f.service); await tick();
  const anotherRun = { projectId: ids.projectId, runId: 'another-run' };
  const secondProject = { projectId: 'another-project', runId: ids.runId };
  assert.equal((await f.service.list(anotherRun)).capabilities.canPropose, false); await assert.rejects(propose(f.service, anotherRun), code('project_busy'));
  const second = await propose(f.service, secondProject); await tick(); assert.equal(calls, 2);
  release.resolve(); await wait(f.service, first.id, 'draft'); await wait(f.service, second.id, 'draft', secondProject);
  const freshRun = await wait(f.service, (await propose(f.service, anotherRun)).id, 'draft', anotherRun); assert.equal(freshRun.attempt, 1); assert.equal((await f.service.list(anotherRun)).capabilities.canPropose, true);
});

test('current source, both approvals, review and exact engineering projection are mandatory before reservation', async t => {
  let calls = 0; const f = await fixture(t, { dependencies: { createModel: fakeModel(async () => { calls++; assert.fail(); }) } });
  const original = structuredClone(f.data);
  const mutations = [data => { data.run.workflowVersion = 1; }, data => { data.run.sourceSuperseded = true; }, data => { data.project.currentSourceRevision = 'a'.repeat(64); },
    data => { data.project.sourceGeneration++; }, data => { data.run.sourceSnapshot.content += '变更'; }, data => { data.run.approvals.spec = null; }, data => { data.run.approvals.plan = null; },
    data => { data.run.review.passed = false; }, data => { data.run.review.issues.push('未处理问题'); }, data => { data.run.engineeringPlan.hash = 'a'.repeat(64); },
    data => { data.run.tasks[0].description += '篡改'; }, data => { delete data.run.engineeringPlan; }, data => { data.run.spec.title += '未批准'; },
    data => { data.run.status = 'failed'; }, data => { data.run.stages.push({ id: 'tasks', status: 'running' }); }];
  for (const mutate of mutations) {
    Object.assign(f.data, structuredClone(original)); mutate(f.data);
    const state = await f.service.list(ids); assert.equal(state.capabilities.canPropose, false); assert.equal(state.proposals.length, 0);
    await assert.rejects(f.service.propose({ ...ids, contractRevision: state.capabilities.contractRevision }), error => error.status === 409);
  }
  Object.assign(f.data, original); assert.equal((await f.service.list(ids)).capabilities.canPropose, true); assert.equal(calls, 0);
});

test('malformed persisted planning descriptors never execute getters or grant a model reservation', async t => {
  let invoked = 0, raw = planning(), calls = 0;
  const f = await fixture(t, { getPlanning: () => raw, dependencies: { createModel: fakeModel(async () => { calls++; assert.fail(); }) } });
  const mutations = [value => { Object.defineProperty(value.run.spec, 'title', { enumerable: true, get() { invoked++; return '访问器'; } }); },
    value => { Object.defineProperty(value.project, 'sourceGeneration', { enumerable: true, get() { invoked++; return 0; } }); },
    value => { value.run.spec.toJSON = () => { invoked++; return {}; }; }, value => { value.run.spec.self = value.run.spec; }];
  for (const mutate of mutations) { raw = planning(); mutate(raw); const state = await f.service.list(ids); assert.equal(state.capabilities.canPropose, false);
    await assert.rejects(f.service.propose({ ...ids, contractRevision: state.capabilities.contractRevision }), error => error.status === 409); }
  assert.equal(invoked, 0); assert.equal(calls, 0);
});

test('source and plan changes withdraw approval and late model publications without altering historical definitions', async t => {
  const f = await fixture(t); const row = await wait(f.service, (await propose(f.service)).id, 'draft');
  await f.service.approve(edit(row)); f.data.run.artifacts[0].content += '计划变更'; f.data.run.planRevision = planningRevision(f.data.run); f.data.run.approvals.plan.revision = f.data.run.planRevision;
  const old = (await f.service.list(ids)).proposals[0]; assert.equal(old.approved, false); assert.equal(old.current, false); assert.ok(Object.values(old.actions).every(v => !v));
  assert.deepEqual(old.proposal, row.proposal); await assert.rejects(f.service.approve(edit(row)), code('stale_revision'));
  const entered = deferred(), released = deferred();
  const g = await fixture(t, { dependencies: { createModel: fakeModel(async input => { entered.resolve(); await released.promise; await input.onReceipt(receipt()); return result(); }) } });
  const next = await propose(g.service); await entered.promise; g.data.run.sourceSuperseded = true; g.data.project.sourceGeneration++;
  released.resolve(); const stale = await wait(g.service, next.id, row => !['generating', 'cancel_requested'].includes(row.status));
  assert.equal(stale.status, 'stale'); assert.equal(stale.proposal, null); assert.equal(stale.receiptState, 'saved'); assert.deepEqual(stale.usage, { inputTokens: 7, outputTokens: 11 });
});

test('safe request copy rejects getters, toJSON, cycles, symbols, sparse arrays, nonfinite and capability fields without invoking them', async t => {
  const f = await fixture(t); const row = await wait(f.service, (await propose(f.service)).id, 'draft'); let invoked = 0;
  const requests = [];
  const getter = edit(row, { proposal: proposal() }); Object.defineProperty(getter, 'proposal', { enumerable: true, get() { invoked++; return proposal(); } }); requests.push(getter);
  for (const mutate of [p => { p.toJSON = () => { invoked++; }; }, p => { p.self = p; }, p => { p[Symbol('cap')] = 1; }, p => { delete p.steps[0]; }, p => { p.name = Infinity; },
    p => { Object.setPrototypeOf(p, { fake: true }); }, p => { p.steps.map = () => { invoked++; }; }, p => { p.name = '\ud800'; }, p => { p.name = 'x'.repeat(512 * 1024); },
    p => { p.passed = true; }, p => { p.commands = ['echo fake']; }, p => { p.steps[0].request.path = 'https://external.invalid'; }, p => { p.steps[0].requirementIds = ['UNKNOWN']; }]) {
    const p = proposal(); mutate(p); requests.push(edit(row, { proposal: p }));
  }
  const nested = proposal(); Object.defineProperty(nested.steps[0], 'request', { enumerable: true, get() { invoked++; return {}; } }); requests.push(edit(row, { proposal: nested }));
  for (const input of requests) await assert.rejects(f.service.revise(input), error => error.status === 400);
  for (const field of ['dependencies', 'filename', 'path', 'manifest', 'passed', 'signal']) await assert.rejects(f.service.propose({ ...ids, contractRevision: 'x', [field]: true }), code('invalid_input'));
  assert.equal(invoked, 0); assert.equal((await f.service.list(ids)).proposals[0].revision, row.revision);
});

test('request and config snapshots are copied before first await, including revisions and feedback', async t => {
  const gate = deferred(); let blocking = false;
  const f = await fixture(t, { getPlanning: () => blocking ? gate.promise : planning() }); const row = await wait(f.service, (await propose(f.service)).id, 'draft');
  blocking = true; const request = edit(row, { proposal: proposal('合法修订') }); const pending = f.service.revise(request);
  request.proposal.name = '迟到变更'; request.feedback = '迟到反馈'; request.revision = 'old'; gate.resolve(planning());
  const revised = (await pending).proposal; assert.equal(revised.proposal.name, '合法修订'); assert.equal(revised.history.at(-1).feedback, '人工核对当前结构');
  let getter = 0; const invalid = { rootDir: f.rootDir, getPlanning: () => planning() }; Object.defineProperty(invalid, 'config', { enumerable: true, get() { getter++; return config; } });
  await assert.rejects(createVerificationPlanningService(invalid)); assert.equal(getter, 0);
  for (const options of [{ maxAttempts: null }, { timeoutMs: null }, { cleanupMs: null }, { config: null }, { dependencies: null }]) await assert.rejects(createVerificationPlanningService({ ...f.base, ...options }));
});

test('receipt/result mismatch, missing receipt, non-stop, unknown policy and invalid DSL fail closed', async t => {
  const cases = [async () => result(), async input => { await input.onReceipt(receipt()); return result(proposal('不一致')); },
    async input => { await input.onReceipt(receipt(undefined, { finishReason: 'length' })); return result(); },
    async input => { await input.onReceipt(receipt()); return result(undefined, { policyHash: 'a'.repeat(64) }); },
    async input => { const p = proposal(); p.passed = true; await input.onReceipt(receipt(p)); return result(p); },
    async input => { await input.onReceipt(receipt()); await input.onReceipt(receipt()); return result(); }];
  for (const [index, behavior] of cases.entries()) {
    const f = await fixture(t, { dependencies: { createModel: fakeModel(behavior) } }); const row = await wait(f.service, (await propose(f.service)).id, row => row.status !== 'generating');
    assert.equal(row.status, index === 0 ? 'reconciliation_required' : 'failed'); assert.equal(row.proposal, null); assert.equal(row.approval, null); assert.equal(row.actions.canApprove, false);
  }
});

test('caught receipt boundary violations remain fatal even when provider returns the first valid proposal', async t => {
  let getters = 0;
  const getter = receipt(); Object.defineProperty(getter, 'content', { enumerable: true, get() { getters++; return 'must not execute'; } });
  for (const invalid of [receipt(), undefined, { content: 'malformed' }, receipt(undefined, { usage: { inputTokens: -1, outputTokens: null } }), getter]) {
    const f = await fixture(t, { dependencies: { createModel: fakeModel(async input => {
      await input.onReceipt(receipt()); await assert.rejects(input.onReceipt(invalid)); return result();
    }) } });
    const row = await wait(f.service, (await propose(f.service)).id, value => value.status !== 'generating');
    assert.equal(row.status, 'failed'); assert.equal(row.errorCode, 'receipt_failed'); assert.equal(row.proposal, null); assert.equal(row.approved, false); assert.equal(row.actions.canApprove, false);
    assert.equal(row.receiptState, 'saved'); assert.ok(row.receipt.sha256); assert.deepEqual(row.usage, { inputTokens: 7, outputTokens: 11 }); assert.equal(row.finishReason, 'stop');
    await assert.rejects(f.service.approve(edit(row)), error => error.status === 409);
  }
  assert.equal(getters, 0);
  const f = await fixture(t, { dependencies: { createModel: fakeModel(async input => {
    await assert.rejects(input.onReceipt({ content: 'invalid first receipt' }));
    await input.onReceipt(receipt()).catch(() => {}); return result();
  }) } });
  const row = await wait(f.service, (await propose(f.service)).id, value => value.status !== 'generating');
  assert.equal(row.status, 'reconciliation_required'); assert.equal(row.errorCode, 'receipt_failed'); assert.equal(row.proposal, null);
  assert.equal((await f.service.list(ids)).capabilities.canPropose, false);
  assert.equal(row.receiptState, 'not_received'); assert.deepEqual(row.usage, { inputTokens: null, outputTokens: null });
});

test('caught late receipt violation during final planning read cannot publish a draft', async t => {
  const finalEntered = deferred(), finalRead = deferred(); let reads = 0, captured;
  const f = await fixture(t, { getPlanning: () => ++reads === 3 ? (finalEntered.resolve(), finalRead.promise) : planning(),
    dependencies: { createModel: fakeModel(async input => { captured = input; await input.onReceipt(receipt()); return result(); }) } });
  const contractRevision = (await f.service.list(ids)).capabilities.contractRevision; reads = 0;
  const reservation = (await f.service.propose({ ...ids, contractRevision })).proposal;
  await finalEntered.promise; await assert.rejects(captured.onReceipt(receipt())); finalRead.resolve(planning());
  const row = await wait(f.service, reservation.id, value => value.status !== 'generating');
  assert.equal(row.status, 'failed'); assert.equal(row.errorCode, 'receipt_failed'); assert.equal(row.proposal, null); assert.equal(row.receiptState, 'saved'); assert.deepEqual(row.usage, { inputTokens: 7, outputTokens: 11 });
});

test('explicit source generations reject malformed values before reservation and before human approval', async t => {
  let calls = 0; const f = await fixture(t, { dependencies: { createModel: fakeModel(async input => { calls++; await input.onReceipt(receipt()); return result(); }) } });
  const original = structuredClone(f.data), bad = [-1, null, 0.5, NaN, Infinity, '0', false, {}, Number.MAX_SAFE_INTEGER + 1];
  for (const side of ['run', 'project']) for (const value of bad) {
    Object.assign(f.data, structuredClone(original)); delete f.data.project.sourceGeneration; delete f.data.run.sourceGeneration; f.data[side].sourceGeneration = value;
    const state = await f.service.list(ids); assert.equal(state.capabilities.canPropose, false, `${side}/${String(value)}`); assert.equal(state.proposals.length, 0);
    await assert.rejects(f.service.propose({ ...ids, contractRevision: state.capabilities.contractRevision }), error => error.status === 409);
  }
  assert.equal(calls, 0); Object.assign(f.data, structuredClone(original));
  const row = await wait(f.service, (await propose(f.service)).id, 'draft');
  for (const mutate of [data => { data.run.sourceGeneration = null; }, data => { delete data.project.sourceGeneration; data.run.sourceGeneration = -1; },
    data => { data.project.sourceGeneration = '0'; }, data => { data.project.sourceGeneration = 1; }, data => { data.project.currentSourceRevision = 'a'.repeat(64); }, data => { data.run.sourceSuperseded = true; }]) {
    Object.assign(f.data, structuredClone(original)); mutate(f.data); const old = (await f.service.list(ids)).proposals[0];
    assert.equal(old.current, false); assert.equal(old.approved, false); assert.equal(old.actions.canApprove, false);
    await assert.rejects(f.service.approve(edit(row)), error => error.status === 409);
  }
  assert.equal(calls, 1); Object.assign(f.data, original); assert.equal((await f.service.approve(edit(row))).proposal.approved, true);
});

test('only missing or undefined legacy generations default to zero and matched safe generations retain their real binding', async t => {
  for (const [projectGeneration, runGeneration] of [[undefined, undefined], [undefined, 0], [0, undefined], [0, 0], [7, 7], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]]) {
    const f = await fixture(t); f.data.project.sourceGeneration = projectGeneration; f.data.run.sourceGeneration = runGeneration;
    const row = await wait(f.service, (await propose(f.service)).id, 'draft'); assert.equal(row.binding.sourceGeneration, runGeneration === undefined ? 0 : runGeneration);
    assert.equal((await f.service.approve(edit(row))).proposal.approved, true);
  }
  const f = await fixture(t); delete f.data.project.sourceGeneration; delete f.data.run.sourceGeneration;
  const row = await wait(f.service, (await propose(f.service)).id, 'draft'); assert.equal(row.binding.sourceGeneration, 0);
  f.data.run.sourceGeneration = 1; assert.equal((await f.service.list(ids)).proposals[0].current, false);
});

test('malformed/credential escaped outputs remain private and usage unknown stays null; no automatic format retry', async t => {
  for (const content of ['{"version":', JSON.stringify(proposal()).replace('资源HTTP测试', [...config.apiKey].map(c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''))]) {
    let calls = 0;
    const f = await fixture(t, { dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async () => { calls++; return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }], usage: { prompt_tokens: 'unknown', completion_tokens: -1 } })); } }) } });
    const row = await wait(f.service, (await propose(f.service)).id, row => row.status !== 'generating');
    assert.equal(row.status, 'failed'); assert.equal(calls, 1); assert.equal(row.proposal, null); assert.deepEqual(row.usage, { inputTokens: null, outputTokens: null }); assert.equal(row.receiptState, 'saved');
    const files = await readdir(path.join(f.rootDir, 'receipts')), stored = await readFile(path.join(f.rootDir, 'receipts', files[0]), 'utf8');
    assert.equal(stored.includes(config.apiKey), false); if (content.includes('\\u')) { assert.equal(row.errorCode, 'credential_response'); assert.equal(stored.includes('\\\\u006f'), false); }
  }
});

test('known credentials in approved input or feedback are rejected locally before any model dispatch', async t => {
  let calls = 0; const f = await fixture(t, { dependencies: { createModel: fakeModel(async () => { calls++; assert.fail(); }) } });
  f.data.run.spec.title = config.apiKey; f.data.run.specRevision = contentRevision(f.data.run.spec); f.data.run.approvals.spec.revision = f.data.run.specRevision;
  f.data.run.engineeringPlan = validateEngineeringPlan({ spec: f.data.run.spec, binding: { ...ids, specRevision: f.data.run.specRevision }, proposal: f.data.run.engineeringPlan.proposal });
  f.data.run.tasks = engineeringTasks(f.data.run.engineeringPlan); f.data.run.planRevision = planningRevision(f.data.run); f.data.run.approvals.plan = { revision: f.data.run.planRevision, specRevision: f.data.run.specRevision };
  await assert.rejects(propose(f.service), code('credential_response')); assert.equal(calls, 0); assert.equal((await f.service.list(ids)).proposals.length, 0);
  const g = await fixture(t); const row = await wait(g.service, (await propose(g.service)).id, 'draft'); await assert.rejects(g.service.approve(edit(row, { feedback: config.apiKey })), code('credential_response'));
});

for (const mode of ['reset', 'truncated', 'rejected-stream', 'invalid-json', 'http-rejection']) test(`native transport ${mode} releases a slot only with complete response evidence`, async t => {
  const unfinished = ['reset', 'truncated', 'rejected-stream'].includes(mode);
  const f = await fixture(t, { dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async () => {
    if (mode === 'reset') throw Object.assign(new Error('private upstream reset'), { code: 'ECONNRESET' });
    if (mode === 'invalid-json') return new Response('{ invalid json');
    if (mode === 'http-rejection') return new Response('denied', { status: 401 });
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); controller.error(new Error('private stream interrupted')); } }), { status: mode === 'rejected-stream' ? 401 : 200 });
  } }) } });
  const row = await wait(f.service, (await propose(f.service)).id, value => !['generating', 'cancel_requested'].includes(value.status));
  assert.equal(row.status, unfinished ? 'reconciliation_required' : 'failed');
  assert.equal(row.dispatched, true); assert.equal(row.proposal, null); assert.deepEqual(row.usage, { inputTokens: null, outputTokens: null });
  assert.equal((await f.service.list(ids)).capabilities.canPropose, !unfinished);
  if (unfinished) await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => true), code('project_busy'));
  else assert.equal(await f.service.withProjectCheckpoint(ids.projectId, () => true), true);
  await f.service.shutdown(); const reopened = await f.open();
  assert.equal((await reopened.list(ids)).capabilities.canPropose, !unfinished);
});

for (const replacementDisconnects of [false, true]) test(`an explicitly replaced repair preserves the original unknown request (${replacementDisconnects ? 'replacement interrupted' : 'replacement accepted'})`, async t => {
  const invalid = proposal(); invalid.steps[0].request.method = 'CONNECT';
  const browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', op: 'goto', path: '/', session: 'visitor', requirementIds: ['R1'] },
    { id: 'see', op: 'visible', testId: 'resources', value: true, session: 'visitor', requirementIds: ['R1'] },
  ] };
  const requests = [];
  const f = await fixture(t, { dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async (_url, request) => {
    requests.push(JSON.parse(JSON.parse(request.body).messages.at(-1).content));
    const attempt = requests.length;
    if (attempt === 2 || attempt === 3 && replacementDisconnects) throw new Error('transport disconnected');
    const body = attempt === 1 ? invalid : { ...proposal(), browser };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(body) } }],
      usage: { prompt_tokens: 7, completion_tokens: 11 } });
  } }) } });
  const original = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(original.errorCode, 'invalid_model_response');
  assert.equal(original.receiptState, 'saved');
  const unknown = await wait(f.service, (await propose(f.service)).id, 'reconciliation_required');
  assert.equal(unknown.repairOf, original.id);
  assert.equal(unknown.active, true);
  await f.service.shutdown();
  const service = await f.open();
  const { capabilities, proposals: before } = await service.list(ids);
  assert.equal(capabilities.canPropose, false);
  assert.equal(capabilities.canImportDefinition, false);
  assert.deepEqual(capabilities.interruptedRepair, { proposalId: unknown.id, repairOf: original.id });
  assert.equal(requests.length, 2);
  await assert.rejects(propose(service), code('project_busy'));
  const input = { ...ids, contractRevision: capabilities.contractRevision };
  await assert.rejects(service.propose(input, { supersedeProposalId: unknown.id, previousProposalId: unknown.id }), code('stale_retry_source'));
  const receiptPath = path.join(f.rootDir, 'receipts', `${original.id}.json`);
  const savedReceipt = await readFile(receiptPath);
  await writeFile(receiptPath, '{}');
  assert.equal((await service.list(ids)).capabilities.interruptedRepair, undefined);
  await assert.rejects(service.propose(input, { supersedeProposalId: unknown.id, previousProposalId: original.id }), code('invalid_retry_receipt'));
  assert.equal(requests.length, 2);
  await writeFile(receiptPath, savedReceipt);
  const options = { supersedeProposalId: unknown.id, previousProposalId: original.id };
  const concurrent = await Promise.allSettled([service.propose(input, options), service.propose(input, options)]);
  const [winner] = concurrent.filter(item => item.status === 'fulfilled');
  assert.equal(concurrent.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(item => item.status === 'rejected').reason.code, 'stale_retry_source');
  const replacement = await wait(service, winner.value.proposal.id, replacementDisconnects ? 'reconciliation_required' : 'draft');
  assert.equal(replacement.repairOf, original.id);
  assert.equal(replacement.supersedesUnconfirmed, unknown.id);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].repair, { fromProposalId: original.id, proposal: invalid });
  const latest = await service.list(ids);
  assert.deepEqual(latest.proposals.find(row => row.id === unknown.id), { ...before.at(-1), active: false, current: !replacementDisconnects });
  assert.deepEqual(latest.proposals.find(row => row.id === unknown.id).usage, { inputTokens: null, outputTokens: null });
  assert.equal(latest.capabilities.interruptedRepair, undefined);
  if (replacementDisconnects) {
    await assert.rejects(service.propose(input, { supersedeProposalId: replacement.id, previousProposalId: original.id }), code('stale_retry_source'));
    assert.equal((await service.list(ids)).capabilities.canPropose, false);
  } else {
    assert.equal((await service.approve(edit(replacement))).proposal.approved, true);
  }
});

test('unbranded provider error fields cannot forge native response completion', async t => {
  const f = await fixture(t, { dependencies: { createModel: fakeModel(async () => { throw Object.assign(new Error('synthetic failure'), { code: 'transport_error', dispatched: false, responseComplete: true, remoteConfirmed: true }); }) } });
  const row = await wait(f.service, (await propose(f.service)).id, 'reconciliation_required');
  assert.equal(row.dispatched, true); assert.equal((await f.service.list(ids)).capabilities.canPropose, false);
});

test('native configuration rejection before fetch does not strand the project as an unknown request', async t => {
  let calls = 0;
  const f = await fixture(t, { config: { ...config, baseUrl: 'not a URL' }, dependencies: { createModel: options => createVerificationModel({ ...options,
    fetchImpl: async () => { calls++; throw new Error('must not send'); } }) } });
  const row = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(calls, 0); assert.equal(row.errorCode, 'invalid_input');
  assert.equal((await f.service.list(ids)).capabilities.canPropose, true);
  assert.equal(await f.service.withProjectCheckpoint(ids.projectId, () => true), true);
  await f.service.shutdown(); const reopened = await f.open();
  assert.equal((await reopened.list(ids)).capabilities.canPropose, true);
});

for (const interruption of ['cancel', 'timeout']) test(`actual HTTP adapter ${interruption} cannot confirm remote stop from a settled local Promise`, async t => {
  const entered = deferred();
  const f = await fixture(t, { timeoutMs: interruption === 'timeout' ? 250 : 2000, cleanupMs: 30, dependencies: {
    createModel: options => createVerificationModel({ ...options, fetchImpl: async (_url, request) => {
      entered.resolve();
      return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('local transport aborted without remote acknowledgement')), { once: true }));
    } }),
  } });
  const row = await propose(f.service); await entered.promise;
  if (interruption === 'cancel') await f.service.cancel({ ...ids, proposalId: row.id });
  const stopped = await wait(f.service, row.id, 'reconciliation_required');
  assert.equal(stopped.dispatched, true); assert.equal(stopped.proposal, null);
  assert.deepEqual(stopped.usage, { inputTokens: null, outputTokens: null });
  assert.equal(stopped.errorCode, interruption === 'cancel' ? 'cancelled' : 'model_timeout');
  await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => true), code('project_busy'));
  assert.equal((await f.service.list(ids)).capabilities.canPropose, false);
  assert.equal((await f.service.list(ids)).capabilities.interruptedRepair, undefined);
  await f.service.shutdown(); const reopened = await f.open();
  const persisted = (await reopened.list(ids)).proposals[0];
  assert.equal(persisted.status, 'reconciliation_required');
  assert.equal(persisted.errorCode, stopped.errorCode);
  assert.equal((await reopened.list(ids)).capabilities.canPropose, false);
});

test('cancellation before dispatch confirms local stop without leaving a remote request slot', async t => {
  const gate = deferred(), entered = deferred(); let reads = 0, modelCalls = 0;
  const f = await fixture(t, { getPlanning: () => { if (++reads === 3) { entered.resolve(); return gate.promise; } return planning(); },
    dependencies: { createModel: fakeModel(async input => { modelCalls++; await input.onReceipt(receipt()); return result(); }) } });
  const row = await propose(f.service); await entered.promise;
  await f.service.cancel({ ...ids, proposalId: row.id });
  const stopped = await wait(f.service, row.id, 'cancelled');
  assert.equal(stopped.dispatched, false); assert.equal(modelCalls, 0);
  gate.resolve(planning()); await tick();
  assert.equal((await f.service.list(ids)).capabilities.canPropose, true);
  assert.equal(await f.service.withProjectCheckpoint(ids.projectId, () => 'safe'), 'safe');
});

test('cooperative local cancellation keeps remote status unknown and consumed attempt metadata', async t => {
  const entered = deferred(); const f = await fixture(t, { dependencies: { createModel: fakeModel(input => { entered.resolve(); return new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(new Error('private provider detail')), { once: true })); }) } });
  const row = await propose(f.service); await entered.promise;
  const requested = (await f.service.cancel({ ...ids, proposalId: row.id })).proposal; assert.equal(requested.status, 'cancel_requested');
  const stopped = await wait(f.service, row.id, 'reconciliation_required'); assert.equal(stopped.proposal, null); assert.equal(stopped.dispatched, true); assert.deepEqual(stopped.usage, { inputTokens: null, outputTokens: null });
  assert.equal((await f.service.list(ids)).capabilities.canPropose, false);
  await assert.rejects(propose(f.service), code('project_busy')); await assert.rejects(f.service.cancel({ ...ids, proposalId: row.id }), code('not_running'));
});

test('total deadline includes private receipt writes; uncooperative model/writer retains unknown slot and cannot publish late', async t => {
  // Reach the intended boundary before advancing the same 70 ms deadline.
  // Real disk scheduling under the full native suite must not decide whether
  // this test exercises a pending writer or a pre-dispatch timeout instead.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const release = deferred(), late = deferred(), written = deferred(), modelEnded = deferred(); let entered = false, input;
  const pump = async (read, advance = false) => { const end = performance.now() + 5000; for (;;) { const value = await read(); if (value) return value;
    assert.ok(performance.now() < end, 'bounded fixture boundary was not reached'); await tick(); if (advance) t.mock.timers.tick(1); } };
  try {
  const f = await fixture(t, { timeoutMs: 70, cleanupMs: 15, dependencies: { writeReceipt: async ({ filename, contents }) => { entered = true; await release.promise; await writeFile(filename, contents, { flag: 'wx', mode: 0o600 }); written.resolve(); } } });
  const reserved = await propose(f.service); await pump(() => entered); t.mock.timers.tick(70);
  const row = await pump(async () => { const row = (await f.service.list(ids)).proposals.find(row => row.id === reserved.id); return row?.status === 'reconciliation_required' && row; }, true);
  assert.equal(row.receiptState, 'unknown'); assert.equal(row.errorCode, 'model_timeout'); assert.deepEqual(row.usage, { inputTokens: 7, outputTokens: 11 });
  await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => true), code('project_busy')); await assert.rejects(propose(f.service), code('project_busy'));
  release.resolve(); let writeFinished = false; written.promise.then(() => { writeFinished = true; }); await pump(() => writeFinished); await tick(); assert.equal((await f.service.list(ids)).proposals[0].status, 'reconciliation_required');
  assert.equal((await f.service.list(ids)).proposals[0].proposal, null);
  const g = await fixture(t, { timeoutMs: 70, cleanupMs: 15, dependencies: { createModel: fakeModel(async value => { input = value; try { await late.promise; await value.onReceipt(receipt()); return result(); } finally { modelEnded.resolve(); } }) } });
  const next = await propose(g.service); await pump(() => input); t.mock.timers.tick(70);
  await pump(async () => (await g.service.list(ids)).proposals.find(row => row.id === next.id)?.status === 'reconciliation_required', true);
  await assert.rejects(input.onReceipt(receipt())); late.resolve(); let modelFinished = false; modelEnded.promise.then(() => { modelFinished = true; }); await pump(() => modelFinished); await tick(); assert.equal((await g.service.list(ids)).proposals[0].proposal, null); assert.deepEqual(await readdir(path.join(g.rootDir, 'receipts')), []);
  } finally { release.resolve(); late.resolve(); t.mock.timers.reset(); }
});

test('receipt sink failure is sanitized and a settled local timeout cannot release a remote request', async t => {
  const f = await fixture(t, { dependencies: { writeReceipt: async () => { throw new Error(config.apiKey + ' C:/private/provider'); } } });
  const row = await wait(f.service, (await propose(f.service)).id, 'failed'); assert.equal(row.receiptState, 'failed'); assert.equal(row.errorCode, 'receipt_failed'); assert.equal(JSON.stringify(row).includes(config.apiKey), false);
  const g = await fixture(t, { timeoutMs: 70, cleanupMs: 15, dependencies: { createModel: fakeModel(input => new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }))) } });
  const timed = await wait(g.service, (await propose(g.service)).id, 'reconciliation_required'); assert.equal(timed.errorCode, 'model_timeout'); assert.equal((await g.service.list(ids)).capabilities.canPropose, false);
});

test('pending planning admission blocks checkpoint synchronously; different projects and callback errors remain independent', async t => {
  const gate = deferred(); let block = false;
  const f = await fixture(t, { getPlanning: (pid, rid) => block && pid === ids.projectId ? gate.promise : planning(pid, rid) });
  const contractRevision = (await f.service.list(ids)).capabilities.contractRevision; block = true;
  const pending = f.service.propose({ ...ids, contractRevision });
  await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => true), code('project_busy'));
  assert.equal(await f.service.withProjectCheckpoint('other-project', () => 42), 42);
  gate.resolve(planning()); const row = (await pending).proposal; await wait(f.service, row.id, 'draft'); block = false;
  const error = new Error('trusted callback failure'); await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => { throw error; }), e => e === error);
  assert.equal(await f.service.withProjectCheckpoint(ids.projectId, async () => 'released'), 'released');
});

test('checkpoint in-flight lists and multiple history rows cannot restore old approvals after source publication', async t => {
  const gate = deferred(); let block = false;
  const f = await fixture(t, { getPlanning: () => block ? gate.promise : f.data });
  const first = await wait(f.service, (await propose(f.service)).id, 'draft'); await f.service.approve(edit(first));
  const second = await wait(f.service, (await propose(f.service)).id, 'draft'); await f.service.approve(edit(second));
  block = true; const oldRead = f.service.list(ids), hold = deferred();
  const checkpoint = f.service.withProjectCheckpoint(ids.projectId, async () => { await hold.promise; f.data.run.sourceSuperseded = true; f.data.project.sourceGeneration++; });
  await assert.rejects(f.service.propose({ ...ids, contractRevision: 'old' }), code('project_checkpoint'));
  await assert.rejects(f.service.approve(edit(second)), code('project_checkpoint'));
  hold.resolve(); await checkpoint; gate.resolve(planning()); const stale = await oldRead;
  assert.equal(stale.capabilities.canPropose, false); for (const row of stale.proposals) { assert.equal(row.approved, false); assert.equal(row.current, false); assert.ok(Object.values(row.actions).every(value => !value)); }
  block = false; assert.equal((await f.service.list(ids)).capabilities.canPropose, false);
});

test('asynchronous human action keeps checkpoint busy, and concurrent revisions cannot approve a stale body', async t => {
  const gate = deferred(); let block = false;
  const f = await fixture(t, { getPlanning: () => block ? gate.promise : planning() }); const row = await wait(f.service, (await propose(f.service)).id, 'draft');
  block = true; const first = f.service.revise(edit(row, { proposal: proposal('新定义') })), second = f.service.approve(edit(row));
  await assert.rejects(f.service.withProjectCheckpoint(ids.projectId, () => true), code('project_busy')); gate.resolve(planning());
  const values = await Promise.allSettled([first, second]); assert.equal(values[0].status, 'fulfilled'); assert.equal(values[1].status, 'rejected'); assert.equal(values[1].reason.code, 'stale_revision');
});

test('shutdown rejects new work, bounds uncooperative model/read cleanup and waits existing checkpoint callback', async t => {
  const release = deferred(), entered = deferred(); const f = await fixture(t);
  const checkpoint = f.service.withProjectCheckpoint(ids.projectId, async () => { entered.resolve(); await release.promise; return 'original value'; }); await entered.promise;
  let finished = false; const shutdown = f.service.shutdown().then(() => { finished = true; }); await tick(); assert.equal(finished, false);
  await assert.rejects(f.service.withProjectCheckpoint('another', () => true), code('shutting_down')); await assert.rejects(f.service.list(ids), code('shutting_down'));
  release.resolve(); assert.equal(await checkpoint, 'original value'); await shutdown;
  const g = await fixture(t, { timeoutMs: 1000, cleanupMs: 15, dependencies: { createModel: fakeModel(() => new Promise(() => {})) } }); await propose(g.service); await tick();
  const start = Date.now(); await g.service.shutdown(); assert.ok(Date.now() - start < 500);
  const reopened = await g.open(); assert.equal((await reopened.list(ids)).proposals[0].status, 'reconciliation_required');
  const held = deferred(); let block = false; const h = await fixture(t, { getPlanning: () => block ? held.promise : planning() }); block = true;
  const pending = h.service.list(ids); const rejected = assert.rejects(pending, error => ['operation_stopped', 'shutting_down'].includes(error.code)); await h.service.shutdown(); await rejected;
});

test('single-owner restart preserves unresolved attempts and prevents late former owner receipt or publication', async t => {
  const entered = deferred(), release = deferred(); let captured;
  const f = await fixture(t, { timeoutMs: 2000, dependencies: { createModel: fakeModel(async input => { captured = input; entered.resolve(); await release.promise; await input.onReceipt(receipt()); return result(); }) } });
  const row = await propose(f.service); await entered.promise;
  await assert.rejects(createVerificationPlanningService(f.base), code('owner_active'));
  const replacement = await f.open({ dependencies: { createModel: fakeModel(), isProcessAlive: () => false } });
  const interrupted = (await replacement.list(ids)).proposals[0]; assert.equal(interrupted.status, 'reconciliation_required'); assert.equal(interrupted.proposal, null);
  await assert.rejects(captured.onReceipt(receipt()), code('stale_owner')); await assert.rejects(f.service.list(ids), code('stale_owner'));
  release.resolve(); await pause(20); assert.equal((await replacement.list(ids)).proposals[0].status, 'reconciliation_required'); assert.deepEqual(await readdir(path.join(f.rootDir, 'receipts')), []);
  await assert.rejects(replacement.withProjectCheckpoint(ids.projectId, () => true), code('project_busy')); await assert.rejects(propose(replacement), code('project_busy'));
  assert.equal(interrupted.id, row.id); assert.deepEqual(interrupted.usage, { inputTokens: null, outputTokens: null });
});

test('stored policy binds current implementation and metadata-only SQLite does not contain original receipt content', async t => {
  const f = await fixture(t); const row = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.match(verificationPlanningPolicy.hash, /^[a-f0-9]{64}$/u); assert.equal(row.binding.policyHash, verificationPlanningPolicy.hash); assert.equal(row.policyHash, verificationPlanningPolicy.hash);
  const db = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'), { readOnly: true });
  try { const columns = db.prepare('PRAGMA table_info(proposals)').all().map(column => column.name); assert.equal(columns.includes('content'), false); assert.equal(columns.includes('receipt_path'), false);
    const stored = db.prepare('SELECT * FROM proposals WHERE id=?').get(row.id); assert.equal(stored.receipt_hash, row.receipt.sha256); assert.equal(stored.receipt_bytes, row.receipt.bytes); assert.equal(JSON.parse(stored.snapshot).context.task.title, '资源服务');
  } finally { db.close(); }
});

test('paid admission revision changes with endpoint, model and request timeout and excludes private endpoint text from DTO', async t => {
  const f = await fixture(t), original = (await f.service.list(ids)).capabilities.contractRevision; await f.service.shutdown();
  for (const extra of [{ config: { ...config, baseUrl: 'https://different.synthetic.invalid/v1' } }, { config: { ...config, model: 'different-model' } }, { timeoutMs: 1500 }]) {
    const current = await f.open(extra), listing = await current.list(ids); assert.notEqual(listing.capabilities.contractRevision, original);
    assert.equal(JSON.stringify(listing).includes('synthetic.invalid'), false); await assert.rejects(current.propose({ ...ids, contractRevision: original }), code('contract_changed')); await current.shutdown();
  }
});

test('manual import after a completed failed model preserves its charges and remains independent of future model requests', async t => {
  let calls = 0;
  const f = await fixture(t, { dependencies: { createModel: fakeModel(async input => {
    calls++;
    await input.onReceipt(receipt(proposal(), { finishReason: 'length' }));
    throw Object.assign(new Error('complete truncated synthetic response'), { code: 'abnormal_finish' });
  }) } });
  const failed = await wait(f.service, (await propose(f.service)).id, 'failed');
  const bytes = await readFile(path.join(f.rootDir, 'receipts', failed.id + '.json'));
  const row = await importManual(f.service);
  assert.equal(row.origin, 'manual'); assert.equal(row.status, 'draft'); assert.equal(row.approved, false); assert.equal(row.executed, false);
  assert.equal(row.attempt, 2); assert.equal(row.model, null); assert.equal(row.finishReason, null); assert.deepEqual(row.usage, { inputTokens: 0, outputTokens: 0 });
  assert.equal(row.dispatched, false); assert.equal(row.receiptState, 'not_applicable'); assert.equal(row.receipt, null); assert.equal(row.history[0].status, 'imported');
  const listed = await f.service.list(ids); assert.deepEqual(listed.proposals[0], failed); assert.equal(listed.proposals[0].origin, 'model');
  assert.deepEqual(await readFile(path.join(f.rootDir, 'receipts', failed.id + '.json')), bytes); assert.equal(calls, 1);
  assert.equal(listed.capabilities.canPropose, true); assert.equal(listed.capabilities.manualBudget.remainingDefinitions, 19);
  await f.service.shutdown(); const reopened = await f.open(); assert.equal((await reopened.list(ids)).proposals[1].origin, 'manual');
  assert.equal((await reopened.list(ids)).capabilities.canPropose, true); assert.equal(calls, 1);
  const retried = await wait(reopened, (await propose(reopened)).id, 'failed');
  assert.equal(retried.attempt, 3); assert.equal(retried.repairOf, failed.id); assert.equal(calls, 2);
});

test('unconfigured model still permits a guarded manual draft and never mints approval or private model receipts', async t => {
  let calls = 0;
  const f = await fixture(t, { config: { baseUrl: '', model: '', apiKey: '' }, dependencies: { createModel: () => { calls++; throw new Error('must not construct a model'); } } });
  const state = await f.service.list(ids); assert.equal(state.capabilities.canPropose, false); assert.equal(state.capabilities.canImportDefinition, true);
  const row = await importManual(f.service); assert.equal(row.origin, 'manual'); assert.equal(calls, 0); assert.deepEqual(await readdir(path.join(f.rootDir, 'receipts')), []);
  assert.throws(() => compileManifest({ proposal: row.proposal, requirements: ['R1'], binding: row.binding, approval: row.approval }));
  const db = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'), { readOnly: true });
  try { const stored = db.prepare('SELECT * FROM proposals WHERE id=?').get(row.id); assert.equal(stored.origin, 'manual'); assert.equal(stored.active, 0); assert.equal(JSON.parse(stored.history)[0].proposal.id, proposal().id); assert.equal(JSON.parse(stored.snapshot).context.binding.runId, ids.runId); } finally { db.close(); }
});

test('manual count is bounded separately and concurrent mixed admissions use MAX attempt without returning model fees', async t => {
  const f = await fixture(t);
  const settled = await Promise.allSettled(Array.from({ length: 21 }, (_, index) => importManual(f.service, proposal('人工 ' + index))));
  const rows = settled.filter(x => x.status === 'fulfilled').map(x => x.value); assert.equal(rows.length, 20);
  assert.equal(settled.filter(x => x.status === 'rejected').length, 1); assert.equal(settled.find(x => x.status === 'rejected').reason.code, 'manual_budget_exhausted');
  assert.deepEqual(rows.map(x => x.attempt).sort((a, b) => a - b), Array.from({ length: 20 }, (_, n) => n + 1));
  let state = await f.service.list(ids); assert.equal(state.capabilities.canPropose, true); assert.equal(state.capabilities.canImportDefinition, false); assert.equal(state.capabilities.manualBudget.remainingDefinitions, 0);
  for (let index = 0; index < 4; index++) { const row = await wait(f.service, (await propose(f.service)).id, 'draft'); assert.equal(row.attempt, 21 + index); assert.equal(row.origin, 'model'); }
  state = await f.service.list(ids); assert.equal(state.capabilities.canPropose, true); assert.equal(state.proposals.length, 24);
  await assert.rejects(importManual(f.service), code('manual_budget_exhausted'));
});

test('old proposals migrate to model origin with unchanged receipts and attempt attribution', async t => {
  const f = await fixture(t), row = await wait(f.service, (await propose(f.service)).id, 'draft');
  const receiptFile = path.join(f.rootDir, 'receipts', row.id + '.json'), receiptBytes = await readFile(receiptFile); await f.service.shutdown();
  const filename = path.join(f.rootDir, 'verification.sqlite'), old = new DatabaseSync(filename);
  let before; try { old.exec('ALTER TABLE proposals DROP COLUMN origin'); before = old.prepare('SELECT * FROM proposals').all().map(row => ({ ...row })); } finally { old.close(); }
  const reopened = await f.open(), migrated = new DatabaseSync(filename, { readOnly: true });
  try { const column = migrated.prepare('PRAGMA table_info(proposals)').all().find(c => c.name === 'origin'); assert.equal(column.notnull, 1); assert.equal(column.dflt_value, "'model'"); const after = migrated.prepare('SELECT * FROM proposals').all(); assert.equal(after[0].origin, 'model'); assert.deepEqual(after.map(({ origin, ...rest }) => rest), before); } finally { migrated.close(); }
  const state = await reopened.list(ids); assert.equal(state.proposals[0].id, row.id); assert.equal(state.proposals[0].origin, 'model'); assert.equal(state.capabilities.canPropose, true);
  assert.deepEqual(await readFile(receiptFile), receiptBytes);
  const manual = await importManual(reopened); assert.equal(manual.attempt, 2); assert.equal(manual.origin, 'manual');
});

test('manual import never bypasses active or unknown requests, including after owner recovery', async t => {
  const hold = deferred(), entered = deferred();
  const f = await fixture(t, { dependencies: { createModel: fakeModel(async () => { entered.resolve(); await hold.promise; throw new Error('local rejection without remote-stop evidence'); }) } });
  const pending = await propose(f.service); await entered.promise;
  assert.equal((await f.service.list(ids)).capabilities.canImportDefinition, false); await assert.rejects(importManual(f.service), code('project_busy'));
  hold.resolve(); await wait(f.service, pending.id, 'reconciliation_required'); await assert.rejects(importManual(f.service), code('project_busy'));
  await f.service.shutdown(); const reopened = await f.open(); assert.equal((await reopened.list(ids)).capabilities.canImportDefinition, false); await assert.rejects(importManual(reopened), code('project_busy'));
});

test('manual import requires exact contract, safe full DSL, secret-free feedback and ordinary unprivileged data', async t => {
  const f = await fixture(t), contractRevision = (await f.service.list(ids)).capabilities.contractRevision;
  const input = { ...ids, contractRevision, proposal: proposal(), feedback: '人工核对' };
  await assert.rejects(f.service.importDefinition({ ...input, contractRevision: 'old' }), code('contract_changed'));
  const invalid = proposal(); invalid.steps[0].requirementIds = ['unconfirmed']; await assert.rejects(f.service.importDefinition({ ...input, proposal: invalid }), code('invalid_proposal'));
  await assert.rejects(f.service.importDefinition({ ...input, feedback: config.apiKey }), code('credential_response'));
  await assert.rejects(f.service.importDefinition({ ...input, proposal: proposal(config.apiKey) }), code('credential_response'));
  for (const extra of [{ origin: 'model' }, { usage: { inputTokens: 0 } }, { approval: {} }, { passed: true }]) await assert.rejects(f.service.importDefinition({ ...input, ...extra }), error => error.status === 400);
  let accessed = false; const unsafe = { ...input }; Object.defineProperty(unsafe, 'proposal', { enumerable: true, get() { accessed = true; return proposal(); } });
  await assert.rejects(f.service.importDefinition(unsafe), error => error.status === 400); assert.equal(accessed, false); assert.equal((await f.service.list(ids)).proposals.length, 0);
});

test('manual import cannot cross planning approvals, source generations or a project checkpoint', async t => {
  const f = await fixture(t), initial = structuredClone(f.data);
  for (const mutate of [d => { d.run.approvals.plan = null; }, d => { d.run.approvals.spec = null; }, d => { d.project.sourceGeneration++; }, d => { d.run.sourceSuperseded = true; }]) {
    Object.assign(f.data, structuredClone(initial)); mutate(f.data); const state = await f.service.list(ids); assert.equal(state.capabilities.canImportDefinition, false);
    await assert.rejects(importManual(f.service), error => error.status === 409);
  }
  Object.assign(f.data, structuredClone(initial)); const hold = deferred(), entered = deferred();
  const checkpoint = f.service.withProjectCheckpoint(ids.projectId, async () => { entered.resolve(); await hold.promise; }); await entered.promise;
  try { assert.equal((await f.service.list(ids)).capabilities.canImportDefinition, false); await assert.rejects(importManual(f.service), code('project_checkpoint')); } finally { hold.resolve(); await checkpoint; }
  assert.equal((await f.service.list(ids)).proposals.length, 0);
});

test('manual source cannot wash rejected manifests and normal revision approval authorizes only its exact frozen Worker version', async t => {
  let current; const f = await fixture(t, { getPlanningSync: () => current }); current = f.data;
  const first = await importManual(f.service); await f.service.reject(edit(first));
  const same = await importManual(f.service); assert.equal(same.actions.canApprove, false); await assert.rejects(f.service.approve(edit(same)), code('revision_required'));
  const body = { ...proposal('真实修订定义'), browser: { version: 1, sessions: ['visitor'], steps: [{ id: 'home', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' }, { id: 'list', session: 'visitor', requirementIds: ['R1'], op: 'visible', testId: 'resources', value: true }] } };
  const revised = (await f.service.revise(edit(same, { proposal: body }))).proposal; assert.equal(revised.origin, 'manual'); assert.equal(revised.history.length, 2);
  const workerInput = { ...ids, proposalId: revised.id, revision: revised.revision, jobId: 'manual-worker', executionId: 'manual-execution' };
  assert.throws(() => f.service.workerExecution(workerInput), code('approval_required')); await f.service.approve(edit(revised));
  const grant = f.service.workerExecution(workerInput); assert.equal(grant.assertCurrent(), true); assert.deepEqual(grant.task.requirements, [{ id: 'R1', text: '读取\n读取资源\n返回资源集合' }]);
  assert.equal((await f.service.list(ids)).capabilities.canImportDefinition, false); await assert.rejects(importManual(f.service), error => ['project_busy', 'definition_frozen'].includes(error.code));
  await assert.rejects(f.service.revise(edit(revised, { proposal: proposal('编码后不能改变') })), code('definition_frozen'));
  assert.equal((await f.service.list(ids)).capabilities.canPropose, false); assert.deepEqual(await readdir(path.join(f.rootDir, 'receipts')), []);
});

async function openPredecessor(f) {
  // Load a real service with a different implementation fingerprint. Only its
  // module location/import URLs and a comment differ; business planning and DSL
  // stay identical. This portable regression does not depend on local output/i8.
  const currentURL = new URL('../lib/verification-planning-service.mjs', import.meta.url);
  const oldCode = (await readFile(currentURL, 'utf8')).replace(/(['"])(\.\.?\/[^'"]+)\1/gu, (_all, quote, relative) => quote + new URL(relative, currentURL).href + quote) + '\n// Predecessor service implementation fingerprint.\n';
  const oldFile = path.join(f.rootDir, 'predecessor-service.mjs'); await writeFile(oldFile, oldCode);
  const predecessor = await import(pathToFileURL(oldFile).href), previous = await predecessor.createVerificationPlanningService(f.base); f.services.push(previous);
  return previous;
}

test('trusted retries derive exact private diagnostics across service versions with unchanged admission checks', async t => {
  const valid = proposal();
  valid.browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'home', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'list', session: 'visitor', requirementIds: ['R1'], op: 'visible', testId: 'resources', value: true },
  ] };
  const invalid = structuredClone(valid);
  invalid.browser.steps.pop();
  invalid.name = 'private unreplayed model text';
  invalid.steps[0].requirementIds = ['UNKNOWN'];
  invalid.steps[0].dependsOn = [{ step: 'future' }, 'missing'];
  const responses = [JSON.stringify(invalid), '{"version": 1,', JSON.stringify(valid)];
  const inputs = [];
  const f = await fixture(t, { dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async (_url, request) => {
    const { messages } = JSON.parse(request.body);
    inputs.push(JSON.parse(messages[1].content));
    assert.ok(inputs.length <= responses.length);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: responses[inputs.length - 1] } }] }));
  } }) } });
  await f.service.shutdown();
  const predecessor = await openPredecessor(f);
  const previous = await wait(predecessor, (await propose(predecessor)).id, 'failed');
  assert.equal(previous.receiptState, 'saved');
  assert.equal(Object.hasOwn(inputs[0], 'retryFeedback'), false);
  await predecessor.shutdown();

  const current = await f.open();
  const standard = (await current.list(ids)).capabilities;
  assert.equal(standard.canPropose, true);
  assert.deepEqual(standard.budget, { timeoutMs: 2000 });
  const reworkInput = { ...ids, contractRevision: standard.contractRevision };
  const retry = previousProposalId => current.propose(reworkInput, { previousProposalId });
  await assert.rejects(current.propose({ ...reworkInput, additionalAttempts: 2 }), code('invalid_input'));
  await assert.rejects(current.propose(reworkInput, { additionalAttempts: 2 }), code('invalid_input'));
  await assert.rejects(current.propose({ ...reworkInput, contractRevision: 'obsolete' }, { previousProposalId: previous.id }), code('contract_changed'));

  const filename = path.join(f.rootDir, 'receipts', `${previous.id}.json`), original = await readFile(filename);
  await writeFile(filename, Buffer.concat([original, Buffer.from('tampered')]));
  await assert.rejects(retry(previous.id), code('invalid_retry_receipt'));
  await writeFile(filename, original);
  assert.equal(inputs.length, 1);

  const next = await wait(current, (await retry(previous.id)).proposal.id, 'failed');
  assert.notEqual(next.binding.policyHash, previous.binding.policyHash);
  assert.match(inputs[1].retryFeedback, /HTTP 步骤缺少需求编号 R1/u);
  assert.match(inputs[1].retryFeedback, /read 的 dependsOn 必须是前序步骤编号的字符串数组/u);
  assert.match(inputs[1].retryFeedback, /read 引用了不存在的依赖 missing/u);
  assert.match(inputs[1].retryFeedback, /浏览器业务断言缺少页面相关需求编号 R1/u);
  assert.equal(next.agentRole, 'verification_repair');
  assert.equal(next.repairOf, previous.id);
  assert.deepEqual(inputs[1].repair, { fromProposalId: previous.id, proposal: invalid });
  assert.doesNotMatch(inputs[1].retryFeedback, /private unreplayed model text/u);
  assert.doesNotMatch(JSON.stringify(next), /retryFeedback|private unreplayed model text/u);
  await assert.rejects(retry(previous.id), code('stale_retry_source'));

  const final = await wait(current, (await retry(next.id)).proposal.id, 'draft');
  assert.match(inputs[2].retryFeedback, /无法解析为有效的清单 JSON/u);
  assert.deepEqual(inputs[2].repair, { fromProposalId: next.id, proposal: null });
  assert.equal((await current.approve(edit(final))).proposal.approved, true);
  assert.equal((await current.list(ids)).capabilities.canPropose, true);
  assert.equal(inputs.length, 3);
});

test('implementation policy changes cannot clear real persisted rejection across manual, model and edit flows', async t => {
  const f = await fixture(t); await f.service.shutdown();
  const previous = await openPredecessor(f);
  const first = await wait(previous, (await propose(previous)).id, 'draft'), rejected = (await previous.reject(edit(first))).proposal;
  assert.equal(rejected.status, 'rejected'); await previous.shutdown();
  const database = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'), { readOnly: true }); let originalRejections;
  try { originalRejections = database.prepare('SELECT * FROM rejections').all(); } finally { database.close(); }
  const current = await f.open(), manual = await importManual(current);
  assert.notEqual(manual.binding.policyHash, rejected.binding.policyHash); assert.equal(manual.binding.contextHash, rejected.binding.contextHash);
  assert.equal(manual.manifestHash, rejected.manifestHash); assert.equal(manual.actions.canApprove, false);
  await assert.rejects(current.approve(edit(manual)), code('revision_required'));
  const generated = await wait(current, (await propose(current)).id, 'draft'); assert.equal(generated.actions.canApprove, false);
  await assert.rejects(current.approve(edit(generated)), code('revision_required'));
  const changed = (await current.revise(edit(manual, { proposal: proposal('实际不同的定义') }))).proposal;
  assert.notEqual(changed.manifestHash, rejected.manifestHash); assert.equal((await current.approve(edit(changed))).proposal.approved, true);
  const reverted = (await current.revise(edit(changed, { proposal: proposal() }))).proposal;
  assert.equal(reverted.actions.canApprove, false); await assert.rejects(current.approve(edit(reverted)), code('revision_required'));
  f.data.run.artifacts[0].content += '\n真实的新计划修订'; f.data.run.planRevision = planningRevision(f.data.run); f.data.run.approvals.plan.revision = f.data.run.planRevision;
  const newPlan = await importManual(current); assert.notEqual(newPlan.manifestHash, rejected.manifestHash); assert.equal((await current.approve(edit(newPlan))).proposal.approved, true);
  const source = planning(ids.projectId, 'new-source-run'); source.run.sourceSnapshot.content += '\n新来源版本'; source.run.sourceRevision = contentRevision(source.run.sourceSnapshot);
  source.run.sourceGeneration = 1; source.project.sourceGeneration = 1; source.project.source = source.run.sourceSnapshot; source.project.currentSourceRevision = source.run.sourceRevision; Object.assign(f.data, source);
  const binding = { projectId: ids.projectId, runId: 'new-source-run' }, listing = await current.list(binding);
  const newSource = (await current.importDefinition({ ...binding, contractRevision: listing.capabilities.contractRevision, proposal: proposal(), feedback: '新来源与新运行，仍须人工确认' })).proposal;
  assert.notEqual(newSource.manifestHash, rejected.manifestHash); assert.equal((await current.approve(edit(newSource))).proposal.approved, true);
  const after = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'), { readOnly: true });
  try { assert.deepEqual(after.prepare('SELECT * FROM rejections').all(), originalRejections); } finally { after.close(); }
});
test('ordinary and large plans quote ten minutes and large-plan repair uses the quoted deadline', async t => {
  const large = planning(ids.projectId, ids.runId, 16), inputs = [], createTimeouts = [];
  const raw = proposal(), requirementIds = large.run.spec.requirements.map(item => item.id);
  raw.steps[0].requirementIds = requirementIds;
  const browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'home', session: 'visitor', requirementIds, op: 'goto', path: '/' },
    { id: 'list', session: 'visitor', requirementIds, op: 'visible', testId: 'resources', value: true },
  ] };
  const overflow = structuredClone(raw);
  overflow.steps = Array.from({ length: 51 }, (_, index) => ({
    ...overflow.steps[0], id: 'step-' + index, request: { ...overflow.steps[0].request, id: 'request-' + index,
      assertions: [{ id: 'status-' + index, op: 'status', value: 200 }] },
  }));
  const f = await fixture(t, { getPlanning: () => large, getPlanningSync: () => large, timeoutMs: undefined,
    dependencies: { createModel: options => {
      createTimeouts.push(options.config.timeoutMs);
      return createVerificationModel({ ...options, fetchImpl: async (_url, request) => {
        inputs.push(JSON.parse(JSON.parse(request.body).messages[1].content));
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify([overflow, raw, browser][inputs.length - 1]) } }] }));
      } });
    } } });
  const standard = await fixture(t, { timeoutMs: undefined });
  assert.equal((await standard.service.list(ids)).capabilities.budget.timeoutMs, 600_000);
  const { capabilities } = await f.service.list(ids);
  assert.equal(capabilities.budget.timeoutMs, 600_000);
  const first = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(first.receiptState, 'saved');
  const second = await f.service.propose({ ...ids, contractRevision: capabilities.contractRevision }, { previousProposalId: first.id });
  const acceptedDraft = await wait(f.service, second.proposal.id, 'draft');
  assert.equal(acceptedDraft.proposal.steps.length, 1);
  assert.equal(createTimeouts.length, 2);
  assert.ok(createTimeouts.every(ms => ms > 590_000 && ms <= 600_000));
  assert.match(inputs[1].retryFeedback, /51 个 HTTP 步骤，硬上限为 40/u);
  assert.equal(acceptedDraft.generationStage, 'http');
  assert.equal(acceptedDraft.actions.canApprove, false);
  await assert.rejects(f.service.approve(edit(acceptedDraft)), code('definition_incomplete'));
  assert.equal(Object.hasOwn(inputs[1], 'browserObligations'), false);

  // A later receipt must be composed with the precise HTTP artifact.
  const db = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
  try {
    const broken = structuredClone(acceptedDraft.proposal); broken.name = 'Unverified change';
    db.prepare('UPDATE proposals SET proposal=? WHERE id=?').run(JSON.stringify(broken), acceptedDraft.id);
    await assert.rejects(f.service.propose({ ...ids, contractRevision: capabilities.contractRevision }), code('stale_verification_stage'));
    assert.equal(inputs.length, 2);
    db.prepare('UPDATE proposals SET proposal=? WHERE id=?').run(JSON.stringify(acceptedDraft.proposal), acceptedDraft.id);
  } finally { db.close(); }

  const third = await propose(f.service);
  const joint = await wait(f.service, third.id, 'draft');
  assert.equal(joint.generationStage, 'browser');
  assert.deepEqual(joint.proposal.steps, acceptedDraft.proposal.steps);
  assert.deepEqual(joint.proposal.browser.steps, browser.steps);
  assert.equal(joint.actions.canApprove, true);
  assert.deepEqual(inputs[2].browserObligations, requirementIds);
  assert.equal(Object.hasOwn(inputs[2], 'retryFeedback'), false);
  assert.equal((await f.service.approve(edit(joint))).proposal.approved, true);
  assert.equal((await f.service.list(ids)).capabilities.canPropose, true);
});

test('staged browser format repair preserves the receipt and keeps validation in force', async t => {
  const cases = [
    { name: 'repairable format', status: 'draft' },
    { name: 'time budget exceeds platform limit', status: 'failed', change: browser => { browser.limits.totalMs = 120001; } },
    { name: 'conflicting time fields', status: 'failed', change: browser => { browser.limits.timeoutMs = 45000; } },
    { name: 'missing page assertion coverage', status: 'failed', change: browser => { browser.steps[1].requirementIds.pop(); } },
    { name: 'empty exact text', status: 'draft', change: browser => { browser.steps[2].value = ''; } },
    { name: 'whitespace-only text', status: 'failed', change: browser => { browser.steps[2].value = '   '; } },
    { name: 'too many browser steps', status: 'failed', change: browser => {
      browser.steps.push(...Array.from({ length: 58 }, (_, index) => ({ ...browser.steps[1], id: `extra-${index}` })));
    } },
  ];
  for (const { name, status, change } of cases) await t.test(name, async child => {
    const large = planning(ids.projectId, ids.runId, 16);
    const requirementIds = large.run.spec.requirements.map(item => item.id);
    const http = proposal();
    http.steps[0].requirementIds = requirementIds;
    const browser = { version: 1, sessions: ['visitor'], limits: { totalMs: 45001, actionMs: 3200 }, steps: [
      { session: 'visitor', requirementIds: [...requirementIds], op: 'goto', path: '/' },
      { id: 'step-2', session: 'visitor', requirementIds: [...requirementIds], op: 'visible', testId: 'resources', value: true },
      { session: 'visitor', requirementIds: ['R1'], op: 'text', testId: 'resources', value: 'Published resources' },
    ] };
    change?.(browser);
    const providerContent = JSON.stringify(browser, null, 2);
    let calls = 0;
    const f = await fixture(child, { getPlanning: () => large, getPlanningSync: () => large,
      dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async () => {
        calls++;
        assert.ok(calls <= 2);
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: calls === 1 ? JSON.stringify(http) : providerContent } }],
          usage: { prompt_tokens: 13, completion_tokens: 21 } });
      } }) },
    });
    const savedHttp = await wait(f.service, (await propose(f.service)).id, 'draft');
    assert.equal(savedHttp.nextGenerationStage, 'browser');
    const row = await wait(f.service, (await propose(f.service)).id, value => ['draft', 'failed'].includes(value?.status));
    assert.equal(row.status, status);
    assert.equal(row.generationStage, 'browser');
    assert.equal(row.approved, false);
    assert.equal(row.executed, false);
    assert.equal(row.receiptState, 'saved');
    assert.deepEqual(row.usage, { inputTokens: 13, outputTokens: 21 });
    const bytes = await readFile(path.join(f.rootDir, 'receipts', row.id + '.json'));
    assert.equal(row.receipt.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(row.receipt.bytes, bytes.length);
    assert.equal(JSON.parse(bytes).content, providerContent);
    assert.equal(calls, 2);

    if (status === 'failed') {
      assert.equal(row.errorCode, 'invalid_model_response');
      assert.equal(row.proposal, null);
      const recovery = createVerificationRecovery({ root: f.rootDir, getPlanning: () => large });
      const recovered = await recovery.read({ ...ids, proposalId: row.id });
      assert.equal(recovered.diagnostic.canLoad, false);
      assert.equal(Object.hasOwn(recovered, 'draft'), false);
      if (name === 'conflicting time fields') {
        assert.match(recovered.diagnostic.message, /同时提供了 totalMs 和 timeoutMs/u);
      }
      if (name === 'missing page assertion coverage') {
        assert.equal(recovered.diagnostic.field, 'steps');
        assert.match(recovered.diagnostic.message, /缺少能验证页面操作结果的断言/u);
        assert.deepEqual(recovered.diagnostic.missing.map(item => item.id), ['R16']);
      }
      if (name === 'whitespace-only text') {
        assert.equal(recovered.diagnostic.field, 'steps[2].value');
        assert.match(recovered.diagnostic.message, /text 允许精确空字符串/u);
      }
      if (name === 'too many browser steps') {
        assert.equal(recovered.diagnostic.field, 'steps');
        assert.match(recovered.diagnostic.message, /61 步，超过 60 步/u);
      }
      return;
    }

    assert.deepEqual(row.proposal.steps, savedHttp.proposal.steps);
    assert.deepEqual(row.proposal.browser.limits, { timeoutMs: 45001, actionTimeoutMs: 3200 });
    assert.deepEqual(row.proposal.browser.sessions, browser.sessions);
    const repaired = row.proposal.browser.steps;
    assert.equal(repaired[1].id, browser.steps[1].id);
    assert.equal(new Set(repaired.map(step => step.id)).size, browser.steps.length);
    assert.ok(repaired.every(step => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(step.id)));
    const withoutIds = steps => steps.map(({ id: _id, ...step }) => step);
    assert.deepEqual(withoutIds(repaired), withoutIds(browser.steps));
    await assert.rejects(importManual(f.service, { ...http, browser }), code('invalid_proposal'));
  });
});

test('staged drag proof retains the list result and verifies the actual drop target with the original receipt', async t => {
  for (const mode of ['verified target', 'out of steps', 'different card']) await t.test(mode, async child => {
    const large = planning(ids.projectId, ids.runId, 16);
    large.run.spec.requirements[0].title = '拖拽切换状态';
    const { spec } = large.run;
    const requirementIds = spec.requirements.map(item => item.id);
    const engineering = structuredClone(large.run.engineeringPlan.proposal);
    engineering.views[0].selectors.push({ testId: 'group-next', role: 'region' }, { testId: 'list-next', role: 'list' },
      { testId: 'resource-row', role: 'listitem' });
    const specRevision = contentRevision(spec);
    large.run.specRevision = specRevision;
    large.run.approvals.spec.revision = specRevision;
    large.run.engineeringPlan = validateEngineeringPlan({ spec, binding: { ...ids, specRevision }, proposal: engineering });
    large.run.tasks = engineeringTasks(large.run.engineeringPlan);
    large.run.planRevision = planningRevision(large.run);
    large.run.approvals.plan = { revision: large.run.planRevision, specRevision };
    const http = proposal();
    http.steps[0].requirementIds = requirementIds;
    const scope = { session: 'visitor', requirementIds: ['R1'] };
    const membership = { ...scope, id: 'inside-list', op: 'containsItem', testId: 'list-next', itemTestId: 'resource-row',
      value: mode === 'different card' ? 'Other card' : 'Move this card' };
    const browser = { version: 1, sessions: ['visitor'], steps: [
      { ...scope, id: 'home', op: 'goto', path: '/' },
      { ...scope, id: 'drag-target-1', op: 'visible', testId: 'resources', value: true, requirementIds },
      { ...scope, id: 'move', op: 'drag', testId: 'resource-row', targetTestId: 'group-next', sourceText: 'Move this card' },
      membership,
      ...(mode === 'out of steps' ? Array.from({ length: 56 }, (_, i) => ({ ...scope, id: `check-${i}`, op: 'visible', testId: 'resources', value: true })) : []),
    ] };
    const content = JSON.stringify(browser);
    let calls = 0;
    const f = await fixture(child, { getPlanning: () => large, getPlanningSync: () => large,
      dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async () => Response.json({
        choices: [{ finish_reason: 'stop', message: { content: ++calls === 1 ? JSON.stringify(http) : content } }],
      }) }) },
    });
    const first = await wait(f.service, (await propose(f.service)).id, 'draft');
    assert.equal(first.nextGenerationStage, 'browser');
    const row = await wait(f.service, (await propose(f.service)).id, value => ['draft', 'failed'].includes(value?.status));
    assert.equal(calls, 2);
    assert.equal(row.receiptState, 'saved');
    assert.equal(JSON.parse(await readFile(path.join(f.rootDir, 'receipts', row.id + '.json'), 'utf8')).content, content);
    if (mode === 'verified target') {
      assert.equal(row.status, 'draft');
      assert.equal(row.executed, false);
      assert.deepEqual(row.proposal.browser.steps, [...browser.steps, { ...membership, id: 'drag-target-2', testId: 'group-next' }]);
      assert.equal((await f.service.approve(edit(row))).proposal.approved, true);
    } else {
      assert.equal(row.status, 'failed');
      assert.equal(row.errorCode, 'invalid_model_response');
      assert.equal(row.proposal, null);
      if (mode === 'out of steps') {
        const recovery = createVerificationRecovery({ root: f.rootDir, getPlanning: () => large });
        const result = await recovery.read({ ...ids, proposalId: row.id });
        assert.match(result.diagnostic.message, /move.*group-next.*inside-list.*list-next/u);
      }
    }
  });
});

test('predecessor definition keeps its original identity and only authorizes execution under a compatible validation policy', async t => {
  const layouts = [
    { dsl: '1a2f269ca3d663fc90a10273b3cb3c8eeed366f11d0c32d98152d74e560b714c', planning: 'cc771ddf230f6ddccb1d5cc413ea5cd47e5d5e6cec0570064bf6269bd1c2f9a4' },
    { dsl: 'c3d90eb76c23183e8d9b47057119e0ea449887db1cab43c04882bf341736a8b7', planning: '30178f9cdbad793616ad18c44602ae76c687983b8bb40d8275a70f09ebb4d53a' },
  ];
  const predecessor = layouts.find(layout => layout.dsl === verificationPolicyHash) ?? layouts[0];
  const sameValidationPolicy = predecessor.dsl === verificationPolicyHash;
  const priorHash = predecessor.planning;
  const planningRecord = planning(), body = proposal();
  body.browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'home', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'list', session: 'visitor', requirementIds: ['R1'], op: 'visible', testId: 'resources', value: true },
  ] };
  const f = await fixture(t, { getPlanning: () => planningRecord, getPlanningSync: () => planningRecord });
  const imported = await importManual(f.service, body), approved = (await f.service.approve(edit(imported))).proposal;
  await f.service.shutdown();
  const database = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
  let revision, manifestHash;
  try {
    const row = database.prepare('SELECT snapshot,approval,proposal FROM proposals WHERE id=?').get(approved.id);
    const snapshot = JSON.parse(row.snapshot), approval = JSON.parse(row.approval);
    snapshot.binding.policyHash = priorHash;
    snapshot.key = contentRevision(snapshot.binding);
    revision = contentRevision({ proposal: JSON.parse(row.proposal), binding: snapshot.binding, policyHash: priorHash });
    approval.revision = revision;
    const { policyHash: _policy, manifestHash: _hash, checks: _checks, ...definition } = inspectVerificationProposal({
      proposal: JSON.parse(row.proposal), binding: snapshot.context.binding, requirements: snapshot.context.requirements.map(item => item.id), tasks: snapshot.context.task.tasks,
    });
    manifestHash = createHash('sha256').update(canonicalJSON({ ...definition, policyHash: predecessor.dsl })).digest('hex');
    database.prepare('UPDATE proposals SET context_key=?,snapshot=?,revision=?,approval=?,manifest_hash=? WHERE id=?')
      .run(snapshot.key, JSON.stringify(snapshot), revision, JSON.stringify(approval), manifestHash, approved.id);
  } finally { database.close(); }
  const restored = await f.open(), viewed = (await restored.list(ids)).proposals[0];
  assert.equal(viewed.status, 'approved');
  assert.equal(viewed.current, sameValidationPolicy);
  assert.equal(viewed.approved, sameValidationPolicy);
  assert.equal(viewed.revision, revision);
  assert.equal(viewed.policyHash, priorHash);
  assert.equal(viewed.manifestHash, manifestHash);
  const input = { ...ids, proposalId: approved.id, revision };
  if (!sameValidationPolicy) {
    assert.notEqual(manifestHash, approved.manifestHash);
    assert.throws(() => restored.assertApprovedDefinition(input), code('approval_required'));
    await assert.rejects(restored.withApprovedExecution(input, () => assert.fail('Old definition must not authorize execution.')));
    return;
  }
  assert.equal(manifestHash, approved.manifestHash);
  assert.equal(restored.assertApprovedDefinition(input).policyHash, priorHash);
  await restored.withApprovedExecution(input, grant => {
    assert.equal(grant.binding.policyHash, priorHash);
    assert.equal(grant.manifest.manifestHash, approved.manifestHash);
    assert.equal(grant.assertCurrent(), true);
    return { status: 'failed', terminationConfirmed: true };
  });
  assert.equal(restored.assertFrozenExecution(input).policyHash, priorHash);
  planningRecord.run.sourceGeneration = 1;
  planningRecord.project.sourceGeneration = 1;
  assert.throws(() => restored.assertFrozenExecution(input), code('stale_revision'));
});

test('a small joint HTTP coverage failure switches to the bounded HTTP stage before browser generation', async t => {
  const data = planning(ids.projectId, ids.runId, 2);
  const http = proposal(); http.steps[0].request.assertions.push({ id: 'content', op: 'jsonLength', path: '$', value: 0 });
  const browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', session: 'visitor', requirementIds: ['R1', 'R2'], op: 'goto', path: '/' },
    { id: 'items', session: 'visitor', requirementIds: ['R1', 'R2'], op: 'visible', testId: 'resources', value: true },
  ] };
  const completed = structuredClone(http); completed.steps[0].requirementIds.push('R2');
  const requests = [];
  const f = await fixture(t, { getPlanning: () => data, dependencies: { createModel: options => createVerificationModel({ ...options,
    fetchImpl: async (_url, input) => {
      const request = JSON.parse(JSON.parse(input.body).messages[1].content); requests.push(request);
      const body = [{ ...http, browser }, completed, browser][requests.length - 1];
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(body) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    } }) } });
  const failed = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(failed.errorCode, 'invalid_model_response');
  const partial = await wait(f.service, (await propose(f.service)).id, row => row.status !== 'generating');
  assert.equal(partial.generationStage, 'http', JSON.stringify(requests.map(item => ({ stage: item.generationStage, feedback: item.retryFeedback }))));
  assert.equal(partial.status, 'draft'); assert.equal(partial.repairOf, failed.id);
  assert.equal(requests[1].repair.proposal.browser, undefined);
  assert.ok(requests[1].httpObligations.some(item => item.requirementIds.includes('R2')));
  const joint = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(joint.generationStage, 'browser'); assert.equal(joint.approved, false);
  assert.deepEqual(joint.proposal.steps[0].requirementIds, ['R1', 'R2']);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].httpObligations, undefined);
  assert.ok(requests[2].browserObligations.length);
});

test('an unfinished HTTP stage reopens and adds only missing checks before browser generation', async t => {
  const large = planning(ids.projectId, ids.runId, 16);
  const requirements = large.run.spec.requirements.map(value => value.id);
  const partial = proposal(); partial.steps[0].requirementIds = requirements.slice(0, -1);
  partial.steps[0].request.captures = [{ name: 'resourceId', path: '$.id' }];
  const supplement = { sessions: [], steps: [{
    ...structuredClone(partial.steps[0]), id: 'extra', dependsOn: [], requirementIds: ['R16'],
    request: { id: 'get-extra', method: 'GET', path: '/resources?id=${resourceId}', assertions: partial.steps[0].request.assertions },
  }] };
  const browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'home', session: 'visitor', requirementIds: requirements, op: 'goto', path: '/' },
    { id: 'list', session: 'visitor', requirementIds: requirements, op: 'visible', testId: 'resources', value: true },
  ] };
  const sent = [];
  const f = await fixture(t, { getPlanning: () => large, getPlanningSync: () => large, dependencies: {
    createModel: options => createVerificationModel({ ...options, fetchImpl: async (_url, request) => {
      sent.push(JSON.parse(JSON.parse(request.body).messages[1].content));
      const raw = [partial, supplement, browser][sent.length - 1];
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(raw) } }] }));
    } }),
  } });
  const first = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(first.generationStage, 'http');
  assert.equal(first.nextGenerationStage, 'http-supplement');
  assert.deepEqual(first.missingHttpRequirementIds, ['R16']);
  assert.deepEqual(sent[0].requirements.map(item => item.id), requirements.slice(0, 10));
  assert.equal(sent[0].httpTargetSteps, 22);
  assert.deepEqual(sent[0].engineeringContract.routes[0].requirementIds, requirements);
  await f.service.shutdown();
  const previousPolicy = new Map([
    ['1c47f19146e8952ba739a57c60cfd778bda549f4fa77d116b50b8c8023bbba80', 'ccd17542294b61c811c01042e7d93a64a7331731ef71ad97b2a44027638e361e'],
    ['9dc9ec361fb49b34282e66b348e3dda23ea6fd7f80a072ef591fb96d3cbd3300', '9b54c0405e21cfedd64ae4e7bdfdabba46e224df60865181b6af8070eed49749'],
  ]).get(verificationPolicyHash);
  if (previousPolicy) {
    const db = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
    try {
      const row = db.prepare('SELECT snapshot FROM proposals WHERE id=?').get(first.id);
      const stored = JSON.parse(row.snapshot);
      stored.binding.policyHash = previousPolicy;
      stored.key = contentRevision(stored.binding);
      const revision = contentRevision({ proposal: first.proposal, binding: stored.binding, policyHash: previousPolicy });
      db.prepare('UPDATE proposals SET snapshot=?,context_key=?,revision=? WHERE id=?')
        .run(JSON.stringify(stored), stored.key, revision, first.id);
    } finally { db.close(); }
  }
  const reopened = await f.open(), second = await wait(reopened, (await propose(reopened)).id, 'draft');
  assert.equal(second.generationStage, 'http-supplement');
  assert.equal(second.nextGenerationStage, 'browser');
  assert.deepEqual(second.missingHttpRequirementIds, []);
  assert.deepEqual(sent[1].httpMissing, ['R16']);
  assert.deepEqual(sent[1].requirements.map(item => item.id), ['R16']);
  assert.equal(sent[1].httpTargetSteps, 4);
  assert.equal(sent[1].remainingHttpSteps, 39);
  assert.deepEqual(sent[1].previousHttp, first.proposal);
  assert.deepEqual(second.proposal.steps[0], first.proposal.steps[0]);
  assert.deepEqual(second.proposal.steps[1].dependsOn, ['read']);
  assert.deepEqual(supplement.steps[0].dependsOn, []);
  assert.notEqual(second.proposal.steps[1].request.assertions[0].id, first.proposal.steps[0].request.assertions[0].id);
  assert.equal(second.proposal.steps[1].request.assertions[0].value, supplement.steps[0].request.assertions[0].value);
  assert.equal(second.actions.canApprove, false);
  const saved = JSON.parse(await readFile(path.join(f.rootDir, 'receipts', second.id + '.json'), 'utf8'));
  assert.deepEqual(JSON.parse(saved.content), supplement, 'the original provider response retains its check ID and dependencies');
  const final = await wait(reopened, (await propose(reopened)).id, 'draft');
  assert.equal(final.generationStage, 'browser');
  assert.equal(Object.hasOwn(final, 'nextGenerationStage'), false);
  assert.deepEqual(final.proposal.steps, second.proposal.steps);
  assert.equal(Object.hasOwn(sent[2], 'previousHttp'), false);
  assert.deepEqual(sent[2].requirements.map(item => item.id), requirements);
  assert.equal(Object.hasOwn(sent[2], 'httpTargetSteps'), false);
  assert.equal((await reopened.approve(edit(final))).proposal.approved, true);
  assert.deepEqual((await reopened.list(ids)).proposals.map(row => row.receiptState), ['saved', 'saved', 'saved']);
});

test('failed HTTP supplement retries the earliest phase that can repair its frozen task scope gap', async t => {
  for (const reachable of [false, true]) await t.test(reachable ? 'retains the append-only prefix when a missing REQ can cover the route' : 'restarts HTTP when only already covered REQs can fix the route', async t => {
    const prepared = planning(ids.projectId, ids.runId, 16), { run } = prepared;
    const requirements = run.spec.requirements.map(item => item.id);
    const draft = structuredClone(run.engineeringPlan.proposal);
    draft.tasks[0].outputs = ['src/app.mjs provides GET /resources and DELETE /resources/:id'];
    draft.routes.push({ id: 'REMOVE', method: 'DELETE', path: '/resources/:id', roles: [], request: '指定资源编号', response: '返回删除结果',
      errors: [], requirementIds: reachable ? ['R1', 'R16'] : ['R1'] });
    run.engineeringPlan = validateEngineeringPlan({ spec: run.spec, binding: { ...ids, specRevision: run.specRevision }, proposal: draft });
    run.tasks = engineeringTasks(run.engineeringPlan);
    run.dependencyExecution = true;
    run.planRevision = planningRevision(run);
    run.approvals.plan.revision = run.planRevision;
    const partial = proposal();
    partial.steps[0].requirementIds = requirements.slice(0, -1);
    const extra = { ...structuredClone(partial.steps[0]), id: 'extra', requirementIds: ['R16'], request: {
      id: 'get-extra', method: 'GET', path: '/resources', assertions: [{ id: 'extra-status', op: 'status', value: 200 }],
    } };
    const remove = { id: 'remove', type: 'request', dependsOn: [], requirementIds: [reachable ? 'R16' : 'R1'], request: {
      id: 'delete-resource', method: 'DELETE', path: '/resources/1', assertions: [{ id: 'removed-status', op: 'status', value: 204 }],
    } };
    const ineffective = { sessions: [], steps: [extra] };
    const corrected = reachable ? { sessions: [], steps: [remove] } : { ...partial, steps: [...partial.steps, extra, remove] };
    const sent = [];
    const f = await fixture(t, { getPlanning: () => prepared, getPlanningSync: () => prepared, dependencies: {
      createModel: fakeModel(async input => {
        sent.push({ stage: input.generationStage, previousHttp: input.previousHttp, feedback: input.retryFeedback, repair: input.repair });
        const body = [partial, ineffective, corrected][sent.length - 1];
        await input.onReceipt(receipt(body));
        return result(body);
      }),
    } });
    const original = await wait(f.service, (await propose(f.service)).id, 'draft');
    const failed = await wait(f.service, (await propose(f.service)).id, 'failed');
    assert.equal(failed.generationStage, 'http-supplement');
    assert.equal(failed.errorCode, 'invalid_model_response');
    const failedReceipt = path.join(f.rootDir, 'receipts', failed.id + '.json');
    const saved = await readFile(failedReceipt, 'utf8');
    const repaired = await wait(f.service, (await propose(f.service)).id, 'draft');
    assert.equal(repaired.generationStage, reachable ? 'http-supplement' : 'http');
    assert.equal(repaired.nextGenerationStage, 'browser');
    assert.equal(repaired.repairOf, failed.id);
    assert.equal(repaired.agentRole, 'verification_repair');
    assert.match(sent[2].feedback, /DELETE \/resources\/:parameter/u);
    assert.deepEqual(sent[2].previousHttp, reachable ? original.proposal : undefined);
    assert.deepEqual(sent[2].repair, { fromProposalId: failed.id, proposal: reachable ? ineffective : null });
    assert.deepEqual(repaired.proposal.steps[0], original.proposal.steps[0]);
    assert.equal(await readFile(failedReceipt, 'utf8'), saved);
    assert.equal(sent.length, 3);
  });
});

test('two consecutive task-scope failures restart the HTTP repair using authenticated diagnostic history', async t => {
  for (const history of ['current', 'previous-policy', 'tampered-prefix']) await t.test(history, async t => {
    const prepared = planning(ids.projectId, ids.runId, 16), { run } = prepared;
    const requirements = run.spec.requirements.map(item => item.id);
    const draft = structuredClone(run.engineeringPlan.proposal);
    draft.tasks[0].outputs = ['src/app.mjs provides GET /resources and DELETE /resources/:id'];
    draft.routes.push({ id: 'REMOVE', method: 'DELETE', path: '/resources/:id', roles: [], request: '指定资源编号', response: '删除成功',
      errors: [], requirementIds: ['R1', 'R16'] });
    run.engineeringPlan = validateEngineeringPlan({ spec: run.spec, binding: { ...ids, specRevision: run.specRevision }, proposal: draft });
    run.tasks = engineeringTasks(run.engineeringPlan);
    run.dependencyExecution = true;
    run.planRevision = planningRevision(run);
    run.approvals.plan.revision = run.planRevision;
    const initial = proposal();
    initial.steps[0].requirementIds = requirements.slice(0, -1);
    const missing = { ...structuredClone(initial.steps[0]), id: 'prior-invalid-merge', requirementIds: ['R16'], request: {
      id: 'get-extra', method: 'GET', path: '/resources', assertions: [{ id: 'extra-status', op: 'status', value: 200 }],
    } };
    const supplement = { sessions: [], steps: [missing] };
    const fixed = { ...initial, steps: [...initial.steps, { id: 'remove', type: 'request', dependsOn: [], requirementIds: ['R16'],
      request: { id: 'remove-resource', method: 'DELETE', path: '/resources/1', assertions: [{ id: 'removed-status', op: 'status', value: 204 }] },
    }] };
    const sent = [];
    const f = await fixture(t, { getPlanning: () => prepared, getPlanningSync: () => prepared, dependencies: {
      createModel: fakeModel(async input => {
        sent.push({ stage: input.generationStage, previous: input.previousHttp, feedback: input.retryFeedback, repair: input.repair });
        const body = [initial, supplement, supplement, fixed][sent.length - 1];
        await input.onReceipt(receipt(body));
        return result(body);
      }),
    } });
    let service = f.service;
    const prefix = await wait(service, (await propose(service)).id, 'draft');
    const first = await wait(service, (await propose(service)).id, 'failed');
    const latest = await wait(service, (await propose(service)).id, 'failed');
    assert.deepEqual(sent.map(item => item.stage), ['http', 'http-supplement', 'http-supplement']);
    assert.deepEqual(sent[2].previous, prefix.proposal);
    const readReceipt = id => readFile(path.join(f.rootDir, 'receipts', id + '.json'), 'utf8');
    const failedReceipts = await Promise.all([readReceipt(first.id), readReceipt(latest.id)]);
    if (history !== 'current') {
      await service.shutdown();
      const database = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
      try {
        for (const item of [prefix, first, latest]) {
          const row = database.prepare('SELECT snapshot FROM proposals WHERE id=?').get(item.id), saved = JSON.parse(row.snapshot);
          saved.binding.policyHash = '8'.repeat(64);
          saved.key = contentRevision(saved.binding);
          const revision = item.proposal ? contentRevision({ proposal: item.proposal, binding: saved.binding, policyHash: saved.binding.policyHash }) : null;
          database.prepare('UPDATE proposals SET snapshot=?,context_key=?,revision=? WHERE id=?').run(JSON.stringify(saved), saved.key, revision, item.id);
        }
      } finally { database.close(); }
      if (history === 'tampered-prefix') await writeFile(path.join(f.rootDir, 'receipts', prefix.id + '.json'), `${await readReceipt(prefix.id)} `);
      service = await f.open();
    }
    const advertised = (await service.list(ids)).proposals;
    assert.equal(advertised.find(item => item.id === latest.id).nextGenerationStage, history === 'tampered-prefix' ? 'http-supplement' : 'http');
    assert.equal(advertised.find(item => item.id === first.id).nextGenerationStage, 'http-supplement');
    const next = await wait(service, (await propose(service)).id, 'draft');
    assert.equal(next.generationStage, 'http');
    assert.equal(next.nextGenerationStage, 'browser');
    assert.equal(sent[3].previous, undefined);
    if (history === 'tampered-prefix') {
      assert.equal(sent[3].repair, undefined);
      assert.doesNotMatch(sent[3].feedback ?? '', /同一接口草案的两次补充/u);
    } else {
      assert.equal(next.agentRole, 'verification_repair');
      assert.deepEqual(sent[3].repair, { fromProposalId: latest.id, proposal: null });
      assert.match(sent[3].feedback, /DELETE \/resources\/:parameter/u);
      assert.match(sent[3].feedback, /同一接口草案的两次补充/u);
    }
    assert.deepEqual(await Promise.all([readReceipt(first.id), readReceipt(latest.id)]), failedReceipts);
    assert.equal(sent.length, 4);
  });
});

test('a current browser phase can reuse a complete authentic historical HTTP draft without approving it', async t => {
  for (const tamperParent of [false, true]) await t.test(tamperParent ? 'tampered ancestor is unusable' : 'exact historical draft and browser repair', async t => {
    const prepared = planning(ids.projectId, ids.runId, 16), requirements = prepared.run.spec.requirements.map(req => req.id);
    const partial = proposal();
    partial.steps[0].requirementIds = requirements.slice(0, -1);
    const supplement = { sessions: [], steps: [{ ...structuredClone(partial.steps[0]), id: 'extra', requirementIds: ['R16'],
      request: { ...partial.steps[0].request, id: 'get-extra' } }] };
    const browser = { version: 1, sessions: ['visitor'], steps: [
      { id: 'home', op: 'goto', session: 'visitor', path: '/', requirementIds: requirements },
      { id: 'listed', op: 'visible', session: 'visitor', testId: 'resources', value: true, requirementIds: requirements },
    ] };
    const badBrowser = structuredClone(browser);
    badBrowser.steps[1].testId = 'outside-contract';
    const sent = [];
    const f = await fixture(t, { getPlanning: () => prepared, getPlanningSync: () => prepared, dependencies: {
      createModel: fakeModel(async input => {
        sent.push({ stage: input.generationStage, repair: input.repair, feedback: input.retryFeedback });
        const next = [partial, supplement, badBrowser, tamperParent ? supplement : browser][sent.length - 1];
        await input.onReceipt(receipt(next));
        return result(next);
      }),
    } });
    const first = await wait(f.service, (await propose(f.service)).id, 'draft');
    const complete = await wait(f.service, (await propose(f.service)).id, 'draft');
    const browserFailure = await wait(f.service, (await propose(f.service)).id, 'failed');
    assert.equal(complete.nextGenerationStage, 'browser');
    assert.equal(browserFailure.generationStage, 'browser');
    await f.service.shutdown();

    // Simulate the preceding generator fingerprint while keeping the DSL,
    // exact planning context and every private provider receipt unchanged.
    const previousPolicy = '9'.repeat(64), newerIncompleteId = 'newer-incomplete-http';
    const db = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
    let priorRevision;
    try {
      const newer = db.prepare('SELECT * FROM proposals WHERE id=?').get(first.id);
      const update = db.prepare('UPDATE proposals SET snapshot=?,context_key=?,revision=? WHERE id=?');
      for (const { id } of [first, complete, browserFailure]) {
        const row = db.prepare('SELECT * FROM proposals WHERE id=?').get(id), snapshot = JSON.parse(row.snapshot);
        snapshot.binding.policyHash = previousPolicy;
        snapshot.key = contentRevision(snapshot.binding);
        const revision = row.proposal ? contentRevision({ proposal: JSON.parse(row.proposal), binding: snapshot.binding, policyHash: previousPolicy }) : null;
        if (id === complete.id) priorRevision = revision;
        update.run(JSON.stringify(snapshot), snapshot.key, revision, id);
      }
      Object.assign(newer, { id: newerIncompleteId, attempt: 4 });
      const columns = Object.keys(newer);
      db.prepare(`INSERT INTO proposals (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...Object.values(newer));
    } finally { db.close(); }
    const parentFilename = path.join(f.rootDir, 'receipts', first.id + '.json');
    const originalParent = await readFile(parentFilename);
    const completeFilename = path.join(f.rootDir, 'receipts', complete.id + '.json'), originalComplete = await readFile(completeFilename);
    await writeFile(path.join(f.rootDir, 'receipts', newerIncompleteId + '.json'), originalParent, { flag: 'wx' });
    if (tamperParent) await writeFile(parentFilename, Buffer.concat([originalParent, Buffer.from(' ')]));
    const reopened = await f.open(), next = await wait(reopened, (await propose(reopened)).id, 'draft');
    assert.deepEqual(await readFile(completeFilename), originalComplete);
    const old = (await reopened.list(ids)).proposals.find(row => row.id === complete.id);
    assert.equal(old.revision, priorRevision);
    assert.equal(old.manifestHash, complete.manifestHash);
    assert.equal(old.current, false);
    assert.equal(old.actions.canApprove, false);
    assert.equal(old.approved, false);
    if (tamperParent) {
      assert.equal(next.generationStage, 'http-supplement');
      assert.equal(next.approved, false);
      assert.equal(sent.at(-1).repair, undefined);
    } else {
      assert.equal(next.generationStage, 'browser');
      assert.deepEqual(next.proposal.steps, complete.proposal.steps);
      assert.equal(next.policyHash, verificationPlanningPolicy.hash);
      assert.equal(sent.at(-1).repair.fromProposalId, browserFailure.id);
      assert.match(sent.at(-1).feedback, /outside-contract/u);
      assert.equal(next.approved, false);
      assert.equal((await reopened.approve(edit(next))).proposal.approved, true);
    }
  });
});

const wireConfig = { ...config, baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro', thinking: 'disabled', wireFormat: strictHttpWire };

test('strict wire receipts survive re-open, are explicit in the quote and become an ordinary reviewed joint draft', async t => {
  const large = planning(ids.projectId, ids.runId, 16);
  const requirements = large.run.spec.requirements.map(row => row.id);
  const initial = proposal(); initial.steps[0].requirementIds = requirements.slice(0, -1);
  const last = { ...structuredClone(initial.steps[0]), id: 'extra', requirementIds: ['R16'] };
  const browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'home', session: 'visitor', requirementIds: requirements, op: 'goto', path: '/' },
    { id: 'list', session: 'visitor', requirementIds: requirements, op: 'visible', testId: 'resources', value: true },
  ] };
  let selected = wireConfig;
  const dispatched = [];
  const f = await fixture(t, { getPlanning: () => large, getPlanningSync: () => large, getConfig: () => selected,
    dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async (url, { body }) => {
      const request = JSON.parse(body), tool = request.tools?.[0].function;
      const previous = dispatched.length;
      if (!tool) {
        assert.match(request.messages[0].content, /禁止提供 limits/u);
        assert.match(request.messages[0].content, /每个目标须至少出现在一步 visible\/text\/value\/count/u);
        dispatched.push({ endpoint: String(url) });
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(browser) } }] }));
      }
      const values = { id: initial.id, name: initial.name, sessions: [], step01: JSON.stringify(previous ? last : initial.steps[0]) };
      const argumentsText = JSON.stringify(Object.fromEntries(tool.parameters.required.map(key => [key, values[key] ?? ''])), null, 2);
      dispatched.push({ endpoint: String(url), argumentsText });
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [
        { type: 'function', function: { name: strictHttpTool, arguments: argumentsText } },
      ] } }] }));
    } }) },
  });
  const before = await f.service.list(ids), first = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(first.finishReason, 'tool_calls');
  assert.equal(first.wireFormat, strictHttpWire);
  assert.equal(first.slotCount, 22);
  assert.deepEqual(first.missingHttpRequirementIds, ['R16']);
  assert.equal(first.actions.canApprove, false);
  assert.equal(Object.hasOwn(first, 'content'), false);
  const saved = JSON.parse(await readFile(path.join(f.rootDir, 'receipts', first.id + '.json'), 'utf8'));
  assert.equal(saved.content, dispatched[0].argumentsText);
  assert.equal(saved.finishReason, 'tool_calls');
  await f.service.shutdown();
  const reopened = await f.open();
  selected = { ...wireConfig }; delete selected.wireFormat;
  const ordinary = await reopened.list(ids);
  assert.notEqual(ordinary.capabilities.contractRevision, before.capabilities.contractRevision);
  await assert.rejects(propose(reopened), code('contract_changed'));
  assert.equal(dispatched.length, 1);
  selected = wireConfig;
  const second = await wait(reopened, (await propose(reopened)).id, 'draft');
  assert.equal(second.generationStage, 'http-supplement');
  assert.equal(second.finishReason, 'tool_calls');
  assert.equal(second.slotCount, 4);
  assert.deepEqual(second.missingHttpRequirementIds, []);
  assert.deepEqual(second.proposal.steps[0], first.proposal.steps[0]);
  const final = await wait(reopened, (await propose(reopened)).id, 'draft');
  assert.equal(final.generationStage, 'browser');
  assert.equal(final.finishReason, 'stop');
  assert.equal(Object.hasOwn(final, 'wireFormat'), false);
  assert.deepEqual(final.proposal.browser.steps, browser.steps);
  assert.deepEqual(dispatched.map(row => row.endpoint), ['https://api.deepseek.com/beta/chat/completions',
    'https://api.deepseek.com/beta/chat/completions', 'https://api.deepseek.com/chat/completions']);
  assert.equal((await reopened.approve(edit(final))).proposal.approved, true);
});

test('strict provider dispatch with incomplete response cannot be approved or automatically resent', async t => {
  const large = planning(ids.projectId, ids.runId, 16);
  let requests = 0;
  const f = await fixture(t, { getPlanning: () => large, getPlanningSync: () => large, config: wireConfig, timeoutMs: 100,
    dependencies: { createModel: options => createVerificationModel({ ...options, fetchImpl: async () => {
      requests++;
      return new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }));
    } }) },
  });
  const first = await wait(f.service, (await propose(f.service)).id, 'reconciliation_required');
  assert.equal(first.dispatched, true);
  assert.equal(first.receiptState, 'not_received');
  assert.deepEqual(first.usage, { inputTokens: null, outputTokens: null });
  assert.equal(first.actions.canApprove, false);
  assert.equal((await f.service.list(ids)).capabilities.canPropose, false);
  await assert.rejects(propose(f.service), code('project_busy'));
  assert.equal(requests, 1);
});

test('staged executable plans freeze real repository checks and post-drag task evidence without model-supplied grouping', async t => {
  const data = planning(ids.projectId, ids.runId, 16), { run } = data;
  Object.assign(run.spec.requirements[0], { title: '拖拽状态', description: '拖拽卡片切换状态', acceptance: ['目标列出现已拖拽的卡片'] });
  Object.assign(run.spec.requirements[1], { title: '截止日期排序', description: '按截止日期排序', acceptance: ['切换排序后卡片顺序变化'] });
  Object.assign(run.spec.requirements[2], { title: '边界情况', description: '同列拖放保留卡片', acceptance: ['真正在原列拖放后保留同一卡片和原有数量'] });
  Object.assign(run.spec.requirements[3], { title: '屏幕适配', description: '不同窗口尺寸下保持布局', acceptance: ['内容不越出可见区域'] });
  const constraints = [
    ['目录结构与模块划分', ['源代码按职责分离', 'README 与实际目录结构一致']],
    ['测试与运行验证', ['自动化测试可以执行并全部通过']],
    ['README 文档', ['说明目录结构和技术选型', '按 README 启动']],
  ];
  constraints.forEach(([title, acceptance], index) => Object.assign(run.spec.requirements[13 + index], { kind: 'constraint', title, acceptance }));
  const runtime = run.spec.requirements.slice(0, 13).map(item => item.id), artifactIds = ['R14', 'R15', 'R16'];
  run.specRevision = contentRevision(run.spec);
  run.approvals.spec.revision = run.specRevision;
  const draft = structuredClone(run.engineeringPlan.proposal);
  draft.routes[0].requirementIds = runtime;
  draft.views[0].requirementIds = runtime;
  draft.views[0].selectors.push({ testId: 'task-card', role: 'listitem' }, { testId: 'due-sort', role: 'combobox' });
  draft.tasks = [
    { ...draft.tasks[0], id: 'BASE', requirementIds: runtime, writePaths: ['src/app.mjs', 'src/domain.mjs', 'src/db.mjs', 'public/index.html'] },
    { ...draft.tasks[0], id: 'FINAL', requirementIds: artifactIds, dependsOn: ['BASE'], writePaths: ['README.md', 'tests/core.test.mjs'] },
  ];
  run.engineeringPlan = validateEngineeringPlan({ proposal: draft, spec: run.spec, binding: { ...ids, specRevision: run.specRevision } });
  run.tasks = engineeringTasks(run.engineeringPlan);
  run.dependencyExecution = true;
  run.planRevision = planningRevision(run);
  run.approvals.plan = { revision: run.planRevision, specRevision: run.specRevision };
  const http = proposal();
  http.steps[0].requirementIds = runtime;
  const browser = { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', op: 'goto', path: '/', requirementIds: runtime, session: 'visitor' },
    { id: 'before', op: 'text', testId: 'resources', value: '等待', requirementIds: runtime.filter(id => id !== 'R3'), session: 'visitor' },
    { id: 'order-before', op: 'itemOrder', testId: 'resources', itemTestId: 'task-card', values: ['后到期', '先到期', '未定'], requirementIds: ['R2'], session: 'visitor' },
    { id: 'sort', op: 'select', testId: 'due-sort', value: 'asc', requirementIds: ['R2'], session: 'visitor' },
    { id: 'order-after', op: 'itemOrder', testId: 'resources', itemTestId: 'task-card', values: ['先到期', '后到期', '未定'], requirementIds: ['R2'], session: 'visitor' },
    { id: 'move', op: 'drag', testId: 'task-card', targetTestId: 'resources', sourceText: '测试任务', requirementIds: ['R1', 'R2'], session: 'visitor' },
    { id: 'after', op: 'containsItem', testId: 'resources', itemTestId: 'task-card', value: '测试任务', requirementIds: ['R1'], session: 'visitor' },
    { id: 'stay-in-column', op: 'drag', testId: 'task-card', targetTestId: 'resources', sourceText: '测试任务', expect: 'stay', requirementIds: ['R3'], session: 'visitor' },
    { id: 'unchanged-count', op: 'count', testId: 'task-card', value: 4, requirementIds: ['R3'], session: 'visitor' },
    { id: 'layout-fit', op: 'fitsViewport', testId: 'resources', requirementIds: ['R4'], session: 'visitor' },
  ] };
  const invalid = structuredClone(browser);
  delete invalid.steps.find(step => step.id === 'move').sourceText;
  const inferredMove = structuredClone(browser);
  delete inferredMove.steps.find(step => step.id === 'stay-in-column').expect;
  const oversized = structuredClone(browser);
  oversized.steps = oversized.steps.filter(step => step.id !== 'unchanged-count');
  oversized.steps.push(...Array.from({ length: 61 - oversized.steps.length }, (_, index) => ({
    id: `redundant-${index + 1}`, op: 'visible', testId: 'resources', value: true, requirementIds: ['R1'], session: 'visitor',
  })));
  const missingLayout = { ...browser, steps: browser.steps.filter(step => step.id !== 'layout-fit') };
  const historicalBrowser = structuredClone(browser);
  historicalBrowser.steps.find(step => step.id === 'order-before').values = ['未定', '先到期', '后到期'];
  const patch = { replacements: [{ id: 'order-before', changes: { values: browser.steps.find(step => step.id === 'order-before').values } }] };
  const sent = [];
  const f = await fixture(t, { getPlanning: () => data, getPlanningSync: () => data, dependencies: {
    readPriorBrowser: async () => sent.length === 5 ? historicalBrowser : null,
    createModel: options => createVerificationRepairRoutingModel({
    ...options, fetchImpl: async (_url, request) => {
      const payload = JSON.parse(request.body);
      sent.push({ payload, data: JSON.parse(payload.messages[1].content) });
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify([http, invalid, inferredMove, oversized, missingLayout, patch][sent.length - 1]) } }] });
    },
  }, async () => sent.length === 4 ? browser : null) } });
  const prior = await wait(f.service, (await propose(f.service)).id, 'draft');
  assert.equal(prior.nextGenerationStage, 'browser');
  const failed = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(failed.errorCode, 'invalid_model_response');
  const recovery = createVerificationRecovery({ root: f.rootDir, getPlanning: () => data });
  const recovered = await recovery.read({ ...ids, proposalId: failed.id });
  assert.match(recovered.diagnostic.message, /move.*sourceText/u);
  const db = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
  const historicalFailure = db.prepare('UPDATE proposals SET error=? WHERE id=?');
  try {
    historicalFailure.run(DEPENDENCY_SCOPE_COVERAGE_ERROR, failed.id);
    assert.deepEqual(await recovery.read({ ...ids, proposalId: failed.id }), recovered);
    await assert.rejects(recovery.read({ ...ids, proposalId: failed.id }, { editable: true }), /阶段清单失败记录仅供查看/u);
  } finally {
    historicalFailure.run(failed.errorCode, failed.id);
    db.close();
  }
  const inferred = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(inferred.errorCode, 'invalid_model_response');
  assert.equal(inferred.repairOf, failed.id);
  assert.equal(inferred.nextGenerationStage, 'browser');
  const inferredReceipt = JSON.parse(await readFile(path.join(f.rootDir, 'receipts', inferred.id + '.json')));
  assert.deepEqual(JSON.parse(inferredReceipt.content), inferredMove);
  const { diagnostic } = await recovery.read({ ...ids, proposalId: inferred.id });
  assert.equal(diagnostic.field, 'taskScopes');
  assert.match(diagnostic.message, /stay-in-column（R3）.*明确要求同列拖放保留卡片.*expect:"stay".*保留真实拖拽/u);
  const exceeded = await wait(f.service, (await propose(f.service)).id, 'failed');
  assert.equal(exceeded.errorCode, 'invalid_model_response');
  assert.equal(exceeded.repairOf, inferred.id);
  assert.equal(exceeded.receiptState, 'saved');
  const layoutFailure = await wait(f.service, (await propose(f.service)).id, item => ['draft', 'failed'].includes(item?.status));
  assert.equal(layoutFailure.status, 'failed', 'ordinary visible/text coverage does not prove confirmed screen adaptation');
  assert.equal(layoutFailure.repairOf, exceeded.id);
  const row = await wait(f.service, (await propose(f.service)).id, item => ['draft', 'failed'].includes(item?.status));
  assert.equal(row.status, 'draft', row.errorCode);
  assert.equal(row.repairOf, layoutFailure.id);
  assert.equal(row.actions.canApprove, true);
  assert.deepEqual(row.proposal.steps.slice(0, 1), prior.proposal.steps);
  assert.deepEqual(row.proposal.browser.steps, browser.steps);
  assert.deepEqual(row.proposal.steps.slice(1).map(step => [step.type, step.requirementIds[0], step.artifact.kind]),
    [['artifact', 'R14', 'layout'], ['artifact', 'R15', 'node-tests'], ['artifact', 'R16', 'readme']]);
  const upstream = row.proposal.taskScopes.find(scope => scope.taskId === 'BASE').browserStepIds;
  assert.ok(upstream.includes('after'));
  assert.ok(upstream.includes('order-after'));
  assert.ok(upstream.includes('layout-fit'));
  assert.equal(row.proposal.taskScopes.find(scope => scope.taskId === 'FINAL').httpStepIds.length, 4);
  assert.equal(sent.length, 6);
  assert.equal(sent[0].payload.max_tokens, verificationModelPolicy.largePlanMaxTokens);
  assert.equal(sent[0].data.remainingHttpSteps, 37);
  assert.ok(sent[0].data.requirements.every(item => !artifactIds.includes(item.id)));
  assert.deepEqual(sent[1].data.dragRequirements, ['R1']);
  assert.deepEqual(sent[1].data.browserTaskTargets, [{
    taskId: 'BASE', requirements: runtime.map(id => ({ id, pages: ['/'] })), readyRequirementIds: runtime,
  }]);
  assert.match(sent[2].data.retryFeedback, /move.*sourceText/u);
  assert.deepEqual(sent[3].data.repair, { fromProposalId: inferred.id, proposal: inferredMove });
  assert.ok(sent[3].data.retryFeedback.endsWith(diagnostic.message));
  assert.deepEqual(sent[4].data.repair, { fromProposalId: exceeded.id, proposal: oversized });
  assert.equal(verificationModelPolicy.browserStepLimit, 60);
  assert.match(sent[4].payload.messages[0].content, /最多4会话、60步/u);
  assert.match(sent[4].data.retryFeedback, /上一稿有 61 步。.*不超过 60 步.*可观察结果断言：R3/u);
  assert.match(sent[4].data.retryFeedback, /同一会话复用.*真实业务数据.*两次 itemOrder 和中间真实操作.*后续任务专属检查放在上游结果之后或独立会话/u);
  assert.ok(sent[4].data.retryFeedback.endsWith(JSON.stringify(browser)));
  assert.match(sent[4].data.retryFeedback, /同需求、同任务图的旧冻结浏览器定义/u);
  assert.deepEqual(sent[4].data.browserTaskTargets, sent[1].data.browserTaskTargets);
  assert.deepEqual(sent[5].data.browserRepairBaseline.steps, historicalBrowser.steps);
  assert.match(sent[5].payload.messages[0].content, /replacements/u);
  const receipt = JSON.parse(await readFile(path.join(f.rootDir, 'receipts', row.id + '.json')));
  assert.deepEqual(JSON.parse(receipt.content), patch);
  const forged = structuredClone(row.proposal);
  forged.steps.at(-1).requirementIds = ['R13'];
  await assert.rejects(importManual(f.service, forged), code('invalid_proposal'));
  assert.equal((await f.service.approve(edit(row))).proposal.approved, true);
  const grant = f.service.workerExecution({ ...ids, proposalId: row.id, revision: row.revision, jobId: 'browser-repair', executionId: 'browser-repair-execution' });
  const scoped = compileTaskManifest({ manifest: grant.manifest, taskId: 'BASE', tasks: grant.task.tasks });
  const ordering = ['open', 'order-before', 'sort', 'order-after', 'layout-fit'];
  assert.deepEqual(scoped.browser.steps.map(step => step.id).filter(id => ordering.includes(id)), ordering);
});

test('exact pre-ordinal frozen manifests can be read without granting current approval', async () => {
  const { inspectPreviouslyFrozenDefinition } = await import('../lib/verification-planning-service.mjs');
  const data = planning();
  const input = { proposal: proposal(), requirements: ['R1'], binding: { ...ids, specRevision: data.run.specRevision, planRevision: data.run.planRevision }, tasks: data.run.tasks };
  const current = inspectVerificationProposal(input);
  const { policyHash: ignoredPolicy, manifestHash: ignoredHash, checks: ignoredChecks, ...body } = current;
  for (const [planningPolicyHash, policyHash] of [
    ['95f142ca7e7f28723d959314306a8ef227a2b54dc5558668668fe5cd3540e6db', '4cba1306b053bcf9c34a44e2188bb15b0ffed895d5594246a8e4a4d60d0457df'],
    ['972f07deab815886412b68cadba510d51d885f8a5d4976d536d1fee30203598b', 'b4ccb7ed61418397e806e90e3d90e5e9d541f35005417369a7825f23a68cae6a'],
    ['21f01949b279eb3c46d21d3298b899bcdf01cc00660b5873c8a565d6903d6ab9', verificationPolicyHash],
  ]) {
    const manifestHash = createHash('sha256').update(canonicalJSON({ ...body, policyHash })).digest('hex');
    const identity = { planningPolicyHash, manifestHash };
    assert.equal(inspectPreviouslyFrozenDefinition(input, identity).manifestHash, manifestHash);
    if (policyHash === verificationPolicyHash) {
      assert.equal(current.manifestHash, manifestHash);
      continue; // The caller compares the current manifest; there is no historical override.
    }
    assert.notEqual(current.manifestHash, manifestHash);
    assert.throws(() => inspectPreviouslyFrozenDefinition({ ...input, binding: { ...input.binding, planRevision: 'e'.repeat(64) } }, identity));
    const changed = structuredClone(input); changed.proposal.steps[0].request.assertions[0].value = 201;
    assert.throws(() => inspectPreviouslyFrozenDefinition(changed, identity));
    assert.throws(() => inspectPreviouslyFrozenDefinition(input, { ...identity, manifestHash: '0'.repeat(64) }));
  }
});

test('completed frozen Worker restoration takes precedence over planning compatibility and never grants new dispatch', async t => {
  for (const mode of ['complete', 'missing freeze', 'active worker', 'changed approval', 'changed source']) await t.test(mode, async child => {
    const data = planning(); const f = await fixture(child, { getPlanning: () => data, getPlanningSync: () => data });
    const imported = await importManual(f.service); const approved = (await f.service.approve(edit(imported))).proposal;
    await f.service.shutdown();
    const database = new DatabaseSync(path.join(f.rootDir, 'verification.sqlite'));
    const row = database.prepare('SELECT * FROM proposals WHERE id=?').get(approved.id);
    const snapshot = JSON.parse(row.snapshot), definition = JSON.parse(row.proposal), approval = JSON.parse(row.approval);
    snapshot.binding.policyHash = '95f142ca7e7f28723d959314306a8ef227a2b54dc5558668668fe5cd3540e6db';
    snapshot.key = contentRevision(snapshot.binding);
    const revision = contentRevision({ proposal: definition, binding: snapshot.binding, policyHash: snapshot.binding.policyHash });
    approval.revision = revision;
    const inspected = inspectVerificationProposal({proposal:definition,binding:snapshot.context.binding,requirements:['R1'],tasks:data.run.tasks});
    const { policyHash: ignoredPolicy, manifestHash: ignoredManifest, checks: ignoredChecks, ...body } = inspected;
    const manifestHash = createHash('sha256').update(canonicalJSON({...body,policyHash:'4cba1306b053bcf9c34a44e2188bb15b0ffed895d5594246a8e4a4d60d0457df'})).digest('hex');
    const history = JSON.parse(row.history).map(entry => entry.status === 'approve' ? {...entry,revision,manifestHash} : entry);
    const serializedApproval = JSON.stringify(approval);
    database.prepare('UPDATE proposals SET snapshot=?,context_key=?,revision=?,manifest_hash=?,approval=?,history=? WHERE id=?').run(JSON.stringify(snapshot),snapshot.key,revision,manifestHash,serializedApproval,JSON.stringify(history),row.id);
    if (mode !== 'missing freeze') database.prepare('INSERT INTO execution_freezes VALUES(?,?,?,?,?)').run(row.id,snapshot.key,revision,manifestHash,new Date().toISOString());
    database.prepare('INSERT INTO worker_executions VALUES(?,?,?,?,?,?,?,?,?)').run('original-job','original-execution',row.id,snapshot.key,revision,manifestHash,createHash('sha256').update(serializedApproval).digest('hex'),mode === 'active worker'?'active':'completed',new Date().toISOString());
    if (mode === 'changed approval') database.prepare('UPDATE proposals SET approval=? WHERE id=?').run(JSON.stringify({...approval,feedback:'changed'}),row.id);
    database.close();
    if (mode === 'changed source') {data.project.sourceGeneration=1;data.run.sourceGeneration=1;}
    const restored = await f.open();
    const input = {...ids,proposalId:row.id,revision,jobId:'original-job',executionId:'original-execution'};
    if (mode === 'complete') {
      const grant = restored.workerExecution(input,{historical:true});assert.equal(grant.manifest.manifestHash,manifestHash);assert.equal(grant.assertCurrent(),true);
      assert.throws(()=>restored.workerExecution(input));
      assert.throws(()=>restored.workerExecution({...input,jobId:'another-job',executionId:'another-execution'},{historical:true}));
    } else assert.throws(()=>restored.workerExecution(input,{historical:true}));
  });
});
