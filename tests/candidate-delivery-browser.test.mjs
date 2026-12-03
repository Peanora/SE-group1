import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { validateLightweightAcceptancePlan } from '../lib/lightweight-acceptance.mjs';
import { createLightweightArchive, lightweightSourceHash } from '../lib/lightweight-candidate.mjs';
import { getWebShellFiles } from '../lib/web-delivery.mjs';
import { createApp } from '../server.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

test('workbench presents candidate stages and routes download while preserving older planning views', { timeout: 50_000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-candidate-browser-'));
  const allowTesting = Promise.withResolvers(), allowDelivery = Promise.withResolvers();
  let app, browser, servedArchive;
  t.after(async () => {
    allowTesting.resolve();
    allowDelivery.resolve();
    await browser?.close();
    await app?.close();
    const relative = path.relative(os.tmpdir(), directory);
    assert.ok(relative.startsWith('tf-candidate-browser-') && path.basename(relative) === relative);
    await rm(directory, { recursive: true, force: true });
  });

  app = await createApp({
    dataDir: directory, teamEnabled: false, stepDelayMs: 0,
    candidateDeliveryEnabled: true, candidateDeliveryExecutable: process.execPath,
    agentEnvironment: { LLM_BASE_URL: 'https://fixture.invalid/v1', LLM_MODEL: 'fixture', LLM_API_KEY: 'fixture-test-secret' },
    candidateDeliveryModelFetch: () => assert.fail('browser fixture must never call a model'),
    candidateDeliveryRun: async ({ outputDir, requirements, input, onState }) => {
      const rootDir = await mkdtemp(path.join(outputDir, 'run-'));
      const filename = path.join(rootDir, 'run.json'), runId = randomUUID();
      const specRevision = hash(requirements);
      const record = { version: 1, pid: process.pid, runId, status: 'running', phase: 'development',
        requirements, specRevision, input, calls: [], attempts: [], events: [], failures: [] };
      await writeFile(filename, JSON.stringify(record));
      onState({ phase: 'development' });
      await allowTesting.promise;
      onState({ phase: 'acceptance' });
      await allowDelivery.promise;
      // This test uses a deterministic delivery record to exercise the workbench, not a generated project's acceptance claim.
      const files = [{ path: 'src/app.mjs', content: 'export function createApp(){return {handle(){return {status:200,body:"fixture"}}}}' }];
      const sourceHash = lightweightSourceHash(files), candidateCommit = 'a'.repeat(40);
      const shellHash = hash(JSON.stringify(await getWebShellFiles()));
      const plan = validateLightweightAcceptancePlan({ requirements: [{ id: 'HOME', criterion: requirements, evidence: ['http'] }],
        http: [{ id: 'home', sessions: [], steps: [{ id: 'open', type: 'request', dependsOn: [], requirementIds: ['HOME'],
          request: { id: 'read', method: 'GET', path: '/', assertions: [{ id: 'notice', op: 'textIncludes', value: 'fixture' }] } }] }],
        browser: [], artifacts: [] });
      const binding = { projectId: runId, runId, taskId: 'lightweight', attemptId: 'first-attempt',
        specRevision, planRevision: plan.planHash, candidateCommit };
      servedArchive = await createLightweightArchive({ files, sourceHash, shellHash, candidateCommit });
      Object.assign(record, { status: 'delivered', phase: 'delivery', plan,
        delivery: { archive: 'delivery.zip', sha256: hash(servedArchive), attemptId: binding.attemptId,
          sourceHash, candidateCommit, requirementHash: specRevision, planHash: plan.planHash },
        attempts: [{ attemptId: binding.attemptId, candidateCommit, sourceHash, shellHash, reviews: [{ candidateCommit, issues: [] }],
          acceptance: { status: 'passed', binding, sourceHash, planHash: plan.planHash, terminationConfirmed: true, pendingGroups: [],
            groups: [{ channel: 'http', report: { checks: [{ id: 'notice', passed: true }] } }] } }],
      });
      await writeFile(path.join(rootDir, 'delivery.zip'), servedArchive);
      await writeFile(filename, JSON.stringify(record));
      return { rootDir, filename, record };
    },
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const health = await (await fetch(origin + '/api/health')).json();
  assert.equal(health.automaticDelivery.ready, true, JSON.stringify(health.automaticDelivery));
  assert.ok(health.automaticDelivery.maxCalls > 0 && health.automaticDelivery.timeoutMs > 0);
  const project = await app.store.create({ name: '候选流程浏览器夹具', source: { filename: 'notice.md', content: '打开首页可查看公告。' } });
  const projects = `/api/projects/${project.id}`;
  const { project: loaded } = await (await fetch(origin + projects)).json();
  assert.ok(loaded.sourceVersion?.revision);
  assert.ok(Number.isSafeInteger(loaded.sourceVersion.generation));
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const errors = [], requested = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => requested.push(new URL(request.url()).pathname));
  await page.goto(`${origin}/?project=${project.id}`);
  await page.locator('#start-automatic').click();
  const dialog = page.locator('#automatic-delivery-dialog');
  assert.match(await dialog.locator('#automatic-budget').textContent(), /本次最多 \d+ 次模型请求.*运行时限/u);
  assert.doesNotMatch(await dialog.textContent(), /阶段清单|规格评审/u);
  assert.equal(await dialog.locator('#automatic-reuse-option').isHidden(), true);
  assert.equal(await page.locator('#confirm-automatic').isDisabled(), true);
  await page.locator('#automatic-consent').check();
  const started = page.waitForResponse(response => response.url() === origin + projects + '/runs' && response.request().method() === 'POST');
  await page.locator('#confirm-automatic').click();
  const response = await started;
  assert.equal(response.status(), 201, await response.text());
  const { run } = await response.json();
  const input = response.request().postDataJSON();
  assert.equal(input.expectedSourceRevision, loaded.sourceVersion.revision);
  assert.equal(input.expectedSourceGeneration, loaded.sourceVersion.generation);
  const steps = page.locator('#delivery-steps [data-delivery-step]');
  await page.locator('#delivery-steps [data-delivery-step=coding][data-state=working]').waitFor();
  assert.deepEqual(await steps.evaluateAll(nodes => nodes.map(node => node.dataset.deliveryStep)), ['source', 'coding', 'testing', 'delivery']);
  assert.equal(await page.locator('#workspace-tab-plan').isHidden(), true);
  assert.equal(await page.locator('#tab-tasks').isHidden(), true);
  assert.equal(await page.locator('#automatic-download').isHidden(), true);
  await page.locator('#stop-automatic').waitFor();
  await page.locator('#delivery-steps [data-delivery-step=coding]').click();
  await page.locator('#workspace-execution').waitFor();
  assert.equal(await page.locator('#delivery-station-tabs').isHidden(), true);
  assert.equal(await page.locator('#delivery-pane-checklist').isHidden(), true);

  allowTesting.resolve();
  await page.locator('#delivery-steps [data-delivery-step=testing][data-state=working]').waitFor();
  allowDelivery.resolve();
  const downloadLink = page.locator('#automatic-download');
  await downloadLink.waitFor();
  assert.equal(await downloadLink.getAttribute('href'), `${projects}/runs/${run.id}/automatic-delivery/download`);
  await page.locator('#delivery-overview-host').getByText('1 / 1 项通过', { exact: true }).waitFor();
  const download = page.waitForEvent('download');
  await downloadLink.click();
  assert.deepEqual(await readFile(await (await download).path()), servedArchive);
  assert.equal(await page.locator('#download-bundle').isHidden(), true);

  await page.setViewportSize({ width: 390, height: 844 });
  const legacyResponse = page.waitForResponse(response => response.url() === origin + projects + '/runs' && response.request().method() === 'POST');
  await page.locator('#start-run').click();
  const legacyReply = await legacyResponse;
  assert.equal(legacyReply.status(), 201, await legacyReply.text());
  const { run: legacy } = await legacyReply.json();
  await page.locator('#run-select').selectOption(legacy.id);
  await page.locator('#delivery-steps [data-delivery-step=spec-approval]').waitFor();
  assert.equal(await page.locator('#workspace-tab-plan').isVisible(), true);
  await page.locator('#run-select').selectOption(run.id);
  await downloadLink.waitFor();
  const executionTab = page.locator('#workspace-tab-execution');
  await executionTab.click();
  await executionTab.press('ArrowLeft');
  assert.equal(await page.locator('#workspace-tab-source').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#workspace-tab-plan').isHidden(), true);
  const candidateRoute = `${projects}/runs/${run.id}/`;

  // Exercise the workflow status projection independently of model output. The preceding assertions
  // already covered the older four-stage run, including its actual download endpoint.
  const candidateCommit = 'b'.repeat(40);
  const workflow = { enabled: true, engine: 'candidate', protocol: 'workflow', status: 'running', stage: 'testing',
    message: '正在运行固定候选的独立测试。', downloadAvailable: false, canRequestStop: false,
    design: { revision: 'c'.repeat(64), summary: '保留首页和公告查询接口。', tasks: [{ id: 'OPEN', title: '展示共享公告' }] },
    attempts: [{ candidateCommit, self: 'passed', tests: 'running', review: null }] };
  await page.route(`${origin}/api/health`, route => route.fulfill({ json: {
    ...health, automaticDelivery: { ...health.automaticDelivery, protocol: 'workflow' },
  } }));
  await page.route(`${origin}${candidateRoute.slice(0, -1)}`, async route => {
    const response = await route.fetch();
    const { run: saved } = await response.json();
    await route.fulfill({ response, json: { run: { ...saved, workflowVersion: 4,
      automaticDelivery: { ...saved.automaticDelivery, protocol: 'workflow' } } } });
  });
  await page.route(`${origin}${candidateRoute}automatic-delivery`, route => route.fulfill({ json: workflow }));
  await page.reload();
  await page.locator('#delivery-steps [data-delivery-step=testing][data-state=working]').waitFor();
  assert.deepEqual(await steps.evaluateAll(nodes => nodes.map(node => node.dataset.deliveryStep)),
    ['source', 'design', 'coding', 'testing', 'review', 'delivery']);
  await page.locator('#delivery-steps [data-delivery-step=review][data-state=idle]').waitFor();
  assert.equal(await downloadLink.isHidden(), true);
  await page.locator('#delivery-steps [data-delivery-step=testing]').click();
  const overview = page.locator('#delivery-overview-host');
  await overview.getByText('展示共享公告', { exact: true }).waitFor();
  await overview.getByText(/自检通过.*测试进行中/u).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  Object.assign(workflow, { stage: 'review', status: 'failed', message: '当前候选存在审查阻塞。',
    reusableCandidate: { runId: run.id, candidateCommit },
    diagnostics: [{ source: 'review', code: 'missing_empty_state', message: '接口返回空公告时需要展示可理解的空状态。', candidateCommit }],
    attempts: [{ candidateCommit, self: 'passed', tests: 'passed', review: 'blocked' }] });
  await page.locator('#delivery-steps [data-delivery-step=review][data-state=failed]').waitFor();
  await page.locator('#workspace-context-note').filter({ hasText: '接口返回空公告时需要展示可理解的空状态。' }).waitFor();
  await overview.getByText(/测试通过.*审查有阻塞/u).waitFor();
  assert.equal(await downloadLink.isHidden(), true);

  // Capture each intent without dispatching a second development run.
  await page.route(`${origin}${projects}/runs`, route => route.fulfill({ status: 409, json: { error: 'Browser fixture only' } }));
  const reuse = dialog.getByRole('checkbox', { name: /从上次候选继续修复/u });
  for (const shouldReuse of [true, false]) {
    await page.locator('#start-automatic').click();
    assert.equal(await reuse.isChecked(), true);
    assert.equal(await dialog.locator('#automatic-reuse-commit').textContent(), candidateCommit.slice(0, 12));
    assert.equal(await dialog.locator('#automatic-reuse-commit').getAttribute('title'), candidateCommit);
    assert.equal(await dialog.locator('#confirm-automatic').isDisabled(), true);
    if (!shouldReuse) await reuse.uncheck();
    await dialog.locator('#automatic-consent').check();
    const post = page.waitForRequest(request => request.url() === `${origin}${projects}/runs` && request.method() === 'POST');
    await dialog.locator('#confirm-automatic').click();
    const body = (await post).postDataJSON();
    assert.equal(body.expectedSourceRevision, loaded.sourceVersion.revision);
    assert.equal(body.expectedSourceGeneration, loaded.sourceVersion.generation);
    assert.deepEqual(body.automaticDelivery, shouldReuse ? { modelUsageConfirmed: true, reuseCandidateRunId: run.id } : { modelUsageConfirmed: true });
  }
  await page.unrouteAll();
  await page.route(origin + '/api/health', route => route.fulfill({ json: {
    ...health, automaticDelivery: {
      available: true, ready: true, specificationMaxCalls: 4, specificationReviewMaxCalls: 24,
      specificationRepairMaxAttempts: 3, engineeringMaxCalls: 5,
    },
  } }));
  await page.route(origin + projects, async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.project.runs.find(saved => saved.id === run.id).createdAt = '2099-01-01T00:00:00.000Z';
    await route.fulfill({ response, json: body });
  });
  await page.goto(`${origin}/?project=${project.id}`);
  await page.waitForFunction(id => document.querySelector('#run-select').value === id, legacy.id);
  await page.locator('#delivery-steps [data-delivery-step=spec-approval]').waitFor();
  assert.deepEqual(await page.locator('#delivery-steps .studio-lane h2').allTextContents(), ['需求与规格', '工程规划', '开发与验收']);
  await page.locator('#run-select').selectOption(run.id);
  await downloadLink.waitFor();
  assert.equal(await downloadLink.getAttribute('href'), `${candidateRoute}automatic-delivery/download`);
  assert.equal(await page.locator('#workspace-tab-plan').isVisible(), true);
  assert.equal(await page.locator('#tab-tasks').isVisible(), true);
  assert.deepEqual(await page.locator('#delivery-steps .studio-lane h2').allTextContents(), ['需求与规格', '开发与验收']);

  assert.deepEqual(requested.filter(url => url.startsWith(candidateRoute)
    && /^(simulations|verification-plans|development-executions|executions)(\/|$)/u.test(url.slice(candidateRoute.length))), []);
  assert.deepEqual(errors, []);
});
