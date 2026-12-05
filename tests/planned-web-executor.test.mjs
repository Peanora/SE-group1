import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createVerificationControl, compileManifest } from '../lib/verification-contract.mjs';
import { browserScenarioChecks, browserScenarioPolicyHash } from '../lib/browser-scenario-contract.mjs';
import { validateProjectFiles } from '../lib/project-files.mjs';
import { inspectPlannedSource } from '../lib/planned-source.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceHash = files => hash(validateProjectFiles(files));
function disconnectedStatsFiles() {
  return [
    { path: 'public/index.html', content: '<output data-testid="completion-rate">0%</output><script type="module" src="/main.js"></script>' },
    { path: 'public/main.js', content: "import { createBoardRenderer } from './board.js';\nconst renderer = createBoardRenderer({document});\nfunction refresh(tasks) { renderer.render(tasks); }" },
    { path: 'public/board.js', content: 'export function computeStats(tasks) { return tasks.length; }\nexport function createBoardRenderer({ document: doc }) { function render(tasks) { doc.title = String(tasks.length); } return { render }; }' },
    { path: 'public/stats.js', content: "import { computeStats } from './board.js';\nexport function createStatsView({ document: doc }) { const el = doc.querySelector('[data-testid=\"completion-rate\"]'); function render(tasks) { el.textContent = computeStats(tasks) + '%'; } return { render }; }" },
  ];
}
function disconnectedSortFiles(withInitializer = false) {
  const files = [
    { path: 'public/index.html', content: '<select data-testid="ordering"><option value="latest">Latest</option></select><template><div></div></template><script type="module" src="/app.js"></script>' },
    { path: 'public/app.js', content: "import { getTasks } from './net.js';\nimport { createBoardRenderer } from './list.js';\nconst renderer = createBoardRenderer({document});\nasync function refresh() { renderer.render(await getTasks()); }" },
    { path: 'public/net.js', content: "export async function requestJson(path) { return fetch(path); }\nexport function getTasks() { return requestJson('/api/tasks'); }" },
    { path: 'public/list.js', content: 'export function createBoardRenderer({ document: doc }) { return { render(tasks) { doc.title = String(tasks.length); } }; }' },
    { path: 'public/criteria.js', content: "export function suffix(state) { const p = new URLSearchParams(); p.set('order',state.sort); return '?' + p; }\nexport function listPath(state) { return `/api/tasks${suffix(state)}`; }" },
  ];
  if (withInitializer) {
    const list = files.find(file => file.path === 'public/list.js');
    list.content = "import { listPath } from './criteria.js';\n" + list.content + [
      '', 'export function wireFilters({ document: doc, changed }) {',
      '  const sort = doc.querySelector(\'[data-testid="ordering"]\');',
      "  sort.addEventListener('change', () => changed(listPath({ sort: sort.value })));", '}',
    ].join('\n');
  }
  return files;
}
const binding = { projectId: 'planned-project', runId: 'planned-run', taskId: 'planned-task', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
const base = Object.fromEntries(['projectId', 'runId', 'specRevision', 'planRevision'].map(key => [key, binding[key]]));
function proposal() {
  return { version: 1, id: 'resource-check', name: '资源读取', sessions: [], steps: [{ id: 'read', type: 'request', dependsOn: [], requirementIds: ['R1'], request: { id: 'resource', method: 'GET', path: '/resources', assertions: [{ id: 'ok', op: 'status', value: 200 }] } }],
    browser: { version: 1, sessions: ['visitor'], steps: [{ id: 'home', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' }, { id: 'resources', session: 'visitor', requirementIds: ['R1'], op: 'visible', testId: 'resources', value: true }] } };
}
function artifactProposal() {
  const result = proposal();
  result.steps.push(
    { id: 'layout', type: 'artifact', requirementIds: ['R1'], dependsOn: [], artifact: { kind: 'layout', paths: ['src/app.mjs', 'public/scripts/board.js'], readme: 'README.md' } },
    { id: 'node-suite', type: 'artifact', requirementIds: ['R1'], dependsOn: [], artifact: { kind: 'node-tests', paths: ['tests/board.test.mjs'] } },
  );
  return result;
}
function queryProposal(order) {
  const result = proposal();
  const step = (id, op, fields) => ({ id, op, session: 'visitor', requirementIds: ['R1'], ...fields });
  result.browser.steps.splice(1, 1,
    order ? step('query_input', 'select', { testId: 'sort-direction', value: 'asc' })
      : step('query_input', 'fill', { testId: 'search-input', value: 'private-search-sentinel' }),
    order ? step('query_result', 'itemOrder', { testId: 'column-todo', itemTestId: 'task-card', values: ['first', 'second'] })
      : step('query_result', 'count', { testId: 'task-card', value: 1 }));
  return result;
}
function ingressProposal() {
  const result = proposal();
  result.steps = [
    { id: 'create', type: 'request', dependsOn: [], requirementIds: ['R1'], request: {
      id: 'create_task', method: 'POST', path: '/api/tasks', body: { title: 'fixture' },
      captures: [{ name: 'taskId', path: '$.id' }], assertions: [{ id: 'created', op: 'status', value: 201 }],
    } },
    { id: 'update', type: 'request', dependsOn: ['create'], requirementIds: ['R1'], request: {
      id: 'update_task', method: 'PUT', path: '/api/tasks/${taskId}?query=private-query-sentinel', body: { title: 'private-body-sentinel' },
      assertions: [{ id: 'update_invalid', op: 'status', value: 400 }],
    } },
    { id: 'delete', type: 'request', dependsOn: [], requirementIds: ['R1'], request: {
      id: 'delete_task', method: 'DELETE', path: '/api/tasks/146994823', assertions: [{ id: 'delete_missing', op: 'statusIn', value: [200, 204] }],
    } },
    { id: 'missing', type: 'request', dependsOn: [], requirementIds: ['R1'], request: {
      id: 'missing_task', method: 'GET', path: '/api/expected-missing', assertions: [{ id: 'expected_missing', op: 'status', value: 404 }],
    } },
  ];
  return result;
}
function queryIngressProposal() {
  const result = proposal();
  result.steps = [{ id: 'query', type: 'request', dependsOn: [], requirementIds: ['R1'], request: {
    id: 'search_tasks', method: 'GET', path: '/api/tasks?q=private-query-phrase&priority=high', assertions: [
      { id: 'query_ok', op: 'status', value: 200 }, { id: 'query_length', op: 'jsonLength', path: '$', value: 1 },
    ],
  } }];
  return result;
}
function loginProposal() {
  const definition = proposal();
  definition.sessions = ['member'];
  definition.steps.push(
    { id: 'api_login', type: 'request', dependsOn: [], requirementIds: ['R1'], request: { id: 'login', session: 'member', method: 'POST', path: '/api/auth/login', body: { username: 'member', password: 'fixture' }, assertions: [{ id: 'logged_in', op: 'status', value: 200 }] } },
    { id: 'api_whoami', type: 'request', dependsOn: [], requirementIds: ['R1'], request: { id: 'whoami', method: 'GET', path: '/api/auth/me', assertions: [{ id: 'no_session', op: 'status', value: 401 }] } },
  );
  definition.browser = { version: 1, sessions: ['visitor', 'member'], steps: [
    { id: 'login_page', session: 'visitor', op: 'goto', path: '/login.html', requirementIds: ['R1'] },
    { id: 'fill_password', session: 'visitor', op: 'fill', testId: 'login-password', value: 'fixture', requirementIds: ['R1'] },
    { id: 'login_submit', session: 'visitor', op: 'click', testId: 'login-submit', requirementIds: ['R1'] },
    { id: 'member_page', session: 'member', op: 'goto', path: '/resources.html', requirementIds: ['R1'] },
    { id: 'member_resources', session: 'member', op: 'visible', testId: 'resources', value: true, requirementIds: ['R1'] },
  ] };
  return definition;
}
function manifest(definition = proposal()) { const control = createVerificationControl(), input = { proposal: definition, requirements: ['R1'], binding: base }, approval = control.approve({ ...input, feedback: '固定联合定义' }), compiled = compileManifest({ ...input, approval }); control.beginCoding(approval); return { compiled, control, approval }; }
const task = { title: '确认资源项目', requirements: ['读取资源'], tasks: [{ id: 'implement', dependsOn: [], title: '实现资源列表', description: '实现接口与页面', requirementIds: ['R1'], writePaths: ['src/app.mjs'], inputs: ['确认规格'], outputs: ['资源接口'], acceptance: ['返回资源'] }] };

test('numbered order repair evidence distinguishes default display from the sort result without exposing labels', async () => {
  const { browserItemOrderMismatch } = await import('../lib/planned-web-executor.mjs');
  const step = { op: 'itemOrder', session: 'visitor', testId: 'list', itemTestId: 'card', requirementIds: ['R1'] };
  const names = ['private-title-first', 'private-title-second'];
  const reversed = [...names].reverse();
  const before = { ...step, id: 'before', values: names }, after = { ...step, id: 'after', values: reversed };
  const sort = { id: 'sort', op: 'click', session: 'visitor', testId: 'ordering', requirementIds: ['R1'] };
  const definition = { steps: [before, sort, after] };
  const observation = (expected, values = [...expected].reverse()) => ({ operation: 'itemOrder', testId: 'list', currentGuardSatisfied: true,
    expected: { container: 'list', item: 'card', values: expected }, observed: { count: 2, targetCount: 1, targetVisible: true, values } });
  const first = browserItemOrderMismatch(definition, before, observation(names));
  const second = browserItemOrderMismatch(definition, after, observation(reversed));
  assert.deepEqual([first.phase, first.expectedOrder, first.observedOrder], ['before_sort', [1, 2], [2, 1]]);
  assert.deepEqual([second.phase, second.expectedOrder, second.observedOrder], ['after_sort', [1, 2], [2, 1]]);
  assert.match(first.hint, /默认界面顺序/u);
  assert.match(second.hint, /请求参数/u);
  assert.doesNotMatch(JSON.stringify([first, second]), /private-title/u);
  assert.equal(browserItemOrderMismatch(definition, before, observation(names, names)), null);
  assert.equal(browserItemOrderMismatch(definition, before, observation(names, ['foreign-label', names[0]])), null);
  assert.equal(browserItemOrderMismatch(definition, before, { ...observation(names), currentGuardSatisfied: false }), null);
  assert.equal(browserItemOrderMismatch(definition, before, observation(reversed)), null);
  assert.equal(browserItemOrderMismatch({ steps: [before, { ...sort, op: 'fill' }, after] }, before, observation(names)).phase, 'order_assertion');
});

test('drag repair diagnoses a confirmed missed placement from bounded public-source markers', async () => {
  const { browserFailedDragMove } = await import('../lib/planned-web-executor.mjs');
  const step = { op: 'drag', testId: 'card', targetTestId: 'doing', sourceText: 'private label' };
  const observation = { operation: 'drag', testId: 'card', currentGuardSatisfied: true,
    expected: { source: 'card', target: 'doing', sourceText: step.sourceText },
    observed: { sourceCount: 1, sourceVisible: true, targetCount: 1, targetVisible: true, movedIntoTarget: false } };
  const files = [{ path: 'public/app.js', content: 'private app data' }];
  const evidence = browserFailedDragMove(step, observation, files);
  assert.match(evidence.hint, /未见原生拖放.*dragstart.*dragover.*drop.*持久化/u);
  assert.doesNotMatch(JSON.stringify(evidence), /private/u);
  const handlers = "function install({ move }) {\n  function move(event) {\n    move(id, status);\n  }\n  root.addEventListener('drop', move);\n}";
  assert.equal(browserFailedDragMove(step, observation, [{ ...files[0], content: handlers }]).cause, 'shadowed_drop_callback');
  assert.equal(browserFailedDragMove(step, observation, [{ ...files[0], content: handlers.replace('function move(', 'function handleDrop(')
    .replace("'drop', move", "'drop', handleDrop") }]).cause, undefined);
  assert.doesNotMatch(browserFailedDragMove(step, observation, [{ ...files[0], content: "item.addEventListener('pointerdown', begin)" }]).hint, /未见/u);
  assert.doesNotMatch(browserFailedDragMove(step, observation, []).hint, /未见/u);
  assert.equal(browserFailedDragMove(step, { ...observation, expected: { ...observation.expected, target: 'other' } }, files), null);
  assert.equal(browserFailedDragMove(step, { ...observation, observed: { ...observation.observed, movedIntoTarget: undefined } }, files), null);
  assert.equal(browserFailedDragMove({ ...step, expect: 'stay' }, observation, files), null);
});

test('page repair lists each missing engineering control only for a bound successful GET response', async () => {
  const { httpPageControlFeedback } = await import('../lib/planned-web-executor.mjs');
  const binding = { projectId: 'p', runId: 'r', specRevision: 's', planRevision: 'p', taskId: 't', attemptId: 'a', candidateCommit: 'c', sourceHash: 'h' };
  const values = ['query', 'mode', 'stats'];
  const step = { id: 'page', type: 'request', request: { method: 'GET', path: '/', assertions: [
    { id: 'ok', op: 'status', value: 200 }, ...values.map(value => ({ id: value, op: 'textIncludes', value })),
    { id: 'unregistered', op: 'textIncludes', value: 'private detail' },
  ] } };
  const manifest = { manifestHash: 'm', policyHash: 'p', steps: [step], checks: step.request.assertions };
  const view = { views: [{ path: '/', selectors: values.map((testId, index) => ({ testId, role: ['textbox', 'button', 'region'][index] })) }] };
  const report = { status: 'failed', terminationConfirmed: true, binding, sourceHash: 'h', manifestHash: 'm', policyHash: 'p',
    processes: [{ status: 'stopped', terminationConfirmed: true, stopAcknowledged: true, sourceUnchanged: true, exitCode: 0 }],
    checks: step.request.assertions.map(rule => ({ id: rule.id, stepId: 'page', passed: ['ok','stats'].includes(rule.id),
      actual: rule.id === 'ok' ? 'HTTP 200' : rule.id === 'stats' ? '符合固定断言' : '响应未满足固定断言' })) };
  const { pageControlHint } = httpPageControlFeedback(report, binding, manifest, view);
  assert.match(pageControlHint, /textbox（query）.*button（mode）/u);
  assert.doesNotMatch(pageControlHint, /stats|private detail/u);
  assert.deepEqual(httpPageControlFeedback(report, { ...binding, candidateCommit: 'other' }, manifest, view), {});
  assert.deepEqual(httpPageControlFeedback({ ...report, terminationConfirmed: false }, binding, manifest, view), {});
  report.checks[0].actual = 'HTTP 404';
  assert.deepEqual(httpPageControlFeedback(report, binding, manifest, view), {});
});

test('console-error hints identify only linked CSS image declarations without copying data URLs', async () => {
  const { browserCssDataImageHint } = await import('../lib/planned-web-executor.mjs');
  const step = { op: 'goto', path: '/' }, observation = { operation: 'goto', expected: '/', observed: { status: 200, sameTarget: true },
    currentGuardSatisfied: false, guardFailures: { console_error: 1 } };
  const files = [{ path: 'public/index.html', content: '<head><link rel="stylesheet" href="/app.css"></head><template>card</template>' },
    { path: 'public/app.css', content: "select {\n  background-image: url('data:image/svg+xml;base64,private-payload');\n}" }];
  const hint = browserCssDataImageHint(step, observation, files);
  assert.match(hint, /public\/app.css 第 2 行.*background-image.*可能触发 img-src 'self'/u);
  assert.doesNotMatch(hint, /private-payload/u);
  assert.equal(browserCssDataImageHint(step, { ...observation, guardFailures: { console_error: '1' } }, files), '');
  assert.equal(browserCssDataImageHint(step, { ...observation, guardFailures: { page_error: 1 } }, files), '');
  assert.equal(browserCssDataImageHint(step, { ...observation, observed: { status: 404, sameTarget: true } }, files), '');
  assert.equal(browserCssDataImageHint(step, { ...observation, expected: '/other' }, files), '');
  assert.equal(browserCssDataImageHint(step, observation, [{ ...files[0], content: '<template>' + files[0].content + '</template>' }, files[1]]), '');
  assert.equal(browserCssDataImageHint(step, observation, [files[0], { ...files[1], content: '/* ' + files[1].content + ' */' }]), '');
  assert.equal(browserCssDataImageHint(step, observation, [files[0], { ...files[1], content: '.hint {content:"{background-image:url(data:image/svg+xml,example)"}' }]), '');
});

test('percentage diagnostics require exact approved text and one visible matching element', async () => {
  const { browserMissingPercentageSuffix } = await import('../lib/planned-web-executor.mjs');
  const step = { op: 'text', testId: 'completion-rate', value: '33%' };
  const actual = { operation: 'text', testId: 'completion-rate', expected: '33%', currentGuardSatisfied: true,
    observed: { count: 1, visible: true, text: '33' } };
  const { hint, ...result } = browserMissingPercentageSuffix(step, actual);
  assert.deepEqual(result, { testId: 'completion-rate', expected: '33%', observed: '33' });
  assert.match(hint, /data-testid="completion-rate".*HTTP 数值类型/u);
  for (const changed of [{ expected: '30%' }, { testId: 'another-rate' }, { currentGuardSatisfied: false },
    { observed: { ...actual.observed, text: '32' } }, { observed: { ...actual.observed, count: 2 } },
    { observed: { ...actual.observed, visible: false } }]) {
    assert.equal(browserMissingPercentageSuffix(step, { ...actual, ...changed }), null);
  }
});

if (!process.env.TASKFLOW_PLANNED_CORE_CHILD) {
  test('planned execution independent probes keep real Git and branded manifests while mocking external verification infrastructure', () => {
    const env = { ...process.env, TASKFLOW_PLANNED_CORE_CHILD: '1' }; delete env.NODE_TEST_CONTEXT;
    // Real Git work across the full suite took 179s on this machine without load.
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--test', '--test-reporter=tap', import.meta.filename], { env, encoding: 'utf8', timeout: 300000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /# fail 0/u);
  });
} else {
  let active;
  const stopped = { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true, stopAcknowledged: true };
  mock.module(new URL('../lib/windows-sandbox.mjs', import.meta.url).href, { namedExports: { createWindowsSandbox: () => ({ preflight: async () => { active.preflights++; return { kind: 'trusted-test-only-mock' }; } }) } });
  mock.module(new URL('../lib/planned-node-test-diagnostic.mjs', import.meta.url).href, { namedExports: { diagnosePlannedNodeTests: async input => {
    if (!active.mode.startsWith('artifact-feedback-node-')) return null;
    assert.deepEqual(input.artifact.paths, ['tests/board.test.mjs']);
    if (active.mode.endsWith('-availability') && active.code === 1) return null;
    if (active.mode.endsWith('-unknown')) throw Object.assign(new Error('trusted diagnostic termination unknown'), {
      reconciliationRequired: true, result: { terminationConfirmed: false, pid: 521 },
    });
    return { missingReports: [], diagnostics: [{ file: 'tests/board.test.mjs', reason: 'test_failed', line: 7 + active.code }] };
  } } });
  mock.module(new URL('../lib/http-scenarios.mjs', import.meta.url).href, { namedExports: { runHttpScenarios: async input => {
    active.http++; const report = { status: 'passed', binding: structuredClone(input.binding), sourceHash: sourceHash(input.files), manifestHash: input.manifest.manifestHash, policyHash: input.manifest.policyHash,
      terminationConfirmed: true, processes: [{ ...stopped, pid: 101 }], checks: input.manifest.checks.map(rule => ({ id: rule.id, name: rule.name, expected: rule.name, actual: rule.name, passed: true })) };
    if (active.mode.startsWith('ingress-') && active.http === (active.mode === 'ingress-self' ? 1 : 2)) {
      report.status = 'failed';
      for (const check of report.checks.filter(check => ['update_invalid', 'delete_missing', 'expected_missing'].includes(check.id))) {
        check.actual = 'HTTP 404';
        check.passed = check.id === 'expected_missing';
      }
    }
    if (active.mode.startsWith('query-ingress-') && active.http === (active.mode === 'query-ingress-independent' ? 2 : 1)) {
      report.status = 'failed';
      Object.assign(report.checks.find(check => check.id === 'query_length'), { passed: false, actual: '响应未满足固定断言' });
    }
    if (active.mode.startsWith('artifact-feedback-')) {
      report.artifactProcesses = [{ ...stopped, stepId: 'node-suite' }];
      report.checks.find(check => check.id === 'ARTIFACT_node-suite').actual =
        '{"files":1,"tests":2,"passed":2,"failed":0,"skipped":0,"cancelled":0,"todo":0,"extra":"private node output"}';
      if (active.http === (active.mode.endsWith('-independent') ? 2 : 1)
        || ['artifact-feedback-node-distinct', 'artifact-feedback-node-availability'].includes(active.mode) && active.http === 2) {
        report.status = 'failed';
        const executed = !active.mode.endsWith('-unexecuted');
        if (active.mode === 'artifact-feedback-readme-tech') {
          Object.assign(report.checks.find(check => check.id === 'ARTIFACT_readme'), { passed: false, executed, actual: '{"technology":false}' });
        } else Object.assign(report.checks.find(check => check.id === 'ARTIFACT_layout'), { passed: false, executed, actual: '{"invalidReferenceCount":1}' });
        if (!active.mode.startsWith('artifact-feedback-readme-')) {
          Object.assign(report.checks.find(check => check.id === 'ARTIFACT_node-suite'), { passed: false, executed, actual: '{"files":1,"tests":2,"passed":1,"failed":1}' });
          Object.assign(report.artifactProcesses[0], { exitCode: 1, stopAcknowledged: false, stopReason: null });
        }
      }
    }
    if (active.mode.startsWith('artifact-feedback-infrastructure-')) {
      report.status = 'passed';
      report.artifactProcesses = [{ ...stopped, stepId: 'node-suite' }];
      for (const check of report.checks) { check.passed = true; check.executed = true; }
      const first = active.mode.includes('-independent-') ? 2 : 1;
      if (active.http >= first && (!active.mode.endsWith('-transient') || active.http === first)) {
        report.status = 'failed';
        const reason = active.mode.endsWith('-unconfirmed') ? 'test_process_unconfirmed'
          : active.mode.endsWith('-snapshot') ? 'test_snapshot_changed' : 'test_environment_unavailable';
        Object.assign(report.checks.find(check => check.id === 'ARTIFACT_node-suite'), {
          passed: false, actual: JSON.stringify({ reason }),
        });
        if (active.mode.endsWith('-unconfirmed')) report.artifactProcesses[0].terminationConfirmed = false;
        if (active.mode.endsWith('-snapshot')) report.artifactProcesses[0].sourceUnchanged = false;
        if (active.mode.endsWith('-foreign')) report.binding.candidateCommit = '1'.repeat(40);
      }
    }
    if (active.mode === 'missing-http-checks') report.checks = [];
    if (active.mode.startsWith('request-exit-') && (active.mode === 'request-exit-independent' ? active.http === 2
      : active.http === 1 || active.mode === 'request-exit-repeated' && active.http === 2)) {
      report.status = 'failed';
      Object.assign(report.checks.find(check => check.id === 'ok'), { passed: false, actual: '请求未完成、响应无效或预算已耗尽' });
      Object.assign(report.checks.find(check => check.id === 'SYS_FINAL'), { passed: false, actual: '源码、批准或停止结论未满足' });
      Object.assign(report.processes[0], { status: 'failed', stopReason: 'unexpected_exit', errorCode: 'unexpected_exit',
        signal: null, exitCode: 2, stopAcknowledged: false, stderr: 'private-runtime-stderr' });
      if (active.mode === 'request-exit-foreign') report.binding.candidateCommit = '1'.repeat(40);
      if (active.mode === 'request-exit-changed') report.processes[0].sourceUnchanged = false;
      if (active.mode === 'request-exit-timeout') report.processes[0].stopReason = 'timeout';
      if (active.mode === 'request-exit-unknown') report.processes[0].terminationConfirmed = false;
    }
    if (active.mode === 'unknown-http') { report.status = 'reconciliation_required'; report.terminationConfirmed = false; report.processes[0].terminationConfirmed = false; }
    if (active.mode === 'format-late-http' && active.http === 2) { active.httpEntered = true; await new Promise(resolve => { active.releaseHttp = resolve; }); }
    const moduleStartupFailure = active.mode.startsWith('startup-server-module-')
      && active.code <= (active.mode === 'startup-server-module-missing-file' ? 1 : 2);
    if (active.mode === 'format-plus-http-failure' && active.http === 2 || active.mode.startsWith('startup-') && active.code === 1 || active.mode === 'repeated-self-check-failure') {
      report.status = 'failed'; report.checks[0].passed = false; report.checks[0].actual = 'controlled startup failure';
      if (active.mode.startsWith('startup-')) report.startupDiagnostic = { phase: 'startup', code: active.mode === 'startup-invalid-code' ? 'untrusted-private-text' : 'sqlite_transaction_unsupported', sourceLocation: { name: active.mode === 'startup-invalid-path' ? '../private.mjs' : 'src/app.mjs', line: 1 } };
      if (active.mode === 'startup-valid') {
        const startup = report.checks.find(check => check.id === 'SYS_START');
        Object.assign(startup, { passed: false, executed: true, actual: 'SQLite 初始化不兼容' });
        Object.assign(report.processes[0], { status: 'failed', exitCode: 1, stopAcknowledged: false });
        report.status = 'error';
      }
    }
    if (moduleStartupFailure) {
      report.status = 'error';
      report.startupDiagnostic = { phase: 'startup', code: 'application_module_failed' };
      Object.assign(report.checks.find(check => check.id === 'SYS_START'), { passed: false, executed: true, actual: '受控应用模块加载失败' });
      Object.assign(report.processes[0], { status: 'failed', exitCode: 1, stopAcknowledged: false });
    }
    return report;
  } } });
  mock.module(new URL('../lib/browser-scenarios.mjs', import.meta.url).href, { namedExports: { runBrowserScenarios: async input => {
    active.browser++; const report = { status: 'passed', binding: structuredClone(input.binding), sourceHash: sourceHash(input.files), manifestHash: input.manifest.manifestHash, browserPolicyHash: browserScenarioPolicyHash,
      terminationConfirmed: true, browser: { closed: true, version: 'trusted-test-only-mock' }, coverage: 'structural_only', processes: [{ ...stopped, kind: 'runtime', pid: 201 }, { ...stopped, kind: 'runtime', pid: 202 }, { ...stopped, kind: 'browser', pid: 203 }], checks: browserScenarioChecks(input.manifest.browser).map(rule => ({ ...rule, actual: rule.expected, passed: true })) };
    if (active.mode === 'foreign-browser-commit') {
      report.binding.candidateCommit = 'f'.repeat(40);
      report.status = 'failed'; report.checks[0].passed = false; report.checks[0].actual = '不同提交的失败结果';
    }
    if (active.mode === 'duplicate-browser-check') report.checks[1] = { ...report.checks[0] };
    if (['browser-item-order-before', 'browser-disconnected-sort', 'browser-unused-sort-setup'].includes(active.mode) && active.browser === 1) {
      report.status = 'failed';
      const failed = active.mode === 'browser-item-order-before' ? 'initial_order' : 'result_order';
      const { values } = input.manifest.browser.steps.find(step => step.id === failed);
      for (const view of ['DESKTOP', 'MOBILE']) {
        const check = report.checks.find(item => item.id === `BROWSER-${view}-${failed}`);
        check.passed = false;
        check.actual = JSON.stringify({ operation: 'itemOrder', testId: 'column-todo', currentGuardSatisfied: true,
          expected: { container: 'column-todo', item: 'task-card', values },
          observed: { count: 2, targetCount: 1, targetVisible: true, values: [...values].reverse() } });
      }
    }
    const loginIssue = active.mode.startsWith('missing-browser-login');
    if (loginIssue && active.browser === 1 || ['repeated-browser-failure', 'changed-browser-failure'].includes(active.mode) && active.browser <= 2) {
      report.status = 'failed';
      for (const view of ['DESKTOP', 'MOBILE']) {
        const id = `BROWSER-${view}-${loginIssue ? 'member_page' : 'resources'}`;
        const check = report.checks.find(item => item.id === id);
        check.passed = false;
        check.actual = JSON.stringify(loginIssue ? { operation: 'goto', observed: { status: 200 }, guardFailures: { console_error: 1 } }
          : { operation: 'visible', observed: { count: active.mode === 'changed-browser-failure' ? active.browser - 1 : 0, visible: false } });
      }
    }
    if (['browser-module-link-error', 'browser-asset-load-error'].includes(active.mode) && active.browser === 1) {
      report.status = 'failed';
      for (const view of ['DESKTOP', 'MOBILE']) {
        const check = report.checks.find(item => item.id === `BROWSER-${view}-home`);
        check.passed = false;
        const guard = active.mode === 'browser-asset-load-error' ? 'console_error' : 'page_error';
        check.actual = JSON.stringify({ operation: 'goto', observed: { status: 200, sameTarget: true }, guardFailures: { [guard]: 1 },
          ...(guard === 'console_error' ? { text: 'private-not-for-model' } : {}) });
      }
    }
    if (active.mode.startsWith('browser-dom-binding-') && active.browser === 1) {
      const membership = active.mode === 'browser-dom-binding-membership';
      report.status = 'failed';
      for (const view of ['DESKTOP', 'MOBILE']) {
        const check = report.checks.find(item => item.id === `BROWSER-${view}-resources`);
        check.passed = false;
        check.actual = JSON.stringify(membership ? { operation: 'containsItem', testId: 'resources',
          expected: { container: 'resources', item: 'resource-card', label: 'Approved title' },
          observed: { itemCount: 0, itemVisible: false, targetCount: 1, targetVisible: true, withinTarget: false, text: 'private DOM' },
          currentGuardSatisfied: true, guardFailures: {} } : { operation: 'text', observed: { count: 1, visible: true, text: '0' } });
      }
    }
    if (['browser-completion-unit', 'browser-disconnected-stats'].includes(active.mode) && active.browser === 1) {
      report.status = 'failed';
      for (const view of ['DESKTOP', 'MOBILE']) {
        const check = report.checks.find(item => item.id === `BROWSER-${view}-resources`);
        Object.assign(check, { passed: false, actual: JSON.stringify({ operation: 'text', testId: 'completion-rate',
          expected: '33%', currentGuardSatisfied: true,
          observed: { count: 1, visible: true, text: active.mode === 'browser-disconnected-stats' ? '0%' : view === 'DESKTOP' ? '33' : '10', width: view === 'DESKTOP' ? 1280 : 376 }, guardFailures: {} }) });
      }
    }
    if (active.mode.startsWith('browser-query-') && active.browser === 1) {
      report.status = 'failed';
      const order = active.mode.endsWith('-order');
      for (const view of ['DESKTOP', 'MOBILE']) {
        const check = report.checks.find(item => item.id === `BROWSER-${view}-query_result`);
        check.passed = false;
        check.actual = JSON.stringify({ operation: order ? 'itemOrder' : 'count', currentGuardSatisfied: true,
          observed: active.mode === 'browser-query-delayed-clear-order' ? { targetCount: 1, count: 1, values: ['first'] }
            : order ? { targetCount: 1, values: ['second', 'first'] } : { count: 3 },
          guardFailures: active.mode === 'browser-query-bootstrap-guard' ? { console_error: 1 } : {} });
      }
    }
    if (active.mode === 'browser-select-option-failure' && active.browser === 1) {
      report.status = 'failed';
      for (const view of ['DESKTOP', 'MOBILE']) {
        const check = report.checks.find(item => item.id === `BROWSER-${view}-query_input`);
        Object.assign(check, { passed: false, actual: JSON.stringify({ operation: 'select', currentGuardSatisfied: true,
          observed: { count: 1, visible: true, value: 'private-current-value' }, guardFailures: {} }) });
      }
    }
    if (active.mode === 'browser-drag-hit-area' && active.browser === 1) {
      report.status = 'failed';
      for (const view of ['DESKTOP', 'MOBILE']) {
        const check = report.checks.find(item => item.id === `BROWSER-${view}-resources`);
        Object.assign(check, { passed: false, actual: JSON.stringify({ operation: 'drag', currentGuardSatisfied: true,
          observed: { sourceCount: 1, sourceVisible: true, targetCount: 1, targetVisible: true,
            ...(view === 'MOBILE' ? { movedIntoTarget: false } : {}) }, guardFailures: {} }) });
      }
    }
    if (active.mode.startsWith('browser-edit-identity-') && active.browser === 1) {
      report.status = 'failed';
      for (const view of ['DESKTOP', 'MOBILE']) {
        const check = report.checks.find(item => item.id === `BROWSER-${view}-card_count`);
        Object.assign(check, { passed: false, actual: JSON.stringify({ operation: 'count', currentGuardSatisfied: true,
          observed: { count: 4 }, guardFailures: {} }) });
      }
    }
    return report;
  } } });
  const { startPlannedWebExecution, isPlannedWebTaskAccepted } = await import('../lib/planned-web-executor.mjs');
  const { createProjectReviewModel } = await import('../lib/project-review-model.mjs');

  async function execute(t, mode = 'normal', options = {}) {
    const outputDir = await mkdtemp(path.join(os.tmpdir(), 'planned-core-test-'));
    t.after(async () => { assert.equal(path.dirname(outputDir), path.resolve(os.tmpdir())); assert.ok(path.basename(outputDir).startsWith('planned-core-test-')); await rm(outputDir, { recursive: true, force: true }); });
    const loginIssue = mode.startsWith('missing-browser-login');
    const moduleLinkError = mode === 'browser-module-link-error';
    const assetLoadError = mode === 'browser-asset-load-error';
    const domBindingError = mode.startsWith('browser-dom-binding-');
    const missingMembership = mode === 'browser-dom-binding-membership';
    const editBinding = mode.startsWith('browser-edit-identity-');
    const queryError = mode.startsWith('browser-query-');
    const selectOptionError = mode === 'browser-select-option-failure';
    const queryIngressError = mode.startsWith('query-ingress-');
    const entrypointMode = mode.startsWith('entrypoint-');
    const artifactError = mode.startsWith('artifact-feedback-');
    const serverModuleLinkError = mode.startsWith('startup-server-module-');
    const missingServerModule = mode === 'startup-server-module-missing-file';
    const definition = loginIssue ? loginProposal() : mode.startsWith('ingress-') ? ingressProposal()
      : queryIngressError ? queryIngressProposal() : selectOptionError ? queryProposal(true)
      : queryError ? queryProposal(mode.endsWith('-order')) : artifactError ? artifactProposal() : proposal();
    if (selectOptionError) Object.assign(definition.browser.steps[1], { testId: 'priority-filter', value: 'all' });
    if (missingMembership) {
      Object.assign(definition.browser.steps[1], { op: 'containsItem', value: 'Approved title', itemTestId: 'resource-card' });
      definition.browser.steps.splice(1, 0, { id: 'save', op: 'click', session: 'visitor', requirementIds: ['R1'], testId: 'save-resource' });
    } else if (domBindingError) Object.assign(definition.browser.steps[1], { op: 'text', value: '1' });
    if (['browser-completion-unit', 'browser-disconnected-stats'].includes(mode)) Object.assign(definition.browser.steps[1], { op: 'text', testId: 'completion-rate', value: '33%' });
    if (mode === 'browser-query-delayed-clear-order') definition.browser.steps.splice(1, 0,
      { id: 'clear_search', session: 'visitor', requirementIds: ['R1'], op: 'fill', testId: 'search-input', value: '' });
    const sortControl = ['browser-disconnected-sort', 'browser-unused-sort-setup'].includes(mode);
    if (mode === 'browser-item-order-before' || sortControl) {
      const row = { op: 'itemOrder', session: 'visitor', requirementIds: ['R1'], testId: 'column-todo', itemTestId: 'task-card' };
      const values = ['private-order-first', 'private-order-second'];
      definition.browser.steps.splice(1, 1, { ...row, id: 'initial_order', values },
        { id: 'activate_sort', session: 'visitor', requirementIds: ['R1'], ...(sortControl
          ? { op: 'select', testId: 'ordering', value: 'latest' } : { op: 'click', testId: 'sort-tasks' }) },
        { ...row, id: 'result_order', values: [...values].reverse() });
    }
    if (mode === 'artifact-feedback-readme-tech') definition.steps.push({ id: 'readme', type: 'artifact', requirementIds: ['R1'], dependsOn: [],
      artifact: { kind: 'readme', path: 'README.md' } });
    if (editBinding) definition.browser.steps.push(
      { id: 'edit_task', op: 'click', session: 'visitor', requirementIds: ['R1'], testId: 'task-edit-button', itemTestId: 'task-card', sourceText: '旧任务' },
      { id: 'card_count', op: 'count', session: 'visitor', requirementIds: ['R1'], testId: 'task-card', value: 3 },
    );
    if (mode === 'browser-drag-hit-area') {
      delete definition.browser.steps[1].value;
      Object.assign(definition.browser.steps[1], { op: 'drag', testId: 'task-card', targetTestId: 'column-doing', sourceText: '任务一' });
      definition.browser.steps.push({ id: 'placed', op: 'containsItem', session: 'visitor', requirementIds: ['R1'],
        testId: 'column-doing', itemTestId: 'task-card', value: '任务一' });
    }
    const approved = manifest(definition), seen = active = { mode, preflights: 0, code: 0, review: 0, http: 0, browser: 0, previous: [], feedbacks: [], responseFeedbacks: [], runtimeEvidence: [] };
    const executionTask = loginIssue ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', 'public/resources.js', 'public/api.js'] }] }
      : mode === 'browser-disconnected-stats' ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', ...disconnectedStatsFiles().map(file => file.path)] }] }
      : sortControl ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', ...disconnectedSortFiles().map(file => file.path)] }] }
      : moduleLinkError ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', 'public/main.js', 'public/api.js', 'public/reexports.js'] }] }
        : assetLoadError ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', 'public/index.html', 'public/actions.js', 'public/other.html'] }] }
        : domBindingError || editBinding ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', 'public/index.html', 'public/actions.js'] }] }
        : queryError ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', 'public/scripts/board.js', 'public/scripts/api.js', 'public/scripts/query.js'] }] }
        : artifactError ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', 'README.md', 'public/scripts/board.js', 'tests/board.test.mjs',
          ...(mode === 'artifact-feedback-readme-tree' ? ['src/routes/tasks.mjs'] : [])] }] }
        : serverModuleLinkError ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', 'src/routes/tasks.mjs', 'src/db.mjs',
          ...(missingServerModule ? ['src/first/format.mjs', 'src/second/format.mjs'] : [])] }] }
        : entrypointMode ? { ...task, tasks: [{ ...task.tasks[0], writePaths: ['src/app.mjs', 'src/db.mjs', 'src/routes/tasks.mjs'] }] } : task;
    const provider = async input => {
      assert.deepEqual(JSON.parse(input.task).acceptedVerification.browser.steps, approved.compiled.browser.steps, 'coding receives approved exact acceptance before changing source');
      const call = ++seen.code;
      seen.feedbacks.push(input.feedback);
      if (mode === 'regressed-blocker-format' && call === 3) {
        const { createProjectCodeModel } = await import('../lib/project-code-model.mjs');
        return createProjectCodeModel({ config: { baseUrl: 'https://coding.synthetic.invalid/v1', model: 'synthetic-code', apiKey: '' }, fetchImpl: async () =>
          new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"files":' } }], usage: { prompt_tokens: 3, completion_tokens: 5 } })),
        })(input);
      }
      const files = [{ path: mode === 'outside-write-path' ? 'src/unconfirmed.mjs' : 'src/app.mjs', content: `export async function createApp(){return {handle:async()=>({status:200,headers:{},body:'resources'})}}\n// candidate ${call} ${mode}\n` }];
      if (mode === 'browser-disconnected-stats' && call === 1) files.push(...disconnectedStatsFiles());
      if (sortControl && call === 1) files.push(...disconnectedSortFiles(mode === 'browser-unused-sort-setup'));
      if (entrypointMode && (call === 1 || mode === 'entrypoint-exhausted')) {
        files.splice(0, 1, { path: 'src/db.mjs', content: 'export const database = {};\n' }, { path: 'src/routes/tasks.mjs', content: './tasks.mjs' });
      }
      if (artifactError) files.push(
        { path: 'README.md', content: ['# App', '<!-- docs/ private-comment -->', '```', 'src/', 'public/scripts/', ...(call === 1 ? ['migrations/ （预留）'] : []), '```'].join('\n') },
        { path: 'public/scripts/board.js', content: "export async function refresh() {}\n// private-source-text\n" },
        { path: 'tests/board.test.mjs', content: ["import { readFile } from 'node:fs/promises';", 'async function readText(relativePath) {',
          "  return readFile(new URL(`../${relativePath}`, import.meta.url), 'utf8');", "}", "const module = await readText('public/scripts/board.js');",
          call === 1 ? "assert.ok(module.includes('export function refresh'));" : "assert.ok(module.includes('export async function refresh'));",
          "// assert.ok(module.includes('export function falseComment'));", "assert.ok(module.includes('export function nonexistent'));"].join('\n') },
      );
      if (mode === 'artifact-feedback-readme-tree') {
        files.find(file => file.path === 'README.md').content = ['# App', '`src/app.mjs`', '`public/scripts/board.js`', '`src/routes/tasks.mjs`',
          '```', 'src/', '  routes/', `    tasks.mjs          ${call > 1 ? '# ' : ''}GET /api/tasks/:id private-layout-text`, '```'].join('\n');
        files.push({ path: 'src/routes/tasks.mjs', content: 'export const tasks = [];\n' });
      }
      if (mode === 'artifact-feedback-readme-tech') files.find(file => file.path === 'README.md').content = call === 1
        ? 'Node.js SQLite HTML5 CSS3 ES Modules <!-- JavaScript -->' : 'Node.js SQLite HTML CSS JavaScript';
      if (queryIngressError) {
        assert.deepEqual(JSON.parse(input.task).sharedIngressQueryPaths, ['/api/stats', '/api/tasks']);
        const forwardsQuery = call > 1 || mode === 'query-ingress-preserved';
        files[0].content = `function splitPath(rawPath) {
  const qIndex = rawPath.indexOf('?');
  if (qIndex === -1) return rawPath;
  return rawPath.slice(0, qIndex);
}
function handleTasks(db, request) { return { status: 200, headers: {}, body: '[]' }; }
export async function createApp() {
  const db = null;
  return { handle(request) {
    const rawPath = typeof request.path === 'string' ? request.path : '/';
    const pathname = splitPath(rawPath);
    const method = String(request.method || 'GET').toUpperCase();
    const normalized = { ...request, method, path: rawPath, pathname };
    const routeRequest = { ...normalized, path: pathname${forwardsQuery ? ", query: new URLSearchParams(rawPath.split('?')[1])" : ''} };
    return handleTasks(db, routeRequest);
  } };
}
// candidate ${call}`;
      }
      if (mode === 'missing-browser-login') files.push({ path: 'public/api.js', content: "window.api = { me: () => fetch('/api/auth/me') };\n" },
        { path: 'public/resources.js', content: "async function boot() { const reader = await window.api.me(); if (!reader.ok) location.href = '/login.html'; }\n" });
      if (moduleLinkError) files.push(
        { path: 'public/main.js', content: call === 1 ? "import { createTask,\n  updateTask as save, deleteTask } from './api.js';\nimport './missing.js';\nimport { reexported } from './reexports.js';\n// private module content is not part of feedback\n" : "import { createTask } from './api.js';\n" },
        { path: 'public/api.js', content: 'export function createTask() {}\n' },
        { path: 'public/reexports.js', content: "export * from './another.js';\n" });
      if (assetLoadError) files.push(
        { path: 'public/index.html', content: call === 1 ? [
          '<!-- <script src="/ignored-comment.js"></script> -->',
          '<script type="module" src="/missing.js"></script>',
          "<link href='./missing.css' rel='stylesheet'>",
          '<script src=/actions.js></script>',
          '<script src="https://external.invalid/ignored-external.js"></script>',
          '<script src="/ignored-query.js?secret=query"></script>',
          '<script src="/%69gnored-escaped.js"></script>',
          '<script src="../ignored-parent.js"></script>',
          '<script type="application/json" src="/ignored-data.js"></script>',
          '<script>const value = \'<link rel="stylesheet" href="/ignored-dynamic.css">\';</script>',
          '<script data-src="/ignored-lazy.js"></script>',
        ].join('\n') : '<script src="/actions.js"></script>' },
        { path: 'public/actions.js', content: call === 1 ? "const style = document.createElement('style');\nstyle.textContent='private-style';\ndocument.head.appendChild(style);" : "document.querySelector('main').style.minBlockSize='4rem';" },
        { path: 'public/other.html', content: '<script src="/ignored-other-page.js"></script>' });
      if (domBindingError) files.push({ path: 'public/index.html', content: missingMembership
        ? `<ul data-testid="resources" ${call > 1 ? 'id="resources"' : ''}></ul>` : '<span data-testid="resources">0</span>' },
        { path: 'public/actions.js', content: missingMembership
          ? "function byId(id) { return document.getElementById(id); }\nconst list = byId('resources');"
          : call === 1 ? "const resources = document.getElementById('resources');" : 'const resources = document.querySelector(\'[data-testid="resources"]\');' });
      if (editBinding) files.push({ path: 'public/index.html', content: `<input type="hidden" id="task-edit-id" ${call > 1 ? 'data-testid="task-edit-id"' : ''}>` },
        { path: 'public/actions.js', content: mode.endsWith('-id-lookup')
          ? "function qs(id) { return document.getElementById(id); }\nconst edit = qs('task-edit-id');"
          : 'function byTestId(id) { return document.querySelector(`[data-testid="${id}"]`); }\nconst edit = byTestId(\'task-edit-id\');' });
      if (queryError) {
        const forward = call > 1 || mode === 'browser-query-forwarded';
        const inlinePath = mode === 'browser-query-inline-path' || mode === 'browser-query-wrong-endpoint';
        const namedBuilder = mode === 'browser-query-built-path';
        const loadWithSuffix = `import { getTasks as readTasks, getStats } from './api.js';
function querySuffix() {
  const query = new URLSearchParams();
  query.set('q', 'private-candidate-data');
  return '?' + query.toString();
}
export async function load() {
  const suffix = querySuffix();
  return [await readTasks(suffix), await getStats(querySuffix())];
}`;
        const endpoint = mode === 'browser-query-wrong-endpoint' ? '/api/stats' : '/api/tasks';
        const loadWithPath = `import { getTasks as readTasks, getStats } from './api.js';
import { getQueryParams as queryString } from './query.js';
${namedBuilder ? `function buildTasksPath() {
  const params = queryString();
  return params ? '/api/tasks?' + params : '/api/tasks';
}
function buildStatsPath() {
  const params = queryString();
  return params ? '/api/stats?' + params : '/api/stats';
}` : ''}
export async function load() {
  ${namedBuilder ? 'const tasksPath = buildTasksPath();' : `const params = queryString();
  const tasksPath = params ? '${endpoint}?' + params : '${endpoint}';
  const statsPath = params ? '/api/stats?' + params : '/api/stats';`}
  return [await readTasks(tasksPath), await getStats(${namedBuilder ? 'buildStatsPath()' : 'statsPath'})];
}`;
        files.push({ path: 'public/scripts/board.js', content: inlinePath || namedBuilder ? loadWithPath : loadWithSuffix },
          { path: 'public/scripts/query.js', content: `export function getQueryParams() {
  const params = new URLSearchParams();
  params.set('q', 'private-candidate-data');
  return params.toString();
}` }, { path: 'public/scripts/api.js', content: forward
          ? "export function getTasks(suffix) { return requestJson('/api/tasks' + suffix); }\nexport function getStats(suffix) { return requestJson('/api/stats' + suffix); }"
          : "export function getTasks() { return requestJson('/api/tasks'); }\nexport async function getStats() { return await requestJson('/api/stats'); }" });
      }
      if (mode === 'browser-query-delayed-clear-order') files.find(file => file.path === 'public/scripts/query.js').content = call === 1
        ? "search.addEventListener('input', () => { setTimeout(() => { state.q = search.value.trim(); emit(); }, 200); });\nfunction syncControls(){ search.value = state.q; }\nsort.addEventListener('change', () => { syncControls(); emit(); });"
        : "search.addEventListener('input', () => { state.q = search.value.trim(); setTimeout(emit, 200); });\nsort.addEventListener('change', emit);";
      if (mode === 'browser-query-bootstrap-guard') {
        files.find(file => file.path === 'public/scripts/api.js').content = 'export function getTasks(query = \'\') { return requestJson(`/api/tasks${query}`); }\nexport function getStats(query = \'\') { return requestJson(\'/api/stats\' + query); }';
        const returnQuery = call === 1 ? 'return p.toString();' : "return p.size ? `?${p}` : '';";
        files.find(file => file.path === 'public/scripts/query.js').content = [
          "function buildQueryString() { const p = new URLSearchParams(); p.set('order', 'asc');",
          returnQuery,
          '}',
          'const query = buildQueryString();',
          'getTasks(query);',
          'getStats(query);'
        ].join('\n');
        files.find(file => file.path === 'public/scripts/board.js').content = call === 1
          ? 'export function initBoard() { bindControls(); setSubmitDisabled(true); return Promise.resolve(); }'
          : 'export function initBoard() { bindControls(); setSubmitDisabled(true); return refresh().finally(() => setSubmitDisabled(false)); }';
      }
      if (missingServerModule) {
        files.push({ path: 'src/routes/tasks.mjs', content: call === 1 ? [
          "import { createTask } from './db.mjs'; // private diagnostic canary",
          "import format from './format.mjs';",
          "import * as rules from './rules.mjs';",
          "import './side-effect.mjs';",
          "import ext from 'node:path';",
          "import absolute from '/private-path.mjs';",
          "import query from './private-query.mjs?field=data';",
          "const lazy = import('./private-dynamic.mjs');",
          '/*', "import './private-comment.mjs';", '*/',
          'export { createTask, format, rules, ext, absolute, query, lazy };',
        ].join('\n') : "export { createTask } from '../db.mjs';" },
        { path: 'src/db.mjs', content: 'export function createTask() {}' },
        { path: 'src/first/format.mjs', content: 'export default function format() {}' },
        { path: 'src/second/format.mjs', content: 'export default function format() {}' });
      } else if (serverModuleLinkError) {
        const name = call === 1 || mode === 'startup-server-module-repeated' ? 'updateTask' : 'deleteTask';
        files.push({ path: 'src/routes/tasks.mjs', content: call <= 2
          ? `import { createTask,\n  ${name} as changeTask } from '../db.mjs';\nexport { createTask, changeTask };\n`
          : "export { createTask } from '../db.mjs';\n" },
        { path: 'src/db.mjs', content: 'export function createTask() {}\n// private module content is not part of feedback\n' });
      }
      const value = { files, summary: '生成资源接口', model: 'synthetic-code', usage: { inputTokens: 3, outputTokens: 5 } };
      if (mode !== 'no-code-receipt') await input.onReceipt({ model: value.model, finishReason: mode === 'unknown-finish-current-code' ? 'unknown' : 'stop', usage: value.usage, content: JSON.stringify(mode === 'mismatched-code-receipt' ? { ...value, files: [{ path: 'src/app.mjs', content: '// receipt differs\n' }] } : value) });
      return value;
    };
    const reviewer = async input => {
      assert.deepEqual(JSON.parse(input.task).acceptedVerification.browser.steps, approved.compiled.browser.steps, 'independent review receives approved criteria separately from observations');
      const call = ++seen.review; seen.previous.push(structuredClone(input.previousIssues));
      seen.responseFeedbacks.push(input.responseFeedback);
      seen.runtimeEvidence.push(input.runtimeEvidence);
      if (mode.startsWith('format-') || mode.startsWith('native-review-')) {
        const privateKey = 'synthetic-native-review-key';
        const selected = mode === 'native-review-receipt-failed' ? { ...input, onReceipt: async receipt => { await input.onReceipt(receipt); throw new Error('synthetic receipt sink failure'); } } : input;
        return createProjectReviewModel({ config: { baseUrl: 'https://review.synthetic.invalid/v1', model: 'synthetic-native-review', apiKey: privateKey, thinking: undefined, jsonMode: mode === 'native-review-local-error' ? 'invalid' : true }, fetchImpl: async () => {
          if (mode === 'native-review-unknown') return new Response(new ReadableStream({ start(controller) { controller.error(new Error('synthetic stream disconnected')); } }));
          const body = { summary: mode === 'native-review-credential' ? privateKey : '完整合成Review', issues: [], resolutions: input.previousIssues.map(item => ({ id: item.id, status: 'resolved', reason: '当前候选复核' })) };
          if (mode === 'native-review-withdrawal') body.issues.push({ severity: 'blocking', file: 'src/app.mjs', line: 1,
            message: call === 1 ? '核对后确认属于后继任务，故不作为本阶段阻塞。' : '仍有一条独立的阻塞缺陷。' });
          const content = mode === 'format-exhausted' || mode.startsWith('format-') && call === 1 ? '{"summary":' : JSON.stringify(body);
          return new Response(JSON.stringify({ choices: [{ finish_reason: mode === 'native-review-length' ? 'length' : 'stop', message: { content } }], usage: { prompt_tokens: 7, completion_tokens: 11 } }));
        } })(selected);
      }
      if (['blocking-history', 'duplicate-recheck', 'advisory'].includes(mode) || mode.startsWith('regressed-blocker')) return createProjectReviewModel({ config: { baseUrl: 'https://review.synthetic.invalid/v1', model: 'synthetic-native-review', apiKey: '', thinking: undefined, jsonMode: true }, fetchImpl: async () => {
        const issue = { severity: 'blocking', file: 'src/app.mjs', line: 1, message: '需要修复原业务条件' };
        if (mode === 'advisory') issue.severity = 'advisory';
        const duplicate = mode === 'duplicate-recheck' && call > 1;
        const body = { summary: '明确native格式回归', issues: duplicate ? [issue, issue] : call === 1 ? [issue] : [],
          ...(mode === 'blocking-history' && call === 2 ? {} : { resolutions: input.previousIssues.map(item => ({ id: item.id, status: 'resolved', reason: '当前候选已核对原问题' })) }) };
        if (mode.startsWith('regressed-blocker')) {
          if (call === 1) body.issues.push({ ...issue, message: '列表未过滤归档资源' });
          else if (call <= 3) {
            const open = body.resolutions[call === 2 ? 1 : 0];
            open.status = 'open';
            open.reason = '本提交仍会返回不符合约定的资源';
          }
        }
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(body) } }], usage: { prompt_tokens: 7, completion_tokens: 11 } }));
        } })(input);
      if (['truncated-review-history', 'unknown-review-history', 'truncated-current-review'].includes(mode) && call === 1) {
        await input.onReceipt({ model: 'synthetic-review', finishReason: mode === 'unknown-review-history' ? 'unknown' : 'length', usage: { inputTokens: 13, outputTokens: 4096 }, content: '' });
        throw new Error('Review模型输出被截断。');
      }
      const issue = { severity: 'blocking', file: 'src/app.mjs', line: 1, message: '需要修复原业务条件', evidence: input.files.find(file => file.path === 'src/app.mjs').content.split('\n')[0] };
      const value = { summary: '独立审查', issues: mode === 'repeated-review-failure' && call === 1 ? [issue] : [],
        resolutions: input.previousIssues.map(item => ({ id: item.id, status: mode === 'repeated-review-failure' ? 'open' : 'resolved', reason: '当前候选已核对原问题' })),
        model: 'synthetic-review', usage: { inputTokens: 7, outputTokens: 11 } };
      if (mode !== 'no-review-receipt') await input.onReceipt({ model: value.model, finishReason: mode === 'unknown-finish-current-review' ? 'unknown' : 'stop', usage: value.usage, content: JSON.stringify(value) });
      return value;
    };
    const historyRetry = ['truncated-review-history', 'unknown-review-history'].includes(mode);
    const queryRoutes = [
      { method: 'GET', path: '/api/tasks', request: '可选查询参数用于搜索' },
      { method: 'GET', path: '/api/stats', request: 'Optional query parameters.' },
      { method: 'GET', path: '/api/tasks', request: '可选查询参数用于排序' },
      { method: 'GET', path: '/api/theme', request: '读取设置' },
      { method: 'POST', path: '/api/ignored', request: 'Query parameters.' },
    ];
    const execution = startPlannedWebExecution({ outputDir, binding, task: queryIngressError ? { ...executionTask, engineeringContract: { routes: queryRoutes } } : executionTask,
      manifest: approved.compiled, provider, reviewer, assertCurrent: () => true, maxCalls: mode === 'blocking-history' ? 3 : historyRetry ? 2 : 1, maxReviewCalls: mode === 'blocking-history' ? 3 : historyRetry ? 2 : 1, timeoutMs: 10000, ...options });
    if (options.beforeDone) await options.beforeDone(seen, execution);
    const record = await execution.done;
    return { ...approved, seen, record, execution, outputDir };
  }
  test('real Git candidate preserves source blobs, exact write domain, both independent verifiers and private receipts', async t => {
    const f = await execute(t); assert.equal(f.record.status, 'accepted', JSON.stringify(f.record)); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true);
    assert.equal(f.seen.preflights, 1); assert.equal(f.seen.code, 1); assert.equal(f.seen.review, 1); assert.equal(f.seen.http, 2); assert.equal(f.seen.browser, 1);
    const [evidence] = f.seen.runtimeEvidence;
    assert.equal(evidence.candidateCommit, f.record.candidateCommit);
    assert.equal(evidence.sourceHash, f.record.versions[0].sourceHash);
    assert.equal(evidence.manifestHash, f.compiled.manifestHash);
    assert.deepEqual(evidence.startup, { runner: 'taskflow_controlled_runtime', status: 'passed' });
    assert.deepEqual(evidence.browser, { engine: 'Edge', status: 'passed', approvedChecks: 9, desktopChecks: 3, narrowChecks: 3 });
    assert.equal(evidence.packageStatus, 'pending_delivery_gate');
    const committed = execFileSync('git', ['-C', f.record.workspace, 'show', `${f.record.candidateCommit}:src/app.mjs`], { encoding: 'utf8', windowsHide: true });
    assert.equal(sourceHash([{ path: 'src/app.mjs', content: committed }]), f.record.versions[0].sourceHash);
    for (const call of f.record.modelCalls) { const bytes = await readFile(call.receiptPath); assert.equal(createHash('sha256').update(bytes).digest('hex'), call.receiptHash); }
    assert.equal(isPlannedWebTaskAccepted(f.record, structuredClone(f.compiled)), false, 'serialized manifest cannot regain compiler branding');
  });
  test('an evidenced missing browser login requests checklist revision without another coding call', async t => {
    const f = await execute(t, 'missing-browser-login', { maxCalls: 3 });
    assert.equal(f.record.status, 'failed');
    assert.equal(f.record.errorCode, 'checklist_needs_revision');
    assert.deepEqual(f.record.failureDiagnosis, { code: 'browser_login_missing', path: '/resources.html', session: 'member', checkId: 'member_page' });
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.seen.code, 1);
    assert.equal(f.seen.review, 0);
    assert.equal(f.record.events.some(event => event.type === 'automatic_rework'), false);
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false);
  });
  test('a possible missing login without candidate protection evidence still allows automatic code repair', async t => {
    const f = await execute(t, 'missing-browser-login-unproven', { maxCalls: 3 });
    assert.equal(f.record.status, 'accepted');
    assert.equal(f.seen.code, 2);
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.failureDiagnosis, undefined);
  });
  test('identical browser failure evidence after rework ends the round without another code change', async t => {
    const f = await execute(t, 'repeated-browser-failure', { maxCalls: 3 });
    assert.equal(f.record.status, 'failed');
    assert.equal(f.record.errorCode, 'rework_no_progress');
    assert.equal(f.seen.code, 2);
    assert.equal(f.seen.review, 0);
    assert.equal(f.record.events.filter(event => event.type === 'automatic_rework').length, 1);
    assert.equal(f.record.events.some(event => event.cause === 'rework_no_progress'), true);
  });
  test('changed failed browser observations continue to automatically repair and verify', async t => {
    const f = await execute(t, 'changed-browser-failure', { maxCalls: 3 });
    assert.equal(f.record.status, 'accepted');
    assert.equal(f.seen.code, 3);
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.events.filter(event => event.type === 'automatic_rework').length, 2);
  });
  test('confirmed browser module startup failures return only frozen-source named import hints for scoped repair', async t => {
    const f = await execute(t, 'browser-module-link-error', { maxCalls: 2, maxReviewCalls: 1 });
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.equal(feedback.browser.length, 2);
    for (const item of feedback.browser) {
      assert.deepEqual(item.possibleMissingNamedExports, [
        { importer: 'public/main.js', module: 'public/api.js', name: 'updateTask' },
        { importer: 'public/main.js', module: 'public/api.js', name: 'deleteTask' },
      ]);
      assert.deepEqual(item.possibleMissingLocalModules, [{ importer: 'public/main.js', specifier: './missing.js', resolvedPath: 'public/missing.js' }]);
      assert.match(item.repairModuleHint, /只读/u);
    }
    assert.doesNotMatch(f.seen.feedbacks[1], /private module content|reexported/u);
    assert.equal(f.seen.code, 2);
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.status, 'accepted');
  });
  test('console failures on successful navigation identify bounded literal candidate assets for repair', async t => {
    const f = await execute(t, 'browser-asset-load-error', { maxCalls: 2, maxReviewCalls: 1 });
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.record.versions[0].acceptance.review, null);
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.equal(feedback.browser.length, 2);
    for (const item of feedback.browser) {
      assert.deepEqual(item.possibleMissingLocalAssets, [
        { htmlPath: 'public/index.html', assetPath: 'public/missing.js' },
        { htmlPath: 'public/index.html', assetPath: 'public/missing.css' },
      ]);
      assert.deepEqual(item.localAssetsToCheck, [{ htmlPath: 'public/index.html', assetPath: 'public/actions.js' }]);
      assert.deepEqual(item.possibleInlineStyleSources, ['public/actions.js']);
      assert.match(item.repairMissingAssetMountHint, /单独修改已存在的脚本无法消除这些请求/u);
      assert.match(item.repairAssetHint, /虚拟资源/u);
    }
    assert.doesNotMatch(f.seen.feedbacks[1], /private-not-for-model|private-style|ignored-|secret=query/u);
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.status, 'accepted');
  });
  test('a fixed candidate binding the wrong DOM attribute receives a bounded rework diagnosis', async t => {
    const f = await execute(t, 'browser-dom-binding-error', { maxCalls: 2, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.equal(feedback.browser.length, 2);
    for (const item of feedback.browser) {
      assert.equal(item.possibleDomBindingMismatch.testId, 'resources');
      assert.deepEqual(item.possibleDomBindingMismatch.scripts, ['public/actions.js']);
      assert.match(item.possibleDomBindingMismatch.hint, /data-testid/u);
    }
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.status, 'accepted');
  });
  test('missing card after a completed browser click sends fixed HTML and JS binding evidence to rework', async t => {
    const f = await execute(t, 'browser-dom-binding-membership', { maxCalls: 2, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.equal(feedback.browser.length, 2);
    for (const item of feedback.browser) {
      const { hint, ...proof } = item.missingMembership;
      assert.deepEqual(proof, { containerTestId: 'resources', itemTestId: 'resource-card', targetCount: 1, itemCount: 0,
        afterAction: { id: 'save', operation: 'click', testId: 'save-resource' } });
      assert.match(hint, /仅通过按钮点击检查不能证明保存成功/u);
      assert.deepEqual(item.possibleDomBindingMismatch.pages, ['public/index.html']);
      assert.deepEqual(item.possibleDomBindingMismatch.scripts, ['public/actions.js']);
      assert.match(item.possibleDomBindingMismatch.hint, /getElementById/u);
    }
    assert.doesNotMatch(f.seen.feedbacks[1], /private DOM|Approved title/u);
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.record.versions[0].acceptance.review, null);
    assert.equal(f.record.status, 'accepted');
    assert.equal(f.seen.review, 1);
  });
  for (const shape of ['count', 'order', 'inline-path', 'built-path', 'wrong-endpoint', 'forwarded']) test(`confirmed browser ${shape} checks only diagnose query arguments that are dropped by fixed helpers`, async t => {
    const f = await execute(t, `browser-query-${shape}`, { maxCalls: 2, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.equal(feedback.browser.length, 2);
    for (const item of feedback.browser) {
      if (shape === 'forwarded') assert.equal(item.possibleDroppedQueryArguments, undefined);
      else {
        assert.equal(item.queryControl, shape === 'order' ? 'sort-direction' : 'search-input');
        assert.deepEqual(item.possibleDroppedQueryArguments, [
          ...(shape === 'wrong-endpoint' ? [] : [{ caller: 'public/scripts/board.js', helper: 'public/scripts/api.js', name: 'getTasks', endpoint: '/api/tasks' }]),
          { caller: 'public/scripts/board.js', helper: 'public/scripts/api.js', name: 'getStats', endpoint: '/api/stats' },
        ]);
        assert.match(item.repairQueryHint, /requestJson\(path \+ suffix\)/u);
        assert.match(item.repairQueryHint, /requestJson\(fullPath\)/u);
      }
    }
    assert.doesNotMatch(f.seen.feedbacks[1], /private-search-sentinel|private-candidate-data/u);
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.record.versions[0].acceptance.review, null);
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.status, 'accepted');
  });
  test('a confirmed select failure on the unique visible control reports the approved exact option only', async t => {
    const f = await execute(t, 'browser-select-option-failure', { maxCalls: 2, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.deepEqual(feedback.browser.map(item => item.selectOption), [{ testId: 'priority-filter', value: 'all' }, { testId: 'priority-filter', value: 'all' }]);
    assert.doesNotMatch(f.seen.feedbacks[1], /private-current-value/u);
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.status, 'accepted');
  });
  test('the coding repair Agent receives measured numbered order evidence before the sort control', async t => {
    const f = await execute(t, 'browser-item-order-before', { maxCalls: 2, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.deepEqual(feedback.browser.map(({ itemOrder }) => [itemOrder.phase, itemOrder.expectedOrder, itemOrder.observedOrder]),
      Array(2).fill(['before_sort', [1, 2], [2, 1]]));
    assert.doesNotMatch(f.seen.feedbacks[1], /private-order/u);
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.record.status, 'accepted');
  });
  test('drag feedback separates missing post-drop observation from observed incorrect placement', async t => {
    const f = await execute(t, 'browser-drag-hit-area', { maxCalls: 2, maxReviewCalls: 1 });
    const evidence = JSON.parse(f.seen.feedbacks[1]).browser.map(item => item.drag);
    assert.deepEqual(evidence.map(item => [item.source, item.target, item.movedIntoTarget]), [
      ['task-card', 'column-doing', null], ['task-card', 'column-doing', false],
    ]);
    assert.match(evidence[0].hint, /目标 data-testid 自身的实际命中区域/u);
    assert.match(evidence[1].hint, /持久化/u);
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.record.versions[0].acceptance.review, null);
    assert.equal(f.record.status, 'accepted');
  });
  test('same-session clear then sort identifies a delayed keyword overwritten by another control', async t => {
    const f = await execute(t, 'browser-query-delayed-clear-order', { maxCalls: 2, maxReviewCalls: 1 });
    const evidence = JSON.parse(f.seen.feedbacks[1]).browser;
    assert.deepEqual(evidence.map(item => item.searchReset), Array(2).fill({ scripts: ['public/scripts/query.js'], clearStepId: 'clear_search', sortStepId: 'query_input' }));
    assert.match(evidence[0].repairSearchResetHint, /只延迟请求/u);
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.record.status, 'accepted');
  });
  test('browser startup feedback follows the fixed suffix API and the permanently disabled create form', async t => {
    const f = await execute(t, 'browser-query-bootstrap-guard', { maxCalls: 2, maxReviewCalls: 1 });
    const evidence = JSON.parse(f.seen.feedbacks[1]).browser;
    for (const item of evidence) {
      assert.deepEqual(item.querySuffix, { file: 'public/scripts/query.js', api: 'public/scripts/api.js', helpers: ['getTasks', 'getStats'] });
      assert.deepEqual(item.formReadiness, { file: 'public/scripts/board.js', function: 'initBoard' });
    }
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.record.status, 'accepted');
  });
  test('browser completion diagnosis requires the exact approved number and a missing percent sign', async t => {
    const f = await execute(t, 'browser-completion-unit', { maxCalls: 2, maxReviewCalls: 1 });
    const [desktop, mobile] = JSON.parse(f.seen.feedbacks[1]).browser;
    assert.equal(desktop.completionUnitMissing, true);
    assert.match(desktop.repairCompletionHint, /data-testid="completion-rate".*百分号/u);
    assert.equal(mobile.completionUnitMissing, undefined);
    assert.equal(f.record.versions[0].acceptance.browser.status, 'failed');
    assert.equal(f.record.status, 'accepted');
  });
  test('bound zero-percent failure supplies the real writable render call site to coding and same-plan retry', async t => {
    const { graphFailureDiagnosis } = await import('../lib/planned-execution-service.mjs');
    const { createProjectCodeModel } = await import('../lib/project-code-model.mjs');
    const f = await execute(t, 'browser-disconnected-stats', { maxCalls: 2, maxReviewCalls: 1 });
    const [version] = f.record.versions;
    const historical = { ...f.record, candidateCommit: version.commit, versions: [version] };
    const source = disconnectedStatsFiles();
    const diagnose = (record, files = source) => graphFailureDiagnosis(record, f.compiled.browser, async () => files, () => f.compiled);
    const retry = await diagnose(historical);
    const evidence = JSON.parse(f.seen.feedbacks[1]);
    const hints = evidence.browser.map(item => item.statsRenderHint);
    assert.equal(hints.length, 2);
    assert.equal(hints[0], hints[1]);
    assert.match(retry, /completion-rate 预期 33%，实测 0%/u);
    assert.ok(retry.includes(hints[0]), 'same cause at different viewport widths preserves the entire bounded diagnosis');
    assert.match(hints[0], /public\/board\.js.*createBoardRenderer.*statsView\.render\(tasks\).*反向导入/u);
    assert.doesNotMatch(await diagnose({ ...historical, writablePaths: ['public/stats.js'] }), /statsView\.render/u);
    assert.doesNotMatch(await diagnose({ ...historical, candidateCommit: 'e'.repeat(40) }), /statsView\.render/u);
    assert.doesNotMatch(await diagnose(historical, source.map(file => file.path.endsWith('board.js')
      ? { ...file, content: file.content + "\nimport { createStatsView } from './stats.js';" } : file)), /statsView\.render/u);
    const wrongBinding = structuredClone(historical);
    wrongBinding.versions[0].acceptance.browser.binding.sourceHash = 'f'.repeat(64);
    assert.doesNotMatch(await diagnose(wrongBinding), /statsView\.render/u);
    const sent = [];
    const model = createProjectCodeModel({ config: { baseUrl: 'http://model.invalid', model: 'capture' }, fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(JSON.parse(init.body).messages[1].content));
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ files: [source[0]] }) } }] }));
    } });
    await model({ task: 'approved', files: source, feedback: f.seen.feedbacks[1] });
    await model({ task: 'approved', files: source, feedback: JSON.stringify({ priorDiagnosis: retry }) });
    assert.equal(JSON.parse(sent[0].feedback).browser[0].statsRenderHint, hints[0]);
    assert.equal(JSON.parse(sent[1].feedback).priorDiagnosis, retry);
  });
  test('a bound sort control with an unreachable path builder guides both repair routes only for known module graphs', async t => {
    const { graphFailureDiagnosis } = await import('../lib/planned-execution-service.mjs');
    const f = await execute(t, 'browser-disconnected-sort', { maxCalls: 2, maxReviewCalls: 1 });
    const { browser } = JSON.parse(f.seen.feedbacks[1]);
    const hint = browser[0].itemOrder.hint;
    assert.equal(browser[1].itemOrder.hint, hint);
    assert.match(hint, /activate_sort 已选中 ordering=latest.*public\/criteria\.js 的 listPath.*public\/list\.js.*requestJson\(listPath\(state\)\)/u);
    assert.doesNotMatch(hint, /private-order/u);
    const version = f.record.versions[0], files = disconnectedSortFiles();
    const record = { ...f.record, versions: [version], candidateCommit: version.commit, writablePaths: ['public/list.js'] };
    const diagnose = (source, r = record) => graphFailureDiagnosis(r, f.compiled.browser, async () => source, () => f.compiled);
    assert.ok((await diagnose(files)).includes(hint));
    const append = (path, code) => files.map(file => file.path === path ? { ...file, content: file.content + '\n' + code } : file);
    for (const changed of [append('public/app.js', "import './criteria.js';"), append('public/list.js', "document.addEventListener('change', onChange);"),
      append('public/list.js', 'document.addEventListener(eventName, onAction);'), append('public/app.js', "import('./extra.js');"),
      append('public/index.html', '<script type="module" src="/other.js"></script>')]) {
      assert.doesNotMatch(await diagnose(changed), /未见 change\/input/u);
    }
    assert.doesNotMatch(await diagnose(files, { ...record, writablePaths: ['public/criteria.js'] }), /未见 change\/input/u);
    const changedBinding = structuredClone(record);
    changedBinding.versions[0].acceptance.browser.binding.sourceHash = 'b'.repeat(64);
    assert.doesNotMatch(await diagnose(files, changedBinding), /未见 change\/input/u);
  });
  test('an imported module with an unused sort initializer is diagnosed for its writable startup on both repair paths', async t => {
    const { graphFailureDiagnosis } = await import('../lib/planned-execution-service.mjs');
    const f = await execute(t, 'browser-unused-sort-setup', { maxCalls: 2, maxReviewCalls: 1 });
    const hints = JSON.parse(f.seen.feedbacks[1]).browser.map(item => item.itemOrder.hint);
    assert.equal(hints.length, 2);
    assert.equal(hints[0], hints[1]);
    assert.match(hints[0], /ordering=latest.*wireFilters.*change.*未找到对 wireFilters 的引用.*可写的 public\/list.js 的 createBoardRenderer/u);
    assert.doesNotMatch(hints[0], /未被加载|未见 change\/input|private-order/u);
    const version = f.record.versions[0], files = disconnectedSortFiles(true);
    const record = { ...f.record, versions: [version], candidateCommit: version.commit, writablePaths: ['public/list.js'] };
    const diagnose = (source, r = record) => graphFailureDiagnosis(r, f.compiled.browser, async () => source, () => f.compiled);
    assert.ok((await diagnose(files)).includes(hints[0]));
    const append = (path, code) => files.map(file => file.path === path ? { ...file, content: file.content + '\n' + code } : file);
    for (const changed of [
      append('public/list.js', 'queueMicrotask(wireFilters);'),
      append('public/app.js', "import { wireFilters as initialize } from './list.js';\ninitialize({document});"),
      append('public/app.js', "import * as ui from './list.js';\nui[key]({document});"),
      append('public/app.js', "document.addEventListener('change', reload);"),
      append('public/app.js', "import('./plugin.js');"),
      files.map(file => file.path === 'public/list.js' ? { ...file, content: file.content.replace('ordering', 'different') } : file),
    ]) assert.doesNotMatch(await diagnose(changed), /未找到对 wireFilters/u);
    assert.doesNotMatch(await diagnose(files, { ...record, writablePaths: ['public/criteria.js'] }), /未找到对 wireFilters/u);
    const stale = structuredClone(record);
    stale.versions[0].acceptance.browser.binding.sourceHash = 'b'.repeat(64);
    assert.doesNotMatch(await diagnose(files, stale), /未找到对 wireFilters/u);
  });
  test('excess cards after a real edit action identify the exact mismatched hidden field only with a test-id lookup', async t => {
    const f = await execute(t, 'browser-edit-identity-mismatch', { maxCalls: 2, maxReviewCalls: 1 });
    const evidence = JSON.parse(f.seen.feedbacks[1]).browser;
    assert.deepEqual(evidence.map(item => item.editIdentity), Array(2).fill({ page: 'public/index.html', scripts: ['public/actions.js'], id: 'task-edit-id', missingAttribute: 'data-testid' }));
    assert.match(evidence[0].repairEditHint, /新增 POST/u);
    assert.equal(f.record.status, 'accepted');
    const matched = await execute(t, 'browser-edit-identity-id-lookup', { maxCalls: 2, maxReviewCalls: 1 });
    assert.ok(JSON.parse(matched.seen.feedbacks[1]).browser.every(item => !Object.hasOwn(item, 'editIdentity')));
  });
  test('different independently diagnosed Node failures with the same totals allow the next authorized repair', async t => {
    const f = await execute(t, 'artifact-feedback-node-distinct', { maxCalls: 3, maxReviewCalls: 1 });
    const [evidence] = f.seen.runtimeEvidence;
    assert.equal(f.seen.runtimeEvidence.length, 1, 'failed candidates are never sent to independent Review');
    assert.equal(evidence.candidateCommit, f.record.candidateCommit);
    assert.deepEqual(evidence.projectNodeTests, { passedSuites: 1, files: 1, passedCases: 2 });
    assert.doesNotMatch(JSON.stringify(evidence), /private node output/u);
    for (const index of [0, 1]) {
      const diagnostic = [{ checkId: 'ARTIFACT_node-suite', missingReports: [], diagnostics: [{ file: 'tests/board.test.mjs', reason: 'test_failed', line: 8 + index }] }];
      assert.deepEqual(f.record.versions[index].nodeTestDiagnostics, diagnostic);
      assert.deepEqual(JSON.parse(f.seen.feedbacks[index + 1]).nodeTestDiagnostics, diagnostic);
      assert.equal(f.record.versions[index].selfCheck.status, 'failed');
    }
    assert.equal(f.record.status, 'accepted');
    assert.equal(f.seen.code, 3);
    assert.equal(f.seen.review, 1);
  });
  for (const phase of ['self', 'independent']) {
    for (const recovery of ['transient', 'persistent']) test(`artifact infrastructure ${phase} ${recovery} never spends a coding repair`, async t => {
      const f = await execute(t, `artifact-feedback-infrastructure-${phase}-${recovery}`, { maxCalls: 3, maxReviewCalls: 2 });
      assert.equal(f.seen.code, 1);
      assert.equal(f.record.versions.length, 1);
      assert.equal(f.record.events.filter(event => event.type === 'verification_infrastructure_retry').length, 1);
      assert.equal(f.record.versions[0].verificationRetries[0].first.checks.find(check => check.id === 'ARTIFACT_node-suite').passed, false);
      if (recovery === 'transient') {
        assert.equal(f.record.status, 'accepted');
        assert.equal(f.seen.review, 1);
        assert.equal(f.record.failureClassification, undefined);
      } else {
        assert.equal(f.record.status, 'failed');
        assert.equal(f.record.errorCode, 'verification_infrastructure_failed');
        assert.equal(f.record.failureClassification.route, 'retry_verification');
        assert.deepEqual(f.record.failureClassification.checkIds, ['ARTIFACT_node-suite']);
        assert.equal(f.seen.review, 0);
        assert.equal(f.seen.http, phase === 'self' ? 2 : 3);
      }
    });
  }
  for (const fault of ['unconfirmed', 'snapshot', 'foreign']) test(`artifact infrastructure ${fault} cannot trigger a retry or another coding request`, async t => {
    const f = await execute(t, `artifact-feedback-infrastructure-self-${fault}`, { maxCalls: 3, maxReviewCalls: 2 });
    assert.equal(f.seen.code, 1); assert.equal(f.seen.review, 0); assert.equal(f.seen.http, 1);
    assert.equal(f.record.events.some(event => event.type === 'verification_infrastructure_retry'), false);
    assert.equal(f.record.status, fault === 'unconfirmed' ? 'reconciliation_required' : 'failed');
    if (fault === 'unconfirmed') assert.equal(f.record.terminationConfirmed, false);
    if (fault === 'snapshot') assert.equal(f.record.failureClassification.retrySameCandidate, false);
  });
  test('an unconfirmed project diagnostic process must be reconciled before another request', async t => {
    const f = await execute(t, 'artifact-feedback-node-unknown', { maxCalls: 3, maxReviewCalls: 1 });
    assert.equal(f.record.status, 'reconciliation_required');
    assert.equal(f.record.terminationConfirmed, false);
    assert.deepEqual(f.record.versions[0].nodeTestDiagnosticProcess, { terminationConfirmed: false, pid: 521 });
    assert.equal(f.seen.code, 1);
    assert.equal(f.seen.review, 0);
  });
  test('changing only the availability of supplemental diagnostics cannot count as repair progress', async t => {
    const f = await execute(t, 'artifact-feedback-node-availability', { maxCalls: 3, maxReviewCalls: 1 });
    assert.equal(f.record.status, 'failed');
    assert.equal(f.record.errorCode, 'rework_no_progress');
    assert.equal(f.record.versions[0].nodeTestDiagnostics, undefined);
    assert.equal(f.record.versions[1].nodeTestDiagnostics[0].diagnostics[0].line, 9);
    assert.equal(f.seen.code, 2);
  });
  test('the unchanged layout predicate identifies the README tree line whose API prose has no comment delimiter', async t => {
    const f = await execute(t, 'artifact-feedback-readme-tree', { maxCalls: 2, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.deepEqual(feedback.artifactRepair.ambiguousReadmeTreeLines, [{ file: 'README.md', line: 8 }]);
    assert.match(feedback.artifactRepair.readmeHint, /用 # 明确分隔注释/u);
    assert.doesNotMatch(f.seen.feedbacks[1], /private-layout-text/u);
    assert.equal(f.record.versions[0].selfCheck.status, 'failed');
    assert.equal(f.record.status, 'accepted');
  });
  test('README evidence maps a false technology result to exact missing visible documentation', async t => {
    const f = await execute(t, 'artifact-feedback-readme-tech', { maxCalls: 2, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.deepEqual(feedback.artifactRepair.readmeTechnology, [{ file: 'README.md', missing: ['HTML', 'CSS', 'JavaScript'] }]);
    assert.equal(f.record.versions[0].selfCheck.status, 'failed');
    assert.equal(f.record.status, 'accepted');
  });
  for (const phase of ['self', 'independent']) test(`unexpected HTTP 404 during ${phase} checks reports only the approved ingress templates`, async t => {
    const f = await execute(t, `ingress-${phase}`, { maxCalls: 2, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.deepEqual(feedback.unexpectedHttp404, [
      { method: 'PUT', path: '/api/tasks/${taskId}' }, { method: 'DELETE', path: '/api/tasks/:id' },
    ]);
    assert.match(feedback.httpIngressHint, /共享应用入口/u);
    assert.doesNotMatch(f.seen.feedbacks[1], /146994823|private-query-sentinel|private-body-sentinel|expected-missing/u);
    assert.equal(f.record.versions[0].selfCheck.status, phase === 'self' ? 'failed' : 'passed');
    assert.equal(f.record.versions[0].acceptance?.test.status, phase === 'self' ? undefined : 'failed');
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.status, 'accepted');
  });
  for (const phase of ['self', 'independent', 'unexecuted']) test(`artifact repair only diagnoses proven fixed-source issues from executed ${phase} reports`, async t => {
    const f = await execute(t, `artifact-feedback-${phase}`, { maxCalls: 2, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    if (phase === 'unexecuted') assert.equal(feedback.artifactRepair, undefined);
    else {
      assert.deepEqual(feedback.artifactRepair.absentReadmeDirectories, [{ file: 'README.md', line: 6, directory: 'migrations/' }]);
      assert.deepEqual(feedback.artifactRepair.candidateTestLiteralExports, [{ file: 'tests/board.test.mjs', line: 6,
        module: 'public/scripts/board.js', name: 'refresh', actualExport: 'async function' }]);
      assert.match(feedback.artifactRepair.hint, /平台批准清单/u);
    }
    assert.doesNotMatch(f.seen.feedbacks[1], /private-comment|private-source-text|falseComment|nonexistent/u);
    assert.equal(f.record.status, 'accepted');
  });
  for (const phase of ['self', 'independent', 'preserved']) test(`confirmed ${phase} query-backed HTTP failures only diagnose proven ingress loss`, async t => {
    const f = await execute(t, `query-ingress-${phase}`, { maxCalls: 2, maxReviewCalls: 1 });
    const warnings = f.record.events.filter(event => event.code === 'query_ingress_loss');
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.deepEqual(feedback.failedAssertions, [{ stepId: 'query', requestId: 'search_tasks',
      assertion: { id: 'query_length', op: 'jsonLength', path: '$' } }]);
    if (phase === 'preserved') {
      assert.equal(feedback.queryIngressLoss, undefined);
      assert.deepEqual(warnings, []);
    } else {
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].stage, 'before_apply');
      assert.deepEqual(warnings[0].paths, ['/api/tasks']);
      assert.equal(feedback.queryIngressLoss.file, 'src/app.mjs');
      assert.deepEqual(feedback.queryIngressLoss.paths, ['/api/tasks']);
    }
    assert.doesNotMatch(f.seen.feedbacks[1], /private-query-phrase/u);
    assert.equal(f.record.versions.length, 2, 'the advisory does not reject the proposal or skip its checks');
    assert.equal(f.record.versions[0].selfCheck.status, phase === 'independent' ? 'passed' : 'failed');
    assert.equal(f.record.versions[0].acceptance?.test.status, phase === 'independent' ? 'failed' : undefined);
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.status, 'accepted');
  });
  for (const repeated of [false, true]) test(`server module startup named import evidence ${repeated ? 'stops identical failures' : 'allows a changed failure to repair'}`, async t => {
    const f = await execute(t, `startup-server-module-${repeated ? 'repeated' : 'changed'}`, { maxCalls: 3, maxReviewCalls: 1 });
    const startup = index => JSON.parse(f.seen.feedbacks[index]).startupDiagnostic;
    const expectedImport = name => [{ importer: 'src/routes/tasks.mjs', module: 'src/db.mjs', name }];
    assert.equal(startup(1).code, 'application_module_failed');
    assert.deepEqual(startup(1).possibleMissingNamedExports, expectedImport('updateTask'));
    assert.match(startup(1).repairModuleHint, /只读/u);
    assert.doesNotMatch(f.seen.feedbacks[1], /private module content/u);
    if (repeated) {
      assert.equal(f.seen.code, 2);
      assert.equal(f.seen.review, 0);
      assert.equal(f.record.status, 'failed');
      assert.equal(f.record.errorCode, 'rework_no_progress');
    } else {
      assert.deepEqual(startup(2).possibleMissingNamedExports, expectedImport('deleteTask'));
      assert.equal(f.seen.code, 3);
      assert.equal(f.seen.review, 1);
      assert.equal(f.record.status, 'accepted');
    }
  });
  for (const phase of ['self', 'independent', 'repeated']) test(`post-ready request exit provides candidate-bound repair evidence: ${phase}`, async t => {
    const f = await execute(t, `request-exit-${phase}`, { maxCalls: 3, maxReviewCalls: 1 });
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.equal(feedback.failedCandidate.candidateCommit, f.record.versions[0].commit);
    assert.equal(feedback.httpRequestExit.stepId, 'read');
    assert.equal(feedback.httpRequestExit.requestId, 'resource');
    assert.equal(feedback.httpRequestExit.method, 'GET');
    assert.doesNotMatch(f.seen.feedbacks[1], /private-runtime-stderr/u);
    assert.equal(f.seen.code, 2);
    const first = f.record.versions[0];
    if (phase === 'independent') assert.equal(first.acceptance.review, null);
    else assert.equal(first.acceptance, null);
    assert.equal(f.record.status, phase === 'repeated' ? 'failed' : 'accepted');
    assert.equal(f.seen.review, phase === 'repeated' ? 0 : 1);
    if (phase === 'repeated') assert.equal(f.record.errorCode, 'rework_no_progress');
  });
  for (const reason of ['foreign', 'changed', 'unknown', 'timeout']) test(`post-ready request exit rejects incomplete repair evidence: ${reason}`, async t => {
    const f = await execute(t, `request-exit-${reason}`, { maxCalls: 2, maxReviewCalls: 1 });
    assert.equal(f.record.status, 'failed');
    assert.equal(f.seen.code, 1);
    assert.equal(f.seen.review, 0);
  });
  test('startup feedback identifies only bounded ordinary missing local imports and a unique same-basename file', async t => {
    const f = await execute(t, 'startup-server-module-missing-file', { maxCalls: 2, maxReviewCalls: 1 });
    const startup = JSON.parse(f.seen.feedbacks[1]).startupDiagnostic;
    assert.deepEqual(startup.possibleMissingLocalModules, [
      { importer: 'src/routes/tasks.mjs', specifier: './db.mjs', resolvedPath: 'src/routes/db.mjs', existingPath: 'src/db.mjs' },
      { importer: 'src/routes/tasks.mjs', specifier: './format.mjs', resolvedPath: 'src/routes/format.mjs' },
      { importer: 'src/routes/tasks.mjs', specifier: './rules.mjs', resolvedPath: 'src/routes/rules.mjs' },
      { importer: 'src/routes/tasks.mjs', specifier: './side-effect.mjs', resolvedPath: 'src/routes/side-effect.mjs' },
    ]);
    assert.doesNotMatch(f.seen.feedbacks[1], /node:path|private-|src\/first|src\/second/u);
    assert.equal(f.record.versions[0].selfCheck.status, 'error');
    assert.equal(f.record.versions[0].acceptance, null);
    assert.equal(f.seen.review, 1);
    assert.equal(f.record.status, 'accepted');
  });
  test('a settled scope-valid proposal missing a fresh application entrypoint is refused before any file applies and remains auditable', async t => {
    const f = await execute(t, 'entrypoint-repair', { maxCalls: 2, maxReviewCalls: 1 });
    assert.equal(f.record.status, 'accepted');
    assert.deepEqual(f.record.versions.map(version => version.attempt), [2]);
    assert.equal(f.seen.code, 2);
    assert.equal(f.seen.http, 2);
    assert.equal(f.seen.browser, 1);
    assert.equal(f.seen.review, 1);
    const call = f.record.modelCalls[0];
    assert.equal(call.errorCode, 'entrypoint_missing');
    assert.equal(call.requestState, 'completed');
    assert.equal(call.receiptConfirmed, true);
    assert.deepEqual(call.proposalRejection, { version: 1, stage: 'before_apply', reason: 'entrypoint_missing', callId: call.id,
      baseCommit: f.record.baseCommit, inputSourceHash: call.inputSourceHash, receiptHash: call.receiptHash, applied: false, terminationConfirmed: true });
    assert.equal(call.inputSourceHash, f.record.modelCalls[1].inputSourceHash);
    const feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.deepEqual(feedback.requiredPaths, ['src/app.mjs']);
    assert.match(feedback.entrypointHint, /createApp/u);
    assert.equal(await readFile(call.receiptPath).then(bytes => createHash('sha256').update(bytes).digest('hex')), call.receiptHash);
    const sourceOptions = { rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: f.record.writablePaths, expectedRecord: f.record };
    await inspectPlannedSource(sourceOptions);

    const forged = structuredClone(f.record), forgedCall = forged.modelCalls[0];
    const receipt = JSON.parse(await readFile(forgedCall.receiptPath, 'utf8'));
    const proposal = JSON.parse(receipt.content);
    proposal.files.push({ path: 'src/app.mjs', content: 'export function createApp() {}\n' });
    receipt.content = JSON.stringify(proposal);
    const fakeBytes = JSON.stringify(receipt);
    forgedCall.receiptHash = forgedCall.proposalRejection.receiptHash = createHash('sha256').update(fakeBytes).digest('hex');
    await writeFile(forgedCall.receiptPath, fakeBytes, 'utf8');
    await writeFile(forged.reportPath, JSON.stringify(forged), 'utf8');
    await assert.rejects(inspectPlannedSource({ ...sourceOptions, expectedRecord: forged }));
  });
  test('entrypoint refusal consumes only the authorized round and allows partial updates with an existing verified entrypoint', async t => {
    const f = await execute(t, 'entrypoint-exhausted', { maxCalls: 1, maxReviewCalls: 1 });
    assert.equal(f.record.status, 'failed');
    assert.equal(f.record.errorCode, 'retry_exhausted');
    assert.match(f.record.error, /src\/app\.mjs/u);
    assert.equal(f.record.candidateCommit, null);
    assert.equal(f.seen.code, 1);
    assert.equal(f.seen.http, 0);

    const base = await execute(t);
    const initialSource = await inspectPlannedSource({ rootDir: base.outputDir, reportPath: base.record.reportPath, binding,
      writablePaths: ['src/app.mjs', 'src/db.mjs', 'src/routes/tasks.mjs'], expectedRecord: base.record });
    const delta = await execute(t, 'entrypoint-delta', { initialSource });
    assert.equal(delta.record.status, 'accepted');
    assert.equal(delta.record.versions[0].attempt, 1);
    assert.equal(delta.record.modelCalls[0].proposalRejection, undefined);
    assert.equal(delta.seen.code, 1);
  });
  for (const [mode, reviewCalls, cause] of [['repeated-self-check-failure', 0, 'self_check'], ['repeated-review-failure', 2, 'review']]) {
    test(`an unchanged ${cause} failure stops after one automatic correction`, async t => {
      const f = await execute(t, mode, { maxCalls: 3, maxReviewCalls: 3 });
      assert.equal(f.record.status, 'failed');
      assert.equal(f.record.errorCode, 'rework_no_progress');
      assert.equal(f.seen.code, 2);
      assert.equal(f.seen.review, reviewCalls);
      assert.deepEqual(f.record.events.filter(event => event.type === 'automatic_rework').map(event => event.cause), [cause]);
    });
  }
  test('non-stop Review stops the original execution; an explicit new repair retains charged owned history', async t => {
    const f = await execute(t, 'truncated-review-history');
    assert.equal(f.record.status, 'failed'); assert.equal(f.record.versions.length, 1); assert.equal(f.seen.code, 1); assert.equal(f.seen.review, 1);
    assert.equal(f.record.versions[0].acceptance.review.status, 'error'); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false);
    assert.equal(f.record.versions[0].acceptance.status, 'incomplete');
    assert.equal(f.record.acceptanceStatus, 'incomplete');
    assert.equal(f.record.totalModelCalls, 2); assert.deepEqual(f.record.usage, { inputTokens: 16, outputTokens: 4101 });
    const failed = f.record.modelCalls.find(call => call.role === 'review');
    assert.equal(failed.finishReason, 'length'); assert.equal(failed.requestState, 'completed'); assert.equal(failed.terminationConfirmed, true);
    const bytes = await readFile(failed.receiptPath); assert.equal(createHash('sha256').update(bytes).digest('hex'), failed.receiptHash); assert.equal(JSON.parse(bytes).content, '');
    const original = await readFile(f.record.reportPath);
    const initialSource = await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'], expectedRecord: f.record });
    const repaired = await execute(t, 'source-repair', { initialSource });
    assert.equal(isPlannedWebTaskAccepted(repaired.record, repaired.compiled), true); assert.equal(repaired.record.totalModelCalls, 2);
    assert.ok(repaired.record.initialSource.sourceModelReceiptHashes.includes(failed.receiptHash));
    assert.deepEqual(await readFile(f.record.reportPath), original); assert.deepEqual(await readFile(failed.receiptPath), bytes);
    assert.deepEqual({ inputTokens: f.record.usage.inputTokens + repaired.record.usage.inputTokens, outputTokens: f.record.usage.outputTokens + repaired.record.usage.outputTokens }, { inputTokens: 26, outputTokens: 4117 });
  });
  test('a current truncated Review remains unaccepted with its complete original receipt and charges', async t => {
    const f = await execute(t, 'truncated-current-review');
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false); assert.notEqual(f.record.status, 'accepted');
    assert.equal(f.record.terminationConfirmed, true); assert.equal(f.record.modelCalls.at(-1).finishReason, 'length'); assert.equal(f.record.totalModelCalls, 2);
  });
  test('complete unknown finish stops dispatch while preserving owned source for an explicit bounded repair', async t => {
    const f = await execute(t, 'unknown-review-history');
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false); assert.equal(f.seen.code, 1); assert.equal(f.seen.review, 1);
    const failed = f.record.modelCalls.find(call => call.finishReason === 'unknown');
    assert.equal(failed.requestState, 'completed'); assert.equal(failed.terminationConfirmed, true); assert.equal(f.record.totalModelCalls, 2);
    const bytes = await readFile(failed.receiptPath), original = await readFile(f.record.reportPath);
    const initialSource = await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'], expectedRecord: f.record });
    const repaired = await execute(t, 'source-repair', { initialSource }); assert.equal(isPlannedWebTaskAccepted(repaired.record, repaired.compiled), true);
    assert.ok(repaired.record.initialSource.sourceModelReceiptHashes.includes(failed.receiptHash)); assert.deepEqual(await readFile(failed.receiptPath), bytes); assert.deepEqual(await readFile(f.record.reportPath), original);
    assert.equal(f.record.totalModelCalls + repaired.record.totalModelCalls, 4); assert.equal(f.record.usage.inputTokens + repaired.record.usage.inputTokens, 26); assert.equal(f.record.usage.outputTokens + repaired.record.usage.outputTokens, 4117);
  });
  for (const mode of ['unknown-finish-current-code', 'unknown-finish-current-review']) test(`a complete non-stop current result cannot qualify code or Review: ${mode}`, async t => {
    const f = await execute(t, mode);
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false); assert.notEqual(f.record.status, 'accepted');
    assert.equal(f.record.terminationConfirmed, true); assert.equal(f.record.modelCalls.at(-1).finishReason, 'unknown');
    assert.equal(f.record.modelCalls.at(-1).requestState, 'completed');
    if (mode === 'unknown-finish-current-code') { assert.equal(f.record.candidateCommit, null); assert.equal(f.seen.review, 0); }
  });
  for (const mode of ['outside-write-path', 'no-code-receipt', 'mismatched-code-receipt', 'no-review-receipt', 'missing-http-checks', 'unknown-http', 'foreign-browser-commit', 'duplicate-browser-check']) test(`planned core refuses incomplete or mismatched evidence: ${mode}`, async t => {
    const maxCalls = mode === 'outside-write-path' ? 1 : 3;
    const f = await execute(t, mode, { maxCalls }); assert.notEqual(f.record.status, 'accepted'); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false);
    assert.equal(f.seen.code, 1, 'incomplete or foreign evidence cannot spend another coding call');
    assert.ok(!f.record.events.some(event => event.type === 'automatic_rework'));
    if (['no-code-receipt', 'no-review-receipt', 'unknown-http'].includes(mode)) assert.equal(f.record.terminationConfirmed, false);
    if (mode === 'outside-write-path') { assert.equal(f.record.candidateCommit, null); assert.equal(f.seen.review, 0); }
  });
  test('one malformed Review cannot erase the complete previous blocking issue history', async t => {
    const f = await execute(t, 'blocking-history'); assert.equal(f.seen.review, 3); assert.equal(f.seen.previous[1].length, 1); assert.deepEqual(f.seen.previous[2].map(item => item.id), f.seen.previous[1].map(item => item.id));
    const [first, fixed] = f.record.versions;
    assert.equal(first.acceptance.status, 'changes_requested');
    assert.equal(first.acceptance.issues[0].status, 'open');
    assert.equal(f.record.versions.length, 2); assert.equal(f.seen.code, 2);
    const [closed] = fixed.acceptance.issues;
    assert.equal(closed.id, first.acceptance.issues[0].id);
    assert.equal(closed.originCommit, first.commit);
    assert.equal(closed.checkedCommit, fixed.commit);
    assert.equal(closed.status, 'resolved');
    assert.equal(fixed.acceptance.review.status, 'completed');
    const reviews = f.record.modelCalls.filter(call => call.role === 'review');
    assert.equal(reviews[1].candidateCommit, reviews[2].candidateCommit);
    assert.equal(reviews[1].reviewRejection.reason, 'missing_fields');
    assert.equal(f.record.status, 'accepted'); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true);
  });
  test('a duplicate opinion cannot close a previous blocker when the Review budget runs out', async t => {
    const f = await execute(t, 'duplicate-recheck', { maxCalls: 2, maxReviewCalls: 2 });
    const [first, recheck] = f.record.versions;
    assert.notEqual(first.commit, recheck.commit);
    assert.equal(recheck.acceptance.status, 'incomplete');
    assert.equal(recheck.acceptance.review.diagnostic.reason, 'duplicate_issue');
    assert.deepEqual(recheck.acceptance.issues, first.acceptance.issues);
    assert.equal(recheck.acceptance.issues[0].status, 'open');
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false);
    await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'], expectedRecord: f.record });
  });
  test('a source-bound advisory is retained without blocking delivery', async t => {
    const f = await execute(t, 'advisory');
    const { acceptance, commit } = f.record.versions[0];
    assert.equal(acceptance.issues[0].severity, 'advisory');
    assert.equal(acceptance.issues[0].originCommit, commit);
    assert.equal(acceptance.review.openBlockingIssues, 0);
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true);
  });
  test('a blocker closed on the second commit is rechecked alongside its peer on the third commit', async t => {
    const f = await execute(t, 'regressed-blocker', { maxCalls: 3, maxReviewCalls: 3, timeoutMs: 30000 });
    const [first, second, third] = f.record.versions;
    const [a, b] = first.acceptance.issues.map(issue => issue.id);
    assert.deepEqual(second.acceptance.issues.map(issue => [issue.id, issue.status]), [[a, 'resolved'], [b, 'open']]);
    const coding = JSON.parse(f.seen.feedbacks[2]);
    assert.deepEqual(coding.issues.map(issue => issue.id), [b]);
    assert.deepEqual(coding.resolvedOnReference.map(issue => [issue.id, issue.checkedCommit]), [[a, second.commit]]);
    assert.deepEqual(f.seen.previous[2].map(issue => issue.id), [a, b]);
    assert.deepEqual(third.acceptance.issues.map(issue => [issue.id, issue.status, issue.checkedCommit]),
      [[a, 'open', third.commit], [b, 'resolved', third.commit]]);
    assert.equal(third.acceptance.review.openBlockingIssues, 1);
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false);
    await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'], expectedRecord: f.record });
  });
  test('coding format retries retain reviewed behavior and a newly reopened blocker returns to repair', async t => {
    const f = await execute(t, 'regressed-blocker-format', { maxCalls: 5, maxReviewCalls: 4, timeoutMs: 30000 });
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true);
    const [first, second, third, fourth] = f.record.versions;
    const [a, b] = first.acceptance.issues.map(issue => issue.id);
    assert.deepEqual(f.record.versions.map(candidate => candidate.attempt), [1, 2, 4, 5]);
    const originalRepair = JSON.parse(f.seen.feedbacks[2]), formatRetry = JSON.parse(f.seen.feedbacks[3]);
    assert.deepEqual(originalRepair.resolvedOnReference.map(issue => [issue.id, issue.checkedCommit]), [[a, second.commit]]);
    assert.equal(formatRetry.reason, 'proposal_invalid');
    assert.deepEqual(formatRetry.previousIssues.map(issue => issue.id), [b]);
    assert.deepEqual(formatRetry.resolvedOnReference, originalRepair.resolvedOnReference);
    const afterReopen = JSON.parse(f.seen.feedbacks[4]);
    assert.deepEqual(afterReopen.issues.map(issue => issue.id), [a]);
    assert.deepEqual(afterReopen.resolvedOnReference.map(issue => [issue.id, issue.checkedCommit]), [[b, third.commit]]);
    assert.deepEqual(f.seen.previous.slice(1).map(issues => issues.map(issue => issue.id)), [[a, b], [a, b], [a, b]]);
    assert.deepEqual(fourth.acceptance.issues.map(issue => [issue.id, issue.status, issue.checkedCommit]), [[a, 'resolved', fourth.commit], [b, 'resolved', fourth.commit]]);
    await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'], expectedRecord: f.record });
  });
  test('repair reuses owned source only and rechecks all historical blocking on a new candidate', async t => {
    const prior = await execute(t, 'blocking-history');
    const initialSource = await inspectPlannedSource({ rootDir: prior.outputDir, reportPath: prior.record.reportPath, binding, writablePaths: ['src/app.mjs'], expectedRecord: prior.record });
    assert.throws(() => startPlannedWebExecution({ outputDir: prior.outputDir, binding, task, manifest: prior.compiled, initialSource: structuredClone(initialSource), provider: async () => {}, reviewer: async () => {}, assertCurrent: () => true }));
    const repaired = await execute(t, 'source-repair', { initialSource });
    assert.equal(repaired.record.status, 'accepted'); assert.equal(repaired.record.initialSource.sourceCommit, prior.record.candidateCommit);
    assert.equal(repaired.seen.previous[0].length, 1, 'even a historical resolved blocker requires a fresh Review on repaired code');
    assert.notEqual(repaired.record.candidateCommit, repaired.record.baseCommit); assert.equal(repaired.seen.http, 2); assert.equal(repaired.seen.browser, 1);
    assert.equal(isPlannedWebTaskAccepted(repaired.record, repaired.compiled), true);
  });
  test('native format retry uses one fixed Git candidate, one coding call, exact primary call and unchanged independent checks', async t => {
    const f = await execute(t, 'format-retry', { maxCalls: 3, maxReviewCalls: 3 });
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true); assert.equal(f.seen.code, 1); assert.equal(f.seen.review, 2);
    assert.equal(f.record.versions.length, 1); assert.equal(f.seen.http, 2); assert.equal(f.seen.browser, 1); assert.equal(f.record.totalModelCalls, 3);
    const calls = f.record.modelCalls.filter(c => c.role === 'review'); assert.equal(calls[0].candidateCommit, calls[1].candidateCommit); assert.equal(calls[0].inputSourceHash, calls[1].inputSourceHash);
    assert.equal(calls[0].reviewRejection.reason, 'invalid_json'); assert.deepEqual(calls[1].responseFeedback, f.seen.responseFeedbacks[1]);
    assert.equal(f.record.versions[0].acceptance.review.primaryCallId, calls[1].id); assert.equal(f.record.versions[0].acceptance.review.evidenceOrigin, 'controller_fixed_source_line');
    assert.notEqual(calls[0].id, calls[1].id); assert.notEqual(calls[0].receiptPath, calls[1].receiptPath); assert.deepEqual(f.record.usage, { inputTokens: 17, outputTokens: 27 });
    assert.equal(JSON.parse(await readFile(calls[0].receiptPath, 'utf8')).content, '{"summary":');
    await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'], expectedRecord: f.record });
  });
  test('a self-withdrawn finding triggers a full same-candidate independent Review and its next real blocker still fails', async t => {
    const f = await execute(t, 'native-review-withdrawal', { maxCalls: 1, maxReviewCalls: 2 });
    const [rejected, primary] = f.record.modelCalls.filter(call => call.role === 'review');
    assert.equal(f.seen.code, 1); assert.equal(f.seen.review, 2); assert.equal(f.record.versions.length, 1);
    assert.equal(rejected.candidateCommit, primary.candidateCommit); assert.equal(rejected.inputSourceHash, primary.inputSourceHash);
    assert.deepEqual(primary.responseFeedback, { version: 1, reason: 'retracted_issue', field: 'issues[0].message' });
    assert.equal(rejected.reviewRejection.reason, primary.responseFeedback.reason);
    assert.equal(f.record.versions[0].acceptance.review.primaryCallId, primary.id);
    assert.equal(f.record.versions[0].acceptance.review.openBlockingIssues, 1);
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false);
    assert.deepEqual(f.record.usage, { inputTokens: 17, outputTokens: 27 });
    await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'], expectedRecord: f.record });
    const exhausted = await execute(t, 'native-review-withdrawal', { maxCalls: 1, maxReviewCalls: 1 });
    assert.equal(exhausted.seen.review, 1); assert.equal(exhausted.record.versions[0].acceptance.review.status, 'error');
    assert.equal(exhausted.record.versions[0].acceptance.review.primaryCallId, undefined);
    assert.equal(isPlannedWebTaskAccepted(exhausted.record, exhausted.compiled), false);
  });
  test('format retries wait for independent checks, then stop at the original Review call cap without another coding call', async t => {
    let release;
    const f = await execute(t, 'format-late-http', { maxCalls: 3, maxReviewCalls: 3, beforeDone: async (seen, execution) => {
      const end = Date.now() + 8000; while (!seen.httpEntered) { assert.ok(Date.now() < end); await new Promise(r => setTimeout(r, 5)); }
      release = seen.releaseHttp; try { await new Promise(r => setTimeout(r, 40)); assert.equal(seen.review, 0); assert.equal(execution.snapshot().modelCalls.filter(c => c.role === 'review').length, 0); } finally { release(); }
    } });
    assert.equal(f.record.status, 'accepted'); assert.equal(f.seen.code, 1); assert.equal(f.seen.review, 2);
    const exhausted = await execute(t, 'format-exhausted', { maxCalls: 3, maxReviewCalls: 3 });
    assert.equal(exhausted.record.status, 'failed'); assert.equal(exhausted.seen.code, 1); assert.equal(exhausted.seen.review, 3); assert.equal(exhausted.record.versions.length, 1);
    assert.equal(exhausted.record.totalModelCalls, 4); assert.deepEqual(exhausted.record.usage, { inputTokens: 24, outputTokens: 38 });
    assert.equal(new Set(exhausted.record.modelCalls.map(c => c.id)).size, 4); assert.ok(exhausted.record.modelCalls.filter(c => c.role === 'review').every(c => c.receiptConfirmed && c.reviewRejection && c.finishReason === 'stop'));
  });
  test('an independent HTTP failure returns to coding without spending a Review on that candidate', async t => {
    const f = await execute(t, 'format-plus-http-failure', { maxCalls: 3, maxReviewCalls: 3 });
    assert.equal(f.record.status, 'accepted'); assert.equal(f.seen.code, 2); assert.equal(f.seen.review, 2); assert.equal(f.record.versions.length, 2);
    const calls = f.record.modelCalls.filter(c => c.role === 'review'); assert.equal(calls[0].candidateCommit, f.record.versions[1].commit);
    assert.equal(calls[1].candidateCommit, calls[0].candidateCommit); assert.ok(calls[1].responseFeedback);
    assert.equal(f.record.versions[0].acceptance.review, null);
    assert.deepEqual(f.record.events.filter(event => event.type === 'automatic_rework').map(event => event.cause), ['testing']);
    const first = f.record.versions[0], feedback = JSON.parse(f.seen.feedbacks[1]);
    assert.equal(first.acceptance.test.status, 'failed'); assert.ok(feedback.test.some(c => c.passed === false));
    assert.deepEqual(feedback.failedCandidate, first.acceptance.binding);
    assert.equal(f.record.modelCalls.find(call => call.role === 'coding' && call.attempt === 2).inputSourceHash, first.sourceHash);
    await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'], expectedRecord: f.record });
  });
  for (const action of ['cancel', 'change-source']) test(`fixed candidate ${action} during testing prevents Review dispatch`, async t => {
    const f = await execute(t, 'format-late-http', { maxCalls: 3, maxReviewCalls: 3, beforeDone: async (seen, execution) => {
      const end = Date.now() + 8000;
      while (!seen.httpEntered) { assert.ok(Date.now() < end); await new Promise(r => setTimeout(r, 5)); }
      try {
        if (action === 'cancel') execution.cancel();
        else await writeFile(path.join(execution.snapshot().workspace, 'src/app.mjs'), '// changed outside the fixed candidate\n');
      } finally { seen.releaseHttp(); }
    } });
    assert.notEqual(f.record.status, 'accepted'); assert.equal(f.seen.code, 1); assert.equal(f.seen.review, 0); assert.equal(f.record.totalModelCalls, 1);
  });
  for (const kind of ['length', 'credential', 'unknown', 'receipt-failed', 'local-error']) test(`noneligible native Review failure cannot dispatch any subsequent model: ${kind}`, async t => {
    const f = await execute(t, `native-review-${kind}`, { maxCalls: 3, maxReviewCalls: 3 });
    assert.notEqual(f.record.status, 'accepted'); assert.equal(f.seen.code, 1); assert.equal(f.seen.review, 1); assert.equal(f.record.versions.length, 1);
    assert.equal(f.record.modelCalls.at(-1).reviewRejection, undefined);
    if (kind === 'unknown') { assert.equal(f.record.terminationConfirmed, false); assert.equal(f.record.modelCalls.at(-1).usage.inputTokens, null); }
    else assert.equal(f.record.terminationConfirmed, true);if(kind==='local-error'){assert.equal(f.record.modelCalls.at(-1).dispatched,false);assert.equal(f.record.modelCalls.at(-1).requestState,'not_dispatched');assert.deepEqual(f.record.modelCalls.at(-1).usage,{inputTokens:0,outputTokens:0});assert.equal(f.record.totalModelCalls,1);}
  });
  for (const mode of ['startup-valid', 'startup-invalid-code', 'startup-invalid-path']) test(`startup feedback uses only the controlled code and fixed source location: ${mode}`, async t => {
    const f = await execute(t, mode, { maxCalls: 2, maxReviewCalls: 2 }); assert.equal(f.record.status, 'accepted'); assert.equal(f.seen.code, 2);
    const feedback = JSON.parse(f.seen.feedbacks[1]); assert.equal(f.record.error, null);
    if (mode === 'startup-valid') assert.deepEqual(feedback.startupDiagnostic, { phase: 'startup', code: 'sqlite_transaction_unsupported', sourceLocation: { name: 'src/app.mjs', line: 1 } });
    else { assert.equal(feedback.startupDiagnostic, undefined); assert.equal(JSON.stringify(feedback).includes('untrusted-private-text'), false); assert.equal(JSON.stringify(feedback).includes('../private.mjs'), false); }
    assert.ok(feedback.checks.some(c => c.passed === false));
  });
  test('source replay rejects a prior valid blocking opinion relabeled as a format failure before a later empty Review', async t => {
    const f = await execute(t, 'format-retry', { maxCalls: 3, maxReviewCalls: 3 }), first = f.record.modelCalls.find(c => c.role === 'review'), originalReceipt = await readFile(first.receiptPath), originalReport = await readFile(f.record.reportPath);
    const oldHash = first.receiptHash, oldRejectionHash = first.reviewRejection.receiptHash;
    const forged = JSON.parse(originalReceipt); forged.content = JSON.stringify({ summary: 'A valid blocking result must survive', issues: [{ severity: 'blocking', file: 'src/app.mjs', line: 1, message: 'Real blocking obligation' }], resolutions: [] });
    try {
      const bytes = Buffer.from(JSON.stringify(forged)); await writeFile(first.receiptPath, bytes); first.receiptHash = createHash('sha256').update(bytes).digest('hex'); first.reviewRejection.receiptHash = first.receiptHash; await writeFile(f.record.reportPath, JSON.stringify(f.record));
      await assert.rejects(inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'] }));
    } finally { first.receiptHash = oldHash; first.reviewRejection.receiptHash = oldRejectionHash; await writeFile(first.receiptPath, originalReceipt); await writeFile(f.record.reportPath, originalReport); }
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true); await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'] });
  });
  for (const attack of ['receipt-bytes', 'wire-metadata', 'primary-call', 'line', 'feedback']) test(`same-candidate source proof rejects changed receipt, location or controller metadata: ${attack}`, async t => {
    const f = await execute(t, 'format-retry', { maxCalls: 3, maxReviewCalls: 3 }), first = f.record.modelCalls.find(c => c.role === 'review'), last = f.record.modelCalls.at(-1);
    const originalReport = await readFile(f.record.reportPath), originalReceipt = await readFile(first.receiptPath), saved = structuredClone(f.record);
    try {
      if (attack === 'receipt-bytes') await writeFile(first.receiptPath, Buffer.concat([originalReceipt, Buffer.from(' ')]));
      if (attack === 'wire-metadata') first.reviewWireVersion = 1;
      if (attack === 'primary-call') f.record.versions[0].acceptance.review.primaryCallId = first.id;
      if (attack === 'feedback') last.responseFeedback.field = 'issues[0].line';
      if (attack === 'line') { const receipt = JSON.parse(originalReceipt); receipt.content = JSON.stringify({ summary: 'invalid location', issues: [{ severity: 'blocking', file: 'src/app.mjs', line: 999, message: 'bad line' }], resolutions: [] }); await writeFile(first.receiptPath, JSON.stringify(receipt)); }
      await writeFile(f.record.reportPath, JSON.stringify(f.record));
      await assert.rejects(inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'] }));
    } finally { for (const key of Object.keys(f.record)) delete f.record[key]; Object.assign(f.record, saved); await writeFile(first.receiptPath, originalReceipt); await writeFile(f.record.reportPath, originalReport); }
    await inspectPlannedSource({ rootDir: f.outputDir, reportPath: f.record.reportPath, binding, writablePaths: ['src/app.mjs'] });
  });
  for (const field of ['manifestHash', 'browserPolicyHash', 'reviewPolicyHash']) test(`accepted record cannot carry a different outer ${field}`, async t => {
    const f = await execute(t); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true); const changed = structuredClone(f.record); changed[field] = 'f'.repeat(64);
    assert.equal(isPlannedWebTaskAccepted(changed, f.compiled), false);
  });
  test('accepted record rejects malformed private receipt hashes', async t => {
    const f = await execute(t); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true);
    const malformed = structuredClone(f.record); malformed.modelCalls[0].receiptHash = 'not-a-sha256'; assert.equal(isPlannedWebTaskAccepted(malformed, f.compiled), false);
  });
  test('accepted record rejects a private model receipt belonging to another attempt', async t => {
    const f = await execute(t); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true);
    const foreign = structuredClone(f.record); foreign.modelCalls[0].attemptId = 'foreign-attempt'; assert.equal(isPlannedWebTaskAccepted(foreign, f.compiled), false);
  });
  test('toJSON or accessors cannot hide changes to the original branded record', async t => {
    const f = await execute(t), clean = JSON.parse(JSON.stringify(f.record)); let invoked = 0;
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true);
    f.record.toJSON = () => { invoked++; return clean; }; f.record.budget.maxCalls = 999;
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false); assert.equal(invoked, 0);
    delete f.record.toJSON; f.record.budget.maxCalls = clean.budget.maxCalls;
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true);
    Object.defineProperty(f.record, 'hiddenInput', { enumerable: true, configurable: true, get() { invoked++; return 'never read'; } });
    assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false); assert.equal(invoked, 0);
  });
  test('even the original branded execution object loses acceptance when its contents are modified', async t => {
    const f = await execute(t); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), true);
    const original = f.record.manifestHash; f.record.manifestHash = 'f'.repeat(64); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false); f.record.manifestHash = original;
    const receipt = f.record.modelCalls[0], receiptHash = receipt.receiptHash; receipt.receiptHash = 'not-a-sha256'; assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false); receipt.receiptHash = receiptHash;
    const attempt = receipt.attemptId; receipt.attemptId = 'foreign-attempt'; assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false); receipt.attemptId = attempt;
    assert.equal(isPlannedWebTaskAccepted(JSON.parse(JSON.stringify(f.record)), f.compiled), false, 'parsed storage or a client DTO cannot recreate the private execution result brand');
  });
  test('cancellation during a noncooperative provider retains unknown status and rejects late receipts', async t => {
    let enter, release, finished; const entered = new Promise(resolve => { enter = resolve; }), held = new Promise(resolve => { release = resolve; }), settled = new Promise(resolve => { finished = resolve; });
    const controller = new AbortController(); let lateRejected = false;
    const pending = execute(t, 'normal', { signal: controller.signal, provider: async input => {
      enter(); await held;
      const body = { files: [{ path: 'src/app.mjs', content: 'export async function createApp(){throw new Error("late")}\n' }] };
      try { await input.onReceipt({ model: 'late-synthetic-provider', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 }, content: JSON.stringify(body) }); }
      catch { lateRejected = true; }
      finished(); return body;
    } });
    await entered; controller.abort(); const f = await pending; assert.equal(f.record.status, 'reconciliation_required'); assert.equal(f.record.terminationConfirmed, false);
    const before = await readFile(f.record.reportPath, 'utf8'); release(); await settled; await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(lateRejected, true); assert.equal(await readFile(f.record.reportPath, 'utf8'), before); assert.equal(isPlannedWebTaskAccepted(f.record, f.compiled), false);
  });
  test('the current version gate must be synchronous and diagnostics never become accepted', async t => {
    const f = await execute(t, 'normal', { assertCurrent: async () => true }); assert.notEqual(f.record.status, 'accepted'); assert.equal(f.seen.preflights, 0); assert.equal(f.seen.code, 0);
    const g = await execute(t, 'normal', { providerKind: 'trusted_fixture', reviewerKind: 'diagnostic' }); assert.equal(g.record.status, 'diagnostic_passed'); assert.equal(isPlannedWebTaskAccepted(g.record, g.compiled), false);
  });
}
