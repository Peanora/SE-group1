import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { executeSelfCheck, executeIncrementalLayerCheck } from '../lib/agentic/coder/stage-loop.mjs';
import { runStaticAudit, staticBlockers } from '../lib/agentic/static-audit.mjs';

const safe = 'export function list(db) {\n  return db.prepare("SELECT 1 AS total").get();\n}';
const flagged = safe.replace('"SELECT 1 AS total"', '\x60SELECT 1 AS \x24{"total"}\x60');

async function workingTree(t) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'tf-early-scan-'));
  t.after(() => rm(workspace, { force: true, recursive: true }));
  await installWebShell({ workspace });
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  const file = path.join(workspace, 'src/app.mjs');
  await writeFile(file, flagged);
  const log = [];
  const ctx = { workspace, adaptive: true, combinedSignal: new AbortController().signal, selfCheckHistory: [],
    tracer: { log(...args) { log.push(args); } }, onProgress() {},
    startRuntime() { throw Error('Runtime should not start for rejected files'); } };
  return { ctx, log, file };
}

test('adaptive development returns line-level final audit diagnostics during the originating increment', async t => {
  const {ctx, file, log} = await workingTree(t);
  const expected = staticBlockers(runStaticAudit([{ path: 'src/app.mjs', content: flagged }]));
  assert.equal(expected[0]?.ruleId, 'SQL_TEMPLATE_CONCAT');
  const first = await executeIncrementalLayerCheck(ctx);
  assert.equal(first.ok, false);
  assert.deepEqual(first.staticBlockers, expected);
  assert.equal(first.staticBlockers[0].line, 2);
  assert.equal(first.tests.skipped, true);
  assert.ok(log.some(row => row[2] === 'static_preflight'));
  await writeFile(file, safe);
  const next = await executeIncrementalLayerCheck(ctx);
  assert.equal(next.ok, true);
  assert.notEqual(first.sourceHash, next.sourceHash);
  assert.equal(next.staticBlockers, undefined);
});

test('full adaptive self check blocks launch before static errors are resolved. Preserve the configured workflow', async t => {
  const {ctx} = await workingTree(t);
  ctx.lastSelfCheckPassed = true;
  let launches = 0;
  ctx.startRuntime = async () => { launches++; throw Error('unexpected launch'); };
  const result = await executeSelfCheck(ctx);
  assert.equal(launches, 0);
  assert.equal(result.ok, false);
  assert.equal(result.tests.skipped, true);
  assert.equal(result.smoke.skipped, true);
  assert.match(result.error, /SQL_TEMPLATE_CONCAT.+src\/app\.mjs.+L2/u);
  assert.equal(ctx.lastSelfCheckPassed, false);
  assert.equal(ctx.lastSelfCheckHash, result.sourceHash);
  assert.equal(ctx.selfCheckHistory.at(-1), result);
  ctx.adaptive = false;
  assert.equal((await executeIncrementalLayerCheck(ctx)).ok, true);
});
