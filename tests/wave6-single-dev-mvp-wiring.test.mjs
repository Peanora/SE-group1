import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../server.mjs';
import { createSingleDevMvpWorkflowGraphDraft, WORKFLOW_PRESETS } from '../lib/core/contracts.mjs';
import { normalizeWorkflowGraphDraft, validateWorkflowGraph } from '../lib/agentic/workflow-validator.mjs';
import { createDeliveryContext, cleanupDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { onboardProject } from '../lib/runtime/project-onboarder.mjs';
import { createProjectAdapter } from '../lib/runtime/project-adapter.mjs';
import { runUniversalBrowserProbe } from '../lib/agentic/acceptance/playwright-universal.mjs';
import { installedPython } from '../lib/runtime/python-installation.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function createSampleWebRepo(prefix = 'tf-w6-web-') {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Wave6 Test']);
  git(repoDir, ['config', 'user.email', 'wave6@local.invalid']);
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'wave6-mini-mvp',
    version: '1.0.0',
    type: 'module',
    scripts: {
      start: 'node server.mjs',
      test: 'node --test app.test.mjs',
    },
  }, null, 2));
  await writeFile(path.join(repoDir, 'server.mjs'), `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
export const appTitle = 'Mini MVP v1';
export function createServer() {
  return http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, title: appTitle }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><main><h1>' + appTitle + '</h1></main></body></html>');
  });
}
if (process.argv[1] && process.argv[1].endsWith('server.mjs')) {
  createServer().listen(port, '127.0.0.1');
}
`);
  await writeFile(path.join(repoDir, 'app.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { appTitle } from './server.mjs';
test('appTitle exists and runtime test output must not dirty worktree', () => {
  writeFileSync('test-runtime.sqlite', 'ephemeral-test-db');
  assert.ok(appTitle.includes('Mini MVP'));
});
`);
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: initial web mvp']);
  return { repoDir, head: git(repoDir, ['rev-parse', 'HEAD']) };
}

function createScriptedCodingLlm(capturedPrompts) {
  let step = 0;
  return {
    model: 'stub-single-dev',
    async chat(opts) {
      capturedPrompts.push(opts.messages);
      step += 1;
      if (step === 1) {
        return {
          content: '',
          toolCalls: [{
            id: 'call-write-1',
            type: 'function',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({
                path: 'server.mjs',
                content: `import http from 'node:http';
import { writeFileSync } from 'node:fs';
const port = Number(process.env.PORT || 3000);
export const appTitle = 'Mini MVP v2';
export function createServer() {
  return http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, title: appTitle }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><main><h1>' + appTitle + '</h1></main></body></html>');
  });
}
if (process.argv[1] && process.argv[1].endsWith('server.mjs')) {
  writeFileSync('data.sqlite', 'runtime-file-must-not-dirty-worktree');
  createServer().listen(port, '127.0.0.1');
}
`,
              }),
            },
          }],
          receipt: { model: 'stub-single-dev', inputTokens: 100, outputTokens: 80 },
        };
      }
      if (step === 2) {
        return {
          content: '',
          toolCalls: [{
            id: 'call-test-1',
            type: 'function',
            function: {
              name: 'run_tests',
              arguments: JSON.stringify({}),
            },
          }],
          receipt: { model: 'stub-single-dev', inputTokens: 120, outputTokens: 20 },
        };
      }
      return {
        content: 'Updated appTitle to Mini MVP v2 and verified tests pass.',
        toolCalls: [],
        receipt: { model: 'stub-single-dev', inputTokens: 110, outputTokens: 30 },
      };
    },
  };
}

test('Wave 6: server createApp mounts persistent project-memory.sqlite by default and preserves records across restarts', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w6-srv-mem-'));
  let app1 = null;
  let app2 = null;
  try {
    app1 = await createApp({ dataDir, teamEnabled: false });
    assert.ok(app1.memoryStore, 'createApp should expose default memoryStore');
    app1.memoryStore.remember({
      projectId: 'p-persist',
      role: 'coding',
      category: 'convention',
      modulePath: 'server.mjs',
      title: '健康检查约定',
      content: '所有服务必须暴露 /health 并返回 JSON ok:true',
    });
    await app1.close();
    app1 = null;

    app2 = await createApp({ dataDir, teamEnabled: false });
    const recalled = app2.memoryStore.recall({ projectId: 'p-persist', role: 'coding' });
    assert.equal(recalled.length, 1);
    assert.match(recalled[0].content, /\/health/u);
  } finally {
    if (app1) await app1.close();
    if (app2) await app2.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('Wave 6: createSingleDevMvpWorkflowGraphDraft validates cleanly in both brownfield and greenfield modes', () => {
  assert.ok(WORKFLOW_PRESETS.includes('single_dev_mvp'));

  const bfDraft = createSingleDevMvpWorkflowGraphDraft({
    projectId: 'p-bf',
    executionMode: 'brownfield',
    targetRepoPath: '/tmp/repo',
    enableE2e: true,
    enableReview: true,
  });
  const bfNormalized = normalizeWorkflowGraphDraft(bfDraft, 'p-bf');
  assert.equal(bfNormalized.workflowPreset, 'single_dev_mvp');
  const bfValidation = validateWorkflowGraph(bfNormalized);
  assert.equal(bfValidation.valid, true, JSON.stringify(bfValidation.issues));
  assert.equal(bfNormalized.nodes.find(n => n.id === 'meeting').enabled, false);
  assert.equal(bfNormalized.nodes.find(n => n.id === 'planning').enabled, false);
  assert.equal(bfNormalized.nodes.find(n => n.id === 'design_review').enabled, false);
  assert.equal(bfNormalized.nodes.find(n => n.id === 'e2e_test').enabled, true);

  const gfDraft = createSingleDevMvpWorkflowGraphDraft({
    projectId: 'p-gf',
    executionMode: 'greenfield',
  });
  const gfNormalized = normalizeWorkflowGraphDraft(gfDraft, 'p-gf');
  assert.equal(gfNormalized.workflowPreset, 'single_dev_mvp');
  const gfValidation = validateWorkflowGraph(gfNormalized);
  assert.equal(gfValidation.valid, true, JSON.stringify(gfValidation.issues));
  assert.equal(gfNormalized.nodes.find(n => n.id === 'meeting').enabled, false);
  assert.equal(gfNormalized.nodes.find(n => n.id === 'spec').enabled, true);
});

test('Wave 6: greenfield createDeliveryContext with single_dev_mvp chooses direct mode even with SQLite/persistence requirements', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w6-gf-ctx-'));
  let ctx = null;
  try {
    ctx = await createDeliveryContext({
      projectId: 'p-gf-mvp',
      requirements: '构建一个带 SQLite 持久化、重启恢复和多页面看板的极简单 Dev MVP 控制台。',
      workflowPreset: 'single_dev_mvp',
      llmForRole: () => ({ async chat() { return { content: '{}', receipt: {} }; } }),
      rootDir,
      useSandbox: false,
      coldStartCheck: false,
    });
    assert.equal(ctx.workflowPreset, 'single_dev_mvp');
    assert.equal(ctx.strategy.mode, 'direct');
    assert.equal(ctx.runMeeting, false);
    assert.equal(ctx.runDesignReview, false);
    assert.equal(ctx.topologyDecision.mode, 'single_agent');
  } finally {
    if (ctx) await cleanupDeliveryContext(ctx);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('Wave 6: server workflowEngine runs single_dev_mvp brownfield end-to-end with memory injection, onboarding, and real Edge E2E', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w6-bf-data-'));
  const { repoDir, head } = await createSampleWebRepo();
  const capturedPrompts = [];
  let app = null;
  try {
    app = await createApp({
      dataDir,
      teamEnabled: false,
      agenticLlmForRole: () => createScriptedCodingLlm(capturedPrompts),
    });
    const project = await app.store.create({
      name: 'Single Dev MVP Dogfood',
      source: { content: '将页面标题更新为 Mini MVP v2，并保持 /health 返回 ok: true。' },
    });
    app.memoryStore.remember({
      projectId: project.id,
      role: 'coding',
      category: 'convention',
      modulePath: '*',
      title: '标题规范',
      content: '页面主标题必须保留 Mini MVP 前缀以通过冒烟断言',
    });

    const run = await app.workflowEngine.startBrownfieldRun(project.id, {
      workflowPreset: 'single_dev_mvp',
      targetRepoPath: repoDir,
      sourceCommit: head,
      enableE2e: true,
      enableReview: false,
      awaitCompletion: true,
    });

    assert.equal(run.status, 'completed', run.automaticDelivery?.error || 'run failed');
    assert.equal(run.workflowGraph.workflowPreset, 'single_dev_mvp');
    assert.equal(run.nodeTraces.meeting.status, 'skipped');
    assert.equal(run.nodeTraces.planning.status, 'skipped');
    assert.equal(run.nodeTraces.design_review.status, 'skipped');
    assert.equal(run.nodeTraces.coding.status, 'passed');
    assert.equal(run.nodeTraces.api_test.status, 'passed');
    assert.equal(run.nodeTraces.e2e_test.status, 'passed');
    assert.equal(run.nodeTraces.release.status, 'passed');
    assert.equal(run.topologyDecision?.mode, 'single_agent');
    assert.ok(run.projectManifest, 'onboarding manifest should be attached even when planning is skipped');
    assert.equal(run.verificationLevel?.level, 'L2_ENGINEERING');
    assert.equal(run.verificationLevel?.browserHealthProbeExecuted, true);
    assert.equal(run.verificationLevel?.realBrowserExecuted, false);

    const firstUserMsg = JSON.stringify(capturedPrompts[0] || []);
    assert.match(firstUserMsg, /Mini MVP 前缀/u, 'prior project memory must be injected into single-dev coding prompt');

    const allMemories = app.memoryStore.recall({ projectId: project.id, role: 'shared' });
    assert.ok(allMemories.length >= 1, 'completed run should persist ADR memory entry');
  } finally {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('Wave 6: Python FastAPI + pytest + universal Playwright probe runs end-to-end when fastapi/uvicorn/pytest are installed', async t => {
  const py = await installedPython();
  if (!py) return t.skip('Python not installed');
  try {
    execFileSync(py, ['-c', 'import fastapi, uvicorn, pytest'], { stdio: 'ignore', windowsHide: true });
  } catch {
    return t.skip('fastapi/uvicorn/pytest not installed in Python environment');
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-w6-fastapi-'));
  try {
    await writeFile(path.join(dir, 'main.py'), `from fastapi import FastAPI
from fastapi.responses import HTMLResponse

app = FastAPI()

@app.get('/health')
def health():
    return {'ok': True, 'framework': 'fastapi'}

@app.get('/', response_class=HTMLResponse)
def index():
    return '<!doctype html><html><body><main><h1>FastAPI MVP</h1></main></body></html>'
`);
    await writeFile(path.join(dir, 'test_main.py'), `from fastapi.testclient import TestClient
from main import app

client = TestClient(app)

def test_health():
    r = client.get('/health')
    assert r.status_code == 200
    assert r.json()['ok'] is True
`);
    await writeFile(path.join(dir, 'pyproject.toml'), '[project]\nname = "fastapi-mvp"\ndependencies = ["fastapi", "uvicorn"]\n');
    await writeFile(path.join(dir, 'requirements.txt'), 'fastapi\nuvicorn\npytest\n');

    const onboarded = await onboardProject(dir, { dryRun: false });
    assert.ok(onboarded.manifest.languages.includes('python'));
    const manifest = {
      ...onboarded.manifest,
      commands: {
        ...onboarded.manifest.commands,
        test: 'python -m pytest -q',
        start: 'python -m uvicorn main:app --host 127.0.0.1 --port $PORT',
        healthcheckPath: '/health',
      },
    };
    const adapter = createProjectAdapter({ workspace: dir, manifest });
    const testRes = await adapter.verify();
    assert.equal(testRes.ok, true, testRes.stderr || testRes.stdout);

    const probe = await runUniversalBrowserProbe({ adapter, timeoutMs: 25_000 });
    assert.equal(probe.ok, true, JSON.stringify(probe.failures));
    assert.equal(probe.realBrowserExecuted, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
