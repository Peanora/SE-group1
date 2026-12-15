import { withBrowserJourney, checkLocalColdStart } from './helpers/native-delivery.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../server.mjs';
import { minimalEnv } from '../lib/runtime/managed-process.mjs';
import { createLocalSqliteRuntime, createMockLlmForRole } from './helpers/studio-fixture.mjs';

async function verifyDesktopWorkbenchFlow(page, startBtn) {
  await startBtn.click();
  await page.locator('#automatic-delivery-dialog').waitFor({ state: 'visible' });
  const agenticOption = page.locator('#automatic-agentic-option');
  await agenticOption.waitFor({ state: 'visible' });
  // Default mode pre-checks Agentic engine and selects full SE workflow template automatically
  assert.equal(await page.locator('#automatic-agentic-engine').isChecked(), true);
  await page.locator('#automatic-workflow-template-field').waitFor({ state: 'visible' });
  assert.match(await page.getByTestId('workflow-suggestion').textContent(), /建议使用(标准|快速)流程/u);
  assert.equal(await page.locator('#automatic-workflow-template').inputValue(), 'standard');
  assert.equal(await page.locator('#automatic-require-prd-approval').isChecked(), true, 'C6: PRD approval must be enabled by default under standard template');
  await page.locator('#automatic-require-prd-approval').uncheck();
  await page.locator('#automatic-prd-gate-warning').waitFor({ state: 'visible' });
  assert.match(await page.locator('#automatic-prd-gate-warning').textContent(), /警告/u);
  assert.match(await page.locator('#automatic-budget').textContent(), /Agentic.*引擎/u);
  await page.locator('#automatic-consent').check();
  await page.locator('#confirm-automatic').click();

  // Wait for live polling to complete and expose download link
  const downloadLink = page.locator('#automatic-download');
  await downloadLink.waitFor({ state: 'visible', timeout: 90_000 });
  const href = await downloadLink.getAttribute('href');
  assert.match(href || '', /\/automatic-delivery\/download$/u);
  assert.match(await page.locator('#run-select').textContent(), /Agentic · 已通过验收/u);

  // Verify the 4-workspace sidebar architecture + top-level workflow config entry
  for (const wsId of ['design', 'orchestration', 'verification', 'delivery', 'workflow']) {
    assert.equal(await page.locator(`[data-workspace="${wsId}"]`).count(), 1, `Missing workspace link ${wsId}`);
  }

  // Unified Full-Lifecycle DAG under 执行与编排 -> 任务编排图 presents all real workflow stages + expanded coding sub-tasks.
  await page.locator('[data-workspace="orchestration"]').click();
  await page.locator('[data-delivery-step="plan"]').click();
  await verifyLifecycleDag(page);
  assert.match(await page.getByTestId('dag-count-meta').textContent(), /主阶段.*开发任务/u);
  const task1 = page.locator('[data-task="TASK-001"]').first();
  await task1.waitFor({ state: 'visible', timeout: 10_000 });
  await page.getByTestId('cpm-summary-bar').waitFor({ state: 'visible' });
  assert.match(await page.getByTestId('cpm-summary-bar').textContent(), /关键路径/u);
  assert.ok(await page.locator('[data-critical="true"]').count() >= 1, 'At least one task should be marked critical');
  assert.ok(await page.locator('[data-task="TASK-002"]').count() >= 1);
  assert.ok(await page.locator('[data-task="TASK-003"]').count() >= 1);
  const beforeBox = await task1.boundingBox();
  assert.ok(beforeBox, 'TASK-001 should have a bounding box');
  await page.mouse.move(beforeBox.x + beforeBox.width / 2, beforeBox.y + 20);
  await page.mouse.down();
  await page.mouse.move(beforeBox.x + beforeBox.width / 2 + 96, beforeBox.y + 64, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const afterBox = await task1.boundingBox();
  assert.ok(afterBox && Math.abs(afterBox.x - beforeBox.x) >= 32, 'Dragging TASK-001 should move the card');
  await page.getByRole('button', { name: '自动整理' }).click();
  await page.waitForTimeout(250);
  // Switch to Gantt Chart view and verify bars render cleanly on desktop and 390px mobile
  await page.getByTestId('dag-tab-gantt').click();
  await page.getByTestId('dag-gantt-view').waitFor({ state: 'visible' });
  assert.ok(await page.locator('[data-gantt-task="TASK-001"]').count() >= 1);
  await page.getByTestId('dag-tab-graph').click();
  await task1.waitFor({ state: 'visible' });
  // Verify stage band collapse/expand and dual-tab inspector (Details + Live Run Logs)
  await page.locator('.dag-band-toggle').first().click();
  await page.waitForTimeout(180);
  assert.ok(await page.locator('[data-task^="COLLAPSED-"]').count() >= 1, 'Collapsing stage should show summary card');
  await page.locator('.dag-expand-link').first().click();
  await page.waitForTimeout(180);
  await task1.click();
  await page.locator('.dag-drawer').waitFor({ state: 'visible' });
  assert.ok(await page.getByTestId('task-test-links').isVisible());
  await page.locator('.dag-drawer-tabs button').nth(1).click();
  await page.locator('.dag-mini-timeline').waitFor({ state: 'visible' });
  // Verify Ctrl+K Command Palette opens cleanly
  await page.locator('#open-command-palette').click();
  await page.locator('.st-palette').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);

  // Verify Homework 1: 需求与设计 -> 设计规格 opens Design Spec view
  await page.locator('[data-workspace="design"]').click();
  await page.locator('[data-delivery-step="spec"]').click();
  await page.locator('.artifact-content').waitFor({ state: 'visible' });
  assert.match(await page.locator('.artifact-content').textContent(), /设计规格：Demo/u);

  // Verify Homework 3: 交付与复盘 -> 交付总览 (1+3 pyramid) & 需求追踪与度量 (RTM/PSP)
  await verifyCoverageFilters(page);
}

async function verifyCoverageFilters(page) {
  await page.locator('[data-workspace="delivery"]').click();
  await page.getByTestId('delivery-summary-card').waitFor({ state: 'visible', timeout: 10_000 });
  await page.getByTestId('unified-gate-table').waitFor({ state: 'visible' });
  await page.getByTestId('context-governance-card').waitFor({ state: 'visible' });
  await page.getByTestId('raw-evidence-drawer').waitFor({ state: 'visible' });

  await page.locator('[data-workspace-view="trace"]').click();
  await page.locator('#studio-trace-host').waitFor({ state: 'visible' });
  assert.match(await page.locator('#studio-trace-host').textContent(), /PM 任务拆解与编排完成|交付完成/u);
  await page.getByTestId('psp-metrics-card').waitFor({ state: 'visible' });
  assert.match(await page.getByTestId('stage-usage').innerText(), /开发自测/u);
  await page.getByTestId('rtm-matrix-table').waitFor({ state: 'visible' });
  await page.getByTestId('se-formal-reports-card').waitFor({ state: 'visible' });

  // Verify the inspector, independent review, online preview, manifest and iteration.
  await page.locator('[data-delivery-step="delivery"]').click();
  await page.getByTestId('whitebox-node-inspector').waitFor({ state: 'visible', timeout: 10_000 });
  const delivery = page.getByTestId('release-evidence');
  await delivery.waitFor({ timeout: 5_000 });
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => {
    const active = document.querySelector('[aria-label="交付进度"] [aria-current="step"]');
    const b = active?.getBoundingClientRect();
    return b && b.left >= 0 && b.right <= window.innerWidth;
  }, null, { timeout: 3000 });
  assert.match(await delivery.textContent(), /\d+\s*\/\s*\d+ 项/u);
  await delivery.getByRole('button', { name: '查看接口测试用例' }).click({ timeout: 4000 });
  assert.equal(await page.locator('[data-workspace="verification"]').getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('.st-mobile-tabs [aria-current="page"]').innerText(), '测试审查');
  assert.equal(await page.locator('.tf-run-head').count(), 0);
  assert.equal(await page.getByTestId('agentic-iterate-section').count(), 0);
  const origin = page.getByRole('group', { name: '测试记录来源' });
  const verification = origin.getByRole('button', { name: '交付包复验' });
  const acceptance = origin.getByRole('button', { name: '独立验收' });
  await verification.waitFor({ timeout: 3000 });
  assert.equal(await verification.getAttribute('aria-pressed'), 'true');
  assert.match(await page.getByTestId('archive-evidence-key').innerText(), /ZIP [a-f0-9]{12}/u);
  assert.equal(await page.getByTestId('test-results').getByText('原始日志').count(), 0);
  await acceptance.click();
  assert.equal(await acceptance.getAttribute('aria-pressed'), 'true');
  assert.ok(await page.getByTestId('test-results').getByText('原始日志').isVisible());
  await verification.click();
  const find = page.getByLabel('搜索测试用例');
  await find.fill('case-that-does-not-exist', { timeout: 4000 });
  await page.getByText('没有匹配的用例').waitFor({ timeout: 4000 });
  await find.clear();
  assert.ok(await page.getByTestId('test-results').locator('.tf-samples > li').count() > 0);
  const firstCase = page.getByTestId('test-results').locator('.tf-samples > li').first();
  await firstCase.locator('summary').click();
  assert.ok(await firstCase.locator('.tf-case-info').isVisible());
  assert.match(await firstCase.innerText(), /验证通过/u);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  await page.getByTestId('pipeline-node-release').click();
  assert.equal(await page.locator('[data-delivery-step="delivery"]').getAttribute('aria-current'), 'page');
  await page.setViewportSize(viewport);
  assert.equal(await page.getByTestId('retry-node-open').count(), 0);
  await page.locator('[data-workspace="design"]').click();
  await page.locator('[data-delivery-step="meeting"]').click({ timeout: 5_000 });
  await page.getByTestId('meeting-room').waitFor({ timeout: 5_000 });
  await page.getByTestId('pipeline-node-meeting').click();
  await page.getByTestId('inspector-tab-context').click();
  await page.getByTestId('inspector-context-pane').waitFor({ state: 'visible', timeout: 5_000 });
  assert.match(await page.getByTestId('inspector-context-pane').textContent(), /实际调用的提示词/u);
  const history = page.getByLabel('选择模型调用');
  assert.ok(await history.locator('option').count() > 1);
  await history.selectOption('1');
  await page.getByText(/已读取本次 System 和 User 全文/u).waitFor({ timeout: 5000 });
  await history.selectOption('0');
  assert.match(await page.getByTestId('inspector-context-pane').textContent(), /上游输入/u);
  await page.getByTestId('pipeline-node-design_review').click();
  await page.getByTestId('inspector-artifacts-pane').waitFor({ state: 'visible', timeout: 5_000 });
  assert.match(await page.getByTestId('inspector-artifacts-pane').textContent(), /design-review-report\.md/u);
  // The same exit criteria appear as outgoing and incoming handoffs.
  for (const id of ['design_review', 'coding']) {
    if (id === 'coding') await page.getByTestId('pipeline-node-coding').click();
    await page.getByTestId('inspector-tab-context').click();
    const panel = page.getByTestId('inspector-context-pane');
    await panel.locator('summary', { hasText: '限制条件' }).click({ timeout: 4000 });
    await panel.getByText('核心用例全部通过', { exact: true }).waitFor({ timeout: 3000 });
    assert.doesNotMatch(await panel.innerText(), /\[object Object\]/u);
  }
  await page.getByTestId('pipeline-node-api_test').click();
  await page.getByTestId('inspector-evidence-pane').waitFor({ state: 'visible', timeout: 5_000 });
  for (const [id, label] of [['api_test', /HTTP/u], ['e2e_test', /Playwright|浏览器/u]]) {
    await page.getByTestId('pipeline-node-' + id).click();
    const tests = page.getByTestId('test-results');
    assert.match(await tests.textContent({ timeout: 5000 }), label);
    await tests.getByText('测试脚本').click();
    assert.match(await page.getByLabel('选择节点文件').inputValue(), /test|spec/iu);
    await page.getByTestId('inspector-tab-evidence').click();
    await tests.getByText('原始日志').click();
    assert.match(await page.getByLabel('选择节点文件').inputValue(), /log|result/iu);
  }
  await page.getByTestId('pipeline-node-review').click();
  await page.getByTestId('inspector-evidence-pane').waitFor({ state: 'visible', timeout: 5_000 });
  assert.match(await page.getByTestId('inspector-evidence-pane').textContent(), /单 Agent 独立审查/u);
  assert.equal(await page.getByTestId('inspector-evidence-pane').locator('.st-ni-seat-card').count(), 1);
  await page.getByTestId('review-metrics-strip').waitFor({ state: 'visible', timeout: 5_000 });
  assert.match(await page.getByTestId('review-metrics-strip').textContent(), /缺陷密度 DD/u);

  await page.getByText('查看审查报告').click();
  assert.match(await page.getByLabel('选择节点文件').inputValue(), /review.*\.md$/u);
  await page.locator('[data-workspace="delivery"]').click();
  await page.getByTestId('agentic-preview-start').waitFor({ state: 'visible', timeout: 10_000 });
  await page.getByTestId('agentic-preview-start').click();
  await page.getByTestId('agentic-preview-banner').waitFor({ state: 'visible', timeout: 10_000 });
  await page.getByTestId('agentic-preview-stop').click();
  await page.getByTestId('agentic-preview-start').waitFor({ state: 'visible', timeout: 10_000 });

  await page.getByTestId('delivery-load-manifest').click();
  await page.locator('[data-archive-file="src/app.mjs"]').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('[data-archive-file="src/app.mjs"]').click();
  await page.getByTestId('delivery-file-viewer').locator('pre.st-file-code').waitFor({ state: 'visible', timeout: 10_000 });
  assert.match(await page.getByTestId('delivery-file-viewer').textContent(), /createApp/u);

  await page.getByTestId('agentic-iterate-section').waitFor({ state: 'visible' });

  await page.locator('[data-workspace-view="trace"]').click();
  const trace = page.getByTestId('rtm-matrix-card');
  await trace.waitFor({ state: 'visible' });
  assert.match(await trace.textContent(), /功能验证\s*\d+\s*\/\s*\d+/u);
  assert.match(await page.getByTestId('psp-metrics-card').textContent(), /各节点最近一次记录/u);
  const fullCount = await trace.locator('tbody tr').count();
  assert.ok(fullCount > 0);
  const unresolved = trace.getByRole('button', { name: /待核对/u });
  await unresolved.click();
  assert.equal(await trace.locator('tbody tr .st-st-passed').count(), 0);
  await trace.getByRole('button', { name: /全部/u }).click();
  assert.equal(await trace.locator('tbody tr').count(), fullCount);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
}

async function verifyLifecycleDag(page) {
  const openDag = async () => {
    await page.locator('[data-workspace="orchestration"]').click();
    await page.locator('[data-delivery-step="plan"]').click();
  };
  const canvas = page.getByTestId('lifecycle-dag-canvas');
  await canvas.waitFor({ state: 'visible', timeout: 10_000 });
  const stageSteps = await canvas.locator('[data-flow-step]').evaluateAll(nodes => nodes.map(n => n.dataset.flowStep));
  for (const id of ['intake', 'meeting', 'prd', 'spec', 'planning', 'design_review', 'api_test', 'e2e_test', 'review', 'release']) {
    assert.ok(stageSteps.includes(id), `Unified DAG missing stage node ${id}`);
  }
  assert.equal(await canvas.locator('[data-seat]').count(), 3);
  await canvas.locator('[data-flow-step="prd"]').click();
  await page.getByTestId('dag-open-stage-detail').click();
  const prd = page.getByTestId('requirements-baseline');
  assert.match(await prd.innerText(), /功能需求/u);
  assert.match(await prd.innerText(), /验收标准/u);
  assert.match(await prd.locator('a[download="prd.md"]').getAttribute('href'), /artifacts\/prd\.md/u);
  await page.getByTestId('derive-design').click();
  const generated = page.getByTestId('derived-design');
  assert.match(await generated.innerText(), /与本轮归档的逻辑设计一致/u);
  const details = generated.locator('details.tf-fold');
  if (!await details.evaluate(node => node.open)) await details.locator('summary').click();
  assert.match(await generated.innerText(), /MOD-PRD-/u);
  assert.ok(await generated.getByRole('button', { name: 'JSON' }).isVisible());
  await page.getByTestId('derive-design').click();
  await prd.getByRole('button', { name: '查看设计规格' }).click();
  assert.match(await page.getByTestId('inspector-artifacts-pane').textContent(), /设计规格/u);
  await openDag();
  await canvas.waitFor({ state: 'visible', timeout: 10_000 });
  await canvas.locator('[data-task="TASK-001"]').waitFor({ state: 'visible', timeout: 5_000 });
  // Toggle collapse/expand coding sub-tasks inside the unified DAG
  await page.getByTestId('toggle-coding-tasks').click();
  await canvas.locator('[data-flow-step="coding"]').waitFor({ state: 'visible', timeout: 5_000 });
  await page.getByTestId('toggle-coding-tasks').click();
  await canvas.locator('[data-task="TASK-001"]').waitFor({ state: 'visible', timeout: 5_000 });
  for (const [id, label] of [['api_test', /HTTP/u], ['e2e_test', /Playwright/u], ['review', /审查结论/u], ['release', /交付凭据/u]]) {
    await canvas.locator('[data-flow-step="' + id + '"]').click();
    await page.getByTestId('dag-open-stage-detail').click();
    assert.match(await page.getByTestId('whitebox-node-inspector').innerText(), label);
    await openDag();
    await canvas.waitFor({ state: 'visible', timeout: 10_000 });
  }
  assert.equal(await canvas.locator('[data-return-path]').count(), 0);
}

test('workbench UI supports starting, observing, and downloading an Agentic delivery run on Desktop (1440px) and Narrow (390px) Edge', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-wb-browser-'));
  const mock = createMockLlmForRole();
  const withCriteria = role => {
    const client = mock(role);
    return { async chat(input) {
      const result = await client.chat(input);
      if (input.purpose !== 'design_review_gate') return result;
      const parsed = JSON.parse(result.content);
      const testPlan = { ...(parsed.testPlan || {}), exitCriteria: [{ key: 'p0_verified', criterion: '核心用例全部通过' }] };
      return { ...result, content: JSON.stringify({ ...parsed, testPlan }) };
    } };
  };
  const app = await createApp({
    dataDir,
    agenticDeliveryDefault: true,
    agenticLlmForRole: withBrowserJourney(withCriteria, 'Demo'),
    agenticUseSandbox: false,
    agenticStartRuntime: createLocalSqliteRuntime(),
    agenticRunBrowser: true,
    agenticColdStartCheck: checkLocalColdStart(createLocalSqliteRuntime()),
    agenticVerifyArchive: true,
    automaticDeliveryReady: { available: true, ready: true },
  });
  let browser = null;

  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const created = await (await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Agentic UI Demo', filename: 'req.md', content: 'Build a minimal hello page.' }),
    })).json();
    const projectId = created.project.id;

    browser = await chromium.launch({
      channel: 'msedge',
      headless: true,
      chromiumSandbox: true,
      env: minimalEnv(),
    });

    for (const viewport of [{ name: 'desktop', width: 1440, height: 900 }, { name: 'narrow', width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, locale: 'zh-CN' });
      const page = await context.newPage();
      const pageErrors = [];
      const consoleErrors = [];
      page.on('pageerror', err => pageErrors.push(String(err?.message || err)));
      page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

      await page.goto(`${baseUrl}/?project=${encodeURIComponent(projectId)}`, { waitUntil: 'networkidle' });

      // Wait until start-automatic is visible; on narrow viewport ensure no horizontal overflow first
      const startBtn = page.locator('#start-automatic');
      await startBtn.waitFor({ state: 'visible' });

      if (viewport.name === 'desktop') {
        await verifyDesktopWorkbenchFlow(page, startBtn);
      } else {
        // On narrow 390px viewport, verify 4 single-row workspace tabs, DAG, Gantt & trace render cleanly without overflow
        const downloadLink = page.locator('#automatic-download');
        await downloadLink.waitFor({ state: 'visible', timeout: 10_000 });
        assert.equal(await page.locator('.st-mobile-tabs button').count(), 4);
        await page.locator('[data-mobile-workspace="orchestration"]').click();
        await page.locator('[data-delivery-step="plan"]').click();
        await page.getByTestId('lifecycle-dag-canvas').waitFor({ state: 'visible', timeout: 10_000 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        await page.locator('[data-flow-step="prd"]').click();
        await page.getByTestId('dag-open-stage-detail').click();
        assert.ok(await page.getByTestId('requirements-baseline').isVisible());
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        await page.locator('[data-mobile-workspace="orchestration"]').click();
        await page.locator('[data-delivery-step="plan"]').click();
        await page.getByTestId('dag-tab-gantt').click();
        await page.getByTestId('dag-gantt-view').waitFor({ state: 'visible', timeout: 10_000 });
        await page.locator('[data-mobile-workspace="delivery"]').click();
        await page.locator('[data-workspace-view="trace"]').click();
        const historyTab = page.locator('.st-mobile-tabs [aria-current="page"]');
        await page.getByTestId('rtm-matrix-card').waitFor({ state: 'visible' });
        assert.equal(await historyTab.count(), 1);
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.setViewportSize({ width: 375, height: 812 });
        await page.waitForFunction(() => {
          const item = document.querySelector('.st-mobile-tabs [aria-current="page"]')?.getBoundingClientRect();
          return item && item.width > 0 && item.left >= 0 && item.right <= innerWidth + 1;
        }, null, { timeout: 5000 });
      }

      const dims = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      assert.ok(dims.scrollWidth <= dims.innerWidth + 1, `${viewport.name} horizontal overflow: ${dims.scrollWidth} > ${dims.innerWidth}`);
      assert.deepEqual(pageErrors, [], `${viewport.name} pageErrors: ${pageErrors.join('; ')}`);
      assert.deepEqual(consoleErrors, [], `${viewport.name} consoleErrors: ${consoleErrors.join('; ')}`);
      await context.close();
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('workbench UI supports PRD human-in-the-loop approval gate (revise + approve) on Desktop and Narrow Edge', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-wb-prd-gate-'));
  const app = await createApp({
    dataDir,
    agenticDeliveryDefault: true,
    agenticLlmForRole: withBrowserJourney(createMockLlmForRole(), 'Demo'),
    agenticUseSandbox: false,
    agenticStartRuntime: createLocalSqliteRuntime(),
    agenticRunBrowser: true,
    agenticColdStartCheck: checkLocalColdStart(createLocalSqliteRuntime()),
    agenticVerifyArchive: true,
    automaticDeliveryReady: { available: true, ready: true },
  });
  let browser = null;

  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const created = await (await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'PRD Gate UI Demo', filename: 'req.md', content: 'Build a minimal hello page with clear user personas.' }),
    })).json();
    const projectId = created.project.id;

    browser = await chromium.launch({
      channel: 'msedge',
      headless: true,
      chromiumSandbox: true,
      env: minimalEnv(),
    });

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', err => pageErrors.push(String(err?.message || err)));
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

    await page.goto(`${baseUrl}/?project=${encodeURIComponent(projectId)}`, { waitUntil: 'networkidle' });
    await page.locator('#start-automatic').click();
    await page.locator('#automatic-delivery-dialog').waitFor({ state: 'visible' });
    await page.locator('#automatic-require-prd-approval').check();
    await page.locator('#automatic-consent').check();
    await page.locator('#confirm-automatic').click();

    // On arrival the user can inspect the actual PRD, discussion and original records.
    const gate = page.getByTestId('prd-approval-gate');
    await gate.waitFor({ state: 'visible', timeout: 90_000 });
    assert.match(await gate.textContent(), /第 1 轮/u);
    assert.match(await page.getByTestId('inspector-artifacts-pane').textContent(), /NABCD/u);

    const full = page.getByTestId('inspector-artifacts-pane');
    await full.locator('summary').first().click({ timeout: 3000 });
    assert.match(await full.locator('article').innerText({ timeout: 3000 }), /NABCD/u);
    const room = page.getByTestId('meeting-room');
    assert.equal(await room.locator('.tf-seat').count(), 3);
    const people = room.getByRole('navigation', { name: '会议导览' }).getByRole('button', { name: /查看.*提案/u });
    assert.equal(await people.count(), 3);
    await people.nth(1).click({ timeout: 3000 });
    assert.equal(await room.locator('.tf-seat').nth(1).evaluate(node => node.open), true);
    assert.match(await room.locator('.tf-seat').nth(1).innerText(), /架构师|产品经理|测试负责人/u);
    await room.getByRole('button', { name: /回到会议结论/u }).click({ timeout: 3000 });
    assert.ok(await room.getByText('会议结论', { exact: true }).isVisible());
    await page.getByTestId('prd-approval-feedback').fill('待确认的文字');
    assert.equal(await page.getByTestId('pipeline-node-prd').count(), 0, 'Pseudo-step prd should not inflate the 10-step bar');
    await page.getByTestId('pipeline-prd-baseline').click({ timeout: 3000 });
    assert.match(await page.getByTestId('requirements-baseline').innerText(), /待确认/u);
    await page.getByTestId('pipeline-node-meeting').click();
    assert.equal(await page.getByTestId('prd-approval-feedback').inputValue(), '待确认的文字');
    await page.getByTestId('pipeline-node-api_test').click();
    assert.equal(await page.locator('[data-workspace="verification"]').getAttribute('aria-current'), 'page');
    await page.locator('[data-workspace="design"]').click();
    assert.equal(await page.getByTestId('prd-approval-feedback').inputValue(), '待确认的文字');
    await page.getByText('完整需求文档（PRD）').click();
    assert.equal(await page.getByLabel('选择节点文件').inputValue(), 'prd.md');
    await page.getByTestId('inspector-tab-discussion').click();
    assert.equal(await page.getByTestId('prd-approval-feedback').inputValue(), '待确认的文字');
    await page.getByTestId('prd-approval-feedback').fill('');

    // Submitting revise without feedback shows inline validation error
    await page.getByTestId('prd-revise-btn').click();
    await page.getByTestId('prd-approval-error').waitFor({ state: 'visible' });

    // Submit valid revision feedback and wait for round 2 pause
    await page.getByTestId('prd-approval-feedback').fill('请补充典型用户痛点并把核心接口标为 P0');
    await page.getByTestId('prd-revise-btn').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="prd-approval-gate"]')?.textContent?.includes('第 2 轮'),
      null,
      { timeout: 90_000 },
    );
    assert.match(await gate.textContent(), /已修订 1 \/ 3 轮/u);

    // Also check narrow 390px layout while paused at PRD gate has zero horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await page.getByRole('button', { name: '去确认' }).click({ timeout: 3000 });
    const decisionBounds = await page.getByTestId('prd-approve-btn').boundingBox();
    assert.ok(decisionBounds.y > 0 && decisionBounds.y + decisionBounds.height < 844);
    const narrowDims = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(narrowDims.scrollWidth <= narrowDims.innerWidth + 1, `narrow PRD gate overflow: ${narrowDims.scrollWidth} > ${narrowDims.innerWidth}`);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Approve PRD and verify full pipeline runs to completion
    await page.getByTestId('prd-approval-feedback').fill('核对通过，准予进入设计规格');
    await page.getByTestId('prd-approve-btn').click();
    await page.locator('#automatic-download').waitFor({ state: 'visible', timeout: 90_000 });

    await page.getByTestId('pipeline-node-meeting').click();
    await page.getByTestId('prd-approved-badge').waitFor({ state: 'visible', timeout: 5_000 });
    assert.match(await page.getByTestId('prd-approved-badge').textContent(), /第 2 轮/u);

    assert.deepEqual(pageErrors, [], `pageErrors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `consoleErrors: ${consoleErrors.join('; ')}`);
    await context.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
