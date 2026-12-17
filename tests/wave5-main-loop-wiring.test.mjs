import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolveProjectProfile } from '../lib/stacks/registry.mjs';
import { runMultiStackAcceptance } from '../lib/agentic/acceptance/multi-stack-acceptance.mjs';
import { createNativeSessions } from '../desktop/cli/native-coder.mjs';
import { openProjectMemoryStore } from '../lib/agentic/memory/project-memory-store.mjs';
import { executeBrownfieldNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';

const execFileAsync = promisify(execFile);

function stubReviewLlm() {
  return {
    async chat() {
      return {
        content: JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] }),
        receipt: { model: 'stub', inputTokens: 10, outputTokens: 10 },
      };
    },
  };
}

test('Wave 5: multi-stack-acceptance runs real universal Playwright probe when runBrowser=true and blocks white-screen SPA', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w5-ms-pw-'));
  try {
    const profile = resolveProjectProfile({ archetypeId: 'web-game', stackId: 'web-canvas-game', runtimeMode: 'native' });
    const spec = { title: 'SPA', requirements: [{ id: 'REQ-001', title: '交互页面', priority: 'P0' }] };

    const broken = await runMultiStackAcceptance({
      llm: stubReviewLlm(),
      requirements: 'SPA',
      spec,
      candidateFiles: [
        { path: 'public/index.html', content: '<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>' },
        { path: 'public/app.js', content: 'throw new Error("SPA render crash");\n' },
      ],
      candidateCommit: 'bad1234',
      rootDir,
      stackProfile: profile,
      runBrowser: true,
    });
    assert.equal(broken.execution.browserSuite.runner, 'playwright-universal');
    assert.equal(broken.execution.browserSuite.realBrowserExecuted, true);
    assert.equal(broken.execution.browserSuite.ok, false);
    assert.equal(broken.status, 'failed');

    const healthy = await runMultiStackAcceptance({
      llm: stubReviewLlm(),
      requirements: 'SPA',
      spec,
      candidateFiles: [
        { path: 'public/index.html', content: '<!doctype html><html><body><main><h1>Healthy SPA</h1><button>Go</button></main></body></html>' },
      ],
      candidateCommit: 'good123',
      rootDir,
      stackProfile: profile,
      runBrowser: true,
    });
    assert.equal(healthy.execution.browserSuite.runner, 'playwright-universal');
    assert.equal(healthy.execution.browserSuite.realBrowserExecuted, true);
    assert.equal(healthy.execution.browserSuite.ok, true);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('Wave 5: createNativeSessions persists cross-run role handles and injects long-term memory across restarts', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-w5-seat-mem-'));
  let store1 = null;
  let store2 = null;
  try {
    const dbPath = path.join(dir, 'memory.sqlite');
    store1 = openProjectMemoryStore(dbPath);
    store1.remember({
      projectId: 'proj-live',
      role: 'dev:coding',
      category: 'pitfall',
      modulePath: 'src/ledger.mjs',
      title: '金额精度约束',
      content: '内部金额一律使用整数分计算避免浮点误差',
    });
    const sessions1 = createNativeSessions({ memoryStore: store1 });
    const seat1 = sessions1.acquireSeat({ projectId: 'proj-live', id: 'run-1' }, 'dev:coding', {
      executor: 'agy',
      model: 'gemini-4-neon-medium',
      paths: ['src/ledger.mjs'],
    });
    assert.equal(seat1.conversationId, null);
    assert.match(seat1.memoryContext, /整数分计算/u);
    seat1.release('conv-agy-001', false, '', { inputTokens: 12_000 });
    store1.close();
    store1 = null;

    // Fresh process / new run on same project + same model -> resumes persisted handle!
    store2 = openProjectMemoryStore(dbPath);
    const sessions2 = createNativeSessions({ memoryStore: store2 });
    const seat2 = sessions2.acquireSeat({ projectId: 'proj-live', id: 'run-2' }, 'dev:coding', {
      executor: 'agy',
      model: 'gemini-4-neon-medium',
      paths: ['src/ledger.mjs'],
    });
    assert.equal(seat2.conversationId, 'conv-agy-001');
    assert.match(seat2.memoryContext, /整数分计算/u);
    seat2.release('conv-agy-001', false, '', { inputTokens: 18_000 });
  } finally {
    if (store1) store1.close();
    if (store2) store2.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wave 5: brownfield e2e_test executes real universal Playwright probe when repo has a startable web entry', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'tf-w5-bf-e2e-'));
  try {
    await execFileAsync('git', ['init'], { cwd: repo });
    await mkdir(path.join(repo, 'public'), { recursive: true });
    await writeFile(
      path.join(repo, 'public', 'index.html'),
      '<!doctype html><html><body><main><h1>Brownfield Web App</h1><button>Submit</button></main></body></html>',
      'utf8',
    );
    const tracer = createPipelineTracer();
    tracer.startNode('e2e_test', { attempt: 1 });
    const state = { brownfield: { worktreePath: repo } };
    const run = { worktreePath: repo };
    await executeBrownfieldNode('e2e_test', { kind: 'stage' }, { tracer, state, run });
    assert.equal(state.browserE2e.runner, 'playwright-universal');
    assert.equal(state.browserE2e.realBrowserExecuted, true);
    assert.equal(state.browserE2e.ok, true);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
