import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectStore } from '../lib/store.mjs';
import { Orchestrator } from '../lib/orchestrator.mjs';
import { createEngineeringModel } from '../lib/engineering-model.mjs';
import * as planner from '../lib/planner.mjs';
import { inspectPlannedTaskGraph } from '../lib/planned-task-executor.mjs';
import { engineeringBrowserIssue } from '../lib/engineering-browser-readiness.mjs';

test('frontend-only per-item deletion requires independent item and action selectors', () => {
  const requirement = { id: 'DELETE', title: '逐条删除', sourceQuote: '每个条目有删除按钮，只删除该条目，其他条目和顺序不变。' };
  const view = { path: '/', requirementIds: ['DELETE'], selectors: [{ testId: 'items', role: 'list' }] };
  const proposal = { views: [view], routes: [], tasks: [] };
  const issue = () => engineeringBrowserIssue({ requirements: [requirement] }, proposal);
  assert.match(issue(), /独立的条目选择器/); assert.match(issue(), /删除入口/);
  view.selectors.push({ testId: 'item', role: 'listitem' });
  assert.doesNotMatch(issue(), /独立的条目选择器/); assert.match(issue(), /删除入口/);
  view.selectors.push({ testId: 'delete-item', role: 'button' });
  assert.equal(issue(), '');
  requirement.sourceQuote = '每个条目只读，不允许删除。';
  view.selectors = [{ testId: 'items', role: 'list' }];
  assert.equal(issue(), '');
  requirement.sourceQuote = '点击清空列表，一次删除全部条目。';
  assert.equal(issue(), '');
});
import { source, spec, proposal, until } from './helpers/engineering-role-case.mjs';

const config = { baseUrl: 'https://model.invalid/v1', model: 'automatic-plan-fixture' };
const reply = value => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: typeof value === 'string' ? value : JSON.stringify(value) } }],
  usage: { prompt_tokens: 20, completion_tokens: 10 } }));

function plan() {
  const value = structuredClone(proposal), prototype = value.tasks[0];
  const task = (id, name, dependsOn, writePaths, inputs, outputs, acceptance) => ({
    ...prototype, id, title: name, description: name, requirementIds: [...prototype.requirementIds],
    workflowModule: { group: '资源访问', name }, dependsOn, writePaths, inputs, outputs, acceptance,
  });
  value.tasks = [
    task('FOUNDATION', '资源入口', [], ['public/app.js', 'src/app.mjs'], ['确认规格'], ['可启动资源入口'], ['资源页能启动']),
    task('QUERY', '资源列表', ['FOUNDATION'], ['src/resources.mjs'], ['可启动资源入口'], ['可读资源列表'], ['资源列表显示确认数据']),
    task('STATUS', '资源可用状态', ['FOUNDATION'], ['src/status.mjs'], ['可启动资源入口'], ['可用状态'], ['可读资源状态']),
    task('FINAL', '资源整体验收', ['QUERY', 'STATUS'], ['docs/handoff.md'], ['可读资源列表', '可用状态'], ['完整资源交付验收'], ['按原规格验证完整用户流程']),
  ];
  return value;
}

async function setup(t, drafts, { automatic = true, specification = spec, sourceText = source } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'automatic-executable-plan-'));
  const store = await new ProjectStore(root).init(), requests = [];
  const orchestrator = new Orchestrator(store, { ...planner, getModelConfig: () => ({ configured: true }),
    analyzeWithModel: (text, name, options) => planner.analyzeWithModel(text, name, { ...options, config, fetchImpl: async () => reply(specification) }),
    createEngineeringModel: () => createEngineeringModel({ config, fetchImpl: async (_url, request) => {
      requests.push(JSON.parse(request.body));
      assert.ok(drafts[requests.length - 1], 'unexpected engineering request');
      return reply(drafts[requests.length - 1]);
    } }),
  }, { stepDelayMs: 0 });
  t.after(async () => {
    await orchestrator.shutdown();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('automatic-executable-plan-'));
    await rm(root, { recursive: true, force: true });
  });
  const project = await store.create({ name: '资源项目', source: { filename: '需求.md', content: sourceText } });
  const run = await orchestrator.createRun(project.id, { mode: 'model' }, automatic ? {
    automaticDelivery: { status: 'queued', stage: 'spec' }, budget: { specificationMaxCalls: 1, engineeringMaxCalls: 3 },
  } : {});
  await until(() => run.status === 'awaiting_spec');
  const approvedSpec = structuredClone(run.spec), specRevision = run.specRevision, sourceRevision = run.sourceRevision;
  const action = (input, options) => orchestrator.action(project.id, run.id, input, options);
  const approvePlan = options => action({ action: 'approve_plan', revision: run.planRevision, specRevision: run.specRevision }, options);
  await action({ action: 'approve_spec', revision: run.specRevision });
  return { root, run, requests, approvePlan, approvedSpec, specRevision, sourceRevision, orchestrator, project };
}

test('automatic engineering retries real entry and integration errors before publishing a plan', async t => {
  const ready = plan(), extraRoot = structuredClone(ready), missingFinal = structuredClone(ready);
  extraRoot.tasks[1].dependsOn = [];
  missingFinal.tasks[3].dependsOn = ['QUERY'];
  const { run, root, requests, approvePlan, approvedSpec, specRevision, sourceRevision } = await setup(t, [extraRoot, missingFinal, ready]);
  await until(() => run.status === 'awaiting_review');
  assert.equal(run.dependencyExecution, true);
  assert.equal(run.approvals.plan, null);
  assert.equal(inspectPlannedTaskGraph({ tasks: run.tasks }).integrationTaskId, 'FINAL');
  assert.deepEqual(run.engineeringPlan.proposal, ready);
  assert.deepEqual(run.spec, approvedSpec);
  assert.equal(run.specRevision, specRevision);
  assert.equal(run.sourceRevision, sourceRevision);
  assert.equal(run.engineeringCalls, 3);
  assert.deepEqual(run.engineeringHistory.map(attempt => [attempt.status, attempt.receiptState, attempt.requestState]), [
    ['failed', 'saved', 'settled'], ['failed', 'saved', 'settled'], ['succeeded', 'saved', 'settled'],
  ]);
  assert.match(requests[0].messages[0].content, /唯一无前置任务须负责 src\/app\.mjs/u);
  assert.match(requests[0].messages[0].content, /sourceText 定位源.*testId.*真实可见条目文字/u);
  assert.match(requests[0].messages[0].content, /原文明示深浅主题切换.*独立当前状态选择器.*精确可见文字或可读值/u);
  assert.match(requests[1].messages.at(-1).content, /基础入口/u);
  assert.match(requests[2].messages.at(-1).content, /最终集成节点/u);
  assert.deepEqual(JSON.parse(requests[1].messages.at(-2).content.split('\n').at(-1)), extraRoot);
  assert.deepEqual(JSON.parse(requests[2].messages.at(-2).content.split('\n').at(-1)), missingFinal);
  for (const [index, attempt] of run.engineeringHistory.entries()) {
    const receipt = JSON.parse(await readFile(path.join(root, '.private', 'engineering-receipts', run.projectId, run.id, `${attempt.receipt.id}.json`), 'utf8'));
    assert.deepEqual(JSON.parse(receipt.content), [extraRoot, missingFinal, ready][index]);
  }
  await approvePlan({ automatic: true });
  await until(() => run.status === 'succeeded');
  assert.equal(run.approvals.plan.revision, run.planRevision);
});

test('automatic engineering stops repeated graph failures and publishes no plan', async t => {
  const extraRoot = plan();
  extraRoot.tasks[1].dependsOn = [];
  const { run, requests } = await setup(t, [extraRoot, extraRoot]);
  await until(() => run.status === 'failed');
  assert.equal(requests.length, 2);
  assert.equal(run.engineeringPlan, undefined);
  assert.equal(run.approvals.plan, null);
  assert.equal(run.planRevision, null);
  assert.ok(run.engineeringHistory.every(attempt => attempt.status === 'failed' && attempt.receiptState === 'saved'));
});

test('the same number of unknown fields in one task does not hide different repair evidence', async t => {
  const ready = plan(), first = structuredClone(ready), second = structuredClone(ready);
  first.tasks[0].requirementIdsNote = '归属说明';
  second.tasks[0].dependsOnNote = '依赖说明';
  const { run, requests } = await setup(t, [first, second, ready]);
  await until(() => run.status === 'awaiting_review');
  assert.equal(requests.length, 3);
  assert.deepEqual(run.engineeringHistory.map(attempt => attempt.status), ['failed', 'failed', 'succeeded']);
  assert.match(requests[1].messages.at(-1).content, /任务 FOUNDATION.*不支持的字段名：requirementIdsNote/u);
  assert.match(requests[2].messages.at(-1).content, /任务 FOUNDATION.*不支持的字段名：dependsOnNote/u);
  assert.match(requests[2].messages.at(-1).content, /description.*只写各自的编号.*完整、合法的裸JSON对象/u);
  assert.deepEqual(run.engineeringPlan.proposal, ready);
});

function artifactCase() {
  const constraints = [
    ['R-002', '目录结构与模块划分', '界面与业务逻辑按职责分离，README 说明真实目录。'],
    ['R-003', '测试与运行验证', '执行资源读取自动化测试并通过。'],
    ['R-004', 'README 文档', '在 README 说明结构、技术和启动方式。'],
  ].map(([id, title, description]) => ({ id, title, description, kind: 'constraint', sourceQuote: description, acceptance: [description] }));
  const specification = { ...structuredClone(spec), requirements: [...spec.requirements, ...constraints] };
  const sourceText = [source, ...constraints.map(requirement => requirement.sourceQuote)].join('\n');
  const ready = plan();
  ready.tasks.at(-1).writePaths = ['README.md', 'tests/resources.test.mjs'];
  ready.tasks.at(-1).requirementIds.push(...constraints.map(requirement => requirement.id));
  return { ready, specification, sourceText };
}

test('automatic engineering retries source artifact mapping and path ownership before approval', async t => {
  const { ready, specification, sourceText } = artifactCase();
  const earlierRequirement = structuredClone(ready), earlierFile = structuredClone(ready);
  earlierRequirement.tasks[1].requirementIds.push('R-002');
  earlierRequirement.views[0].requirementIds.push('R-002');
  earlierFile.tasks[1].writePaths.push('tests/resources.test.mjs');
  earlierFile.tasks.at(-1).writePaths.pop();
  const { run, requests, approvePlan, approvedSpec } = await setup(t, [earlierRequirement, earlierFile, ready], { specification, sourceText });
  await until(() => run.status === 'awaiting_review');
  assert.equal(run.engineeringCalls, 3);
  assert.deepEqual(JSON.parse(requests[0].messages[2].content).repositoryEvidenceRequirements, [
    { id: 'R-002', kind: 'layout' }, { id: 'R-003', kind: 'node-tests' }, { id: 'R-004', kind: 'readme' },
  ]);
  assert.match(requests[1].messages.at(-1).content, /R-002.*从业务接口和浏览器页面的映射移除/u);
  assert.match(requests[2].messages.at(-1).content, /R-003.*文件归属无效/u);
  assert.deepEqual(run.engineeringPlan.proposal, ready);
  assert.deepEqual(run.spec, approvedSpec);
  assert.deepEqual(run.engineeringPlan.roleDefinitions.map(role => role.text), specification.roles);
  await approvePlan({ automatic: true });
  await until(() => run.status === 'succeeded');
});

test('automatic engineering strips only duplicate terminal file-proof ownership while retaining a revalidatable original receipt', async t => {
  const { ready, specification, sourceText } = artifactCase();
  const duplicate = structuredClone(ready);
  duplicate.tasks[1].requirementIds.push('R-002');
  const original = '```json\n' + JSON.stringify(duplicate) + '\n```';
  const { run, root, requests, approvePlan, project, orchestrator } = await setup(t, [original], { specification, sourceText });
  await until(() => run.status === 'awaiting_review');
  assert.equal(requests.length, 1);
  assert.deepEqual(run.engineeringPlan.proposal, ready);
  const attempt = run.engineeringHistory[0];
  const normalization = [{ taskId: 'QUERY', removedRequirementIds: ['R-002'] }];
  assert.deepEqual(attempt.normalizedArtifactOwners, normalization);
  const receiptPath = path.join(root, '.private', 'engineering-receipts', run.projectId, run.id, `${attempt.id}.json`);
  assert.equal(JSON.parse(await readFile(receiptPath, 'utf8')).content, original);
  await approvePlan({ automatic: true });
  await until(() => run.status === 'succeeded');
  const archivedAttempt = { ...attempt, status: 'failed', code: 'invalid_model_response' };
  const frozen = { ...run, engineeringHistory: [archivedAttempt] };
  const { chosen } = await orchestrator.findSavedEngineeringDraft(project, frozen, { changedArtifactOwnership: true });
  assert.equal(chosen.attempt.id, attempt.id);
  assert.deepEqual(chosen.normalizedArtifactOwners, normalization);
  assert.equal(chosen.plan.hash, run.engineeringPlan.hash);
  const stale = { ...archivedAttempt, specRevision: '0'.repeat(64) };
  assert.equal((await orchestrator.findSavedEngineeringDraft(project, { ...run, engineeringHistory: [stale] }, { changedArtifactOwnership: true })).chosen, null);
});

test('source artifact descriptor rejects non-executable test filenames during automatic approval', async t => {
  const { ready, specification, sourceText } = artifactCase();
  ready.tasks.at(-1).writePaths = ['README.md', 'tests/resources.mjs'];
  const { run, approvePlan } = await setup(t, [ready], { automatic: false, specification, sourceText });
  await until(() => run.status === 'awaiting_review');
  await assert.rejects(approvePlan({ automatic: true }), { code: 'unsupported_task_graph', message: /R-003.*tests\/\*\.test\.mjs/u });
  assert.equal(run.approvals.plan, null);
  await approvePlan();
  await until(() => run.status === 'succeeded');
});

test('non-executable module plans can still be exported manually after automatic approval refuses them', async t => {
  const extraRoot = plan();
  extraRoot.tasks[1].dependsOn = [];
  const { run, requests, approvePlan } = await setup(t, [extraRoot], { automatic: false });
  await until(() => run.status === 'awaiting_review');
  assert.equal(run.dependencyExecution, true);
  assert.doesNotMatch(requests[0].messages[0].content, /本次工程草案用于自动交付/u);
  await assert.rejects(approvePlan({ automatic: true }), { code: 'unsupported_task_graph' });
  assert.equal(run.approvals.plan, null);
  await approvePlan();
  await until(() => run.status === 'succeeded');
  assert.equal(run.approvals.plan.revision, run.planRevision);
  assert.deepEqual(run.engineeringPlan.proposal, extraRoot);
});

test('engineering preflight rejects an empty-only filter and a page delivered after the task that needs it', () => {
  const value = plan();
  const requirements = [{ id: 'R-FILTER', title: '优先级筛选' }, { id: 'R-RESPONSIVE', title: '响应式页面' }];
  value.views.push({ path: '/filters', requirementIds: ['R-FILTER', 'R-RESPONSIVE'], selectors: [
    { testId: 'priority', role: 'combobox' }, { testId: 'empty', role: 'status' },
  ] });
  value.tasks[0].requirementIds.push('R-FILTER');
  value.tasks[1].requirementIds.push('R-RESPONSIVE');
  value.tasks[1].writePaths.push('public/filters.html');
  assert.match(engineeringBrowserIssue({ requirements }, value), /R-FILTER.*结果列表.*FOUNDATION.*尚未可用.*R-RESPONSIVE.*布局区域/u);
  value.tasks[0].requirementIds.pop();
  value.tasks[1].requirementIds.push('R-FILTER');
  value.views.at(-1).selectors.push({ testId: 'result-list', role: 'list' }, { testId: 'filters-region', role: 'region' });
  assert.equal(engineeringBrowserIssue({ requirements }, value), '');
});

test('each responsive view needs an approved layout selector even if another view has one', () => {
  const layoutRequirement = 'R-007', themeRequirement = 'R-005';
  const requirements = [
    { id: layoutRequirement, title: '简约现代化界面与响应式适配' },
    { id: themeRequirement, title: '深色与浅色主题切换' },
  ];
  const settings = { path: '/settings.html', requirementIds: [themeRequirement, layoutRequirement], selectors: [
    { testId: 'settings-theme-note', role: 'status' },
  ] };
  const value = { ...plan(), views: [{ path: '/', requirementIds: [layoutRequirement], selectors: [
    { testId: 'task-board', role: 'main' },
  ] }, settings] };
  assert.match(engineeringBrowserIssue({ requirements }, value), /^R-007.*\/settings\.html.*布局区域.*main、region/u);
  settings.selectors.push({ testId: 'settings-layout', role: 'region' });
  assert.equal(engineeringBrowserIssue({ requirements }, value), '');
  settings.selectors.pop();
  settings.requirementIds = [themeRequirement];
  assert.equal(engineeringBrowserIssue({ requirements }, value), '');
});

test('an explicit dark/light theme mode needs a control and independently readable current state on an available view', () => {
  const requirement = { id: 'R-THEME', title: '界面外观', kind: 'functional', sourceQuote: '支持深色与浅色主题切换。' };
  const main = { path: '/', requirementIds: [requirement.id], selectors: [{ testId: 'theme-toggle', role: 'button' }] };
  const settings = { path: '/settings', requirementIds: [requirement.id], selectors: [{ testId: 'theme-current', role: 'status' }] };
  const proposal = plan();
  proposal.views = [main, settings];
  proposal.tasks[0].requirementIds.push(requirement.id);
  proposal.tasks[0].writePaths.push('public/index.html');
  proposal.tasks[1].writePaths.push('public/settings.html');
  const decide = () => engineeringBrowserIssue({ requirements: [requirement] }, proposal);
  assert.match(decide(), /R-THEME.*同一承接页面.*独立可读取.*data-theme/u);
  settings.selectors.push({ testId: 'appearance-select', role: 'combobox' });
  assert.match(decide(), /FOUNDATION.*R-THEME.*尚未可用/u);
  main.selectors.push({ testId: 'currentThemeLabel', role: 'status' });
  assert.equal(decide(), '');
  main.selectors.at(-1).role = 'button';
  assert.match(decide(), /FOUNDATION.*尚未可用/u);
  main.selectors.at(-1).role = 'status';
  main.selectors[0].testId = 'save-settings';
  assert.match(decide(), /FOUNDATION.*尚未可用/u);
  main.selectors[0] = { testId: 'color-scheme-select', role: 'combobox' };
  requirement.sourceQuote = 'The operator can switch between dark and light themes.';
  assert.equal(decide(), '');
  settings.selectors.pop();
  main.selectors = [{ testId: 'theme-toggle', role: 'button' }];
  for (const quote of ['界面采用浅色主题。', '采用明暗布局展示报告，但不用切换主题。', '暂不支持深色与浅色主题切换。',
    'This release does not support switching between dark and light themes.', '支持主题切换。', '支持切换深色与浅色的图片。']) {
    requirement.sourceQuote = quote;
    assert.equal(decide(), '', quote);
  }
});

test('explicit browser record edits and deletions require separate approved item controls', () => {
  const requirement = { id: 'R-001', kind: 'functional', title: '管理任务', sourceQuote: '支持任务的创建、编辑、删除。' };
  const requirementIds = [requirement.id];
  const view = { path: '/index.html', requirementIds, selectors: [
    { testId: 'task-card-draggable', role: 'listitem' },
    { testId: 'btn-save-task', role: 'button' },
    { testId: 'edit-delete-task', role: 'button' },
    { testId: 'confirm-delete-button', role: 'button' },
  ] };
  const proposal = { tasks: [], views: [view], routes: [
    { method: 'PUT', path: '/api/tasks/:parameter', requirementIds },
    { method: 'DELETE', path: '/api/tasks/:parameter', requirementIds },
  ] };
  const issue = () => engineeringBrowserIssue({ requirements: [requirement] }, proposal);
  assert.match(issue(), /R-001.*\/index\.html.*缺少可识别的编辑入口.*R-001.*\/index\.html.*缺少可识别的删除入口/u);
  view.selectors.push({ testId: 'taskEditLink', role: 'link' });
  view.selectors.push({ testId: 'task-delete-button', role: 'status' });
  assert.doesNotMatch(issue(), /编辑入口/u);
  assert.match(issue(), /删除入口/u);
  view.selectors.at(-1).role = 'button';
  assert.equal(issue(), '');

  view.selectors.splice(4);
  proposal.routes[0].path += '/status';
  proposal.routes.pop();
  assert.equal(issue(), '', 'a status subresource by itself does not imply a separate item edit entry');
  proposal.routes.push({ method: 'DELETE', path: '/api/tasks/:parameter', requirementIds });
  view.selectors = [{ testId: 'task-form', role: 'form' }];
  assert.equal(issue(), '', 'backend-only or non-item views do not imply item controls');
});

// The single-task path must apply the same readiness gate as a multi-module graph.
test('automatic single-task mobile plan repairs missing layout before plan approval', async t => {
  const mobileSpec=structuredClone(spec);mobileSpec.requirements[0].title='中文界面与多设备可操作';
  mobileSpec.requirements[0].description='桌面和手机浏览器均可操作';
  mobileSpec.requirements[0].acceptance.push('在手机浏览器中可查看资源列表');
  const invalid=structuredClone(proposal);invalid.views[0].selectors=[{testId:'resource-row',role:'status'}];
  const fixed=structuredClone(invalid);fixed.views[0].selectors.push({testId:'resource-main',role:'main'});
  const {run,requests,approvePlan,approvedSpec,specRevision}=await setup(t,[invalid,fixed],{specification:mobileSpec});
  await until(()=>run.status==='awaiting_review');assert.equal(requests.length,2);
  assert.match(requests[1].messages.at(-1).content,/布局区域/);
  assert.deepEqual(run.spec,approvedSpec);assert.equal(run.specRevision,specRevision);
  assert.equal(run.approvals.plan,null);assert.ok(run.engineeringPlan.proposal.views[0].selectors.some(s=>s.role==='main'));
  await approvePlan({automatic:true});await until(()=>run.status==='succeeded');
});


test('a historical approved single-task plan exposes the engineering repair checkpoint', async t => {
  const mobileSpec=structuredClone(spec);mobileSpec.requirements[0].description='桌面和手机浏览器可操作';
  const old=structuredClone(proposal);old.views[0].selectors=[{testId:'resources',role:'status'}];
  const {run,orchestrator,approvePlan,requests}=await setup(t,[old],{automatic:false,specification:mobileSpec});
  await until(()=>run.status==='awaiting_review');await approvePlan();await until(()=>run.status==='succeeded');
  assert.notEqual(run.dependencyExecution,true);
  run.automaticDelivery={status:'failed',stage:'verification'};
  const revision=run.planRevision;assert.match(orchestrator.automaticEngineeringRepairIssue(run),/布局区域/);
  assert.equal(run.planRevision,revision);assert.equal(requests.length,1);
  const exhausted={...run,engineeringCalls:3,engineeringBudget:{...run.engineeringBudget,maxCalls:3}};assert.equal(orchestrator.engineeringRemaining(exhausted),0);
});

test('approved page observability revision preserves old controls and invalidates approval', async t => {
 const draft=structuredClone(proposal);draft.tasks[0].writePaths.push('public/index.html');
 const {run,orchestrator,project,approvePlan,specRevision}=await setup(t,[draft]);
 await until(()=>run.status==='awaiting_review');await approvePlan({automatic:true});await until(()=>run.status==='succeeded');
 const revision=run.planRevision, oldSelectors=structuredClone(run.engineeringPlan.proposal.views[0].selectors);
 await orchestrator.action(project.id,run.id,{action:'revise_view_selectors',revision,changes:[{id:'view-list',selectors:[{testId:'resource-label-region',role:'group'}]}],feedback:'Add a real readable label region'});
 await until(()=>run.status==='awaiting_review');assert.notEqual(run.planRevision,revision);assert.equal(run.specRevision,specRevision);assert.equal(run.approvals.plan,null);
 assert.deepEqual(run.engineeringPlan.proposal.views[0].selectors.slice(0,oldSelectors.length),oldSelectors);
 assert.equal(run.revisionHistory.plan.at(-1).revision,revision);
 assert.match(run.tasks[0].description,/resource-label-region/);
 await assert.rejects(orchestrator.action(project.id,run.id,{action:'revise_view_selectors',revision,changes:[{id:'view-list',selectors:[{testId:'another',role:'group'}]}]}),/变化|版本/);
 await assert.rejects(orchestrator.action(project.id,run.id,{action:'revise_view_selectors',revision:run.planRevision,changes:[{id:'view-list',selectors:[oldSelectors[0]]}]}),/观察修订无效/);
});
