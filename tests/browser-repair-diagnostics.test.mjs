import test from 'node:test';
import assert from 'node:assert/strict';
import { scopedStartupRouteHint } from '../lib/browser-repair-diagnostics.mjs';
import { browserScenarioChecks } from '../lib/browser-scenario-contract.mjs';
import { graphFailureDiagnosis, verifiedBrowserFailureCheckIds } from '../lib/planned-execution-service.mjs';

function scenario() {
  const taskId = 'board';
  const requirements = ['R1'];
  const steps = [
    { id: 'home', session: 'owner', requirementIds: requirements, op: 'goto', path: '/' },
    { id: 'empty', session: 'owner', requirementIds: requirements, op: 'visible', testId: 'empty-state', value: true },
    { id: 'title', session: 'owner', requirementIds: requirements, op: 'fill', testId: 'title', value: 'one task' },
  ];
  const writablePaths = ['public/index.html', 'public/app.js', 'src/routes.mjs'];
  const tasks = [{ id: taskId, writePaths: writablePaths }, {
    id: 'preferences', writePaths: ['src/settings.mjs'], dependsOn: [taskId],
    requirementIds: ['R2'], outputs: ['GET /api/preferences 返回主题和字号设置'],
  }, {
    id: 'stats', writePaths: ['src/stats.mjs'], dependsOn: ['preferences'],
    requirementIds: ['R3'], outputs: ['GET /api/stats 返回任务数量'],
  }];
  const browser = { version: 1, sessions: ['owner'], steps };
  const manifest = { browser, manifestHash: 'a'.repeat(64) };
  const parentDefinition = { taskScopes: [{ taskId, browserStepIds: ['title'], httpStepIds: [] }] };
  const engineeringContract = { routes: [
    { method: 'GET', path: '/api/preferences', response: '200 JSON', requirementIds: ['R2'] },
    { method: 'GET', path: '/api/stats', response: '200 JSON', requirementIds: ['R3'] },
  ] };
  const files = [
    { path: 'public/index.html', content: '<script src="/app.js"></script>' },
    { path: 'public/app.js', content: [
      'function requestJson(method, path) { return fetch(path, { method }).then(r => r.json()); }',
      'requestJson("GET", "/api/preferences").then(() => fetch("/api/tasks"));',
      'fetch("/api/stats");',
    ].join('\n') },
  ];
  const observation = { operation: 'visible', testId: 'empty-state', expected: true, observed: { count: 1, visible: false },
    currentGuardSatisfied: false, guardFailures: { console_error: 1 } };
  return { taskId, step: steps[1], observation, manifest, parentDefinition, tasks, engineeringContract, files, writablePaths };
}

function storedFailure(input) {
  const { taskId, manifest, writablePaths, observation } = input;
  const binding = { projectId: 'project', runId: 'run', taskId, attemptId: 'attempt', specRevision: 'b'.repeat(64),
    planRevision: 'c'.repeat(64), candidateCommit: 'd'.repeat(40), sourceHash: 'e'.repeat(64), manifestHash: manifest.manifestHash,
    browserPolicyHash: 'f'.repeat(64), reviewPolicyHash: 'a'.repeat(64) };
  const checks = browserScenarioChecks(manifest.browser).map(rule => {
    if (rule.id.endsWith('-empty')) return { ...rule, passed: false, actual: JSON.stringify(observation) };
    if (rule.id.endsWith('-title') || rule.id.endsWith('-GUARD')) return { ...rule, passed: false, actual: '未执行，未获得通过结论' };
    return { ...rule, passed: true, actual: true };
  });
  const stopped = { status: 'stopped', exitCode: 0, terminationConfirmed: true, stopAcknowledged: true, sourceUnchanged: true };
  const browser = { ...binding, binding, checks, status: 'failed', terminationConfirmed: true, browser: { closed: true, version: 'Edge' },
    processes: [{ ...stopped, kind: 'browser' }, { ...stopped, kind: 'runtime' }, { ...stopped, kind: 'runtime' }] };
  return { ...binding, writablePaths, status: 'failed', errorCode: 'retry_exhausted',
    versions: [{ commit: binding.candidateCommit, sourceHash: binding.sourceHash, acceptance: { browser } }] };
}

test('reports exact literal route locations and unique subsequent owners for a startup failure', () => {
  const input = scenario();
  const hint = scopedStartupRouteHint(input);
  assert.match(hint, /public\/app\.js:2 读取 GET \/api\/preferences（归属 preferences）/u);
  assert.match(hint, /public\/app\.js:3 读取 GET \/api\/stats（归属 stats）/u);
  assert.doesNotMatch(hint, /\/api\/tasks/u);
  assert.match(hint, /批准的验收断言/u);
});

test('does not infer startup route failure after an interaction or from an ambiguous or non-owned route', () => {
  const input = scenario();
  const browser = input.manifest.browser;
  input.manifest = { ...input.manifest, browser: { ...browser, steps: [browser.steps[0], browser.steps[2], browser.steps[1]] } };
  assert.equal(scopedStartupRouteHint(input), '');
  input.manifest.browser = browser;
  const [board, preferences, stats] = input.tasks;
  assert.equal(scopedStartupRouteHint({ ...input, tasks: [board, preferences, stats, { ...preferences, id: 'duplicate' }, { ...stats, id: 'duplicate-stats' }] }), '');
  const script = '/* fetch("/api/preferences"); */\nfetch("/api/stats", { method: "POST" });';
  assert.equal(scopedStartupRouteHint({ ...input, files: [input.files[0], { ...input.files[1], content: script }] }), '');
  const clickHandler = 'document.querySelector("button").addEventListener("click", () => fetch("/api/preferences"));';
  assert.equal(scopedStartupRouteHint({ ...input, files: [input.files[0], { ...input.files[1], content: clickHandler }] }), '');
  assert.equal(scopedStartupRouteHint({ ...input, writablePaths: ['public/index.html'] }), '');
});

test('retains authentic compiled-prefix check IDs and diagnosis after coding responses exhaust the retry', async () => {
  const input = scenario(), record = storedFailure(input);
  assert.deepEqual(verifiedBrowserFailureCheckIds(record, input.manifest), ['BROWSER-DESKTOP-empty', 'BROWSER-MOBILE-empty']);
  const diagnose = candidate => graphFailureDiagnosis(candidate, input.manifest.browser, async () => input.files, () => input.manifest,
    input.engineeringContract, { parentDefinition: input.parentDefinition, tasks: input.tasks });
  assert.match(await diagnose(record), /public\/app\.js:2.*GET \/api\/preferences/u);
  const changed = structuredClone(record); changed.versions[0].acceptance.browser.binding.sourceHash = '0'.repeat(64);
  assert.deepEqual(verifiedBrowserFailureCheckIds(changed, input.manifest), []);
  assert.doesNotMatch(await diagnose(changed), /public\/app\.js:/u);
  const mismatched = structuredClone(record);
  mismatched.versions[0].acceptance.browser.checks.find(check => check.id === 'BROWSER-DESKTOP-empty').expected = false;
  assert.deepEqual(verifiedBrowserFailureCheckIds(mismatched, input.manifest), ['BROWSER-MOBILE-empty']);
});
