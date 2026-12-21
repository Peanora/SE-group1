import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { chromium } from 'playwright-core';
import { startServer } from '../server.mjs';

function findEdgeExecutable() {
  const candidates = [
    process.env.EDGE_EXE,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  return candidates.find(p => existsSync(p)) || null;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function createSampleRepo() {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'e2e-bf-repo-'));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'E2E User']);
  git(repoDir, ['config', 'user.email', 'e2e@local.invalid']);
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'e2e-sample-lib',
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --test calc.test.mjs' },
  }, null, 2));
  await writeFile(path.join(repoDir, 'calc.mjs'), 'export const double = n => n * 2;\n');
  await writeFile(
    path.join(repoDir, 'calc.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { double } from './calc.mjs';\ntest('double', () => assert.equal(double(4), 8));\n`,
  );
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: init calc']);
  return repoDir;
}

test('Final Integration E2E (Real Microsoft Edge Desktop + 390px Mobile): Workflow Editor -> Inspect Repo -> Lock v1.0 -> Launch -> Brownfield Diff', async t => {
  const edgePath = findEdgeExecutable();
  if (!edgePath) {
    t.skip('Microsoft Edge not installed on this host.');
    return;
  }

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'final-e2e-data-'));
  const repoDir = await createSampleRepo();
  let codingTurn = 0;

  const mockLlmForRole = role => ({
    async chat({ purpose }) {
      const receipt = { role, purpose, model: 'mock-e2e', finishReason: 'stop', inputTokens: 25, outputTokens: 20, usageKnown: true, durationMs: 2, error: null };
      if (purpose.startsWith('meeting_seat_')) {
        return { content: JSON.stringify({ stanceSummary: '支持新增 triple', proposals: [{ topic: '新增 triple', detail: '返回 n*3', sourceBasis: 'SRC-02', sourceIds: ['SRC-02'] }], risksAndQuestions: [], nonGoals: [] }), receipt };
      }
      if (purpose.startsWith('meeting_critique_')) {
        return { content: JSON.stringify({ critiques: [{ targetRole: 'product_manager', severity: 'advisory', issue: '保持 double 兼容', sourceIds: ['SRC-02'], suggestedResolution: '增量导出' }] }), receipt };
      }
      if (purpose === 'meeting_moderator_converge') {
        return { content: JSON.stringify({ projectTitle: '计算库增量升级', executiveSummary: '新增 triple 函数', inScope: [{ id: 'PRD-001', title: '新增 triple', priority: 'P0', requirement: 'export const triple = n => n * 3', sourceBasis: 'SRC-02', sourceIds: ['SRC-02'] }] }), receipt };
      }
      if (purpose.startsWith('meeting_vote_')) {
        return { content: JSON.stringify({ votes: [{ prdId: 'PRD-001', vote: 'agree', reason: '符合需求' }] }), receipt };
      }
      if (purpose === 'design_spec') {
        return { content: JSON.stringify({ title: '计算库增量升级', summary: '新增 triple', requirements: [{ id: 'REQ-001', title: '新增 triple', acceptance: 'triple(3) === 9' }] }), receipt };
      }
      if (purpose.startsWith('pm_task_plan') || purpose.startsWith('pm_plan')) {
        return { content: JSON.stringify({ architecture: { summary: '增量扩展 calc.mjs' }, tasks: [{ id: 'TASK-01', title: '新增 triple 与测试', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['calc.mjs', 'calc.test.mjs'], estimate: { optimisticHours: 1, mostLikelyHours: 2, pessimisticHours: 3, storyPoints: 2 } }] }), receipt };
      }
      if (purpose === 'design_review_gate') {
        return { content: JSON.stringify({ verdict: 'pass', summary: '设计合理', checklist: [{ id: 'DR-1', item: '兼容性', status: 'pass', evidence: '仅追加导出' }], testPlan: { testMatrix: [{ id: 'TM-001', reqId: 'REQ-001', dimension: '计算', scenario: 'triple(3) === 9', inputType: 'positive', viewport: 'api', expectedResult: '9' }] }, risks: [] }), receipt };
      }
      if (purpose.startsWith('brownfield_turn_')) {
        codingTurn += 1;
        if (codingTurn === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 't1', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'calc.mjs', target: 'export const double = n => n * 2;', replacement: 'export const double = n => n * 2;\nexport const triple = n => n * 3;' }) } },
              { id: 't2', function: { name: 'write_file', arguments: JSON.stringify({ path: 'calc.test.mjs', content: `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { double, triple } from './calc.mjs';\ntest('double', () => assert.equal(double(4), 8));\ntest('triple', () => assert.equal(triple(3), 9));\n` }) } },
            ],
            receipt,
          };
        }
        return { content: '', toolCalls: [{ id: 't3', function: { name: 'finish', arguments: JSON.stringify({ summary: '完成 triple 增量开发' }) } }], receipt };
      }
      return { content: JSON.stringify({ verdict: 'pass', summary: '无阻塞缺陷', checklist: [{ item: '单测通过', status: 'pass', note: 'OK' }], issues: [] }), receipt };
    },
  });

  const app = await startServer({ dataDir, port: 0, loadEnv: false, agenticLlmForRole: mockLlmForRole });
  const browser = await chromium.launch({ executablePath: edgePath, headless: true });
  t.after(async () => {
    await browser.close();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  const project = await app.store.create({
    name: '终期集成演示项目',
    source: { filename: 'inc.md', content: '# 增量升级\n\n为 calc.mjs 增加 triple(n) 函数并补齐单元测试。' },
  });

  const pageErrors = [];
  const consoleErrors = [];
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

  await page.goto(`${app.url}/?project=${encodeURIComponent(project.id)}`, { waitUntil: 'networkidle' });

  // Open top-level 工作流配置 directly from sidebar (no longer buried inside DAG!)
  await page.locator('[data-workspace="workflow"]').click();
  await page.getByTestId('workflow-editor-panel').waitFor({ state: 'visible' });

  // Verify React Flow visual canvas editor, inspector, cross-critique toggle, and table view toggle
  await page.getByTestId('wf-canvas-editor').waitFor({ state: 'visible' });
  await page.getByTestId('wf-canvas-inspector').waitFor({ state: 'visible' });
  assert.equal(await page.getByTestId('wf-cross-critique-toggle').isChecked(), true);
  await page.getByTestId('wf-editor-view-table').click();
  await page.waitForSelector('.wf-nodes-table');
  await page.getByTestId('wf-editor-view-canvas').click();
  await page.getByTestId('wf-canvas-editor').waitFor({ state: 'visible' });

  // Switch to brownfield mode, inspect local Git repo, validate, and lock v1.0
  await page.getByTestId('wf-execution-mode').selectOption('brownfield');
  const continuous = page.getByRole('checkbox',{name:'主管持续返工'});
  await continuous.check();
  await expect(page.getByText('同一故障轮次',{exact:true})).toBeVisible();
  await page.getByTestId('wf-repo-path-input').fill(repoDir);
  await page.getByTestId('wf-inspect-repo-btn').click();
  await page.waitForSelector('.wf-repo-meta');
  const repoMetaText = await page.locator('.wf-repo-meta').innerText();
  assert.match(repoMetaText, /node/u);

  await page.getByTestId('wf-validate-btn').click();
  const validationBox = page.getByTestId('wf-validation-box');
  await expect(validationBox).toBeVisible();
  await expect(validationBox).toHaveClass(/\bis-valid\b/u);

  await page.getByTestId('wf-lock-btn').click();
  await page.getByTestId('wf-launch-v1.0').waitFor({ state: 'visible' });

  assert.equal(app.store.listWorkflowVersions(project.id)[0].graph.continuousRework,true);

  // Verify StartDeliveryModal loads locked version v1.0 in dropdown
  await page.locator('#start-automatic').click();
  const versionSelect = page.getByTestId('start-modal-workflow-version');
  await expect(versionSelect).toBeVisible();
  await page.locator('#automatic-execution-mode').selectOption('brownfield');
  const gate = page.locator('#automatic-require-prd-approval');
  await expect(gate).not.toBeChecked();
  await expect(page.getByTestId('prd-gate-disabled-warning')).toContainText('按项目原始需求');
  await gate.check();
  await expect(gate).toBeChecked();
  await expect(versionSelect).toContainText(/v1\.0/u, { useInnerText: true });
  await page.getByRole('button', { name: '取消' }).click();

  // Both entry points must request consent before the first model call.
  const starts = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/runs$/u.test(request.url())) starts.push(request.postDataJSON());
  });
  await page.getByTestId('wf-launch-v1.0').click();
  await page.locator('#automatic-delivery-dialog').waitFor({ state: 'visible', timeout: 3500 });
  assert.equal(starts.length, 0);
  assert.equal(await page.locator('#confirm-automatic').isDisabled(), true);
  assert.equal(await page.locator('#automatic-consent').isChecked(), false);
  await expect(versionSelect.locator('option:checked')).toHaveText(/v1\.0/u, { useInnerText: true });
  assert.equal(await page.locator('#automatic-execution-mode').inputValue(), 'brownfield');
  assert.equal(await page.locator('#automatic-execution-mode').isDisabled(), true);
  assert.equal(await page.locator('#automatic-workflow-template').isDisabled(), true);
  assert.equal(await page.locator('#automatic-target-repo-path').isDisabled(), true);
  assert.equal(await page.locator('#automatic-target-repo-path').inputValue(), repoDir);
  await page.locator('#automatic-consent').check();
  await page.locator('#confirm-automatic').click();
  await page.getByTestId('brownfield-diff-card').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].automaticDelivery.modelUsageConfirmed, true);
  assert.ok(starts[0].workflowVersionId);
  const diffText = await page.getByTestId('brownfield-diff-card').innerText();
  assert.match(diffText, /\+export const triple/u);

  // Inspect meeting node structured Cross-Critique & Fail-Closed Evidence Audit card
  await page.getByTestId('pipeline-node-meeting').click();
  await page.getByTestId('meeting-critique-audit-card').waitFor({ state: 'visible' });
  const auditCardText = await page.getByTestId('meeting-critique-audit-card').innerText();
  assert.match(auditCardText, /三席交叉质疑/u);
  assert.match(auditCardText, /原文分段/u);

  // Merge accepted candidate branch cleanly back into host repo using custom ConfirmModal (zero window.confirm!)
  await page.getByTestId('brownfield-merge-btn').click();
  await page.getByTestId('confirm-modal').waitFor({ state: 'visible' });
  await page.getByTestId('confirm-modal-accept').click();
  await page.getByTestId('brownfield-merged-badge').waitFor({ state: 'visible', timeout: 10_000 });
  const hostCalc = execFileSync('git', ['show', 'HEAD:calc.mjs'], { cwd: repoDir, encoding: 'utf8', windowsHide: true });
  assert.match(hostCalc, /export const triple/u);

  // Verify desktop zero overflow
  const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(desktopOverflow <= 2, `Desktop overflow detected: ${desktopOverflow}px`);

  // Verify 390px mobile viewport renders cleanly with zero horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mobileOverflow <= 2, `Mobile 390px overflow detected: ${mobileOverflow}px`);

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});
