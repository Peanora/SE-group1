import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as httpExtract from '../lib/agentic/acceptance/http-semantic-extract.mjs';
import * as reviewSharding from '../lib/agentic/review/sharding.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function collectRelativeImports(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const found = [];
  for (const match of src.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/gu)) {
    found.push(path.resolve(path.dirname(filePath), match[1]));
  }
  return found;
}

function assertAcyclic(entryFiles) {
  const state = new Map();
  function visit(file, trail) {
    const status = state.get(file);
    if (status === 'visiting') {
      assert.fail(`Circular import detected: ${[...trail, file].map(p => path.relative(ROOT_DIR, p)).join(' -> ')}`);
    }
    if (status === 'done') return;
    state.set(file, 'visiting');
    for (const dep of collectRelativeImports(file)) {
      if (fs.existsSync(dep)) visit(dep, [...trail, file]);
    }
    state.set(file, 'done');
  }
  for (const file of entryFiles) visit(file, []);
}

test('R-1: split modules preserve exact public exports and remain acyclic', () => {
  assert.deepEqual(
    Object.keys(httpExtract).sort(),
    ['extractHttpSemantics', 'formatStatusSet', 'isStatusSubset', 'statusWitness'],
  );
  assert.deepEqual(
    Object.keys(reviewSharding).sort(),
    ['assembleShardMessages', 'buildUnreviewedScope', 'collectReviewCorpus', 'planReviewMessageShards', 'verifyShardCoverage'],
  );

  assertAcyclic([
    path.join(ROOT_DIR, 'lib/agentic/acceptance/http-semantic-extract.mjs'),
    path.join(ROOT_DIR, 'lib/agentic/acceptance/http-semantic-asserts.mjs'),
    path.join(ROOT_DIR, 'lib/agentic/acceptance/http-semantic-static.mjs'),
    path.join(ROOT_DIR, 'lib/agentic/review/sharding.mjs'),
    path.join(ROOT_DIR, 'lib/agentic/review/shard-corpus.mjs'),
    path.join(ROOT_DIR, 'lib/agentic/review/shard-messages.mjs'),
  ]);
});

test('R-2: HTTP semantic extract preserves positive extraction and negative failure/tautology detection across split modules', () => {
  const validCode = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { requestJson, restartApp } from './harness.mjs';",
    'const ALLOWED = [200, 201];',
    "test('[REQ-1] creates and persists item', async () => {",
    "  const payload = { title: 'demo' };",
    "  const create = async body => requestJson('/api/items', { method: 'POST', body });",
    '  const res = await create(payload);',
    '  assert.ok(ALLOWED.includes(res.status) && res.json.id !== undefined);',
    '  await restartApp();',
    "  const list = await requestJson('/api/items');",
    '  assert.equal(list.status, 200);',
    '  assert.ok(Array.isArray(list.json.items));',
    '});',
  ].join('\n');

  const extracted = httpExtract.extractHttpSemantics(validCode);
  assert.equal(extracted.ok, true);
  assert.equal(extracted.tests.length, 1);
  const tc = extracted.tests[0];
  assert.equal(tc.valid, true);
  assert.equal(tc.lifecycle.restartApp, 1);
  assert.equal(tc.requests.length, 2);
  assert.equal(tc.requests[0].method, 'POST');
  assert.equal(tc.requests[0].canonicalPath, '/api/items');
  assert.equal(httpExtract.isStatusSubset(new Set([201]), tc.requests[0].statusSet), true);
  assert.equal(httpExtract.statusWitness(new Set([500]), tc.requests[0].statusSet), 500);
  assert.equal(httpExtract.formatStatusSet(tc.requests[0].statusSet), '[200, 201]');

  const tautologyCode = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { requestJson } from './harness.mjs';",
    "test('[REQ-2] tautology fails validity', async () => {",
    "  await requestJson('/api/items');",
    '  assert.equal(1, 1);',
    '});',
  ].join('\n');
  const taut = httpExtract.extractHttpSemantics(tautologyCode);
  assert.equal(taut.ok, true);
  assert.equal(taut.tests[0].valid, false);

  const badSyntax = httpExtract.extractHttpSemantics('export function broken( {');
  assert.equal(badSyntax.ok, false);
  assert.equal(badSyntax.tests.length, 0);
});

test('R-3: review sharding preserves positive planning/coverage and negative incomplete-shard fail-closed across split modules', () => {
  const plan = reviewSharding.planReviewMessageShards({
    systemPrompt: 'review system prompt',
    requirements: 'build item manager',
    candidateFiles: [
      { path: 'src/a.js', content: 'export const a = 1;\n' },
      { path: 'src/b.js', content: 'export const b = 2;\n' },
    ],
    httpTestCode: 'test("http", () => {});',
    browserTestCode: 'test("browser", () => {});',
  });
  assert.equal(plan.totalShards, 1);
  assert.equal(plan.shards[0].payload.httpTestCode, 'test("http", () => {});');
  assert.equal(plan.shards[0].payload.browserTestCode, 'test("browser", () => {});');

  const okCoverage = reviewSharding.verifyShardCoverage({
    plan,
    executedShards: plan.shards,
    shardRecords: [{ complete: true }],
  });
  assert.equal(okCoverage.complete, true);
  assert.equal(okCoverage.unreviewedScope, null);

  const incPlan = reviewSharding.planReviewMessageShards({
    systemPrompt: 'review system prompt',
    requirements: 'incremental diff check',
    reviewScope: {
      mode: 'incremental',
      baseCommit: 'abc123',
      files: [{ path: 'src/app.css', content: '.a { color: red; }\n' }],
      changes: [{
        path: 'src/app.css',
        startLine: 1,
        endLine: 400,
        patch: Array.from({ length: 400 }, (_, i) => `+ .row-${i} { padding: ${i}px; }`).join('\n'),
      }],
    },
    maxMessageTokens: 2400,
    maxShardTokens: 1200,
  });
  assert.ok(incPlan.totalShards >= 2);

  const failedCoverage = reviewSharding.verifyShardCoverage({
    plan: incPlan,
    executedShards: incPlan.shards.slice(0, 1),
    shardRecords: [{ complete: true }, { complete: false }],
  });
  assert.equal(failedCoverage.complete, false);
  assert.equal(failedCoverage.unreviewedScope.reason, 'incomplete_shards');
  assert.ok(failedCoverage.unreviewedScope.unreviewedPaths.includes('src/app.css'));
});
