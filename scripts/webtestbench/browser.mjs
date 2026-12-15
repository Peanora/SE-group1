import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { planBlackBox } from '../../lib/agentic/acceptance/playwright-direct.mjs';
import { probeAppDom, formatDomSnapshot } from '../../lib/agentic/acceptance/playwright-probe.mjs';
import { runNativePlaywright } from '../../lib/agentic/acceptance/playwright-native.mjs';
import { browserModule } from '../../lib/agentic/acceptance/playwright-source.mjs';
import { launchEdgeBrowser, withBrowserProject } from '../../lib/agentic/acceptance/runner.mjs';
import { startBenchmarkSite } from '../../lib/runtime/static-web-runtime.mjs';
import { predictions } from './report.mjs';
import { observeInteractions } from './observe.mjs';

// These fixed checks exercise wiring only. Never send them to the live planner.
function smokePlan(sampleId) {
  const checks = [];
  if (sampleId === '0040') {
    checks.push(['Create a team task and see it on the board', `
      await page.getByRole('button', { name: 'New Task', exact: true }).click();
      await page.getByPlaceholder('Enter task title...').fill('Review board changes');
      await page.getByRole('button', { name: 'Create Task', exact: true }).click();
      await expect(page.getByText('Review board changes', {exact: true})).toBeVisible();
    `]);
  }
  if (sampleId === '0042') {
    checks.push(['Create a project and see it in the project list', `
      await page.getByRole('button', { name: 'New Project', exact: true }).click();
      await page.getByPlaceholder('Project name').fill('New research project');
      await page.getByRole('button', { name: 'Create Project', exact: true }).click();
      await expect(page.getByText('New research project', {exact: true}).first()).toBeVisible();
    `]);
  }
  if (sampleId === '0049') {
    checks.push(['Conflicting reservations for one room should be rejected', `
      async function reserve(title) {
        await page.getByRole('button', { name: /Skyline Conference Room/ }).click();
        await page.locator('#title').fill(title);
        await page.getByRole('button', { name: 'Select a date' }).click();
        await page.getByRole('button', { name: /next month/i }).click();
        await page.getByRole('gridcell', { name: '15', exact: true }).click();
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Reserve', exact: true }).click();
      }
      await reserve('First meeting');
      await expect(page.getByText('First meeting', {exact: true})).toBeVisible();
      await reserve('Overlapping meeting');
      await expect(page.getByText('Overlapping meeting', {exact: true})).toHaveCount(0);
    `]);
    checks.push(['Selecting a room opens its reservation form', `
      await page.getByRole('button', { name: /Skyline Conference Room/ }).click();
      await expect(page.locator('#title')).toBeEditable();
    `]);
  }
  checks.push(['Application renders an interactive page', `
    await expect(page.locator('body')).toContainText(/\\S/);
    await expect(page.locator('button:visible, input:visible, a:visible, [role=button]:visible').first()).toBeVisible();
  `]);
  const blocks = checks.map(([title, body]) => `{ test(${JSON.stringify(title)}, async ({ page }) => {${body}}); }`);
  return { scenarios: checks.map(([name]) => ({ name })),
    code: ['import { test, expect } from "./fixtures.mjs";', ...blocks].join('\n') };
}

async function executePlan(project, plan, output, signal) {
  browserModule(plan.code);
  const titles = plan.scenarios.map(item => item.name);
  await writeFile(path.join(output, 'tests.mjs'), plan.code);
  await writeFile(path.join(output, 'plan.json'), JSON.stringify(plan.scenarios, null, 2));
  const result = await runNativePlaywright(project, plan.code, signal, Math.max(180000, titles.length * 65000), titles);
  if (!result.terminationConfirmed) throw new Error('Playwright 进程未确认停止。');
  const rows = predictions(plan.scenarios, result, plan.code);
  const diagnostics = [...result.diagnostics, ...result.failures].map(({ name, message }) => ({ name, message }));
  const snapshots = Object.fromEntries(result.failureSnapshots || []);
  const outcomes = rows.map(({ id, name, status, outcome }) => ({ id, name, status, outcome }));
  await writeFile(path.join(output, 'evidence.json'), JSON.stringify({ cases: result.cases, outcomes, diagnostics, snapshots }, null, 2));
  if (!result.cases.length || result.diagnostics.length || result.failures.some(f => f.name === 'playwright')) {
    throw new Error('浏览器测试未能完成，请检查 evidence.json。');
  }
  return rows;
}

export async function runBrowser({ scratch, output, site, instruction, sampleId, chat, signal }) {
  const processes = [];
  const options = {
    workspace: scratch, testDir: path.join(scratch, 'tests'), processes,
    launchBrowser: launchEdgeBrowser, combinedSignal: signal, timeoutMs: 60000,
    startRuntime: () => startBenchmarkSite(site),
    captureFailures: true, runAllBrowserCases: true, authoring: false,
  };
  const result = await withBrowserProject(options, async (project, browserVersion, { wsEndpoint, resetApp }) => {
    const snapshot = await probeAppDom({ wsEndpoint, baseUrl: await resetApp(), signal });
    const dom = formatDomSnapshot(snapshot);
    await writeFile(path.join(output, 'initial-page.txt'), dom);
    if (!snapshot.visibleText && !snapshot.controls.length) throw new Error('应用首页空白，请检查 initial-page.txt。');
    const observation = await observeInteractions({ wsEndpoint, baseUrl: await resetApp(), signal });
    await writeFile(path.join(output, 'interaction-pages.txt'), observation.text);
    const plan = chat
      ? await planBlackBox({ requirements: instruction, dom: dom + '\n\n## Interaction observations\n' + observation.text, chat, signal })
      : smokePlan(sampleId);
    const assetLog = path.join(output, 'blocked-assets.jsonl');
    project.env.TASKFLOW_WTB_OUTCOMES = '1';
    await writeFile(assetLog, '');
    if (sampleId === '0040' || sampleId === '0042') project.env.TASKFLOW_WTB_ASSET_LOG = assetLog;
    const rows = await executePlan(project, plan, output, signal);
    const blockedAssets = (await readFile(assetLog, 'utf8')).split('\n').filter(Boolean).length;
    return { browserVersion, rows, blockedAssets, missedProbes: observation.missed };
  });
  if (processes.some(p => !p.terminationConfirmed || p.sourceUnchanged === false)) {
    throw new Error('未确认评测进程终止或样本完整性。');
  }
  return result;
}
