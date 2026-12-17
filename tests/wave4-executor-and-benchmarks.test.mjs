import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIsolatedExecutorEnv,
  selectExecutorForRole,
  verifyExecutorPostRunBoundary,
} from '../lib/agentic/executors/executor-protocol.mjs';
import {
  renderBenchmarkScorecardMarkdown,
  scoreUniversalBenchmarkRuns,
  UNIVERSAL_BENCHMARK_SUITE,
} from '../lib/agentic/benchmarks/universal-suite.mjs';

test('Wave 4: executor protocol routes coding to native agents, keeps API agent scoped, and strips secrets', () => {
  const codingPick = selectExecutorForRole({
    role: 'coding',
    taskComplexity: 'complex',
    availableExecutors: ['antigravity-native', 'managed-api'],
  });
  assert.equal(codingPick.executorId, 'antigravity-native');

  const reviewPick = selectExecutorForRole({
    role: 'review',
    taskComplexity: 'medium',
    availableExecutors: ['codex-app-server', 'managed-api'],
  });
  assert.equal(reviewPick.executorId, 'managed-api');

  const fallbackPick = selectExecutorForRole({
    role: 'coding',
    taskComplexity: 'complex',
    availableExecutors: ['managed-api'],
  });
  assert.equal(fallbackPick.executorId, 'managed-api');
  assert.ok(fallbackPick.boundaryNote);

  const isolated = buildIsolatedExecutorEnv(
    { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret', GITHUB_TOKEN: 'ghp-secret', NODE_ENV: 'test' },
    { worktreePath: '/tmp/wt', role: 'coding', readOnly: false },
  );
  assert.equal(isolated.env.OPENAI_API_KEY, undefined);
  assert.equal(isolated.env.GITHUB_TOKEN, undefined);
  assert.equal(isolated.env.TASKFLOW_ISOLATED, '1');
  assert.deepEqual(isolated.isolationPolicy.strippedEnvKeys.sort(), ['GITHUB_TOKEN', 'OPENAI_API_KEY']);
});

test('Wave 4: post-run boundary check catches frozen test tampering and readonly violations independently', () => {
  const clean = verifyExecutorPostRunBoundary({
    beforeHashes: { 'src/app.mjs': 'h1', 'tests/frozen.test.mjs': 't1' },
    afterHashes: { 'src/app.mjs': 'h2', 'tests/frozen.test.mjs': 't1' },
    allowedWritePaths: ['src/app.mjs'],
    frozenTestPaths: ['tests/frozen.test.mjs'],
    readOnly: false,
  });
  assert.equal(clean.ok, true);

  const tampered = verifyExecutorPostRunBoundary({
    beforeHashes: { 'src/app.mjs': 'h1', 'tests/frozen.test.mjs': 't1' },
    afterHashes: { 'src/app.mjs': 'h2', 'tests/frozen.test.mjs': 't2', 'src/other.mjs': 'o1' },
    allowedWritePaths: ['src/app.mjs'],
    frozenTestPaths: ['tests/frozen.test.mjs'],
    readOnly: false,
  });
  assert.equal(tampered.ok, false);
  const codes = tampered.violations.map(v => v.code);
  assert.ok(codes.includes('frozen_test_tampering'));
  assert.ok(codes.includes('out_of_scope_write'));

  const roFail = verifyExecutorPostRunBoundary({
    beforeHashes: { 'README.md': 'r1' },
    afterHashes: { 'README.md': 'r2' },
    readOnly: true,
  });
  assert.equal(roFail.ok, false);
  assert.equal(roFail.violations[0].code, 'readonly_violation');
});

test('Wave 4: universal benchmark suite and scorecard measure L1/L2/L3 and surface false passes', () => {
  const coreIds = UNIVERSAL_BENCHMARK_SUITE.filter(b => b.tier === 'core').map(b => b.id);
  assert.deepEqual(coreIds, ['bench-a-react-fastapi', 'bench-b-brownfield-repo', 'bench-c-python-cli']);

  const scorecard = scoreUniversalBenchmarkRuns([
    {
      id: 'bench-a-react-fastapi',
      archetype: 'web-fullstack',
      verificationLevel: 'L3_DOMAIN_ACCEPTANCE',
      platformReportedPass: true,
      hiddenAcceptancePassed: true,
      attempts: 1,
      humanInterventions: 0,
      durationMs: 120_000,
      modelCalls: 14,
    },
    {
      id: 'bench-b-brownfield-repo',
      archetype: 'generic-repo',
      verificationLevel: 'L2_ENGINEERING',
      platformReportedPass: true,
      hiddenAcceptancePassed: true,
      attempts: 2,
      humanInterventions: 1,
      durationMs: 90_000,
      modelCalls: 10,
    },
    {
      id: 'bench-c-python-cli',
      archetype: 'cli-tool',
      verificationLevel: 'L2_ENGINEERING',
      platformReportedPass: true,
      hiddenAcceptancePassed: false,
      attempts: 1,
      humanInterventions: 0,
      durationMs: 60_000,
      modelCalls: 8,
    },
  ]);

  assert.equal(scorecard.totalRuns, 3);
  assert.equal(scorecard.l1RatePct, 100);
  assert.equal(scorecard.l2RatePct, 100);
  assert.equal(scorecard.l3RatePct, 33.3);
  assert.equal(scorecard.falsePassCount, 1);
  assert.equal(scorecard.falsePassRatePct, 33.3);
  assert.equal(scorecard.totalModelCalls, 32);

  const md = renderBenchmarkScorecardMarkdown(scorecard);
  assert.match(md, /错误放行（假通过）率/u);
});
