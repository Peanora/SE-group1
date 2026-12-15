import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../server.mjs';
import { minimalEnv } from '../lib/runtime/managed-process.mjs';
import { createLocalSqliteRuntime, createMockLlmForRole } from './helpers/studio-fixture.mjs';
import { withBrowserJourney, checkLocalColdStart } from './helpers/native-delivery.mjs';

// The first candidate actually returns 500. Only the selected operator note
// makes the fixture coder repair it. The original HTTP assertions stay frozen.
function failingStatusEndpoint() {
  const mock = withBrowserJourney(createMockLlmForRole(), 'Demo');
  let repaired = false;
  return role => {
    const client = mock(role);
    return { async chat(input) {
      const result = await client.chat(input);
      if (role === 'coding' && JSON.stringify(input.messages).includes('修复状态接口')) repaired = true;
      const file = result.toolCalls?.find(c => c.name === 'write_file' && c.arguments.path === 'src/app.mjs');
      if (file && !repaired) {
        file.arguments.content = file.arguments.content.replace('async handle(){',
          'async handle({ path }){ if(path === "/status") return { status:500, body:"bad" };');
      }
      if (role === 'verification' && result.content?.includes('httpTestCode')) {
        const body = JSON.parse(result.content);
        body.httpTestCode = body.httpTestCode.replaceAll('requestJson("/")', 'requestJson("/status")');
        result.content = JSON.stringify(body);
      }
      return result;
    } };
  };
}

async function startFailedRun(app, base) {
  async function post(route, payload) {
    const res = await fetch(base + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    assert.equal(res.ok, true);
    return res.json();
  }
  const { project } = await post('/api/projects', {
    name: '服务状态看板', filename: 'req.md', content: 'Build a minimal hello page with Demo and status endpoint.',
  });
  const { run } = await post('/api/projects/' + project.id + '/runs', {
    mode: 'model', automaticDelivery: { modelUsageConfirmed: true, engine: 'agentic', requirePrdApproval: false },
  });
  const read = () => app.store.getRun(project.id, run.id).run;
  const deadline = Date.now() + 90000;
  while (read().automaticDelivery.status !== 'failed' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.equal(read().nodeTraces.api_test.testSuite?.failed, 2, read().automaticDelivery.error);
  return { url: base + '/?project=' + project.id, read };
}

test('report in Edge selects two failures, cancels, retries from coding and compares after reload', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'report-ui-'));
  const app = await createApp({
    dataDir, agenticDeliveryDefault: true, agenticLlmForRole: failingStatusEndpoint(),
    agenticUseSandbox: false, agenticStartRuntime: createLocalSqliteRuntime(), agenticRunBrowser: true,
    agenticColdStartCheck: checkLocalColdStart(createLocalSqliteRuntime()), agenticVerifyArchive: true,
    automaticDeliveryReady: { available: true, ready: true }, agenticBudget: { maxCodeAttempts: 1 },
  });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 4 });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { url, read } = await startFailedRun(app, 'http://127.0.0.1:' + app.server.address().port);
  const browser = await chromium.launch({ channel: 'msedge', headless: true, chromiumSandbox: true, env: minimalEnv() });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const report = page.getByTestId('test-report');
  const progress = page.getByRole('navigation', { name: '交付进度' });
  const checkProgress = async () => {
    assert.equal(await progress.count(), 1);
    const rail = await progress.boundingBox();
    const panel = await report.boundingBox();
    assert.ok(rail && panel && rail.y + rail.height <= panel.y, 'the workflow navigation must precede the test report');
    assert.ok(await progress.evaluate(nav => nav.closest('.tf-execution')?.firstElementChild?.contains(nav)),
      'the navigation should be the first block even when a run fails');
  };
  const open = async () => {
    await page.goto(url);
    await page.locator('[data-workspace="verification"]:visible').first().click();
    await report.waitFor({ timeout: 10000 });
    await checkProgress();
  };
  await open();
  const checks = report.getByRole('checkbox');
  await checks.first().waitFor();
  assert.equal(await checks.count(), 2);
  await checks.first().check();
  await checks.last().check();
  const submit = report.getByRole('button', { name: '回退并返工' });
  assert.equal(await submit.isDisabled(), true);
  const target = report.getByLabel('回退到');
  assert.equal(await target.locator('option[value=e2e_test]').count(), 0);
  await target.selectOption('api_test');
  await target.selectOption('coding');
  await report.getByLabel('修改意见').fill('修复状态接口，保留原有断言');
  await submit.click();
  await page.getByRole('alertdialog').getByText('取消', { exact: true }).click();
  assert.equal(read().testReworks, undefined);
  await page.setViewportSize({ width: 390, height: 844 });
  await checkProgress();
  await page.getByTestId('pipeline-node-e2e_test').click();
  assert.equal(await page.getByTestId('pipeline-node-e2e_test').getAttribute('aria-current'), 'step');
  await checkProgress();
  assert.equal(await report.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  assert.equal(await report.getByLabel('修改意见').inputValue(), '修复状态接口，保留原有断言');
  await submit.click();
  const response = page.waitForResponse(r => r.url().endsWith('/control/retry-node'));
  await page.getByTestId('confirm-modal-accept').click();
  assert.equal((await response).status(), 200);
  const fixed = report.getByText('2 已修复', { exact: true });
  await fixed.waitFor({ timeout: 90000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="test-report"]')?.textContent.includes('5 通过'), null, { timeout: 90000 });
  assert.equal(read().automaticDelivery.status, 'completed');
  assert.equal(read().testReworks[0].keys.length, 2);
  assert.equal(read().testReworks[0].before.layers[1].failed, 2);
  assert.equal(read().nodeTraces.api_test.testSuite.passed, 2);
  await page.setViewportSize({ width: 1440, height: 940 });
  await open();
  await fixed.waitFor({ timeout: 10000 });
  assert.equal(await checks.count(), 0);
  assert.equal(await report.locator('[data-change="fixed"]').count(), 2);
  assert.match(await report.textContent(), /修复状态接口/u);
});
