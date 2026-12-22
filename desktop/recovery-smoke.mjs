// Run with node desktop/recovery-smoke.mjs after npm run ui:build.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron } from 'playwright-core';
import { ProjectStore } from '../lib/core/store.mjs';

const home = await mkdtemp(path.join(os.tmpdir(), 'tf-recovery-'));
const directory = path.join(home, 'projects');
const runId = randomUUID();

async function seed() {
  const store = new ProjectStore(directory);
  try {
    await store.init();
    const project = await store.create({ name: '恢复测试', source: { filename: 'test.md', content: 'CSV CLI' } });
    const status = 'awaiting_prd_approval';
    project.runs.push({
      id: runId, projectId: project.id, mode: 'model', status, currentNodeId: 'meeting',
      createdAt: project.createdAt, updatedAt: project.createdAt,
      automaticDelivery: { status, workflowTemplate: 'standard', prdApproval: { round: 1, challengeId: 'gate', prdHash: 'fixture' } },
    });
    await store.save(project);
    await writeFile(path.join(home, 'desktop.json'), JSON.stringify({ selected: project.id, folders: {} }));
    return project.id;
  } finally {
    store.close();
  }
}

let app;
try {
  const id = await seed();
  const env = { ...process.env, TASKFLOW_DESKTOP_HOME: home, TASKFLOW_NODE: process.execPath,
    LLM_BASE_URL: 'http://127.0.0.1:1/v1', LLM_API_KEY: 'offline' };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({ args: ['desktop/main.mjs'], env, timeout: 20000 });
  const page = await app.firstWindow();
  const gate = page.getByRole('button', { name: '批准继续' });
  await gate.waitFor({ timeout: 10000 });
  // Playwright marks the original Page as crashed permanently. Observe the
  // replacement renderer through Electron's surviving WebContents instead.
  const result = await app.evaluate(async ({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    const mutations = [];
    wc.session.webRequest.onBeforeRequest((req, done) => {
      if (req.method !== 'GET' && req.url.includes('/runs')) mutations.push(req.method);
      done({});
    });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Renderer remained blank')), 15000);
      wc.once('did-finish-load', () => { clearTimeout(timeout); resolve(true); });
      wc.forcefullyCrashRenderer();
    });
    for (let i = 0; i < 100; i++) {
      if (await wc.executeJavaScript("document.body.innerText.includes('批准继续')")) {
        return { url: wc.getURL(), mutations };
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('Approval missing after recovery');
  });
  assert.equal(new URL(result.url).searchParams.get('project'), id);
  assert.deepEqual(result.mutations, []);
  await app.close();
  app = null;
  const store = new ProjectStore(directory);
  try {
    await store.init();
    assert.deepEqual(store.get(id).runs.map(r => [r.id, r.status]), [[runId, 'awaiting_prd_approval']]);
  } finally {
    store.close();
  }
  console.log('Renderer recovered the same pending gate with no run mutations.');
} finally {
  if (app) await app.close();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
