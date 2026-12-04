import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createVerificationControl, compileManifest } from '../lib/verification-contract.mjs';
import { browserScenarioChecks, browserScenarioPolicyHash } from '../lib/browser-scenario-contract.mjs';
import { validateProjectFiles } from '../lib/project-files.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const binding = { projectId: 'leased-project', runId: 'confirmed-planning-run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64), sourceRevision: 'c'.repeat(64) };
const plainBinding = Object.fromEntries(['projectId', 'runId', 'specRevision', 'planRevision'].map(key => [key, binding[key]]));
const tasks = [
  { id: 'base', title: '基础服务', description: '实现基础运行和页面', dependsOn: [], requirementIds: ['R1'], inputs: ['确认规格'], outputs: ['基础API与网页'], acceptance: ['基础正常'], writePaths: ['src/app.mjs', 'public/index.html'] },
  { id: 'feature', title: '新增功能', description: '实现独立功能', dependsOn: ['base'], requirementIds: ['R2'], inputs: ['已验收基础'], outputs: ['功能模块'], acceptance: ['功能正常'], writePaths: ['src/feature.mjs'] },
  { id: 'integration', title: '集成与说明', description: '完整集成与交付说明', dependsOn: ['feature'], requirementIds: ['R1', 'R2'], inputs: ['全部已验收模块'], outputs: ['集成说明与完整验证'], acceptance: ['整体验收通过'], writePaths: ['docs/README.md'] },
];
function approved(executionTasks = tasks, selectReset, deletion, cardActions, readback, numericRework, repositoryLayout) {
  const proposal = { version: 1, id: 'leased-joint', name: '逐任务批准定义', sessions: [],
    steps: ['base', 'feature'].map((id, index) => ({ id, type: 'request', dependsOn: [], requirementIds: [`R${index + 1}`], request: { id: `${id}_request`, method: 'GET', path: `/${id}`, assertions: [{ id: `${id}_status`, op: 'status', value: 200 }] } })),
    browser: { version: 1, sessions: ['base_session', 'feature_session'], steps: ['base', 'feature'].flatMap((id, index) => [
      { id: `${id}_goto`, session: `${id}_session`, requirementIds: [`R${index + 1}`], op: 'goto', path: '/' },
      { id: `${id}_visible`, session: `${id}_session`, requirementIds: [`R${index + 1}`], op: 'visible', testId: id, value: true },
    ]) }, taskScopes: executionTasks.map(item => {
      const scoped = item.id === 'integration' ? ['base', 'feature'] : item.id === 'base' ? ['base'] : ['feature'];
      return { taskId: item.id, httpStepIds: scoped, browserStepIds: scoped.map(id => `${id}_visible`) };
    }) };
  if (repositoryLayout) {
    proposal.steps.push({ id: 'layout', type: 'artifact', dependsOn: [], requirementIds: ['R3'], artifact: repositoryLayout });
    proposal.taskScopes.find(item => item.taskId === 'integration').httpStepIds.push('layout');
  }
  if (numericRework) proposal.steps.push({ id: 'numeric', type: 'request', dependsOn: [], requirementIds: ['R2'],
    request: { id: 'numeric_read', method: 'GET', path: '/feature', assertions: [{ id: 'numeric_status', op: 'status', value: 200 },
      { id: 'numeric_value', op: 'jsonEquals', path: '$.ratio', value: 0.5 }] } });
  if (selectReset !== undefined) {
    const steps = proposal.browser.steps, feature = steps.findIndex(step => step.id === 'feature_visible');
    Object.assign(steps[feature - 1], { path: '/board-entry', expectedPath: '/' });
    steps.splice(feature, 0, { id: 'select_priority', session: 'feature_session', requirementIds: ['R2'], op: 'select', testId: 'priority-filter', value: 'high' });
    steps.push(
      { id: 'reset_priority', session: 'feature_session', requirementIds: ['R2'], op: 'select', testId: 'priority-filter', value: selectReset },
      { id: 'different_view', session: 'base_session', requirementIds: ['R1'], op: 'goto', path: '/other' },
      { id: 'unrelated_priority', session: 'base_session', requirementIds: ['R1'], op: 'select', testId: 'priority-filter', value: 'unrelated' },
      { id: 'unrelated_selector', session: 'feature_session', requirementIds: ['R2'], op: 'select', testId: 'sort-direction', value: 'asc' },
    );
  }
  if (readback) {
    proposal.steps.push({ id: 'after_update', type: 'request', dependsOn: ['feature'], requirementIds: ['R2'], request: {
      id: 'stats_after_done', method: 'GET', path: '/api/stats', assertions: [{ id: 'ok_after_update', op: 'status', value: 200 },
        { id: 'rate_after_update', op: 'jsonEquals', path: '$.completionRate', value: 1 / 3 }],
    } });
    proposal.taskScopes.find(row => row.taskId === 'integration').httpStepIds.push('after_update');
  }
  if (deletion) {
    proposal.steps.find(step => step.id === 'feature').request.method = 'DELETE';
    const step = (id, op, fields) => ({ id, op, session: 'feature_session', requirementIds: ['R2'], ...fields });
    const target = { testId: 'task-delete-button', itemTestId: 'task-card', sourceText: 'Old card' };
    proposal.browser.steps.push(
      step('before_delete', 'count', { testId: 'task-card', value: 2 }),
      step('open_delete', 'click', target),
      step('still_present', 'containsItem', { testId: 'column-todo', itemTestId: 'task-card', value: 'Old card' }),
      step('confirm_delete', 'click', { ...target, ...(deletion === 'different-control' ? { testId: 'delete-confirm' } : {}) }),
      step('after_delete', 'count', { testId: 'task-card', value: 1 }),
    );
  }
  if (cardActions) {
    const taskScope = proposal.taskScopes.find(item => item.taskId === 'feature');
    proposal.steps.find(step => step.id === 'feature').request.method = 'PUT';
    proposal.steps.push({ id: 'delete', type: 'request', dependsOn: [], requirementIds: ['R2'], request: {
      id: 'delete_request', method: 'DELETE', path: '/tasks/1', assertions: [{ id: 'delete_status', op: 'status', value: 200 }],
    } });
    const step = (id, op, fields) => ({ id, op, session: 'feature_session', requirementIds: ['R2'], ...fields });
    const result = value => ({ testId: 'column-todo', itemTestId: 'task-item', value });
    const action = { testId: 'task-delete-button', itemTestId: 'task-item', sourceText: 'Beta' };
    proposal.browser.steps.push(
      step('initial_count', 'count', { testId: 'task-item', value: cardActions === 'unprepared' ? 1 : 0 }),
      step('write_alpha', 'fill', { testId: 'task-title-input', value: 'Alpha' }),
      step('save_alpha', 'click', { testId: 'task-save-button' }),
      step('found_alpha', 'containsItem', result('Alpha')),
      step('reopen_board', 'goto', { path: '/' }),
      step('open_unique_card', 'click', { testId: 'task-item' }),
      step('edit_alpha', 'fill', { testId: 'task-title-input', value: 'Edited Alpha' }),
      step('save_edit', 'click', { testId: 'task-save-button' }),
      step('found_edited_alpha', 'containsItem', result('Edited Alpha')),
      step('write_beta', 'fill', { testId: 'task-title-input', value: 'Beta' }),
      step('save_beta', 'click', { testId: 'task-save-button' }),
      step('delete_beta', 'click', action),
      ...(cardActions === 'two-step' ? [step('beta_retained', 'containsItem', result('Beta')),
        step('confirm_beta', 'click', { ...action, testId: 'delete-confirm' })] : []),
      step('reload_after_delete', 'goto', { path: '/' }),
      step('edited_alpha_survives', 'containsItem', result('Edited Alpha')),
      step('deleted_card_stays_gone', 'count', { testId: 'task-item', value: 1 }),
    );
    taskScope.httpStepIds.push('delete');
    taskScope.browserStepIds.push('found_edited_alpha', 'deleted_card_stays_gone');
  }
  const control = createVerificationControl(), input = { proposal, requirements: repositoryLayout ? ['R1', 'R2', 'R3'] : ['R1', 'R2'], binding: plainBinding, tasks: executionTasks };
  const approval = control.approve(input), manifest = compileManifest({ ...input, approval }); control.beginCoding(approval); return { control, approval, manifest };
}

if (!process.env.TASKFLOW_TASK_EXECUTOR_CHILD) {
  test('leased task executor probes use real Git/SQLite and synthetic model/verification transport, no paid calls', () => {
    const env = { ...process.env, TASKFLOW_TASK_EXECUTOR_CHILD: '1' }; delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--test', import.meta.filename], { env, encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /# fail 0/u);
  });
} else {
  let seen;
  const stopped = { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true, stopAcknowledged: true };
  mock.module(new URL('../lib/windows-sandbox.mjs', import.meta.url).href, { namedExports: { createWindowsSandbox: () => ({ preflight: async () => ({ kind: 'synthetic-infrastructure' }) }) } });
  mock.module(new URL('../lib/http-scenarios.mjs', import.meta.url).href, { namedExports: { runHttpScenarios: async input => {
    seen.http.push({ taskId: input.binding.taskId, steps: input.manifest.steps.map(step => step.id) });
    const ready = input.manifest.steps.every(step => step.id !== 'feature' || input.files.some(file => file.path === 'src/feature.mjs'));
    const numericMismatch = input.manifest.steps.some(step => step.id === 'numeric') && input.files.some(file => file.path === 'src/feature.mjs' && file.content.includes('100 / 2'));
    return { status: ready && !numericMismatch ? 'passed' : 'failed', binding: structuredClone(input.binding), sourceHash: hash(validateProjectFiles(input.files)), manifestHash: input.manifest.manifestHash, policyHash: input.manifest.policyHash,
      terminationConfirmed: true, processes: [{ ...stopped, pid: 1 }], checks: input.manifest.checks.map(rule => ({ id: rule.id, name: rule.name,
        passed: !(!ready && rule.id === 'feature_status') && !(numericMismatch && rule.id === 'numeric_value'),
        ...(!ready && rule.id === 'feature_status' ? { actual: 'HTTP 404' }
          : numericMismatch && rule.id === 'numeric_value' ? { actual: '响应未满足固定断言' } : rule.id === 'numeric_status' ? { actual: 'HTTP 200' } : {}) })) };
  } } });
  mock.module(new URL('../lib/browser-scenarios.mjs', import.meta.url).href, { namedExports: { runBrowserScenarios: async input => {
    const prematureStartup = input.files.some(file => file.path === 'public/startup.js' && file.content.includes("fetch('/feature')"));
    return { status: prematureStartup ? 'failed' : 'passed', binding: structuredClone(input.binding), sourceHash: hash(validateProjectFiles(input.files)), manifestHash: input.manifest.manifestHash,
      browserPolicyHash: browserScenarioPolicyHash, browser: { closed: true, version: 'synthetic-edge' }, terminationConfirmed: true,
      processes: [{ ...stopped, kind: 'runtime', pid: 2 }, { ...stopped, kind: 'runtime', pid: 3 }, { ...stopped, kind: 'browser', pid: 4 }],
      checks: browserScenarioChecks(input.manifest.browser).map(rule => {
        const failed = prematureStartup && rule.id.endsWith('-base_visible');
        return { ...rule, passed: !failed, ...(failed ? { actual: JSON.stringify({ currentGuardSatisfied: false, guardFailures: { console_error: 1 }, observed: { count: 0 } }) } : {}) };
      }) };
  } } });
  const { startPlannedTaskExecution, isPlannedTaskRunAccepted, plannedTaskIntegration } = await import('../lib/planned-task-executor.mjs');
  const { isPlannedWebDeliveryAccepted, isPlannedWebTaskAccepted } = await import('../lib/planned-web-executor.mjs');
  const { inspectPlannedSource } = await import('../lib/planned-source.mjs');
  const { runModelRequestWithEvidence } = await import('../lib/model-request-evidence.mjs');

  async function execute(t, mode = 'normal', { executionTasks = tasks, dependencyExecution = false, retryDiagnostics, retrySources, codingReply, selectReset, deletion, cardActions, readback, repositoryLayout } = {}) {
    const outputDir = await mkdtemp(path.join(os.tmpdir(), 'planned-leased-'));
    t.after(async () => { assert.equal(path.dirname(outputDir), path.resolve(os.tmpdir())); assert.ok(path.basename(outputDir).startsWith('planned-leased-')); await rm(outputDir, { recursive: true, force: true }); });
    const numericRework = mode === 'numeric-rework';
    const accepted = approved(executionTasks, selectReset, deletion, cardActions, readback, numericRework, repositoryLayout); seen = { code: [], review: [], http: [], readonly: [], sharedIngress: [], priorDiagnostics: [], operatorDiagnoses: [], reviewPriorDiagnostics: [], selectContext: [], deleteContext: [], cardContext: [], reviewScopes: [] };
    function captureDelete(role, context) {
      if (context.activeTask.id === 'integration') {
        assert.equal(context.deliveryShell.command, 'npm start');
        assert.equal(context.deliveryShell.entry, 'node server.mjs');
        assert.ok(context.deliveryShell.platformOwnedFiles.includes('server.mjs'));
        assert.ok(context.deliveryShell.platformOwnedFiles.includes('package.json'));
        assert.match(context.deliveryShell.sha256, /^[a-f0-9]{64}$/u);
      } else assert.equal(context.deliveryShell, undefined);
      if (deletion) seen.deleteContext.push({ role, taskId: context.activeTask.id, contract: context.browserDeleteConfirmation,
        clicks: context.acceptedVerification.browser.steps.filter(step => step.op === 'click').map(step => step.id) });
      if (cardActions) seen.cardContext.push({ role, taskId: context.activeTask.id, actions: context.browserCardActions });
    }
    const provider = async input => {
      const context = JSON.parse(input.task), id = context.activeTask.id; seen.code.push(id); seen.readonly.push({ id, paths: context.readonlyPaths });
      assert.equal(context.reviewScope, undefined);
      captureDelete('coding', context);
      if (selectReset !== undefined) seen.selectContext.push({ role: 'coding', id, options: context.browserSelectOptions,
        checked: context.acceptedVerification.browser.steps.filter(step => step.op === 'select').map(step => step.value) });
      seen.sharedIngress.push({ assets: context.sharedIngressAssets, writable: context.writablePaths });
      seen.priorDiagnostics.push(input.feedback ? JSON.parse(input.feedback).priorDiagnosis : undefined);
      seen.operatorDiagnoses.push(input.feedback ? JSON.parse(input.feedback).operatorDiagnosis : undefined);
      if (mode === 'not-dispatched') return runModelRequestWithEvidence(async () => { throw new Error('confirmed native pre-dispatch failure'); });
      if (mode === 'pause' && id === 'base') { execution.pause(); setTimeout(() => execution.resume(), 50); }
      const denied = mode === 'readonly' || mode === 'retry-diagnostic' && seen.code.filter(active => active === 'feature').length === 1;
      const files = id === 'base' ? [{ path: 'src/app.mjs', content: 'export async function createApp(){return {handle:async()=>({status:200,headers:{},body:"base"})}}\n' }, { path: 'public/index.html', content: '<div data-testid="base">基础</div>\n' }]
        : id === 'feature' ? [{ path: denied ? 'src/app.mjs' : 'src/feature.mjs', content: 'export const feature = true;\n' }]
          : id === 'integration' ? [{ path: 'docs/README.md', content: '# 集成完成的候选说明\n' }]
            : [{ path: `src/${id}.mjs`, content: 'export const ready = true;\n' }];
      const reply = codingReply?.(id, input, files) ?? { files, content: JSON.stringify({ files }) };
      await input.onReceipt({ model: 'synthetic-code', finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 4 }, content: reply.content }); return { files: reply.files };
    };
    const reviewer = async input => {
      const context = JSON.parse(input.task), id = context.activeTask.id; seen.review.push(id);
      seen.reviewScopes.push({ id, scope: context.reviewScope, checked: context.acceptedVerification.steps.map(step => step.id) });
      captureDelete('review', context);
      if (selectReset !== undefined) seen.selectContext.push({ role: 'review', id, options: context.browserSelectOptions,
        checked: context.acceptedVerification.browser.steps.filter(step => step.op === 'select').map(step => step.value) });
      seen.reviewPriorDiagnostics.push(input.priorDiagnosis);
      const value = { summary: 'synthetic review transport', issues: mode === 'blocking' && id === 'base' ? [{ severity: 'blocking', file: 'src/app.mjs', line: 1, message: '基础业务尚有问题', evidence: input.files.find(file => file.path === 'src/app.mjs').content.split('\n')[0] }] : [], resolutions: [] };
      await input.onReceipt({ model: 'synthetic-review', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 6 }, content: JSON.stringify(value) }); return value;
    };
    const execution = startPlannedTaskExecution({ outputDir, binding, task: { title: '任务图工程', tasks: executionTasks,
      reviewScope: { laterTaskIds: ['untrusted'] }, deliveryShell: { command: 'untrusted' },
      ...(repositoryLayout ? { requiredRepositoryPaths: ['public/unapproved.js'] } : {}),
      ...(readback ? { httpReadbackExamples: ['spoofed'], engineeringContract: { routes: [{ method: 'GET', path: '/api/stats', requirementIds: ['R2'] }] } } : {}),
      ...(selectReset === undefined ? {} : { browserSelectOptions: [{ testId: 'untrusted', values: ['spoof'] }] }),
      ...(deletion ? { browserDeleteConfirmation: { testId: 'untrusted' } } : {}),
      ...(cardActions ? { browserCardActions: { edit: { itemTestId: 'untrusted' } }, engineeringContract: { views: [{
        path: '/', selectors: [{ testId: 'task-item', role: 'listitem' }],
      }] } } : {}),
      ...(numericRework ? { engineeringContract: { routes: [{ method: 'GET', path: '/feature', requirementIds: ['R2'] }] } } : {}),
      ...(mode === 'startup-route' ? { engineeringContract: { routes: [{ method: 'GET', path: '/feature', response: '200 application/json', requirementIds: ['R2'] }] } } : {}),
      ...(dependencyExecution ? { dependencyExecution: true } : {}) }, manifest: accepted.manifest, provider, reviewer, maxCalls: mode === 'retry-diagnostic' || mode === 'startup-route' || numericRework ? 2 : 1, maxReviewCalls: numericRework ? 2 : 1, timeoutMs: 60000, assertCurrent: () => true, retryDiagnostics, retrySources });
    const record = await execution.done; return { ...accepted, execution, record, outputDir, seen };
  }
  test('three actual tasks claim immutable attempts, preserve real Git bases, release dependencies after gates and rerun full integration', async t => {
    const result = await execute(t), { record, manifest } = result;
    assert.equal(record.status, 'accepted', JSON.stringify({ error: record.error, tasks: record.tasks, attempts: record.attempts }));
    assert.equal(isPlannedTaskRunAccepted(record, manifest), true); assert.equal(isPlannedTaskRunAccepted(JSON.parse(JSON.stringify(record)), manifest), false);
    assert.deepEqual(result.seen.code, ['base', 'feature', 'integration']); assert.equal(record.totalModelCalls, 6); assert.deepEqual(record.usage, { inputTokens: 24, outputTokens: 30 });
    assert.equal(record.tasks[1].baseCommit, record.tasks[0].candidateCommit); assert.equal(record.tasks[2].baseCommit, record.tasks[1].candidateCommit);
    assert.ok(result.seen.readonly.find(item => item.id === 'feature').paths.includes('src/app.mjs'));
    assert.deepEqual(result.seen.http.filter(item => item.taskId === 'base').map(item => item.steps), [['base'], ['base']]);
    assert.deepEqual(result.seen.http.filter(item => item.taskId === 'integration').map(item => item.steps), [['base', 'feature'], ['base', 'feature']]);
    assert.equal(record.transaction.status, 'succeeded'); assert.equal(record.transaction.budget.unknown, 0); assert.ok(record.attempts.every(attempt => attempt.terminationState === 'confirmed'));
    const final = plannedTaskIntegration(record, manifest); assert.equal(isPlannedWebTaskAccepted(final, manifest), true); assert.equal(isPlannedWebDeliveryAccepted({ record: final, manifest }), true);
    assert.equal(JSON.parse(await readFile(record.reportPath, 'utf8')).status, 'accepted');
  });
  for (const eventuallySupplied of [false, true]) test(eventuallySupplied
    ? 'a required repository file can be repaired at its owner before later tasks are dispatched'
    : 'a missing repository file stops its only writer before HTTP, Review or successors', async t => {
    const executionTasks = structuredClone(tasks);
    const boardPath = 'public/js/board.js', optionalPath = 'public/js/optional.js';
    executionTasks[1].writePaths.push(boardPath, optionalPath, 'public/index.html');
    executionTasks[2].writePaths.push('README.md');
    executionTasks[2].requirementIds.push('R3');
    const repositoryLayout = { kind: 'layout', paths: ['src/app.mjs', 'public/index.html', boardPath], readme: 'README.md' };
    const feedback = [];
    const required = [];
    const f = await execute(t, eventuallySupplied ? 'retry-diagnostic' : 'normal', { executionTasks, repositoryLayout, codingReply(id, input, proposed) {
      required.push([id, JSON.parse(input.task).requiredRepositoryPaths]);
      if (id === 'feature') {
        const diagnosis = input.feedback ? JSON.parse(input.feedback) : null;
        const first = feedback.length === 0;
        feedback.push(diagnosis);
        const files = first ? [{ path: 'src/feature.mjs', content: 'export const feature = true;\n' }]
          : [{ path: boardPath, content: 'export const board = true;\n' }];
        const content = input.literalFiles
          ? `TASKFLOW-FILES/1\nFILE ${files[0].path}\n${files[0].content}END-TASKFLOW-FILE\nEND-TASKFLOW-FILES`
          : JSON.stringify({ files });
        return { files, content };
      }
      if (id === 'integration') {
        const files = [...proposed, { path: 'README.md', content: '# 运行与目录\n\n- `src/app.mjs`\n- `public/index.html`\n- `public/js/board.js`\n' }];
        return { files, content: JSON.stringify({ files }) };
      }
    } });
    const [, feature, integration] = f.record.tasks;
    assert.equal(feature.record.versions[0].selfCheck, null);
    assert.equal(feature.record.versions[0].acceptance, null);
    const missing = feature.record.events.filter(event => event.type === 'required_repository_paths_missing');
    assert.deepEqual(missing.map(event => event.paths), [[boardPath]]);
    assert.deepEqual(required, eventuallySupplied
      ? [['base', ['src/app.mjs']], ['feature', [boardPath]], ['feature', [boardPath]], ['integration', ['README.md']]]
      : [['base', ['src/app.mjs']], ['feature', [boardPath]]]);
    if (eventuallySupplied) {
      assert.equal(f.record.status, 'accepted', f.record.error);
      assert.equal(isPlannedTaskRunAccepted(f.record, f.manifest), true);
      assert.equal(feedback.length, 2);
      assert.equal(feedback[0]?.missingRepositoryPaths, undefined);
      assert.deepEqual(feedback[1].missingRepositoryPaths, [boardPath]);
      assert.equal(feedback[1].failedCandidate.candidateCommit, feature.record.versions[0].commit);
      assert.equal(feature.record.versions[1].selfCheck.status, 'passed');
      assert.deepEqual(f.seen.http.filter(item => item.taskId === 'feature').map(item => item.steps), [['feature'], ['feature']]);
      assert.deepEqual(f.seen.review, ['base', 'feature', 'integration']);
      assert.equal(integration.baseCommit, feature.candidateCommit);
      assert.equal(await readFile(path.join(integration.record.workspace, boardPath), 'utf8'), 'export const board = true;\n');
    } else {
      assert.equal(f.record.status, 'failed');
      assert.equal(feature.record.errorCode, 'verification_failed');
      assert.match(feature.record.error, /public\/js\/board\.js/u);
      assert.equal(integration.status, 'pending');
      assert.deepEqual(f.seen.http.map(item => item.taskId), ['base', 'base']);
      assert.deepEqual(f.seen.review, ['base']);
    }
  });
  for (const inheritedBehaviorPasses of [true, false]) test(inheritedBehaviorPasses
    ? 'a scoped task with an unchanged verified base creates a Git child and still runs every gate'
    : 'an unchanged verified base that fails scoped HTTP cannot be accepted or retried unchanged', async t => {
    const executionTasks = structuredClone(tasks);
    const inheritedFile = { path: 'src/feature.mjs', content: 'export const feature = true;\n' };
    if (inheritedBehaviorPasses) executionTasks[0].writePaths.push(inheritedFile.path);
    else executionTasks[1].writePaths = ['src/app.mjs'];
    const f = await execute(t, inheritedBehaviorPasses ? 'normal' : 'retry-diagnostic', { executionTasks, codingReply(id, input, proposed) {
      if (id === 'base' && inheritedBehaviorPasses) {
        const files = [...proposed, inheritedFile];
        return { files, content: JSON.stringify({ files }) };
      }
      if (id === 'feature') {
        const inheritedPath = inheritedBehaviorPasses ? inheritedFile.path : 'src/app.mjs';
        const inherited = input.files.find(file => file.path === inheritedPath);
        assert.ok(inherited);
        const files = [inherited];
        return { files, content: JSON.stringify({ files }) };
      }
    } });
    const [base, feature, integration] = f.record.tasks;
    const version = feature.record.versions[0];
    assert.equal(feature.record.versions.length, 1);
    assert.equal(feature.baseCommit, base.candidateCommit);
    assert.equal(version.sourceHash, base.record.versions.at(-1).sourceHash);
    assert.notEqual(feature.candidateCommit, base.candidateCommit);
    function git(...args) {
      const result = spawnSync('git', ['-C', feature.record.workspace, ...args], { encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    }
    assert.equal(git('rev-parse', `${feature.candidateCommit}^`), feature.baseCommit);
    assert.equal(git('rev-parse', `${feature.candidateCommit}^{tree}`), git('rev-parse', `${feature.baseCommit}^{tree}`));
    assert.equal(version.selfCheck.binding.candidateCommit, feature.candidateCommit);
    if (inheritedBehaviorPasses) {
      assert.equal(f.record.status, 'accepted', f.record.error);
      assert.equal(isPlannedTaskRunAccepted(f.record, f.manifest), true);
      assert.equal(integration.baseCommit, feature.candidateCommit);
      assert.deepEqual(f.seen.code, ['base', 'feature', 'integration']);
      assert.deepEqual(f.seen.review, ['base', 'feature', 'integration']);
      assert.equal(version.selfCheck.status, 'passed');
      for (const gate of [version.acceptance.test, version.acceptance.browser, version.acceptance.review]) {
        assert.equal(gate.binding.candidateCommit, feature.candidateCommit);
      }
      assert.equal(version.acceptance.test.status, 'passed');
      assert.deepEqual(version.acceptance.test.checks.map(check => check.id), ['SYS_SNAPSHOT', 'SYS_START', 'feature_status', 'SYS_FINAL']);
      assert.equal(version.acceptance.browser.status, 'passed');
      assert.ok(version.acceptance.browser.checks.some(check => check.id === 'BROWSER-DESKTOP-feature_visible' && check.passed));
      assert.ok(version.acceptance.browser.checks.some(check => check.id === 'BROWSER-MOBILE-feature_visible' && check.passed));
      assert.equal(version.acceptance.review.status, 'completed');
    } else {
      assert.equal(f.record.status, 'failed');
      assert.equal(isPlannedTaskRunAccepted(f.record, f.manifest), false);
      assert.equal(integration.status, 'pending');
      assert.deepEqual(f.seen.code, ['base', 'feature', 'feature']);
      assert.deepEqual(f.seen.review, ['base']);
      assert.equal(version.selfCheck.status, 'failed');
      assert.deepEqual(f.seen.http.filter(item => item.taskId === 'feature').map(item => item.steps), [['feature']]);
      assert.equal(feature.record.errorCode, 'unchanged_candidate');
      assert.equal(feature.record.modelCalls.at(-1).proposalRejection?.reason, 'unchanged_candidate');
    }
  });
  const referenceFile = (path, content, baseHash = null) => ({
    path, content, baseHash, contentHash: createHash('sha256').update(content, 'utf8').digest('hex'),
  });
  const referenceRow = (taskId, files) => ({ taskId, sourceExecutionId: 'settled-earlier-job', candidateCommit: 'c'.repeat(40), files });
  const appReference = referenceFile('src/app.mjs', 'export function createApp(){return {handle:()=>({status:200,body:"retained"})}}\n');
  const pageReference = referenceFile('public/index.html', '<div data-testid="base">retained page</div>\n');
  const useReference = 'TASKFLOW-FILES/1\nUSE-REFERENCE\nEND-TASKFLOW-FILES';
  test('first coding call with retained source gets only the owned full-manifest HTTP readback and preserves scoped checks', async t => {
    const retained = referenceFile('src/feature.mjs', 'export const ready = true;\n');
    const f = await execute(t, 'normal', { readback: true, retrySources: [referenceRow('feature', [retained])], codingReply(id, input) {
      const context = JSON.parse(input.task);
      if (id !== 'feature') { assert.equal(context.httpReadbackExamples, undefined); return; }
      assert.deepEqual(input.referenceFiles.map(file => file.path), [retained.path]);
      assert.deepEqual(context.acceptedVerification.steps.map(step => step.id), ['feature']);
      assert.deepEqual(context.httpReadbackExamples, [{ stepId: 'after_update', requestId: 'stats_after_done', method: 'GET', path: '/api/stats',
        fields: [{ path: '$.completionRate', type: 'number', value: 1 / 3 }] }]);
      return { files: input.referenceFiles, content: useReference };
    } });
    assert.equal(f.record.status, 'accepted', f.record.error);
    assert.deepEqual(f.seen.code, ['base', 'feature', 'integration']);
  });
  test('verified graph rerun explicitly adopts or overrides only applicable files and checks each new commit', async t => {
    const graph = structuredClone(tasks);
    graph[1].writePaths.push('src/app.mjs', 'public/index.html');
    const feature = referenceFile('src/feature.mjs', 'export const feature = "old";\n');
    const changedByPredecessor = referenceFile('src/app.mjs', '// conflicts with fresh predecessor\n', 'f'.repeat(64));
    const retainedPageChange = referenceFile('public/index.html', '<div data-testid="base">compatible change</div>\n', pageReference.contentHash);
    const correctedFeature = { path: feature.path, content: 'export const feature = "corrected";\n' };
    const retrySources = [referenceRow('base', [appReference, pageReference]),
      referenceRow('feature', [feature, changedByPredecessor, retainedPageChange])];
    const offered = {};
    const f = await execute(t, 'normal', { executionTasks: graph, retrySources, codingReply(id, input) {
      offered[id] = input.referenceFiles;
      if (id === 'integration') return;
      assert.equal(input.literalFiles, true);
      assert.ok(Object.isFrozen(input.referenceFiles) && input.referenceFiles.every(Object.isFrozen));
      assert.ok(input.referenceFiles.every(file => Object.keys(file).sort().join(',') === 'content,path'));
      if (id === 'base') return { files: input.referenceFiles, content: useReference };
      return { files: input.referenceFiles.map(file => file.path === feature.path ? correctedFeature : file),
        content: `TASKFLOW-FILES/1\nUSE-REFERENCE\nFILE ${feature.path}\n${correctedFeature.content}END-TASKFLOW-FILE\nEND-TASKFLOW-FILES` };
    } });
    assert.equal(f.record.status, 'accepted', f.record.error);
    assert.deepEqual(offered.feature.map(file => file.path).sort(), [retainedPageChange.path, feature.path]);
    assert.equal(offered.integration, undefined);
    assert.deepEqual(f.seen.review, ['base', 'feature', 'integration']);
    for (const [index, item] of f.record.tasks.entries()) {
      const version = item.record.versions[0], call = item.record.modelCalls[0];
      assert.equal(version.selfCheck.status, 'passed');
      for (const gate of [version.selfCheck, version.acceptance.test, version.acceptance.browser, version.acceptance.review]) {
        assert.equal(gate.binding.candidateCommit, item.candidateCommit);
      }
      assert.notEqual(item.candidateCommit, retrySources[0].candidateCommit);
      if (index) assert.equal(item.baseCommit, f.record.tasks[index - 1].candidateCommit);
      if (item.id === 'integration') continue;
      assert.equal(call.codeWireVersion, 2);
      assert.equal(call.referenceSource.executionId, retrySources[index].sourceExecutionId);
      const receipt = JSON.parse(await readFile(call.receiptPath, 'utf8'));
      assert.deepEqual(receipt.referenceFiles, offered[item.id]);
      assert.match(receipt.content, /^TASKFLOW-FILES\/1\nUSE-REFERENCE\n/u);
    }
    assert.equal(isPlannedTaskRunAccepted(f.record, f.manifest), true);
    const workspace = f.record.tasks.at(-1).record.workspace;
    for (const file of [appReference, retainedPageChange, correctedFeature]) assert.equal(await readFile(path.join(workspace, file.path), 'utf8'), file.content);
    const replay = () => inspectPlannedSource({ rootDir: path.dirname(f.record.reportPath), reportPath: f.record.tasks.at(-1).record.reportPath,
      binding, writablePaths: [...new Set(graph.flatMap(item => item.writePaths))] });
    await replay();
    const receiptPath = f.record.tasks[0].record.modelCalls[0].receiptPath;
    const tampered = JSON.parse(await readFile(receiptPath, 'utf8'));
    tampered.referenceFiles[0].content += '\n// changed after signing\n';
    await writeFile(receiptPath, JSON.stringify(tampered));
    await assert.rejects(replay());
  });
  test('omitting USE-REFERENCE retains only returned files even when valid prior files were offered', async t => {
    const f = await execute(t, 'normal', { retrySources: [referenceRow('base', [appReference, pageReference])],
      codingReply(id, input, files) {
        if (id !== 'base') return;
        assert.equal(input.referenceFiles.length, 2);
        const [app] = files;
        return { files: [app], content: `TASKFLOW-FILES/1\nFILE ${app.path}\n${app.content}END-TASKFLOW-FILE\nEND-TASKFLOW-FILES` };
      } });
    assert.equal(f.record.status, 'accepted', f.record.error);
    const workspace = f.record.tasks[0].record.workspace;
    assert.notEqual(await readFile(path.join(workspace, appReference.path), 'utf8'), appReference.content);
    await assert.rejects(readFile(path.join(workspace, pageReference.path)), { code: 'ENOENT' });
  });
  test('returning different files than the signed USE-REFERENCE receipt rejects the candidate before verification', async t => {
    const f = await execute(t, 'normal', { retrySources: [referenceRow('base', [appReference, pageReference])],
      codingReply: (id, input, files) => ({ files, content: useReference }) });
    assert.equal(f.record.status, 'failed');
    assert.deepEqual(f.seen.code, ['base']);
    assert.deepEqual(f.seen.review, []);
    assert.deepEqual(f.seen.http, []);
    assert.equal(f.record.tasks[0].record.versions.length, 0);
  });
  test('scoped coding receives only parent select values from the same page while both acceptance scopes stay authoritative', async t => {
    const { record, seen } = await execute(t, 'normal', { selectReset: 'all' });
    assert.equal(record.status, 'accepted');
    assert.deepEqual(seen.selectContext.filter(item => item.role === 'coding'), [
      { role: 'coding', id: 'base', options: undefined, checked: [] },
      { role: 'coding', id: 'feature', options: [{ testId: 'priority-filter', path: '/', values: ['high', 'all'] }], checked: ['high'] },
      { role: 'coding', id: 'integration', options: undefined, checked: ['high', 'all', 'unrelated', 'asc'] },
    ]);
    assert.ok(seen.selectContext.filter(item => item.role === 'review').every(item => item.options === undefined));
    assert.deepEqual(seen.selectContext.find(item => item.role === 'review' && item.id === 'feature').checked, ['high']);
    assert.equal(record.totalModelCalls, 6);
  });
  test('independent scoped Review receives due and later tasks without changing local or full acceptance', async t => {
    const { record, seen } = await execute(t);
    assert.equal(record.status, 'accepted');
    assert.deepEqual(seen.reviewScopes, [
      { id: 'base', scope: { currentTaskIds: ['base'], laterTaskIds: ['feature', 'integration'], deferredRequirementIds: ['R2'], deferredRoutes: [] }, checked: ['base'] },
      { id: 'feature', scope: { currentTaskIds: ['base', 'feature'], laterTaskIds: ['integration'], deferredRequirementIds: [], deferredRoutes: [] }, checked: ['feature'] },
      { id: 'integration', scope: undefined, checked: ['base', 'feature'] },
    ]);
  });
  test('only the current DELETE task and its Review receive the immutable parent two-click deletion contract', async t => {
    const { record, seen } = await execute(t, 'normal', { deletion: 'same-control' });
    assert.equal(record.status, 'accepted');
    const contract = { path: '/', testId: 'task-delete-button', itemTestId: 'task-card', openStepId: 'open_delete', confirmStepId: 'confirm_delete' };
    for (const role of ['coding', 'review']) {
      assert.deepEqual(seen.deleteContext.filter(item => item.role === role), [
        { role, taskId: 'base', contract: undefined, clicks: [] },
        { role, taskId: 'feature', contract, clicks: [] },
        { role, taskId: 'integration', contract: undefined, clicks: ['open_delete', 'confirm_delete'] },
      ]);
    }
  });
  test('only the task owning the approved root edit and direct delete receives those contracts', async t => {
    const { seen, record } = await execute(t, 'normal', { cardActions: 'one-step' });
    assert.equal(record.status, 'accepted', JSON.stringify({ error: record.error, tasks: record.tasks.map(t => ({ status: t.status, error: t.record?.error, code: t.record?.errorCode })) }));
    for (const role of ['coding', 'review']) assert.deepEqual(seen.cardContext.filter(item => item.role === role), [
      { role, taskId: 'base', actions: undefined },
      { role, taskId: 'feature', actions: {
        edit: { path: '/', itemTestId: 'task-item', openStepId: 'open_unique_card', submitStepId: 'save_edit', resultStepId: 'found_edited_alpha' },
        remove: { path: '/', itemTestId: 'task-item', testId: 'task-delete-button', deleteStepId: 'delete_beta', resultStepId: 'deleted_card_stays_gone' },
      } },
      { role, taskId: 'integration', actions: undefined },
    ]);
  });

  test('an unprepared root click or separate delete confirmation cannot be inferred as direct card actions', async t => {
    const unprepared = await execute(t, 'normal', { cardActions: 'unprepared' });
    assert.ok(unprepared.seen.cardContext.every(item => item.actions === undefined));
    const twoSteps = await execute(t, 'normal', { cardActions: 'two-step' });
    const relevant = twoSteps.seen.cardContext.filter(item => item.taskId === 'feature');
    assert.equal(relevant.length, 2);
    assert.ok(relevant.every(item => item.actions?.edit?.openStepId === 'open_unique_card' && !item.actions.remove));
  });

  test('a distinct confirmation control is never rewritten as same-control deletion', async t => {
    const { record, seen } = await execute(t, 'normal', { deletion: 'different-control' });
    assert.equal(record.status, 'accepted');
    assert.ok(seen.deleteContext.every(item => item.contract === undefined));
  });
  test('twenty dependency tasks reserve a bounded budget and respect a blocking first Review', async t => {
    const extra = Array.from({ length: 17 }, (_, index) => ({ ...tasks[1], id: `module-${index + 1}`,
      dependsOn: [index === 0 ? 'feature' : `module-${index}`], writePaths: [`src/module-${index + 1}.mjs`] }));
    const graph = [...tasks.slice(0, 2), ...extra, { ...tasks[2], dependsOn: [extra.at(-1).id] }];
    const { record, manifest, seen } = await execute(t, 'blocking', { executionTasks: graph, dependencyExecution: true });
    assert.equal(record.status, 'failed');
    assert.equal(record.terminationConfirmed, true);
    assert.equal(record.dispatchMode, 'direct_dependencies');
    assert.deepEqual(seen.code, ['base']);
    assert.deepEqual(seen.review, ['base']);
    assert.equal(record.tasks.length, 20);
    assert.ok(record.tasks.slice(1).every(task => task.status === 'pending'));
    assert.equal(record.budget.maxModelCalls, 40);
    assert.equal(record.totalModelCalls, 2);
    assert.equal(record.transaction.budget.committed.calls, 2);
    assert.equal(record.transaction.budget.unknown, 0);
    assert.equal(record.integrationTaskId, 'integration');
    assert.equal(isPlannedTaskRunAccepted(record, manifest), false);
  });
  test('the foundation receives the exact planned public assets without granting write access to later files', async t => {
    const executionTasks = structuredClone(tasks);
    const futureScript = 'public/scripts/feature.js';
    executionTasks[1].writePaths.push(futureScript, 'src/internal.css');
    const { record, seen } = await execute(t, 'blocking', { executionTasks, dependencyExecution: true });
    assert.equal(record.status, 'failed');
    assert.equal(seen.sharedIngress.length, 1);
    assert.deepEqual(seen.sharedIngress[0].assets, [{ file: futureScript, url: '/scripts/feature.js' }]);
    assert.deepEqual(new Set(seen.sharedIngress[0].writable), new Set(tasks[0].writePaths));
    assert.ok(seen.readonly[0].paths.includes(futureScript));
  });
  test('a blocking base Review cannot complete the task or start a downstream coding attempt', async t => {
    const result = await execute(t, 'blocking'); assert.equal(result.record.status, 'failed'); assert.equal(result.record.terminationConfirmed, true);
    assert.deepEqual(result.seen.code, ['base']); assert.equal(isPlannedTaskRunAccepted(result.record, result.manifest), false); assert.ok(result.record.tasks.slice(1).every(task => task.status === 'pending'));
  });
  test('a later task cannot overwrite the accepted foundation outside its exact domain', async t => {
    const result = await execute(t, 'readonly'); assert.equal(result.record.status, 'failed'); assert.equal(result.record.terminationConfirmed, true);
    assert.deepEqual(result.seen.code, ['base', 'feature']); assert.equal(result.record.tasks[2].status, 'pending');
  });
  test('a verified numeric integration failure reopens only its owning task and descendants for fresh acceptance', async t => {
    const executionTasks = structuredClone(tasks);
    executionTasks[0].writePaths.push('src/http.mjs');
    const entry = "import { readFeature } from './feature.mjs'; export function createApp(){ function handle({path}){ if(path==='/feature') return readFeature(); } return {handle}; }";
    const helper = "export function json(status,payload){ return {status,body:JSON.stringify(payload)}; }";
    let featureCalls = 0, integrationCalls = 0;
    const result = await execute(t, 'numeric-rework', { executionTasks, dependencyExecution: true, codingReply(id, input, defaults) {
      const files = id === 'base' ? [{ path: 'src/app.mjs', content: entry }, { path: 'src/http.mjs', content: helper }, defaults[1]] : id === 'feature'
        ? [{ path: 'src/feature.mjs', content: `import {json} from './http.mjs'; export function readFeature(){const ratio=${++featureCalls === 1 ? '100 / 2' : '1 / 2'};return json(200,{ratio});}` }]
        : [{ ...defaults[0], content: defaults[0].content + ++integrationCalls }];
      return { files, content: JSON.stringify({ files }) };
    } });
    const { record, manifest, seen } = result;
    assert.equal(record.status, 'accepted', JSON.stringify({ error: record.error, tasks: record.tasks.map(t => [t.id, t.status, t.record?.error]), reworks: record.reworks }));
    assert.equal(isPlannedTaskRunAccepted(record, manifest), true);
    assert.deepEqual(seen.code, ['base', 'feature', 'integration', 'feature']);
    assert.deepEqual(seen.review, ['base', 'feature', 'feature', 'integration']);
    assert.match(seen.priorDiagnostics[3], /numeric_value.*\$\.ratio.*src\/feature.mjs/u);
    assert.equal(record.integration.revalidatedBase, true);
    assert.equal(record.integration.modelCalls.some(call => call.role === 'coding'), false);
    assert.deepEqual(record.reworks[0].issues, []);
    assert.equal(record.reworks[0].ownerCandidateCommit, record.tasks[1].history[0].candidateCommit);
    assert.equal(record.tasks[2].history[0].versions.at(-1).acceptance, null);
  });
  test('the failing task gets scoped startup source and the later route owner before any downstream work', async t => {
    const executionTasks = structuredClone(tasks);
    executionTasks[0].writePaths.push('public/startup.js');
    let calls = 0, startupFeedback, inputBeforeRepair;
    const { record, manifest, seen } = await execute(t, 'startup-route', { executionTasks, codingReply(id, input, defaults) {
      if (id !== 'base') return undefined;
      let files;
      if (++calls === 1) files = [defaults[0], { ...defaults[1], content: '<script src="/startup.js"></script>' }, { path: 'public/startup.js', content: "void fetch('/feature');" }];
      else {
        startupFeedback = JSON.parse(input.feedback).browser;
        inputBeforeRepair = input.files.find(file => file.path === 'public/startup.js')?.content;
        files = [{ path: 'public/startup.js', content: "document.body.dataset.ready = 'true';" }];
      }
      return { files, content: JSON.stringify({ files }) };
    } });
    assert.equal(record.status, 'accepted', JSON.stringify(record.tasks.map(item => ({ task: item.id, status: item.status, error: item.record?.error }))));
    assert.match(startupFeedback?.[0]?.startupRouteHint ?? '', /public\/startup\.js:1.*GET \/feature.*归属 feature/u, JSON.stringify(startupFeedback));
    assert.equal(inputBeforeRepair, "void fetch('/feature');");
    assert.equal(isPlannedTaskRunAccepted(record, manifest), true);
    assert.deepEqual(seen.code, ['base', 'base', 'feature', 'integration']);
    assert.deepEqual(seen.review, ['base', 'feature', 'integration']);
  });
  test('a settled retry diagnosis reaches only the first coding request of its approved task', async t => {
    const message = '前次功能的删除操作缺少页面内确认。';
    const repairAdvice = { taskId: 'feature', message: 'Check the delete action against the saved candidate.', candidateCommit: 'a'.repeat(40),
      executionId: 'first-execution', planRevision: binding.planRevision, manifestHash: approved().manifest.manifestHash, updatedAt: new Date().toISOString() };
    const { record, manifest, seen } = await execute(t, 'retry-diagnostic', { retryDiagnostics: [{ taskId: 'feature', message, repairAdvice }] });
    assert.equal(isPlannedTaskRunAccepted(record, manifest), true, JSON.stringify(record.error));
    assert.deepEqual(seen.code, ['base', 'feature', 'feature', 'integration']);
    assert.deepEqual(seen.priorDiagnostics, [undefined, message, undefined, undefined]);
    assert.deepEqual(seen.operatorDiagnoses, [undefined, repairAdvice.message, undefined, undefined]);
    const feature = record.tasks.find(item => item.id === 'feature').record;
    const applied = feature.modelCalls.filter(item => item.repairAdviceHash);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].repairAdviceHash, hash(repairAdvice));
    assert.deepEqual(JSON.parse(await readFile(applied[0].receiptPath, 'utf8')).repairAdvice, repairAdvice);
    assert.deepEqual(seen.review, ['base', 'feature', 'integration']);
    assert.deepEqual(seen.reviewPriorDiagnostics, [undefined, undefined, undefined]);
    assert.equal(record.budget.maxModelCalls, 9);
    assert.equal(record.totalModelCalls, 7);
    assert.equal(JSON.stringify(record).includes(message), false);
  });
  test('retry diagnoses require distinct approved tasks and bounded readable messages', () => {
    const { manifest } = approved();
    const item = { taskId: 'feature', message: '之前的独立验收失败。' };
    for (const retryDiagnostics of [[item, item], [{ ...item, taskId: 'unapproved' }], [{ ...item, message: '界'.repeat(501) }], [{ ...item, message: '控制\u202e字符' }]]) {
      assert.throws(() => startPlannedTaskExecution({ binding, task: { tasks }, manifest, retryDiagnostics, assertCurrent: () => true }), /逐任务执行/u);
    }
  });
  test('pause keeps in-flight results and resume continues only after their same-version gate', async t => {
    const result = await execute(t, 'pause'); assert.equal(result.record.status, 'accepted'); assert.ok(result.record.events.some(event => event.message.includes('暂停')));
  });
  test('confirmed native pre-dispatch error is zero calls and zero tokens, while failure still blocks downstream', async t => {
    const result = await execute(t, 'not-dispatched'); assert.equal(result.record.status, 'failed'); assert.equal(result.record.terminationConfirmed, true);
    assert.equal(result.record.totalModelCalls, 0); assert.deepEqual(result.record.usage, { inputTokens: 0, outputTokens: 0 });
    assert.equal(result.record.transaction.budget.unknown, 0); assert.deepEqual(result.record.transaction.budget.committed, { calls: 0, tokens: 0 });
    assert.deepEqual(result.seen.code, ['base']); assert.ok(result.record.tasks.slice(1).every(task => task.status === 'pending'));
  });
  test('widening the task write paths after approval is refused before provider or filesystem execution', async () => {
    const accepted = approved(), changed = structuredClone(tasks); changed[1].writePaths.push('src/app.mjs');
    const { compileTaskManifest } = await import('../lib/verification-contract.mjs');
    const { startPlannedWebExecution } = await import('../lib/planned-web-executor.mjs');
    const child = compileTaskManifest({ manifest: accepted.manifest, taskId: 'feature', tasks }); let calls = 0;
    assert.throws(() => startPlannedWebExecution({ outputDir: path.join(os.tmpdir(), 'must-not-be-created'), binding: { ...binding, taskId: 'feature' }, task: { tasks: changed }, manifest: child,
      taskExecution: { attemptId: 'wrong-task-set' }, provider: async () => { calls++; }, reviewer: async () => { calls++; }, assertCurrent: () => true }), /任务集合/u);
    assert.equal(calls, 0);
  });
  test('scoped select projection rejects a serialized or different branded parent before calling a provider', async () => {
    const { compileTaskManifest } = await import('../lib/verification-contract.mjs');
    const { startPlannedWebExecution } = await import('../lib/planned-web-executor.mjs');
    const accepted = approved(tasks, 'all'), alternative = approved(tasks, 'different');
    const scoped = compileTaskManifest({ manifest: accepted.manifest, taskId: 'feature', tasks });
    let calls = 0;
    const options = { outputDir: path.join(os.tmpdir(), 'must-not-be-created'), binding: { ...binding, taskId: 'feature' },
      task: { tasks }, manifest: scoped, taskExecution: { attemptId: 'wrong-parent' },
      provider: async () => { calls++; }, reviewer: async () => { calls++; }, assertCurrent: () => true };
    assert.throws(() => startPlannedWebExecution({ ...options, parentManifest: structuredClone(accepted.manifest) }), /可信compileManifest/u);
    assert.throws(() => startPlannedWebExecution({ ...options, parentManifest: alternative.manifest }), /父清单/u);
    assert.throws(() => startPlannedWebExecution({ ...options, parentManifest: scoped }), /父清单/u);
    assert.equal(calls, 0);
  });
}
