import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createProjectAdapter } from '../lib/runtime/project-adapter.mjs';
import { runUniversalBrowserProbe, startUniversalPlaywrightBridge } from '../lib/agentic/acceptance/playwright-universal.mjs';
import { freezeAndVerifyPublicContract } from '../lib/agentic/workflow/contract-freeze.mjs';
import {
  adjudicateStaleAssertion,
  classifyAssertionScope,
  evaluateStageRegressionConflicts,
} from '../lib/agentic/acceptance/assertion-lifecycle.mjs';
import { cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { buildUniversalFixtureSource } from '../lib/agentic/acceptance/playwright-native.mjs';

test('Wave 2: playwright-native universal fixture supports local multi-origin allowlist while preserving external blocking', () => {
  const universalSource = buildUniversalFixtureSource();
  assert.match(universalSource, /TASKFLOW_ALLOWED_LOCAL_ORIGINS/u);
  assert.match(universalSource, /Blocked external request:/u);
});

test('Wave 2: stage coordination accepts non-legacy multi-stack profiles (React/FastAPI/CLI)', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w2-stage-'));
  let ctx = null;
  try {
    ctx = await createDeliveryContext({
      projectId: 'proj-react',
      runId: 'run-react-1',
      rootDir,
      workflowTemplate: 'standard',
      requirements: '构建 React + Express 看板应用',
      appProfile: { archetypeId: 'web-fullstack', stackId: 'node-ts-react-fullstack', runtimeMode: 'docker' },
      stagePolicy: {
        enabled: true,
        version: 1,
        maxDevelopers: 2,
        startWhen: 'quick',
        failFast: false,
        stages: [{ goal: 'V0 基础看板', startWhen: 'quick', tasks: [{ title: '建立基础模型与界面', priority: 1, startWhen: 'quick' }] }],
      },
    });
    assert.equal(ctx.stackProfile.stackId, 'node-ts-react-fullstack');
    assert.ok(ctx.stagePolicy?.enabled);
  } finally {
    if (ctx) await cleanupDeliveryContext(ctx);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('Wave 2: freezeAndVerifyPublicContract hashes files and blocks parallel fan-out on failed contract check', async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'tf-w2-contract-'));
  try {
    await mkdir(path.join(ws, 'shared'), { recursive: true });
    await writeFile(path.join(ws, 'shared', 'api-types.mjs'), 'export const ERROR_CODES = { CONFLICT: 409 };\n', 'utf8');
    await writeFile(path.join(ws, 'shared', 'schema.sql'), 'CREATE TABLE items (id INTEGER PRIMARY KEY);\n', 'utf8');

    const okRes = await freezeAndVerifyPublicContract({
      workspace: ws,
      contractFiles: ['shared/api-types.mjs', 'shared/schema.sql'],
      checkCommands: ['node --check shared/api-types.mjs'],
    });
    assert.equal(okRes.frozen, true);
    assert.match(okRes.contractHash, /^[a-f0-9]{64}$/u);
    assert.equal(okRes.files.length, 2);

    const failRes = await freezeAndVerifyPublicContract({
      workspace: ws,
      contractFiles: ['shared/api-types.mjs', 'shared/missing.ts'],
      checkCommands: ['node --check shared/api-types.mjs'],
    });
    assert.equal(failRes.frozen, false);
    assert.equal(failRes.contractHash, null);
    assert.ok(failRes.blockers.some(b => /missing\.ts/u.test(b)));
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('Wave 2: assertion lifecycle separates V0 501 stage_scoped conflict from hard business invariants', () => {
  const previousSuite = {
    cases: [
      { caseId: 'T-1', name: '[REQ-001] 同一器材不允许重叠日期借用返回 409', passed: true },
      { caseId: 'T-2', name: '[STAGE-SCOPED] V0 借用审核接口暂未实现返回 501', passed: true },
    ],
  };
  assert.equal(classifyAssertionScope(previousSuite.cases[0]), 'invariant');
  assert.equal(classifyAssertionScope(previousSuite.cases[1]), 'stage_scoped');

  const conflictOnly = evaluateStageRegressionConflicts({
    previousSuite,
    failures: [{ caseId: 'T-2', name: '[STAGE-SCOPED] V0 借用审核接口暂未实现返回 501', message: 'Expected 501 got 201' }],
  });
  assert.equal(conflictOnly.requiresDeveloperRecall, false);
  assert.equal(conflictOnly.requiresAssertionAdjudication, true);

  // Stage-scoped assertion can be superseded with full traceable ruling + passing rerun
  const approvedRuling = adjudicateStaleAssertion({
    priorCase: previousSuite.cases[1],
    priorScriptHash: 'a'.repeat(64),
    revisedCase: { name: '[REQ-004] V1 借用审核接口成功创建返回 201' },
    revisedScriptHash: 'b'.repeat(64),
    supersedingRequirement: 'REQ-004 V1 开放借用审核提交接口',
    rationale: 'V0 占位 501 已被 V1 正式需求替代',
    rerunPassed: true,
  });
  assert.equal(approvedRuling.decision, 'supersede');
  assert.match(approvedRuling.digest, /^[a-f0-9]{64}$/u);

  // Invariant assertion CANNOT be silently weakened without explicit human approval
  const rejectedInvariant = adjudicateStaleAssertion({
    priorCase: previousSuite.cases[0],
    priorScriptHash: 'a'.repeat(64),
    revisedCase: { name: '[REQ-001] 允许重叠借用' },
    revisedScriptHash: 'c'.repeat(64),
    supersedingRequirement: 'REQ-001',
    rationale: '想让测试通过',
    rerunPassed: true,
    humanApproved: false,
  });
  assert.equal(rejectedInvariant.decision, 'rejected');
  assert.ok(rejectedInvariant.blockers.some(b => /invariant/u.test(b)));
});

test('Wave 2: universal Playwright bridge drives ProjectAdapter and real browser probe catches white-screen SPA crashes', async () => {
  const goodDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w2-good-spa-'));
  const badDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w2-bad-spa-'));
  try {
    await mkdir(path.join(goodDir, 'dist'), { recursive: true });
    await writeFile(
      path.join(goodDir, 'dist', 'index.html'),
      '<!doctype html><html><body><main><h1>React Dashboard</h1><button id="go">Refresh</button></main></body></html>',
      'utf8',
    );
    await mkdir(path.join(badDir, 'dist'), { recursive: true });
    await writeFile(
      path.join(badDir, 'dist', 'index.html'),
      '<!doctype html><html><body><div id="root"></div><script src="/crash.js"></script></body></html>',
      'utf8',
    );
    await writeFile(
      path.join(badDir, 'dist', 'crash.js'),
      'throw new Error("Fatal React mount failure");\n',
      'utf8',
    );

    const goodAdapter = createProjectAdapter({ workspace: goodDir, manifest: { name: 'good-spa', staticDir: 'dist' } });
    const bridge = await startUniversalPlaywrightBridge(goodAdapter);
    try {
      const resetRes = await fetch(`${bridge.bridgeUrl}/reset`, {
        method: 'POST',
        headers: { 'x-taskflow-token': bridge.token },
      });
      assert.equal(resetRes.status, 200);
      const data = await resetRes.json();
      assert.match(data.url, /^http:\/\/localhost:\d+$/u);
    } finally {
      await bridge.close();
    }

    const goodProbe = await runUniversalBrowserProbe({ adapter: goodAdapter, timeoutMs: 20_000 });
    assert.equal(goodProbe.realBrowserExecuted, true);
    assert.equal(goodProbe.ok, true);

    const badAdapter = createProjectAdapter({ workspace: badDir, manifest: { name: 'bad-spa', staticDir: 'dist' } });
    const badProbe = await runUniversalBrowserProbe({ adapter: badAdapter, timeoutMs: 20_000 });
    assert.equal(badProbe.realBrowserExecuted, true);
    assert.equal(badProbe.ok, false);
    assert.ok(badProbe.failures.some(f => f.name === 'pageerror' || f.name === 'white-screen'));
  } finally {
    await rm(goodDir, { recursive: true, force: true });
    await rm(badDir, { recursive: true, force: true });
  }
});
