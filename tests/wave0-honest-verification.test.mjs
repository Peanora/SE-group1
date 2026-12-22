import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { auditStackCatalog } from '../lib/stacks/capability-audit.mjs';
import { resolveProjectProfile } from '../lib/stacks/registry.mjs';
import { startRuntimeForProfile } from '../lib/runtime/runtime-router.mjs';
import { runMultiStackAcceptance } from '../lib/agentic/acceptance/multi-stack-acceptance.mjs';
import { buildIntegrationTestReport, buildRtmMatrix } from '../lib/agentic/reports/rtm.mjs';
import { evaluateVerificationLevel } from '../lib/agentic/workflow/verification-level.mjs';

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

test('Wave 0: auditStackCatalog reports 0 contradictions across all 20 registered stacks', () => {
  const audit = auditStackCatalog();
  assert.equal(audit.totalStacks, 20);
  assert.deepEqual(audit.contradictions, [], `Unexpected contradictions: ${JSON.stringify(audit.contradictions)}`);
  assert.equal(audit.ok, true);
  const mcpBot = audit.matrix.find(item => item.stackId === 'node-mcp-bot');
  assert.ok(mcpBot);
  assert.equal(mcpBot.supportsNative, true);
  assert.equal(mcpBot.runtimeAdapter, 'http-process');
});

test('Wave 0: node-mcp-bot starts natively through runtime-router without Docker', async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'tf-w0-mcp-'));
  try {
    await mkdir(path.join(ws, 'src'), { recursive: true });
    await writeFile(
      path.join(ws, 'src', 'server.mjs'),
      [
        "import http from 'node:http';",
        'const port = Number(process.env.PORT || 3000);',
        'const server = http.createServer((req, res) => {',
        "  res.writeHead(200, { 'content-type': 'application/json' });",
        '  res.end(JSON.stringify({ ok: true, path: req.url }));',
        '});',
        "server.listen(port, '127.0.0.1');",
      ].join('\n'),
      'utf8',
    );
    const profile = resolveProjectProfile({ archetypeId: 'bot-mcp', stackId: 'node-mcp-bot', runtimeMode: 'native' });
    const rt = await startRuntimeForProfile({ profile, workspace: ws, timeoutMs: 10_000 });
    try {
      assert.equal(rt.runtimeMode, 'native-http');
      const res = await rt.request({ method: 'GET', path: '/healthz' });
      assert.equal(res.status, 200);
      assert.match(res.body, /"ok":true/u);
    } finally {
      const stopped = await rt.stop();
      assert.equal(stopped.terminationConfirmed, true);
    }
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('Wave 0: static-web HTTP smoke probe does NOT tag REQ-* or claim real Edge E2E in RTM/report', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w0-smoke-'));
  try {
    const profile = resolveProjectProfile({ archetypeId: 'web-game', stackId: 'web-canvas-game', runtimeMode: 'native' });
    const spec = {
      title: 'Canvas 计分游戏',
      requirements: [
        { id: 'REQ-001', title: '游戏启动与计分', priority: 'P0' },
        { id: 'REQ-002', title: '碰撞结束与重开', priority: 'P0' },
      ],
    };
    const res = await runMultiStackAcceptance({
      llm: stubReviewLlm(),
      requirements: 'Canvas 计分游戏',
      spec,
      candidateFiles: [
        { path: 'public/index.html', content: '<!doctype html><html><body><div id="root"></div><script>throw new Error("boom");</script></body></html>' },
        { path: 'src/score.mjs', content: 'export const add = (a, b) => a + b;\n' },
      ],
      candidateCommit: 'abc1234',
      rootDir,
      stackProfile: profile,
    });

    const browser = res.execution.browserSuite;
    assert.equal(browser.runner, 'http-smoke-probe');
    assert.equal(browser.realBrowserExecuted, false);
    assert.equal(browser.cases.length, 1);
    assert.doesNotMatch(browser.cases[0].name, /REQ-001|REQ-002/u);
    assert.equal(browser.cases[0].isSmokeProbe, true);

    const attempt = {
      candidateCommit: res.candidateCommit,
      sourceHash: res.sourceHash,
      http: res.execution.http,
      browser: res.execution.browserSuite,
      review: res.review,
    };
    const rtm = buildRtmMatrix({
      spec,
      tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001', 'REQ-002'], writePaths: ['public/index.html', 'src/score.mjs'] }],
      candidateFiles: ['public/index.html', 'src/score.mjs'],
      attempts: [attempt],
      candidateCommit: res.candidateCommit,
      sourceHash: res.sourceHash,
    });
    assert.equal(rtm.rows[0].status, 'untested');
    assert.equal(rtm.rows[1].status, 'untested');

    const report = buildIntegrationTestReport({
      spec,
      appProfile: { archetypeId: 'web-game', stackId: 'web-canvas-game', runtimeMode: 'native' },
      attempts: [attempt],
      rtm,
      candidateCommit: res.candidateCommit,
      sourceHash: res.sourceHash,
    });
    assert.equal(report.layers[2].isRealBrowserE2e, false);
    assert.doesNotMatch(report.layers[2].name, /真实 Edge 桌面端到端/u);
    assert.match(report.layers[2].name, /首页 HTTP 探活检查/u);
    assert.equal(report.verificationLevel.level, 'L2_ENGINEERING');
    assert.equal(report.verificationLevel.realBrowserExecuted, false);
    assert.ok(report.verificationLevel.unverifiedScopes.some(s => /真实浏览器/u.test(s)));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('Wave 0: evaluateVerificationLevel accurately distinguishes L1, L2, and L3', () => {
  const l1 = evaluateVerificationLevel({
    attempt: { selfCheck: { tests: { ok: false, skipped: true, passed: 0 } } },
  });
  assert.equal(l1.level, 'L1_EXECUTION');
  assert.ok(l1.unverifiedScopes.length > 0);

  const l2 = evaluateVerificationLevel({
    brownfieldState: { testResult: { ok: true } },
    projectManifest: { unverifiedScopes: ['缺少真机模拟器验证'] },
  });
  assert.equal(l2.level, 'L2_ENGINEERING');
  assert.ok(l2.unverifiedScopes.includes('缺少真机模拟器验证'));

  const l2Nested = evaluateVerificationLevel({
    brownfieldState: { brownfield: { testResult: { ok: true } } },
  });
  assert.equal(l2Nested.level, 'L2_ENGINEERING');

  const l3 = evaluateVerificationLevel({
    attempt: {
      browser: { runner: 'playwright-edge', realBrowserExecuted: true, ok: true, passed: 5, failed: 0 },
    },
  });
  assert.equal(l3.level, 'L3_DOMAIN_ACCEPTANCE');
  assert.equal(l3.realBrowserExecuted, true);
});
