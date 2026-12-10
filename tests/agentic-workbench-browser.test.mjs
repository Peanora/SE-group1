import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { createApp } from '../server.mjs';
import { minimalEnv } from '../lib/runtime/managed-process.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

function createLocalSqliteRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const dbPath = path.join(tmpDir, 'app.sqlite');
    const app = await mod.createApp({ databasePath: dbPath });
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[key.toLowerCase()] = value;
      }
      const out = await app.handle({ method: req.method, path: req.url, headers, body });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}`,
      pid: process.pid,
      async stop() {
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

function createMockLlmForRole() {
  const httpScript = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("homepage returns 200", async () => {',
    '  const r = await requestJson("/");',
    '  assert.equal(r.status, 200);',
    '});',
  ].join('\n');
  const browserScript = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { openPage } from "./harness.mjs";',
    'test("desktop and mobile render", async () => {',
    '  const d = await openPage({ viewport: "desktop" }); assert.ok(d);',
    '  const m = await openPage({ viewport: "mobile" }); assert.ok(m);',
    '});',
  ].join('\n');

  return role => ({
    async chat({ purpose }) {
      const receipt = { role, purpose, model: 'mock-wb', finishReason: 'stop', inputTokens: 80, outputTokens: 40, usageKnown: true, durationMs: 5, error: null };
      if (role === 'spec') {
        return { content: JSON.stringify({ title: 'Demo', summary: 'Demo app', persistenceRequired: false, features: ['Home page', 'Health API'], dataModel: [], apiRoutes: ['GET /'], uiFlows: ['Open'], edgeCases: [] }), toolCalls: [], finishReason: 'stop', receipt };
      }
      if (role === 'engineering') {
        return {
          content: JSON.stringify({
            architecture: { overview: 'Demo modular web app', layers: [{ name: '应用层', responsibility: 'HTTP & UI', files: ['src/app.mjs'] }], dataFlow: 'Browser -> App', persistence: 'Stateless', verificationStrategy: 'HTTP + Edge' },
            tasks: [
              { id: 'TASK-001', title: '基础页面路由', description: 'Implement homepage', phase: '接口层', owner: '后端工程师', dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['首页返回 200'], writePaths: ['src/app.mjs'] },
              { id: 'TASK-002', title: '状态展示组件', description: 'Render main content', phase: '前端层', owner: '前端工程师', dependsOn: ['TASK-001'], requirementIds: ['REQ-002'], acceptance: ['打开页面显示状态组件，无控制台错误'], writePaths: ['src/app.mjs'] },
              { id: 'TASK-003', title: '集成验收检查', description: 'Verify homepage & UI', phase: '集成层', owner: '测试工程师', dependsOn: ['TASK-002'], requirementIds: ['REQ-001', 'REQ-002'], acceptance: ['断言首页状态组件在窄屏下可见'], writePaths: ['tests/app.test.mjs'] },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'coding') {
        const appSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>Demo</main>" }; }, close(){} }; }';
        return {
          content: '',
          toolCalls: [
            { id: 'c1', name: 'write_file', arguments: { path: 'src/app.mjs', content: appSource }, argumentsText: '{}', parseError: null },
            { id: 'c2', name: 'finish', arguments: { summary: 'Done', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', appSource, 1) }, argumentsText: '{}', parseError: null },
          ],
          finishReason: 'tool_calls',
          receipt,
        };
      }
      if (role === 'verification') {
        return { content: JSON.stringify({ coverageSummary: 'home', httpTestCode: httpScript, browserTestCode: browserScript }), toolCalls: [], finishReason: 'stop', receipt };
      }
      return { content: JSON.stringify({ verdict: 'pass', summary: 'All passed.', checklist: buildValidReviewChecklist(), issues: [] }), toolCalls: [], finishReason: 'stop', receipt };
    },
  });
}

async function verifyDesktopWorkbenchFlow(page, startBtn) {
  await startBtn.click();
  await page.locator('#automatic-delivery-dialog').waitFor({ state: 'visible' });
  const agenticOption = page.locator('#automatic-agentic-option');
  await agenticOption.waitFor({ state: 'visible' });
  // Default mode pre-checks Agentic engine and selects full SE workflow template automatically
  assert.equal(await page.locator('#automatic-agentic-engine').isChecked(), true);
  await page.locator('#automatic-workflow-template-field').waitFor({ state: 'visible' });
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
  await downloadLink.waitFor({ state: 'visible', timeout: 15_000 });
  const href = await downloadLink.getAttribute('href');
  assert.match(href || '', /\/automatic-delivery\/download$/u);
  assert.match(await page.locator('#run-select').textContent(), /Agentic · 已通过验收/u);

  // Verify the compact 6-step inline workflow stepper renders cleanly in the 52px header
  for (const stepId of ['source', 'spec', 'plan', 'coding', 'testing', 'delivery']) {
    assert.equal(await page.locator(`[data-delivery-step="${stepId}"]`).count(), 1, `Missing workflow step ${stepId}`);
  }

  // Verify Homework 2: clicking 编排 opens the draggable PM Task DAG, dragging moves nodes, clicking opens the drawer
  await page.locator('[data-delivery-step="plan"]').click();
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
  await page.locator('.dag-drawer-tabs button').nth(1).click();
  await page.locator('.dag-mini-timeline').waitFor({ state: 'visible' });
  // Verify Ctrl+K Command Palette opens cleanly
  await page.locator('#open-command-palette').click();
  await page.locator('.st-palette').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);

  // Verify Homework 1: clicking 规格 opens the Requirements & Design Spec split view
  await page.locator('[data-delivery-step="spec"]').click();
  await page.locator('.artifact-content').waitFor({ state: 'visible' });
  assert.match(await page.locator('.artifact-content').textContent(), /设计规格：Demo/u);

  // Verify Homework 3: Observability & Retrospective Trace panel renders RTM Matrix, PSP Metrics, Formal Reports & Timeline
  await page.locator('[data-workspace-view="trace"]').click();
  await page.locator('#studio-trace-host').waitFor({ state: 'visible' });
  assert.match(await page.locator('#studio-trace-host').textContent(), /PM 任务拆解与编排完成|交付完成/u);
  await page.getByTestId('psp-metrics-card').waitFor({ state: 'visible' });
  await page.getByTestId('rtm-matrix-table').waitFor({ state: 'visible' });
  await page.getByTestId('se-formal-reports-card').waitFor({ state: 'visible' });

  // Verify Delivery Station: 9-Node White-Box Inspector (Meeting, API Test, E2E, 3-Agent Review + Report), Online Preview, Manifest & Iterate
  await page.locator('[data-delivery-step="delivery"]').click();
  await page.getByTestId('whitebox-node-inspector').waitFor({ state: 'visible', timeout: 10_000 });
  await page.getByTestId('pipeline-node-meeting').click();
  await page.getByTestId('inspector-tab-context').click();
  await page.getByTestId('inspector-context-pane').waitFor({ state: 'visible', timeout: 5_000 });
  await page.getByTestId('pipeline-node-design_review').click();
  await page.getByTestId('inspector-artifacts-pane').waitFor({ state: 'visible', timeout: 5_000 });
  assert.match(await page.getByTestId('inspector-artifacts-pane').textContent(), /design-review-report\.md/u);
  await page.getByTestId('pipeline-node-api_test').click();
  await page.getByTestId('inspector-evidence-pane').waitFor({ state: 'visible', timeout: 5_000 });
  await page.getByTestId('pipeline-node-review').click();
  await page.getByTestId('inspector-evidence-pane').waitFor({ state: 'visible', timeout: 5_000 });
  assert.match(await page.getByTestId('inspector-evidence-pane').textContent(), /三席独立多 Agent 并行审查/u);
  await page.getByTestId('review-metrics-strip').waitFor({ state: 'visible', timeout: 5_000 });
  assert.match(await page.getByTestId('review-metrics-strip').textContent(), /缺陷密度 DD/u);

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
}

test('workbench UI supports starting, observing, and downloading an Agentic delivery run on Desktop (1440px) and Narrow (390px) Edge', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-wb-browser-'));
  const app = await createApp({
    dataDir,
    agenticDeliveryDefault: true,
    agenticLlmForRole: createMockLlmForRole(),
    agenticUseSandbox: false,
    agenticStartRuntime: createLocalSqliteRuntime(),
    agenticRunBrowser: false,
    agenticColdStartCheck: false,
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
        // On narrow 390px viewport, verify the completed Agentic run, Gantt chart & download link render cleanly without overflow
        const downloadLink = page.locator('#automatic-download');
        await downloadLink.waitFor({ state: 'visible', timeout: 10_000 });
        await page.locator('.st-mobile-tabs button', { hasText: '任务编排图' }).click();
        await page.getByTestId('dag-tab-gantt').click();
        await page.getByTestId('dag-gantt-view').waitFor({ state: 'visible', timeout: 10_000 });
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
    agenticLlmForRole: createMockLlmForRole(),
    agenticUseSandbox: false,
    agenticStartRuntime: createLocalSqliteRuntime(),
    agenticRunBrowser: false,
    agenticColdStartCheck: false,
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

    // Pauses cleanly at PRD approval gate and auto-opens prd.md
    const gate = page.getByTestId('prd-approval-gate');
    await gate.waitFor({ state: 'visible', timeout: 15_000 });
    assert.match(await gate.textContent(), /第 1 轮/u);
    assert.match(await page.getByTestId('inspector-artifacts-pane').textContent(), /NABCD/u);

    // Submitting revise without feedback shows inline validation error
    await page.getByTestId('prd-revise-btn').click();
    await page.getByTestId('prd-approval-error').waitFor({ state: 'visible' });

    // Submit valid revision feedback and wait for round 2 pause
    await page.getByTestId('prd-approval-feedback').fill('请补充典型用户痛点并把核心接口标为 P0');
    await page.getByTestId('prd-revise-btn').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="prd-approval-gate"]')?.textContent?.includes('第 2 轮'),
      null,
      { timeout: 15_000 },
    );
    assert.match(await gate.textContent(), /已修订 1 \/ 3 轮/u);

    // Also check narrow 390px layout while paused at PRD gate has zero horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const narrowDims = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(narrowDims.scrollWidth <= narrowDims.innerWidth + 1, `narrow PRD gate overflow: ${narrowDims.scrollWidth} > ${narrowDims.innerWidth}`);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Approve PRD and verify full pipeline runs to completion
    await page.getByTestId('prd-approval-feedback').fill('核对通过，准予进入设计规格');
    await page.getByTestId('prd-approve-btn').click();
    await page.locator('#automatic-download').waitFor({ state: 'visible', timeout: 15_000 });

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
